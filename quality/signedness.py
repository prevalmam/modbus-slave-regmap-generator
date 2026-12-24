"""BARR-C 5.3 for integer expressions in the generated C subset."""
import re

from parentheses import operator_location
import float_checks
from preprocessor import INTEGER, NAME, logical_lines

FIELDS, BITS, MIX = RULES = ("5.3.a", "5.3.b", "5.3.c")
BIT_OPS = {"~", "&", "|", "^", "<<", ">>"}
MATH = {"+", "-", "*", "/", "%"}
COMPARE = {"==", "!=", "<", ">", "<=", ">="}
MASK = re.compile(rf"#\s*define\s+{NAME}\s+\(\s*(?:\((uint16_t|uint32_t)\)\s*)?"
                  rf"({INTEGER})\s*(<<|>>)\s*({INTEGER})\s*\)")
SUFFIX = "符号なしの整数定数には U を付けてください"
BIT_MESSAGE = "ビット演算にはシフト量も含めて符号なし整数を使ってください"


def declared(node):
    info = node.get("type", {})
    name = info.get("desugaredQualType", info.get("qualType", ""))
    name = name.removeprefix("const ").removeprefix("volatile ")
    if "*" in name or "[" in name or "(" in name:
        return None
    if name.startswith("unsigned "):
        return "unsigned"
    if name in ("int", "short", "long", "long long", "signed char"):
        return "signed"
    return None


def sign(node):
    return node["essential_sign"] if "essential_sign" in node else declared(node)


def has_u(token):
    return "u" in token.lower()


def merge_misra(issues):
    """Only share a failure when both analyzers identify the same operator."""
    def position(hit):
        return hit["file"], hit["line"], hit["column"]

    rules = {"barr-c-" + BITS: "misra-c2012-10.1", "barr-c-" + MIX: "misra-c2012-10.4",
             float_checks.DIAG: "misra-c2012-10.4"}
    misra = {(h["diagnostic"], position(h)):h for h in issues if h["diagnostic"] in rules.values()}
    if not misra:
        return
    kept = []
    for hit in issues:
        diag = hit["diagnostic"]
        match = misra.get((rules[diag], position(hit))) if diag in rules else None
        if match is None:
            kept.append(hit)
        else:
            match["barr_rules"] = [diag.removeprefix("barr-c-"), *hit.get("barr_rules", ())]
    issues[:] = kept


class SignChecks:
    def __init__(self, targets, files):
        self.targets = targets
        targets.update({FIELDS:len(files), BITS:0, MIX:0})
        self.seen = set()
        self.shifts = set()

    def unused_masks(self, work, files, issues):
        # The AST has no operators for a macro that was never expanded.
        for filename in files:
            path = (work / filename).resolve()
            for n, line in logical_lines(path.read_text(encoding="utf-8-sig")):
                match = MASK.fullmatch(line)
                if not match or (path, n) in self.shifts:
                    continue
                cast, left, _, right = match.groups()
                self.targets[BITS] += 1
                self.targets[MIX] += 1
                if has_u(left) and has_u(right):
                    continue
                bit = not has_u(right) or not cast and not has_u(left)
                key = BITS if bit else MIX
                issues.append(dict(diagnostic="barr-c-" + key, custom="BARR-C " + key,
                                   file=path.name, line=n, column=match.start(3)+1, source=line,
                                   severity="error", message=SUFFIX, barr_rules=[MIX] if bit else []))

    def observe(self, node, kind, children, paths, sources, report):
        if kind == "ImplicitCastExpr" and children:
            # Retain the operand category across promotions and usual arithmetic conversions.
            child = children[0]
            node["essential_sign"] = sign(child)
            if "literal" in child:
                node["literal"] = child["literal"]
            return
        if kind == "DeclRefExpr" and node.get("referencedDecl", {}).get("kind") == "EnumConstantDecl":
            node["essential_sign"] = None
            return
        if kind in ("IntegerLiteral", "CharacterLiteral"):
            if kind == "IntegerLiteral":
                node["literal"] = node["range"]["begin"]
            else:
                node["essential_sign"] = None
            return
        if not children or kind not in ("UnaryOperator", "BinaryOperator", "CompoundAssignOperator",
                                        "CStyleCastExpr", "VarDecl", "InitListExpr", "ConditionalOperator"):
            return
        op = node.get("opcode")
        if kind == "UnaryOperator" and op in ("+", "-", "~"):
            node["essential_sign"] = sign(children[0])
            if op != "~":
                if "literal" in children[0]:
                    node["literal"] = children[0]["literal"]
                return
        if kind == "ConditionalOperator":
            if sign(children[1]) == sign(children[2]):
                node["essential_sign"] = sign(children[1])
            return
        if kind == "UnaryOperator" and op != "~":
            return
        if kind == "CompoundAssignOperator":
            op = op[:-1]
        if kind in ("CStyleCastExpr", "VarDecl", "InitListExpr") or op == "=":
            for child in children:
                if "literal" not in child:
                    continue
                dest = child if kind == "InitListExpr" else node
                if declared(dest) != "unsigned":
                    continue
                literal = child["literal"]
                loc = literal.get("expansionLoc", literal)
                path = loc.get("path")
                if path in paths and self.first(path, loc, "literal"):
                    self.targets[MIX] += 1
                    if self.missing_u(child, paths, sources):
                        report(literal, "barr-c-" + MIX, "BARR-C " + MIX, SUFFIX)
            return
        if op not in BIT_OPS and op not in MATH and op not in COMPARE:
            return
        signs = [sign(c) for c in children]
        if op in COMPARE:
            node["essential_sign"] = None
        elif op in ("<<", ">>") or len(set(signs)) == 1:
            node["essential_sign"] = signs[0]
        if op not in BIT_OPS and None in signs:
            return
        begin = node["range"]["begin"]
        loc = begin.get("expansionLoc", begin)
        path = loc.get("path")
        if path not in paths:
            return
        # Match an expanded generated mask at its definition, not each use.
        if op in ("<<", ">>") and "spellingLoc" in begin:
            spelling = begin["spellingLoc"]
            right = children[1]["range"]["begin"]
            if spelling.get("path") in paths and loc == right.get("expansionLoc"):
                path = spelling["path"]
                loc = spelling
                if path not in sources:
                    sources[path] = path.read_bytes()
                self.shifts.add((path, sources[path].count(b"\n", 0, loc["offset"])+1))
        where = operator_location(children, node["opcode"], path, sources, loc) if len(children) == 2 else loc
        if not self.first(path, where, op):
            return
        self.targets[MIX] += 1
        bit = op in BIT_OPS
        if bit:
            self.targets[BITS] += 1
        missing = (bit or "unsigned" in signs) and any(self.missing_u(c, paths, sources) for c in children)
        mixed = not bit and len(set(signs)) > 1
        if bit and any(s != "unsigned" for s in signs):
            hit = report(where, "barr-c-" + BITS, "BARR-C " + BITS, BIT_MESSAGE + ("。"+SUFFIX if missing else ""))
            if missing:
                hit["barr_rules"] = [MIX]
        elif mixed or missing:
            message = SUFFIX if missing else "比較・算術演算で符号付きと符号なしの整数を混在させないでください"
            report(where, "barr-c-" + MIX, "BARR-C " + MIX, message)

    def first(self, path, loc, role):
        key = path, loc["offset"], role
        if key in self.seen:
            return False
        self.seen.add(key)
        return True

    @staticmethod
    def missing_u(node, paths, sources):
        literal = node.get("literal")
        if not literal:
            return False
        loc = literal.get("spellingLoc", literal)
        path = loc.get("path")
        if path not in paths:
            return False
        if path not in sources:
            sources[path] = path.read_bytes()
        token = sources[path][loc["offset"]:loc["offset"]+loc["tokLen"]]
        return not has_u(token.decode("ascii"))

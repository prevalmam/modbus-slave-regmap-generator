"""BARR-C 1.6.a. Inspect explicit casts, not compiler-inserted conversions."""
from bisect import bisect_right
import re
from operator import add, and_, lshift, mul, or_, rshift, sub, xor

from preprocessor import LEX

RULES = ("1.6.a",)
RULE = "BARR-C 1.6.a"
DIAG = "barr-c-1.6.a"
REASONS = {"constant": "表現可能な定数", "widening": "整数の値域を保持",
           "masked": "マスクまたは右シフトで値域を限定", "discard": "値の明示的な破棄"}
RANGES = {f"{sign}int{bits}_t": ((0, 2**bits-1) if sign else (-(2**(bits-1)), 2**(bits-1)-1))
          for bits in (8, 16, 32, 64) for sign in ("", "u")}
for alias in ("modbus_uint8_t", "modbus_write_result_t", "modbus_bool_t", "unsigned char"):
    RANGES[alias] = RANGES["uint8_t"]
RANGES["signed char"] = RANGES["int8_t"]
OPS = {"+":add, "-":sub, "*":mul, "&":and_, "|":or_, "^":xor, "<<":lshift, ">>":rshift}


def typename(node):
    return node.get("type", {}).get("qualType", "").removeprefix("const ")


def size_of(name):
    match = re.fullmatch(r"(?:const )?(\w+)(?:\[(\d+)\])?", name)
    if not match:
        return None
    sizes = {"char":1, "modbus_uint8_t":1, "uint16_t":2, "uint32_t":4, "modbus_float32_t":4}
    if match[1] in sizes:
        return sizes[match[1]] * int(match[2] or 1)


def propagate(node, kind, children):
    """Retain only proven information while the shared AST reader drops subtrees."""
    if kind == "IntegerLiteral":
        node["int_value"] = int(node["value"])
    elif kind == "UnaryExprOrTypeTraitExpr" and node.get("name") == "sizeof":
        name = node.get("argType", {}).get("qualType") or (typename(children[0]) if children else "")
        node["int_value"] = size_of(name)
    elif kind == "ImplicitCastExpr" and children:
        child = children[0]
        node["int_value"] = child.get("int_value")
        node["original"] = child.get("original", typename(child))
    elif kind == "UnaryOperator" and node.get("opcode") in ("+", "-"):
        value = children[0].get("int_value")
        canonical = node["type"].get("desugaredQualType", typename(node))
        if node["opcode"] == "-" and value and canonical.startswith("unsigned"):
            return  # -1U wraps at the promoted unsigned width, it is not -1.
        if value is not None:
            node["int_value"] = value if node["opcode"] == "+" else -value
    elif kind == "BinaryOperator":
        lhs, rhs = children
        op = node["opcode"]
        a, b = lhs.get("int_value"), rhs.get("int_value")
        # Fold only nonnegative integer constants without wrap, even on 16-bit int.
        if (op in OPS and a is not None and b is not None and min(a, b) >= 0
                and (op not in ("<<", ">>") or b < 16)):
            result = OPS[op](a, b)
            limit = 65535 if typename(node).startswith("unsigned") else 32767
            if 0 <= result <= limit:
                node["int_value"] = result
        if node["opcode"] == "&":
            limits = [c["int_value"] for c in children if c.get("int_value") is not None and c["int_value"] >= 0]
            if limits:
                node["upper_bound"] = min(limits)
        elif node["opcode"] == ">>":
            bounds = RANGES.get(lhs.get("original", typename(lhs)))
            shift = rhs.get("int_value")
            if bounds and bounds[0] == 0 and shift is not None and 0 <= shift < bounds[1].bit_length():
                node["upper_bound"] = bounds[1] >> shift


def exception(node, child):
    dest = typename(node)
    if dest == "void" and node.get("castKind") == "ToVoid":
        return "discard"
    value = child.get("int_value")
    if dest == "void *" and node.get("castKind") == "NullToPointer" and value == 0:
        return "constant"
    if dest in ("float", "modbus_float32_t") and value == 0:
        return "constant"
    target = RANGES.get(dest)
    if not target:
        return None
    if value is not None and target[0] <= value <= target[1]:
        node["int_value"] = value
        return "constant"
    if child.get("upper_bound") is not None and child["upper_bound"] <= target[1]:
        return "masked"
    src = RANGES.get(typename(child))
    if src and target[0] <= src[0] and src[1] <= target[1]:
        return "widening"


def note_ranges(raw):
    """Associate a run of cast notes with exactly one statement or control header."""
    # Latin-1 keeps byte offsets identical to Clang's, including UTF-8 comments.
    source = raw.decode("latin1")
    markers = {m.start() for m in LEX.finditer(source) if m[0].startswith("/* cast: ")}
    clean = LEX.sub(lambda m: re.sub(r"[^\n]", " ", m[0]), source)
    starts, notes = [], []
    pending = set()
    offset = depth = 0
    for line in source.splitlines(keepends=True):
        marker = re.fullmatch(r"/\* cast: (.+) \*/", line.strip())
        if (marker and offset + len(line) - len(line.lstrip()) in markers and "*/" not in marker[1]
                and len(re.findall(r"[A-Za-z]+", marker[1])) >= 3):
            pending.add(marker[1])
        elif line.strip():
            if pending and not depth and not line.lstrip().startswith("#"):
                starts.append(offset)
                notes.append([len(source), len(pending), set()])
            pending.clear()
        for token in re.finditer(r"[();{}]", clean[offset:offset+len(line)]):
            if token[0] == "(":
                depth += 1
            elif token[0] == ")":
                depth -= 1
            elif not depth and notes and notes[-1][0] == len(source):
                notes[-1][0] = offset + token.start()
        offset += len(line)
    return starts, notes


class CastCheck:
    def __init__(self, paths, report, targets):
        self.paths = paths
        self.report = report
        self.targets = targets
        self.notes = {}

    def observe(self, node, kind, children):
        if kind != "CStyleCastExpr":
            propagate(node, kind, children)
            return
        begin = node["range"]["begin"]
        loc = begin.get("expansionLoc", begin)
        path = loc.get("path")
        if path not in self.paths:
            return
        self.targets["1.6.a"] += 1
        form = exception(node, children[0])
        if form:
            self.report(begin, DIAG + "-" + form, RULE, REASONS[form])
            return
        if path not in self.notes:
            self.notes[path] = note_ranges(path.read_bytes())
        starts, notes = self.notes[path]
        i = bisect_right(starts, loc["offset"]) - 1
        if i >= 0 and loc["offset"] < notes[i][0]:
            _, count, types = notes[i]
            types.add(typename(node))
            if len(types) <= count:
                return
        self.report(begin, DIAG, RULE, "キャストの安全根拠を対象文の直前に記載してください")


def decide_cast(hit, scenarios):
    form = hit["diagnostic"].removeprefix(DIAG + "-")
    if form not in REASONS:
        return "FAIL", RULE + "  安全根拠の注記不足"
    matches = [s for s in scenarios if s["given"]["facts"] == {"cast_form": form}
               and s["when"]["facts"] == {"value_verified": True}]
    if len(matches) == 1 and matches[0]["id"] == form and matches[0]["then"]["decision"] == "accepted":
        return "ACCEPTED", f"{RULE}  {REASONS[form]} ({form})"
    return "FAIL", RULE + "  許容条件の一致なし"

"""BARR-C 5.4.b: public float type, single-precision literals and equality."""
import re

from octal import matching_tokens
from parentheses import operator_location

RULE = "5.4.b"
RULES = (RULE,)
ALIAS = "modbus_float32_t"
DIAG = "barr-c-" + RULE
DECIMAL = re.compile(r"(?:(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)[fFlL]?", re.ASCII)


def check_tokens(text, name, targets, issues):
    """Inspect C89 decimal tokens before expansion, including unused macros."""
    for token, pos in matching_tokens(text, lambda m: m[0] in ("float", ALIAS)
                                     or m.lastgroup and DECIMAL.fullmatch(m[0])):
        targets[RULE] += 1
        if token in ("float", ALIAS) or token.endswith(("f", "F")):
            continue
        start = text.rfind("\n", 0, pos) + 1
        end = text.find("\n", pos)
        issues.append(dict(diagnostic=DIAG, custom="BARR-C " + RULE, file=name,
                           line=text.count("\n", 0, pos)+1, column=pos-start+1, severity="error",
                           source=text[start:end if end >= 0 else len(text)].strip(),
                           message=f"単精度の浮動小数点定数 {token} には f を付けてください"))


class Equality:
    def __init__(self, targets):
        self.targets = targets
        targets.setdefault(RULE, 0)
        self.seen = set()

    def check(self, node, children, canonical, paths, sources, report):
        # The usual conversions are intentional: float vs integer or double
        # is still floating equality. A pointer to float remains a pointer.
        if not any(canonical(c) in ("float", "double", "long double") for c in children):
            return
        begin = node["range"]["begin"]
        loc = begin.get("expansionLoc", begin)
        path = loc.get("path")
        if path not in paths:
            return
        where = operator_location(children, node["opcode"], path, sources, loc)
        key = path, where["offset"]
        if key in self.seen:
            return
        self.seen.add(key)
        self.targets[RULE] += 1
        report(where, DIAG, "BARR-C " + RULE, "浮動小数点の比較には == と != を使わないでください")

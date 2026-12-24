"""BARR-C 6.2.f: parameter declarations and consistency with the definition."""
import re

from module_checks import SIGNATURE
from preprocessor import NAME, logical_lines


def location(loc):
    return loc.get("expansionLoc", loc)


def spelling(raw, begin, end):
    return " ".join(line for _, line in logical_lines(raw[begin:end].decode("utf-8")))


def explicit_parameters(node, loc, params, body, raw):
    # Clang supplies implicit int and can inherit (void) from an earlier
    # prototype. Inspect this declaration's spelling as well as its AST.
    start = loc["offset"] + loc["tokLen"]
    if not params:
        end = location(body["range"]["begin"] if body else node["range"]["end"])
        tail = spelling(raw, start, end["offset"] + end["tokLen"])
        return bool(re.match(r"^(?:\)\s*)*\(\s*void\s*\)", tail))
    for index, param in enumerate(params):
        begin = location(param["range"]["begin"])
        name = location(param["loc"])
        if not param.get("name") or not param.get("type", {}).get("qualType"):
            return False
        if begin.get("path") != loc["path"] or name.get("path") != loc["path"]:
            return False
        if index == 0:
            # In a K&R definition the parameter declarations follow the
            # closing parenthesis instead of appearing inside the list.
            prefix = spelling(raw, start, begin["offset"])
            if not re.fullmatch(r"(?:\)\s*)*\(", prefix):
                return False
        words = re.findall(NAME, spelling(raw, begin["offset"], name["offset"]))
        if not set(words).difference(("const", "volatile", "register", "restrict")):
            return False
    return True


class SignatureChecks:
    def __init__(self, targets):
        self.targets = targets
        targets[SIGNATURE] = 0
        self.seen = set()
        self.prototypes = {}
        self.definitions = {}
        self.internal = set()

    def observe(self, node, children, paths, sources, unit, report):
        if node.get("isImplicit") or "loc" not in node:
            return
        loc = location(node["loc"])
        path = loc.get("path")
        if path not in paths:
            return
        fn = node["name"]
        if node.get("storageClass") == "static":
            self.internal.add((unit, fn))
        key = (unit if (unit, fn) in self.internal else None, fn)
        # The same declaration can be included from several translation units.
        where = path, loc["offset"]
        if where in self.seen:
            return
        self.seen.add(where)
        self.targets[SIGNATURE] += 1
        if path not in sources:
            sources[path] = path.read_bytes()
        params = [c for c in children if c.get("kind") == "ParmVarDecl"]
        body = next((c for c in children if c.get("kind") == "CompoundStmt"), None)
        if not explicit_parameters(node, loc, params, body, sources[path]):
            report(loc, "barr-c-" + SIGNATURE, "BARR-C " + SIGNATURE,
                   f"関数 {fn} の仮引数には型と名前を明記し、引数がない場合は (void) としてください")
            return
        names = tuple(p["name"] for p in params)
        if body is not None:
            self.definitions[key] = names
            mismatch = any(other != names for other in self.prototypes.get(key, ()))
        else:
            self.prototypes.setdefault(key, set()).add(names)
            mismatch = self.definitions.get(key, names) != names
        if mismatch:
            report(loc, "barr-c-" + SIGNATURE, "BARR-C " + SIGNATURE,
                   f"関数 {fn} のプロトタイプ宣言と定義で仮引数の名前を一致させてください")

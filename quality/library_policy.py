"""Check library calls and pointer arguments in the generated C translation unit."""
import re

from cases import HERE, read


# Also recognize C90 library functions redeclared by hand without a system header.
C90 = frozenset(" ".join(read(HERE / "name_rules.json")["functions"]).split())


def load_library_policy(path=HERE / "library_rule.json"):
    policy = read(path)
    if (policy["id"] != "LIB-001" or not policy["allow"] or "memcpy" in policy["allow"]
            or set(policy["termination"]) != {"abort", "exit", "_Exit", "quick_exit"}
            or not set(policy["allow"]).isdisjoint(policy["termination"])
            or not set(policy["allow"]) <= C90):
        raise ValueError("Invalid LIB-001 policy")
    if policy.get("pointer_check") != {
            "rule": "MISRA 21.15", "void_pointer": "LIB-002",
            "functions": ["memmove", "memcpy", "memcmp"]}:
        raise ValueError("Invalid MISRA 21.15 / LIB-002 policy")
    if policy.get("size_check") != {"id": "LIB-003", "functions": ["memmove", "memset"]}:
        raise ValueError("Invalid LIB-003 policy")
    for spec in policy["allow"].values():
        if not spec["purpose"] or not spec["condition"] or not spec["uses"]:
            raise ValueError("Missing LIB-001 usage conditions")
        for owner, pattern in spec["uses"].items():
            re.compile(owner)
            re.compile(pattern)
    return policy


def _type(node):
    info = node.get("type", {})
    return info.get("desugaredQualType", info.get("qualType", ""))


def _pointee(pointer, aliases):
    # Clang keeps typedef spellings inside pointer types even with desugaring.
    # Strip only the qualifiers on the directly referenced type.
    base, star, _ = pointer.rpartition("*")
    if not star:
        return ""
    seen = set()
    while True:
        if "*" in base:
            return base.rsplit("*", 1)[0].strip() + " *"
        base = " ".join(word for word in base.split() if word not in ("const", "volatile", "restrict"))
        if base not in aliases or base in seen:
            return base
        seen.add(base)
        base = aliases[base]


class LibraryCheck:
    """Clang emits children before their enclosing FunctionDecl in object_hook."""

    def __init__(self, policy, paths, report):
        self.allowed = policy["allow"]
        self.pointer_check = policy["pointer_check"]
        self.size_check = policy["size_check"]
        self.aliases = {}
        # Termination functions also include names introduced after C90.
        self.known = C90.union(policy["termination"])
        self.paths = paths
        self.report = report
        self.external = set()
        self.refs = {}
        self.contents = {}

    def check_pointer_arguments(self, node):
        callee, *args = node["inner"]
        name = callee.get("memory_function")
        if not name or len(args) != 3:
            return
        loc = node["range"]["begin"]
        if name in self.size_check["functions"] and args[2].get("explicit_zero"):
            self.report(loc, "clang-memory-zero-size", self.size_check["id"],
                        f"{name} に 0 バイトを指定しないでください")
        if name not in self.pointer_check["functions"]:
            return
        types = [_pointee(arg.get("before_conversion", _type(arg)), self.aliases) for arg in args[:2]]
        if "void" in types or any(arg.get("via_void") for arg in args[:2]):
            self.report(loc, "clang-memory-void-pointer", self.pointer_check["void_pointer"],
                        f"{name} の引数で void * を経由せず、型を保持してください")
        elif not all(types) or types[0] != types[1]:
            self.report(loc, "clang-memory-pointer-types", self.pointer_check["rule"],
                        f"{name} の参照先の型をそろえてください ({types[0]} / {types[1]})")

    def observe(self, node, kind):
        # The AST reader discards each child subtree immediately after this callback.
        if kind == "TypedefDecl" and node.get("name") and "type" in node:
            self.aliases[node["name"]] = _type(node)
        elif kind == "IntegerLiteral" and node["value"] == "0":
            node["explicit_zero"] = True
        elif kind in ("ImplicitCastExpr", "CStyleCastExpr"):
            child = node["inner"][0]
            if child.get("explicit_zero"):
                node["explicit_zero"] = True
            if "memory_function" in child:
                node["memory_function"] = child["memory_function"]
            # Ignore conversion to the library prototype, but preserve array decay
            # and explicit byte casts. Keep evidence of void * in a cast chain.
            if kind == "ImplicitCastExpr" and node["castKind"] in ("BitCast", "NoOp"):
                node["before_conversion"] = child.get("before_conversion", _type(child))
            if child.get("via_void") or (kind == "CStyleCastExpr" and
                    (_pointee(_type(node), self.aliases) == "void" or
                     _pointee(_type(child), self.aliases) == "void")):
                node["via_void"] = True
        elif kind == "CallExpr":
            self.check_pointer_arguments(node)

        if kind == "FunctionDecl" and "loc" in node:
            loc = node["loc"]
            if loc.get("expansionLoc", loc).get("path") not in self.paths:
                self.external.add(node["id"])
            self.finish(node.get("name", ""))
        elif kind == "DeclRefExpr":
            decl = node.get("referencedDecl", {})
            if decl.get("kind") != "FunctionDecl":
                return
            name = decl["name"]
            if name not in self.known and decl["id"] not in self.external and not name.startswith("__builtin_"):
                return
            loc = node["range"]["begin"]
            where = loc.get("expansionLoc", loc)
            if where.get("path") not in self.paths:
                return
            if name in self.pointer_check["functions"] or name in self.size_check["functions"]:
                node["memory_function"] = name
            if name not in self.allowed:
                self.report(loc, "clang-library-forbidden", "LIB-001", f"許可リスト外の関数です: {name}")
            else:
                self.refs[where["path"], where["offset"]] = (loc, name, "")
        elif kind == "CallExpr" and self.refs:
            start, end = node["range"]["begin"], node["range"]["end"]
            key = start.get("path"), start.get("offset")
            if key in self.refs and end.get("path") == key[0]:
                path, offset = key
                if path not in self.contents:
                    self.contents[path] = path.read_bytes()
                code = self.contents[path][offset:end["offset"] + end["tokLen"]].decode("utf-8")
                loc, name, _ = self.refs[key]
                self.refs[key] = (loc, name, re.sub(r"\s+", "", code))

    def finish(self, owner=""):
        for loc, name, call in self.refs.values():
            if not any(re.fullmatch(fn, owner) and re.fullmatch(expr, call)
                       for fn, expr in self.allowed[name]["uses"].items()):
                self.report(loc, "clang-library-review", "LIB-001",
                            f"{name} の用途を確認してください: {owner or 'ファイルスコープ'}")
        self.refs.clear()

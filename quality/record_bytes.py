"""BARR-C 5.5: reject direct record/byte conversions in generated C."""
import re

COPY, FIELDS = RULES = ("5.5.a", "5.5.b")
DIAG = "barr-c-" + COPY
COPIES = {"memcpy", "memmove", "__builtin_memcpy", "__builtin_memmove"}
QUALIFIERS = re.compile(r"\b(?:const|volatile|restrict)\b")
ARRAYS = re.compile(r"\[[^]]*\]")


class RecordChecks:
    def __init__(self, targets, files):
        targets.update({COPY:0, FIELDS:len(files)})
        self.targets = targets
        self.seen = set()

    def unit(self):
        self.aliases = {}
        self.types = {}

    def first(self, path, loc, role):
        key = path, loc["offset"], role
        if key in self.seen:
            return False
        self.seen.add(key)
        return True

    def pointee(self, node):
        info = node.get("type", {})
        name = info.get("desugaredQualType", info.get("qualType", ""))
        if name not in self.types:
            self.types[name] = self.resolve(name)
        return self.types[name]

    def resolve(self, name):
        # Clang preserves typedefs beneath a pointer, including anonymous
        # records. &array has type T (*)[N]; &pointer is a different object.
        depth = 0
        seen = set()
        while name not in seen:
            seen.add(name)
            name = " ".join(QUALIFIERS.sub("", name).split())
            name = ARRAYS.sub("", name).replace("(*)", "*").strip()
            depth += name.count("*")
            if depth > 1:
                return None
            name = name.rstrip("* ").strip()
            if name not in self.aliases:
                break
            name = self.aliases[name]
        if depth != 1:
            return None
        if name.startswith(("struct ", "union ")):
            return "record"
        if name in ("char", "signed char", "unsigned char"):
            return "byte"
        if name == "void":
            return "void"
        return None

    def origin(self, node):
        return node.get("record_origin") or self.pointee(node)

    def observe(self, node, kind, children, paths, report):
        if kind == "TypedefDecl" and node.get("name") and "type" in node:
            # For typedef struct { ... } T, desugaredQualType can be T itself.
            self.aliases[node["name"]] = node["type"]["qualType"]
            self.types.clear()
            return
        if kind == "DeclRefExpr":
            ref = node.get("referencedDecl", {})
            if ref.get("kind") == "FunctionDecl" and ref.get("name") in COPIES:
                node["record_copy_call"] = True
            return
        if kind in ("CStyleCastExpr", "ImplicitCastExpr") and children:
            child = children[0]
            if child.get("record_copy_call"):
                node["record_copy_call"] = True
                return
            if node.get("castKind") not in ("BitCast", "NoOp", "ArrayToPointerDecay"):
                return
            left = self.pointee(node)
            right = self.origin(child)
            if child.get("record_conversion"):
                node["record_conversion"] = True
                return
            # Preserve the source through the library's implicit void * and
            # through (void *) inside a single expression, not across statements.
            if left == "void":
                node["record_origin"] = right
                return
            if kind == "ImplicitCastExpr" and {left, right} != {"record", "byte"}:
                return
        elif kind == "CallExpr" and len(children) == 4 and children[0].get("record_copy_call"):
            dest, src = children[1:3]
            if dest.get("record_conversion") or src.get("record_conversion"):
                return  # The cast has already identified this conversion.
            left, right = self.origin(dest), self.origin(src)
        else:
            return
        if not {left, right}.intersection(("record", "byte")):
            return
        begin = node["range"]["begin"]
        loc = begin.get("expansionLoc", begin)
        path = loc.get("path")
        if path not in paths or not self.first(path, loc, kind):
            return
        self.targets[COPY] += 1
        if {left, right} == {"record", "byte"}:
            node["record_conversion"] = True
            report(begin, DIAG, "BARR-C " + COPY,
                   "構造体・共用体全体とバイト列を直接変換せず、メンバー単位で処理してください")

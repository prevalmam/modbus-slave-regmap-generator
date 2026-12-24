"""BARR-C 5.1 for types declared in generated C and headers."""
import re

from header_checks import INTERNAL

NAME, ALIAS, PREFIX = RULES = ("5.1.a", "5.1.b", "5.1.c")
TYPE_NAME = re.compile(r"[a-z][a-z0-9_]*_t")


class TypeChecks:
    def __init__(self, targets):
        targets.update(dict.fromkeys(RULES, 0))
        self.targets = targets
        self.seen = set()

    def unit(self):
        # Named tag definitions may be followed by a separate typedef.
        self.definitions = {}
        self.aliases = set()

    def observe(self, node, kind, paths, report):
        if kind not in ("TypedefDecl", "RecordDecl", "EnumDecl") or node.get("isImplicit"):
            return
        loc = node.get("loc", {})
        where = loc.get("expansionLoc", loc)
        path = where.get("path")
        if path not in paths:
            return
        name = node.get("name")
        key = path, where["offset"], kind
        if kind == "TypedefDecl":
            self.aliases.add(node["type"]["qualType"])
        if key in self.seen:
            return
        self.seen.add(key)
        if kind == "TypedefDecl":
            self.targets[NAME] += 1
            if not TYPE_NAME.fullmatch(name):
                report(loc, "barr-c-" + NAME, "BARR-C " + NAME,
                       f"型名 {name} は英小文字で始め、英小文字・数字・_ を使い _t で終えてください")
            if path.suffix == ".h" and path.name not in INTERNAL:
                self.targets[PREFIX] += 1
                if not name.startswith("modbus_"):
                    report(loc, "barr-c-" + PREFIX, "BARR-C " + PREFIX,
                           f"公開型 {name} の先頭に modbus_ を付けてください")
            return
        if kind == "RecordDecl" and not node.get("completeDefinition"):
            return
        if kind == "EnumDecl" and not node.get("inner"):
            return
        self.targets[ALIAS] += 1
        # The generator uses anonymous structs for one-off conversion tables.
        if name:
            self.definitions[node.get("tagUsed", "enum") + " " + name] = loc

    def finish(self, report):
        for tag, loc in self.definitions.items():
            if tag not in self.aliases:
                report(loc, "barr-c-" + ALIAS, "BARR-C " + ALIAS,
                       f"{tag} は typedef で型名を定義してください")

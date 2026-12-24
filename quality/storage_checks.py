"""Project rules for generated object storage and linkage, using Clang declarations."""

import re

import boolean_checks

STATIC, GLOBAL, LINKAGE = RULES = ("NAME-005", "NAME-006", "LINK-001")
INITIALIZER = "7.2.d"
POINTER_RULES = ("7.1.k", "7.1.l", INITIALIZER)
COMBINED = "7.1.o"
PREFIX_RULES = (COMBINED,)


def object_type(info, aliases):
    """Return pointer depth and whether the object or pointee is modbus_bool_t."""
    # Clang already adjusts array parameters. Qualifiers belong to individual
    # pointer levels; stars in function arguments or return types do not.
    spelling = info.get("qualType", "")
    spelling = re.sub(r"\b(?:const|volatile|restrict)\b", "", spelling).strip()
    abstract = re.search(r"(?:\(\s*\*[\s*]*)+", spelling)
    if abstract:
        # The innermost group identifies the object, even for a pointer to a
        # function returning a function pointer. An inner [ denotes an array.
        inner = abstract[0].rsplit("(", 1)[1]
        return (inner.count("*") if spelling[abstract.end():].startswith(")") else 0), False
    if spelling.endswith(("]", ")")):
        return 0, False
    base = spelling.partition("*")[0].strip()
    depth, is_bool = aliases.get(base, (0, False))
    return spelling.count("*") + depth, base == boolean_checks.BOOL or is_bool


class StorageChecks:
    def __init__(self, targets, pointer_targets=None, bool_targets=None, prefix_targets=None):
        self.targets = {}
        for output, keys in ((targets, RULES), (pointer_targets, POINTER_RULES),
                             (bool_targets, (boolean_checks.PREFIX,)), (prefix_targets, PREFIX_RULES)):
            if output is not None:
                output.update(dict.fromkeys(keys, 0))
                self.targets.update(dict.fromkeys(keys, output))
        self.seen = set()

    def unit(self):
        # Clang declaration IDs have meaning only within one translation unit.
        self.internal = set()
        self.aliases = {}

    def count(self, rule, loc, name):
        key = rule, loc["path"], loc["offset"], name
        if rule not in self.targets or key in self.seen:
            return False
        self.seen.add(key)
        self.targets[rule][rule] += 1
        return True

    def prefix(self, node, loc, name, report, depth, is_bool):
        static = node.get("id") in self.internal
        pointer = depth in (1, 2)
        is_bool = is_bool and depth <= 2
        parts = ("s" if static else "", "p" * depth if pointer else "", "b" if is_bool else "")
        required = "".join(parts) + "_"
        rules = []
        if sum(map(bool, parts)) >= 2:
            rules.append(COMBINED)
        if pointer:
            rules.append(POINTER_RULES[depth - 1])
        if is_bool:
            rules.append(boolean_checks.PREFIX)
        if node.get("storageClass") == "static":
            rules.append(STATIC)
        active = [key for key in rules if self.count(key, loc, name)]
        if not active or name.startswith(required):
            return
        # One declaration, one diagnostic. Keep all associated rule verdicts
        # even when only a subset of the checks was enabled for this run.
        key = active[0]
        diagnostic = "clang-" + key if key == STATIC else "barr-c-" + key
        custom = key if key == STATIC else "BARR-C " + key
        hit = report(loc, diagnostic, custom, f"変数名 {name} の先頭に {required} を付けてください")
        if len(active) > 1:
            hit["prefix_rules"] = [r if r == STATIC else "BARR-C " + r for r in active[1:]]

    def observe(self, node, kind, children, paths, report):
        if kind == "TypedefDecl" and "type" in node and node.get("name"):
            # Preserve the named Boolean type even when it shares an integer representation.
            self.aliases[node["name"]] = object_type(node["type"], self.aliases)
            return
        if kind == "TranslationUnitDecl":
            # Only direct children are file-scope declarations. Block-scope
            # extern declarations were already handled at their own nodes.
            for item in children:
                if item.get("kind") == "VarDecl" and item.get("storageClass") != "extern":
                    self.linkage(item, paths, report)
            return
        if kind not in ("VarDecl", "ParmVarDecl", "FieldDecl") or node.get("isImplicit"):
            return
        storage = node.get("storageClass")
        if kind == "VarDecl":
            # extern can redeclare a visible file-scope static object.
            if storage == "static" or node.get("previousDecl") in self.internal:
                self.internal.add(node["id"])
            if storage == "extern":
                self.linkage(node, paths, report)
        loc = node.get("loc", {})
        loc = loc.get("expansionLoc", loc)
        name = node.get("name")
        if not name or loc.get("path") not in paths:
            return
        depth, is_bool = object_type(node["type"], self.aliases)
        self.prefix(node, loc, name, report, depth, is_bool)
        # Check the initializer on the declaration, including static objects
        # that C would implicitly zero. MISRA 11.9 checks null expressions.
        if (kind == "VarDecl" and depth and (storage != "extern" or "init" in node)
                and self.count(INITIALIZER, loc, name) and "init" not in node):
            report(loc, "barr-c-" + INITIALIZER, "BARR-C " + INITIALIZER,
                   f"ポインタ変数 {name} は定義時に参照先または (void *)0 で初期化してください")
        if self.count(GLOBAL, loc, name) and name.startswith("g_"):
            report(loc, "clang-" + GLOBAL, GLOBAL, f"変数名 {name} の先頭に g_ は使用できません")

    def linkage(self, node, paths, report):
        loc = node.get("loc", {})
        loc = loc.get("expansionLoc", loc)
        name = node.get("name")
        if (name and loc.get("path") in paths and not node.get("isImplicit")
                and self.count(LINKAGE, loc, name) and node["id"] not in self.internal):
            report(loc, "clang-" + LINKAGE, LINKAGE, f"変数 {name} に外部リンケージを持たせないでください")

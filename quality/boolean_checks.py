"""BARR-C 5.6 and 7.1.m: internal flags, Boolean conversions and name prefixes."""
import re

from preprocessor import LEX, logical_lines

FLAGS, CONVERT, PREFIX = RULES = ("5.6.a", "5.6.b", "7.1.m")
BOOL = "modbus_bool_t"
COMPARISONS = {"==", "!=", "<", ">", "<=", ">="}
# Scope is part of the rule: user-supplied register names and status codes
# may legitimately have any of the same spellings.
# Keep the earlier flag names for 5.6.a so a regression of both the type
# and the prefix cannot bypass the type check.
VALID = {"valid", "b_is_valid"}
REPAIRED = {"repaired", "b_is_repaired"}
SAME = {"same", "b_is_same"}
LOCALS = {
    "modbus_string_field_is_valid": VALID | {"found_nul", "b_has_nul"},
    "slave_is_valid_string_value": VALID,
    "is_same_string_field": SAME | {"finished", "b_is_finished"},
    "is_same_binary_field": SAME,
    "modbus_parse_and_reply": {"valid_frame", "b_is_frame_valid"},
    "modbus_send_echo_response": {"is_valid", "b_is_valid"},
    "modbus_validate_crc": {"result", "b_is_crc_valid"},
    "modbus_write_guard_entry_is_busy": {"result", "b_is_busy"},
    "nvm_entry_is_valid": VALID,
    "validate_uint16_data": VALID,
    "validate_uint32_data": VALID,
    "validate_float_data": VALID,
    "validate_string_data": VALID,
    "nvm_data_is_valid": VALID,
    "nvm_restore_entry": VALID | REPAIRED,
    "modbus_register_nvm_restore": REPAIRED,
    "nvm_storage_is_ready": {"ready", "b_is_ready"},
    "commit_write_values": SAME | {"nvm_changed", "b_has_nvm_changes"},
}
LOCAL_NAMES = set().union(*LOCALS.values())
PACKERS = {"bit_pack_16_t", "bit_pack_32_t"}
MACRO = re.compile(r"#\s*define\s+(MODBUS_TRUE|MODBUS_FALSE)\s+\(\s*\(\s*modbus_bool_t\s*\)\s*([01])U\s*\)")
CAST = re.compile(r"\(\s*modbus_bool_t\s*\)")


def typename(node):
    return node.get("type", {}).get("qualType", "").removeprefix("const ").removeprefix("volatile ")


def boolean(node):
    if "bool_value" in node:
        return node["bool_value"]
    return typename(node) == BOOL


class BooleanChecks:
    def __init__(self, targets, work, files, issues):
        self.targets = targets
        targets.update(dict.fromkeys(RULES, 0))
        self.seen = set()
        self.macros = set()
        for filename in files:
            path = (work / filename).resolve()
            text = path.read_text(encoding="utf-8-sig")
            if BOOL not in text:
                continue
            # Inspect unused cast macros too. Count the definition once, not
            # each of its expansions. Only the two generated constants qualify.
            for line, source in logical_lines(text):
                if not re.match(r"#\s*define\b", source) or not CAST.search(LEX.sub(" ", source)):
                    continue
                self.macros.add((path, line))
                match = MACRO.fullmatch(source)
                if match and match[2] == ("1" if match[1] == "MODBUS_TRUE" else "0"):
                    continue
                targets[CONVERT] += 1
                issues.append(dict(diagnostic="barr-c-" + CONVERT, custom="BARR-C " + CONVERT,
                                   file=path.name, line=line, column=1, source=source, severity="error",
                                   message="modbus_bool_t へのキャストは MODBUS_FALSE と MODBUS_TRUE の定義に限定してください"))

    def unit(self):
        self.records = {}
        self.pack_flags = {}

    def check(self, key, loc, passed, paths, report):
        where = loc.get("expansionLoc", loc)
        token = where.get("path"), where.get("offset"), key
        if token[0] not in paths or token in self.seen:
            return
        self.seen.add(token)
        self.targets[key] += 1
        if not passed:
            message = ("生成器の真偽フラグは modbus_bool_t で宣言してください" if key == FLAGS else
                       "真偽値への変換にはキャストや数値の直接代入を使わず、比較式を使ってください")
            report(loc, "barr-c-" + key, "BARR-C " + key, message)

    def fields(self, name, fields, paths, report):
        for index, field in enumerate(fields):
            member = field.get("name", "")
            if ((name in PACKERS and member in VALID) or
                    (name == "modbus_write_plan_t" and re.fullmatch(r"(?:b_is_)?group_\w+_affected", member))):
                if name in PACKERS and typename(field) == BOOL:
                    self.pack_flags[name] = index
                self.check(FLAGS, field["loc"], typename(field) == BOOL, paths, report)

    def observe(self, node, kind, children, paths, sources, report):
        name = node.get("name")
        if kind == "RecordDecl" and node.get("completeDefinition"):
            fields = [c for c in children if c.get("kind") == "FieldDecl"]
            self.records[node["id"]] = fields
            self.fields(name, fields, paths, report)
        elif kind == "TypedefDecl" and name in PACKERS | {"modbus_write_plan_t"}:
            # Clang 22 moved the owned tag from ElaboratedType to RecordType.
            # Only follow the type defined by this typedef, never a nested type.
            child = children[0] if children else {}
            tag = None
            if child.get("kind") == "ElaboratedType":
                tag = child.get("ownedTagDecl", {}).get("id")
            elif child.get("kind") == "RecordType" and child.get("isTagOwned"):
                tag = child.get("decl", {}).get("id")
            if tag not in self.records:
                raise ValueError(f"BARR-C 5.6.a/5.6.b: cannot resolve Clang record for {name}")
            self.fields(name, self.records[tag], paths, report)
        elif kind == "TranslationUnitDecl":
            for child in children:
                if child.get("kind") == "VarDecl" and child.get("name") in ("s_nvm_dirty", "s_b_is_nvm_dirty", "sb_is_nvm_pending"):
                    self.check(FLAGS, child["loc"], typename(child) == BOOL, paths, report)
            return

        # The shared JSON reader visits the enclosing function last. Keep only
        # the candidate local names and the outcome of each return expression.
        if kind == "VarDecl" and name in LOCAL_NAMES and "loc" in node:
            node["bool_locals"] = [(name, node["loc"], typename(node) == BOOL)]
        if kind == "ReturnStmt" and children and not children[0].get("bool_cast_error"):
            node["bool_returns"] = [(node["range"]["begin"], boolean(children[0]))]
        for child in children:
            for key in ("bool_locals", "bool_returns"):
                if key in child:
                    node.setdefault(key, []).extend(child.pop(key))
        if kind == "FunctionDecl":
            for local, loc, passed in node.pop("bool_locals", ()):
                if local in LOCALS.get(name, ()):
                    self.check(FLAGS, loc, passed, paths, report)
            returns = node.pop("bool_returns", ())
            if typename(node).startswith(BOOL + " ("):
                for loc, passed in returns:
                    self.check(CONVERT, loc, passed, paths, report)
            return
        if not children:
            return
        first = children[0]
        op = node.get("opcode")
        if kind == "ImplicitCastExpr" or (kind == "InitListExpr" and typename(node) == BOOL):
            node["bool_value"] = boolean(first)
            if first.get("bool_cast_error"):
                node["bool_cast_error"] = True
        elif kind == "CStyleCastExpr" and typename(node) == BOOL:
            loc = node["range"]["begin"]
            spelled = loc.get("spellingLoc", {})
            path = spelled.get("path")
            if path in paths:
                if path not in sources:
                    sources[path] = path.read_bytes()
                if (path, sources[path].count(b"\n", 0, spelled["offset"])+1) in self.macros:
                    return
            self.check(CONVERT, loc, False, paths, report)
            node["bool_cast_error"] = True
        elif kind == "BinaryOperator" and op in COMPARISONS:
            node["bool_value"] = True
        elif kind == "ConditionalOperator" or (kind == "BinaryOperator" and op in ("&&", "||")):
            node["bool_value"] = all(boolean(child) for child in children)
        elif kind == "UnaryOperator" and op == "!":
            node["bool_value"] = boolean(first)
        elif kind == "InitListExpr" and typename(node) in self.pack_flags:
            index = self.pack_flags[typename(node)]
            if index >= len(children):
                return
            value = children[index]
            if not value.get("bool_cast_error") and value.get("kind") != "ImplicitValueInitExpr":
                self.check(CONVERT, value["range"]["begin"], boolean(value), paths, report)
        elif ((kind == "VarDecl" and node.get("init") and typename(node) == BOOL) or
              (op == "=" and typename(first) == BOOL)):
            value = children[-1]
            if not value.get("bool_cast_error"):
                self.check(CONVERT, value["range"]["begin"], boolean(value), paths, report)
        elif kind == "CompoundAssignOperator" and typename(first) == BOOL:
            self.check(CONVERT, node["range"]["begin"], False, paths, report)

"""Clang checks for assignment and short-circuit operands."""
from cases import HERE, read


def load_short_circuit_rule(path=HERE / "short_circuit_rule.json"):
    rule = read(path)
    if rule != {"id": "FLOW-008", "engine": "clang", "check": "BinaryOperator.logical-rhs-no-call",
                "severity": "error", "allow_deviation": False}:
        raise ValueError("Invalid FLOW-008 configuration")
    return rule


def assignment_value_used(parent, index, count):
    """The initializer and increment of a for loop discard their results."""
    if parent in ("CompoundStmt", "LabelStmt", "DefaultStmt"):
        return False
    if parent in ("IfStmt", "WhileStmt", "SwitchStmt", "CaseStmt"):
        return index == 0
    if parent == "DoStmt":
        return index == count - 1
    if parent == "ForStmt":
        return index == 2
    return True


def load_return_rule(path=HERE / "return_rule.json"):
    rule = read(path)
    allowed = rule.get("allow_void_cast", {})
    if (rule.get("id") != "RETURN-001" or rule.get("engine") != "clang"
            or rule.get("check") != "discarded-result" or rule.get("severity") != "error"
            or set(allowed) != {"memmove", "memset", "modbus_append_crc"}
            or not all(isinstance(v, str) and v.strip() for v in allowed.values())):
        raise ValueError("Invalid RETURN-001 configuration")
    return rule


def check_discarded(node, kind, children, canonical, report, rule):
    """Carry an unused result up through casts until its enclosing statement."""
    if kind == "DeclRefExpr":
        decl = node.get("referencedDecl", {})
        if decl.get("kind") == "FunctionDecl":
            node["direct_call_name"] = decl["name"]
    elif kind == "ImplicitCastExpr" and node.get("castKind") == "FunctionToPointerDecay":
        node["direct_call_name"] = children[0].get("direct_call_name")
    elif kind == "CallExpr" and canonical(node) != "void":
        name = children[0].get("direct_call_name")
        node["unused_results"] = [(node["range"]["begin"], name)]
    for i, child in enumerate(children):
        pending = child.pop("unused_results", None)
        if not pending:
            continue
        explicit = kind == "CStyleCastExpr" and canonical(node) == "void"
        comma = kind == "BinaryOperator" and node.get("opcode") == ","
        if not explicit and (kind in ("ImplicitCastExpr", "CStyleCastExpr")
                             or (kind == "ConditionalOperator" and i > 0) or (comma and i == 1)):
            node.setdefault("unused_results", []).extend(pending)
        elif explicit or comma or not assignment_value_used(kind, i, len(children)):
            for loc, name in pending:
                if explicit and name in rule["allow_void_cast"]:
                    continue
                reason = "許可された読み捨てには (void) が必要です" if name in rule["allow_void_cast"] else "戻り値を使ってください"
                report(loc, "clang-discarded-result", rule["id"],
                       f"{name or '関数ポインタ経由の呼び出し'} の{reason}")

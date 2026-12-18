"""Checks of generated C89 control expressions, using declaration identity for writes."""

from cases import HERE, read


def load_break_rule(path=HERE / "break_rule.json"):
    rule = read(path)
    if rule != {"id": "FLOW-007", "engine": "clang", "check": "BreakStmt.switch-only",
                "severity": "error", "allow_deviation": False}:
        raise ValueError("Invalid FLOW-007 configuration")
    return rule


def check_clause_ends(node, kind, children, report):
    # Clang nests consecutive labels. Their innermost statement starts one
    # clause, which may then continue in siblings of the outermost label.
    if kind == "BreakStmt":
        node["ends_break"] = True
    elif kind in ("CaseStmt", "DefaultStmt"):
        node["case_label"] = children[-1].get("case_label", node["range"]["begin"])
        node["ends_break"] = children[-1].get("ends_break", False)
    elif kind == "SwitchStmt" and children and "case_label" in children[-1]:
        if not children[-1].get("ends_break"):
            report(children[-1]["case_label"], "clang-switch-break", "MISRA 16.3",
                   "分岐の末尾に無条件の break を置いてください")
    elif kind == "CompoundStmt" and children:
        # Only a plain block can forward its final break. A conditional,
        # nested switch or loop cannot terminate the surrounding clause.
        node["ends_break"] = children[-1].get("ends_break", False)
        label = None
        for index, child in enumerate(children):
            if "case_label" in child:
                label = child["case_label"]
            if index + 1 < len(children) and "case_label" not in children[index + 1]:
                continue
            if label and not child.get("ends_break"):
                report(label, "clang-switch-break", "MISRA 16.3",
                       "処理を共有する case は続けて並べ、各分岐の末尾に無条件の break を置いてください")


def check_breaks(node, kind, children, report, rule):
    check_clause_ends(node, kind, children, report)
    # Clang is visited in post-order. Each switch or loop consumes only the
    # breaks that were not already handled by a closer switch or loop.
    if kind == "BreakStmt":
        node["breaks"] = [node["range"]["begin"]]
    for child in children:
        if "breaks" not in child:
            continue
        if kind == "SwitchStmt":
            continue
        if kind in ("ForStmt", "WhileStmt", "DoStmt"):
            for location in child["breaks"]:
                report(location, "clang-loop-break", rule["id"],
                       "break は switch を抜ける場合だけ使い、ループの終了は継続条件で表してください")
        else:
            node.setdefault("breaks", []).extend(child["breaks"])


CONDITIONS = {"IfStmt": 0, "WhileStmt": 0, "DoStmt": -1, "ForStmt": 2}
BOOLEAN_OPS = {"==", "!=", "<", "<=", ">", ">=", "&&", "||", "!"}
CONSTANT_OPS = BOOLEAN_OPS | {"+", "-", "*", "/", "%", "~", "&", "|", "^", "<<", ">>"}


def check_writes(children, report):
    # Clang C89: init, condition variable (empty), test, update, statement.
    init, _, test, update, body = children
    counters = {ref["id"] for ref, _ in update.get("writes", [])}
    tested = test.get("reads", set())
    if not counters:
        counters = {ref["id"] for ref, _ in init.get("writes", []) if ref["id"] in tested}
    for ref, location in body.get("writes", []):
        name = ref["name"]
        if ref["id"] in counters:
            report(location, "clang-for-counter-write", "MISRA 14.2",
                   f"for 本体でカウンタ {name} を変更せず、更新式で進めてください")
        elif ref["id"] in tested:
            info = ref["type"]
            typ = info.get("desugaredQualType", info["qualType"])
            if typ == "_Bool":
                continue
            # Plain integers and the standard fixed-width integer types used by
            # the generator are not Boolean flags. Review other named types.
            spelling = info["qualType"].split()[-1]
            if spelling in {"int", "char", "short", "long", "unsigned", "signed",
                            "int8_t", "uint8_t", "int16_t", "uint16_t", "int32_t", "uint32_t"}:
                report(location, "clang-for-condition-write", "MISRA 14.2",
                       f"for の終了判定に使う整数 {name} を本体で変更しています。while を検討してください")
            else:
                report(location, "clang-for-flag-review", "MISRA 14.2",
                       f"for の終了判定に使う {name} が真偽を表すフラグか確認してください")


def observe_control(node, kind, children, report):
    op = node.get("opcode")
    if kind == "DeclRefExpr":
        ref = node["referencedDecl"]
        if ref["kind"] in ("VarDecl", "ParmVarDecl"):
            node["reads"] = {ref["id"]}
    if children and (op in ("=", "++", "--") or kind == "CompoundAssignOperator"):
        target = children[0]
        if target.get("kind") == "DeclRefExpr":
            node["writes"] = [(target["referencedDecl"], target["range"]["begin"])]

    if kind in ("IntegerLiteral", "FloatingLiteral", "CharacterLiteral"):
        node["fixed"] = True
    elif kind == "ImplicitCastExpr" and children:
        node["fixed"] = children[0].get("fixed", False)
    elif kind in ("BinaryOperator", "UnaryOperator") and op in CONSTANT_OPS:
        node["fixed"] = all(c.get("fixed") for c in children)

    if kind in CONDITIONS:
        condition = children[CONDITIONS[kind]]
        if kind == "ForStmt":
            check_writes(children, report)
        if condition:
            check_condition(kind, condition, report)

    # Preserve only the summaries needed for enclosing for loops. Do not
    # propagate all variable references through large global initializers.
    if kind not in ("FunctionDecl", "TranslationUnitDecl"):
        for child in children:
            if "reads" in child and not kind.endswith(("Decl", "Stmt")):
                node.setdefault("reads", set()).update(child["reads"])
            if "writes" in child:
                node.setdefault("writes", []).extend(child["writes"])


def check_condition(kind, expr, report):
    # A missing for condition, while (1) and do ... while (0) are deliberate
    # loop idioms. Other tool diagnostics are independent of this check.
    if kind != "IfStmt" and expr["kind"] == "IntegerLiteral":
        if expr["value"] == "1" or (kind == "DoStmt" and expr["value"] == "0"):
            return
    location = expr["range"]["begin"]
    if expr.get("fixed"):
        report(location, "clang-constant-condition", "MISRA 14.3",
               "定数だけで結果が決まる条件です。不要な分岐や繰り返しを見直してください")
    elif expr.get("opcode") not in BOOLEAN_OPS:
        info = expr.get("type", {})
        typ = info.get("desugaredQualType", info.get("qualType", ""))
        if typ != "_Bool":
            report(location, "clang-non-boolean-condition", "MISRA 14.4",
                   "分岐やループの条件には、数値を直接使わず比較式などで真偽を明示してください")

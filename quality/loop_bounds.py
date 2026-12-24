"""BARR-C 8.4.a: numeric literals in generated loop counters, bounds and steps."""

RULE = "8.4.a"
RELATIONS = {"<", "<=", ">", ">=", "==", "!="}
ARITHMETIC = {"+", "-", "*", "/", "%", "<<", ">>", "&", "|", "^"}
LOOPS = {"ForStmt", "WhileStmt", "DoStmt"}


def check_numbers(numbers, role, report):
    for loc in numbers:
        report(loc, "barr-c-" + RULE, "BARR-C " + RULE,
               f"ループの{role}に数値を直接書かず、意味を表す名前付き定数を使ってください")


def check_loop(node, kind, children, paths, report, targets):
    loc = node["range"]["begin"]
    if loc.get("expansionLoc", loc).get("path") not in paths:
        return
    if kind == "ForStmt":
        initial, _, test, step, body = children
    else:
        initial = step = {}
        test, body = children if kind == "WhileStmt" else reversed(children)
    # A comparison must involve a counter. In the same condition, tests on
    # status flags, data bytes and string contents are not loop bounds.
    bounds = test.get("bounds", [(test.get("counter_ids", ()), ())])
    tested = {key for ids, _ in bounds for key in ids}
    writes = [w for part in (step, test, body) for w in part.get("loop_writes", ())]
    counters = set()
    for key, reads, numbers, arithmetic in writes:
        if key not in tested:
            continue
        if arithmetic and key in reads:
            counters.add(key)
            check_numbers(numbers, "更新幅", report)
        elif not arithmetic and len(reads) == 1:
            # The generator also uses next = counter + delta; counter = next.
            for dest, operands, literals, math in writes:
                if math and dest in reads and key in operands:
                    counters.add(key)
                    check_numbers(literals, "更新幅", report)
    if not counters:
        return
    targets[RULE] += 1
    for ids, numbers in bounds:
        if counters.intersection(ids):
            check_numbers(numbers, "終了境界", report)
    starts = {key:nums for key, _, nums, _ in initial.get("loop_writes", ())}
    for key in counters.intersection(starts):
        check_numbers(starts[key], "開始値", report)
    node["prior_init"] = counters.difference(starts)


def check_preceding(children, report):
    # Only look through consecutive declarations and direct assignments in
    # the same block. Do not infer which branch ran or cross another loop.
    starts = {}
    for child in children:
        for key in child.get("prior_init", ()):
            check_numbers(starts.get(key, ()), "開始値", report)
        if child.get("kind") == "DeclStmt" or child.get("opcode") == "=":
            for key, _, numbers, _ in child.get("loop_writes", ()):
                starts[key] = numbers
        else:
            starts.clear()


def observe(node, kind, children, paths, report, targets):
    if kind in LOOPS:
        check_loop(node, kind, children, paths, report, targets)
        return  # Nested counters belong to their own loop.
    if kind == "CompoundStmt":
        check_preceding(children, report)
    if kind in ("FunctionDecl", "TranslationUnitDecl", "InitListExpr", "UnaryExprOrTypeTraitExpr"):
        return
    if kind in ("IntegerLiteral", "FloatingLiteral"):
        loc = node["range"]["begin"]
        if "expansionLoc" in loc:
            if not loc["expansionLoc"].get("isMacroArgExpansion"):
                return
            loc = loc["spellingLoc"]
        if float(node["value"]) != 0:
            node["loop_numbers"] = [loc]
        return
    if kind == "DeclRefExpr":
        ref = node["referencedDecl"]
        if ref["kind"] in ("VarDecl", "ParmVarDecl"):
            node["counter_ids"] = {ref["id"]}
        return
    op = node.get("opcode")
    # Propagate arithmetic through casts but not through calls, subscripts or
    # member accesses. sizeof and character constants supply no raw numbers.
    math = kind == "BinaryOperator" and op in ARITHMETIC
    if (math or op in RELATIONS or kind in ("ImplicitCastExpr", "CStyleCastExpr", "ConditionalOperator")
            or (kind == "UnaryOperator" and op in ("+", "-", "~", "++", "--"))):
        for child in children:
            if "counter_ids" in child:
                node.setdefault("counter_ids", set()).update(child["counter_ids"])
            if "loop_numbers" in child:
                node.setdefault("loop_numbers", []).extend(child["loop_numbers"])
            if math or child.get("counter_math"):
                node["counter_math"] = True
    if op in RELATIONS:
        node["bounds"] = [(node.get("counter_ids", ()), node.get("loop_numbers", ()))]
    for child in children:
        if "bounds" in child and op in ("&&", "||", "!"):
            node.setdefault("bounds", []).extend(child["bounds"])
        if "loop_writes" in child:
            node.setdefault("loop_writes", []).extend(child["loop_writes"])
    if kind == "VarDecl" and node.get("init") and children:
        key, expr = node["id"], children[-1]
    elif (op in ("=", "++", "--") or kind == "CompoundAssignOperator") and children[0].get("kind") == "DeclRefExpr":
        key, expr = children[0]["referencedDecl"]["id"], children[-1]
    else:
        return
    reads = expr.get("counter_ids", set())
    if op in ("++", "--") or kind == "CompoundAssignOperator":
        reads = reads | {key}
        math = True
    node.setdefault("loop_writes", []).append(
        (key, reads, expr.get("loop_numbers", ()), math or expr.get("counter_math", False)))

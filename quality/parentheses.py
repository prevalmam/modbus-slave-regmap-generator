"""Check expression grouping before the shared AST pass discards ParenExpr."""
PRECEDENCE = "1.4.a"
LOGICAL = "1.4.b"
RULES = (PRECEDENCE, LOGICAL)
CHAIN = "barr-c-1.4.b-chain"
ATOMS = {"DeclRefExpr", "IntegerLiteral", "FloatingLiteral", "CharacterLiteral", "StringLiteral"}
# Same binary precedence levels as MISRA 12.1. Assignment, comma and ?: have
# their own rules and are not binary subexpressions in this check.
LEVEL = {op: i for i, group in enumerate((
    ("||",), ("&&",), ("|",), ("^",), ("&",), ("==", "!="), ("<", ">", "<=", ">="),
    ("<<", ">>"), ("+", "-"), ("*", "/", "%"))) for op in group}


def operand(node):
    return node.get("grouping", node.get("opcode") if node.get("kind") == "BinaryOperator"
                    else node.get("kind"))


def operator_location(children, op, path, sources, fallback):
    """Use the outer operator, the same token as Cppcheck MISRA 12.1."""
    left = children[0]["range"]["end"]
    right = children[1]["range"]["begin"]
    left, right = left.get("expansionLoc", left), right.get("expansionLoc", right)
    if left.get("path") != path or right.get("path") != path:
        return fallback
    if path not in sources:
        sources[path] = path.read_bytes()
    raw = sources[path]
    pos = raw.find(op.encode("ascii"), left["offset"] + left["tokLen"], right["offset"])
    if pos < 0:
        return fallback
    return dict(path=path, offset=pos, col=pos-raw.rfind(b"\n", 0, pos))


def merge_misra(issues):
    """Use MISRA 12.1 at AST-confirmed binary operators; keep Clang-only findings.

    12.1 also reports sizeof, ?: and other out-of-scope expressions. Never copy
    all 12.1 findings or turn them into BARR waivers.
    """
    def key(hit):
        return hit["file"], hit["line"], hit["column"]

    misra = {key(h): h for h in issues if h["diagnostic"] == "misra-c2012-12.1"}
    for hit in issues:
        if hit["diagnostic"] == "barr-c-1.4.a" and key(hit) in misra:
            match = misra[key(hit)]
            hit.update(evidence=match["diagnostic"], message=match["message"])


def observe_parentheses(node, kind, children, paths, sources, report, targets):
    if kind == "ParenExpr" and children:
        # The shared AST reader returns this child in place of ParenExpr.
        children[0]["grouping"] = "parenthesized"
    elif kind == "ImplicitCastExpr" and children:
        node["grouping"] = operand(children[0])
    elif kind == "BinaryOperator" and node["opcode"] in LEVEL:
        start = node["range"]["begin"]
        path = start.get("expansionLoc", start).get("path")
        if path not in paths:
            return
        op = node["opcode"]
        targets[PRECEDENCE] += 1
        mixed = False
        for child in children:
            term = operand(child)
            loc = child["range"]["begin"]
            if not mixed and term in LEVEL and LEVEL[op] != LEVEL[term]:
                mixed = True
                report(operator_location(children, op, path, sources, loc), "barr-c-1.4.a", "BARR-C 1.4.a",
                       "優先順位の異なる二項演算を括弧で区切ってください")
            if op not in ("&&", "||"):
                continue
            targets[LOGICAL] += 1
            if term == op:
                # Child operations have already been inspected individually.
                report(loc, CHAIN, "BARR-C 1.4.b", "同じ論理演算子の連鎖")
            elif term != "parenthesized" and term not in ATOMS:
                report(loc, "barr-c-1.4.b", "BARR-C 1.4.b",
                       "論理演算子の複合オペランドを括弧で囲んでください")


def decide_chain(scenarios):
    matches = [s for s in scenarios if s["given"]["facts"] == {"same_logical_operator": True}
               and s["when"]["facts"] == {"intermediate_parentheses": False}]
    if len(matches) == 1 and matches[0]["id"] == "logical_chain" and matches[0]["then"]["decision"] == "accepted":
        return "ACCEPTED", "BARR-C 1.4.b  同じ論理演算子の連鎖 (logical_chain)"
    return "FAIL", "BARR-C 1.4.b  許容条件の一致なし"

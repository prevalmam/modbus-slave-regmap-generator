"""BARR-C function exits and chapter 8 in the post-order Clang traversal."""
from control_flow import CONDITIONS, CONSTANT_OPS
import loop_bounds
from octal import logical_source
from preprocessor import LEX

EXIT = "6.2.c"
DECLARATION = "8.1.a"
DEPTH = "8.2.b"
ALIGN = "8.3.a"
INFINITE = "8.4.c"
EMPTY_LOOP = "8.4.d"
EQUALITY = "8.6.a"
RULES = (EXIT, DECLARATION, DEPTH, ALIGN, loop_bounds.RULE, INFINITE, EMPTY_LOOP, EQUALITY)


def location(loc):
    return loc.get("expansionLoc", loc)


def observe_returns(node, kind, children, paths, report, targets):
    # Keep only the total and the shape of the last *direct* statement.
    # A return buried in an if, a label or another block cannot be the exit.
    if kind == "ReturnStmt":
        node["returns_value"] = bool(children)
        node["return_count"] = 1
    elif kind == "FunctionDecl":
        for body in children:
            if body.get("kind") == "CompoundStmt":
                node["exit_info"] = body.get("return_count", 0), body.get("final_return")
    elif kind == "TranslationUnitDecl":
        # Clang preserves the spelling of typedefs in function signatures.
        void_types = {"void"}
        for item in children:
            info = item.get("type", {})
            signature = info.get("desugaredQualType", info.get("qualType", ""))
            if item.get("kind") == "TypedefDecl" and signature == "void":
                void_types.add(item["name"])
            if "exit_info" not in item:
                continue
            loc = location(item.get("loc", {}))
            if loc.get("path") is None:
                raise ValueError("Missing Clang function location for " + EXIT)
            if loc["path"] not in paths:
                continue
            result, opening, tail = signature.partition("(")
            if not opening or not result.strip():
                raise ValueError("Missing Clang function type for " + EXIT)
            # void *(...) and void (*(...))(...) both return pointers.
            void = result.strip() in void_types and not tail.lstrip().startswith("*")
            count, final = item["exit_info"]
            targets[EXIT] += 1
            if (void and count == 0) or (count == 1 and final == (not void)):
                continue
            requirement = ("自然終了または最外層の末尾の return; 1 つ" if void else
                           "最外層の末尾に値を返す return 文 1 つ")
            report(loc, "barr-c-" + EXIT, "BARR-C " + EXIT,
                   f"関数 {item['name']} の終了方法は {requirement} としてください（return 文 {count} 個）")
    elif children:
        count = sum(c.get("return_count", 0) for c in children)
        if count:
            node["return_count"] = count
        if kind == "CompoundStmt" and children[-1].get("kind") == "ReturnStmt":
            node["final_return"] = children[-1]["returns_value"]


def observe_declarations(children, paths, report, targets):
    # Only direct VarDecl children are objects. File-scope declarations have
    # no DeclStmt; their declarators share the start of the type specifier.
    # Include spelling locations to distinguish separate declarations emitted
    # by a single macro expansion.
    declarations = {}
    for child in children:
        if child.get("kind") != "VarDecl" or child.get("isImplicit"):
            continue
        begin = child["range"]["begin"]
        loc = location(begin)
        if loc.get("path") not in paths:
            continue
        spelling = begin.get("spellingLoc", loc)
        key = (loc["path"], loc["offset"], spelling.get("path"), spelling["offset"])
        declarations.setdefault(key, []).append(child)
    targets[DECLARATION] += len(declarations)
    for variables in declarations.values():
        if len(variables) > 1:
            report(variables[0]["range"]["begin"], "barr-c-" + DECLARATION, "BARR-C " + DECLARATION,
                   f"1 つの宣言に {len(variables)} 個の変数があります。変数ごとに宣言を分けてください")


def column(loc, sources):
    loc = location(loc)
    path = loc["path"]
    if path not in sources:
        sources[path] = path.read_bytes()
    raw = sources[path]
    end = loc["offset"]
    return len(raw[raw.rfind(b"\n", 0, end) + 1:end].decode("utf-8").expandtabs(4)) + 1


def observe_depth(node, kind, children, paths, report, targets):
    # Keep only if locations and their relative depths. The IfStmt that is
    # the direct else child shares its parent's level, unlike else { if ... }.
    branches = []
    if kind == "IfStmt":
        start = node["range"]["begin"]
        if location(start).get("path") in paths:
            branches.append((start, 1))
    for i, child in enumerate(children):
        if "barr_ifs" not in child:
            continue
        nested = kind == "IfStmt" and not (i == 2 and child["kind"] == "IfStmt")
        for loc, depth in child.pop("barr_ifs"):
            branches.append((loc, depth + int(nested)))
    if kind == "FunctionDecl":
        targets[DEPTH] += len(branches)
        for loc, depth in branches:
            if depth > 2:
                report(loc, "barr-c-" + DEPTH, "BARR-C " + DEPTH,
                       f"if が {depth} 段です。2 段までに整理してください。3 段以上には事前承認が必要です")
    elif branches:
        node["barr_ifs"] = branches


def observe_alignment(kind, children, paths, sources, report, targets):
    # check_breaks has already removed breaks belonging to nested switches
    # and loops. Consecutive labels use the innermost (last) case/default.
    if kind not in ("CompoundStmt", "SwitchStmt"):
        return
    label = None
    for child in children:
        if "case_label" in child:
            label = child["case_label"]
        if label is None or location(label).get("path") not in paths:
            continue
        for loc in child.get("breaks", []):
            # The same location can also reach the outer compound when a
            # case is nested inside a block. Keep the nearest label only.
            if loc.get("barr_aligned") or location(loc).get("path") not in paths:
                continue
            loc["barr_aligned"] = True
            targets[ALIGN] += 1
            expected = column(label, sources)
            if column(loc, sources) != expected:
                report(loc, "barr-c-" + ALIGN, "BARR-C " + ALIGN,
                       f"break の位置を対応する case または default と同じ {expected} 桁目に揃えてください")


def observe_equality(node, kind, children, paths, report, targets):
    # Inspect the expanded expression. A const-qualified object remains an
    # object even when its initializer is a literal. C89 has no VLA sizeof.
    op = node.get("opcode")
    if (kind in ("IntegerLiteral", "CharacterLiteral", "FloatingLiteral")
            or (kind == "DeclRefExpr" and node["referencedDecl"]["kind"] == "EnumConstantDecl")
            or (kind == "UnaryExprOrTypeTraitExpr" and node.get("name") == "sizeof")):
        node["barr_constant"] = True
    elif (kind in ("ArraySubscriptExpr", "MemberExpr")
          or (kind == "UnaryOperator" and op == "*")
          or (kind == "DeclRefExpr" and node["referencedDecl"]["kind"] in ("VarDecl", "ParmVarDecl"))):
        node["barr_variable"] = True
    elif kind in ("ImplicitCastExpr", "CStyleCastExpr", "ConstantExpr") and children:
        for key in ("barr_constant", "barr_variable"):
            if children[0].get(key):
                node[key] = True
    elif (kind == "ConditionalOperator"
          or (kind == "BinaryOperator" and op in CONSTANT_OPS)
          or (kind == "UnaryOperator" and op in ("+", "-", "!", "~"))):
        if all(c.get("barr_constant") for c in children):
            node["barr_constant"] = True
    if kind != "BinaryOperator" or op != "==":
        return
    left, right = (bool(c.get("barr_constant")) for c in children)
    start = node["range"]["begin"]
    if left == right or not children[1 if left else 0].get("barr_variable"):
        return
    if location(start).get("path") not in paths:
        return
    targets[EQUALITY] += 1
    if right:
        report(start, "barr-c-" + EQUALITY, "BARR-C " + EQUALITY, "== の定数を左辺に置いてください")


def observe_loop_condition(node, kind, children, paths, report, targets, enum_values):
    # Clang folds explicit enumerator values. Implicit values follow in order.
    # Use declaration IDs so a local variable named TRUE stays a variable.
    if kind == "EnumConstantDecl" and children:
        node["enum_value"] = children[0].get("value")
    elif kind == "EnumDecl":
        value = -1
        for item in children:
            if item["kind"] == "EnumConstantDecl":
                if "enum_value" in item:
                    raw = item["enum_value"]
                    value = int(raw) if raw is not None else None
                elif value is not None:
                    value += 1
                enum_values[item["id"]] = value
    elif kind in ("IntegerLiteral", "CharacterLiteral"):
        node["loop_value"] = int(node["value"])
    elif kind == "DeclRefExpr" and node["referencedDecl"]["kind"] == "EnumConstantDecl":
        node["loop_value"] = enum_values.get(node["referencedDecl"]["id"])
    elif kind in ("ImplicitCastExpr", "CStyleCastExpr") and children:
        # Zero and one survive integer conversions. Avoid guessing target widths.
        value = children[0].get("loop_value")
        if value in (0, 1) and node.get("castKind") in ("IntegralCast", "NoOp"):
            node["loop_value"] = value
    elif kind == "UnaryOperator" and node.get("opcode") in ("!", "+", "-"):
        value = children[0].get("loop_value")
        if value is not None:
            op = node["opcode"]
            if op == "!":
                node["loop_value"] = int(not value)
            elif op == "+" or "unsigned" not in node["type"]["qualType"]:
                node["loop_value"] = value if op == "+" else -value
    elif kind == "BinaryOperator" and node.get("opcode") in ("==", "!="):
        a, b = (c.get("loop_value") for c in children)
        if a is not None and b is not None:
            node["loop_value"] = int((a == b) == (node["opcode"] == "=="))
    elif kind in loop_bounds.LOOPS:
        start = node["range"]["begin"]
        if location(start).get("path") not in paths:
            return
        targets[INFINITE] += 1
        condition = children[CONDITIONS[kind]]
        if not condition:
            # Only for (;;) can omit the condition and both other clauses.
            if not children[0] and not children[3]:
                return
        elif not condition.get("loop_value"):
            return
        report(start, "barr-c-" + INFINITE, "BARR-C " + INFINITE,
               "無限ループは初期化・条件・更新をすべて省いた for (;;) で記述してください")


def observe_empty_loop(node, kind, children, paths, sources, report, targets):
    if kind == "CompoundStmt":
        node["empty_block"] = all(c.get("kind") == "NullStmt" or c.get("empty_block") for c in children)
    if kind not in loop_bounds.LOOPS:
        return
    body = children[0] if kind == "DoStmt" else children[-1]
    if not body.get("empty_block"):  # Unbraced bodies are covered by 1.3.a.
        return
    start = node["range"]["begin"]
    path = location(start).get("path")
    if path not in paths:
        return
    targets[EMPTY_LOOP] += 1
    # Clang discards comments, so inspect only the source between these braces.
    opening, closing = (location(body["range"][key]) for key in ("begin", "end"))
    if opening.get("path") == closing.get("path") == path:
        if path not in sources:
            sources[path] = path.read_bytes()
        text = sources[path][opening["offset"] + opening["tokLen"]:closing["offset"]]
        code, _ = logical_source(text.decode("utf-8"))
        for match in LEX.finditer(code):
            if match[0].startswith("/*") and match[0][2:-2].replace("*", "").strip():
                return
    report(start, "barr-c-" + EMPTY_LOOP, "BARR-C " + EMPTY_LOOP,
           "処理のないループの波括弧内に、空にする理由をコメントで記述してください")


def observe(node, kind, children, paths, sources, report, targets, enum_values):
    observe_returns(node, kind, children, paths, report, targets)
    observe_loop_condition(node, kind, children, paths, report, targets, enum_values)
    loop_bounds.observe(node, kind, children, paths, report, targets)
    if kind in ("TranslationUnitDecl", "DeclStmt"):
        observe_declarations(children, paths, report, targets)
    if kind.endswith("Stmt") or kind == "FunctionDecl":
        observe_empty_loop(node, kind, children, paths, sources, report, targets)
        observe_depth(node, kind, children, paths, report, targets)
        observe_alignment(kind, children, paths, sources, report, targets)
    observe_equality(node, kind, children, paths, report, targets)

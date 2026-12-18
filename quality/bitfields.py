"""Inspect fields, pointer conversions, operators and side effects in one Clang AST."""
import json
import mmap
from identifiers import check_declaration
from pathlib import Path
import subprocess
import tempfile

from library_policy import LibraryCheck
from pointer_function import check_operations
from cases import HERE, read
from side_effects import assignment_value_used, check_discarded, load_short_circuit_rule
from control_flow import check_breaks, load_break_rule, observe_control


def load_rule(path=HERE / "type_rule.json"):
    rule = read(path)
    if rule != {"id": "TYPE-001", "engine": "clang", "check": "FieldDecl.isBitfield",
                "severity": "error", "allow_deviation": False}:
        raise ValueError("Invalid TYPE-001 configuration")
    return rule


def inspect_tree(stream, work, files, rule, short_circuit_rule=None, break_rule=None, library_policy=None, return_rule=None):
    if break_rule is None:
        break_rule = load_break_rule()
    with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        if b'"TranslationUnitDecl"' not in data[:256] or not data[-32:].rstrip().endswith(b"}"):
            raise ValueError("Incomplete Clang AST for TYPE-001")
        markers = (b'"DeclRefExpr"', b'"variadic"', b'"isBitfield"', b'"NullToPointer"', b'"BinaryOperator"', b'"CompoundAssignOperator"',
                   b'"ForStmt"', b'"WhileStmt"', b'"DoStmt"', b'"IfStmt"')
        if library_policy is None and all(data.find(key) < 0 for key in markers):
            return []

    paths = {(work / name).resolve(): name for name in files}
    sources = {}
    issues = []
    current = None
    if short_circuit_rule is None:
        short_circuit_rule = load_short_circuit_rule()

    def report(loc, diagnostic, policy, message, macro_null=False):
        location = loc.get("expansionLoc", loc)
        path = location["path"]
        if path is None:
            raise ValueError("Missing Clang AST location")
        if path not in paths:
            return
        if path not in sources:
            sources[path] = path.read_bytes()
        raw = sources[path]
        offset = location["offset"]
        if not 0 <= offset < len(raw):
            raise ValueError("Invalid Clang AST offset")
        if macro_null and raw[offset:offset + location["tokLen"]] == b"NULL":
            return
        start = raw.rfind(b"\n", 0, offset) + 1
        end = raw.find(b"\n", offset)
        source = raw[start:end if end >= 0 else len(raw)].decode("utf-8").strip()
        issues.append(dict(diagnostic=diagnostic, custom=policy,
                           file=path.name, line=raw.count(b"\n", 0, offset) + 1,
                           column=location["col"], severity="warning" if diagnostic in ("clang-for-flag-review", "clang-library-review") else rule["severity"],
                           source=source, message=message))

    def effects(node, kind, children):
        for index, child in enumerate(children):
            if (child.get("opcode") == "=" or child.get("kind") == "CompoundAssignOperator"):
                if assignment_value_used(kind, index, len(children)):
                    report(child["range"]["begin"], "clang-assignment-value", "MISRA 13.4",
                           "代入結果を別の式で使わず、代入を独立した文に分けてください")
            if "calls" in child:
                node.setdefault("calls", []).extend(child.pop("calls"))
        if kind == "CallExpr":
            node.setdefault("calls", []).append(node["range"]["begin"])
        if kind.endswith("Stmt") or kind.endswith("Decl"):
            node.pop("calls", None)

    def canonical(node):
        info = node.get("type", {})
        return info.get("desugaredQualType", info.get("qualType", ""))

    library = LibraryCheck(library_policy, paths, report) if library_policy is not None else None

    def observe(node):
        # Location elision in Clang JSON depends on the previous location.
        nonlocal current
        if "offset" in node and "col" in node:
            if "file" in node:
                current = (work / node["file"]).resolve()
            node["path"] = current
        kind = node.get("kind")
        if not kind:
            return node
        if library is not None:
            library.observe(node, kind)
            check_declaration(node, kind, report)
        if kind == "FieldDecl" and node.get("isBitfield"):
            report(node["loc"], "clang-bitfield", rule["id"], "Cのビットフィールドは使用できません")
        if kind == "BinaryOperator" and node.get("opcode") == ",":
            # Clang gives the expression range, not a separate operator location.
            report(node["range"]["begin"], "clang-comma-operator", "MISRA 12.3",
                   "カンマ演算子を使わず、複数の処理は文を分けてください")

        # Keep only the operand information required by the parent. This drops
        # large initializer subtrees as soon as they have been checked.
        children = node.pop("inner", [])
        filler = node.pop("array_filler", [])
        if kind == "ParenExpr" and children:
            return children[0]
        if filler:
            children += [c for c in filler if c.get("kind") != "ImplicitValueInitExpr"]
        if kind == "BinaryOperator" and node.get("opcode") in ("&&", "||"):
            # Consume at the nearest enclosing right operand to avoid duplicate hits.
            for location in children[1].pop("calls", []):
                report(location, "clang-short-circuit-call", short_circuit_rule["id"],
                       "&&・|| の右辺で関数を呼ばず、実行条件と評価順を保って文を分けてください")
        if return_rule is not None:
            check_discarded(node, kind, children, canonical, report, return_rule)
        check_operations(node, kind, children, canonical, report)
        check_breaks(node, kind, children, report, break_rule)
        observe_control(node, kind, children, report)
        effects(node, kind, children)
        for child in children:
            if "integer_null" not in child:
                continue
            loc, macro_null, zero = child["integer_null"]
            # TC1: {0} for a pointer array or a single pointer field. Clang
            # includes implicit initializers for any additional record fields.
            if kind == "InitListExpr" and len(children) == 1 and zero:
                target = canonical(node)
                if target.endswith("]") or (target.startswith(("struct ", "union ")) and "*" not in target):
                    continue
            report(loc, "clang-integer-null", "MISRA 11.9",
                   "ヌルポインタには整数の 0 を使わず (void *)0 を指定してください", macro_null)

        if node.get("castKind") == "NullToPointer":
            operand = children[0]
            # Skip (void *)0 and its conversion to a typed pointer.
            if kind == "CStyleCastExpr" and canonical(node) == "void *":
                return node
            if "*" not in canonical(operand):
                loc = operand["range"]["begin"]
                expansion = loc.get("expansionLoc")
                macro = expansion is not None and expansion == operand["range"]["end"].get("expansionLoc")
                zero = (kind == "ImplicitCastExpr" and operand["kind"] == "IntegerLiteral"
                        and operand.get("value") == "0" and not expansion)
                node["integer_null"] = (loc, macro, zero)
        return node

    stream.seek(0)
    json.load(stream, object_hook=observe)
    if library is not None:
        library.finish()
    return issues


def check_bitfields(clang, work, units, files, rule, short_circuit_rule=None, break_rule=None, library_policy=None, return_rule=None):
    issues = []
    for unit in units:
        with tempfile.TemporaryFile() as stream:
            proc = subprocess.run([clang, "-std=c89", "-fsyntax-only", "-Xclang", "-ast-dump=json", unit],
                                  cwd=work, stdout=stream, stderr=subprocess.PIPE, timeout=120)
            if proc.returncode:
                raise ValueError(proc.stderr[:1000].decode("utf-8", "replace") or "TYPE-001 check failed")
            issues.extend(inspect_tree(stream, work, files, rule, short_circuit_rule, break_rule, library_policy, return_rule))
    return issues


def verify_bitfields(clang, work, rule):
    (work / "fields.h").write_text("enum { WIDTH = 2 };\n"
        "struct fields { unsigned ok; unsigned flag : WIDTH; unsigned : 0; };\n", encoding="utf-8")
    (work / "fields.c").write_text('#include "fields.h"\n', encoding="utf-8")
    hits = check_bitfields(clang, work, ["fields.c"], ["fields.h", "fields.c"], rule)
    if [(h["file"], h["line"]) for h in hits] != [("fields.h", 2), ("fields.h", 2)]:
        raise ValueError("TYPE-001 Clang AST self-test failed")

    (work / "null.c").write_text(
        "#define NULL 0\nint *f(int *p) {\n"
        "    if (0 == p) return NULL;\n"
        "    if (p == (void *)0) return 0;\n    return p;\n}\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["null.c"], ["null.c"], rule)
    if [(h["diagnostic"], h["line"]) for h in hits] != [("clang-integer-null", 3), ("clang-integer-null", 4)]:
        raise ValueError("Rule 11.9 Clang AST self-test failed")

    (work / "callbacks.c").write_text(
        "extern void f(void);\nvoid (*ok)(void) = &f;\nvoid (*bad)(void) = f;\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["callbacks.c"], ["callbacks.c"], rule)
    if [(h["custom"], h["line"]) for h in hits] != [("MISRA 17.12", 3)]:
        raise ValueError("Rule 17.12 Clang AST self-test failed")

    (work / "comma.c").write_text(
        "extern int f(int, int);\n"
        "int test(void) { int a[2] = {1, 2};\n"
        "    return ((void)f(a[0], a[1]), 5);\n}\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["comma.c"], ["comma.c"], rule)
    if [(h["diagnostic"], h["line"]) for h in hits] != [("clang-comma-operator", 3)]:
        raise ValueError("Rule 12.3 Clang AST self-test failed")

    (work / "effects.c").write_text(
        "extern int next(void);\nint test(int x, int y) {\n"
        "    x = y = 1;\n    if (x && next()) { x = 2; }\n    return x;\n}\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["effects.c"], ["effects.c"], rule)
    if [(h["diagnostic"], h["line"]) for h in hits] != [
            ("clang-assignment-value", 3), ("clang-short-circuit-call", 4)]:
        raise ValueError("Rule 13.4 / FLOW-008 Clang AST self-test failed")
    if hits[1]["custom"] != "FLOW-008" or hits[1]["severity"] != "error":
        raise ValueError("FLOW-008 must be an error")

    (work / "control.c").write_text(
        "int test(int n) { int i;\n"
        "    for (i = n; i; --i) { ++i; }\n    if (3 > 2) { n = 0; }\n    return n;\n}\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["control.c"], ["control.c"], rule)
    if sorted((h["diagnostic"], h["line"]) for h in hits) != [
            ("clang-constant-condition", 3), ("clang-for-counter-write", 2),
            ("clang-non-boolean-condition", 2)]:
        raise ValueError("Rule 14.2/14.3/14.4 Clang AST self-test failed")

    (work / "switch.c").write_text(
        "int test(int n) { switch (n) {\n"
        "case 1: n++; /* fallthrough */\n"
        "case 2: case 3: { n--; break; }\n"
        "default: n = 0;\n} return n; }\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["switch.c"], ["switch.c"], rule)
    if [(h["diagnostic"], h["custom"], h["line"]) for h in hits] != [
            ("clang-switch-break", "MISRA 16.3", 2), ("clang-switch-break", "MISRA 16.3", 4)]:
        raise ValueError("Rule 16.3 Clang AST self-test failed")

    (work / "break.c").write_text(
        "int test(int n) {\n    while (n > 0) {\n"
        "        switch (n) { case 1: break; default: break; }\n"
        "        if (n == 1) { break; }\n        --n;\n    }\n    return n;\n}\n", encoding="utf-8")
    hits = check_bitfields(clang, work, ["break.c"], ["break.c"], rule)
    if [(h["diagnostic"], h["custom"], h["line"]) for h in hits] != [("clang-loop-break", "FLOW-007", 4)]:
        raise ValueError("FLOW-007 Clang AST self-test failed")

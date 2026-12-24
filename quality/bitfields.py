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
from braces import observe_braces
from parentheses import observe_parentheses
from casts import CastCheck
from parameters import observe_parameters
from preprocessor import logical_lines
import header_checks
import module_checks
import source_order
import storage_checks
from signatures import SignatureChecks, SIGNATURE
import type_names
import signedness
import float_checks
import record_bytes
import boolean_checks
import barr_control


def load_rule(path=HERE / "type_rule.json"):
    rule = read(path)
    if rule != {"id": "TYPE-001", "engine": "clang", "check": "FieldDecl.isBitfield",
                "severity": "error", "allow_deviation": False}:
        raise ValueError("Invalid TYPE-001 configuration")
    return rule


class HeaderStorage:
    """BARR-C 4.2.c: inspect each generated header, including unused ones."""

    def __init__(self, work, files):
        self.headers = {(work / f).resolve(): f for f in files if Path(f).suffix.lower() == ".h"}
        self.unseen = set(self.headers)
        self.reported = set()

    def variable(self, node, report):
        # DeclRefExpr can contain a summary of an existing VarDecl without a location.
        loc = node.get("loc") or node.get("range", {}).get("begin", {})
        where = loc.get("expansionLoc", loc)
        path = where.get("path")
        if path not in self.headers or node.get("isImplicit"):
            return
        # A common header can appear in more than one translation unit.
        key = path, where["offset"], node.get("name")
        if key in self.reported:
            return
        self.reported.add(key)
        rule = header_checks.STORAGE
        report(loc, "barr-c-" + rule, "BARR-C " + rule,
               "ヘッダーに変数を宣言・定義せず、Cファイル内で管理してください")

    def remaining(self):
        for path, name in self.headers.items():
            # Macro-only headers have no AST locations or variable declarations.
            if path in self.unseen and any(not line.startswith("#") for _, line in
                                           logical_lines(path.read_text(encoding="utf-8-sig"))):
                yield name


def inspect_tree(stream, work, files, rule, short_circuit_rule=None, break_rule=None, library_policy=None,
                 return_rule=None, brace_targets=None, paren_targets=None, cast_targets=None,
                 parameter_targets=None, control_targets=None, storage=None, unit=None, module_targets=None,
                 types=None, signs=None, floats=None, records=None, booleans=None, signatures=None, objects=None):
    if break_rule is None:
        break_rule = load_break_rule()
    with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        if b'"TranslationUnitDecl"' not in data[:256] or not data[-32:].rstrip().endswith(b"}"):
            raise ValueError("Incomplete Clang AST for TYPE-001")
        markers = (b'"DeclRefExpr"', b'"variadic"', b'"isBitfield"', b'"NullToPointer"', b'"BinaryOperator"', b'"CompoundAssignOperator"',
                   b'"ForStmt"', b'"WhileStmt"', b'"DoStmt"', b'"IfStmt"')
        if (library_policy is None and brace_targets is None and paren_targets is None and cast_targets is None
                and parameter_targets is None and control_targets is None and storage is None and module_targets is None
                and all(data.find(key) < 0 for key in markers)):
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
        return issues[-1]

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
    casts = CastCheck(paths, report, cast_targets) if cast_targets is not None else None

    enum_values = {}
    if types is not None:
        types.unit()
    if records is not None:
        records.unit()
    if booleans is not None:
        booleans.unit()
    if objects is not None:
        objects.unit()

    def observe(node):
        # Location elision in Clang JSON depends on the previous location.
        nonlocal current
        if "offset" in node and "col" in node:
            if "file" in node:
                current = (work / node["file"]).resolve()
                if storage is not None:
                    storage.unseen.discard(current)
            node["path"] = current
        kind = node.get("kind")
        if not kind:
            return node
        if types is not None:
            types.observe(node, kind, paths, report)
        if storage is not None and kind == "VarDecl":
            storage.variable(node, report)
        if library is not None:
            library.observe(node, kind)
            check_declaration(node, kind, report)
        if kind == "FieldDecl" and node.get("isBitfield"):
            loc = node["loc"].get("expansionLoc", node["loc"])
            fields = signs or records
            if fields is None or fields.first(loc.get("path"), loc, "field"):
                report(node["loc"], "clang-bitfield", rule["id"], "Cのビットフィールドは使用できません")
        if kind == "BinaryOperator" and node.get("opcode") == ",":
            # Clang gives the expression range, not a separate operator location.
            report(node["range"]["begin"], "clang-comma-operator", "MISRA 12.3",
                   "カンマ演算子を使わず、複数の処理は文を分けてください")

        # Keep only the operand information required by the parent. This drops
        # large initializer subtrees as soon as they have been checked.
        children = node.pop("inner", [])
        if objects is not None:
            objects.observe(node, kind, children, paths, report)
        if records is not None:
            records.observe(node, kind, children, paths, report)
        if floats is not None and kind == "BinaryOperator" and node.get("opcode") in ("==", "!="):
            floats.check(node, children, canonical, paths, sources, report)
        if signatures is not None and kind == "FunctionDecl":
            signatures.observe(node, children, paths, sources, unit, report)
        if module_targets is not None:
            if kind == "FunctionDecl":
                node["defines_function"] = any(c.get("kind") == "CompoundStmt" for c in children)
            elif kind == "TranslationUnitDecl":
                source_order.check_unit((work / unit).resolve(), children, paths, sources, report, module_targets)
        if parameter_targets is not None and kind == "FunctionDecl" and not node.get("isImplicit"):
            observe_parameters(children, paths, report, parameter_targets)
        if casts is not None:
            casts.observe(node, kind, children)
        if brace_targets is not None:
            observe_braces(node, kind, children, paths, sources, report, brace_targets)
        if paren_targets is not None:
            observe_parentheses(node, kind, children, paths, sources, report, paren_targets)
        filler = node.pop("array_filler", [])
        if kind == "ParenExpr" and children:
            return children[0]
        if filler:
            children += [c for c in filler if c.get("kind") != "ImplicitValueInitExpr"]
        if signs is not None:
            signs.observe(node, kind, children, paths, sources, report)
        if booleans is not None:
            booleans.observe(node, kind, children, paths, sources, report)
        if kind == "BinaryOperator" and node.get("opcode") in ("&&", "||"):
            # Consume at the nearest enclosing right operand to avoid duplicate hits.
            for location in children[1].pop("calls", []):
                report(location, "clang-short-circuit-call", short_circuit_rule["id"],
                       "&&・|| の右辺で関数を呼ばず、実行条件と評価順を保って文を分けてください")
        if return_rule is not None:
            check_discarded(node, kind, children, canonical, report, return_rule)
        check_operations(node, kind, children, canonical, report)
        check_breaks(node, kind, children, report, break_rule)
        if control_targets is not None:
            barr_control.observe(node, kind, children, paths, sources, report, control_targets, enum_values)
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
    if types is not None:
        types.finish(report)
    if library is not None:
        library.finish()
    return issues


def check_bitfields(clang, work, units, files, rule, short_circuit_rule=None, break_rule=None, library_policy=None,
                    return_rule=None, brace_targets=None, paren_targets=None, cast_targets=None,
                    parameter_targets=None, control_targets=None, header_targets=None, module_targets=None,
                    type_targets=None, sign_targets=None, float_targets=None, record_targets=None, bool_targets=None,
                    storage_targets=None, pointer_targets=None, prefix_targets=None):
    issues = []
    types = type_names.TypeChecks(type_targets) if type_targets is not None else None
    signs = signedness.SignChecks(sign_targets, files) if sign_targets is not None else None
    floats = float_checks.Equality(float_targets) if float_targets is not None else None
    records = record_bytes.RecordChecks(record_targets, files) if record_targets is not None else None
    booleans = boolean_checks.BooleanChecks(bool_targets, work, files, issues) if bool_targets is not None else None
    signatures = SignatureChecks(module_targets) if module_targets is not None else None
    object_targets = storage_targets, pointer_targets, bool_targets, prefix_targets
    objects = (storage_checks.StorageChecks(*object_targets)
               if any(t is not None for t in object_targets) else None)
    storage = HeaderStorage(work, files) if any(check is not None for check in
                                                 (header_targets, types, signs, floats, records, booleans,
                                                  signatures, objects)) else None

    def scan(unit, headers_only=False):
        with tempfile.TemporaryFile() as stream:
            proc = subprocess.run([clang, "-std=c89", "-fsyntax-only", "-Xclang", "-ast-dump=json", unit],
                                  cwd=work, stdout=stream, stderr=subprocess.PIPE, timeout=120)
            if proc.returncode:
                raise ValueError(proc.stderr[:1000].decode("utf-8", "replace") or "TYPE-001 check failed")
            if headers_only:
                hits = inspect_tree(stream, work, files, rule, storage=storage, types=types, signs=signs,
                                    floats=floats, records=records, booleans=booleans, signatures=signatures,
                                    unit=unit, objects=objects)
                checks = {"barr-c-" + r for r in type_names.RULES}
                if objects is not None:
                    checks.update("clang-" + key for key in storage_checks.RULES)
                    checks.update("barr-c-" + key for key in storage_checks.POINTER_RULES)
                    checks.update("barr-c-" + key for key in storage_checks.PREFIX_RULES)
                if signatures is not None:
                    checks.add("barr-c-" + SIGNATURE)
                if floats is not None:
                    checks.add(float_checks.DIAG)
                if records is not None:
                    checks.update(("clang-bitfield", record_bytes.DIAG))
                if booleans is not None:
                    checks.update("barr-c-" + key for key in boolean_checks.RULES)
                if signs is not None:
                    checks.update(("clang-bitfield", "barr-c-" + signedness.BITS, "barr-c-" + signedness.MIX))
                if header_targets is not None:
                    checks.add("barr-c-" + header_checks.STORAGE)
                issues.extend(hit for hit in hits if hit["diagnostic"] in checks)
                return
            issues.extend(inspect_tree(stream, work, files, rule, short_circuit_rule, break_rule, library_policy,
                                       return_rule, brace_targets, paren_targets, cast_targets, parameter_targets,
                                       control_targets, storage, unit, module_targets, types, signs, floats, records,
                                       booleans, signatures, objects))

    for unit in units:
        scan(unit)
    if storage is not None:
        for header in storage.remaining():
            scan(header, headers_only=True)
        if header_targets is not None:
            header_targets[header_checks.STORAGE] += len(storage.headers)
    if signs is not None:
        signs.unused_masks(work, files, issues)
    # 1.8.a covers both kinds of declaration. Share each original finding
    # and only publish a measurement when both AST checks actually ran.
    if module_targets is not None and module_checks.STATIC in module_targets and storage_targets is not None:
        module_targets[module_checks.INTERNAL] = (module_targets[module_checks.STATIC]
                                                   + storage_targets[storage_checks.LINKAGE])
        for hit in issues:
            if hit.get("custom") == "BARR-C " + module_checks.STATIC:
                hit["barr_rules"] = [module_checks.STATIC, module_checks.INTERNAL]
            elif hit.get("custom") == storage_checks.LINKAGE:
                hit["barr_rules"] = [module_checks.INTERNAL]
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

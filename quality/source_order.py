"""Check source layout and function declarations (BARR-C 4.3.b/c, 6.2.d/e and 7.2.c)."""
import re

from module_checks import API_HEADER, DATA_ORDER, ORDER, PUBLIC, STATIC
from preprocessor import logical_lines


INCLUDE, TYPE, DATA, PROTOTYPE, API, PRIVATE = range(6)
SECTIONS = ("インクルード", "型・定数・マクロ", "静的データ", "内部関数プロトタイプ",
            "公開関数定義", "内部関数定義")


def api_header(name):
    # Classify the definition, independently of the header-derived manifest.
    # External helpers shared inside the generator still fall under 4.3.c.
    if name.startswith(("modbus_get_", "modbus_set_", "modbus_clear_")):
        return "modbus_reg_access_slave.h"
    if name in ("modbus_register_load_defaults", "modbus_register_reset_defaults", "modbus_register_nvm_mark_pending",
                "modbus_register_nvm_capture_if_changed", "modbus_register_nvm_restore"):
        return "modbus_reg_nvm_slave.h"
    if name in ("modbus_send_exception_response", "modbus_parse_and_reply"):
        return "modbus_parser.h"
    return None


def directives(unit):
    # Directives disappear from Clang's AST. Merge their physical byte offsets
    # with AST offsets after applying C line splicing and removing comments.
    raw = unit.read_bytes()
    offsets = [0] + [m.end() for m in re.finditer(b"\n", raw)]
    for line, text in logical_lines(raw.decode("utf-8-sig")):
        match = re.match(r"#\s*(include|define)\b", text)
        if match:
            offset = offsets[line - 1]
            loc = dict(path=unit, offset=offset, col=1)
            yield offset, INCLUDE if match[1] == "include" else TYPE, loc, None, False


def has_prototype(node, loc, sources):
    # A previous declaration in the C file can make Clang report f(void)
    # even for f() in the header. Inspect this declaration's own spelling.
    path = loc["path"]
    if path not in sources:
        sources[path] = path.read_bytes()
    end = node["range"]["end"]
    end = end.get("expansionLoc", end)
    tail = sources[path][loc["offset"] + loc["tokLen"]:end["offset"] + end["tokLen"]]
    text = " ".join(line for _, line in logical_lines(tail.decode("utf-8")))
    if text:
        return not re.match(r"^(?:\)\s*)*\(\s*\)", text)
    # Function typedefs can provide the prototype without a parameter list here.
    info = node["type"]
    return not info.get("desugaredQualType", info["qualType"]).endswith("()")


def check_unit(unit, declarations, paths, sources, report, targets):
    """Use file-scope declarations only, in Clang's original inclusion order."""
    targets[ORDER] = targets.get(ORDER, 0) + 1
    targets.setdefault(PUBLIC, 0)
    targets.setdefault(API_HEADER, 0)
    targets.setdefault(STATIC, 0)
    events = list(directives(unit))
    missing = None
    internal, local_static, prototypes, headers = set(), set(), set(), {}
    static_prototypes = set()
    for node in declarations:
        if node.get("isImplicit"):
            continue
        loc = node.get("loc", {})
        loc = loc.get("expansionLoc", loc)
        path = loc.get("path")
        if path not in paths:
            continue
        kind = node["kind"]
        name = node.get("name")
        if kind == "FunctionDecl":
            # A definition may inherit internal linkage from an earlier static declaration.
            explicit_static = node.get("storageClass") == "static"
            if explicit_static:
                internal.add(name)
                if path == unit:
                    local_static.add(name)
            if path != unit:
                if path.suffix == ".h" and not node["defines_function"] and has_prototype(node, loc, sources):
                    headers.setdefault(name, set()).add(path.name)
                continue
            if node["defines_function"]:
                # Role and actual linkage are different checks. A helper that
                # lost both static keywords must still count towards 6.2.e.
                expected = api_header(name) if name not in local_static else None
                if not expected and not name.startswith("modbus_user_") and name != "modbus_port_request_send":
                    targets[STATIC] += 1
                    if name not in static_prototypes or not explicit_static:
                        report(loc, "barr-c-" + STATIC, "BARR-C " + STATIC,
                               f"内部関数 {name} は同じ C ファイルの先行プロトタイプ宣言と定義の両方に static を明記してください")
            if not node["defines_function"]:
                if name not in internal:
                    continue
                section = PROTOTYPE
                if has_prototype(node, loc, sources):
                    prototypes.add(name)
                    if explicit_static:
                        static_prototypes.add(name)
            elif name in internal:
                # A header-only static declaration can inadvertently give a
                # normally external API definition internal linkage. Keep the
                # 4.3 section checks unchanged, but do not lose the API target.
                if expected:
                    targets[API_HEADER] += 1
                    report(loc, "barr-c-" + API_HEADER, "BARR-C " + API_HEADER,
                           f"公開関数 {name} は {expected} で static を付けずにプロトタイプ宣言してください")
                section = PRIVATE
                if name not in prototypes and missing is None:
                    missing = loc, name
            else:
                section = API
                targets[PUBLIC] += 1
                if expected:
                    targets[API_HEADER] += 1
                if expected and expected not in headers.get(name, ()):
                    # A wholly missing prototype violates both rules at one location.
                    rule = API_HEADER if name in headers else PUBLIC
                    hit = report(loc, "barr-c-" + rule, "BARR-C " + rule,
                                 f"公開関数 {name} の引数型を明示したプロトタイプを定義より前に {expected} で宣言してください")
                    if rule == PUBLIC:
                        hit["barr_rules"] = [PUBLIC, API_HEADER]
                elif name not in headers:
                    report(loc, "barr-c-" + PUBLIC, "BARR-C " + PUBLIC,
                           f"公開関数 {name} の引数型を明示したプロトタイプを定義より前に生成ヘッダーで宣言してください")
        elif path != unit:
            continue
        elif kind == "VarDecl":
            section = DATA
        elif kind in ("RecordDecl", "EnumDecl", "TypedefDecl"):
            section = TYPE
        else:
            continue
        begin = node["range"]["begin"]
        offset = begin.get("expansionLoc", begin)["offset"]
        end = node["range"]["end"]
        definition = section == DATA and (node.get("storageClass") != "extern" or "init" in node)
        events.append((offset, section, loc, end.get("expansionLoc", end)["offset"], definition))

    if missing:
        loc, name = missing
        report(loc, "barr-c-" + ORDER, "BARR-C " + ORDER,
               f"内部関数 {name} のプロトタイプを関数定義群より前に配置してください")
    # Both rules count translation units. A pure extern declaration belongs to
    # the data section for 4.3.b, but does not define an object for 7.2.c.
    targets.setdefault(DATA_ORDER, 0)
    order_reported = missing is not None
    seen_data = False
    previous, data_end = INCLUDE, -1
    for offset, section, loc, end, definition in sorted(events, key=lambda event: event[0]):
        # Clang emits a separate RecordDecl for static const struct {...} table[].
        if section == TYPE and offset <= data_end and end is not None:
            continue
        if section == DATA:
            data_end = end
        if definition and not seen_data:
            targets[DATA_ORDER] += 1
            seen_data = True

        # Keep looking for misplaced data even after an unrelated 4.3.b error.
        misplaced = (definition and previous > DATA) or (seen_data and section < DATA)
        if misplaced or (section < previous and not order_reported):
            rule = DATA_ORDER if order_reported else ORDER
            before = DATA if misplaced and section < DATA else previous
            hit = report(loc, "barr-c-" + rule, "BARR-C " + rule,
                         f"{SECTIONS[section]}を{SECTIONS[before]}より前に配置してください")
            if misplaced:
                if rule == ORDER:
                    hit["barr_rules"] = [ORDER, DATA_ORDER]
                break
            order_reported = True
        previous = max(previous, section)

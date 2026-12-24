"""Apply only evidenced decisions to generated code. No rule-wide waivers."""
import math
import re
from functools import cache
from os.path import commonprefix
from cases import HERE, read
import line_width
import parentheses
import casts


@cache
def cppcheck_fail_ids(path=HERE / "cppcheck_fail.json"):
    ids = read(path)
    if (not isinstance(ids, list) or not ids
            or any(not isinstance(i, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", i) for i in ids)
            or len(set(ids)) != len(ids)):
        raise ValueError("Invalid Cppcheck FAIL list: " + str(path))
    return frozenset(ids)


@cache
def confirmed_diagnostics():
    codes = read(HERE / "confirmed_diagnostics.json")
    if codes != {"nullPointer": "Dir 4.1", "missingReturn": "17.4", "arrayIndexOutOfBounds": "18.1",
                 "bufferAccessOutOfBounds": "18.1", "overlappingWriteFunction": "19.1",
                 "subtractPointers": "18.2", "comparePointers": "18.3",
                 "returnDanglingLifetime": "18.6", "danglingLifetime": "18.6"}:
        raise ValueError("Invalid confirmed Cppcheck diagnostic policy")
    return codes


# Public headers retain their roles in the single generated translation unit.
API_MODULES = {
    "register": "modbus_reg_access_slave",
    "nvm": "modbus_reg_nvm_slave",
    "parser": "modbus_parser",
}


def is_public_api(api, name, file):
    module = API_MODULES.get(api.get("area"))
    return (module is not None and api.get("function_role") == "public_api"
            and api.get("name") == name and api.get("header") == module + ".h"
            and file == "modbus_slave.c")


# Cppcheck compares the first 31 characters in this kit's C89 mode.
C89_MACRO_PREFIX = 31


def api_prefix_evidence(folder, manifest):
    """Map the opening brace reported by Cppcheck to actual public definitions and their peers."""
    stats = manifest.get("identifiers", {})
    required, pair = stats.get("requiredPrefix"), stats.get("pair")
    if (type(required) is not int or not isinstance(pair, list) or len(pair) != 2
            or not all(isinstance(n, str) and n for n in pair) or pair[0] == pair[1]
            or len(commonprefix(pair)) + 1 != required):
        return {}
    headers = {}
    public = {}
    for api in manifest["public_apis"]:
        name, header = api["name"], api["header"]
        if not is_public_api(api, name, "modbus_slave.c") or header not in manifest["files"]:
            continue
        if header not in headers:
            headers[header] = (folder / header).read_text(encoding="utf-8").splitlines()
        line = api["line"]
        if not 1 <= line <= len(headers[header]):
            continue
        declaration = headers[header][line - 1]
        if re.match(r"^\w+ " + re.escape(name) + r"\(", declaration):
            public[name] = declaration.split("(")[0]
    groups = {}
    evidence = {}
    source = (folder / "modbus_slave.c").read_text(encoding="utf-8")
    lines = source.splitlines()
    for i, line in enumerate(lines):
        match = re.match(r"^(\w+ (\w+)) \(", line)
        if not match or public.get(match[2]) != match[1]:
            continue
        end = i
        while end + 1 < len(lines) and not lines[end].endswith((")", ";", "{")):
            end += 1
        if not lines[end].endswith(")") or lines[end+1:end+2] != ["{"]:
            continue
        name = match[2]
        peers = groups.setdefault(name[:31], [])
        if peers and name not in peers:
            longest = max(peers, key=lambda other: len(commonprefix([name, other])))
            needed = len(commonprefix([name, longest])) + 1
            if needed <= required:
                evidence[end + 2] = dict(name=name, peer=longest, required_prefix=needed)
        peers.append(name)
    return evidence


def verified_macro_prefix(hit, macro, manifest):
    """Require the exact object-like macro and a distinct peer in its generated header."""
    name = macro[1]
    items = manifest.get("public_macros", [])
    matches = [m for m in items if m["name"] == name]
    if len(matches) != 1:
        return False
    item = matches[0]
    if (item["header"], item["line"], item["expression"]) != (hit["file"], hit["line"], macro[2]):
        return False
    peers = [m["name"] for m in items if m["header"] == item["header"] and m["line"] < item["line"]
             and m["name"][:C89_MACRO_PREFIX] == name[:C89_MACRO_PREFIX]]
    if not peers:
        return False

    # The global identifier statistic may come from another pair, even from non-macros.
    stats = manifest.get("identifiers", {})
    required = stats.get("requiredPrefix")
    pair = stats.get("pair")
    if (type(required) is not int or not isinstance(pair, list) or len(pair) != 2
            or not all(isinstance(s, str) and s for s in pair) or pair[0] == pair[1]
            or len(commonprefix(pair)) + 1 != required):
        return False
    return all(len(commonprefix([name, peer])) < required for peer in peers)


def reported_bit_member(source, column):
    """Recognize the generated assignment, comparison and packing forms at the reported column."""
    if any(marker in source for marker in ('"', "'", "/*", "*/", "//")):
        return False
    for member in re.finditer(r"\bbits\.([a-fA-F]+l)\b", source):
        if member.start(1) + 1 != column:
            continue
        before = source[:member.start()].rstrip()
        after = source[member.end():].lstrip()
        if not before:
            return after.startswith("=") and not after.startswith("==")
        if re.fullmatch(r"pack_bit_(?:16|32)\(&work,", before.strip()):
            return bool(re.fullmatch(r",\s*[A-Z_][A-Z0-9_]*_MASK\);", after.rstrip()))
        return before.endswith("(") and bool(re.match(r"==\s*MODBUS_BIT_(?:ON|OFF)\b", after))
    return False


def register_index_matches(folder, hit, manifest, item):
    """The public index counts reserved rows, but they have no index macro."""
    header = "modbus_reg_idx_slave.h"
    if (folder is None or hit["file"] != header or header not in manifest["files"]
            or item["macro_type"] != "register_index"
            or sum(m["name"] == item["name"] for m in manifest["public_macros"]) != 1):
        return False
    rows = read(folder / "input.json")["registers"]
    if len(rows) != manifest.get("register_count"):
        return False
    indices = [i for i, row in enumerate(rows) if row["type"] != "reserved"
               and item["name"] == "MODBUS_INDEX_" + row["name"].upper()]
    lines = (folder / header).read_text(encoding="utf-8").splitlines()
    return (len(indices) == 1 and item["expression"] == f"({indices[0]}U)"
            and 1 <= hit["line"] <= len(lines) and lines[hit["line"] - 1] == hit["source"])


def parameter_literal(kind, value):
    """Use the generator's C suffixes and decimal form for numeric constants."""
    if kind == "float":
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("Non-finite parameter")
        return f"{int(number)}.0f" if number.is_integer() else f"{number!r}f"
    text = str(value)
    number = int(text, 16 if text.lower().startswith("0x") else 10)
    if not 0 <= number <= (65535 if kind == "uint16_t" else 4294967295):
        raise ValueError("Parameter outside type")
    return str(number) + ("U" if kind == "uint16_t" else "UL")


def parameter_table_matches(folder, hit, manifest, legacy=False):
    """Match a file-local numeric table, including every value and register in storage order."""
    if folder is None or hit["file"] != "modbus_slave.c" or hit["file"] not in manifest["files"]:
        return False
    prefix = "(?:g_mb|s_modbus)" if legacy else "s_modbus"
    decl = re.fullmatch(r"static const (uint16_t|uint32_t|modbus_float32_t) (" + prefix +
                        r"_(minimum|maximum|default)_(\w+))\[(\d+)\] = \{",
                        hit["source"])
    if not decl or decl.start(2) + 1 != hit.get("column"):
        return False
    kind = "float" if decl[1] == "modbus_float32_t" else decl[1]
    if decl[4] != kind.removesuffix("_t"):
        return False
    project = read(folder / "input.json")
    rows = project["registers"]
    members = [row for row in rows if row["type"] == kind]
    if not members or len(rows) != manifest.get("register_count") or str(len(members)) != decl[5]:
        return False
    lengths = {entry["name"]: entry["length"] for entry in project["lengthDefs"]}
    if len(lengths) != len(project["lengthDefs"]):
        return False
    field = {"minimum": "min", "maximum": "max"}.get(decl[3], decl[3])
    try:
        # Scalar entries precede arrays, with the original order within each group.
        sizes = [int(lengths.get(row["length"], row["length"])) for row in members]
        if min(sizes) < 1:
            return False
        ordered = sorted(zip(sizes, members), key=lambda pair: pair[0] > 1)
        values = [f"    {parameter_literal(kind, row[field])}, /* {field}_{row['name']} */"
                  for _, row in ordered]
    except (ValueError, TypeError, OverflowError):
        return False
    lines = (folder / hit["file"]).read_text(encoding="utf-8").splitlines()
    start = hit["line"] - 1
    expected = [hit["source"], *values, "};"]
    return start >= 0 and lines[start:start + len(expected)] == expected


def register_table_matches(folder, hit, manifest, legacy=False):
    """Accept only the internal, non-persistent table read solely during initialisation."""
    header = "modbus_reg_map_slave_internal.h"
    name = "g_reg_table_slave" if legacy and "g_reg_table_slave[" in hit["source"] else "s_register_table_slave"
    declaration = "static const register_table_entry_t " + name + "[MODBUS_REGISTER_TABLE_COUNT] = {"
    lines = [declaration] if legacy and hit["source"] == declaration else [
        "static const register_table_entry_t " + name + "[",
        "    MODBUS_REGISTER_TABLE_COUNT]", "    = {",
    ]
    if (folder is None or hit["file"] != "modbus_slave.c" or hit["source"] != lines[0]
            or hit.get("column") != declaration.index(name) + 1
            or not {header, hit["file"]}.issubset(manifest["files"])):
        return False
    project = read(folder / "input.json")
    rows = project["registers"]
    if not rows or len(rows) != manifest.get("register_count"):
        return False
    source = (folder / hit["file"]).read_text(encoding="utf-8")
    definitions = (folder / header).read_text(encoding="utf-8").splitlines()
    if (definitions.count(f"#define MODBUS_REGISTER_TABLE_COUNT ({len(rows)}U)") != 1
            or len(re.findall(r"\b" + name + r"\b", source)) != 2
            or not re.search(r"void modbus_register_load_defaults \(void\)\s*\{[^}]*"
                             r"reset_entry\(&" + name + r"\[(?:register_table_index|i)\]\);", source)):
        return False

    lengths = {item["name"]: str(item["length"]) for item in project["lengthDefs"]}
    if len(lengths) != len(project["lengthDefs"]):
        return False
    expected = list(lines)
    labels = {"uint16_t": "UINT16", "uint32_t": "UINT32", "float": "FLOAT", "string": "STRING"}
    seen_array = set()
    for i, row in enumerate(rows):
        kind = row["type"]
        if kind not in labels or any(row[k] != "-" for k in ("address", "access", "nvmOffset")):
            return False
        length = str(row["length"])
        count = lengths.get(length, length)
        if not re.fullmatch(r"[1-9][0-9]{0,4}", count) or int(count) > 65535:
            return False
        array = kind != "string" and count != "1"
        ctype = {"string": "char", "float": "modbus_float32_t"}.get(kind, kind)
        size = f"sizeof({ctype})"
        if array or kind == "string":
            size += " * " + (length if length in lengths else count + "U")
        prefix = "MODBUS_P" if array and kind in seen_array else "MODBUS_I"
        if array:
            seen_array.add(kind)
        slot = f"{prefix}{i}_{row['name'].upper()}"
        label = "REGISTER_TYPE_" + labels[kind] + ("_ARRAY" if array else "")
        expected.extend(["    {", "        0U,", f"        {size},", f"        {slot},",
                         f"        {label},", f"        {count}U,", "        ACCESS_INTERNAL,", "    },"])
    expected.append("};")
    start = hit["line"] - 1
    return start >= 0 and source.splitlines()[start:start + len(expected)] == expected


def decide(hit, manifest, rules, version, api_prefixes=None, folder=None, legacy_storage=False):
    diag = hit["diagnostic"]
    if hit.get("custom") == casts.RULE:
        return casts.decide_cast(hit, rules.get(casts.RULE, []))
    if diag == parentheses.CHAIN and hit.get("custom") == "BARR-C 1.4.b":
        return parentheses.decide_chain(rules.get("BARR-C 1.4.b", []))
    if diag == "barr-c-1.4.a" and hit.get("custom") == "BARR-C 1.4.a":
        check = "MISRA 12.1 / Clang" if hit.get("evidence") == "misra-c2012-12.1" else "Clang"
        return "FAIL", f"BARR-C 1.4.a  異なる優先順位の二項演算 ({check})"
    if diag == line_width.DIAGNOSTIC and hit.get("custom") == line_width.RULE:
        return line_width.decide_line(hit, rules.get(line_width.RULE, []))
    if diag == "identifier-similarity" and hit.get("custom") == "NAME-004":
        return "REVIEW", hit["custom"]
    if diag == "comment-code-review" and hit.get("custom") == "COMMENT-001":
        return "REVIEW", hit["custom"]
    if diag == "clang-unused-but-set-variable":
        return "REVIEW", "Clang (代入した値の未使用)"
    if diag == "clang-library-review" and hit.get("custom") == "LIB-001":
        return "REVIEW", hit["custom"]
    if diag == "clang-for-flag-review" and hit.get("custom") == "MISRA 14.2":
        return "REVIEW", hit["custom"]
    if hit.get("custom"):
        return "FAIL", hit["custom"]
    if diag in ("normalCheckLevelMaxBranches", "checkersReport"):
        return "INFO", "解析範囲の通知"
    if not diag.startswith("misra-c2012-"):
        if diag in confirmed_diagnostics():
            certain = hit.get("severity") == "error" and hit.get("inconclusive") is False
            identifier = confirmed_diagnostics()[diag]
            label = identifier if identifier.startswith("Dir ") else "Rule " + identifier
            return ("FAIL" if certain else "REVIEW"), f"Cppcheck ({label})"
        if diag in cppcheck_fail_ids():
            if diag == "uninitvar":
                if hit.get("severity") == "error" and hit.get("inconclusive") is False:
                    return "FAIL", "Cppcheck (Rule 9.1)"
                return "REVIEW", "Cppcheck (Rule 9.1)"
            return "FAIL", "Cppcheck (Rule 1.3)"
        return "REVIEW", "Cppcheck"
    rule = diag.removeprefix("misra-c2012-")
    source = hit["source"]
    fn = re.match(r"^\s*\w+\s+(\w+)\s*\(", source)
    macro = re.match(r"^#define\s+(\w+)\s+(.+)$", source)
    evidence = {"analysis_scope": "generated_only"}
    if rule == "8.7" and fn and any(
        is_public_api(a, fn[1], hit.get("file")) for a in manifest["public_apis"]
    ):
        evidence.update(function_role="public_api", diagnostic="external_linkage")
    elif rule == "2.5" and macro:
        for item in manifest["public_macros"]:
            if (item["name"], item["header"], item["line"], item["expression"]) != (
                    macro[1], hit["file"], hit["line"], macro[2]):
                continue
            if hit["file"] == "modbus_reg_idx_slave.h":
                if register_index_matches(folder, hit, manifest, item):
                    evidence.update(macro_type="register_index", diagnostic="unused_macro")
            elif item["macro_type"] == "public_size":
                evidence.update(macro_type="public_size", diagnostic="unused_macro")
            elif (item["macro_type"] == "busy_callback_constant" and macro[1] == "MODBUS_TRUE"
                  and macro[2] == "((modbus_bool_t)1U)" and hit["file"] == "modbus_reg_busy_slave.h"
                  and any(h["header"] == hit["file"] and re.fullmatch(r"modbus_user_is_busy_\w+", h["name"])
                          for h in manifest["integration_hooks"])):
                evidence.update(macro_type="busy_callback_constant", macro_name="MODBUS_TRUE",
                                busy_callback_declared=True, diagnostic="unused_macro")
    elif rule == "8.9" and parameter_table_matches(folder, hit, manifest, legacy_storage):
        evidence.update(object_role="numeric_parameter_table", diagnostic="single_function_reference")
    elif rule == "8.9" and register_table_matches(folder, hit, manifest, legacy_storage):
        evidence.update(object_role="register_table", diagnostic="single_function_reference")
    elif (rule == "5.2" and hit.get("file") == "modbus_slave.c" and source == "{"
          and hit.get("column") == 1 and hit.get("line") in (api_prefixes or {})):
        evidence.update(name_kind="public_api", shared_prefix=True, required_prefix_verified=True)
    elif rule == "5.4" and macro:
        if verified_macro_prefix(hit, macro, manifest):
            evidence.update(name_kind="macro_name", shared_prefix=True, required_prefix_verified=True)
    elif rule == "7.3" and reported_bit_member(source, hit["column"]):
        evidence.update(tool="cppcheck", tool_version=version, diagnostic=diag,
                        token_kind="identifier", source_location_verified=True)
    candidates = []
    for scenario in rules.get(rule, []):
        given = scenario["given"]["facts"]
        when = scenario["when"]["facts"]
        if not given or not when:
            continue
        conditions = [*given.items(), *when.items()]
        if all(k in evidence and evidence[k] == v for k, v in conditions):
            candidates.append((scenario["then"]["decision"], scenario["id"]))
    if len(candidates) == 1:
        decision, scenario = candidates[0]
        return {"accepted":"ACCEPTED", "false_positive":"ACCEPTED", "review_required":"REVIEW",
                "action_required":"FAIL"}.get(decision, "FAIL"), scenario
    if len(candidates) > 1:
        return "FAIL", "設計判断の重複"
    if rule == "2.5" and "macro_type" in evidence and any(
            s["id"] == "public_size_macro" and s["when"]["facts"].get("analysis_scope") == "integrated"
            for s in rules.get(rule, [])):
        return "REVIEW", "公開サイズの利用側未確認"
    if rule == "5.4" and macro and any(s["id"] == "macro_name_distinct" for s in rules.get(rule, [])):
        return "REVIEW", "マクロ名の組み合わせまたは必要な先頭文字数を確認できません"
    return "FAIL", "許容条件の一致なし"

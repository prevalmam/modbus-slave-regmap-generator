"""Apply only evidenced decisions to generated code. No rule-wide waivers."""
import re
from os.path import commonprefix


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
        match = re.match(r"^(\w+ (\w+))\(", line)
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


def decide(hit, manifest, rules, version, api_prefixes=None):
    diag = hit["diagnostic"]
    if hit.get("custom"):
        return "FAIL", hit["custom"]
    if diag in ("normalCheckLevelMaxBranches", "checkersReport"):
        return "INFO", "解析範囲の通知"
    if not diag.startswith("misra-c2012-"):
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
            if item["macro_type"] == "public_size":
                evidence.update(macro_type="public_size", diagnostic="unused_macro")
            elif (item["macro_type"] == "busy_callback_constant" and macro[1] == "MB_TRUE"
                  and macro[2] == "((MB_BOOL)1U)" and hit["file"] == "modbus_reg_write_guard_slave.h"
                  and any(h["header"] == hit["file"] and re.fullmatch(r"modbus_user_is_busy_\w+", h["name"])
                          for h in manifest["integration_hooks"])):
                evidence.update(macro_type="busy_callback_constant", macro_name="MB_TRUE",
                                busy_callback_declared=True, diagnostic="unused_macro")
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

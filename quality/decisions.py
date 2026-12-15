"""Apply only evidenced decisions to generated code. No rule-wide waivers."""
import re
from os.path import commonprefix


# Match each generated API to the C file that implements its public header.
API_MODULES = {
    "register": "modbus_reg_access_slave",
    "nvm": "modbus_reg_nvm_slave",
    "parser": "modbus_parser",
}


def is_public_api(api, name, file):
    module = API_MODULES.get(api.get("area"))
    return (module is not None and api.get("function_role") == "public_api"
            and api.get("name") == name and api.get("header") == module + ".h"
            and file == module + ".c")


# Cppcheck compares the first 31 characters in this kit's C89 mode.
C89_MACRO_PREFIX = 31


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
    """Recognize the generated assignment and comparison forms at the reported column."""
    if any(marker in source for marker in ('"', "'", "/*", "*/", "//")):
        return False
    for member in re.finditer(r"\bbits\.([a-fA-F]+l)\b", source):
        if member.start(1) + 1 != column:
            continue
        before = source[:member.start()].rstrip()
        after = source[member.end():].lstrip()
        if not before:
            return after.startswith("=") and not after.startswith("==")
        return before.endswith("(") and bool(re.match(r"==\s*MODBUS_BIT_(?:ON|OFF)\b", after))
    return False


def decide(hit, manifest, rules, version):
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

"""Keep coding findings, analysis notices and register contracts distinct."""
from collections import Counter
import line_width
import braces
import parentheses
import casts
import keywords
import parameters
import comment_code
import comment_tags
import barr_control
import source_bytes
import spacing
import file_names
import header_checks
import module_checks
import file_banner
import language_checks
import type_names
import signedness
import float_checks
import record_bytes
import boolean_checks
import function_names
import variable_names
import storage_checks
from preprocessor import WIDTH_RULES

BARR_RULES = {line_width.RULE, casts.RULE, parameters.RULE, comment_code.RULE, *("BARR-C " + rule for rule in
              (*language_checks.RULES, *braces.RULES, *parentheses.RULES, *keywords.STORAGE.values(), *barr_control.RULES,
               *source_bytes.RULES, *spacing.RULES, *file_names.RULES, *header_checks.RULES,
               *module_checks.RULES, *file_banner.RULES, *type_names.RULES, *WIDTH_RULES,
               *signedness.RULES, *float_checks.RULES, *record_bytes.RULES, *boolean_checks.RULES,
               *variable_names.STYLE_RULES, *storage_checks.POINTER_RULES, *storage_checks.PREFIX_RULES))}

FAMILIES = {"misra": "MISRA C:2012", "barr": "BARR-C:2018", "custom": "独自規約",
            "generator": "生成器固有の整合性検査"}
GEN_NAMES = {"GEN-001": "列挙型と通信値", "GEN-002": "数値配列の境界", "GEN-003": "書き込み検査の件数",
             "GEN-004": "文字列コピーの長さ"}


def family(hit):
    custom = hit.get("custom") or ""
    if custom in BARR_RULES:
        return "barr"
    if custom.startswith("GEN-") or custom == "TYPE-002":
        return "generator"
    if (custom.startswith("MISRA ") or hit["diagnostic"].startswith("misra-c2012-")
            or hit["reason"].startswith(("Cppcheck (Rule ", "Cppcheck (Dir "))):
        return "misra"
    if custom:
        return "custom"
    return "tool"


def attach_evidence(case, folder, raw, run, digest):
    if not run["engine"].get("generator_rules"):
        return  # Previously saved reports have no contract coverage.
    if raw.get("input_sha256") != digest(folder / "input.json"):
        raise ValueError("照合後に入力定義が変わりました")
    checks = raw.get("generator_checks", {})
    if set(checks) != set(GEN_NAMES):
        raise ValueError("生成器固有の検査結果が不足しています")
    actual = Counter(h.get("custom") for h in raw["issues"])
    for key, item in checks.items():
        expected = "FAIL" if actual[key] else "PASS" if item["targets"] else "NOT_APPLICABLE"
        if item["status"] != expected or item["findings"] != actual[key] or item["targets"] < 0:
            raise ValueError(key + " の照合結果と指摘が一致しません")
    case["generator_checks"] = checks


def summarize(cases, has_contracts, has_width=False, has_braces=False, has_parens=False, has_casts=False,
              has_keywords=False, has_parameters=False, has_comments=False, has_control=False, has_bytes=False,
              has_spacing=False, has_file_names=False, has_headers=False, has_modules=False, has_banners=False,
              has_types=False, has_width_types=False, has_signs=False, has_floats=False, has_records=False,
              has_bools=False, has_function_names=False, has_variable_names=False, has_storage=False,
              has_pointers=False, has_prefixes=False, has_language=False, has_tags=False):
    checks = {}
    generated = [c for c in cases if not c["spec"].get("reject")]
    for key, name in GEN_NAMES.items():
        results = [c["generator_checks"][key] for c in generated if "generator_checks" in c]
        failures = sum(r["findings"] for r in results)
        targets = sum(r["targets"] for r in results)
        checks[key] = dict(name=name, targets=targets, findings=failures,
                           applicable=sum(r["targets"] > 0 for r in results),
                           not_applicable=sum(r["status"] == "NOT_APPLICABLE" for r in results),
                           missing=len(generated) - len(results),
                           status="NOT_RUN" if not has_contracts else
                           "INCOMPLETE" if len(results) != len(generated) else
                           "FAIL" if failures else "PASS" if targets else "NOT_APPLICABLE")
    families = {}
    for key, title in FAMILIES.items():
        counts = Counter()
        for case in cases:
            counts.update(h["status"] for h in case["findings"] if h["family"] == key)
        has_barr = (has_language or has_width or has_braces or has_parens or has_casts or has_keywords
                    or has_parameters or has_comments or has_control or has_bytes or has_spacing
                    or has_file_names or has_headers or has_modules or has_banners or has_types or has_width_types
                    or has_signs or has_floats or has_records or has_bools or has_function_names
                    or has_variable_names or has_pointers or has_prefixes)
        status = "NOT_RUN" if key == "barr" and not has_barr else "CHECKED"
        if key == "generator" and not has_contracts:
            status = "NOT_RUN"
        elif status == "CHECKED":
            if any(not c.get("complete") for c in generated):
                status = "INCOMPLETE"
            elif not generated or (key == "generator" and not any(c["targets"] for c in checks.values())):
                status = "NOT_APPLICABLE"
        families[key] = dict(name=title, status=status, counts=dict(counts))
    if has_width:
        results = [c["line_width"] for c in generated if "line_width" in c]
        failed = sum(r["failed"] for r in results)
        families["barr"]["line_width"] = dict(
            status="INCOMPLETE" if len(results) != len(generated) else "NOT_APPLICABLE" if not generated
            else "FAIL" if failed else "PASS",
            lines=sum(r["lines"] for r in results), accepted=sum(r["accepted"] for r in results), failed=failed)
    for field, keys, active in (("language_checks", language_checks.RULES, has_language),
                                ("brace_checks", braces.RULES, has_braces),
                                ("paren_checks", parentheses.RULES, has_parens),
                                ("cast_checks", casts.RULES, has_casts),
                                ("keyword_checks", keywords.RULES, has_keywords),
                                ("parameter_checks", parameters.RULES, has_parameters),
                                ("comment_checks", comment_code.RULES, has_comments),
                                ("spacing_checks", spacing.RULES, has_spacing),
                                ("byte_checks", source_bytes.RULES, has_bytes),
                                ("file_name_checks", file_names.RULES, has_file_names),
                                ("header_checks", header_checks.RULES, has_headers),
                                ("module_checks", module_checks.RULES, has_modules),
                                ("banner_checks", file_banner.RULES, has_banners),
                                ("type_checks", type_names.RULES, has_types),
                                ("width_checks", WIDTH_RULES, has_width_types),
                                ("sign_checks", signedness.RULES, has_signs),
                                ("float_checks", float_checks.RULES, has_floats),
                                ("record_checks", record_bytes.RULES, has_records),
                                ("bool_checks", boolean_checks.RULES, has_bools),
                                ("function_name_checks", function_names.RULES, has_function_names),
                                ("variable_name_checks", variable_names.RULES, has_variable_names),
                                ("pointer_checks", storage_checks.POINTER_RULES, has_pointers),
                                ("prefix_checks", storage_checks.PREFIX_RULES, has_prefixes),
                                ("control_checks", barr_control.RULES, has_control),
                                ("storage_checks", storage_checks.RULES, has_storage),
                                ("tag_checks", comment_tags.RULES, has_tags)):
        items = families["custom" if field in ("storage_checks", "tag_checks") else "barr"][field] = {}
        for key in keys:
            # A saved run may predate some rules in this group.
            enabled = active if isinstance(active, bool) else key in active
            values = [c[field][key] for c in generated if key in c.get(field, {})]
            targets = sum(v["targets"] for v in values)
            failed = sum(v["failed"] for v in values)
            items[key] = dict(
                status="NOT_RUN" if not enabled else "INCOMPLETE" if len(values) != len(generated)
                or any(v["status"] == "INCOMPLETE" for v in values)
                else "FAIL" if failed else "PASS" if targets else "NOT_APPLICABLE",
                targets=targets, failed=failed)
            if field in ("paren_checks", "cast_checks"):
                items[key]["accepted"] = sum(v["accepted"] for v in values)
    return families, checks

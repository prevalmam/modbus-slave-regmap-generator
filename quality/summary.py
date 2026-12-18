"""Keep coding findings, analysis notices and register contracts distinct."""
from collections import Counter

FAMILIES = {"misra": "MISRA C:2012", "barr": "BARR-C:2018", "custom": "独自規約",
            "generator": "生成器固有の整合性検査"}
GEN_NAMES = {"GEN-001": "列挙型と通信値", "GEN-002": "数値配列の境界", "GEN-003": "書き込み検査の件数",
             "GEN-004": "文字列コピーの長さ"}


def family(hit):
    custom = hit.get("custom") or ""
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


def summarize(cases, has_contracts):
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
        status = "NOT_RUN" if key == "barr" else "CHECKED"
        if key == "generator" and not has_contracts:
            status = "NOT_RUN"
        elif status == "CHECKED":
            if any(not c.get("complete") for c in generated):
                status = "INCOMPLETE"
            elif not generated or (key == "generator" and not any(c["targets"] for c in checks.values())):
                status = "NOT_APPLICABLE"
        families[key] = dict(name=title, status=status, counts=dict(counts))
    return families, checks

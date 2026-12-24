from collections import Counter
from itertools import product
from cases import read
from summary import family, attach_evidence, summarize
from decisions import api_prefix_evidence, decide
from engine import digest, save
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

STATUS = ("INCOMPLETE", "FAIL", "REVIEW", "PASS")
EXIT = dict(INCOMPLETE=2, FAIL=1, REVIEW=3, PASS=0)


def worst(states):
    values = set(states)
    return next((s for s in STATUS if s in values), "PASS")


def source_checks(case, raw, run):
    # Source checks cover all inputs even if preprocessing or parsing stops.
    counts = Counter(hit.get("custom") for hit in raw["issues"])
    if "comment_tags" in raw:
        case["comment_tags"] = raw["comment_tags"]
    counts.update(rule for hit in raw["issues"] for rule in hit.get("prefix_rules", ()))
    counts["BARR-C " + header_checks.GUARD] = len({
        h["guard_header"] for h in raw["issues"] if h.get("barr_rule") == header_checks.GUARD
    })
    counts.update("BARR-C " + key for h in raw["issues"]
                  if h.get("custom") in ("PP-001", "PP-002", "PP-003", "TYPE-003", "NAME-001", "NAME-002",
                                         storage_checks.LINKAGE)
                  or h.get("diagnostic") == "misra-c2012-10.4"
                  for key in h.get("barr_rules", ()))
    counts.update("BARR-C " + key for h in raw["issues"]
                  if h.get("custom") in ("BARR-C 1.1.c", "BARR-C 4.3.b", "BARR-C 4.3.c", "BARR-C 6.1.e", "BARR-C 6.1.f", "BARR-C 6.1.g",
                                         "BARR-C " + module_checks.STATIC, "BARR-C 7.1.e", "BARR-C 7.1.f")
                  for key in h.get("barr_rules", ())[1:])
    for prefix, keys in (("language", language_checks.RULES),
                         ("tag", comment_tags.RULES),
                         ("spacing", spacing.RULES), ("byte", source_bytes.RULES),
                         ("file_name", file_names.RULES), ("header", header_checks.RULES),
                         ("module", module_checks.RULES), ("banner", file_banner.RULES),
                         ("width", WIDTH_RULES), ("float", float_checks.RULES),
                         ("function_name", function_names.RULES), ("variable_name", variable_names.RULES),
                         ("storage", storage_checks.RULES), ("pointer", storage_checks.POINTER_RULES),
                         ("prefix", storage_checks.PREFIX_RULES)):
        active = run.get("engine", {}).get(prefix + "_rules")
        measurements = raw.get(prefix + "_targets", {})
        if not active or (not measurements and prefix not in ("storage", "pointer", "prefix")):
            continue
        checks = case[prefix + "_checks"] = {}
        for key in keys:
            if key not in active:
                checks[key] = dict(status="NOT_RUN", targets=0, failed=0)
                continue
            if key not in measurements:
                # In particular, header storage requires a successful AST pass.
                checks[key] = dict(status="INCOMPLETE", targets=0, failed=0)
                continue
            targets = measurements[key]
            failed = counts[key if prefix in ("storage", "tag") else "BARR-C " + key]
            if ((prefix in ("float", "storage", "pointer", "prefix") or key == module_checks.INTERNAL)
                    and not failed and raw["analysis"] != "COMPLETE"):
                # No positive verdict without completing the AST checks.
                checks[key] = dict(status="INCOMPLETE", targets=targets, failed=0)
                continue
            checks[key] = dict(status="FAIL" if failed else "PASS" if targets else "NOT_APPLICABLE",
                               targets=targets, failed=failed)


def assess(folder, spec, generated, run):
    case = {"id":spec["id"], "spec":spec, "status":"INCOMPLETE", "findings":[], "complete":False,
            "levels":generated.get("levels",{}), "warnings":generated.get("warnings",[])}

    def stop(status, reason):
        return dict(case, status=status, reason=reason)

    def name_failure(raw, reason):
        source_checks(case, raw, run)
        case.update(analysis="FILE_NAME_FAIL", syntax="NOT_RUN",
                    input_count=raw["file_name_targets"][file_names.BASE])
        for hit in raw["issues"]:
            case["findings"].append(dict(hit, status="FAIL", reason=hit["custom"], family=family(hit)))
        case["counts"] = {"FAIL":len(case["findings"])}
        return stop("FAIL", reason)

    if "error" in generated:
        if "file_name_analysis" in generated:
            return name_failure(generated["file_name_analysis"], generated["error"])
        return stop("FAIL", generated["error"])
    errors = generated.get("errors", [])
    if spec.get("reject"):
        case["errors"] = errors
        ok = generated.get("rejected") and {e["field"] for e in errors} == {spec["reject"]}
        case["complete"] = bool(ok)
        return stop("PASS" if ok else "FAIL", ("指定欄で拒否 " if ok else "拒否条件の不一致 ") + spec["reject"])
    if errors:
        return stop("FAIL", " / ".join(e["text"] for e in errors))
    if spec.get("levels") and spec["levels"] != case["levels"]:
        return stop("FAIL", "構成と実際の件数が不一致")
    if "profile" in generated:
        case["profile"] = generated["profile"]
    if "profile" in spec and spec["profile"] != case.get("profile"):
        return stop("FAIL", "通信・NVMの構成が指定と不一致")
    if "engine_error" in run:
        return stop("INCOMPLETE", run["engine_error"])
    path = folder / "analysis.json"
    if not path.is_file():
        return stop("INCOMPLETE", "解析結果なし")
    raw = read(path)
    if "error" in raw:
        return stop("INCOMPLETE", raw["error"])
    case["syntax"] = raw["syntax"]
    case["analysis"] = raw["analysis"]
    case["unread"] = raw.get("unread", [])
    case["input_count"] = raw["input_count"]
    if (raw["syntax"] == "FAIL" and not raw.get("issues")
            and not raw.get("byte_targets") and not raw.get("spacing_targets")):
        return stop("FAIL", raw["syntax_error"])
    if raw["analysis"] == "FILE_NAME_FAIL":
        # Do not open rejected paths. Only the manifest was examined.
        if raw["manifest_sha256"] != digest(folder / "modbus_manifest.json"):
            return stop("INCOMPLETE", "解析後に生成一覧が変わりました")
        return name_failure(raw, "ファイル名の規約違反のため、以降の解析を中止")
    manifest = read(folder / "modbus_manifest.json")
    if raw["manifest"] != manifest["body_sha256"] or any(
            digest(folder / name) != meta["sha256"] for name,meta in manifest["files"].items()):
        return stop("INCOMPLETE", "解析後に生成物が変わりました")
    source_checks(case, raw, run)
    if raw["syntax"] == "FAIL" or raw["analysis"] in ("PP_FAIL", "NAME_FAIL", "LANGUAGE_FAIL"):
        for hit in raw["issues"]:
            status, reason = decide(hit, manifest, {}, run["engine"]["cppcheck"])
            finding = dict(hit, status=status, reason=reason)
            case["findings"].append(dict(finding, family=family(finding)))
        case["counts"] = dict(Counter(h["status"] for h in case["findings"]))
        if raw["analysis"] == "QUALIFIER_FAIL":
            return stop("FAIL", "MISRA 17.13 違反のため、以降の解析を中止")
        if raw["syntax"] == "FAIL":
            return stop("FAIL", raw["syntax_error"])
        if raw["analysis"] == "LANGUAGE_FAIL":
            return stop("FAIL", "言語拡張またはマクロの規約違反のため、以降の解析を中止")
        if raw["analysis"] == "NAME_FAIL":
            return stop("FAIL", "識別子の規約違反のため、以降の解析を中止")
        return stop("FAIL", "プリプロセッサ規約違反のため、以降の解析を中止")
    attach_evidence(case, folder, raw, run, digest)
    catalog = read(folder / "modbus_design_decisions.json")
    rules = {r["rule"]:r["scenarios"] for r in catalog["rules"]}
    for decision in catalog.get("barr_rules", []):
        rules.setdefault("BARR-C " + decision["rule"], []).extend(decision["scenarios"])
    case["max_depth"] = raw["max_depth"]
    case["manifest"] = raw["manifest"]
    prefixes = (api_prefix_evidence(folder, manifest)
                if any(h["diagnostic"] == "misra-c2012-5.2" for h in raw["issues"]) else {})
    for hit in raw["issues"]:
        status, reason = decide(hit, manifest, rules, run["engine"]["cppcheck"], prefixes, folder,
                                legacy_storage="storage_rules" not in run["engine"])
        if hit["diagnostic"] == "misra-c2012-5.2" and status == "ACCEPTED":
            hit = dict(hit, prefix_evidence=prefixes[hit["line"]])
        finding = dict(hit, status=status, reason=reason)
        case["findings"].append(dict(finding, family=family(finding)))
    case["counts"] = dict(Counter(h["status"] for h in case["findings"]))
    if raw["analysis"] == "COMPLETE" and run["engine"].get("line_width"):
        counts = Counter(h["status"] for h in case["findings"] if h.get("custom") == line_width.RULE)
        case["line_width"] = dict(status="FAIL" if counts["FAIL"] else "PASS", lines=raw["line_count"],
                                  accepted=counts["ACCEPTED"], failed=counts["FAIL"])
    if raw["analysis"] != "COMPLETE":
        return stop("INCOMPLETE", "対象不一致 " + ", ".join(raw["unread"] + raw["unexpected"]))
    case["complete"] = True
    counts = Counter((h.get("custom"), h["status"]) for h in case["findings"])
    counts.update((rule, h["status"]) for h in case["findings"] for rule in h.get("prefix_rules", ()))
    counts.update(("BARR-C " + key, h["status"]) for h in case["findings"]
                  for key in h.get("barr_rules", ()) if key in signedness.RULES)
    for prefix, keys in (("brace", braces.RULES), ("paren", parentheses.RULES),
                         ("cast", casts.RULES), ("keyword", keywords.RULES),
                         ("parameter", parameters.RULES), ("comment", comment_code.RULES),
                         ("type", type_names.RULES), ("sign", signedness.RULES),
                         ("record", record_bytes.RULES), ("bool", boolean_checks.RULES),
                         ("control", barr_control.RULES)):
        if not run["engine"].get(prefix + "_rules"):
            continue
        checks = case[prefix + "_checks"] = {}
        for key in keys:
            if prefix in ("control", "sign", "record", "bool") and key not in run["engine"][prefix + "_rules"]:
                checks[key] = dict(status="NOT_RUN", targets=0, failed=0)
                continue
            targets = raw[prefix + "_targets"][key]
            # Reuse the original FLOW / TYPE-001 findings without double reporting.
            primary = ("TYPE-001" if key in (signedness.FIELDS, record_bytes.FIELDS)
                       else keywords.FLOW.get(key, "BARR-C " + key))
            failed = counts[primary, "FAIL"]
            checks[key] = dict(status="FAIL" if failed else "PASS" if targets else "NOT_APPLICABLE",
                               targets=targets, failed=failed)
            if prefix in ("paren", "cast"):
                checks[key]["accepted"] = counts["BARR-C " + key, "ACCEPTED"]
    case["status"] = worst(case["counts"])
    case["reason"] = "生成・構文・静的解析を実施"
    return case


def coverage(matrix, cases):
    factors = dict(matrix["factors"], type=list(matrix["limits"]), access=matrix["access"],
                   form=matrix["forms"], boundary=["min","max","over"], variant=matrix["variants"],
                   unused=["unused-length","unused-enum","unused-bits"], reserved=[False,True],
                   nvm=[False,True])
    if any("profile" in c for c in cases):
        factors["profile"] = list("ABCD")
    observations = []
    for c in cases:
        if not c["complete"]:
            continue
        spec = c["spec"]
        if spec.get("reject") and spec.get("boundary") != "over":
            continue
        if spec.get("reject"):
            observations.append({"boundary":"over"})
            continue
        dims = dict(c["levels"])
        if "profile" in c:
            dims.update(profile=c["profile"], nvm=c["profile"] in ("C","D"))
        if spec["kind"] == "field":
            dims.update(type=spec["type"], access=spec["access"])
            dims.setdefault("nvm", bool(spec.get("enabled")))
            for k in ("form","boundary"):
                if k in spec:
                    dims[k] = spec[k]
        if spec["kind"].startswith("unused-"):
            dims["unused"] = spec["kind"]
        if spec["kind"] == "variant":
            dims["variant"] = spec["name"]
        dims["reserved"] = spec["kind"] == "reserved"
        observations.append(dims)

    def measure(names, rows):
        expected = list(product(*(factors[k] for k in names)))
        observed = {tuple(r.get(k) for k in names) for r in rows}
        missing = [v for v in expected if v not in observed]
        return dict(name=" × ".join(names), total=len(expected), covered=len(expected)-len(missing), missing=missing)

    records = [measure([k], observations) for k in factors]
    records.extend(measure(pair, observations) for pair in matrix["coverage_pairs"])
    records.append(measure(list(matrix["factors"]), [c["levels"] for c in cases
                          if c["complete"] and c["spec"]["kind"] == "mix"]))
    return records


def evaluate(out):
    run = read(out / "run.json")
    results = []
    for spec in run["specs"]:
        name = spec["id"]
        folder = out / "cases" / name
        try:
            case = assess(folder, spec, run["generation"][name], run)
        except (ValueError, KeyError, OSError, TypeError) as exc:
            case = dict(id=name,spec=spec,complete=False,status="INCOMPLETE",reason=str(exc),findings=[])
        save(folder / "verdict.json", case)
        results.append(case)
    groups = {}
    for case in results:
        for hit in case["findings"]:
            key = (hit["status"], hit["diagnostic"], hit["file"], hit["reason"])
            group = groups.setdefault(key, dict(status=key[0], diagnostic=key[1], file=key[2],
                                               reason=key[3], family=hit["family"], hits=0, cases=[]))
            group["hits"] += 1
            if not group["cases"] or group["cases"][-1] != case["id"]:
                group["cases"].append(case["id"])
    state = worst([c["status"] for c in results])
    totals = Counter()
    for c in results:
        totals.update(c.get("counts", {}))
    issues = {k:{"hits":sum(v["hits"] for v in groups.values() if v["diagnostic"] == k),
                 "cases":len({case_id for v in groups.values() if v["diagnostic"] == k for case_id in v["cases"]})}
              for k in sorted({v["diagnostic"] for v in groups.values()})}
    engine = run.get("engine", {})
    families, contracts = summarize(results, bool(engine.get("generator_rules")),
                                    bool(engine.get("line_width")), bool(engine.get("brace_rules")),
                                    bool(engine.get("paren_rules")), bool(engine.get("cast_rules")),
                                    bool(engine.get("keyword_rules")), bool(engine.get("parameter_rules")),
                                    bool(engine.get("comment_rules")), engine.get("control_rules", ()),
                                    engine.get("byte_rules", ()), engine.get("spacing_rules", ()),
                                    engine.get("file_name_rules", ()), engine.get("header_rules", ()),
                                    engine.get("module_rules", ()), engine.get("banner_rules", ()),
                                    engine.get("type_rules", ()), engine.get("width_rules", ()),
                                    engine.get("sign_rules", ()), engine.get("float_rules", ()),
                                    engine.get("record_rules", ()), engine.get("bool_rules", ()),
                                    engine.get("function_name_rules", ()), engine.get("variable_name_rules", ()),
                                    engine.get("storage_rules", ()), engine.get("pointer_rules", ()),
                                    engine.get("prefix_rules", ()), engine.get("language_rules", ()),
                                    engine.get("tag_rules", ()))
    data = dict(schema_version=2, families=families, generator_checks=contracts, status=state, exit_code=EXIT[state], mode=run["mode"],
                generator_sha256=run["generator_sha256"], engine=run.get("engine"), error=run.get("engine_error"),
                counts=dict(Counter(c["status"] for c in results)), finding_counts=dict(totals),
                jobs=run.get("jobs"), analysis_wall_seconds=run.get("analysis_wall_seconds"),
                profiles=dict(Counter(c["profile"] for c in results if c["complete"] and "profile" in c)),
                diagnostics=issues, coverage=coverage(run["matrix"], results),
                syntax=dict(Counter(c["syntax"] for c in results if "syntax" in c)),
                expected_rejections=sum(bool(c["spec"].get("reject")) and c["complete"] for c in results),
                groups=[groups[key] for key in sorted(groups)],
                cases=[{k:v for k,v in case.items() if k != "findings"} for case in results])
    save(out / "result.json", data)
    return data, results

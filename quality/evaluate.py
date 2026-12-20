from collections import Counter
from itertools import product
from cases import read
from summary import family, attach_evidence, summarize
from decisions import api_prefix_evidence, decide
from engine import digest, save

STATUS = ("INCOMPLETE", "FAIL", "REVIEW", "PASS")
EXIT = dict(INCOMPLETE=2, FAIL=1, REVIEW=3, PASS=0)


def worst(states):
    values = set(states)
    return next((s for s in STATUS if s in values), "PASS")


def assess(folder, spec, generated, run):
    case = {"id":spec["id"], "spec":spec, "status":"INCOMPLETE", "findings":[], "complete":False,
            "levels":generated.get("levels",{}), "warnings":generated.get("warnings",[])}

    def stop(status, reason):
        return dict(case, status=status, reason=reason)

    if "error" in generated:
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
    if raw["syntax"] == "FAIL" and not raw.get("issues"):
        return stop("FAIL", raw["syntax_error"])
    manifest = read(folder / "modbus_manifest.json")
    if raw["manifest"] != manifest["body_sha256"] or any(
            digest(folder / name) != meta["sha256"] for name,meta in manifest["files"].items()):
        return stop("INCOMPLETE", "解析後に生成物が変わりました")
    if (raw["syntax"] == "FAIL" or raw["analysis"] in ("PP_FAIL", "NAME_FAIL")) and raw["issues"]:
        for hit in raw["issues"]:
            status, reason = decide(hit, manifest, {}, run["engine"]["cppcheck"])
            finding = dict(hit, status=status, reason=reason)
            case["findings"].append(dict(finding, family=family(finding)))
        case["counts"] = dict(Counter(h["status"] for h in case["findings"]))
        if raw["analysis"] == "QUALIFIER_FAIL":
            return stop("FAIL", "MISRA 17.13 違反のため、以降の解析を中止")
        if raw["syntax"] == "FAIL":
            return stop("FAIL", raw["syntax_error"])
        if raw["analysis"] == "NAME_FAIL":
            return stop("FAIL", "識別子の規約違反のため、以降の解析を中止")
        return stop("FAIL", "プリプロセッサ規約違反のため、以降の解析を中止")
    attach_evidence(case, folder, raw, run, digest)
    rules = {r["rule"]:r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
    case["max_depth"] = raw["max_depth"]
    case["manifest"] = raw["manifest"]
    prefixes = (api_prefix_evidence(folder, manifest)
                if any(h["diagnostic"] == "misra-c2012-5.2" for h in raw["issues"]) else {})
    for hit in raw["issues"]:
        status, reason = decide(hit, manifest, rules, run["engine"]["cppcheck"], prefixes, folder)
        if hit["diagnostic"] == "misra-c2012-5.2" and status == "ACCEPTED":
            hit = dict(hit, prefix_evidence=prefixes[hit["line"]])
        finding = dict(hit, status=status, reason=reason)
        case["findings"].append(dict(finding, family=family(finding)))
    case["counts"] = dict(Counter(h["status"] for h in case["findings"]))
    if raw["analysis"] != "COMPLETE":
        return stop("INCOMPLETE", "対象不一致 " + ", ".join(raw["unread"] + raw["unexpected"]))
    case["complete"] = True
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
    families, contracts = summarize(results, bool(run.get("engine", {}).get("generator_rules")))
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

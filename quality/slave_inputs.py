"""Scope and positive controls for generated Slave outputs."""
import hashlib
import json
import re
from pathlib import Path

LAYER = Path("generated")
PROBE = """void action(void);
void flow(int x)
{
    if (x == 0) { action(); } else if (x == 1) { action(); }
    if (x == 0) { action(); } else if (x == 2) { action(); } else {}
    if (x == 0) { action(); } else if (x == 3) { action(); } else { ; }
    if (x == 0) { action(); } else if (x == 4) { action(); } else { /*   */ }
    if (x == 0) { action(); } else if (x == 5) { action(); } else { /* @no_action */ }
    if (x == 0) { action(); } else if (x == 6) { action(); } else { action(); }
    if (x == 0) { action(); } else {}
    if (x == 0) { action(); } else if (x == 7) { action(); } else { /* keep */ }
    if (x == 0) { action(); } else if (x == 8) { action(); } else { /* @no_action */ action(); }
    if (x == 0) { action(); } else if (x == 9) { action(); } else { /* @no_action Keep state. */ }
    if (x == 0) { action(); } else if (x == 10) { action(); } else { /* @no_actionable */ }
    switch (x) { case 0: action(); break; case 1: break; }
    switch (x) { case 0: break; default: break; }
    switch (x) { case 0: break; default: /* @no_action */ break; }
    switch (x) { default: action(); break; case 1: break; }
    switch (x) { case 0: break; default: /* @no_action */ action(); break; }
    switch (x) { case 0: break; default: /* keep */ break; }
    /* goto done; */
    (void)"goto done;";
    if (x != 0) { goto done; }
    action();
done:
    return;
}
void flat(int x) { { (void)(x ? 1 : 0); } }
void limit(int x)
{
    if (x == 1) { action(); }
    else if (x == 2) { action(); }
    else if (x == 3) {
        switch (x) { case 3: for (; x > 0; --x) { action(); } break; default: action(); break; }
    } else { action(); }
}
void deep(int x)
{
    if (x == 0) { action(); }
    else { if (x > 0) { while (x > 1) { do { --x; } while (x > 2); } } }
}
"""


def read_rule(path):
    rule = json.loads(path.read_text(encoding="utf-8"))
    if (rule["id"] != "FLOW-001" or rule["engine"] != "cppcheck" or rule["severity"] != "error"
            or rule["allow_deviation"] is not False or not isinstance(rule["name"], str)
            or not rule["name"].strip() or rule["tag"] != "@no_action" or rule["check"] != {
                "missing": "misra-c2012-15.7", "empty": "slave_flow-emptyFinalElse",
                "untagged": "slave_flow-invalidTag", "conflict": "slave_flow-tagWithCode",
            }):
        raise ValueError("slave_rule.json の FLOW-001 を確認してください。")
    return rule


def read_default_rule(path):
    rule = json.loads(path.read_text(encoding="utf-8"))
    if (rule["id"] != "FLOW-002" or rule["engine"] != "cppcheck" or rule["severity"] != "error"
            or rule["allow_deviation"] is not False or rule["tag"] != "@no_action"
            or not isinstance(rule["name"], str) or not rule["name"].strip() or rule["check"] != {
                "default_missing": "misra-c2012-16.4", "default_untagged": "slave_flow-defaultUntagged",
                "default_conflict": "slave_flow-defaultConflict",
            }):
        raise ValueError("default_rule.json の FLOW-002 を確認してください。")
    return rule


def read_goto_rule(path):
    rule = json.loads(path.read_text(encoding="utf-8"))
    if (rule["id"] != "FLOW-003" or rule["engine"] != "cppcheck" or rule["severity"] != "error"
            or rule["allow_deviation"] is not False or not isinstance(rule["name"], str)
            or not rule["name"].strip() or rule["check"] != {"goto": "misra-c2012-15.1"}):
        raise ValueError("goto_rule.json の FLOW-003 を確認してください。")
    return rule


def read_nesting_rule(path):
    rule = json.loads(path.read_text(encoding="utf-8"))
    if (rule["id"] != "FLOW-004" or rule["engine"] != "cppcheck" or rule["severity"] != "error"
            or rule["allow_deviation"] is not False or not isinstance(rule["name"], str)
            or not rule["name"].strip() or rule["check"] != {"nesting": "slave_flow-nestingDepth"}
            or type(rule["max_depth"]) is not int or rule["max_depth"] < 0):
        raise ValueError("nesting_rule.json の FLOW-004 を確認してください。")
    return rule


def function_depths(errors, diagnostic, inputs):
    depths = {}
    for e in errors:
        if e.get("id") != diagnostic:
            continue
        loc = e.find("location").attrib
        path = Path(loc["file"]).as_posix()
        if path not in inputs:
            continue
        match = re.fullmatch(r"Depth ([0-9]+) (\w+)", e.get("msg", ""))
        if not match:
            raise ValueError(f"ネストの計測結果を解釈できません。 {e.get('msg')}")
        key = (path, int(loc["line"]), int(loc["column"]), match[2])
        depths[key] = max(depths.get(key, 0), int(match[1]))
    return [{"file": path, "line": line, "column": column, "function": name, "depth": depth}
            for (path, line, column, name), depth in sorted(depths.items())]


def prepare(source, work):
    manifest = json.loads((source / "modbus_manifest.json").read_text(encoding="utf-8-sig"))
    digest = manifest.pop("body_sha256")
    body = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    if (manifest["generator"] != "modbus-slave-regmap-generator" or manifest["schema_version"] != 1
            or hashlib.sha256(body.encode()).hexdigest() != digest):
        raise ValueError("Slave 生成一覧の形式またはハッシュが一致しません。")
    (work / LAYER).mkdir(parents=True)
    files = []
    for name, meta in sorted(manifest["files"].items()):
        if not name.endswith((".c", ".h")):
            continue
        if Path(name).name != name or ":" in name or (source / name).is_symlink():
            raise ValueError(f"不正な生成ファイル名です。 {name}")
        payload = (source / name).read_bytes()
        if len(payload) != meta["bytes"] or hashlib.sha256(payload).hexdigest() != meta["sha256"]:
            raise ValueError(f"生成一覧と実ファイルが一致しません。 {name}")
        (work / LAYER / name).write_bytes(payload)
        files.append((LAYER / name).as_posix())
    if not all(any(f.endswith(ext) for f in files) for ext in (".c", ".h")):
        raise ValueError("Slave の C または H が生成一覧にありません。")
    return {"files": files, "body_sha256": digest}


def verify_probe(errors, diagnostics):
    rows = function_depths(errors, diagnostics["nesting"], {"flow.c"})
    actual_depths = {r["function"]: r["depth"] for r in rows}
    if actual_depths != {"flow": 1, "flat": 0, "limit": 3, "deep": 4}:
        raise ValueError(f"ネストの検出テストが不一致です。 {actual_depths}")
    expected = {
        diagnostics["missing"]: [4], diagnostics["empty"]: [5, 6, 7],
        diagnostics["untagged"]: [11, 14], diagnostics["conflict"]: [12],
        "slave_flow-noAction": [8, 13], "slave_flow-code": [9, 35],
        diagnostics["default_missing"]: [15], diagnostics["default_untagged"]: [16, 20],
        diagnostics["default_conflict"]: [19], diagnostics["goto"]: [23],
        "slave_flow-defaultNoAction": [17], "slave_flow-defaultCode": [18, 34],
    }
    for name, lines in expected.items():
        actual = sorted(int(e.find("location").get("line")) for e in errors if e.get("id") == name)
        if actual != lines:
            raise ValueError(f"分岐の検出テストが不一致です。 {name} {actual}")


def evidence(errors, inputs, defaults=False):
    kinds = ({"slave_flow-defaultCode": "code", "slave_flow-defaultNoAction": "noAction"} if defaults else
             {"slave_flow-code": "code", "slave_flow-noAction": "noAction"})
    seen = set()
    outcomes = {}
    for e in errors:
        diagnostic = e.get("id")
        if diagnostic != "slave_flow-input" and diagnostic not in kinds:
            continue
        loc = e.find("location").attrib
        path = Path(loc["file"]).as_posix()
        if diagnostic == "slave_flow-input":
            seen.add(path)
        elif path in inputs:
            key = (path, int(loc["line"]), int(loc["column"]))
            outcomes[key] = kinds[diagnostic]
    diff = set(inputs) ^ seen
    if diff:
        raise ValueError(f"アドオンの読み込み対象と生成一覧が一致しません。 {sorted(diff)[:3]}")
    return [{"file": f, "line": line, "column": col, "kind": kind}
            for (f, line, col), kind in sorted(outcomes.items())]

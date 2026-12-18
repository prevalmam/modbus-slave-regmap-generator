"""Construct stable case IDs. 2 denotes at least two, not exactly two."""
from itertools import product
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def cases(matrix, mode):
    result = {}

    def add(id, reason, **spec):
        if id in result:
            raise ValueError(f"duplicate case {id}")
        if not reason.strip():
            raise ValueError(f"missing reason for {id}")
        result[id] = dict(id=id, reason=reason, **spec)

    factors = matrix["factors"]
    for values in product(*factors.values()):
        reason = "更新通知・BUSY・書込判定・グループ検証・部分初期化の順に" + "／".join(
            matrix["levels"][v] for v in values)
        add("mix-" + "".join(map(str, values)), reason=reason, kind="mix", levels=dict(zip(factors, values)))
    for t, (ro, rw, internal) in matrix["limits"].items():
        for form in matrix["forms"]:
            if t == "string" and form == "scalar":
                continue
            for enabled in ("off", "on"):
                add(f"single-{t}-{form}-{enabled}", kind="field", type=t, form=form,
                    reason=f"{t} の {form} で追加機能 {enabled}", access="RW", length=1 if form == "scalar" else 4, enabled=enabled == "on")
        for access in matrix["access"]:
            limit = {"RO": ro, "internal": internal}.get(access, rw)
            step = 2 if t == "string" else 1
            for label, length in [("min", step), ("max", limit), ("over", limit + step)]:
                purpose = {"min":"最小", "max":"上限", "over":"上限超過を拒否"}[label]
                add(f"{label}-{t}-{access}", kind="field", type=t, access=access, length=length,
                    reason=f"{t}・{access} の長さ {length}（{purpose}）", boundary=label, reject="length" if label == "over" else None)
    for access, flags in matrix["forbidden"].items():
        for flag in flags:
            add(f"reject-{access}-{flag}", kind="field", type="uint16_t", access=access,
                reason=f"{access} で {flag} を拒否", length=1, reject=flag, flag=flag)
    for name in matrix["variants"]:
        for enabled in ("off", "on"):
            add(f"{name}-{enabled}", reason=f"{name} で追加機能 {enabled}",
                kind="variant", name=name, enabled=enabled == "on")
    for spec in read(HERE / "cases/extra.json"):
        add(**spec)
    regression = []
    for entry in read(HERE / "regression/cases.json"):
        key = entry["id"]
        if not entry["reason"].strip():
            raise ValueError(f"missing regression reason for {key}")
        regression.append(key)
        result[key]["regression"] = entry["reason"]
    sets = {"quick": matrix["quick"], "regression": regression, "full": list(result)}
    for name, keys in sets.items():
        if not keys or len(keys) != len(set(keys)) or not result.keys() >= set(keys):
            raise ValueError(f"empty, duplicate or unknown case in {name}")
    modes = [mode] if isinstance(mode, str) else mode
    if not modes:
        raise ValueError("empty selection")
    selected = dict.fromkeys(key for name in modes for key in sets[name])
    return [result[key] for key in selected]

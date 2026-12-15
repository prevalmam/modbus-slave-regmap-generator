"""Construct stable case IDs. 2 denotes at least two, not exactly two."""
from itertools import product
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def cases(matrix, mode):
    result = {}

    def add(id, **spec):
        if id in result:
            raise ValueError(f"duplicate case {id}")
        result[id] = dict(id=id, **spec)

    factors = matrix["factors"]
    for values in product(*factors.values()):
        add("mix-" + "".join(map(str, values)), kind="mix", levels=dict(zip(factors, values)))
    for t, (ro, rw, internal) in matrix["limits"].items():
        for form in matrix["forms"]:
            if t == "string" and form == "scalar":
                continue
            for enabled in ("off", "on"):
                add(f"single-{t}-{form}-{enabled}", kind="field", type=t, form=form,
                    access="RW", length=1 if form == "scalar" else 4, enabled=enabled == "on")
        for access in matrix["access"]:
            limit = {"RO": ro, "internal": internal}.get(access, rw)
            step = 2 if t == "string" else 1
            for label, length in [("min", step), ("max", limit), ("over", limit + step)]:
                add(f"{label}-{t}-{access}", kind="field", type=t, access=access, length=length,
                    boundary=label, reject="length" if label == "over" else None)
    for access, flags in matrix["forbidden"].items():
        for flag in flags:
            add(f"reject-{access}-{flag}", kind="field", type="uint16_t", access=access,
                length=1, reject=flag, flag=flag)
    for name in matrix["variants"]:
        for enabled in ("off", "on"):
            add(f"{name}-{enabled}", kind="variant", name=name, enabled=enabled == "on")
    for spec in read(HERE / "cases/extra.json"):
        add(**spec)
    regression = {r["id"]: r["reason"] for r in read(HERE / "regression/cases.json")}
    for id, reason in regression.items():
        result[id]["regression"] = reason
    selected = {"quick": matrix["quick"], "full": result, "regression": regression}[mode]
    if not selected or len(selected) != len(set(selected)):
        raise ValueError("Empty or duplicate selection")
    return [result[k] for k in selected]

"""Inspect the generator using synthetic inputs and the public sample."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import os
import shutil
from pathlib import Path
import sys

from cases import cases, read, HERE
from engine import Engine, digest, generate, save


def execute(args, out):
    matrix = read(HERE / "matrix.json")
    specs = cases(matrix, args.mode)
    record = {"mode":args.mode, "matrix":matrix, "specs":specs,
              "generator_sha256":digest(HERE.parent / "modbus-regmap-editor.html")}
    root = out / "cases"
    generated = generate(specs, root)
    record["generation"] = generated
    try:
        engine = Engine(args.cppcheck, args.clang, args.clang_tidy)
        record["engine"] = engine.meta
        if not engine.tidy:
            print("SKIP misc-use-internal-linkage (specify --clang-tidy)", file=sys.stderr)
    except Exception as exc:
        engine = None
        record["engine_error"] = str(exc)
    save(out / "run.json", record)

    def inspect(spec):
        name = spec["id"]
        if spec.get("reject") or "levels" not in generated[name] or engine is None:
            return
        try:
            raw = engine.check(root / name)
        except Exception as exc:
            raw = {"error":str(exc), "analysis":"INCOMPLETE"}
        save(root / name / "analysis.json", raw)

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        for i, _ in enumerate(pool.map(inspect, specs), 1):
            if i % 25 == 0 or i == len(specs):
                print(f"{i}/{len(specs)}", flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["quick","full","regression"])
    p.add_argument("--cppcheck", default=os.getenv("CPPCHECK"))
    p.add_argument("--clang", default="clang")
    p.add_argument("--clang-tidy", default=os.getenv("CLANG_TIDY") or shutil.which("clang-tidy"),
                   help="Check internal function linkage with clang-tidy")
    p.add_argument("--jobs", type=int, default=3)
    p.add_argument("--out", type=Path, help="New output directory")
    args = p.parse_args()
    if args.jobs < 1:
        p.error("--jobs must be positive")
    out = (args.out or HERE.parent / "build/quality" / (args.mode + datetime.now().strftime("-%Y%m%d-%H%M%S"))).resolve()
    out.mkdir(parents=True, exist_ok=False)
    print(out, flush=True)
    try:
        execute(args, out)
        from report import finish
        return finish(out)
    except Exception as exc:
        save(out / "result.json", {"status":"INCOMPLETE","error":str(exc),"mode":args.mode})
        print(f"INCOMPLETE {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

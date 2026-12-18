"""Inspect sample and synthetic cases with the bundled rules."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import os
import shutil
from pathlib import Path
import sys
import time

from cases import cases, read, HERE
from engine import Engine, digest, generate, save


def execute(args, out):
    start = time.perf_counter()
    matrix = read(HERE / "matrix.json")
    specs = cases(matrix, args.mode)
    record = {"mode":"+".join(args.mode), "jobs":args.jobs, "matrix":matrix, "specs":specs,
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
            begin = time.perf_counter()
            raw = engine.check(root / name)
            raw["seconds"] = round(time.perf_counter() - begin, 3)
        except Exception as exc:
            raw = {"error":str(exc), "analysis":"INCOMPLETE"}
        save(root / name / "analysis.json", raw)

    # Start the largest translation units early, retaining the requested report order.
    def weight(spec):
        source = root / spec["id"] / "modbus_slave.c"
        return source.stat().st_size if source.is_file() else 0

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        jobs = [pool.submit(inspect, spec) for spec in sorted(specs, key=weight, reverse=True)]
        for i, job in enumerate(as_completed(jobs), 1):
            job.result()
            if i % 25 == 0 or i == len(specs):
                print(f"{i}/{len(specs)}", flush=True)
    record["analysis_wall_seconds"] = round(time.perf_counter() - start, 3)
    save(out / "run.json", record)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", nargs="+", choices=["quick","full","regression"])
    p.add_argument("--cppcheck", default=os.getenv("CPPCHECK"))
    p.add_argument("--clang", default="clang")
    p.add_argument("--clang-tidy", default=os.getenv("CLANG_TIDY") or shutil.which("clang-tidy"),
                   help="Check internal function linkage with clang-tidy")
    p.add_argument("--jobs", type=int, default=3)
    p.add_argument("--out", type=Path, help="New output directory")
    args = p.parse_args()
    args.mode = list(dict.fromkeys(args.mode))
    mode = "+".join(args.mode)
    if args.jobs < 1:
        p.error("--jobs must be positive")
    out = (args.out or HERE.parent / "build/quality" / (mode + datetime.now().strftime("-%Y%m%d-%H%M%S"))).resolve()
    out.mkdir(parents=True, exist_ok=False)
    print(out, flush=True)
    try:
        execute(args, out)
        from report import finish
        return finish(out)
    except Exception as exc:
        save(out / "result.json", {"status":"INCOMPLETE","error":str(exc),"mode":mode})
        print(f"INCOMPLETE {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

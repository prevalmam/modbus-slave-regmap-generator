"""Standalone checks for generated C/H, using the bundled analysis model."""
import re
import xml.etree.ElementTree as ET
import slave_inputs as slave
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from cases import HERE, read


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


def generate(specs, target):
    target.mkdir(parents=True, exist_ok=False)
    proc = subprocess.run(["node", str(HERE / "generate.cjs"), str(target)],
                          input=json.dumps(specs), encoding="utf-8", capture_output=True, timeout=180)
    if proc.returncode:
        raise RuntimeError(proc.stderr[:1000])
    results = json.loads(proc.stdout)
    if set(results) != {s["id"] for s in specs}:
        raise ValueError("構成一覧と生成結果が一致しません")
    return results


RULES = HERE / "rules"
PROBE = """#include <stdlib.h>
void example(void)
{
    void *p = malloc(4U);
    free(p);
    p = calloc(2U, 4U);
    p = realloc(p, 8U);
    /* malloc(1U) */
    (void)"free(p)";
}
"""


def invoke(exe, work, flags, files, config=False, slave=False):
    (work / "units.txt").write_text("\n".join(files) + "\n", encoding="utf-8")
    options = ["--check-config", "--enable=missingInclude"] if config else [
        "--enable=style,information", "--addon=misra", "--addon-python=" + sys.executable,
    ]
    if slave and not config:
        options.append("--addon=" + str(HERE / "slave_flow.py"))
    cmd = [exe, "--std=c89", "--platform=" + str(RULES / "platform.xml"),
           "--file-list=units.txt", "-j8", *flags, *options, "--xml", "--xml-version=2"]
    proc = subprocess.run(cmd, cwd=work, capture_output=True, timeout=600, check=False,
                          env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
    if proc.returncode:
        raise ValueError(f"Cppcheck 終了値 {proc.returncode}  {proc.stderr.decode('utf8', 'replace')[:400]}")
    xml = ET.fromstring(proc.stderr)
    if xml.find("errors") is None or xml.find("cppcheck") is None:
        raise ValueError("Cppcheck の XML を確認してください。")
    log = proc.stdout.decode("utf8", "replace").replace("\\", "/")
    checked = set(re.findall(r"^Checking (.+?\.c) \.\.\.", log, re.MULTILINE))
    if checked != set(files):
        raise ValueError(f"処理対象を照合できません。 {len(checked)} / {len(files)}")
    errors = xml.findall("errors/error")
    for e in errors:
        if config or e.get("id") in {
            "internalError", "syntaxError", "preprocessorErrorDirective", "preprocessorError",
            "missingInclude", "missingIncludeSystem", "toomanyconfigs", "unknownMacro",
            "cppcheckError", "unmatchedSuppression", "addonError", "invalidAddon",
            "purgedConfiguration", "noValidConfiguration", "fileError",
        } or e.get("severity") == "internal":
            loc = e.find("location")
            where = f"{loc.get('file')}:{loc.get('line')}" if loc is not None else e.get("file0", "")
            raise ValueError(f"{e.get('id')}  {where}  {e.get('msg')}")
    return xml.find("cppcheck").attrib["version"], errors


def check_c89(clang, work, units):
    return subprocess.run([clang, "-std=c89", "-fsyntax-only", "-pedantic-errors",
                           "-Werror=declaration-after-statement", "-Werror=unused-function", *units],
                          cwd=work, capture_output=True, timeout=120)


LINKAGE = "misc-use-internal-linkage"


def check_linkage(tidy, work, units):
    config = {"Checks": "-*," + LINKAGE, "CheckOptions": {
        LINKAGE + ".AnalyzeFunctions": "true", LINKAGE + ".AnalyzeVariables": "false"}}
    proc = subprocess.run([tidy, "--quiet", "--config=" + json.dumps(config), *units, "--",
                           "-std=c89", "--target=msp430", "-ffreestanding", "-nostdinc", "-isystem", str(HERE / "include")],
                          cwd=work, capture_output=True, encoding="utf-8", errors="replace", timeout=120)
    if proc.returncode:
        raise ValueError((proc.stdout + proc.stderr)[:2000] or "clang-tidy failed")
    paths = {(Path(work) / unit).resolve() for unit in units}
    issues = []
    for text in (proc.stdout + "\n" + proc.stderr).splitlines():
        if not text.endswith("[" + LINKAGE + "]"):
            continue
        match = re.fullmatch(r"(.+):(\d+):(\d+): warning: (.+) \[misc-use-internal-linkage\]", text)
        if not match:
            raise ValueError(text)
        file, line, col, message = match.groups()
        path = (Path(work) / file).resolve()
        if path not in paths:
            raise ValueError(text)
        issues.append(dict(diagnostic=LINKAGE, file=path.name, line=int(line), column=int(col),
                           source=path.read_text(encoding="utf-8").splitlines()[int(line)-1],
                           severity="style", custom=LINKAGE, message=message))
    return issues


class Engine:
    def __init__(self, cppcheck, clang, clang_tidy=None):
        self.tidy = str(Path(shutil.which(clang_tidy) or clang_tidy).resolve()) if clang_tidy else None
        self.exe = cppcheck or "cppcheck"
        self.exe = Path(shutil.which(str(self.exe)) or self.exe).resolve()
        self.clang = shutil.which(clang)
        if not self.exe.is_file() or not self.clang:
            raise ValueError("Cppcheck / Clang の場所を確認してください")
        self.flags = ["-I" + str(HERE / "include")]
        self.rules = [read(RULES / "rules.json"), slave.read_rule(RULES / "slave_rule.json"),
                      slave.read_default_rule(RULES / "default_rule.json"), slave.read_goto_rule(RULES / "goto_rule.json"),
                      slave.read_continue_rule(RULES / "continue_rule.json"),
                      slave.read_enum_rule(RULES / "enum_rule.json"),
                      slave.read_nesting_rule(RULES / "nesting_rule.json")]
        self.limit = self.rules[-1]["max_depth"]
        checks = {key: val for rule in self.rules[1:] for key, val in rule["check"].items()}
        self.custom = {val: rule["id"] for rule in self.rules[1:] for val in rule["check"].values()}
        heap = self.rules[0]["check"]["diagnostic"]
        self.custom[heap] = self.rules[0]["id"]
        self.depth = checks["nesting"]
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            (work / "example.c").write_text(PROBE, encoding="utf-8", newline="\n")
            self.version, hits = invoke(self.exe, work, self.flags, ["example.c"])
            if sorted(int(e.find("location").get("line")) for e in hits if e.get("id") == heap) != [4,5,6,7]:
                raise ValueError("Heap probe failed")
            (work / "flow.c").write_text(slave.PROBE, encoding="utf-8", newline="\n")
            _, hits = invoke(self.exe, work, self.flags, ["flow.c"], slave=True)
            slave.verify_probe(hits, checks)
            if self.tidy:
                (work / "api.h").write_text("void api(void);\n", encoding="utf-8")
                (work / "probe.c").write_text(
                    '#include "api.h"\nint shared;\nstatic void local(void) {}\n'
                    'void helper(void) { local(); }\nvoid api(void) { helper(); }\n', encoding="utf-8")
                probe = check_linkage(self.tidy, work, ["probe.c"])
                if [hit["line"] for hit in probe] != [4]:
                    raise ValueError("clang-tidy linkage self-test failed")
        self.meta = {"cppcheck": self.version, "clang": subprocess.check_output(
            [self.clang, "--version"], encoding="utf-8", errors="replace").splitlines()[0],
            "self_test":"PASS", "custom":self.custom, "depth_limit":self.limit,
            "kit_sha256":{p.relative_to(HERE).as_posix():digest(p)
                          for p in sorted(HERE.rglob("*")) if p.suffix in (".json",".py",".xml",".h",".cjs")}}

        self.meta["clang_tidy"] = (subprocess.check_output(
            [self.tidy, "--version"], encoding="utf-8", errors="replace").strip() if self.tidy else None)

    def check(self, src):
        with tempfile.TemporaryDirectory() as d:
            return self.scan(src, Path(d))

    def scan(self, src, work):
        manifest = read(src / "modbus_manifest.json")
        info = slave.prepare(src, work)
        inputs = info["files"]
        if {Path(x).name for x in inputs} != {p.name for p in src.iterdir() if p.suffix in (".c",".h")}:
            raise ValueError("生成一覧外のC/Hがあります")
        catalog = src / "modbus_design_decisions.json"
        if digest(catalog) != manifest["files"][catalog.name]["sha256"]:
            raise ValueError("設計判断のハッシュ不一致")
        units = [x for x in inputs if x.endswith(".c")]
        proc = check_c89(self.clang, work, units)
        result = {"manifest":info["body_sha256"], "units":len(units), "input_count":len(inputs),
                  "issues":[], "outside":{}, "syntax":"PASS", "analysis":"INCOMPLETE"}
        if proc.returncode:
            text = proc.stderr.decode("utf-8", "replace")[:3000]
            if "error:" not in text or "file not found" in text or "clang: error:" in text:
                raise ValueError(text or "Clang failed")
            result.update(syntax="FAIL", syntax_error=text)
            return result
        if self.tidy:
            result["issues"].extend(check_linkage(self.tidy, work, units))
        invoke(self.exe, work, self.flags, units, config=True)
        version, errors = invoke(self.exe, work, self.flags, units, slave=True)
        if version != self.version:
            raise ValueError("Cppcheck version changed")
        seen = {Path(e.find("location").get("file")).as_posix() for e in errors if e.get("id") == "slave_flow-input"}
        result["unread"] = sorted(set(inputs) - seen)
        result["unexpected"] = sorted(seen - set(inputs))
        if not result["unread"] and not result["unexpected"]:
            for defaults in (False, True):
                slave.evidence(errors, inputs, defaults)
            result["analysis"] = "COMPLETE"
        depths = slave.function_depths(errors, self.depth, inputs)
        result["max_depth"] = max((r["depth"] for r in depths), default=0)
        sources = {p:(work / p).read_text(encoding="utf-8").splitlines() for p in inputs}
        for e in errors:
            diag = e.get("id")
            if diag in ("slave_flow-input","slave_flow-code","slave_flow-noAction",
                        "slave_flow-defaultCode","slave_flow-defaultNoAction"):
                continue
            loc = e.find("location")
            name = Path(loc.get("file")).as_posix() if loc is not None else ""
            if name and name not in inputs:
                result["outside"][diag] = result["outside"].get(diag, 0) + 1
                continue
            line, col = (int(loc.get(a, 0)) if loc is not None else 0 for a in ("line","column"))
            if diag == self.depth and int(e.get("msg").split()[1]) <= self.limit:
                continue
            lines = sources.get(name, [])
            result["issues"].append(dict(diagnostic=diag, file=Path(name).name, line=line, column=col,
                source=lines[line-1] if 0 < line <= len(lines) else "", message=e.get("msg",""),
                severity=e.get("severity"), custom=self.custom.get(diag)))
        result["issues"].sort(key=lambda x:(x["diagnostic"], x["file"], x["line"], x["column"], x["message"]))
        return result

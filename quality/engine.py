"""Standalone checks for generated C/H, using the bundled analysis model."""
import hashlib
import xml.etree.ElementTree as ET
import slave_inputs as slave
import re
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from cases import HERE, read
from preprocessor import WIDTH_POLICY, WIDTH_RULES, check_width_types
from identifiers import POLICY as NAME_POLICY, check_names, check_similar_names
from library_policy import load_library_policy
from preprocessor import check_preprocessor, load_policy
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
import line_width
import braces
import parentheses
import casts
import keywords
import parameters
from decisions import cppcheck_fail_ids, confirmed_diagnostics
from bitfields import check_bitfields, load_rule, verify_bitfields
from enum_lookup import preprocess, verify_enums
from generator_checks import rules as generator_rules, check_generator
from pointer_function import check_stdarg, load_policies
from side_effects import load_short_circuit_rule, load_return_rule
from control_flow import load_break_rule
from octal import check_octal, load_numeric_rule, verify_octal


# Exercise the configured diagnostics on the inspection kit's 16-bit int target.
FAIL_PROBE = """int divide(void) { int d = 0; return 1 / d; }
int add(void) { int n = 32767; return n + 1; }
unsigned int shift(void) { return 1U << 32; }
int order(int i) { return i++ + i; }
int unset(void) { int n; return n; }
int conditional(int valid) { int n; if (valid != 0) { n = 1; } return n; }
int assigned(void) { int n; n = 1; return n; }
"""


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
    for row in results.values():
        if "error" in row and "file_names" in row:
            # A rejected name cannot be written to disk for the normal scan.
            row["file_name_analysis"] = file_names.analyze(row["file_names"])
    return results


C89_ERRORS = ("-Werror=implicit-function-declaration", "-Werror=return-type",
              "-Werror=array-bounds", "-Werror=return-stack-address", "-Werror=vla")


UNUSED_WARNINGS = ("-Wunused-variable", "-Wunused-const-variable", "-Wunused-but-set-variable")


# This Clang diagnostic can be emitted without a -W option. Only match the
# diagnostic for the function type itself, not its result, parameters or pointer.
FUNCTION_QUALIFIER = re.compile(
    r"(.+):(\d+):(\d+): (warning|error): ('(?:const|volatile|restrict|_Atomic)' qualifier on function type "
    r".+ (?:has unspecified behavior|has no effect and is a Clang extension|has no effect))"
    r"(?: \[-W[\w-]+(?:,-W[\w-]+)*\])?")


def function_qualifier_findings(stderr, sources):
    issues = []
    for text in stderr.decode("utf-8", "replace").splitlines():
        match = FUNCTION_QUALIFIER.fullmatch(text)
        if not match:
            continue
        file, line, column, level, message = match.groups()
        path = Path(file).as_posix()
        if path in sources and 1 <= int(line) <= len(sources[path]):
            issues.append(dict(diagnostic="clang-function-type-qualifier", custom="MISRA 17.13",
                               file=Path(path).name, line=int(line), column=int(column),
                               source=sources[path][int(line)-1], severity="error", message=message,
                               clang_level=level, clang_diagnostic=text))
    return issues


def qualifier_exit_matches(proc, hits):
    """Accept exit 1 only when every Clang error is a recognized input diagnostic."""
    errors = [line for line in proc.stderr.decode("utf-8", "replace").splitlines()
              if re.search(r"(?:^|: )(?:fatal )?error:", line)]
    expected = [h["clang_diagnostic"] for h in hits if h["clang_level"] == "error"]
    return errors == expected and proc.returncode == (1 if errors else 0)


def unused_findings(stderr, sources):
    # Keep warnings as findings so a single unused object does not mask other checks.
    diagnostics = []
    for text in stderr.decode("utf-8", "replace").splitlines():
        if not text.endswith(tuple("[" + flag + "]" for flag in UNUSED_WARNINGS)):
            continue
        match = re.fullmatch(r"(.+):(\d+):(\d+): warning: (.+) \[-W([a-z-]+)\]", text)
        if not match:
            raise ValueError(text)
        file, line, column, message, name = match.groups()
        path = Path(file).as_posix()
        if path not in sources:
            continue
        symbol = re.search(r"variable '(\w+)'", message)
        review = name == "unused-but-set-variable"
        diagnostics.append(dict(diagnostic="clang-" + name, file=Path(path).name,
                                line=int(line), column=int(column), source=sources[path][int(line)-1],
                                symbol=symbol[1] if symbol else "", message=message,
                                severity="warning" if review else "error", custom=None if review else "MISRA 2.8"))
    return diagnostics


def merge_unused(warnings, issue, symbol, lines):
    if issue["diagnostic"] not in ("unusedVariable", "unreadVariable", "misra-c2012-2.8"):
        return False
    for hit in warnings:
        if hit["file"] != issue["file"] or (symbol and hit["symbol"] != symbol):
            continue
        same_location = (hit["line"], hit["column"]) == (issue["line"], issue["column"])
        if not same_location:
            # Clang points at the declaration, Cppcheck at the write. Do not
            # merge across scopes if more than these two uses of the name exist.
            if not (symbol and issue["diagnostic"] == "unreadVariable" and
                    hit["diagnostic"] == "clang-unused-but-set-variable"):
                continue
            token = re.compile(r"\b" + re.escape(symbol) + r"\b")
            if not (token.search(issue["source"]) and token.search(hit["source"]) and
                    sum(len(token.findall(line)) for line in lines) == 2):
                continue
        if hit["custom"] is None and issue["diagnostic"] != "unreadVariable":
            continue
        hit.setdefault("also_reported_by_cppcheck", []).append(issue)
        return True
    return False


def check_c89(clang, work, units):
    return subprocess.run([clang, "-std=c89", "-fsyntax-only", "-pedantic-errors",
                           "-Werror=declaration-after-statement", "-Werror=unused-function",
                           "-Werror=cast-qual", "-Werror=sizeof-array-argument", *C89_ERRORS, *UNUSED_WARNINGS, "-fno-color-diagnostics", *units],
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
        self.type_rule = load_rule()
        self.return_rule = load_return_rule()
        self.break_rule = load_break_rule()
        self.short_circuit_rule = load_short_circuit_rule()
        self.numeric_rule = load_numeric_rule()
        self.library_policy = load_library_policy()
        self.generator_rules = generator_rules()
        self.pointer_function = load_policies()
        self.limit = self.rules[-1]["max_depth"]
        checks = {key: val for rule in self.rules[1:] for key, val in rule["check"].items()}
        self.custom = {val: rule["id"] for rule in self.rules[1:] for val in rule["check"].values()}
        heap = self.rules[0]["check"]["diagnostic"]
        self.custom[heap] = self.rules[0]["id"]
        self.depth = checks["nesting"]
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            verify_bitfields(self.clang, work, self.type_rule)
            (work / "qual.c").write_text(
                "int *cast_away(volatile int *p) { return (int *)p; }\n", encoding="utf-8")
            probe = check_c89(self.clang, work, ["qual.c"])
            if not probe.returncode or b"cast-qual" not in probe.stderr:
                raise ValueError("Rule 11.8 Clang qualifier self-test failed")
            (work / "array.c").write_text(
                "unsigned int size(int data[12]) { return sizeof(data); }\n", encoding="utf-8")
            probe = check_c89(self.clang, work, ["array.c"])
            if not probe.returncode or b"sizeof-array-argument" not in probe.stderr:
                raise ValueError("Rule 12.5 Clang array argument self-test failed")
            probe_source = ("static const int data[] = { 1 };\n"
                            "void f(void) { int missing; int written; written = 1; }\n")
            (work / "unused.c").write_text(probe_source, encoding="utf-8")
            probe = check_c89(self.clang, work, ["unused.c"])
            hits = unused_findings(probe.stderr, {"unused.c": probe_source.splitlines()})
            if probe.returncode or {h["diagnostic"] for h in hits} != {"clang-" + w[2:] for w in UNUSED_WARNINGS}:
                raise ValueError("Rule 2.8 Clang unused-variable self-test failed")
            prototype = ("typedef int check_t(void);\ntypedef const check_t bad_t;\n"
                         "typedef volatile check_t also_bad_t;\ntypedef check_t * const valid_t;\n")
            (work / "prototype.c").write_text(prototype, encoding="utf-8")
            probe = check_c89(self.clang, work, ["prototype.c"])
            hits = function_qualifier_findings(probe.stderr, {"prototype.c": prototype.splitlines()})
            if (not qualifier_exit_matches(probe, hits) or [h["line"] for h in hits] != [2, 3]
                    or not hits[0]["message"].startswith("'const' ")
                    or not hits[1]["message"].startswith("'volatile' ")):
                raise ValueError("Rule 17.13 Clang function qualifier self-test failed")
            verify_octal(work, self.numeric_rule)
            verify_enums(self.clang, work, self.generator_rules["GEN-001"])
            (work / "example.c").write_text(PROBE, encoding="utf-8", newline="\n")
            self.version, hits = invoke(self.exe, work, self.flags, ["example.c"])
            if sorted(int(e.find("location").get("line")) for e in hits if e.get("id") == heap) != [4,5,6,7]:
                raise ValueError("Heap probe failed")
            (work / "flow.c").write_text(slave.PROBE, encoding="utf-8", newline="\n")
            _, hits = invoke(self.exe, work, self.flags, ["flow.c"], slave=True)
            slave.verify_probe(hits, checks)
            (work / "unsafe.c").write_text(FAIL_PROBE, encoding="utf-8", newline="\n")
            _, hits = invoke(self.exe, work, self.flags, ["unsafe.c"], slave=True)
            lines = FAIL_PROBE.splitlines()
            uninit = [(lines[int(e.find("location").get("line")) - 1].split("(")[0],
                       e.get("severity"), e.get("inconclusive", "false"))
                      for e in hits if e.get("id") == "uninitvar"]
            if sorted(uninit) != [("int conditional", "warning", "false"), ("int unset", "error", "false")]:
                raise ValueError(f"Cppcheck uninitvar self-test mismatch: {uninit}")
            detected = {e.get("id") for e in hits if e.get("severity") == "error"
                        and not e.get("id").startswith(("misra-", "slave_flow-"))}
            if detected != cppcheck_fail_ids():
                raise ValueError(f"Cppcheck FAIL self-test mismatch: expected {sorted(cppcheck_fail_ids())}, "
                                 f"detected {sorted(detected)}")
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
            "self_test":"PASS", "cppcheck_fail":sorted(cppcheck_fail_ids()), "custom":self.custom, "depth_limit":self.limit,
            "kit_sha256":{p.relative_to(HERE).as_posix():digest(p)
                          for p in sorted(HERE.rglob("*")) if p.suffix in (".json",".py",".xml",".h",".cjs")}}

        self.meta["expression_checks"] = {"12.3": "BinaryOperator ,", "12.5": "-Werror=sizeof-array-argument"}
        self.meta["control_checks"] = {"14.2": "for declarations and writes", "14.3": "constant condition",
                                       "14.4": "Boolean condition", "16.3": "unconditional switch clause break"}
        self.meta["side_effect_checks"] = {"13.4": "assignment result", "13.5": "Cppcheck MISRA"}
        self.meta["pointer_checks"] = {"11.8": "-Werror=cast-qual", "11.9": "NullToPointer",
                                       "17.12": "FunctionDecl references outside calls and address-of"}
        self.meta["type_rule"] = self.type_rule
        self.meta["break_rule"] = self.break_rule
        self.meta["short_circuit_rule"] = self.short_circuit_rule
        self.meta["numeric_rule"] = self.numeric_rule
        self.meta["library_policy"] = self.library_policy
        self.meta["preprocessor"] = load_policy()
        self.meta["comment_rule"] = comment_code.load_comment_rule()
        self.meta["comment_rules"] = list(comment_code.RULES)
        self.meta["tag_rules"] = list(comment_tags.RULES)
        self.meta["control_rules"] = list(barr_control.RULES)
        self.meta["byte_rules"] = list(source_bytes.RULES)
        self.meta["spacing_rules"] = list(spacing.RULES)
        self.meta["file_name_rules"] = list(file_names.RULES)
        self.meta["header_rules"] = list(header_checks.RULES)
        self.meta["module_rules"] = list(module_checks.RULES)
        self.meta["type_rules"] = list(type_names.RULES)
        self.meta["width_rules"] = list(WIDTH_RULES)
        self.meta["sign_rules"] = list(signedness.RULES)
        self.meta["float_rules"] = list(float_checks.RULES)
        self.meta["record_rules"] = list(record_bytes.RULES)
        self.meta["bool_rules"] = list(boolean_checks.RULES)
        self.meta["function_name_rules"] = list(function_names.RULES)
        self.meta["variable_name_rules"] = list(variable_names.RULES)
        self.meta["storage_rules"] = list(storage_checks.RULES)
        self.meta["pointer_rules"] = list(storage_checks.POINTER_RULES)
        self.meta["prefix_rules"] = list(storage_checks.PREFIX_RULES)
        self.meta["banner_rules"] = list(file_banner.RULES)
        self.meta["language_rules"] = list(language_checks.RULES)
        self.meta["line_width"] = line_width.POLICY
        self.meta["brace_rules"] = list(braces.RULES)
        self.meta["paren_rules"] = list(parentheses.RULES)
        self.meta["cast_rules"] = list(casts.RULES)
        self.meta["keyword_rules"] = keywords.RULES
        self.meta["parameter_rules"] = list(parameters.RULES)
        self.meta["return_rule"] = self.return_rule
        self.meta["width_policy"] = WIDTH_POLICY
        self.meta["identifiers"] = NAME_POLICY
        self.meta["generator_rules"] = self.generator_rules
        self.meta["pointer_function"] = self.pointer_function
        self.meta["c89_errors"] = list(C89_ERRORS)
        self.meta["unused_warnings"] = list(UNUSED_WARNINGS)
        self.meta["function_qualifier_check"] = {"17.13": FUNCTION_QUALIFIER.pattern}
        self.meta["confirmed_diagnostics"] = confirmed_diagnostics()
        self.meta["clang_tidy"] = (subprocess.check_output(
            [self.tidy, "--version"], encoding="utf-8", errors="replace").strip() if self.tidy else None)

    def check(self, src):
        with tempfile.TemporaryDirectory() as d:
            return self.scan(src, Path(d))

    def scan(self, src, work):
        manifest_path = src / "modbus_manifest.json"
        names = file_names.manifest_names(manifest_path)
        result = file_names.analyze(names)
        if result["issues"]:
            result.update(analysis="FILE_NAME_FAIL", syntax="NOT_RUN", input_count=len(names),
                          manifest_sha256=digest(manifest_path))
            return result
        manifest = read(manifest_path)
        info = slave.prepare(src, work)
        inputs = info["files"]
        if {Path(x).name for x in inputs} != {p.name for p in src.iterdir() if p.suffix in (".c",".h")}:
            raise ValueError("生成一覧外のC/Hがあります")
        catalog = src / "modbus_design_decisions.json"
        if digest(catalog) != manifest["files"][catalog.name]["sha256"]:
            raise ValueError("設計判断のハッシュ不一致")
        units = [x for x in inputs if x.endswith(".c")]
        result.update(manifest=info["body_sha256"], units=len(units), input_count=len(inputs),
                      outside={}, syntax="PASS", analysis="INCOMPLETE")
        result["issues"] = source_bytes.check_bytes(work, inputs)
        result["byte_targets"] = dict.fromkeys(source_bytes.RULES, len(inputs))
        result["banner_targets"] = dict.fromkeys(file_banner.RULES, len(inputs))
        result["issues"].extend(file_banner.check_banners(work, inputs))
        result["tag_targets"] = {}
        result["comment_tags"] = []
        result["issues"].extend(comment_tags.check_tags(
            work, inputs, result["tag_targets"], result["comment_tags"]))
        result["spacing_targets"] = dict.fromkeys(spacing.RULES, 0)
        result["issues"].extend(spacing.check_spacing(work, inputs, result["spacing_targets"]))
        result["width_targets"] = {}
        result["float_targets"] = {}
        result["issues"].extend(check_width_types(work, inputs, result["width_targets"], result["float_targets"]))
        result["function_name_targets"] = {}
        function_hits = function_names.check_functions(work, inputs, result["function_name_targets"])
        result["issues"].extend(function_hits)
        result["variable_name_targets"] = {}
        variable_hits = variable_names.check_variables(work, inputs, result["variable_name_targets"])
        result["issues"].extend(variable_hits)
        # Reject unapproved includes before invoking any preprocessing tool.
        preprocessor_hits = check_preprocessor(work, inputs, self.meta["preprocessor"])
        result["issues"].extend(preprocessor_hits)
        result["header_targets"] = {}
        result["issues"].extend(header_checks.check_headers(
            work, inputs, preprocessor_hits, result["header_targets"]))
        result["type_targets"] = dict.fromkeys(type_names.RULES, 0)
        result["module_targets"] = {}
        result["issues"].extend(module_checks.check_includes(
            work, inputs, preprocessor_hits, result["module_targets"]))
        name_hits = []
        if not preprocessor_hits:
            project = read(src / "input.json")
            name_hits = check_names(work, inputs, project)
            result["issues"].extend(name_hits)
        result["language_targets"] = {}
        language_hits = language_checks.check_language(
            work, inputs, result["issues"], result["language_targets"])
        result["issues"].extend(language_hits)
        if preprocessor_hits or language_hits:
            result.update(analysis="PP_FAIL" if preprocessor_hits else "LANGUAGE_FAIL", syntax="NOT_RUN")
            return result
        if name_hits or function_hits or variable_hits:
            result.update(analysis="NAME_FAIL", syntax="NOT_RUN")
            return result
        proc = check_c89(self.clang, work, units)
        # str.splitlines() also splits on FF, which is not a C line ending.
        sources = {}
        for name in inputs:
            with (work / name).open(encoding="utf-8") as stream:
                sources[name] = [line.removesuffix("\n") for line in stream]
        qualifier_hits = function_qualifier_findings(proc.stderr, sources)
        result["issues"].extend(qualifier_hits)
        if proc.returncode:
            text = proc.stderr.decode("utf-8", "replace")
            if "error:" not in text or "file not found" in text or "clang: error:" in text:
                raise ValueError(text[:3000] or "Clang failed")
            result.update(syntax="FAIL", syntax_error=text[:3000])
            if qualifier_exit_matches(proc, qualifier_hits):
                result["analysis"] = "QUALIFIER_FAIL"
            elif result["issues"]:
                # Keep other errors visible even after long source excerpts.
                result["syntax_error"] = text
            return result
        result["line_count"] = sum(len(lines) for lines in sources.values())
        result["issues"].extend(line_width.check_lines(sources, self.meta["preprocessor"]["PP-002"]["casts"]))
        result["issues"].extend(check_similar_names(work, inputs))
        result["issues"].extend(check_stdarg(work, inputs))
        result["comment_targets"] = dict.fromkeys(comment_code.RULES, 0)
        result["issues"].extend(comment_code.check_comments(
            work, inputs, self.meta["comment_rule"], result["comment_targets"]))
        result["issues"].extend(check_octal(work, inputs, self.numeric_rule))
        result["issues"].extend(keywords.check_keywords(sources))
        result["keyword_targets"] = dict.fromkeys(keywords.RULES, len(inputs))
        if len(units) != 1:
            raise ValueError("Generator checks require one generated translation unit")
        expanded = preprocess(self.clang, work, units[0])
        issues, evidence, verified = check_generator(
            self.clang, work, units[0], project, self.generator_rules, expanded)
        result["generator_checks"] = evidence
        result["input_sha256"] = digest(src / "input.json")
        result["brace_targets"] = dict.fromkeys(braces.RULES, 0)
        result["paren_targets"] = dict.fromkeys(parentheses.RULES, 0)
        result["cast_targets"] = dict.fromkeys(casts.RULES, 0)
        result["parameter_targets"] = dict.fromkeys(parameters.RULES, 0)
        result["control_targets"] = dict.fromkeys(barr_control.RULES, 0)
        result["sign_targets"] = {}
        result["record_targets"] = {}
        result["bool_targets"] = {}
        result["storage_targets"] = {}
        result["pointer_targets"] = {}
        result["prefix_targets"] = {}
        result["header_targets"][header_checks.STORAGE] = 0
        result["module_targets"].update({module_checks.ORDER:0, module_checks.PUBLIC:0})
        result["issues"].extend(check_bitfields(self.clang, work, units, inputs, self.type_rule,
                                                self.short_circuit_rule, self.break_rule, self.library_policy,
                                                self.return_rule, result["brace_targets"], result["paren_targets"],
                                                result["cast_targets"], result["parameter_targets"],
                                                result["control_targets"], header_targets=result["header_targets"],
                                                module_targets=result["module_targets"],
                                                type_targets=result["type_targets"],
                                                sign_targets=result["sign_targets"],
                                                float_targets=result["float_targets"],
                                                record_targets=result["record_targets"],
                                                bool_targets=result["bool_targets"],
                                                storage_targets=result["storage_targets"],
                                                pointer_targets=result["pointer_targets"],
                                                prefix_targets=result["prefix_targets"]))
        result["issues"].extend(issues)
        if verified:
            result["verified_enums"] = verified
        if self.tidy:
            result["issues"].extend(check_linkage(self.tidy, work, units))
        analysis_units = module_checks.cppcheck_units(work, inputs, units)
        invoke(self.exe, work, self.flags, analysis_units, config=True)
        version, errors = invoke(self.exe, work, self.flags, analysis_units, slave=True)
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
        unused = unused_findings(proc.stderr, sources)
        result["issues"].extend(unused)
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
            issue = dict(diagnostic=diag, file=Path(name).name, line=line, column=col,
                source=lines[line-1] if 0 < line <= len(lines) else "", message=e.get("msg",""),
                severity=e.get("severity"), custom=self.custom.get(diag))
            if diag == "uninitvar" or diag in self.meta["confirmed_diagnostics"]:
                issue["inconclusive"] = e.get("inconclusive", "false") != "false"
            if diag == "misra-c2012-17.7" and merge_discarded(result["issues"], issue):
                continue
            if not merge_unused(unused, issue, e.findtext("symbol"), lines):
                result["issues"].append(issue)
        parentheses.merge_misra(result["issues"])
        signedness.merge_misra(result["issues"])
        result["issues"].sort(key=lambda x:(x["diagnostic"], x["file"], x["line"], x["column"], x["message"]))
        return result


def merge_discarded(issues, issue):
    """Cppcheck points to the opening parenthesis, Clang to the callee."""
    for hit in issues:
        if (hit.get("custom") != "RETURN-001" or hit["file"] != issue["file"]
                or hit["line"] != issue["line"]):
            continue
        start, end = hit["column"] - 1, issue["column"] - 1
        source = issue["source"]
        if start == end or (start < end and source[end:end+1] == "("
                            and re.fullmatch(r"[A-Za-z_]\w*\s*", source[start:end])):
            hit["also_detected"] = issue["diagnostic"]
            return True
    return False

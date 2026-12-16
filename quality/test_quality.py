"""Tests for the quality runner itself, independent of the state of generated C."""
import shutil
import os
import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from cases import HERE, cases, read
from decisions import api_prefix_evidence, decide
from evaluate import assess, coverage, worst
from engine import check_c89, check_linkage, generate


class QualityTests(unittest.TestCase):
    def test_prefix_requires_declared_public_peers_and_sufficient_length(self):
        names = ["get_" + "a" * 31 + c for c in "xy"]
        header = "modbus_reg_access_slave.h"
        declarations = [f"int {name}(void)" for name in names]
        apis = [dict(name=n, area="register", function_role="public_api", header=header, line=i)
                for i, n in enumerate(names, 1)]
        stats = dict(requiredPrefix=len(names[0]), pair=names)
        manifest = dict(files={header: {}}, identifiers=stats, public_apis=apis)
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / header).write_text("".join(d + ";\n" for d in declarations), encoding="utf-8")
            (folder / "modbus_slave.c").write_text(
                "".join(d + "\n{\n    return 0;\n}\n" for d in declarations), encoding="utf-8")
            self.assertEqual(api_prefix_evidence(folder, manifest), {
                6: dict(name=names[1], peer=names[0], required_prefix=len(names[0]))})
            stats["requiredPrefix"] -= 1
            self.assertEqual(api_prefix_evidence(folder, manifest), {})
            stats["requiredPrefix"] += 1
            apis[0]["line"] = 2
            self.assertEqual(api_prefix_evidence(folder, manifest), {})
            apis[0].update(line=1, function_role="private")
            self.assertEqual(api_prefix_evidence(folder, manifest), {})

    def setUp(self):
        self.matrix = read(HERE / "matrix.json")

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_unused_static_function_is_an_error(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "probe.c"
            helper = "static int helper(void) { return 1; }\n"
            source.write_text(helper, encoding="utf-8")
            unused = check_c89("clang", tmp, [source.name])
            self.assertNotEqual(unused.returncode, 0)
            self.assertIn(b"-Wunused-function", unused.stderr)
            source.write_text(helper + "int entry(void) { return helper(); }\n", encoding="utf-8")
            used = check_c89("clang", tmp, [source.name])
            self.assertEqual(used.returncode, 0, used.stderr)

    def test_private_function_linkage(self):
        tidy = os.getenv("CLANG_TIDY") or shutil.which("clang-tidy")
        if not tidy:
            self.skipTest("clang-tidy required")
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "parser.c"
            (Path(tmp) / "api.h").write_text("void api(void);\n", encoding="utf-8")
            code = ('#include "api.h"\nint data;\nint helper(void);\n'
                    'int helper(void) { return data; }\nvoid api(void) { data = helper(); }\n')
            source.write_text(code, encoding="utf-8")
            hits = check_linkage(tidy, tmp, [source.name])
            self.assertEqual(len(hits), 1)
            self.assertIn("helper", hits[0]["source"])
            self.assertEqual(decide(hits[0], {}, {}, "")[0], "FAIL")
            source.write_text(code.replace("int helper", "static int helper"), encoding="utf-8")
            self.assertEqual(check_linkage(tidy, tmp, [source.name]), [])

    def test_toggles_and_modes(self):
        specs = cases(self.matrix, "full")
        levels = [tuple(s["levels"].values()) for s in specs if s["kind"] == "mix"]
        self.assertEqual(len(set(levels)), 243)
        for mode in ("quick", "regression"):
            self.assertTrue({s["id"] for s in cases(self.matrix, mode)} < {s["id"] for s in specs})

    def test_failure_is_covered_but_incomplete_is_not(self):
        sample = dict(spec={"kind":"mix"}, levels=dict.fromkeys(self.matrix["factors"], 0),
                      status="FAIL", complete=True)
        self.assertEqual(coverage(self.matrix, [sample])[-1]["covered"], 1)
        sample["complete"] = False
        self.assertEqual(coverage(self.matrix, [sample])[-1]["covered"], 0)
        self.assertEqual(worst(["FAIL","REVIEW","INCOMPLETE"]), "INCOMPLETE")
        self.assertEqual(worst(["REVIEW","PASS"]), "REVIEW")
        self.assertEqual(worst(["INFO","ACCEPTED"]), "PASS")

    def test_expected_rejection_cannot_pass_by_accident(self):
        spec = {"id":"foo","reject":"length"}
        for rejected, field, expected in [(True,"length","PASS"), (False,"length","FAIL"), (True,"name","FAIL")]:
            verdict = assess(None, spec, {"rejected":rejected,"errors":[{"field":field}]}, {})
            self.assertEqual(verdict["status"], expected)

    def test_uses_public_api_evidence(self):
        hit = dict(diagnostic="misra-c2012-8.7",source="void helper(void)",file="modbus_slave.c")
        scenarios = {"8.7":[dict(id="public",given=dict(facts=dict(function_role="public_api")),
                        when=dict(facts=dict(analysis_scope="generated_only",diagnostic="external_linkage")),
                        then=dict(decision="review_required"))]}
        manifest = {"public_apis":[]}
        self.assertEqual(decide(hit,manifest,scenarios,"")[0], "FAIL")
        manifest["public_apis"].append({"name":"helper","function_role":"public_api",
                                        "area":"parser","header":"modbus_parser.h"})
        self.assertEqual(decide(hit,manifest,scenarios,""), ("REVIEW","public"))

    def test_generated_api_requires_matching_declaration_and_implementation(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "sample")
            generate([spec], root)
            folder = root / spec["id"]
            manifest = read(folder / "modbus_manifest.json")
            rules = {r["rule"]:r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
            self.assertEqual({a["area"] for a in manifest["public_apis"]}, {"parser", "register", "nvm"})
            for api in manifest["public_apis"]:
                filename = "modbus_slave.c"
                declaration = (folder / api["header"]).read_text(encoding="utf-8").splitlines()[api["line"]-1]
                self.assertIn(" " + api["name"] + "(", declaration)
                lines = (folder / filename).read_text(encoding="utf-8").splitlines()
                source = next(line for line in lines if line.startswith(declaration.split("(")[0] + "("))
                hit = dict(diagnostic="misra-c2012-8.7", source=source, file=filename)
                self.assertEqual(decide(hit, manifest, rules, ""), ("ACCEPTED", "public_api_generated_only"))
                for change in [dict(file="other.c"), dict(source="void private_helper(void)"),
                               dict(source="static " + source)]:
                    self.assertEqual(decide(dict(hit, **change), manifest, rules, "")[0], "FAIL")
                for change in [dict(header="private.h"), dict(function_role="internal"), dict(area="other")]:
                    private = dict(public_apis=[dict(api, **change)])
                    self.assertEqual(decide(hit, private, rules, "")[0], "FAIL")

    def test_false_positive_requires_exact_token_version_and_rule(self):
        hit = dict(diagnostic="misra-c2012-7.3",source="bits.cal = value;",column=6)
        scenarios = {"7.3":[dict(id="known",given=dict(facts=dict(tool="cppcheck",tool_version="2.23.0")),
                     when=dict(facts=dict(token_kind="identifier",source_location_verified=True)),
                     then=dict(decision="false_positive"))]}
        self.assertEqual(decide(hit,{},scenarios,"2.23.0")[0],"ACCEPTED")
        self.assertEqual(decide(hit,{},scenarios,"2.24.0")[0],"FAIL")
        for change in [dict(column=1), dict(source="bits.x = 1l;"), dict(custom="FLOW-003"),
                       dict(diagnostic="misra-c2012-10.4")]:
            self.assertEqual(decide(dict(hit,**change),{},scenarios,"2.23.0")[0],"FAIL")

    def test_bit_member_comparisons_require_the_reported_identifier(self):
        rules = {"7.3": [dict(id="known", given=dict(facts=dict(tool="cppcheck", tool_version="2.23.0")),
                             when=dict(facts=dict(token_kind="identifier", source_location_verified=True)),
                             then=dict(decision="false_positive"))]}

        def verdict(line, column, version="2.23.0"):
            hit = dict(diagnostic="misra-c2012-7.3", file="modbus_slave.c",
                       source=line, column=column)
            return decide(hit, {}, rules, version)[0]

        line = "    if (((bits.fal == MODBUS_BIT_OFF) || (bits.fal == MODBUS_BIT_ON)) &&"
        for pos in (line.index("fal"), line.rindex("fal")):
            self.assertEqual(verdict(line, pos + 1), "ACCEPTED")
            self.assertEqual(verdict(line, pos + 2), "FAIL")
            self.assertEqual(verdict(line, pos + 1, "2.24.0"), "FAIL")
        for source in ("if (bits.fal == MODBUS_BIT_ON)", "        ((bits.fal == MODBUS_BIT_OFF) ||",
                       "raw = (uint16_t)((bits.fal == MODBUS_BIT_ON) ? MASK : 0U);"):
            self.assertEqual(verdict(source, source.index("fal") + 1), "ACCEPTED")
        for width in (16, 32):
            call = f"    pack_bit_{width}(&work, bits.cal, MODBUS_CONTACT_CAL_MASK);"
            col = call.index("cal") + 1
            self.assertEqual(verdict(call, col), "ACCEPTED")
            self.assertEqual(verdict(call, col + 1), "FAIL")
            self.assertEqual(verdict(call, col, "2.24.0"), "FAIL")
            for other in (call.replace("&work", "&other"), call.replace("MODBUS_CONTACT_CAL_MASK", "1l"),
                          call.replace("pack_bit_", "unknown_"), "/* " + call + " */"):
                self.assertEqual(verdict(other, other.index("cal") + 1), "FAIL")
        for source, token in [("if (bits.fal == MODBUS_BIT_ON && n == 1l)", "1l"),
                              ("if (bits.fal == MODBUS_BIT_ON && n == 0xAFl)", "0xAFl"),
                              ("if (other.fal == MODBUS_BIT_ON)", "fal"),
                              ("if (bits.fault == MODBUS_BIT_ON)", "fault"),
                              ('log("(bits.fal == MODBUS_BIT_ON)");', "fal"),
                              ("/* (bits.fal == MODBUS_BIT_ON) */", "fal")]:
            self.assertEqual(verdict(source, source.index(token) + 1), "FAIL")

    def test_integrated_only_rule_does_not_approve_generated_size(self):
        hit = dict(diagnostic="misra-c2012-2.5",source="#define LEN (1U)",file="x.h",line=4)
        manifest = dict(public_macros=[dict(name="LEN",header="x.h",line=4,expression="(1U)",macro_type="public_size")])
        rules = {"2.5":[dict(id="public_size_macro",given=dict(facts=dict(macro_type="public_size")),
                 when=dict(facts=dict(analysis_scope="integrated")),then=dict(decision="accepted"))]}
        self.assertEqual(decide(hit,manifest,rules,"")[0],"REVIEW")
        self.assertEqual(decide(dict(hit,line=5),manifest,rules,"")[0],"FAIL")

    def test_macro_prefix_requires_matching_definitions_and_sufficient_reported_length(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "sample")
            generate([spec], root)
            folder = root / spec["id"]
            manifest = read(folder / "modbus_manifest.json")
            rules = {r["rule"]:r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
            name = "SYSTEM_STATUS_EXTENDED_BITS_REMOTE_UPDATE_MASK"
            item = next(m for m in manifest["public_macros"] if m["name"] == name)
            line = (folder / item["header"]).read_text(encoding="utf-8").splitlines()[item["line"]-1]
            hit = dict(diagnostic="misra-c2012-5.4", file=item["header"], line=item["line"], source=line)
            stats = manifest["identifiers"]
            self.assertEqual(stats["requiredPrefix"], 43)
            self.assertEqual(decide(hit, manifest, rules, ""), ("ACCEPTED", "macro_prefix_generated_only"))
            for change in [dict(file="private.h"), dict(line=0), dict(source=line + " + 0U")]:
                self.assertEqual(decide(dict(hit, **change), manifest, rules, "")[0], "REVIEW")
            for bad in [{}, dict(stats, requiredPrefix=31), dict(stats, requiredPrefix=36),
                        dict(stats, pair=[name, name]), dict(stats, requiredPrefix=999)]:
                self.assertEqual(decide(hit, dict(manifest, identifiers=bad), rules, "")[0], "REVIEW")
            for macros in [[], [item], [item, item]]:
                self.assertEqual(decide(hit, dict(manifest, public_macros=macros), rules, "")[0], "REVIEW")

    def test_generated_size_requires_exact_public_macro_and_scope(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "sample")
            generate([spec], root)
            folder = root / spec["id"]
            manifest = read(folder / "modbus_manifest.json")
            rules = {r["rule"]:r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
            items = [m for m in manifest["public_macros"] if m["macro_type"] == "public_size"]
            self.assertEqual({m["name"] for m in items}, {
                "MODBUS_DeviceName_MAX_LENGTH", "MODBUS_DeviceName_BUFFER_SIZE", "NVM_MAX_ENTRY_SIZE_BYTES"})
            for item in items:
                line = (folder / item["header"]).read_text(encoding="utf-8").splitlines()[item["line"] - 1]
                hit = dict(diagnostic="misra-c2012-2.5", file=item["header"], line=item["line"], source=line)
                self.assertEqual(decide(hit, manifest, rules, ""),
                                 ("ACCEPTED", "public_size_macro_generated_only"))
                for change in [dict(line=0), dict(file="private.h"), dict(source=line + " + 0U"),
                               dict(source=line.replace(item["name"], "PRIVATE_SIZE"))]:
                    self.assertEqual(decide(dict(hit, **change), manifest, rules, "")[0], "FAIL")
                for kind in ("internal", "other"):
                    private = dict(public_macros=[dict(item, macro_type=kind)])
                    self.assertEqual(decide(hit, private, rules, "")[0], "FAIL")

    def test_busy_constant_requires_matching_header_and_busy_hook(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            specs = [c for c in cases(self.matrix, "full") if c["id"] in ("mix-01000", "mix-00010")]
            generate(specs, root)
            for spec in specs:
                folder = root / spec["id"]
                manifest = read(folder / "modbus_manifest.json")
                rules = {r["rule"]:r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
                item = next(m for m in manifest["public_macros"] if m["name"] == "MB_TRUE")
                hit = dict(diagnostic="misra-c2012-2.5", file=item["header"], line=item["line"],
                           source=(folder / item["header"]).read_text(encoding="utf-8").splitlines()[item["line"]-1])
                expected = "ACCEPTED" if spec["id"] == "mix-01000" else "FAIL"
                self.assertEqual(decide(hit, manifest, rules, "")[0], expected)
                for change in [dict(line=0), dict(file="other.h"), dict(source="#define MB_TRUE ((MB_BOOL)2U)")]:
                    self.assertEqual(decide(dict(hit, **change), manifest, rules, "")[0], "FAIL")
                manifest["integration_hooks"] = []
                self.assertEqual(decide(hit, manifest, rules, "")[0], "FAIL")

    def test_regression_outputs(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            data = generate(cases(self.matrix,"regression"), root)
            self.assertTrue(data["reject-RO-busyReject"]["rejected"])
            def text(name, file):
                return (root/name/file).read_text(encoding="utf-8")
            id = "single-float-array-off"
            self.assertIn("sizeof(float) * 4U",text(id,"modbus_slave.c"))
            self.assertNotIn("MODBUS_IDX_Field0_0",text(id,"modbus_reg_idx_slave.h"))
            for state in ("on","off"):
                header = text("single-string-named-"+state,"modbus_reg_write_guard_slave.h")
                self.assertEqual("modbus_string_view_t" in header,state == "on")


if __name__ == "__main__":
    unittest.main()

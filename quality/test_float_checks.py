"""BARR-C 5.4.b for generated single-precision C."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest

from bitfields import check_bitfields, load_rule
from cases import HERE, read
from engine import save
import float_checks
from preprocessor import check_width_types
from report import finish


MAP = "modbus_reg_map_slave.h"
ALIAS = "typedef float modbus_float32_t;\n"


class FloatChecksTests(unittest.TestCase):
    def inspect(self, code, header=ALIAS, *, ast=False):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"sample.c":code}
            if header is not None:
                files[MAP] = header
                files["sample.c"] = f'#include "{MAP}"\n' + code
            for name, text in files.items():
                (root / name).write_bytes(text.encode("utf-8"))
            targets = {}
            hits = check_width_types(root, list(files), float_targets=targets)
            if ast:
                hits.extend(check_bitfields("clang", root, ["sample.c"], list(files),
                                            load_rule(), float_targets=targets))
            return targets, hits

    def test_direct_float_uses_existing_width_finding(self):
        self.assertEqual(float_checks.RULES, ("5.4.b",))
        for code, header in [("float value;\n", ALIAS), ("typedef float other_t;\n", ALIAS),
                             (ALIAS, None), ("", ALIAS * 2)]:
            with self.subTest(code=code, header=header):
                _, hits = self.inspect(code, header)
                hit, = hits
                self.assertEqual(hit["custom"], "TYPE-003")
                self.assertCountEqual(hit["barr_rules"], ["5.2.a", "5.4.b"])
        targets, hits = self.inspect("double value;\n", None)
        self.assertEqual(targets, {"5.4.b":0})
        self.assertEqual([(h["custom"], h["barr_rules"]) for h in hits], [("TYPE-003", ["5.2.a"])])

    def test_incorrect_alias_reports_one_type_finding_at_the_definition(self):
        for raw in ("double", "int"):
            with self.subTest(raw=raw):
                header = f"/* Map */\ntypedef {raw} modbus_float32_t;\n"
                _, hits = self.inspect("modbus_float32_t value;\n", header)
                hit, = hits
                self.assertEqual((hit["custom"], hit["file"], hit["line"]), ("TYPE-003", MAP, 2))
                self.assertCountEqual(hit["barr_rules"], ["5.2.a", "5.4.b"])

    def test_floating_tokens_exclude_strings_comments_and_hex_integers(self):
        code = """/* float 99.0 */
const char * const doc = "float 1e-6";
uint32_t flags = 0x1E2FU;
uint16_t float_value = 1U;
static const modbus_float32_t values[4] = { -0.25f, 2.f, .5F, 1e-6f };
"""
        self.assertEqual(self.inspect(code), ({"5.4.b":7}, []))
        for literal in ("0.25", ".5", "2.", "1e-6", "3E+7", "1.0L"):
            with self.subTest(literal=literal):
                counts, hits = self.inspect(f"modbus_float32_t x = (modbus_float32_t){literal};\n")
                self.assertEqual(counts, {"5.4.b":5})
                self.assertEqual([(h["custom"], h["file"], h["line"]) for h in hits],
                                 [("BARR-C 5.4.b", "sample.c", 2)])

    def test_unused_macro_and_missing_alias(self):
        targets, hits = self.inspect("#define UNUSED (0.25)\nmodbus_float32_t value;\n", None)
        self.assertEqual(targets, {"5.4.b":2})
        self.assertCountEqual([hit["custom"] for hit in hits], ["BARR-C 5.4.b", "TYPE-003"])
        self.assertIn("5.4.b", next(h for h in hits if h["custom"] == "TYPE-003")["barr_rules"])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_equality_checks_use_operand_types(self):
        code = """void check(modbus_float32_t a, modbus_float32_t b, modbus_float32_t *p) {
    (void)(a < b);
    (void)(a >= b);
    (void)(p == (void *)0);
    (void)(p != p);
    (void)(a == b);
    (void)(0.0f != a);
    (void)((a + b) == 1);
    (void)(*p != b);
}
"""
        targets, hits = self.inspect(code, ast=True)
        self.assertEqual(targets, {"5.4.b":10})
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.4.b", n) for n in (7, 8, 9, 10)])
        self.assertEqual(self.inspect("void check(void) { (void)(1 == 1); }\n", None, ast=True),
                         ({"5.4.b":0}, []))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_promoted_comparisons_are_still_floating_point(self):
        code = "void f(modbus_float32_t x) { (void)(1.0 == x); }\n"
        targets, hits = self.inspect(code, ast=True)
        self.assertEqual(targets, {"5.4.b":5})
        self.assertEqual([h["custom"] for h in hits], ["BARR-C 5.4.b"] * 2)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_float_reports_and_old_results(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "float_rules":float_checks.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for code, header, status in [
                ("void f(void) {}", None, "NOT_APPLICABLE"),
                ("modbus_float32_t x = 1.25f;", ALIAS, "PASS"),
                ("float x = 1.25f;", None, "FAIL"),
                ("modbus_float32_t x = 1.25;", ALIAS, "FAIL"),
                ("void f(modbus_float32_t x) { (void)(x != 0.0f); }", ALIAS, "FAIL"),
            ]:
                targets, hits = self.inspect(code + "\n", header, ast=True)
                failed = int(status == "FAIL")
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1 + bool(header),
                     float_targets=targets, max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), failed)
                data = read(root / "result.json")
                checks = data["families"]["barr"]["float_checks"]
                self.assertEqual(checks, {"5.4.b":dict(status=status, targets=targets["5.4.b"], failed=failed)})
                self.assertEqual(checks, data["cases"][0]["float_checks"])
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), failed)
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["float_checks"], checks)
                label = {"PASS":"OK", "FAIL":"NG"}.get(status, status)
                line = next(s for s in output.getvalue().splitlines() if s.startswith("BARR-C 5.4.b "))
                self.assertIn(f"{label} targets {targets['5.4.b']}", line)
                self.assertTrue(line.endswith("(project policy)"))
            del run["engine"]["float_rules"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["float_checks"]
            self.assertEqual(checks, {"5.4.b":dict(status="NOT_RUN", targets=0, failed=0)})


if __name__ == "__main__":
    unittest.main()

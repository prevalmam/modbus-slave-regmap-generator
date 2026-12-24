"""BARR-C 5.3: essential signedness and unsigned constants in generated code."""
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
from report import finish
import signedness


@unittest.skipUnless(shutil.which("clang"), "Clang required")
class SignednessTests(unittest.TestCase):
    def inspect(self, code, headers=None):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"sample.c":code, **(headers or {})}
            for name, text in files.items():
                (root / name).write_bytes(text.encode("utf-8"))
            targets = {}
            hits = check_bitfields("clang", root, ["sample.c"], list(files), load_rule(), sign_targets=targets)
            return targets, [h for h in hits if h["custom"] == "TYPE-001" or h["custom"].startswith("BARR-C 5.3.")]

    def test_fields_share_type_001_including_unreferenced_headers(self):
        code = '#include "api.h"\nstruct local { unsigned mask; unsigned flag : 1; };\n'
        headers = {"api.h":"struct item { unsigned : 0; };\n",
                   "unused.h":"union state { unsigned bits : 4; };\n"}
        counts, hits = self.inspect(code, headers)
        self.assertEqual(counts["5.3.a"], 3)
        self.assertCountEqual([(h["custom"], h["file"]) for h in hits],
                              [("TYPE-001", name) for name in [*headers, "sample.c"]])

    def test_promoted_unsigned_operands_and_explicit_casts(self):
        code = """typedef unsigned char byte_t;
typedef unsigned short word_t;
void f(byte_t low, word_t high, int s) {
    word_t value;
    value = (word_t)(((word_t)high << 8U) | low);
    value = (word_t)(~low & high);
    value ^= (word_t)s;
    value >>= (word_t)s;
    value = (word_t)((low + high) << 1U);
    (void)(value == (word_t)s);
}
"""
        counts, hits = self.inspect(code)
        self.assertEqual(hits, [])
        self.assertEqual(counts["5.3.b"], 7)

    def test_signed_data_and_signed_shift_counts(self):
        expressions = ["~s", "s & s", "s ^ s", "u | s", "s << 1U", "u >> s",
                       "s &= u", "s |= u", "s ^= u", "s >>= 1U", "u <<= s"]
        code = "void f(short s, unsigned u) {\n" + "".join(f"    (void)({e});\n" for e in expressions) + "}\n"
        counts, hits = self.inspect(code)
        self.assertEqual(counts["5.3.b"], len(expressions))
        self.assertCountEqual([h["line"] for h in hits if h["custom"] == "BARR-C 5.3.b"],
                              range(2, 2 + len(expressions)))

    def test_mixed_comparisons_arithmetic_and_compound_assignments(self):
        ops = ["==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "+=", "-=", "*=", "/=", "%="]
        code = "void f(short s, unsigned short u) {\n" + "".join(f"    (void)(u {op} s);\n" for op in ops) + "}\n"
        _, hits = self.inspect(code)
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.3.c", n) for n in range(2, 2 + len(ops))])
        self.assertEqual(self.inspect(code.replace(" s);", " (unsigned short)s);"))[1], [])

    def test_unsigned_constants_and_non_numeric_contexts(self):
        code = """enum state { OFF = 0, ON = 1 };
unsigned table[2] = { 10U, 1U };
void f(unsigned u, enum state current) {
    unsigned local = 3U;
    int signed_value = 1;
    char text[2] = { 'x', 0 };
    table[1] = 0x03U;
    u = (unsigned)4U;
    (void)(u + 2UL);
    (void)(0U == u);
    (void)(signed_value == 0);
    (void)(current == OFF);
}
"""
        self.assertEqual(self.inspect(code)[1], [])
        bad = code
        for value in ("10U", "3U", "0x03U", "4U", "2UL", "0U"):
            bad = bad.replace(value, value.replace("U", ""))
        _, hits = self.inspect(bad)
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.3.c", line) for line in (2, 4, 7, 8, 9, 10)])

    def test_unsigned_shift_amount_links_both_rules_once(self):
        source = "unsigned f(unsigned u) { return u << 8; }\n"
        counts, hits = self.inspect(source)
        self.assertEqual(counts, {"5.3.a":1, "5.3.b":1, "5.3.c":1})
        hit, = hits
        self.assertEqual((hit["custom"], hit["barr_rules"]), ("BARR-C 5.3.b", ["5.3.c"]))
        self.assertEqual(self.inspect(source.replace("8;", "8U;"))[1], [])

    def test_unsigned_shifts_in_unexpanded_bit_masks(self):
        mask = "#define FLAGS_READY_MASK ((uint16_t)1U << 2U)\n#define FLAGS_END_MASK (1UL << 31U)\n"
        code = '#include "bits.h"\n'
        self.assertEqual(self.inspect(code, {"bits.h":mask})[1], [])
        bad = mask.replace("2U", "2").replace("31U", "31")
        _, hits = self.inspect(code, {"bits.h":bad})
        self.assertCountEqual([(h["file"], h["line"]) for h in hits], [("bits.h", 1), ("bits.h", 2)])

    def test_generated_table_and_unsigned_defaults(self):
        code = """typedef unsigned short uint16_t;
typedef unsigned int uint32_t;
struct row { uint16_t address; uint16_t count; int status; };
static const struct row rows[] = { { 105U, 4U, 0 } };
uint16_t result = (uint16_t)0U;
const uint32_t maximum = (uint32_t)0U;
"""
        self.assertEqual(self.inspect(code)[1], [])
        _, hits = self.inspect(code.replace("U", ""))
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.3.c", n) for n in (4, 4, 5, 6)])

    def test_partial_array_initialization_checks_only_explicit_literals(self):
        for token in ("1", "1U"):
            counts, hits = self.inspect(f"unsigned data[3] = {{ {token} }};\n")
            self.assertEqual(counts["5.3.c"], 1)
            self.assertEqual([h["custom"] for h in hits], ["BARR-C 5.3.c"] if token == "1" else [])

    def test_expanded_shift_reported_once_at_definition(self):
        code = '#include "bits.h"\nunsigned a = FLAG;\nunsigned b = FLAG;\n'
        counts, hits = self.inspect(code, {"bits.h":"#define FLAG (1UL << 2)\n"})
        self.assertEqual(counts, {"5.3.a":2, "5.3.b":1, "5.3.c":1})
        hit, = hits
        self.assertEqual((hit["file"], hit["line"]), ("bits.h", 1))

    def test_misra_findings_merge_only_at_matching_operators(self):
        for code, rule, linked in [
            ("unsigned f(unsigned u) { return u << 1; }", "10.1", ["5.3.b", "5.3.c"]),
            ("int f(unsigned u, int i) { return u < i; }", "10.4", ["5.3.c"]),
        ]:
            _, hits = self.inspect(code + "\n")
            hit, = hits
            misra = dict(diagnostic="misra-c2012-" + rule, file=hit["file"], line=hit["line"], column=hit["column"])
            for changed in [dict(file="other.c"), dict(line=hit["line"] + 1),
                            dict(column=hit["column"] + 1), dict(diagnostic="misra-c2012-10.3")]:
                issues = [hit, dict(misra, **changed)]
                signedness.merge_misra(issues)
                self.assertEqual(len(issues), 2)
            issues = [hit, dict(misra)]
            signedness.merge_misra(issues)
            self.assertEqual(issues, [dict(misra, barr_rules=linked)])

    def test_signedness_reports_and_old_results(self):
        self.assertEqual(signedness.RULES, ("5.3.a", "5.3.b", "5.3.c"))
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "sign_rules":signedness.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for code, failed in [
                ("unsigned f(unsigned u) { return u >> 1U; }", ()),
                ("struct item { unsigned flag : 1; };", ("5.3.a",)),
                ("int f(int i) { return ~i; }", ("5.3.b",)),
                ("int f(int i, unsigned u) { return i < u; }", ("5.3.c",)),
                ("unsigned f(unsigned u) { return u >> 1; }", ("5.3.b", "5.3.c")),
            ]:
                targets, hits = self.inspect(code + "\n")
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     sign_targets=targets, max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(bool(failed)))
                data = read(root / "result.json")
                checks = data["families"]["barr"]["sign_checks"]
                self.assertEqual(checks, data["cases"][0]["sign_checks"])
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), int(bool(failed)))
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["sign_checks"], checks)
                for key, count in targets.items():
                    status = "FAIL" if key in failed else "PASS" if count else "NOT_APPLICABLE"
                    self.assertEqual(checks[key], dict(status=status, targets=count, failed=int(key in failed)))
                    label = {"FAIL":"NG", "PASS":"OK"}.get(status, status)
                    self.assertIn(f"BARR-C {key} {label} targets {count}", output.getvalue())
            del run["engine"]["sign_rules"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["sign_checks"]
            self.assertEqual({k:v["status"] for k,v in checks.items()}, dict.fromkeys(signedness.RULES, "NOT_RUN"))


if __name__ == "__main__":
    unittest.main()

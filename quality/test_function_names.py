"""BARR-C 6.1 for generated functions and macros."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from cases import HERE, read
from engine import save
from report import finish
import function_names


class FunctionNameTests(unittest.TestCase):
    def inspect(self, code, header="", internal=""):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"test.c":code}
            if header:
                files["api.h"] = header
            if internal:
                files["modbus_reg_map_slave_internal.h"] = internal
            for name, body in files.items():
                (root / name).write_bytes(body.encode("utf-8"))
            targets = {}
            hits = function_names.check_functions(root, list(files), targets)
            return targets, hits

    def test_each_prototype_definition_callback_and_function_macro_counts(self):
        header = """typedef unsigned result;
extern const uint16_t * modbus_callback(const uint16_t value);
const uint16_t * modbus_memcpy_data(void);
#define INTERRUPT(x) ((x) + 1U)
"""
        code = """#include "api.h"
static result interrupt_count(void);
const uint16_t *
modbus_memcpy_data (void)
{
    return modbus_callback(interrupt_count());
}
static result interrupt_count (void)
{
    return INTERRUPT(0U);
}
"""
        targets, hits = self.inspect(code, header)
        self.assertEqual(targets, {**dict.fromkeys(function_names.RULES, 6), "6.1.e":5, "6.1.f":1, "6.1.i":3})
        self.assertEqual(hits, [])

    def test_calls_variables_function_pointers_and_object_macros_are_excluded(self):
        code = """/* extern void interrupt(void); */
#define MALLOC (1U)
#define _NAME (strlen("static int class(void);"))
typedef void (*callback_t)(void);
void (*_callback)(void);
int _value;
const char * text = "void _reserved(void);";
void modbus_copy (void)
{
    if (strlen(text) > 0U)
    {
        memcpy(dst, text, sizeof(text));
        _callback();
    }
}
"""
        targets, hits = self.inspect(code)
        self.assertEqual(targets, {**dict.fromkeys(function_names.RULES, 1), "6.1.f":2, "6.1.g":3})
        self.assertEqual(hits, [])

    def test_keyword_library_and_leading_underscore_rules(self):
        for names, rules in [
            ("if return interrupt class concept and", ["6.1.a"]),
            ("strlen memcpy malloc snprintf memset_explicit", ["6.1.b"]),
            ("_lower _Upper __private", ["6.1.c"]),
            ("_Alignof _BitInt", ["6.1.a", "6.1.c"]),
        ]:
            for name in names.split():
                with self.subTest(name=name):
                    header = f"extern void {name}(void);\n#define {name}(x) (x)\n"
                    code = f"static void {name} (void)\n{{\n}}\n"
                    targets, hits = self.inspect(code, header)
                    self.assertEqual(targets, {**dict.fromkeys(function_names.RULES, 3), "6.1.e":2, "6.1.f":1, "6.1.i":1})
                    self.assertCountEqual([(h["file"], h["line"]) for h in hits],
                                          [("api.h", 1), ("api.h", 2), ("test.c", 1)])
                    for hit in hits:
                        self.assertEqual(hit["custom"], "NAME-001" if name.startswith("_") else "NAME-002")
                        expected = list(rules)
                        if hit["file"] == "api.h" and hit["line"] == 2:
                            expected.append("6.1.f")
                        elif name != name.lower():
                            expected.append("6.1.e")
                        if "__" in name:
                            expected.append("6.1.g")
                        if hit["file"] == "api.h" and hit["line"] == 1:
                            expected.append("6.1.i")
                        self.assertEqual(hit["barr_rules"], expected)
                        self.assertIn(name, hit["message"])

    def test_splicing_and_multiline_declarations_keep_physical_locations(self):
        code = ("static const struct state *\n/* note */ interrupt(\n    void);\n"
                "#define mem\\\ncpy(x) (x)\n")
        targets, hits = self.inspect(code)
        self.assertEqual(targets, {**dict.fromkeys(function_names.RULES, 2), "6.1.e":1, "6.1.f":1, "6.1.i":0})
        self.assertEqual([(h["line"], h["column"], h["barr_rules"]) for h in hits],
                         [(2, 12, ["6.1.a"]), (4, 9, ["6.1.b", "6.1.f"])])

    def test_module_prefix_for_public_functions_only(self):
        header = """extern void modbus_user_notify(void);
void modbus_get_modbus_device_address(void);
extern const uint16_t * get_value(void);
#define EXTERNAL_FN(x) (x)
"""
        code = """static void helper(void);
void helper (void) { return; }
static void internal (void) { helper(); }
void modbus_get_modbus_device_address (void) { internal(); }
const uint16_t *
get_value (void) { return ptr; }
void modbusx_clear (void) { return; }
"""
        targets, hits = self.inspect(code, header)
        self.assertEqual(targets["6.1.i"], 6)
        self.assertCountEqual([(h["file"], h["line"]) for h in hits],
                              [("api.h", 3), ("test.c", 6), ("test.c", 7)])
        for hit in hits:
            self.assertEqual(hit["custom"], "BARR-C 6.1.i")
            self.assertIn("modbus_", hit["message"])

    def test_internal_header_and_matching_definition_are_private(self):
        header = "void from_reg_value(void);\nvoid to_reg_value(void);\n"
        code = "void from_reg_value (void) {}\nvoid to_reg_value (void) {}\n"
        targets, hits = self.inspect(code, internal=header)
        self.assertEqual((targets["6.1.i"], targets["6.1.e"], hits), (0, 4, []))
        targets, hits = self.inspect(code, "void to_reg_value(void);\n", header)
        self.assertEqual(targets["6.1.i"], 2)
        self.assertCountEqual([(h["file"], h["line"]) for h in hits], [("api.h", 1), ("test.c", 2)])

    def test_function_name_reports_and_legacy_results(self):
        self.assertEqual(function_names.RULES, ("6.1.a", "6.1.b", "6.1.c", "6.1.e", "6.1.f", "6.1.g", "6.1.i"))
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "function_name_rules":function_names.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for code, failed in [
                ("int result;", ()),
                ("void modbus_process(void);", ()),
                ("void process(void);", ("6.1.i",)),
                ("static void process(void);", ()),
                ("void interrupt(void);", ("6.1.a", "6.1.i")),
                ("void memcpy(void);", ("6.1.b", "6.1.i")),
                ("void _Alignof(void);", ("6.1.a", "6.1.c", "6.1.e", "6.1.i")),
                ("void get_Value(void);", ("6.1.e", "6.1.i")),
                ("void get__value(void);", ("6.1.g", "6.1.i")),
                ("#define Read__Flag 1", ("6.1.f", "6.1.g")),
                ("#define FLAG_ 1", ("6.1.g",)),
                ("#define FLAG_A 1", ()),
            ]:
                targets, hits = self.inspect(code + "\n")
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     function_name_targets=targets, max_depth=0, syntax="NOT_RUN" if failed else "PASS",
                     analysis="NAME_FAIL" if failed else "COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(bool(failed)))
                data = read(root / "result.json")
                checks = data["families"]["barr"]["function_name_checks"]
                self.assertEqual(checks, data["cases"][0]["function_name_checks"])
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), int(bool(failed)))
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["function_name_checks"], checks)
                for key, count in targets.items():
                    status = "FAIL" if key in failed else "PASS" if count else "NOT_APPLICABLE"
                    self.assertEqual(checks[key], dict(status=status, targets=count, failed=int(key in failed)))
                    label = {"FAIL":"NG", "PASS":"OK"}.get(status, status)
                    line = next(s for s in output.getvalue().splitlines() if s.startswith(f"BARR-C {key} "))
                    self.assertIn(f"{label} targets {count}", line)
                    self.assertNotIn("(project policy)", line)
            previous = function_names.RULES[:-1]
            run["engine"]["function_name_rules"] = previous
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 function_name_targets=dict.fromkeys(previous, 1), max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["function_name_checks"]
            self.assertEqual(checks["6.1.i"]["status"], "NOT_RUN")
            self.assertTrue(all(checks[key]["status"] == "PASS" for key in previous))
            del run["engine"]["function_name_rules"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["function_name_checks"]
            self.assertEqual({k:v["status"] for k,v in checks.items()}, dict.fromkeys(function_names.RULES, "NOT_RUN"))


if __name__ == "__main__":
    unittest.main()

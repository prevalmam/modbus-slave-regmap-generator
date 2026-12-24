"""Generated variable names, BARR-C 7.1.a-c, e, f and h."""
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
import variable_names


class VariableNameTests(unittest.TestCase):
    def inspect(self, code="", header=""):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = []
            for name, text in (("modbus_slave.c", code), ("api.h", header)):
                if text:
                    (root / name).write_bytes(text.encode("utf-8"))
                    files.append(name)
            targets = {}
            hits = variable_names.check_variables(root, files, targets)
            return targets, hits

    def test_valid_names_and_each_declaration_site(self):
        header = """typedef unsigned reading_t;
typedef struct
{
    reading_t interrupt_count;
    const char * stderr_text;
} state_t;
extern void modbus_callback(const reading_t new_value);
"""
        code = """#include "api.h"
static const reading_t values[2] = {1U, 2U};
static void update(const state_t * const data);
static void update (const state_t * const data)
{
    const reading_t value = data->interrupt_count;
    modbus_callback(value);
}
"""
        targets, hits = self.inspect(code, header)
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 7))
        self.assertEqual(hits, [])

    def test_bad_global_local_parameter_and_header_only_names(self):
        header = """typedef struct
{
    unsigned class;
} state_t;
extern void modbus_callback(
    const state_t * const _state);
extern unsigned stdin;
"""
        code = """static unsigned interrupt;
void modbus_test (unsigned errno)
{
    const unsigned _local = errno;
}
"""
        targets, hits = self.inspect(code, header)
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 6))
        self.assertCountEqual([(h["file"], h["line"], h["barr_rules"]) for h in hits], [
            ("modbus_slave.c", 1, ["7.1.a"]), ("modbus_slave.c", 2, ["7.1.b"]),
            ("modbus_slave.c", 4, ["7.1.c"]), ("api.h", 3, ["7.1.a"]),
            ("api.h", 6, ["7.1.c"]), ("api.h", 7, ["7.1.b"])])
        for hit in hits:
            rule = "NAME-001" if hit["barr_rules"] == ["7.1.c"] else "NAME-002"
            self.assertEqual((hit["custom"], hit["diagnostic"]), (rule, "identifier-" + rule))

    def test_function_keywords_and_interrupt_shared_with_variables(self):
        for name in sorted(function_names.KEYWORDS):
            with self.subTest(name=name):
                targets, hits = self.inspect(f"typedef unsigned word_t;\nword_t {name} = 1U;\n")
                self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 1))
                self.assertEqual(len(hits), 1)
                self.assertIn(name, hits[0]["message"])
                expected = ["7.1.a", "7.1.c"] if name.startswith("_") else ["7.1.a"]
                if len(name) < 3:
                    expected.append("7.1.e")
                if name != name.lower():
                    expected.append("7.1.f")
                self.assertEqual(hits[0]["barr_rules"], expected)
                self.assertEqual(hits[0]["custom"], "NAME-001" if name.startswith("_") else "NAME-002")

    def test_library_variables_only_and_distinct_declarator_locations(self):
        for name in ("errno", "stdin", "stdout", "stderr"):
            with self.subTest(name=name):
                targets, hits = self.inspect(f"int {name};\n")
                self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 1))
                self.assertEqual([(h["custom"], h["barr_rules"]) for h in hits], [("NAME-002", ["7.1.b"])])
        targets, hits = self.inspect("int _first, _second;\n")
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 2))
        self.assertEqual([(h["line"], h["column"], h["barr_rules"]) for h in hits],
                         [(1, 5, ["7.1.c"]), (1, 13, ["7.1.c"])])
        # A reserved constant with uppercase letters triggers 7.1.f, not 7.1.b.
        targets, hits = self.inspect("int memcpy;\nint EDOM;\n")
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 2))
        self.assertEqual([(h["line"], h["custom"], h["barr_rules"]) for h in hits],
                         [(2, "NAME-002", ["7.1.f"])])

    def test_unnamed_parameters_and_function_pointer_objects(self):
        header = """void modbus_take(unsigned int, const char *, unsigned long int);
void (*_callback)(unsigned int);
"""
        targets, hits = self.inspect(header=header)
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 1))
        self.assertEqual([(h["line"], h["custom"], h["barr_rules"]) for h in hits],
                         [(2, "NAME-001", ["7.1.c"])])

    def test_functions_macros_typedefs_and_uses_are_not_variables(self):
        code = """#define interrupt(_argument) (_argument)
#define _MACRO 0
typedef unsigned _alias;
enum state { _bad };
void _function(void);
void modbus_run (void)
{
    /* unsigned errno; */
    _function();
    consume("int _bad;", errno, sizeof(unsigned));
}
"""
        targets, hits = self.inspect(code)
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 0))
        self.assertEqual(hits, [])

    def test_minimum_three_characters_at_every_declaration_site(self):
        header = ("typedef struct { unsigned xy; } state_t;\n"
                  "extern void modbus_cb(const state_t * const ptr, unsigned id);\n"
                  "extern int aa;\n")
        code = ("static int ab[3];\n"
                "static void update(unsigned id);\n"
                "static void update(unsigned id) {\n"
                "    unsigned i;\n"
                "    for (i = 0; i < id; ++i) { ab[i] = aa; }\n"
                "}\n"
                "int abc, x_1, " + "long_name_" * 4 + "ok;\n")
        targets, hits = self.inspect(code, header)
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 11))
        self.assertCountEqual([(h["file"], h["line"]) for h in hits],
                              [("api.h", n) for n in (1, 2, 3)] +
                              [("modbus_slave.c", n) for n in (1, 2, 3, 4)])
        for hit in hits:
            self.assertEqual((hit["custom"], hit["diagnostic"], hit["barr_rules"]),
                             ("BARR-C 7.1.e", "barr-c-7.1.e", ["7.1.e"]))

    def test_lowercase_and_underscore_placement_at_each_declaration(self):
        header = ("extern unsigned Upper;\n"
                  "typedef struct { int value__raw; } state_t;\n"
                  "void modbus_write(const state_t * const data_);\n")
        code = ("static unsigned newValue;\n"
                "void modbus_write(const state_t * const data_) {\n"
                "    unsigned SOME__VALUE_;\n"
                "    unsigned reg_value, value2, a_1, singleword;\n"
                "    /* unsigned Not_A_Name_; */\n"
                "    OTHER_MACRO(SOME__VALUE_);\n"
                "}\n")
        targets, hits = self.inspect(code, header)
        self.assertEqual(targets, dict.fromkeys(variable_names.RULES, 10))
        self.assertCountEqual([(h["file"], h["line"], h["barr_rules"]) for h in hits], [
            ("api.h", 1, ["7.1.f"]), ("api.h", 2, ["7.1.h"]), ("api.h", 3, ["7.1.h"]),
            ("modbus_slave.c", 1, ["7.1.f"]), ("modbus_slave.c", 2, ["7.1.h"]),
            ("modbus_slave.c", 3, ["7.1.f", "7.1.h"])])

    def test_reports_share_findings_and_distinguish_missing_checks(self):
        self.assertEqual(variable_names.RULES, ("7.1.a", "7.1.b", "7.1.c", "7.1.e", "7.1.f", "7.1.h"))
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "variable_name_rules":variable_names.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for code, failed in [("void modbus_run(void);", ()), ("unsigned value;", ()),
                                 ("int abc;", ()), ("int id;", ("7.1.e",)), ("int i;", ("7.1.e",)),
                                 ("int _x;", ("7.1.c", "7.1.e")), ("int if;", ("7.1.a", "7.1.e")),
                                 ("int interrupt;", ("7.1.a",)), ("int errno;", ("7.1.b",)),
                                 ("int value_2;", ()), ("int someValue;", ("7.1.f",)),
                                 ("int some__value;", ("7.1.h",)), ("int some_;", ("7.1.h",)),
                                 ("int Name__;", ("7.1.f", "7.1.h")),
                                 ("int A_;", ("7.1.e", "7.1.f", "7.1.h")),
                                 ("int _local;", ("7.1.c",)), ("int _BitInt;", ("7.1.a", "7.1.c", "7.1.f"))]:
                targets, hits = self.inspect(code + "\n")
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     variable_name_targets=targets, max_depth=0, syntax="NOT_RUN" if failed else "PASS",
                     analysis="NAME_FAIL" if failed else "COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(bool(failed)))
                data = read(root / "result.json")
                checks = data["families"]["barr"]["variable_name_checks"]
                self.assertEqual(checks, data["cases"][0]["variable_name_checks"])
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), int(bool(failed)))
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["variable_name_checks"], checks)
                for key, count in targets.items():
                    status = "FAIL" if key in failed else "PASS" if count else "NOT_APPLICABLE"
                    self.assertEqual(checks[key], dict(status=status, targets=count, failed=int(key in failed)))
                    label = {"FAIL":"NG", "PASS":"OK"}.get(status, status)
                    line = next(s for s in output.getvalue().splitlines() if s.startswith(f"BARR-C {key} "))
                    self.assertIn(f"{label} targets {count}", line)
            for previous in (variable_names.RULES[:3], variable_names.RULES[:4]):
                run["engine"]["variable_name_rules"] = previous
                save(root / "run.json", run)
                save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                     variable_name_targets=dict.fromkeys(previous, 1), max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()):
                    self.assertEqual(finish(root), 0)
                checks = read(root / "result.json")["families"]["barr"]["variable_name_checks"]
                for key in variable_names.RULES:
                    self.assertEqual(checks[key]["status"], "PASS" if key in previous else "NOT_RUN")
            del run["engine"]["variable_name_rules"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["variable_name_checks"]
            self.assertEqual({k:v["status"] for k,v in checks.items()}, dict.fromkeys(variable_names.RULES, "NOT_RUN"))


if __name__ == "__main__":
    unittest.main()

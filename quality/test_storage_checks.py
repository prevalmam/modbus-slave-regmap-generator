"""Project rules for the names and linkage of generated objects."""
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
import storage_checks


class StorageChecksTests(unittest.TestCase):
    def inspect(self, files, pointer_targets=None):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).write_bytes(text.encode("utf-8"))
            targets = {}
            units = [name for name in files if name.endswith(".c")]
            hits = check_bitfields("clang", root, units, list(files), load_rule(),
                                   storage_targets=targets, header_targets={"4.2.c":0},
                                   pointer_targets=pointer_targets)
            return targets, [(h["custom"], h["file"], h["line"]) for h in hits]

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_static_objects_in_both_scopes_and_function_exclusions(self):
        code = """typedef int g_alias;
enum { g_constant = 0 };
static int s_total;
static const int s_bounds[] = { 1, 2 };
static void (*sp_callback)(void);
extern void g_hook(void);
static void g_function(int amount) {
    static const int s_starts[] = { 0, 1 };
    int count = amount;
    s_total += count; /* static int g_comment; */
}
"""
        targets, hits = self.inspect({"sample.c":code})
        self.assertEqual(targets, {"NAME-005":4, "NAME-006":6, "LINK-001":3})
        self.assertEqual(hits, [])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_reserved_prefix_and_missing_static_prefix_are_independent(self):
        code = """static int g_total;
static const int bounds[] = { 1 };
struct item { int g_field; };
void external(int g_input) {
    static int count;
    int g_copy = g_input;
}
"""
        targets, hits = self.inspect({"sample.c":code})
        self.assertEqual(targets, {"NAME-005":3, "NAME-006":6, "LINK-001":2})
        self.assertCountEqual(hits, [("NAME-005", "sample.c", n) for n in (1, 2, 5)] +
                              [("NAME-006", "sample.c", n) for n in (1, 3, 4, 6)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_external_linkage_including_const_and_block_scope_extern(self):
        code = """int s_misleading;
const int public_value = 1;
extern int declaration;
static int s_local;
extern int s_local;
void run(void) {
    extern int other;
    extern int s_local;
    int local;
}
"""
        targets, hits = self.inspect({"sample.c":code})
        self.assertEqual(targets, {"NAME-005":1, "NAME-006":8, "LINK-001":7})
        self.assertCountEqual(hits, [("LINK-001", "sample.c", n) for n in (1, 2, 3, 7)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_shared_and_unused_headers_and_existing_header_rule(self):
        targets, hits = self.inspect({
            "sample.c":'#include "api.h"\n#include "other.h"\n',
            "second.c":'#include "api.h"\n',
            "api.h":"extern int g_value;\nvoid user_hook(int g_arg);\n",
            "unused.h":"static const int missing = 1;\nextern int exported;\n",
            "other.h":"union data { int g_member; };\n",
        })
        self.assertEqual(targets, {"NAME-005":1, "NAME-006":5, "LINK-001":3})
        self.assertCountEqual(hits, [
            ("BARR-C 4.2.c", "api.h", 1), ("BARR-C 4.2.c", "unused.h", 1),
            ("BARR-C 4.2.c", "unused.h", 2), ("NAME-005", "unused.h", 1),
            ("NAME-006", "api.h", 1), ("NAME-006", "api.h", 2), ("NAME-006", "other.h", 1),
            ("LINK-001", "api.h", 1), ("LINK-001", "unused.h", 2)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_pointer_depth_arrays_typedefs_and_static_prefixes(self):
        code = """typedef const int *handle_t;
typedef handle_t *pair_t;
typedef int action_t(int *);
static int * const sp_status;
extern int * const sp_status;
static const int * const *spp_table;
static int *s_entries[4];
struct item { int *p_field; int *array[4]; pair_t pp_pair; };
union value { handle_t p_entry; int count; };
void callback(int p_input[], int *pp_items[], int (*p_row)[3]);
void probe(handle_t *pp_output, int * const p_value) {
    static int **spp_values;
    int *(*p_function)(int *);
    int (*(*p_selector)(int *))(int *);
    action_t *p_action;
    int (*callbacks[4])(int *);
    int (**pp_handler)(int *);
    int data[4];
    int value;
}
"""
        targets = {}
        _, hits = self.inspect({"sample.c":code}, targets)
        self.assertEqual(targets, {"7.1.k":10, "7.1.l":6, "7.2.d":7})
        self.assertCountEqual(hits, [("BARR-C 7.2.d", "sample.c", n) for n in (4, 6, 12, 13, 14, 15, 17)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_pointer_names_in_headers_and_definitions_count_each_declaration_once(self):
        targets = {}
        _, hits = self.inspect({
            "api.h": "void probe(int *value, int **p_pair);\n",
            "unused.h": "struct item { int *pp_field; };\nunion data { int **item; };\n",
            "sample.c": '#include "api.h"\nvoid probe(int *value, int **p_pair) {\n'
                        '    static int *s_address;\n    int *s_p_copy;\n}\n',
            "other.c": '#include "api.h"\nstatic int **s_p_table;\n',
        }, targets)
        self.assertEqual(targets, {"7.1.k":5, "7.1.l":4, "7.2.d":3})
        self.assertCountEqual(hits, [
            ("BARR-C 7.1.k", "api.h", 1), ("BARR-C 7.1.l", "api.h", 1),
            ("BARR-C 7.1.k", "unused.h", 1), ("BARR-C 7.1.l", "unused.h", 2),
            ("BARR-C 7.1.k", "sample.c", 2), ("BARR-C 7.1.l", "sample.c", 2),
            ("BARR-C 7.1.k", "sample.c", 3), ("BARR-C 7.1.k", "sample.c", 4),
            ("BARR-C 7.1.l", "other.c", 2),
            ("BARR-C 7.2.d", "sample.c", 3), ("BARR-C 7.2.d", "sample.c", 4),
            ("BARR-C 7.2.d", "other.c", 2)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_pointer_initializers_are_checked_at_the_definition(self):
        code = """typedef int *ref_t;
typedef ref_t alias_t;
extern int *p_external;
extern int *p_defined = (void *)0;
static int s_number;
static alias_t sp_initialized = &s_number;
static int *sp_implicit;
int *p_global;
int *factory(void);
void run(int *p_argument, int p_buf[]) {
    static int *sp_local;
    int *p_late;
    alias_t p_alias;
    int (*p_array)[4];
    int ***triple;
    int *entries[4];
    int *p_copy = p_argument;
    int *p_null = (void *)0;
    extern int *p_external;
    p_late = &s_number;
}
"""
        targets = {}
        _, hits = self.inspect({"sample.c":code}, targets)
        self.assertEqual(targets["7.2.d"], 11)
        self.assertCountEqual([line for key, _, line in hits if key == "BARR-C 7.2.d"],
                              [7, 8, 11, 12, 13, 14, 15])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_pointer_initializer_in_shared_and_unused_headers_and_null_spelling(self):
        targets = {}
        _, hits = self.inspect({
            "api.h":"typedef void *ptr_t;\nstatic ptr_t sp_handle;\n",
            "unused.h":"static int *sp_value;\n",
            "first.c":'#include "api.h"\nstatic int *sp_flag = 0;\n',
            "second.c":'#include "api.h"\n',
        }, targets)
        self.assertEqual(targets["7.2.d"], 3)
        self.assertCountEqual([(key, path) for key, path, _ in hits if key in ("BARR-C 7.2.d", "MISRA 11.9")],
                              [("BARR-C 7.2.d", "api.h"), ("BARR-C 7.2.d", "unused.h"),
                               ("MISRA 11.9", "first.c")])

    def prefixes(self, code):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "sample.c").write_bytes(("typedef unsigned char modbus_bool_t;\n" + code).encode())
            args = dict(storage_targets={}, pointer_targets={}, bool_targets={}, prefix_targets={})
            hits = check_bitfields("clang", root, ["sample.c"], ["sample.c"], load_rule(), **args)
            return args, hits

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_combined_prefixes_apply_to_declarations_not_ordinary_names(self):
        code = """typedef const modbus_bool_t *flag_ptr_t;
typedef modbus_bool_t bool_alias_t;
typedef unsigned char modbus_bit_state_t;
static int s_count;
static int *sp_value = (void *)0;
static const int * const *spp_table = (void *)0;
static modbus_bool_t sb_is_nvm_pending;
static flag_ptr_t spb_state = (void *)0;
static flag_ptr_t *sppb_states = (void *)0;
struct record { int *p_word; flag_ptr_t pb_field; int **pp_words; };
union choice { bool_alias_t **ppb_choice; };
void consume(modbus_bool_t b_state, modbus_bool_t pb_elements[], flag_ptr_t ppb_entries[]) {
    static modbus_bool_t *spb_ready = (void *)0;
    int p_ordinary;
    int sb_unrelated;
    modbus_bit_state_t state;
    modbus_bool_t *entries[4];
    modbus_bool_t (*p_callback)(int *) = (void *)0;
}
"""
        targets, hits = self.prefixes(code)
        self.assertEqual(hits, [])
        self.assertEqual(targets["prefix_targets"], {"7.1.o":10})
        self.assertEqual(targets["storage_targets"]["NAME-005"], 7)
        self.assertEqual(targets["pointer_targets"], {"7.1.k":7, "7.1.l":5, "7.2.d":6})
        self.assertEqual(targets["bool_targets"], {"5.6.a":1, "5.6.b":0, "7.1.m":9})

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_split_or_misordered_prefixes_produce_one_hit_each(self):
        code = """static modbus_bool_t s_b_is_nvm_dirty;
static int *s_p_word = (void *)0;
static int **s_pp_words = (void *)0;
static modbus_bool_t *sp_b_flag = (void *)0;
static modbus_bool_t **sbpp_flags = (void *)0;
struct field { modbus_bool_t *p_b_flag; modbus_bool_t **pp_b_flags; };
void callback(modbus_bool_t *p_missing, int **pp_valid);
"""
        targets, hits = self.prefixes(code)
        self.assertEqual(targets["prefix_targets"], {"7.1.o":8})
        self.assertEqual([h["custom"] for h in hits], ["BARR-C 7.1.o"] * 8)
        self.assertEqual([h["line"] for h in hits], [2, 3, 4, 5, 6, 7, 7, 8])
        self.assertCountEqual(hits[3]["prefix_rules"], ["NAME-005", "BARR-C 7.1.k", "BARR-C 7.1.m"])
        self.assertCountEqual(hits[4]["prefix_rules"], ["NAME-005", "BARR-C 7.1.l", "BARR-C 7.1.m"])
        self.assertCountEqual(hits[5]["prefix_rules"], ["BARR-C 7.1.k", "BARR-C 7.1.m"])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_combination_reporting_and_related_rules_without_duplicate_findings(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "storage_rules":storage_checks.RULES,
                               "pointer_rules":storage_checks.POINTER_RULES,
                               "bool_rules":["5.6.a", "5.6.b", "7.1.m"],
                               "prefix_rules":storage_checks.PREFIX_RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for name, status in (("spb_flag", "PASS"), ("s_p_b_flag", "FAIL")):
                args, hits = self.prefixes(f"static modbus_bool_t *{name} = (void *)0;\n")
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     max_depth=0, syntax="PASS", analysis="COMPLETE", **args))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(status == "FAIL"))
                data = read(root / "result.json")
                case = data["cases"][0]
                expected = dict(status=status, targets=1, failed=int(status == "FAIL"))
                self.assertEqual(data["families"]["barr"]["prefix_checks"]["7.1.o"], expected)
                self.assertEqual(case["prefix_checks"]["7.1.o"], expected)
                self.assertEqual(case["storage_checks"]["NAME-005"], expected)
                self.assertEqual(case["pointer_checks"]["7.1.k"], expected)
                self.assertEqual(case["bool_checks"]["7.1.m"], expected)
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), expected["failed"])
                label = "OK" if status == "PASS" else "NG"
                line = next(s for s in output.getvalue().splitlines() if s.startswith("BARR-C 7.1.o "))
                self.assertIn(f"{label} targets 1", line)
                self.assertTrue(line.endswith("(project policy)"))
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["prefix_checks"]["7.1.o"], expected)
            del run["engine"]["prefix_rules"]
            save(root / "run.json", run)
            del args["prefix_targets"]
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 max_depth=0, syntax="PASS", analysis="COMPLETE", **args))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            barr = read(root / "result.json")["families"]["barr"]
            self.assertEqual(barr["prefix_checks"]["7.1.o"]["status"], "NOT_RUN")
            self.assertEqual(barr["pointer_checks"]["7.1.k"]["status"], "PASS")

    def test_pointer_report_independent_statuses_and_legacy_results(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "pointer_rules":storage_checks.POINTER_RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for failed in storage_checks.POINTER_RULES:
                hit = dict(custom="BARR-C " + failed, diagnostic="barr-c-" + failed,
                           file="sample.c", line=1, column=1, source="int *invalid;")
                save(folder / "analysis.json", dict(issues=[hit], manifest="probe", input_count=1,
                     pointer_targets=dict.fromkeys(storage_checks.POINTER_RULES, 1),
                     max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), 1)
                data = read(root / "result.json")
                checks = data["families"]["barr"]["pointer_checks"]
                self.assertEqual(data["families"]["barr"]["counts"], {"FAIL":1})
                self.assertEqual(checks, data["cases"][0]["pointer_checks"])
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["pointer_checks"], checks)
                for key in storage_checks.POINTER_RULES:
                    self.assertEqual(checks[key], dict(status="FAIL" if key == failed else "PASS",
                                     targets=1, failed=int(key == failed)))
                    label = "NG" if key == failed else "OK"
                    self.assertIn(f"BARR-C {key} {label} targets 1", output.getvalue())
            for status in ("NOT_APPLICABLE", "INCOMPLETE", "NOT_RUN"):
                if status == "NOT_RUN":
                    del run["engine"]["pointer_rules"]
                    save(root / "run.json", run)
                save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                     pointer_targets=dict.fromkeys(storage_checks.POINTER_RULES, 0) if status == "NOT_APPLICABLE" else {},
                     max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()):
                    finish(root)
                checks = read(root / "result.json")["families"]["barr"]["pointer_checks"]
                self.assertTrue(all(item["status"] == status for item in checks.values()))

            run["engine"]["pointer_rules"] = ["7.1.k", "7.1.l"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 pointer_targets={"7.1.k":1, "7.1.l":0}, max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["pointer_checks"]
            self.assertEqual(checks["7.1.k"]["status"], "PASS")
            self.assertEqual(checks["7.2.d"]["status"], "NOT_RUN")

    def test_custom_verdict_cli_html_and_legacy_results(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "storage_rules":storage_checks.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for failed in [None, *storage_checks.RULES]:
                hits = [dict(custom=failed, diagnostic="clang-" + failed, file="sample.c", line=1,
                             column=1, source="int sample;")] if failed else []
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     storage_targets=dict.fromkeys(storage_checks.RULES, 1),
                     max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(bool(failed)))
                data = read(root / "result.json")
                checks = data["families"]["custom"]["storage_checks"]
                self.assertEqual(checks, data["cases"][0]["storage_checks"])
                self.assertNotIn("storage_checks", data["families"]["barr"])
                self.assertNotIn("7.1.j", output.getvalue())
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["custom"]["storage_checks"], checks)
                for key in storage_checks.RULES:
                    self.assertEqual(checks[key], dict(status="FAIL" if key == failed else "PASS",
                                     targets=1, failed=int(key == failed)))
                    label = "NG" if key == failed else "OK"
                    self.assertIn(f"{key} {label} targets 1", output.getvalue())
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=1,
                 max_depth=0, syntax="PASS", analysis="COMPLETE"))
            for status in ("INCOMPLETE", "NOT_RUN"):
                if status == "NOT_RUN":
                    del run["engine"]["storage_rules"]
                    save(root / "run.json", run)
                with redirect_stdout(StringIO()):
                    finish(root)
                checks = read(root / "result.json")["families"]["custom"]["storage_checks"]
                self.assertTrue(all(item["status"] == status for item in checks.values()))


if __name__ == "__main__":
    unittest.main()

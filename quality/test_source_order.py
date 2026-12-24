"""BARR-C 4.3.b/c, 6.2.d/e and 7.2.c: layout, public interfaces and internal linkage."""
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest

from bitfields import check_bitfields, load_rule
from module_checks import API_HEADER, DATA_ORDER, ORDER, PUBLIC, SIGNATURE, STATIC


@unittest.skipUnless(shutil.which("clang"), "Clang required")
class SourceOrderTests(unittest.TestCase):
    def inspect(self, source, headers=None, *, details=False):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"sample.c":source, **(headers or {})}
            for path, text in files.items():
                (root / path).write_bytes(text.encode("utf-8"))
            targets = {}
            hits = check_bitfields("clang", root, ["sample.c"], list(files), load_rule(),
                                   module_targets=targets)
            if details:
                return targets, hits
            return targets, [(h["custom"], h["line"]) for h in hits if h["custom"].startswith("BARR-C ")]

    def test_internal_linkage_reuses_function_and_object_findings(self):
        from evaluate import source_checks
        import module_checks
        import storage_checks
        run = {"engine":{"module_rules":module_checks.RULES, "storage_rules":storage_checks.RULES}}
        header = "void modbus_get_item(void);\nvoid modbus_user_updated(void);\n"
        code = ('#include "modbus_reg_access_slave.h"\n'
                'static int s_count;\nstatic void helper(void);\n'
                'void modbus_get_item(void) { int local; static int s_cache; }\n'
                'void modbus_user_updated(void) {}\nstatic void helper(void) {}\n')
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "modbus_reg_access_slave.h").write_bytes(header.encode())
            for missing_function in (False, True):
                for missing_object in (False, True):
                    source = code
                    if missing_function:
                        source = source.replace("static void helper(void) {", "void helper(void) {")
                    if missing_object:
                        source = source.replace("static int s_count;", "int s_count;")
                    (root / "sample.c").write_bytes(source.encode())
                    modules, objects = {}, {}
                    hits = check_bitfields("clang", root, ["sample.c"], ["sample.c", "modbus_reg_access_slave.h"],
                                           load_rule(), module_targets=modules, storage_targets=objects)
                    failed = int(missing_function) + int(missing_object)
                    self.assertEqual(len(hits), failed)
                    self.assertTrue(all("1.8.a" in h["barr_rules"] for h in hits))
                    case = {}
                    raw = dict(issues=hits, module_targets=modules, storage_targets=objects, analysis="COMPLETE")
                    source_checks(case, raw, run)
                    self.assertEqual(case["module_checks"]["1.8.a"],
                                     dict(status="FAIL" if failed else "PASS", targets=2, failed=failed))
                    self.assertEqual(case["module_checks"]["6.2.e"]["failed"], int(missing_function))
                    self.assertEqual(case["storage_checks"]["LINK-001"]["failed"], int(missing_object))
                    if not failed:
                        raw["analysis"] = "INCOMPLETE"
                        source_checks(case, raw, run)
                        self.assertEqual(case["module_checks"]["1.8.a"]["status"], "INCOMPLETE")

    def test_explicit_static_on_both_prototype_and_definition(self):
        for name in ("modbus_get_data_order_or_default", "modbus_from_register_mode",
                     "modbus_string_field_length", "modbus_register_update_notify_internal_set",
                     "modbus_write_guard_entry_is_busy", "helper"):
            prototype = f"static int {name}(void);\n"
            body = f"static int {name}(void) {{ return 1; }}\n"
            with self.subTest(name=name):
                expected = {ORDER:1, DATA_ORDER:0, PUBLIC:0, API_HEADER:0, STATIC:1, SIGNATURE:2}
                self.assertEqual(self.inspect(prototype + body), (expected, []))
                for storage in ("", "extern "):
                    self.assertEqual(self.inspect(prototype + body.replace("static ", storage)),
                                     (expected, [("BARR-C 6.2.e", 2)]))
                for code, headers in [
                    (body, {}),
                    (body + prototype, {}),
                    ('#include "private.h"\n' + body, {"private.h":prototype}),
                    ("static int " + name + "();\nint " + name + "(void);\n" + body, {}),
                ]:
                    targets, hits = self.inspect(code, headers)
                    self.assertEqual(targets[STATIC], 1)
                    self.assertEqual([r for r, _ in hits if r == "BARR-C 6.2.e"], ["BARR-C 6.2.e"])

    def test_integration_hooks_are_not_generated_helpers(self):
        hooks = ["modbus_port_request_send", "modbus_user_item_updated", "modbus_user_is_busy"]
        header = "".join(f"void {n}(void);\n" for n in hooks)
        code = '#include "api.h"\n' + "".join(f"void {n}(void) {{}}\n" for n in hooks)
        self.assertEqual(self.inspect(code, {"api.h":header}),
                         ({ORDER:1, DATA_ORDER:0, PUBLIC:len(hooks), API_HEADER:0, STATIC:0, SIGNATURE:2 * len(hooks)}, []))

    def test_api_header_depends_on_definition_name_not_actual_declaration(self):
        groups = {
            "modbus_reg_access_slave.h": ["modbus_get_modbus_device_address", "modbus_set_item",
                                           "modbus_get_name_copy", "modbus_clear_alarm_all"],
            "modbus_reg_nvm_slave.h": ["modbus_register_load_defaults", "modbus_register_reset_defaults",
                                       "modbus_register_nvm_mark_pending", "modbus_register_nvm_capture_if_changed",
                                       "modbus_register_nvm_restore"],
            "modbus_parser.h": ["modbus_parse_and_reply", "modbus_send_exception_response"],
        }
        headers = {h:"".join(f"void {n}(void);\n" for n in names) for h, names in groups.items()}
        includes = "".join(f'#include "{h}"\n' for h in headers)
        bodies = "".join(f"void {n}(void) {{}}\n" for names in groups.values() for n in names)
        count = sum(map(len, groups.values()))
        expected = {ORDER:1, DATA_ORDER:0, PUBLIC:count, API_HEADER:count, STATIC:0, SIGNATURE:2 * count}
        self.assertEqual(self.inspect(includes + bodies, headers), (expected, []))
        wrong = dict(zip(headers, list(headers.values())[1:] + [next(iter(headers.values()))]))
        targets, hits = self.inspect(includes + bodies, wrong, details=True)
        self.assertEqual(targets, expected)
        self.assertEqual(len(hits), count)
        for hit, header in zip(hits, (h for h, names in groups.items() for _ in names)):
            self.assertEqual(hit["custom"], "BARR-C 6.2.d")
            self.assertIn(header, hit["message"])

    def test_api_internal_header_only_and_helpers(self):
        helpers = ["modbus_from_register_mode", "modbus_to_register_mode", "modbus_register_enum_wire_value_is_valid",
                   "modbus_string_field_length", "modbus_register_update_notify_master_write",
                   "modbus_register_update_notify_internal_set", "modbus_write_guard_entry_is_busy"]
        header = ("void modbus_get_value(void);\nvoid modbus_user_value_updated(void);\n"
                  "void modbus_port_request_send(void);\n" + "".join(f"void {n}(void);\n" for n in helpers))
        source = ('#include "modbus_reg_map_slave_internal.h"\nstatic void modbus_set_local(void);\n'
                  'void modbus_get_value(void) {}\n' + "".join(f"void {n}(void) {{}}\n" for n in helpers) +
                  'void modbus_set_local(void) {}\n')
        targets, hits = self.inspect(source, {"modbus_reg_map_slave_internal.h":header})
        self.assertEqual(targets, {ORDER:1, DATA_ORDER:0, PUBLIC:len(helpers) + 1, API_HEADER:1, STATIC:len(helpers) + 1,
                                   SIGNATURE:2 * len(helpers) + 6})
        self.assertEqual(hits, [("BARR-C 6.2.d", 3)] +
                         [("BARR-C 6.2.e", n) for n in range(4, 5 + len(helpers))])

    def test_api_incomplete_prototype_is_one_finding_for_two_rules(self):
        header = "modbus_parser.h"
        definition = "void modbus_parse_and_reply(void) {}\n"
        for prototype in ("", "void modbus_parse_and_reply(/* empty */);\n"):
            source = 'void modbus_parse_and_reply(void);\n#include "modbus_parser.h"\n' + definition
            targets, hits = self.inspect(source, {header:prototype}, details=True)
            self.assertEqual(targets, {ORDER:1, DATA_ORDER:0, PUBLIC:1, API_HEADER:1, STATIC:0, SIGNATURE:2 + bool(prototype)})
            self.assertCountEqual([(h["custom"], h["line"], h.get("barr_rules")) for h in hits],
                                  [("BARR-C 4.3.c", 3, ["4.3.c", "6.2.d"])] +
                                  ([("BARR-C 6.2.f", 1, None)] if prototype else []))
        declaration = "void modbus_parse_and_reply(void);\n"
        targets, hits = self.inspect(definition + '#include "modbus_parser.h"\n', {header:declaration}, details=True)
        self.assertIn(["4.3.c", "6.2.d"], [h.get("barr_rules") for h in hits])
        targets, hits = self.inspect('#include "modbus_parser.h"\n' + definition, {header:"static " + declaration})
        self.assertEqual(targets, {ORDER:1, DATA_ORDER:0, PUBLIC:0, API_HEADER:1, STATIC:0, SIGNATURE:2})
        self.assertCountEqual(hits, [("BARR-C 4.3.b", 2), ("BARR-C 6.2.d", 2)])

    def test_ordered_sections_with_anonymous_table_and_inherited_linkage(self):
        source = """#include "api.h"
typedef int number_t;
#define START (1)
static number_t data;
static const struct { int x; } table[] = {{START}};
static int helper(void);
int api(void) { static int local; return helper() + local; }
int helper(void) { return table[0].x; }
"""
        self.assertEqual(self.inspect(source, {"api.h":"int api(void);\n"}),
                         ({ORDER:1, DATA_ORDER:1, PUBLIC:1, API_HEADER:0, STATIC:2, SIGNATURE:4},
                          [("BARR-C 6.2.e", 7), ("BARR-C 6.2.e", 8)]))

    def test_misplaced_directives_types_data_and_functions(self):
        headers = {"api.h":"void api(void);\n", "more.h":"/* Empty */\n"}
        for source, line in [
            ('#define X (1)\n#include "more.h"\n', 2),
            ("static int data;\n#def\\\nine X (1)\n", 2),
            ("static int data;\ntypedef int number_t;\n", 2),
            ("static int data;\nenum mode { ACTIVE };\n", 2),
            ("static void f(void);\nstatic int data;\nstatic void f(void) {}\n", 2),
            ('#include "api.h"\nvoid api(void) {}\nstatic void f(void);\nstatic void f(void) {}\n', 3),
            ('#include "api.h"\nstatic void f(void);\nvoid f(void) {}\nvoid api(void) {}\n', 4),
        ]:
            with self.subTest(source=source):
                hits = self.inspect(source, headers)[1]
                self.assertEqual([h for h in hits if h[0] != "BARR-C 6.2.e"], [("BARR-C 4.3.b", line)])

    def test_data_definition_placement_shares_only_the_relevant_order_diagnostic(self):
        prototype = "static void run(void);\n"
        body = "static void run(void) { static int local; }\n"
        data = "static const int table[] = {1};\n"
        for source, line in [
            (prototype + data + body, 2),
            (prototype + body + data, 3),
            (data + "#define LIMIT (1)\n", 2),
            (data + "typedef int word_t;\n", 2),
            (data + "enum mode { IDLE };\n", 2),
            (prototype + "int shared;\n" + body, 2),
            (prototype + "extern int shared = 1;\n" + body, 2),
        ]:
            with self.subTest(source=source):
                targets, hits = self.inspect(source, details=True)
                self.assertEqual(targets[DATA_ORDER], 1)
                self.assertEqual([(h["line"], h["custom"], h.get("barr_rules")) for h in hits],
                                 [(line, "BARR-C 4.3.b", [ORDER, DATA_ORDER])])

    def test_data_order_excludes_local_static_and_extern_declarations(self):
        code = "extern int shared;\nstatic void run(void);\nstatic void run(void) { static int local; }\n"
        targets, hits = self.inspect(code)
        self.assertEqual(targets[DATA_ORDER], 0)
        self.assertEqual(hits, [])

    def test_data_order_survives_unrelated_order_errors(self):
        data = "static int count;\n"
        headers = {"api.h":"void api(void);\n"}
        for code in ("static void helper(void) {}\n",
                     "static void helper(void);\nstatic void helper(void) {}\nvoid api(void) {}\n"):
            for late in ("", "static int late;\n"):
                with self.subTest(code=code, late=late):
                    targets, hits = self.inspect('#include "api.h"\n' + data + code + late, headers, details=True)
                    self.assertEqual(targets[DATA_ORDER], 1)
                    self.assertEqual([h["custom"] for h in hits if h["custom"] != "BARR-C 6.2.e"],
                                     ["BARR-C 4.3.b"] + (["BARR-C 7.2.c"] if late else []))
                    self.assertFalse(any(DATA_ORDER in h.get("barr_rules", ()) for h in hits))

    def test_each_private_function_needs_a_prototype(self):
        for prototype in ("", "static void f();\n", "/* static void f(void); */\n"):
            with self.subTest(prototype=prototype):
                source = "static void g(void);\n" + prototype + "static void f(void) {}\nstatic void g(void) {}\n"
                old_style = prototype.startswith("static")
                expected = {ORDER:1, DATA_ORDER:0, PUBLIC:0, API_HEADER:0, STATIC:2, SIGNATURE:3 + old_style}
                self.assertEqual(self.inspect(source), (expected, ([("BARR-C 6.2.f", 2)] if old_style else []) + [
                    ("BARR-C 6.2.e", 2 + prototype.count("\n")),
                    ("BARR-C 4.3.b", 2 + prototype.count("\n"))]))

    def test_public_declarations_must_come_from_preceding_headers(self):
        source = """#include "api.h"
extern void local_only(void);
void declared(void) {}
void local_only(void) {}
void missing(void) {}
void indirect(void) {}
"""
        headers = {"api.h":'#include "nested.h"\nextern void declared(void);\n',
                   "nested.h":"void indirect(void);\n", "unused.h":"void missing(void);\n"}
        targets, hits = self.inspect(source, headers)
        self.assertEqual(targets, {ORDER:1, DATA_ORDER:0, PUBLIC:4, API_HEADER:0, STATIC:4, SIGNATURE:8})
        self.assertCountEqual(hits, [("BARR-C 4.3.c", 4), ("BARR-C 4.3.c", 5)] +
                              [("BARR-C 6.2.e", n) for n in range(3, 7)])
        _, hits = self.inspect('void declared(void) {}\n#include "api.h"\n', headers)
        self.assertCountEqual(hits, [("BARR-C 4.3.c", 1), ("BARR-C 4.3.b", 2), ("BARR-C 6.2.e", 1)])

    def test_public_prototypes_require_explicit_parameter_types(self):
        source = """int inherited(void);
#include "api.h"
int f(void) { return 0; }
int inherited(void) { return 0; }
int typed(void) { return 0; }
int valid(int arg) { return arg; }
"""
        header = ("extern int f();\nint inherited(\n  /* no parameter types */\n);\n"
                  "int typed(void);\nint valid(int);\n")
        targets, hits = self.inspect(source, {"api.h":header})
        self.assertEqual(targets, {ORDER:1, DATA_ORDER:0, PUBLIC:4, API_HEADER:0, STATIC:4, SIGNATURE:9})
        self.assertCountEqual(hits, [("BARR-C 4.3.c", 3), ("BARR-C 4.3.c", 4)] +
                              [("BARR-C 6.2.f", n) for n in (1, 2, 6)] +
                              [("BARR-C 6.2.e", n) for n in range(3, 7)])

    def test_each_unit_has_its_own_linkage_and_header_visibility(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a.c").write_bytes(b"static void f(void);\nstatic void f(void) {}\n")
            (root / "b.c").write_bytes(b'#include "external.h"\nvoid f(void) {}\n')
            (root / "external.h").write_bytes(b"void f(void);\n")
            units = ["a.c", "b.c"]
            targets = {}
            hits = check_bitfields("clang", root, units, units, load_rule(), module_targets=targets)
            self.assertEqual(targets, {ORDER:2, DATA_ORDER:0, PUBLIC:1, API_HEADER:0, STATIC:2, SIGNATURE:3})
            self.assertCountEqual([(hit["custom"], hit["file"]) for hit in hits],
                                  [("BARR-C 4.3.c", "b.c"), ("BARR-C 6.2.e", "b.c")])


if __name__ == "__main__":
    unittest.main()

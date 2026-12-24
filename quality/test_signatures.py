"""BARR-C 6.2.f: explicit parameters and ordered prototype/definition names."""
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest

from bitfields import check_bitfields, load_rule
from module_checks import SIGNATURE


@unittest.skipUnless(shutil.which("clang"), "Clang required")
class SignatureTests(unittest.TestCase):
    def inspect(self, source, files=None, *, external=None):
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            inputs = {"sample.c":source, **(files or {})}
            for name, text in {**inputs, **(external or {})}.items():
                (work / name).write_bytes(text.encode("utf-8"))
            targets = {}
            units = [name for name in inputs if name.endswith(".c")]
            hits = check_bitfields("clang", work, units, list(inputs), load_rule(), module_targets=targets)
            return targets[SIGNATURE], sorted((h["file"], h["line"]) for h in hits
                                              if h["custom"] == "BARR-C 6.2.f")

    def test_typed_public_internal_and_callback_signatures(self):
        header = """typedef unsigned short word_t;
extern void modbus_port_request_send(const char * const frame, const word_t length);
extern void modbus_user_item_updated(const word_t x);
extern void modbus_user_idle(void);
word_t modbus_get_item(const word_t index);
"""
        source = """#include "modbus_reg_access_slave.h"
static word_t helper(
    const word_t x,
    const word_t a_very_long_parameter_name_that_is_still_valid);
static void idle(/* no arguments */ void);
word_t modbus_get_item (const word_t index) { idle(); return helper(index, 0U); }
static word_t helper (const word_t x, const word_t a_very_long_parameter_name_that_is_still_valid)
{
    return x;
}
static void idle (void) {}
"""
        self.assertEqual(SIGNATURE, "6.2.f")
        self.assertEqual(self.inspect(source, {"modbus_reg_access_slave.h":header}), (9, []))

    def test_callback_parameters_need_types_and_names_but_no_generated_definition(self):
        header = """extern void modbus_user_good(const char * const value);
extern void modbus_user_bad(const char *, unsigned);
extern void modbus_user_missing_type(const value);
extern void modbus_port_request_send(const char * const frame, const unsigned);
extern void modbus_user_idle(void);
"""
        self.assertEqual(self.inspect('#include "hooks.h"\n', {"hooks.h":header}),
                         (5, [("hooks.h", n) for n in (2, 3, 4)]))

    def test_void_is_explicit_even_if_clang_inherits_the_prototype(self):
        source = """static void a(void);
static void b(/* empty */);
static void c(void);
static void c();
static void a () {}
static void b (void) {}
static void c (void) {}
"""
        self.assertEqual(self.inspect(source), (7, [("sample.c", n) for n in (2, 4, 5)]))

    def test_implicit_int_old_style_and_unnamed_definition_parameters(self):
        source = """static int missing_type (x) { return x; }
static int old_style (x) int x; { return x; }
static void missing_name (unsigned) {}
"""
        self.assertEqual(self.inspect(source), (3, [("sample.c", n) for n in (1, 2, 3)]))

    def test_name_changes_and_reordering_are_reported_once_per_definition(self):
        header = """void modbus_set_item(int low, int high);
void modbus_set_pair(int left, int right);
void modbus_set_flag(int);
"""
        source = """#include "modbus_reg_access_slave.h"
static void helper(int first, int second);
void modbus_set_item (int high, int low) {}
void modbus_set_pair (int a, int b) {}
void modbus_set_flag (int flag) {}
static void helper (int first, int changed) {}
"""
        expected = [("modbus_reg_access_slave.h", 3), ("sample.c", 3), ("sample.c", 4), ("sample.c", 6)]
        self.assertEqual(self.inspect(source, {"modbus_reg_access_slave.h":header}), (8, expected))

    def test_all_declarations_are_checked_and_later_conflicts_point_to_the_declaration(self):
        source = """void f(int old_name);
void f(int value);
void f (int value) {}
void g (int value) {}
void g(int other);
"""
        self.assertEqual(self.inspect(source), (5, [("sample.c", 3), ("sample.c", 5)]))

    def test_static_names_do_not_cross_translation_unit_boundaries(self):
        first = "static void helper(int index);\nstatic void helper (int index) {}\n"
        second = "static void helper(int value);\nstatic void helper (int value) {}\n"
        self.assertEqual(self.inspect(first, {"second.c":second}), (4, []))

    def test_shared_and_unincluded_headers_count_once_and_external_code_is_excluded(self):
        files = {"shared.h":"extern void modbus_user_shared(int);\n",
                 "unused.h":"extern void modbus_user_unused();\n",
                 "second.c":'#include "shared.h"\n'}
        source = """#include "shared.h"
#include "external.h"
typedef void (*callback_t)(int);
void (*callback)(int);
"""
        external = {"external.h":"extern void other_library(int);\n"}
        self.assertEqual(self.inspect(source, files, external=external),
                         (2, [("shared.h", 1), ("unused.h", 1)]))


if __name__ == "__main__":
    unittest.main()

"""BARR-C 5.2: generated fixed-width declarations and string types."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from preprocessor import WIDTH_RULES, check_width_types


MAP = "modbus_reg_map_slave.h"
ALIASES = "typedef unsigned char modbus_uint8_t;\ntypedef float modbus_float32_t;\n"


class ScalarWidthTests(unittest.TestCase):
    def inspect(self, code="", header=ALIASES, extra=None):
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            files = {MAP:header, "sample.c":code, **(extra or {})}
            for name, text in files.items():
                (work / name).write_bytes(text.encode("utf-8"))
            targets = {}
            hits = check_width_types(work, list(files), targets)
            self.assertEqual(targets, {key:len(files) for key in ("5.2.a", "5.2.b", "5.2.c")})
            return hits

    def test_generated_scalar_and_string_forms(self):
        self.assertEqual(WIDTH_RULES, ("5.2.a", "5.2.b", "5.2.c"))
        code = """/* unsigned char, int, short, long */
typedef modbus_uint8_t modbus_bool_t;
static char message[16] = "short long char";
int16_t f(modbus_uint8_t status, modbus_float32_t temp, uint32_t count);
void copy(char * const dst, const char * const src);
const char * const view = (const char *)message;
uint16_t stride = sizeof(char);
uint16_t short_name;
int32_t long_name;
"""
        self.assertEqual(self.inspect(code), [])

    def test_variable_width_stdint_types_are_rejected(self):
        for raw in ("int_fast16_t", "uint_least32_t", "intptr_t", "uintmax_t"):
            with self.subTest(raw=raw):
                hit, = self.inspect(f"{raw} value;\n")
                self.assertEqual((hit["custom"], hit["barr_rules"]), ("TYPE-003", ["5.2.a"]))

    def test_native_types_link_existing_findings_without_duplication(self):
        for raw, rules in [
            ("int", ["5.2.a"]), ("uint8_t", ["5.2.a"]),
            ("short", ["5.2.a", "5.2.b"]), ("unsigned long", ["5.2.a", "5.2.b"]),
            ("unsigned char", ["5.2.a", "5.2.c"]), ("signed char", ["5.2.a", "5.2.c"]),
            ("unsigned char *", ["5.2.a", "5.2.c"]),
        ]:
            with self.subTest(raw=raw):
                hits = self.inspect(f"static {raw} value;\n")
                hit, = hits
                self.assertEqual(hit["custom"], "TYPE-003")
                self.assertCountEqual(hit["barr_rules"], rules)
        for code in ("char value;\n", "static const char flag = 1;\n", "int16_t x = (char)1;\n"):
            with self.subTest(code=code):
                hits = self.inspect(code)
                self.assertEqual([h["custom"] for h in hits], ["BARR-C 5.2.c"])

    def test_unsigned_char_alias_is_unique_to_map_header(self):
        alias = "typedef unsigned char modbus_uint8_t;\n"
        for hit_list in [
            self.inspect(alias),
            self.inspect(header=alias * 2),
            self.inspect(header="", extra={"other.h":alias}),
        ]:
            hit, = hit_list
            self.assertEqual(hit["custom"], "TYPE-003")
            self.assertIn("5.2.c", hit["barr_rules"])

        hits = self.inspect("modbus_uint8_t byte;\n", header="")
        hit, = hits
        self.assertEqual((hit["custom"], hit["file"], hit["barr_rules"]), ("TYPE-003", MAP, ["5.2.a"]))


if __name__ == "__main__":
    unittest.main()

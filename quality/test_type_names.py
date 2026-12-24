"""Type names in generated C and public/private header declarations."""
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from bitfields import check_bitfields, load_rule
from type_names import ALIAS, NAME, PREFIX


@unittest.skipUnless(shutil.which("clang"), "Clang required")
class TypeNameTests(unittest.TestCase):
    def inspect(self, c, headers=None):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"sample.c": c, **(headers or {})}
            for name, text in files.items():
                (root / name).write_bytes(text.encode("utf-8"))
            targets = {}
            hits = check_bitfields("clang", root, ["sample.c"], list(files), load_rule(),
                                   type_targets=targets)
            return targets, sorted((hit["custom"], hit["file"], hit["line"]) for hit in hits
                                   if hit["custom"].startswith("BARR-C 5.1."))

    def test_typedefs_and_table(self):
        source = """#include "api.h"
typedef struct { int x; } bit_pack_16_t;
typedef union raw { int y; } raw_t;
typedef enum state { ON, OFF } state_t;
static const struct { int a; } table[] = {{0}};
"""
        self.assertEqual(self.inspect(source, {"api.h": "typedef unsigned char modbus_uint8_t;\n"}),
                         ({NAME:4, ALIAS:4, PREFIX:1}, []))

    def test_public_and_private_headers(self):
        headers = {"api.h":"typedef int modbus_bool_t;\ntypedef int old_t;\n",
                   "modbus_reg_map_slave_internal.h":"typedef int register_type_t;\n",
                   "extra.h":"typedef int MODBUS_BOOL;\n"}
        counts, errors = self.inspect('#include "api.h"\nint n;\n', headers)
        self.assertEqual(counts, {NAME:4, ALIAS:0, PREFIX:3})
        self.assertEqual(errors, [("BARR-C 5.1.a","extra.h",1), ("BARR-C 5.1.c","api.h",2),
                                  ("BARR-C 5.1.c","extra.h",1)])

    def test_missing_typedef_and_bad_names(self):
        source = """struct plan { int x; };
union raw { int y; };
enum state { ENABLED, DISABLED };
typedef int Bad_t;
typedef int missing_suffix;
typedef int _name_t;
"""
        counts, errors = self.inspect(source)
        self.assertEqual(counts, {NAME:3, ALIAS:3, PREFIX:0})
        self.assertEqual(errors, [("BARR-C 5.1.a","sample.c",n) for n in (4,5,6)]
                         + [("BARR-C 5.1.b","sample.c",n) for n in (1,2,3)])

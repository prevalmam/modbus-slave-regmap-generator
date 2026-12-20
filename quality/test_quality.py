"""Tests for the quality runner itself, independent of the state of generated C."""
import json
import shutil
import os
import unittest
import subprocess
import sys
import xml.etree.ElementTree as ET
from tempfile import TemporaryDirectory
from pathlib import Path
from cases import HERE, cases, read
from decisions import api_prefix_evidence, cppcheck_fail_ids, decide
from evaluate import assess, coverage, worst
from engine import check_c89, check_linkage, generate, save
from report import finish
from bitfields import check_bitfields, inspect_tree, load_rule
from enum_lookup import check_enums, load_enum_rule, preprocess, tokens
from side_effects import load_short_circuit_rule
from control_flow import load_break_rule
from octal import check_octal, load_numeric_rule


# Independent regression checks of generated storage offsets, not AST exceptions.
def offset_helper(kind, sizes):
    """Recompute RAM starts from the input, with scalars first and arrays in row order."""
    first = sizes.count(1)
    offset = first
    starts = []
    for size in sizes:
        if size > 1:
            starts.append(f"({offset}U),")
            offset += size
    if len(starts) < 2:
        return None

    lookup = "return starts[slot];"
    if first:
        lookup = f"""uint16_t offset = slot;
            if (slot >= {first}U) {{
                offset = starts[slot - {first}U];
            }}
            return offset;"""
    return f"""static uint16_t ram_offset_{kind}(uint16_t slot)
    {{
        static const uint16_t starts[{len(starts)}] = {{ {' '.join(starts)} }};
        {lookup}
    }}"""


def byte_helpers(project):
    """Require both the byte accessor and every offset function it calls."""
    lengths = {}
    for item in project.get("lengthDefs", []):
        if item["name"] in lengths:
            return None
        lengths[item["name"]] = item["length"]

    groups = {}
    for row in project["registers"]:
        kind = row["type"].lower().removesuffix("_t").replace("float32", "float")
        if kind == "reserved":
            continue
        sizes = groups.setdefault(kind, [])
        if kind == "string":
            continue
        length = row.get("length")
        value = str(lengths.get(length, length))
        if not value.isascii() or not value.isdecimal() or not 1 <= int(value) <= 65535:
            return None
        sizes.append(int(value))

    helpers = []
    operations = []
    unused = []
    for kind in ("uint16", "uint32", "float", "string"):
        label = f"case REG_TYPE_{kind.upper()}:"
        if kind != "string":
            label += f" case REG_TYPE_{kind.upper()}_ARRAY:"
        if kind not in groups:
            unused.append(label)
            continue
        index = "entry->value_index"
        helper = offset_helper(kind, groups[kind])
        if helper:
            helpers.append(helper)
            index = f"ram_offset_{kind}({index})"
        operations.append(f"{label} data = (modbus_uint8_t *)&g_mb_ram_{kind}[{index}]; break;")
    helpers.append(f"""static modbus_uint8_t *modbus_reg_bytes(const reg_table_entry_t *entry)
    {{
        modbus_uint8_t *data = (void *)0;
        switch (entry->type) {{
            {' '.join(operations + unused)}
            case REG_TYPE_RESERVED: break;
            default: break;
        }}
        return data;
    }}""")
    return helpers


def matches_byte_helpers(expanded, project):
    helpers = byte_helpers(project)
    return bool(helpers) and all(expanded.count(tokens(body)) == 1 for body in helpers)


class QualityTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_library_allowlist_rejects_direct_macro_header_and_function_pointer_references(self):
        from library_policy import load_library_policy
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "api.h").write_text(
                '#include <string.h>\n#define COPY memcpy\n'
                'static void bad(char *p) { (void)COPY(p, p + 2, 1); }\n', encoding="utf-8")
            (root / "test.c").write_text(
                '#include "api.h"\n'
                'void check(char *p) {\n'
                '    void *(*copy)(void *, const void *, size_t) = memcpy;\n'
                '    (void)memcpy(p, p + 2, 1);\n'
                '    (void)strlen(p);\n'
                '    (void)"memcpy("; /* strcpy */\n'
                '    bad(p);\n}\n', encoding="utf-8")
            hits = check_bitfields("clang", root, ["test.c"], ["test.c", "api.h"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertCountEqual([(h["file"], h["line"], *decide(h, {}, {}, "")) for h in hits], [
                ("api.h", 3, "FAIL", "LIB-001"),
                ("test.c", 3, "FAIL", "LIB-001"), ("test.c", 3, "FAIL", "MISRA 17.12"),
                ("test.c", 4, "FAIL", "LIB-001"), ("test.c", 5, "FAIL", "LIB-001")])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_library_usage_changes_are_reviewed(self):
        from library_policy import load_library_policy
        policy = load_library_policy()
        self.assertEqual(set(policy["allow"]), {"memmove", "memset"})
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "test.c").write_text(
                '#include <string.h>\n'
                'void set_Name(char *p, char *value, size_t len) {\n'
                '    char temp[16];\n'
                '    (void)memset(temp, 0, sizeof(temp));\n'
                '    (void)memmove(temp, value, len);\n'
                '    (void)memset(temp, 1, sizeof(temp));\n'
                '    (void)memmove(p, value, len);\n'
                '    (void)memcmp(temp, value, len);\n}\n', encoding="utf-8")
            hits = check_bitfields("clang", root, ["test.c"], ["test.c"], load_rule(),
                                   library_policy=policy)
            self.assertCountEqual(
                [(hit["line"], *decide(hit, {}, {}, "")) for hit in hits],
                [(6, "REVIEW", "LIB-001"), (7, "REVIEW", "LIB-001"), (8, "FAIL", "LIB-001")])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_memcmp_former_commit_exception_is_forbidden(self):
        from library_policy import load_library_policy
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "test.c").write_text(
                '#include <string.h>\n'
                'struct field { size_t size; };\n'
                'int commit_write_values(unsigned char *ram, const unsigned char *after_value,\n'
                '                        const struct field *entry) {\n'
                '    return memcmp(ram, after_value, entry->size) != 0;\n}\n',
                encoding="utf-8")
            hits = check_bitfields("clang", root, ["test.c"], ["test.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertEqual([h["line"] for h in hits], [5])
            self.assertEqual(decide(hits[0], {}, {}, ""), ("FAIL", "LIB-001"))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_exit_functions_forbidden_even_with_handwritten_prototypes(self):
        from library_policy import load_library_policy
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(
                "extern void abort(void);\nextern void exit(int);\n"
                "extern void _Exit(int);\nextern void quick_exit(int);\n"
                "extern char *getenv(const char *);\n"
                "void run(void) {\n"
                "    void (*fn)(int) = quick_exit;\n"
                "    (void)getenv(\"PATH\");\n"
                "    _Exit(1);\n    quick_exit(1);\n    exit(1);\n    abort();\n}\n",
                encoding="utf-8")
            def inspect():
                return check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                       library_policy=load_library_policy())
            hits = [hit for hit in inspect() if hit["custom"] == "LIB-001"]
            self.assertEqual([h["line"] for h in hits], [7, 8, 9, 10, 11, 12])
            for hit in hits:
                self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "LIB-001"))
            (root / "probe.c").write_text(
                'void quick_exit_status(void) { /* abort(); */ (void)"exit quick_exit _Exit"; }\n'
                'void run(void) { quick_exit_status(); }\n', encoding="utf-8")
            self.assertEqual(inspect(), [])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_memory_arguments_preserve_types_before_library_conversion(self):
        from library_policy import load_library_policy
        code = """#include <stdint.h>
#include <string.h>
typedef uint8_t Octet;
typedef unsigned char *Bytes;
typedef const void *Opaque;
#define MOVE memmove
void probe(Bytes dst, const Octet *src, signed char *s, char *text, unsigned short *word, Opaque hidden) {
    unsigned char buf[4];
    (void)memmove(dst, src, 1);
    (void)memmove(buf, &src[0], 1);
    (void)memmove(dst, (unsigned char *)word, 1);
    (void)memmove(dst, s, 1);
    (void)memmove(dst, text, 1);
    (void)MOVE(dst, word, 1);
    (void)memmove(dst, hidden, 1);
    (void)memmove((void *)dst, src, 1);
    (void)memmove(dst, (const unsigned char *)hidden, 1);
    (void)memmove(dst, (const unsigned char *)(const void *)src, 1);
    (void)memcpy(dst, word, 1);
    (void)memcmp(dst, s, 1);
}
"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(code, encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertCountEqual(
                [(h["line"], *decide(h, {}, {}, "")) for h in hits if h["custom"] != "LIB-001"],
                [(n, "FAIL", "MISRA 21.15") for n in (12, 13, 14, 19, 20)] +
                [(n, "FAIL", "LIB-002") for n in (15, 16, 17, 18)])
            self.assertEqual([h["line"] for h in hits if h["diagnostic"] == "clang-library-forbidden"],
                             [19, 20])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_memory_type_checks_even_when_call_spelling_is_allowed(self):
        from library_policy import load_library_policy
        code = """#include <string.h>
void get_a_copy(char *dst, const unsigned char *src, size_t len) { (void)memmove(dst, src, len); }
void get_b_copy(char *dst, const void *src, size_t len) { (void)memmove(dst, src, len); }
void get_c_copy(char *dst, const char *src, size_t len) { (void)memmove(dst, src, len); }
"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(code, encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertEqual([(h["line"], *decide(h, {}, {}, "")) for h in hits],
                             [(2, "FAIL", "MISRA 21.15"), (3, "FAIL", "LIB-002")])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_library_unbounded_string_calls_are_forbidden(self):
        from library_policy import load_library_policy
        calls = ["strcat(d, s)", "strchr(s, 65)", "strcmp(d, s)", "strcoll(d, s)", "strcpy(d, s)",
                 "strcspn(d, s)", "strlen(s)", "strpbrk(d, s)", "strrchr(s, 65)", "strspn(d, s)",
                 "strstr(d, s)", "strtok(d, s)"]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            lines = ["#include <string.h>", "void probe(char *d, const char *s) {"]
            lines.extend("    (void)" + call + ";" for call in calls)
            lines.append("}")
            (root / "probe.c").write_text("\n".join(lines) + "\n", encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertCountEqual(
                [(h["line"], h["source"], *decide(h, {}, {}, "")) for h in hits if h["custom"] == "LIB-001"],
                [(i, "(void)" + call + ";", "FAIL", "LIB-001") for i, call in enumerate(calls, 3)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_library_owned_results_forbidden_even_as_read_only(self):
        from library_policy import load_library_policy
        calls = [
            "const struct lconv *lc = localeconv();", 'const char *env = getenv("PATH");',
            'const char *locale = setlocale(LC_ALL, "C");', "const char *err = strerror(0);",
            "const char *asc = asctime(now);", "const char *ct = ctime(t);",
            "const struct tm *utc = gmtime(t);", "const struct tm *local = localtime(t);",
        ]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            lines = ["#include <locale.h>", "#include <stdlib.h>", "#include <string.h>", "#include <time.h>",
                     "void probe(const struct tm *now, const time_t *t) {"]
            (root / "probe.c").write_text("\n".join(lines + calls + ["}"]) + "\n", encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertCountEqual(
                [(h["line"], h["source"], *decide(h, {}, {}, "")) for h in hits if h["custom"] == "LIB-001"],
                [(i, call, "FAIL", "LIB-001") for i, call in enumerate(calls, len(lines) + 1)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_explicit_zero_length_forbidden(self):
        from library_policy import load_library_policy
        source = """#include <string.h>
#define EMPTY (0U)
void probe(char *d, const char *s) {
    (void)memmove(d, s, 0U);
    (void)memset(d, 42, (size_t)0);
    (void)memmove(d, s, EMPTY);
    (void)memset(d, 0, 1);
    (void)memmove(d, s, sizeof(*s));
}
"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(source, encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertEqual([(h["line"], *decide(h, {}, {}, "")) for h in hits if h["custom"] == "LIB-003"],
                             [(n, "FAIL", "LIB-003") for n in (4, 5, 6)])

    def test_string_copy_requires_matching_nonzero_guard(self):
        from enum_lookup import tokens
        from generator_checks import check_string_copies, rules
        code = """int16_t get_name_copy(char *dst, uint16_t dst_size) {
    const uint16_t len = modbus_string_field_length(src, 12U);
    if (len > 0U) { (void)memmove(dst, src, len); }
    return 1;
}
int16_t set_name(const char *value) {
    const uint16_t len = slave_string_length_limited(value, 13U);
    if (len > 0U) { (void)memmove(temp, value, len); }
    (void)memmove(ram, temp, sizeof(temp));
    return 1;
}
"""
        project = {"registers": [{"type": "string", "name": "name"}]}
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "modbus_slave.c"
            def check(text):
                path.write_text(text, encoding="utf-8")
                return check_string_copies(path, project, tokens(text), rules()["GEN-004"])
            self.assertEqual(check(code), ([], 2))
            for args in ("dst, src", "temp, value"):
                copy = f"(void)memmove({args}, len);"
                guarded = "if (len > 0U) { " + copy + " }"
                for bad in (copy, guarded.replace("len >", "len >="), guarded + " " + copy,
                            "if (len > 0U) { } " + copy, ""):
                    hits, count = check(code.replace(guarded, bad))
                    self.assertEqual(count, 2)
                    self.assertEqual([decide(h, {}, {}, "") for h in hits], [("FAIL", "GEN-004")], bad)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_system_forbidden_including_queries_macros_and_pointer_bindings(self):
        from library_policy import load_library_policy
        source = """#include <stdlib.h>
#define RUN(x) system(x)
void probe(const char *cmd) {
    int (*fn)(const char *) = system;
    (void)system(cmd);
    (void)system(NULL);
    (void)RUN(cmd);
}
"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(source, encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertCountEqual([(h["line"], *decide(h, {}, {}, "")) for h in hits if h["custom"] == "LIB-001"],
                                  [(n, "FAIL", "LIB-001") for n in (4, 5, 6, 7)])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_rand_and_srand_forbidden_even_through_aliases(self):
        from library_policy import load_library_policy
        source = """#include <stdlib.h>
#define NEXT rand
#define SEED(x) srand(x)
void probe(unsigned int value) {
    int (*next_value)(void) = rand;
    void (*seed_value)(unsigned int) = srand;
    (void)rand();
    srand(value);
    (void)NEXT();
    SEED(value);
}
"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(source, encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertCountEqual([(h["line"], *decide(h, {}, {}, "")) for h in hits if h["custom"] == "LIB-001"],
                                  [(n, "FAIL", "LIB-001") for n in range(5, 11)])

    def test_same_name_random_macros_rejected_before_expansion(self):
        from identifiers import check_names
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "probe.c"
            definitions = "#define rand() (12)\n#define srand(x) ((void)(x))\n"
            for calls in ("", "void probe(void) { srand(0U); (void)rand(); }\n"):
                path.write_text(definitions + calls, encoding="utf-8")
                hits = check_names(root, [path.name], {"registers": [], "lengthDefs": []})
                self.assertEqual([(h["line"], *decide(h, {}, {}, "")) for h in hits],
                                 [(1, "FAIL", "NAME-002"), (2, "FAIL", "NAME-002")])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_discarded_result_allowlist(self):
        from side_effects import load_return_rule
        from engine import merge_discarded
        code = """#include <string.h>
void touch(void);
int fetch(void);
int modbus_append_crc(char *frame, int length);
int probe(char *data, int (*cb)(void), void (*notify)(void)) {
    int rc = fetch();
    touch();
    notify();
    (void)memmove(data, data + 1, 2U);
    (void)memset(data, 0, 3U);
    (void)modbus_append_crc(data, 2);
    if (fetch() == 0) rc = cb();
    fetch();
    (void)fetch();
    cb();
    (void)(*cb)();
    memmove(data, data + 1, 2U);
    memset(data, 0, 3U);
    modbus_append_crc(data, 2);
    if (rc) fetch();
    for (fetch(); fetch(); fetch()) { break; }
    (void)(short)fetch();
    return fetch();
}
"""
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "test.c").write_text(code, encoding="utf-8")
            hits = check_bitfields("clang", work, ["test.c"], ["test.c"], load_rule(),
                                   return_rule=load_return_rule())
            found = [h for h in hits if h["custom"] == "RETURN-001"]
            self.assertCountEqual([h["line"] for h in found], [13, 14, 15, 16, 17, 18, 19, 20, 21, 21, 22])
            self.assertTrue(all(decide(h, {}, {}, "") == ("FAIL", "RETURN-001") for h in found))
            duplicate = dict(diagnostic="misra-c2012-17.7", file="test.c", line=13, column=10,
                             source="    fetch(); touch();")
            self.assertTrue(merge_discarded(found, duplicate))
            self.assertFalse(merge_discarded(found, dict(duplicate, column=19)))
            rule = load_return_rule()
            rule["allow_void_cast"]["memmove"] = ""
            save(work / "bad.json", rule)
            with self.assertRaises(ValueError):
                load_return_rule(work / "bad.json")

    def test_scalar_width_policy(self):
        from preprocessor import check_width_types, WIDTH_POLICY
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            header = WIDTH_POLICY["header"]
            files = [header, "slave.c"]
            declarations = "typedef unsigned char modbus_uint8_t;\ntypedef float modbus_float32_t;\n"
            (work / header).write_text(declarations, encoding="utf-8")
            source = work / "slave.c"
            source.write_text('/* float */ char word[] = "int";\n'
                              'typedef modbus_uint8_t MB_BOOL;\n'
                              'int16_t f(modbus_uint8_t x, modbus_float32_t y, uint32_t z);\n',
                              encoding="utf-8")
            self.assertEqual(check_width_types(work, files), [])
            for raw in ("int", "uint8_t", "unsigned char", "float", "long", "signed", "double", "short"):
                source.write_text(f"static {raw} unexpected;\n", encoding="utf-8")
                issue, = check_width_types(work, files)
                self.assertEqual(decide(issue, {}, {}, ""), ("FAIL", "TYPE-003"))
            source.write_text(declarations, encoding="utf-8")
            self.assertEqual(len(check_width_types(work, files)), 2)
            source.write_text("int16_t x;\n", encoding="utf-8")
            (work / header).write_text(declarations.replace("float ", "double "), encoding="utf-8")
            self.assertTrue(check_width_types(work, files))

    def test_similar_names_are_reviewed_across_scopes_and_files(self):
        from identifiers import check_similar_names, similarity_key
        self.assertEqual(similarity_key("RN_OiLsZhB"), "m01152n8")
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "first.c").write_text(
                "int get(void) { int Port_A; return Port_A; }\n"
                "void set(void) { int portA; }\n"
                'const char *s = "OtherName"; /* O_therName */\n'
                "int OtherName;\n#include <Other_Name.h>\n"
                "int A1; int b1; /* B_1 */\n", encoding="utf-8")
            (folder / "second.h").write_text(
                "#define PORTA (1U)\n#define a_\\\nI (2U)\n", encoding="utf-8")
            hits = check_similar_names(folder, ["second.h", "first.c"])
            self.assertEqual([decide(h, {}, {}, "") for h in hits], [("REVIEW", "NAME-004")] * 2)
            groups = {h["normalized"]:h for h in hits}
            self.assertEqual([(i["name"], i["file"], i["line"]) for i in groups["p0rta"]["identifiers"]],
                             [("Port_A", "first.c", 1), ("portA", "first.c", 2), ("PORTA", "second.h", 1)])
            self.assertEqual([i["name"] for i in groups["a1"]["identifiers"]], ["A1", "a_I"])
            self.assertIn("second.h:1:9", groups["p0rta"]["message"])

    def test_similar_names_ignore_same_spelling_numbers_literals_and_includes(self):
        from identifiers import check_similar_names
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "ok.c").write_text(
                '#include "p_1.h"\nint P1; int xFFU; int xFF_Unique;\n'
                "int A; int x = 0xffU; int f(int P1) { return P1; }\n"
                "char c = 'a'; /* p_1 */\n"
                'const char *text = "p_1";\n', encoding="utf-8")
            self.assertEqual(check_similar_names(folder, ["ok.c"]), [])

    def test_name_typedef_collision_before_clang(self):
        from identifiers import check_names
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "types.h"
            path.write_text("typedef enum\n{\n    ONE\n} size_t;\n"
                            "typedef enum\n{\n    TWO\n} motor_t;\n", encoding="utf-8")
            hits = check_names(root, [path.name], {"registers": [], "lengthDefs": []})
            self.assertEqual([(h["custom"], h["line"]) for h in hits], [("NAME-002", 4)])

    def test_name_macros_and_length_references(self):
        from identifiers import check_names
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "modbus_slave.c"
            header = root / "modbus_reg_map_slave.h"
            project = {"lengthDefs":[{"name":"N"}, {"name":"UNUSED"}], "registers":[{"length":"N"}]}
            header.write_text("#define N (12U)\n", encoding="utf-8")
            source.write_text(
                '/* N */ const char *text = "N"; int UNUSED;\n'
                'static const reg_table_entry_t g_reg_table_slave[1] = {\n'
                '    sizeof(char) * N,\n};\n', encoding="utf-8")
            files = [source.name, header.name]
            self.assertEqual(check_names(root, files, project), [])
            source.write_text("void f(int N) { }\n", encoding="utf-8")
            header.write_text("#define N (12U)\n#define _example (2U)\n#define memmove (3U)\n"
                              "#define UINT16_MAX (4U)\n#define int (1U)\n", encoding="utf-8")
            hits = check_names(root, files, project)
            self.assertEqual([h["custom"] for h in hits], ["NAME-001", "NAME-002", "NAME-002", "NAME-002", "NAME-003"])
            self.assertTrue(all(decide(h, {}, {}, "")[0] == "FAIL" for h in hits))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_name_declarations_exclude_standard_headers_and_references(self):
        from library_policy import load_library_policy
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(
                '#include <stdint.h>\n'
                'typedef enum { TEST } size_t;\n'
                'static int _value;\n'
                'void get_size(uint16_t value) { int _bad = value; }\n', encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule(),
                                   library_policy=load_library_policy())
            self.assertEqual([(h["custom"], h["line"]) for h in hits],
                             [("NAME-002", 2), ("NAME-001", 3), ("NAME-001", 4)])

    def control_hits(self, code):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text(code, encoding="utf-8")
            return check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule())

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_for_writes_use_declaration_identity(self):
        code = """typedef unsigned char uint8_t;
typedef int state_t;
int test(int n) {
    int i;
    int j;
    uint8_t ready = 1U;
    state_t active = 1;
    for (i = 0; i < n; ++i) {
        ++i;
        i--;
        (i) = 0;
        i += 2;
        if ((i -= 1) > 0) { j = i; }
        { int i = 0; i++; }
        for (j = 0; j < n; j++) { j = 3; }
    }
    for (i = 0; (i < n) && (ready != 0U); ++i) { ready = 0U; }
    for (i = 0; (i < n) && (active != 0); ++i) { active = 0; }
    while ((i < n) && (ready != 0U)) { ready = 0U; ++i; }
    return i;
}
"""
        hits = [h for h in self.control_hits(code) if h["custom"] == "MISRA 14.2"]
        self.assertEqual(sorted(h["line"] for h in hits), [9, 10, 11, 12, 13, 15, 17, 18])
        for hit in hits:
            status = "REVIEW" if hit["line"] == 18 else "FAIL"
            self.assertEqual(decide(hit, {}, {}, ""), (status, "MISRA 14.2"))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_break_target_uses_innermost_loop_or_switch(self):
        code = """#define EXIT_LOOP() break
int run(int n) {
    int i;
    for (i = 0; i < n; ++i) { if (i > 1) { break; } }
    while (n > 0) {
        switch (n) { case 1: break; default: if (n != 0) { break; } }
        if (n == 2) { EXIT_LOOP(); }
        n--;
    }
    do { if (n == 0) { break; } } while (n > 0);
    switch (n) {
        case 2: while (n > 1) { if (n == 2) { break; } } break;
        case 3: for (;;) { break; } break;
        case 4: do { break; } while (0); break;
        default: EXIT_LOOP();
    }
    return n;
}
"""
        hits = self.control_hits(code)
        self.assertEqual([(h["custom"], h["line"]) for h in hits if h["custom"] != "FLOW-007"],
                         [("MISRA 16.3", 6)])
        hits = [h for h in hits if h["custom"] == "FLOW-007"]
        self.assertEqual(sorted(h["line"] for h in hits), [4, 7, 10, 12, 13, 14])
        for hit in hits:
            self.assertEqual(hit["diagnostic"], "clang-loop-break")
            self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "FLOW-007"))
        self.assertEqual(self.control_hits(
            "void run(int n) { while (n > 0) { switch (n) { case 1: --n; break; "
            "default: switch (n) { default: --n; break; } break; } } }"), [])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_switch_clauses_must_end_with_unconditional_break(self):
        code = """#define FINISH() break
int run(int x) {
    switch (x) {
    case 0: x++; /* fallthrough */
    case 1: case 2: { x++; { FINISH(); } }
    case 3: if (x > 0) { break; }
    case 4: { x++; } break;
    case 5: switch (x) { case 6: break; default: break; }
    case 6: while (x > 0) { break; }
    case 7: ;
    case 8: { x++; /* @no_action */ }
    case 9: x++; x--; break;
    default: x = 0;
    }
    return x;
}
"""
        hits = [h for h in self.control_hits(code) if h["custom"] == "MISRA 16.3"]
        self.assertEqual([h["line"] for h in hits], [4, 6, 8, 9, 10, 11, 13])
        for hit in hits:
            self.assertEqual(hit["diagnostic"], "clang-switch-break")
            self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "MISRA 16.3"))

    def test_cppcheck_switch_clauses(self):
        cppcheck = os.getenv("CPPCHECK") or shutil.which("cppcheck")
        platform = HERE / "rules" / "platform.xml"
        if not cppcheck or not platform.is_file():
            self.skipTest("Cppcheck and rules/platform.xml required")
        code = """int pre(int x) { switch(x) { x=0; case 1: x=1; break; default: x=2; break; } return x; }
int nested(int x) { switch(x) { case 1: if(x>0){ case 2: x=3; break; } break; default: x=2; break; } return x; }
int fall(int x) { switch(x) { case 1: x=2; case 2: x=3; break; default: x=0; break; } return x; }
int mid(int x) { switch(x) { case 1: x=3; break; default: x=0; break; case 2: x=1; break; } return x; }
int boolean(int x) { switch(x>0) { case 1: x=3; break; default: x=0; break; } return x; }
int group(int x) { switch(x) { case 1: case 2: x=3; break; default: x=0; break; } return x; }
int first(int x) { switch(x) { default: x=0; break; case 1: x=3; break; } return x; }
"""
        with TemporaryDirectory() as tmp:
            (Path(tmp) / "probe.c").write_text(code, encoding="utf-8")
            proc = subprocess.run([cppcheck, "--std=c89", "--platform=" + str(platform),
                                   "--enable=style,information", "--addon=misra",
                                   "--addon-python=" + sys.executable, "--xml", "--xml-version=2",
                                   "probe.c"], cwd=tmp, capture_output=True, timeout=120, check=True)
        detected = {(err.get("id"), int(err.find("location").get("line")))
                    for err in ET.fromstring(proc.stderr).findall("./errors/error")
                    if err.get("id").startswith("misra-c2012-16.")}
        for line, rule in enumerate(("16.1", "16.2", "16.3", "16.5", "16.7"), 1):
            diagnostic = "misra-c2012-" + rule
            self.assertIn((diagnostic, line), detected)
            hit = dict(diagnostic=diagnostic, line=line, source=code.splitlines()[line - 1])
            self.assertEqual(decide(hit, {}, {}, "")[0], "FAIL")
        self.assertFalse(any(line in (6, 7) for _, line in detected))

    def test_flow_007_cannot_be_downgraded(self):
        self.assertEqual(load_break_rule()["id"], "FLOW-007")
        with TemporaryDirectory() as tmp:
            invalid = Path(tmp) / "break.json"
            save(invalid, dict(load_break_rule(), severity="warning"))
            with self.assertRaises(ValueError):
                load_break_rule(invalid)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_constant_and_non_boolean_conditions(self):
        code = """#define NEVER 0
int test(int n) {
    int i;
    if (NEVER) { n++; }
    if (3 > 2) { n++; }
    for (i = n; i; --i) { n++; }
    for (i = n; i != 0; --i) { n++; }
    if (n) { n++; }
    while (n) { --n; }
    do { n--; } while (n);
    for (;;) { return n; }
    while (1) { return n; }
    do { n++; } while (0);
    return n;
}
"""
        hits = self.control_hits(code)
        self.assertEqual([(h["line"], h["custom"]) for h in hits],
                         [(4, "MISRA 14.3"), (5, "MISRA 14.3")] +
                         [(i, "MISRA 14.4") for i in (6, 8, 9, 10)])
        for hit in hits:
            self.assertEqual(decide(hit, {}, {}, "")[0], "FAIL")

    def test_cppcheck_float_counter_and_inferred_conditions(self):
        cppcheck = os.getenv("CPPCHECK") or shutil.which("cppcheck")
        platform = HERE / "rules" / "platform.xml"
        if not cppcheck or not platform.is_file():
            self.skipTest("Cppcheck and rules/platform.xml required")
        code = """void bad(void) { float f; for (f = 0.0F; f < 3.0F; ++f) {} }
void ok(void) { int i; for (i = 0; i < 3; ++i) {} }
int maybe(int i) { int x = 1; if (x == 1) { i++; } return i; }
"""
        with TemporaryDirectory() as tmp:
            (Path(tmp) / "probe.c").write_text(code, encoding="utf-8")
            proc = subprocess.run([cppcheck, "--std=c89", "--platform=" + str(platform),
                                   "--enable=style,information", "--addon=misra",
                                   "--addon-python=" + sys.executable, "--xml", "--xml-version=2",
                                   "probe.c"], cwd=tmp, capture_output=True, timeout=120, check=True)
            errors = ET.fromstring(proc.stderr).findall("./errors/error")
            expected = {"misra-c2012-14.1": (1, "FAIL"), "knownConditionTrueFalse": (3, "REVIEW")}
            detected = [(e.get("id"), int(e.find("location").get("line"))) for e in errors
                        if e.get("id") in expected]
            self.assertCountEqual(detected, [(k, v[0]) for k, v in expected.items()])
            for diagnostic, line in detected:
                hit = dict(diagnostic=diagnostic, line=line, source=code.splitlines()[line - 1])
                self.assertEqual(decide(hit, {}, {}, "")[0], expected[diagnostic][1])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_assignment_result_is_not_a_statement(self):
        lines = [
            'extern int f(int);', '#define SET(a,b) ((a) = (b))',
            'int run(int x, int y) {', '    int i = 1;', '    x = y;', '    x += 2;',
            '    for (i = 0; i < x; i += 1) { x = i; }',
            '    if (x != 0) x = 0; else y = 0;', '    x = (y = 0);',
            '    x = f(y += 1);', '    if (SET(y,x)) { x = 0; }',
            '    while ((x -= 1) > y) { y++; }',
            '    for (x = 0; x = f(y); y++) { y = x; }',
            '    return x = y;', '}']
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text("\n".join(lines), encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule())
            self.assertCountEqual([(h["line"], h["diagnostic"]) for h in hits],
                                  [(i, "clang-assignment-value") for i in range(9, 15)] + [
                                      (7, "clang-for-condition-write"),
                                      (11, "clang-non-boolean-condition"),
                                      (13, "clang-for-counter-write"),
                                      (13, "clang-non-boolean-condition")])
            for hit in hits:
                self.assertEqual(decide(hit, {}, {}, "")[0], "FAIL")
                if hit["diagnostic"] == "clang-assignment-value":
                    self.assertEqual(hit["custom"], "MISRA 13.4")

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_new_short_circuit_calls(self):
        lines = [
            'extern int f(int);', '#define CALL(x) f(x)', 'int run(int x, int (*p)(int)) {',
            '    if (f(x) && x) { x = f(x); }', '    x = f(x) | f(x);',
            '    if (x && CALL(x)) { x++; }', '    x = x || p(x);',
            '    return x && (f(x) || f(f(x)));', '}']
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "probe.c").write_text("\n".join(lines), encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c"], load_rule())
            self.assertEqual(sorted(h["line"] for h in hits), [6, 7, 8, 8, 8])
            for hit in hits:
                self.assertEqual(hit["diagnostic"], "clang-short-circuit-call")
                self.assertEqual(hit["severity"], "error")
                self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "FLOW-008"))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_flow_008_has_no_exemptions_for_pure_calls_or_former_helpers(self):
        lines = [
            "static int pure(int n) { return n > 0; }",
            "int run(int a, int b) {",
            "    int x = a && (pure(b) > 0);",
            "    if (pure(a) && b) { x = pure(b); }",
            "    while (a || (b ? pure(x) : 0)) { --a; }",
            "    if (a && (b || pure(x))) { ++x; }",
            "    return (pure(a) & pure(b)) || (a > pure(x));",
            "}"]
        hits = [h for h in self.control_hits("\n".join(lines)) if h["custom"] == "FLOW-008"]
        self.assertEqual(sorted(h["line"] for h in hits), [3, 5, 6, 7])
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(s for s in cases(self.matrix, "full") if s["id"] == "sample")
            generate([spec], root)
            folder = root / "sample"
            name = "modbus_slave.c"
            source = (folder / name).read_text(encoding="utf-8")

            def inspect(code):
                (folder / name).write_text(code, encoding="utf-8")
                return check_bitfields("clang", folder, [name], [name], load_rule())

            self.assertEqual(inspect(source), [])
            old = source.replace("if (nvm_entry_is_valid(entry) != 0U) {\n"
                                 "            if (modbus_reg_bytes(entry) == (void *)0) {\n"
                                 "                ready = 0U;\n            }",
                                 "if ((nvm_entry_is_valid(entry) != 0U) &&\n"
                                 "            (modbus_reg_bytes(entry) == (void *)0)) {\n"
                                 "            ready = 0U;")
            hits = inspect(old)
            self.assertEqual([h["custom"] for h in hits], ["FLOW-008"])

    def test_flow_008_cannot_be_downgraded(self):
        self.assertEqual(load_short_circuit_rule()["id"], "FLOW-008")
        with TemporaryDirectory() as tmp:
            invalid = Path(tmp) / "invalid.json"
            for change in (dict(severity="warning"), dict(allow_deviation=True)):
                save(invalid, dict(load_short_circuit_rule(), **change))
                with self.assertRaises(ValueError):
                    load_short_circuit_rule(invalid)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_nvm_array_offsets_must_match_input_and_stay_read_only(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "mix-00000")
            generate([spec], root)
            folder = root / spec["id"]
            unit = "modbus_slave.c"
            source = (folder / unit).read_text(encoding="utf-8")
            project = read(folder / "input.json")

            def reviews(code, inputs):
                (folder / unit).write_text(code, encoding="utf-8")
                return int(not matches_byte_helpers(preprocess("clang", folder, unit), inputs))

            self.assertEqual(reviews(source, project), 0)
            for old, new in [
                ("return offset;", "g_mb_ram_uint16[0] = 0U; return offset;"),
                ("MB_I2_Field2,", "MB_I1_Field1,"),
                ("MB_I5_Field5,", "MB_I4_Field4,"),
                ("MB_I8_Field8,", "MB_I7_Field7,"),
                ("slot >= 1U", "slot > 1U"),
                ("starts[slot - 1U]", "starts[slot]"),
                ("ram_offset_float(entry->value_index)", "entry->value_index"),
            ]:
                with self.subTest(change=new):
                    self.assertIn(old, source)
                    self.assertEqual(reviews(source.replace(old, new, 1), project), 1)
            # With the same C, changing the first array length moves the next start.
            project["registers"][1]["length"] = "NAME_LEN"
            self.assertEqual(reviews(source, project), 1)
            project["lengthDefs"] = []
            self.assertEqual(reviews(source, project), 1)

    def test_nvm_arrays_without_scalars_use_prefix_sums_from_named_lengths(self):
        project = {"registers": [{"type": "uint16_t", "length": n} for n in ("SPAN", "4", "2")],
                   "lengthDefs": [{"name": "SPAN", "length": "3"}]}
        code = """
        static uint16_t ram_offset_uint16(uint16_t slot) {
            static const uint16_t starts[3] = { (0U), (3U), (7U), };
            return starts[slot];
        }
        static modbus_uint8_t *modbus_reg_bytes(const reg_table_entry_t *entry) {
            modbus_uint8_t *data = (void *)0;
            switch (entry->type) {
                case REG_TYPE_UINT16: case REG_TYPE_UINT16_ARRAY:
                    data = (modbus_uint8_t *)&g_mb_ram_uint16[ram_offset_uint16(entry->value_index)];
                    break;
                case REG_TYPE_UINT32: case REG_TYPE_UINT32_ARRAY:
                case REG_TYPE_FLOAT: case REG_TYPE_FLOAT_ARRAY:
                case REG_TYPE_STRING: case REG_TYPE_RESERVED: break;
                default: break;
            }
            return data;
        }
        """
        def recognized(text):
            return matches_byte_helpers(tokens(text), project)

        self.assertTrue(recognized(code))
        self.assertFalse(recognized(code.replace("(7U)", "(6U)")))
        self.assertFalse(recognized(code.replace("return starts", "notify(); return starts")))
        project["lengthDefs"][0]["length"] = "2"
        self.assertFalse(recognized(code))

    def test_cppcheck_side_effects(self):
        cppcheck = os.getenv("CPPCHECK") or shutil.which("cppcheck")
        platform = HERE / "rules" / "platform.xml"
        if not cppcheck or not platform.is_file():
            self.skipTest("Cppcheck and rules/platform.xml required")
        code = """int init(int i) { int a[2] = {i++, 0}; return a[0]; }
int order(int i) { return i++ + i; }
int size(int i) { return (int)sizeof(i++); }
int inc(int i, int j) { return (i && j++); }
int ok(int i) { int a[2] = {1, 0}; return a[0] + i + (int)sizeof(i); }
"""
        with TemporaryDirectory() as tmp:
            (Path(tmp) / "probe.c").write_text(code, encoding="utf-8")
            proc = subprocess.run([cppcheck, "--std=c89", "--platform=" + str(platform),
                                   "--enable=style,information", "--addon=misra",
                                   "--addon-python=" + sys.executable, "--xml", "--xml-version=2",
                                   "probe.c"], cwd=tmp, capture_output=True, timeout=120, check=True)
            errors = ET.fromstring(proc.stderr).findall("./errors/error")
            expected = {"misra-c2012-13.1": 1, "unknownEvaluationOrder": 2,
                        "misra-c2012-13.6": 3, "misra-c2012-13.5": 4}
            detected = [(e.get("id"), int(e.find("location").get("line")))
                        for e in errors if e.get("id") in expected]
            self.assertCountEqual(detected, expected.items())
            for diagnostic, line in detected:
                hit = dict(diagnostic=diagnostic, line=line, source=code.splitlines()[line - 1])
                self.assertEqual(decide(hit, {}, {}, "")[0], "FAIL")

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_comma_operator_only(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "api.h").write_text(
                "extern int f(int, int);\n#define SEQ(a,b) ((a),(b))\n", encoding="utf-8")
            lines = [
                '#include "api.h"', 'int run(int x, int y) {',
                '    int a = 1, b = 2;', '    int v[2] = {a, b};',
                '    x = f(v[0], v[1]);', '    x = (f(a,b), y);',
                '    for (a = 0; a < x; a++, b++) {}',
                '    if (x != 0) return SEQ(f(x,y), 7);',
                '    return ((void)f(a, b), 5);', '}']
            (root / "probe.c").write_text("\n".join(lines) + "\n", encoding="utf-8")
            hits = check_bitfields("clang", root, ["probe.c"], ["probe.c", "api.h"], load_rule())
            self.assertEqual([(h["file"], h["line"]) for h in hits],
                             [("probe.c", i) for i in (6, 7, 8, 9)])
            for hit in hits:
                self.assertEqual(hit["diagnostic"], "clang-comma-operator")
                self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "MISRA 12.3"))

    def test_unsigned_constant_wrap_on_target(self):
        cppcheck = os.getenv("CPPCHECK") or shutil.which("cppcheck")
        platform = HERE / "rules" / "platform.xml"
        if not cppcheck or not platform.is_file():
            self.skipTest("Cppcheck and rules/platform.xml required")
        sizes = ET.parse(platform).getroot().find("sizeof")
        self.assertEqual((sizes.findtext("int"), sizes.findtext("long")), ("2", "4"))
        expressions = ["65535U + 1U", "0U - 1U", "256U * 256U", "4294967295UL + 1UL",
                       "65534U + 1U", "1U - 1U", "255U * 257U", "65535UL + 1UL"]
        with TemporaryDirectory() as tmp:
            (Path(tmp) / "probe.c").write_text("".join(
                f"unsigned long test_{i}(void) {{ return {expr}; }}\n"
                for i, expr in enumerate(expressions)), encoding="utf-8")
            proc = subprocess.run([cppcheck, "--std=c89", "--platform=" + str(platform),
                                   "--enable=style,information", "--addon=misra",
                                   "--addon-python=" + sys.executable, "--xml", "--xml-version=2",
                                   "probe.c"], cwd=tmp, capture_output=True, timeout=120, check=True)
            errors = ET.fromstring(proc.stderr).findall("./errors/error")
            hits = [e for e in errors if e.get("id") == "misra-c2012-12.4"]
            self.assertEqual(sorted(int(e.find("location").get("line")) for e in hits), [1, 2, 3, 4])
            hit = dict(diagnostic="misra-c2012-12.4", line=1, source=expressions[0])
            self.assertEqual(decide(hit, {}, {}, "")[0], "FAIL")

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_sizeof_array_argument(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "array.c"
            for param, expr, valid in [("a[12]", "sizeof(a)", False), ("a[]", "sizeof a", False),
                                       ("a[12]", "sizeof(a[0])", True), ("a[]", "sizeof(local)", True)]:
                with self.subTest(param=param, expr=expr):
                    path.write_text(f"unsigned size(unsigned char {param}) {{\n"
                                    f"    unsigned char local[12]; return {expr};\n}}\n", encoding="utf-8")
                    proc = check_c89("clang", root, [path.name])
                    self.assertEqual(proc.returncode == 0, valid)
                    if not valid:
                        self.assertIn(b"sizeof-array-argument", proc.stderr)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_pointer_qualifiers(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "sample.c"
            for qualifier in ("volatile", "const"):
                for preserve in (True, False):
                    dest = qualifier + " " if preserve else ""
                    path.write_text(f"{dest}int *f({qualifier} int *p) {{ return ({dest}int *)p; }}\n",
                                    encoding="utf-8")
                    proc = check_c89("clang", root, [path.name])
                    self.assertEqual(proc.returncode == 0, preserve)
                    if not preserve:
                        self.assertIn(b"cast-qual", proc.stderr)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_null_pointer_constants(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "outside.h").write_text("extern int *external(void);\nint *outside = 0;\n",
                                            encoding="utf-8")
            (root / "api.h").write_text("int *v = 0;\n", encoding="utf-8")
            source = [
                '#include "outside.h"', '#include "api.h"', '#define NULL 0', '#define ZERO 0',
                'int *array[2] = {0};', 'struct one {int *p;};', 'struct one ok = {0};',
                'struct pair {int *p; int n;};', 'struct pair bad = {0};',
                'int *s = {0};', 'int *t = (NULL);', 'int *u = NULL + 0;',
                'void accept(int *p);', 'int *f(int *p) {', '    int n = 0;',
                '    if (0 == p) p = (void *)0;', '    if (p != 0U) p = (NULL);',
                '    if (n == 0) accept(0);', '    if (p == (NULL)) accept((void *)0);',
                '    p = ZERO;', '    p = (int *)0;', '    if (p == NULL) return 0;',
                '    return (void *)0;', '}']
            (root / "sample.c").write_text("\n".join(source) + "\n", encoding="utf-8")
            hits = check_bitfields("clang", root, ["sample.c"], ["sample.c", "api.h"], load_rule())
            self.assertEqual([(h["file"], h["line"]) for h in hits],
                             [("api.h", 1)] + [("sample.c", n) for n in (9, 10, 12, 16, 17, 18, 20, 21, 22)])
            for h in hits:
                self.assertEqual(h["diagnostic"], "clang-integer-null")
                self.assertEqual(decide(h, {}, {}, "")[0], "FAIL")

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_type_002_verifies_both_directions_and_rejects_casts(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "sample")
            generate([spec], root)
            folder = root / spec["id"]
            name = "modbus_slave.c"
            source = (folder / name).read_text(encoding="utf-8")
            header = folder / "modbus_reg_enums_slave.h"
            declarations = header.read_text(encoding="utf-8")
            project = read(folder / "input.json")
            rules = {r["rule"]: r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}

            def verify():
                return check_enums("clang", folder, name, project, load_enum_rule())

            with self.assertRaises(ValueError):
                load_enum_rule(HERE / "type_rule.json")
            issues, checked = verify()
            self.assertEqual(issues, [])
            self.assertEqual(len(checked), 1)
            typ = checked["modbus_operation_request"]
            self.assertNotIn("10.5", rules)
            hit = dict(diagnostic="misra-c2012-10.5", file=name, line=1,
                       source=f"*out_value = ({typ})index;", verified_enum=typ)
            self.assertEqual(decide(hit, {}, rules, "")[0], "FAIL")

            def reject():
                issues, checked = verify()
                self.assertFalse(checked)
                self.assertTrue(issues)
                for violation in issues:
                    self.assertEqual(decide(violation, {}, rules, ""), ("FAIL", "GEN-001"))

            table = "s_modbus_operation_request_register_values"
            forward = f"*out_value = {table}[index].value"
            reverse = f"*out_raw = {table}[index].raw"
            for change in [
                source.replace(forward, f"*out_value = ({typ})index", 1),
                source.replace(forward, f"*out_value = ({typ})raw", 1),
                source.replace(reverse, "*out_raw = (uint16_t)value", 1),
                source.replace("if (out_value != (void *)0)", "if (1)", 1),
                source.replace("if (out_raw != (void *)0)", "if (1)", 1),
                source.replace("if (index < count)", "if (index <= count)", 1),
                source.replace("while ((index < count) &&", "while ((index <= count) &&", 1),
                source.replace(".value != value", ".value == value", 1),
                source.replace("1U, MODBUS_OPERATION_REQUEST_START", "0U, MODBUS_OPERATION_REQUEST_START", 1),
                source.replace("1U, MODBUS_OPERATION_REQUEST_START", "1U, MODBUS_OPERATION_REQUEST_STOP", 1),
                source.replace(reverse, reverse + "; result = 0", 1),
                source.replace("if (index < count)", "*out_value = MODBUS_OPERATION_REQUEST_NONE;\n"
                               "        if (index < count)", 1),
                source + f"\ntypedef {typ} alias_t;\n#define EXTRA(v) ((alias_t)(v))\n"
                         "alias_t unsafe(uint16_t raw) { return EXTRA(raw); }\n",
            ]:
                self.assertNotEqual(change, source)
                (folder / name).write_text(change, encoding="utf-8")
                reject()
            (folder / name).write_text(source, encoding="utf-8")
            header.write_text(declarations.replace("START = 1", "START = 9"), encoding="utf-8")
            reject()
            header.write_text(declarations, encoding="utf-8")
            project["enums"][0]["members"].reverse()
            reject()

    def test_num_001_checks_source_tokens_and_physical_locations(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            constants = ["00", "010", "010U", "017u", "02L", "03l", "04Lu", "05uL", "06Ul", "07lU"]
            (folder / "source.c").write_text("\n".join(
                "int x%d = %s;" % (i, value) for i, value in enumerate(constants)), encoding="utf-8")
            (folder / "map.h").write_text(
                "#define BAD 0\\\n10U\n"
                "#define ALSO_BAD ??/\n  020UL\n", encoding="utf-8")
            hits = check_octal(folder, ["source.c", "map.h"], load_numeric_rule())
            self.assertEqual([(h["file"], h["line"], h["column"]) for h in hits],
                [("source.c", i + 1, 10) for i in range(len(constants))]
                + [("map.h", 1, 13), ("map.h", 4, 3)])
            for hit in hits:
                self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "NUM-001"))

    def test_num_001_skips_non_octal_tokens_and_external_files(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "external.h").write_text("#define BAD 010U\n", encoding="utf-8")
            (folder / "ok.c").write_text(
                '#include "external.h"\n'
                "unsigned flags010U[] = {0, 0U, 0L, 0uL, 0lu, 10, 0x010, 0X010UL};\n"
                "double values[] = {010.0, .010, 1e-010, 00e+010, 0.010F};\n"
                "int c = '\\010'; /* 010U */\n"
                'const char *s = "010U \\" 013 \\010";\n'
                "// 010U \\\n 011U\n", encoding="utf-8")
            self.assertEqual(check_octal(folder, ["ok.c"], load_numeric_rule()), [])

    def test_num_001_rejects_invalid_config(self):
        with TemporaryDirectory() as tmp:
            config = Path(tmp) / "numeric_rule.json"
            save(config, dict(load_numeric_rule(), allow_deviation=True))
            with self.assertRaises(ValueError):
                load_numeric_rule(config)

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_type_001_rejects_bitfields_by_declaration(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            # The first declaration in the included file is outside the manifest.
            (folder / "external.h").write_text(
                "struct external { unsigned excluded:1; };\n"
                "#define DECL unsigned macro_member : 1\n", encoding="utf-8")
            (folder / "generated.h").write_text(
                '#include "external.h"\n'
                "typedef unsigned int word;\n"
                "enum { WIDTH = 2 };\n"
                "struct sample {\n"
                "  unsigned ready : 1;\n"
                "  unsigned : 0;\n"
                "  unsigned : 2;\n"
                "  signed int sign : 1;\n"
                "  word low : 2, high : 2;\n"
                "  word bits : (1 + 1);\n"
                "  unsigned code : WIDTH;\n"
                "  unsigned other : sizeof(word);\n"
                "  DECL;\n"
                "  unsigned ordinary;\n"
                "};\n", encoding="utf-8")
            (folder / "generated.c").write_text(
                '#include "generated.h"\n'
                "union example { unsigned u : 1; unsigned regular; };\n"
                "struct local { DECL; };\n", encoding="utf-8")
            rule = load_rule()
            hits = check_bitfields("clang", folder, ["generated.c"], ["generated.h", "generated.c"], rule)
            self.assertEqual([(h["file"], h["line"]) for h in hits],
                             [("generated.h", i) for i in (5,6,7,8,9,9,10,11,12,13)] +
                             [("generated.c", 2), ("generated.c", 3)])
            self.assertNotEqual(hits[4]["column"], hits[5]["column"])
            for hit in hits:
                self.assertEqual(decide(hit, {}, {}, "")[:2], ("FAIL", "TYPE-001"))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_type_001_allows_masks_and_ordinary_members(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "sample.c").write_text(
                "struct flags { unsigned mask; /* unsigned value:2; */ };\n"
                'const char *example = "int field : 1;";\n'
                "int test(struct flags input) {\n"
                "    switch (input.mask & 1U) { case 1: break; default: break; }\n"
                "    return input.mask ? 1 : 0;\n"
                "}\n", encoding="utf-8")
            self.assertEqual(check_bitfields("clang", folder, ["sample.c"], ["sample.c"], load_rule()), [])

    def test_type_001_requires_valid_configuration_and_ast(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            path = folder / "bad.json"
            save(path, dict(load_rule(), allow_deviation=True))
            with self.assertRaises(ValueError):
                load_rule(path)
            path.write_bytes(b'{"kind":"TranslationUnitDecl","inner":[')
            with path.open("rb") as stream, self.assertRaises(ValueError):
                inspect_tree(stream, folder, [], load_rule())

    def test_cppcheck_fail_policy(self):
        ids = {"zerodiv", "shiftTooManyBits", "integerOverflow", "unknownEvaluationOrder"}
        self.assertEqual(cppcheck_fail_ids(), ids | {"uninitvar"})
        for diag in ids:
            self.assertEqual(decide(dict(diagnostic=diag), {}, {}, "")[0], "FAIL", diag)
        for diag in ["zerodivcond", "otherDiagnostic"]:
            self.assertEqual(decide(dict(diagnostic=diag), {}, {}, "")[0], "REVIEW", diag)
        self.assertEqual(decide(dict(diagnostic="checkersReport"), {}, {}, "")[0], "INFO")
        self.assertEqual(decide(dict(diagnostic="zerodiv", custom="LOCAL"), {}, {}, ""),
                         ("FAIL", "LOCAL"))

    def test_uninitialized_read_requires_confirmed_error(self):
        hit = dict(diagnostic="uninitvar", severity="error", inconclusive=False)
        self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", "Cppcheck (Rule 9.1)"))
        for attrs in (dict(hit, severity="warning"), dict(hit, inconclusive=True),
                      dict(diagnostic="uninitvar", severity="error"), dict(diagnostic="uninitvar"),
                      dict(hit, diagnostic="possibleUninitvar")):
            self.assertEqual(decide(attrs, {}, {}, "")[0], "REVIEW", attrs)

    def test_cppcheck_fail_list_rejects_invalid_config(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "invalid.json"
            with self.assertRaises(FileNotFoundError):
                cppcheck_fail_ids(path)
            for text in ["{", "{}", "[]", "[1]", '[""]', '["a b"]', '["a","a"]']:
                path.write_text(text, encoding="utf-8")
                with self.assertRaises(ValueError, msg=text):
                    cppcheck_fail_ids(path)

    def preprocessor_hits(self, source="", headers=None):
        from preprocessor import check_preprocessor, load_policy
        with TemporaryDirectory() as tmp:
            files = {"slave.c": source, **(headers or {})}
            for name, text in files.items():
                (Path(tmp) / name).write_text(text, encoding="utf-8")
            hits = check_preprocessor(Path(tmp), list(files), load_policy())
            for hit in hits:
                self.assertEqual(decide(hit, {}, {}, ""), ("FAIL", hit["custom"]))
            return hits

    def test_preprocessor_allowed(self):
        header = """/* #pragma once */
#ifndef MY_H
#define MY_H
#include <stdint.h>
#define A (1UL << 2)
#define B ((uint16_t)1U << 3)
#define MASK (A | \\
              B)
#endif /* MY_H */
"""
        source = """#include "my.h"
#include <string.h>
#define LEN (BASE + 1U)
#define BASE (0x10U)
#define RESERVED (LEN * 2U)
const char *test = "#if 0";
"""
        self.assertEqual(self.preprocessor_hits(source, {"my.h": header}), [])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_function_type_qualifiers_reject_only_function_itself(self):
        from engine import function_qualifier_findings, qualifier_exit_matches
        header = """typedef int check_t(void);
typedef const check_t invalid_const;
typedef volatile check_t invalid_volatile;
typedef const int qualified_result(const int *arg);
typedef check_t * const fixed_pointer;
"""
        source = """#include "check.h"
extern int is_busy(void);
check_t * const callback = &is_busy;
const check_t *invalid_target;
void probe(void) { int unrelated; }
"""
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "check.h").write_text(header, encoding="utf-8")
            (folder / "probe.c").write_text(source, encoding="utf-8")
            proc = check_c89("clang", folder, ["probe.c"])
            sources = {"probe.c":source.splitlines(), "check.h":header.splitlines()}
            hits = function_qualifier_findings(proc.stderr, sources)
            self.assertTrue(qualifier_exit_matches(proc, hits), proc.stderr)
            if not proc.returncode:
                self.assertIn(b"unused variable", proc.stderr)
            self.assertEqual([(h["file"], h["line"], *decide(h, {}, {}, "")) for h in hits],
                             [(file, line, "FAIL", "MISRA 17.13")
                              for file, line in (("check.h", 2), ("check.h", 3), ("probe.c", 4))])
            self.assertEqual(function_qualifier_findings(proc.stderr, {}), [])

    def test_function_type_qualifier_probe_requires_exact_errors(self):
        from engine import function_qualifier_findings, qualifier_exit_matches
        sources = {"test.c": ["typedef const check_t bad;"]}
        prefix = "test.c:1:9: {}: 'const' qualifier on function type 'check_t' "
        for code, level, message in (
                (0, "warning", "has unspecified behavior"),
                (1, "error", "has unspecified behavior [-Werror,-Wpedantic]"),
                (1, "error", "has no effect and is a Clang extension [-Werror,-Wignored-qualifiers]")):
            diag = prefix.format(level) + message
            proc = subprocess.CompletedProcess([], code, stderr=diag.encode())
            hits = function_qualifier_findings(proc.stderr, sources)
            self.assertEqual([h["clang_diagnostic"] for h in hits], [diag])
            self.assertTrue(qualifier_exit_matches(proc, hits))
            proc.returncode = 1 - code
            self.assertFalse(qualifier_exit_matches(proc, hits))
        for other in ("test.c:1:2: error: invalid syntax", "fatal error: too many errors emitted",
                      "clang: error: invalid argument", diag.replace("test.c", "external.h")):
            proc = subprocess.CompletedProcess([], 1, stderr=(diag + "\n" + other).encode())
            self.assertFalse(qualifier_exit_matches(proc, function_qualifier_findings(proc.stderr, sources)))

    def test_function_type_qualifier_error_reaches_report(self):
        from unittest.mock import patch
        code = "typedef int check_t(void);\ntypedef const check_t bad;\n"
        diag = ("test.c:2:9: error: 'const' qualifier on function type 'check_t' "
                "has no effect and is a Clang extension [-Werror,-Wignored-qualifiers]")
        other = "test.c:2:15: error: expected identifier"
        for extra in ("", "\n" + " " * 3100 + "\n" + other):
            proc = subprocess.CompletedProcess([], 1, stderr=(diag + extra).encode())
            with patch("engine.check_c89", return_value=proc):
                case = self.early_failure_report(code)
            self.assertEqual((case["status"], case["syntax"], case["complete"]), ("FAIL", "FAIL", False))
            self.assertIn(other if extra else "MISRA 17.13", case["reason"])
            hit, = case["findings"]
            self.assertEqual((hit["family"], hit["reason"], hit["line"], hit["clang_diagnostic"]),
                             ("misra", "MISRA 17.13", 2, diag))

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_unused_objects_and_write_only_review(self):
        from engine import unused_findings, merge_unused
        source = """int public_value;
static int file_only;
static const int array[] = { 1 };
static int used;
int probe(void) {
    int local_only;
    int write_only;
    int a,b;
    write_only = 1;
    return used;
}
"""
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "probe.c").write_text(source, encoding="utf-8")
            probe = check_c89("clang", folder, ["probe.c"])
            self.assertEqual(probe.returncode, 0)
            lines = source.splitlines()
            hits = unused_findings(probe.stderr, {"probe.c":lines})
            self.assertCountEqual([(h["symbol"], *decide(h, {}, {}, "")) for h in hits], [
                (s, "FAIL", "MISRA 2.8") for s in ("local_only", "file_only", "array", "a", "b")
            ] + [("write_only", "REVIEW", "Clang (代入した値の未使用)")])
            def issue(diag, line, col):
                return dict(diagnostic=diag, file="probe.c", line=line, column=col, source=lines[line-1])
            same = issue("unusedVariable", 8, 9)
            self.assertTrue(merge_unused(hits, same, "a", lines))
            self.assertFalse(merge_unused(hits, same, "b", lines))
            self.assertTrue(merge_unused(hits, issue("misra-c2012-2.8", 6, 9), None, lines))
            write = issue("unreadVariable", 9, 16)
            self.assertTrue(merge_unused(hits, write, "write_only", lines))
            self.assertFalse(merge_unused(hits, write, "write_only", lines + ["int write_only;"]))
            self.assertFalse(merge_unused(hits, issue("unusedVariable", 1, 5), "public_value", lines))
            self.assertEqual(sum(len(h.get("also_reported_by_cppcheck", [])) for h in hits), 3)

    def test_num_002_macro_tokens_before_expansion(self):
        names = ["INT8_C", "UINT16_C", "INT32_C", "UINT64_C", "INTMAX_C", "UINTMAX_C", "INT24_C"]
        lines = [f"int x{i} = {name}(1);" for i, name in enumerate(names)]
        header = "#ifndef TEST_H\n#define TEST_H\n#define ALIAS UINT32_C\n#endif\n"
        lines.extend(["int a = INT16_C /* split */", "(1);", "int b = UINT\\", "8_C(3);"])
        hits = self.preprocessor_hits("\n".join(lines), {"test.h": header})
        self.assertCountEqual([(h["file"], h["line"]) for h in hits if h["custom"] == "NUM-002"],
                              [("slave.c", n) for n in [*range(1, 9), 10]] + [("test.h", 3)])

    def test_num_002_ignores_literals_comments_and_unrelated_identifiers(self):
        source = r"""
/* INT8_C(0)
   UINTMAX_C(1) */
// INT32_C(7)
const char *text = "INT16_C(3) \"UINTMAX_C(1)\"";
int token = 'INT8_C';
int MY_INT8_C, INT8_COUNT, int8_C, UINT_C, INT_C, INT8_C2, UINTMAX_C_extra;
"""
        self.assertEqual(self.preprocessor_hits(source), [])

    def test_preprocessor_guards_and_switches(self):
        header = "#ifndef A_H\n#define A_H\n#endif\n"
        for source in ("#if ENABLE", "#ifdef A", "#ifndef A", "#else", "#elif 1", "#endif",
                       "#pragma once", "#error fail", "#line 4", "#undef X", "#unknown",
                       "%:ifdef A", "??=ifdef X", "#i\\\nf X", "/* ignored */ # if 0"):
            with self.subTest(source=source):
                self.assertEqual(self.preprocessor_hits(source)[0]["custom"], "PP-001")
        for headers in ({"a.h": ""}, {"a.h": "int x;\n" + header}, {"a.h": header + "int y;"},
                        {"a.h": header, "b.h": header}, {"a.h": header.replace("define A", "define B")},
                        {"a.h": header.replace("#endif", "#if A\n#endif\n#endif")}):
            with self.subTest(headers=headers):
                self.assertIn("PP-001", {h["custom"] for h in self.preprocessor_hits(headers=headers)})

    def test_preprocessor_macro_expressions(self):
        for expression in ("X(x) ((x)+1)", "X", "X (v)", "X (1U) + (2U)", "X 42U", "X (run())",
                           "X ((int)run())", "X (1 ## U)", "X (a=1)", "X (return 1)",
                           "X (A++)", "X (1U + \\\n y)", "X (Y)\n#define Y (X)", "X (#name)",
                           "X (1U) /* x */; foo()", "X ((uint16_t)g_value)", "X (1U + )"):
            with self.subTest(expression=expression):
                self.assertEqual(self.preprocessor_hits("#define " + expression)[0]["custom"], "PP-002")

    def test_preprocessor_includes(self):
        for include in ("<stdio.h>", "<wchar.h>", "<setjmp.h>", "<signal.h>", "<stdlib.h>",
                        "<tgmath.h>", "<stdatomic.h>", "<threads.h>", "<errno.h>", '"stdint.h"', '"missing.h"', '"../folder/a.h"',
                        '"C:/folder/a.h"', 'HEADER', '<modbus_parser.h>', '"my.h" extra'):
            with self.subTest(include=include):
                self.assertEqual(self.preprocessor_hits("# include " + include)[0]["custom"], "PP-003")

    def early_failure_report(self, code):
        from engine import Engine, digest
        from preprocessor import load_policy
        from unittest.mock import patch
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            source = folder / "test.c"
            source.write_text(code, encoding="utf-8")
            save(folder / "input.json", {"registers": [], "lengthDefs": []})
            catalog = folder / "modbus_design_decisions.json"
            save(catalog, {"rules":[]})
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={
                p.name: {"sha256":digest(p)} for p in (source, catalog)}))
            engine = Engine.__new__(Engine)
            engine.clang = "clang"
            engine.meta = {"cppcheck":"test", "preprocessor":load_policy()}
            save(root / "run.json", dict(mode="quick", matrix=self.matrix, generator_sha256="probe",
                engine=engine.meta, specs=[dict(id="sample", kind="sample")], generation={"sample":{}}))
            info = {"files":[source.name], "body_sha256":"probe"}
            with patch("engine.slave.prepare", return_value=info):
                save(folder / "analysis.json", engine.scan(folder, folder))
            self.assertEqual(finish(root), 1)
            return read(folder / "verdict.json")

    def test_preprocessor_failure_reaches_report_before_clang(self):
        case = self.early_failure_report('#include "missing.h"\n#define A() (1U)\n#if A\nint x = INT32_C(1);\n')
        self.assertEqual((case["status"], case["syntax"]), ("FAIL", "NOT_RUN"))
        self.assertEqual({h["custom"] for h in case["findings"]}, {"PP-001", "PP-002", "PP-003", "NUM-002"})
        self.assertEqual(case["counts"], {"FAIL":4})

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_dir_2_1_syntax_and_semantic_errors_fail_the_report(self):
        for code, diagnostic in [
                ("int f(void) { return 1 }\n", "expected ';'"),
                ("int f(void) { return missing_value; }\n", "undeclared identifier 'missing_value'")]:
            with self.subTest(code=code):
                case = self.early_failure_report(code)
                self.assertEqual((case["status"], case["syntax"]), ("FAIL", "FAIL"))
                self.assertIn(diagnostic, case["reason"])

    def test_commented_code_statements_and_fragments(self):
        from comment_code import check_comments, load_comment_rule
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            header = folder / "test.h"
            examples = {
                "FAIL": ["init();", "(void)reset(1U);", "item->count = 3;", "x <<= 2;", "v[i] += 1;",
                         "++n;", "i--;", "uint16_t counter = 4U;", "static const char *p;",
                         "return value;", "break;", "continue;", "goto cleanup;", "#define UNUSED 1",
                         "if (ready) {\n * init();\n * }", "reset();\nstart();", 'log("not; code");'],
                "REVIEW": ["Old logic: init();", "init(); keep the interface", "if (ready)", "if (",
                           "@no_action reset();", "@no_action\n * n++;", "@no_action reset()", "@no_action return"],
                "PASS": ["@no_action", "@no_action Not a group member.", ";", ";;", "Call init() before use.",
                         "7 = addr(1) + func(1) + count(2)", "size = length + 1", "A; B", '"call();"']
            }
            for status, bodies in examples.items():
                for body in bodies:
                    with self.subTest(body=body):
                        header.write_text("/* " + body + " */\n", encoding="utf-8")
                        hits = check_comments(folder, [header.name], load_comment_rule())
                        self.assertEqual([decide(h, {}, {}, "") for h in hits],
                                         [] if status == "PASS" else [(status, "COMMENT-001")])
            header.write_text(
                'const char *s = "/* init(); */ // break;";\n'
                "char slash = '/'; char star = '*';\n"
                "/* f\\\noo(); */\n// reset();\n", encoding="utf-8")
            hits = check_comments(folder, [header.name], load_comment_rule())
            self.assertEqual([(h["line"], h["severity"]) for h in hits], [(3, "error"), (5, "error")])

    def test_comment_diagnostics_reach_report(self):
        from comment_code import check_comments, load_comment_rule
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            save(root / "run.json", dict(mode="quick", matrix=self.matrix, generator_sha256="probe",
                engine={"cppcheck":"test"}, specs=[dict(id="sample", kind="sample")],
                generation={"sample":{}}))
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for text, status, code in (("init();", "FAIL", 1), ("if (enabled)", "REVIEW", 3),
                                       ("Call init() before use.", "PASS", 0)):
                (folder / "probe.c").write_text("/* " + text + " */\n", encoding="utf-8")
                hits = check_comments(folder, ["probe.c"], load_comment_rule())
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     max_depth=0, syntax="PASS", analysis="COMPLETE"))
                self.assertEqual(finish(root), code)
                self.assertEqual(read(folder / "verdict.json")["status"], status)

    def test_cppcheck_verdict_and_report(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            save(root / "run.json", dict(mode="quick", matrix=self.matrix, generator_sha256="probe",
                engine={"cppcheck":"test"}, specs=[dict(id="sample", kind="sample")],
                generation={"sample":{}}))
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            examples = [([], "PASS", 0), ([("zerodivcond", "warning")], "REVIEW", 3),
                        ([("zerodivcond", "warning"), ("zerodiv", "error")], "FAIL", 1),
                        ([("uninitvar", "error")], "FAIL", 1), ([("uninitvar", "warning")], "REVIEW", 3)]
            for diagnostics, status, code in examples:
                hits = [dict(diagnostic=d, severity=level, inconclusive=False, file="example.c",
                             line=1, column=1, source="") for d, level in diagnostics]
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     max_depth=0, syntax="PASS", analysis="COMPLETE"))
                self.assertEqual(finish(root), code)
                data = read(root / "result.json")
                self.assertEqual((data["status"], data["exit_code"]), (status, code))
                self.assertEqual(read(folder / "verdict.json")["status"], status)
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["status"], status)
                self.assertEqual(set(payload["diagnostics"]), {d for d, _ in diagnostics})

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

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_gen_array_contracts(self):
        from generator_checks import check_generator, rules
        from summary import family, summarize
        spec = next(s for s in cases(self.matrix, "full") if s["id"] == "mix-00200")
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            generate([spec], root)
            folder = root / spec["id"]
            path = folder / "modbus_slave.c"
            original = path.read_text(encoding="utf-8")
            project = read(folder / "input.json")

            def check(text):
                path.write_text(text, encoding="utf-8")
                return check_generator("clang", folder, path.name, project, rules(),
                                       preprocess("clang", folder, path.name))[:2]

            issues, checks = check(original)
            self.assertEqual(issues, [])
            self.assertEqual(checks["GEN-001"]["status"], "NOT_APPLICABLE")
            for key in ("GEN-002", "GEN-003"):
                self.assertEqual(checks[key], dict(status="PASS", findings=0, targets=6))
            for fn in ("get_Field1(", "set_Field1(", "get_Field1_default("):
                before, tail = original.split(fn, 1)
                for bad in ("index <= 4U", "index < 5U", "index < 3U", "index < 4U || index == 4U"):
                    hits, checks = check(before + fn + tail.replace("index < 4U", bad, 1))
                    self.assertEqual([h["custom"] for h in hits], ["GEN-002"])
                    self.assertEqual(checks["GEN-002"]["status"], "FAIL")
                    self.assertEqual(checks["GEN-003"]["status"], "PASS")
            for find, bad in (("new_value[4U]", "new_value[5U]"),
                              ("current_value[4U]", "current_value[3U]"),
                              ("current_value, new_value, entry->length", "current_value, new_value, 5U"),
                              ("REG_TYPE_UINT16_ARRAY,\n        4,", "REG_TYPE_UINT16_ARRAY,\n        5,")):
                hits, checks = check(original.replace(find, bad, 1))
                self.assertEqual([h["custom"] for h in hits], ["GEN-003"], find)
                self.assertEqual(checks["GEN-003"]["status"], "FAIL")
                self.assertEqual(checks["GEN-002"]["status"], "PASS")
            h = hits[0]
            status, reason = decide(h, {}, {}, "")
            self.assertEqual(status, "FAIL")
            case = dict(findings=[dict(h, status=status, reason=reason, family=family(h))],
                        generator_checks=checks, spec=spec, complete=True)
            families, totals = summarize([case], True)
            self.assertEqual(totals["GEN-003"]["findings"], 1)
            self.assertEqual(families["generator"]["counts"], {"FAIL": 1})
            self.assertEqual(families["misra"]["counts"], {})
            self.assertEqual(families["barr"]["status"], "NOT_RUN")

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_function_designators_require_call_or_explicit_address(self):
        source = """typedef int (*callback_t)(void);
extern int handler(void);
extern void install(callback_t callback);
#define NAME handler
int run(callback_t cb) {
    callback_t saved = &handler;
    callback_t other = cb;
    int n = handler();
    n = (handler)();
    n = cb();
    n = (*cb)();
    n = (&handler)();
    install(&(handler));
    install(cb);
    install(&NAME);
    if (cb == &handler) { n = NAME(); }
    if (handler) { n = 1; }
    cb = handler;
    install(handler);
    if (handler == cb) { n = 2; }
    cb = (callback_t)handler;
    install(NAME);
    return n;
}
"""
        hits = [h for h in self.control_hits(source) if h["custom"] == "MISRA 17.12"]
        self.assertCountEqual([(h["line"], *decide(h, {}, {}, "")) for h in hits],
                              [(n, "FAIL", "MISRA 17.12") for n in range(17, 23)])
        self.assertEqual(self.control_hits("int f(void); int (*p)(void) = &f;"), [])
        self.assertEqual([h["custom"] for h in self.control_hits("int f(void); int (*p)(void) = f;")],
                         ["MISRA 17.12"])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_pointer_and_variadic_policies(self):
        from pointer_function import check_stdarg
        code = """typedef const int *Ptr;
int f(Ptr a, Ptr b) {
    int n = a - b;
    if ((a < b) || (a >= b)) { ++n; }
    if (a != b) { n += a[0] - b[0]; }
    return n;
}
extern int extra(int n, ...);
"""
        hits = self.control_hits(code)
        self.assertEqual(sorted(h["custom"] for h in hits), ["FUNC-001","PTR-001","PTR-002","PTR-002"])
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "probe.h"
            path.write_text('/* va_start */\n#define S "va_end ..."\n#include <stdarg.h>\nva_list v;\n',
                            encoding="utf-8")
            self.assertEqual([h["line"] for h in check_stdarg(path.parent, [path.name])], [3,4])

    @unittest.skipUnless(shutil.which("clang"), "Clang required")
    def test_function_and_pointer_diagnostics(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "probe.c"
            for fragment, marker in [
                ("int f(void) { return late(); } int late(void) { return 1; }", "implicit-function-declaration"),
                ("int f(int x) { if(x) { return 1; } }", "return-type"),
                ("int *f(void) { int n = 1; return &n; }", "return-stack-address"),
                ("int f(void) { int n[2] = {0,1}; return n[2]; }", "array-bounds"),
                ("void f(int n, int (*p)[n]) { (void)p; }", "vla"),
                ("int f(int n) { int a[n]; return sizeof(a); }", "vla"),
                ("struct S { int a; int b[]; };", "flexible array"),
                ("int f(int a[static 2]) { return a[0]; }", "C99"),
                ("struct S {int a[2];}; struct S g(void); int f(void) {return g().a[0];}", "error:")]:
                path.write_text(fragment + "\n", encoding="utf-8")
                result = check_c89("clang", path.parent, [path.name])
                self.assertNotEqual(result.returncode, 0, fragment)
                self.assertIn(marker, result.stderr.decode("utf-8", "replace"))

    def test_dir_4_1_null_pointer_certainty(self):
        from summary import family
        hit = dict(diagnostic="nullPointer", severity="error", inconclusive=False)
        status, reason = decide(hit, {}, {}, "")
        self.assertEqual((status, reason), ("FAIL", "Cppcheck (Dir 4.1)"))
        self.assertEqual(family(dict(hit, reason=reason)), "misra")
        for change in (dict(inconclusive=True), dict(inconclusive="false"), dict(inconclusive=None),
                       dict(severity="warning"), dict(diagnostic="nullPointerRedundantCheck")):
            self.assertEqual(decide(dict(hit, **change), {}, {}, "")[0], "REVIEW")
        del hit["inconclusive"]
        self.assertEqual(decide(hit, {}, {}, "")[0], "REVIEW")

    def test_cppcheck_null_pointer_guards_and_conditional_paths(self):
        cppcheck = os.getenv("CPPCHECK") or shutil.which("cppcheck")
        platform = HERE / "rules" / "platform.xml"
        if not cppcheck or not platform.is_file():
            self.skipTest("Cppcheck and rules/platform.xml required")
        code = """int good(const int *p) { return (p != (void *)0) ? *p : 0; }
int bad(void) { int *p = (void *)0; return *p; }
int conditional(int flag, int *p) { if (flag != 0) { p = (void *)0; } return *p; }
int redundant(int *p) { int n = *p; if (p != (void *)0) { ++n; } return n; }
"""
        with TemporaryDirectory() as tmp:
            (Path(tmp) / "probe.c").write_text(code, encoding="utf-8")
            proc = subprocess.run([cppcheck, "--std=c89", "--platform=" + str(platform),
                                   "--enable=style,information", "--xml", "--xml-version=2",
                                   "probe.c"], cwd=tmp, capture_output=True, timeout=120, check=True)
        results = []
        for error in ET.fromstring(proc.stderr).findall("./errors/error"):
            if error.get("id").startswith("nullPointer"):
                hit = dict(diagnostic=error.get("id"), severity=error.get("severity"),
                           inconclusive=error.get("inconclusive", "false") != "false")
                results.append((int(error.find("location").get("line")), hit["diagnostic"],
                                decide(hit, {}, {}, "")[0]))
        self.assertCountEqual(results, [(2, "nullPointer", "FAIL"), (3, "nullPointer", "REVIEW"),
                                        (4, "nullPointerRedundantCheck", "REVIEW")])

    def test_only_confirmed_errors_fail(self):
        from decisions import confirmed_diagnostics
        for diag in confirmed_diagnostics():
            hit = dict(diagnostic=diag, severity="error", inconclusive=False)
            self.assertEqual(decide(hit, {}, {}, "")[0], "FAIL")
            for change in (dict(inconclusive=True), dict(severity="warning")):
                self.assertEqual(decide(dict(hit, **change), {}, {}, "")[0], "REVIEW")

    def test_cppcheck_functions_and_pointers(self):
        cppcheck = os.getenv("CPPCHECK") or shutil.which("cppcheck")
        platform = HERE / "rules" / "platform.xml"
        if not cppcheck or not platform.is_file():
            self.skipTest("Cppcheck and rules/platform.xml required")
        code = """int recurse(int x) { return x ? recurse(x-1) : 0; }
int other(int x);
int indirect(int x) { return x ? other(x-1) : 0; }
int other(int x) { return indirect(x); }
int check(const int a[4]) { return a[0]; }
int bad(void) { const int x[2]={0,1}; return check(x); }
int triple(int ***p) { return ***p; }
int ok(int **p) { return **p; }
int *dangling(void) { int n=2; return &n; }
void *memmove(void *, const void *, unsigned int);
void *memcpy(void *, const void *, unsigned int);
void good_move(void) { char a[4]="abc"; (void)memmove(a+1, a, 3); }
void bad_copy(void) { char a[4]="abc"; (void)memcpy(a+1, a, 3); }
void too_long(void) { char a[4]; const char b[6]="hello"; (void)memmove(a, b, 6); }
"""
        with TemporaryDirectory() as tmp:
            (Path(tmp) / "probe.c").write_text(code, encoding="utf-8")
            proc = subprocess.run([cppcheck, "--std=c89", "--platform=" + str(platform),
                                   "--enable=style,information", "--addon=misra",
                                   "--addon-python=" + sys.executable, "--xml", "--xml-version=2",
                                   "probe.c"], cwd=tmp, capture_output=True, timeout=120, check=True)
        detected = {(e.get("id"), int(e.find("location").get("line")))
                    for e in ET.fromstring(proc.stderr).findall("./errors/error") if e.find("location") is not None}
        for line in (1, 3, 4):
            self.assertIn(("misra-c2012-17.2", line), detected)
        self.assertIn(("argumentSize", 6), detected)
        self.assertIn(("misra-c2012-18.5", 7), detected)
        self.assertNotIn(("misra-c2012-18.5", 8), detected)
        self.assertIn(("returnDanglingLifetime", 9), detected)
        self.assertNotIn(("overlappingWriteFunction", 12), detected)
        self.assertIn(("overlappingWriteFunction", 13), detected)
        self.assertIn(("bufferAccessOutOfBounds", 14), detected)

    def test_gen_incomplete_evidence_is_not_a_pass(self):
        from summary import GEN_NAMES, attach_evidence
        from engine import digest
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            save(folder / "input.json", {})
            raw = dict(issues=[], input_sha256=digest(folder / "input.json"), generator_checks={})
            run = {"engine": {"generator_rules": dict.fromkeys(GEN_NAMES)}}
            with self.assertRaises(ValueError):
                attach_evidence({}, folder, raw, run, digest)
            raw["generator_checks"] = {k: dict(targets=0, findings=0, status="NOT_APPLICABLE") for k in GEN_NAMES}
            attach_evidence({}, folder, raw, run, digest)
            save(folder / "input.json", {"registers":[]})
            with self.assertRaises(ValueError):
                attach_evidence({}, folder, raw, run, digest)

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

    def test_combined_selection_preserves_order_and_reasons(self):
        quick = cases(self.matrix, "quick")
        regression = cases(self.matrix, "regression")
        full = cases(self.matrix, "full")
        self.assertTrue(all(s["reason"].strip() for s in full))
        self.assertTrue(all(s["regression"].strip() for s in regression))
        expected = list(dict.fromkeys(s["id"] for s in quick + regression))
        self.assertLess(len(expected), len(quick) + len(regression))
        combined = cases(self.matrix, ["quick", "regression"])
        self.assertEqual([s["id"] for s in combined], expected)
        self.assertEqual(cases(self.matrix, ["full", "regression", "quick"]), full)
        for invalid in ([], ["sample", "sample"], ["missing"]):
            with self.assertRaises(ValueError):
                cases(dict(self.matrix, quick=invalid), "quick")

    def test_quick_covers_actual_address_and_nvm_profiles(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            specs = cases(self.matrix, "quick")
            generated = generate(specs, root)
            profiles = set()
            for spec in specs:
                row = generated[spec["id"]]
                if spec.get("reject"):
                    self.assertTrue(assess(None, spec, row, {})["complete"])
                    self.assertNotIn("profile", row)
                    continue
                project = read(root / spec["id"] / "input.json")
                comm = any(r["address"] != "-" for r in project["registers"])
                nvm = any(r["nvmOffset"] != "-" for r in project["registers"])
                self.assertEqual(row["profile"], "ABCD"[int(comm) + 2 * int(nvm)])
                profiles.add(row["profile"])
            self.assertEqual(profiles, set("ABCD"))
            wrong = assess(None, dict(id="check", profile="C"), {"profile":"B"}, {})
            self.assertEqual(wrong["status"], "FAIL")
            self.assertFalse(wrong["complete"])

    def test_array_management_scales_with_array_count(self):
        specs = [s for s in cases(self.matrix, "full") if s["kind"] in ("multi", "sparse")]
        self.assertEqual({s["arrays"] for s in specs if "arrays" in s}, {0, 1, 2})
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            generated = generate(specs, root)
            for spec in specs:
                folder = root / spec["id"]
                self.assertEqual(generated[spec["id"]]["profile"], "D")
                source = (folder / "modbus_slave.c").read_text(encoding="utf-8")
                if spec["kind"] == "multi":
                    self.assertEqual(source.count("static const uint16_t starts[2]"), 3)
                    for kind in ("uint16", "uint32", "float"):
                        for name in ("min", "max", "default"):
                            self.assertIn(f"g_mb_{name}_{kind}[3] =", source)
                    continue
                rows = read(folder / "input.json")["registers"]
                self.assertEqual(len(rows), 100)
                self.assertEqual(sum(int(r["length"]) > 1 for r in rows), spec["arrays"])
                if spec["arrays"] < 2:
                    self.assertNotIn("starts[", source)
                else:
                    self.assertIn("static const uint16_t starts[2]", source)
                    self.assertIn("starts[slot - 98U]", source)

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

    def test_external_variable_cannot_use_the_public_api_prefix_decision(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "sample")
            generate([spec], root)
            folder = root / spec["id"]
            manifest = read(folder / "modbus_manifest.json")
            rules = {r["rule"]: r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
            self.assertIn("5.1", rules)
            hit = dict(diagnostic="misra-c2012-5.1", file="modbus_slave.c", line=1, column=5,
                       source="int external_register_value_with_a_shared_prefix_max = 1;")
            self.assertEqual(decide(hit, manifest, rules, "")[0], "FAIL")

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

    def test_index_requires_matching_header_manifest_and_input_including_reserved(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            generate([next(c for c in cases(self.matrix, "full") if c["id"] == "sample")], root)
            folder = root / "sample"
            manifest = read(folder / "modbus_manifest.json")
            rules = {r["rule"]: r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
            project = read(folder / "input.json")
            rows = project["registers"]
            index = next(i for i, row in enumerate(rows) if row["type"] == "reserved") + 1
            name = "MODBUS_IDX_" + rows[index]["name"]
            item = next(m for m in manifest["public_macros"] if m["name"] == name)
            path = folder / item["header"]
            text = path.read_text(encoding="utf-8")
            line = text.splitlines()[item["line"] - 1]
            hit = dict(diagnostic="misra-c2012-2.5", file=item["header"], line=item["line"], source=line)
            self.assertEqual(decide(hit, manifest, rules, "", folder=folder),
                             ("ACCEPTED", "register_index_generated_only"))
            for change in [dict(line=0), dict(file="private.h"), dict(source=line.replace(name, "OTHER"))]:
                self.assertEqual(decide(dict(hit, **change), manifest, rules, "", folder=folder)[0], "FAIL")
            for role in ("other", "public_size"):
                bad = dict(manifest, public_macros=[dict(item, macro_type=role)])
                self.assertEqual(decide(hit, bad, rules, "", folder=folder)[0], "FAIL")
            # Even a changed header and manifest that agree cannot silently drop the reserved slot.
            wrong = f"({index - 1})"
            bad = dict(manifest, public_macros=[dict(item, expression=wrong)])
            changed = line.replace(item["expression"], wrong)
            path.write_text(text.replace(line, changed), encoding="utf-8")
            self.assertEqual(decide(dict(hit, source=changed), bad, rules, "", folder=folder)[0], "FAIL")

    def test_numeric_table_requires_exact_static_const_values_and_storage_order(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            specs = [c for c in cases(self.matrix, "full") if c["id"] in ("mix-00000", "max-uint16_t-internal")]
            generate(specs, root)
            for spec in specs:
                folder = root / spec["id"]
                manifest = read(folder / "modbus_manifest.json")
                rules = {r["rule"]: r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
                path = folder / "modbus_slave.c"
                code = path.read_text(encoding="utf-8")
                lines = code.splitlines()
                for name in ("g_mb_min_uint16", "g_mb_max_uint16", "g_mb_default_uint16"):
                    i = next(i for i, line in enumerate(lines) if name + "[" in line)
                    hit = dict(diagnostic="misra-c2012-8.9", file=path.name, line=i+1,
                               column=lines[i].index(name)+1, source=lines[i])
                    self.assertEqual(decide(hit, manifest, rules, "", folder=folder),
                                     ("ACCEPTED", "numeric_parameter_table_generated_only"))
                    for change in [dict(column=0), dict(line=i+2), dict(file="private.c")]:
                        self.assertEqual(decide(dict(hit, **change), manifest, rules, "", folder=folder)[0], "FAIL")
                for old, new in [(name, "g_mb_ram_uint16"), ("static const ", "static "),
                                 ("uint16_t", "uint32_t"), ("[", "[1")]:
                    replacement = lines[i].replace(old, new)
                    path.write_text(code.replace(lines[i], replacement), encoding="utf-8")
                    self.assertEqual(decide(dict(hit, source=replacement), manifest, rules, "", folder=folder)[0],
                                     "FAIL")
                for changed in [lines[i+1].replace("0U,", "1U,"), lines[i+1].replace("Field0", "Field1")]:
                    path.write_text(code.replace(lines[i+1], changed), encoding="utf-8")
                    self.assertEqual(decide(hit, manifest, rules, "", folder=folder)[0], "FAIL")

    def test_register_table_requires_internal_entries_and_only_initialization(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "generated"
            spec = next(c for c in cases(self.matrix, "full") if c["id"] == "max-uint16_t-internal")
            generate([spec], root)
            folder = root / spec["id"]
            manifest = read(folder / "modbus_manifest.json")
            rules = {r["rule"]: r["scenarios"] for r in read(folder / "modbus_design_decisions.json")["rules"]}
            path = folder / "modbus_slave.c"
            source = path.read_text(encoding="utf-8")
            name = "g_reg_table_slave"
            line = next(i for i, text in enumerate(source.splitlines()) if name + "[" in text)

            def verdict(code):
                path.write_text(code, encoding="utf-8")
                decl = code.splitlines()[line]
                hit = dict(diagnostic="misra-c2012-8.9", file=path.name, source=decl, line=line+1,
                           column=decl.index("g_reg_table") + 1)
                return decide(hit, manifest, rules, "", folder=folder)

            self.assertEqual(verdict(source), ("ACCEPTED", "register_table_generated_only"))
            for old, new in [
                ("static const reg_table_entry_t", "const reg_table_entry_t"),
                ("static const reg_table_entry_t", "static reg_table_entry_t"),
                (name, "g_reg_table_other"),
                ("MB_I0_Field0,", "MB_I1_Field1,"),
                ("ACCESS_INTERNAL,", "ACCESS_READ,"),
                ("REG_TYPE_UINT16_ARRAY,", "REG_TYPE_UINT32_ARRAY,"),
                ("void modbus_reg_load_defaults(void)", "void other_reader(void)"),
            ]:
                with self.subTest(change=new):
                    self.assertIn(old, source)
                    self.assertEqual(verdict(source.replace(old, new))[0], "FAIL")
            self.assertEqual(verdict(source + "\nvoid other(void) { reset_entry(&g_reg_table_slave[0]); }\n")[0],
                             "FAIL")
            for key in ("address", "nvmOffset"):
                inputs = read(folder / "input.json")
                inputs["registers"][0][key] = "0"
                save(folder / "input.json", inputs)
                self.assertEqual(verdict(source)[0], "FAIL")
                inputs["registers"][0][key] = "-"
                save(folder / "input.json", inputs)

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
            self.assertIn("sizeof(modbus_float32_t) * 4U",text(id,"modbus_slave.c"))
            self.assertNotIn("MODBUS_IDX_Field0_0",text(id,"modbus_reg_idx_slave.h"))
            for state in ("on","off"):
                header = text("single-string-named-"+state,"modbus_reg_write_guard_slave.h")
                self.assertEqual("modbus_string_view_t" in header,state == "on")


if __name__ == "__main__":
    unittest.main()

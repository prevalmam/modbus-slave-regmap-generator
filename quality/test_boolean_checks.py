"""BARR-C 5.6 and 7.1.m for the generator's flag declarations and Boolean conversions."""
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
import boolean_checks


MAP = "modbus_reg_map_slave.h"
TYPES = """typedef unsigned char modbus_uint8_t;
typedef modbus_uint8_t modbus_bool_t;
#define MODBUS_FALSE ((modbus_bool_t)0U)
#define MODBUS_TRUE  ((modbus_bool_t)1U)
"""


class BooleanRecordTests(unittest.TestCase):
    def inspect(self, name, children):
        targets = {}
        checks = boolean_checks.BooleanChecks(targets, HERE, [], [])
        checks.unit()
        fields = [{"kind":"FieldDecl", "name":"value"},
                  {"kind":"FieldDecl", "name":"b_is_valid", "type":{"qualType":"modbus_bool_t"},
                   "loc":{"path":MAP, "offset":20}}]
        checks.observe({"id":"pack", "completeDefinition":True}, "RecordDecl", fields, {MAP}, {}, self.fail)
        checks.observe({"name":name}, "TypedefDecl", children, {MAP}, {}, self.fail)
        return targets["5.6.a"], checks.pack_flags

    def test_owned_record_in_both_clang_ast_formats(self):
        record = {"kind":"RecordDecl", "id":"pack"}
        for child in [{"kind":"ElaboratedType", "ownedTagDecl":record},
                      {"kind":"RecordType", "isTagOwned":True, "decl":record}]:
            with self.subTest(kind=child["kind"]):
                self.assertEqual(self.inspect("bit_pack_16_t", [child]), (1, {"bit_pack_16_t":1}))

    def test_missing_record_cannot_silently_skip_flag_checks(self):
        for children in [[], [{"kind":"ElaboratedType"}],
                         [{"kind":"RecordType", "isTagOwned":True, "decl":{"id":"missing"}}],
                         [{"kind":"RecordType", "decl":{"id":"pack"}}]]:
            with self.subTest(children=children):
                self.assertEqual(self.inspect("user_t", children), (0, {}))
                with self.assertRaisesRegex(ValueError, "modbus_write_plan_t"):
                    self.inspect("modbus_write_plan_t", children)


@unittest.skipUnless(shutil.which("clang"), "Clang required")
class BooleanChecksTests(unittest.TestCase):
    def inspect(self, code, header=TYPES):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / MAP).write_bytes(header.encode("utf-8"))
            (root / "modbus_slave.c").write_bytes((f'#include "{MAP}"\n' + code).encode("utf-8"))
            targets = {}
            hits = check_bitfields("clang", root, ["modbus_slave.c"], [MAP, "modbus_slave.c"], load_rule(),
                                   bool_targets=targets)
            return targets, [h for h in hits if h["custom"].startswith("BARR-C ")]

    def test_known_flags_use_the_named_boolean_type(self):
        local = {
            "modbus_string_field_is_valid":("b_is_valid", "b_has_nul"),
            "slave_is_valid_string_value":("b_is_valid",),
            "is_same_string_field":("b_is_same", "b_is_finished"),
            "is_same_binary_field":("b_is_same",),
            "modbus_parse_and_reply":("b_is_frame_valid",),
            "modbus_send_echo_response":("b_is_valid",),
            "nvm_entry_is_valid":("b_is_valid",),
            "validate_uint16_data":("b_is_valid",),
            "validate_uint32_data":("b_is_valid",),
            "validate_float_data":("b_is_valid",),
            "validate_string_data":("b_is_valid",),
            "nvm_data_is_valid":("b_is_valid",),
            "nvm_restore_entry":("b_is_valid", "b_is_repaired"),
            "modbus_register_nvm_restore":("b_is_repaired",),
            "nvm_storage_is_ready":("b_is_ready",),
            "commit_write_values":("b_has_nvm_changes", "b_is_same"),
            "modbus_validate_crc":("b_is_crc_valid",),
            "modbus_write_guard_entry_is_busy":("b_is_busy",),
        }
        code = "static modbus_bool_t sb_is_nvm_pending;\n"
        for fn, flags in local.items():
            code += f"void {fn}(void) {{\n"
            code += "".join(f"    modbus_bool_t {flag};\n" for flag in flags)
            code += "}\n"
        for tag, field in [("bit_pack_16_t", "b_is_valid"), ("bit_pack_32_t", "b_is_valid"),
                           ("modbus_write_plan_t", "b_is_group_date_time_affected")]:
            code += f"typedef struct {{ modbus_bool_t {field}; }} {tag};\n"
        lines = [n for n, line in enumerate(code.splitlines(), 2) if "modbus_bool_t" in line]
        targets, hits = self.inspect(code)
        self.assertEqual(targets["5.6.a"], len(lines))
        self.assertEqual(targets["7.1.m"], len(lines))
        self.assertEqual(hits, [])
        _, hits = self.inspect(code.replace("modbus_bool_t", "modbus_uint8_t"))
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits], [("BARR-C 5.6.a", n) for n in lines])

    def test_boolean_prefix_uses_declared_type_and_storage_only(self):
        code = """typedef modbus_uint8_t modbus_bit_state_t;
static modbus_bool_t sb_state;
extern modbus_bool_t sb_state;
static const modbus_bool_t b_wrong;
struct record { modbus_bool_t b_state; modbus_bool_t field; };
union choice { modbus_bool_t flag; modbus_bit_state_t state; };
modbus_bool_t query(const modbus_bool_t enabled, modbus_bool_t *pb_result);
modbus_bool_t query(const modbus_bool_t b_input, modbus_bool_t *pb_result) {
    static modbus_bool_t s_ready;
    static modbus_bool_t sb_done;
    volatile modbus_bool_t s_b_local;
    modbus_bool_t b_local;
    unsigned active;
    return b_input;
}
void consume(modbus_bool_t pb_array[], modbus_bit_state_t state);
"""
        targets, hits = self.inspect(code)
        self.assertEqual(targets["7.1.m"], 15)
        self.assertCountEqual([(hit["custom"], hit["line"]) for hit in hits],
                              [("BARR-C 7.1.m", n) for n in (5, 6, 7, 8, 10, 12)])

    def test_boolean_prefix_counts_header_declarations_once(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"shared.h":TYPES + "void callback(modbus_bool_t bad);\n",
                     "first.c":'#include "shared.h"\n', "second.c":'#include "shared.h"\n',
                     "unused.h":TYPES + "struct item { const modbus_bool_t bad; };\n"}
            for filename, text in files.items():
                (root / filename).write_bytes(text.encode())
            targets = {}
            hits = check_bitfields("clang", root, ["first.c", "second.c"], list(files), load_rule(),
                                   bool_targets=targets)
            self.assertEqual(targets["7.1.m"], 2)
            self.assertCountEqual([(h["custom"], h["file"]) for h in hits],
                                  [("BARR-C 7.1.m", name) for name in ("shared.h", "unused.h")])

    def test_earlier_flag_names_still_require_boolean_type(self):
        code = """static unsigned s_nvm_dirty;
void modbus_validate_crc(void) { int result; }
typedef struct { unsigned valid; } bit_pack_16_t;
typedef struct { unsigned group_date_affected; } modbus_write_plan_t;
"""
        targets, hits = self.inspect(code)
        self.assertEqual(targets["7.1.m"], 0)
        self.assertEqual([hit["custom"] for hit in hits], ["BARR-C 5.6.a"] * 4)

    def test_user_names_and_result_codes_are_not_flags(self):
        code = """typedef struct { unsigned valid; int ready; } user_t;
typedef struct { unsigned group_time_affected; int repaired; } user_request_t;
unsigned get_valid(void) { unsigned result = 1U; return result; }
int set_ready(unsigned valid) { int result = 0; return result; }
int commit_write_values(void) { int result = 2; return result; }
void other(void) { modbus_uint8_t valid, same, finished, repaired, ready, s_nvm_dirty; }
"""
        targets, hits = self.inspect(code)
        self.assertEqual(targets["5.6.a"], 0)
        self.assertEqual(hits, [])

    def test_comparison_or_boolean_source_is_allowed(self):
        code = """typedef struct { modbus_bool_t b_active; } state_t;
modbus_bool_t probe(modbus_uint8_t raw, modbus_bool_t b_other, state_t *state) {
    modbus_bool_t b_flag = MODBUS_FALSE;
    b_flag = b_other;
    b_flag = (raw != 0U);
    b_flag = (0U == raw) ? MODBUS_FALSE : MODBUS_TRUE;
    state->b_active = b_flag;
    return state->b_active;
}
"""
        targets, hits = self.inspect(code)
        self.assertEqual(targets["5.6.b"], 6)
        self.assertEqual(hits, [])

    def test_non_boolean_assignments_initializers_and_returns_require_a_comparison(self):
        code = """typedef struct { modbus_bool_t b_active; } state_t;
modbus_bool_t probe(modbus_uint8_t raw, state_t *state) {
    modbus_bool_t b_flag = raw;
    b_flag = 1U;
    b_flag = raw ? MODBUS_TRUE : MODBUS_FALSE;
    state->b_active = raw;
    return raw;
}
"""
        _, hits = self.inspect(code)
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.6.b", n) for n in range(4, 9)])

    def test_braced_initializers_check_the_boolean_member_only(self):
        code = """modbus_bool_t b_flag = {MODBUS_TRUE};
typedef struct { unsigned value; modbus_bool_t b_is_valid; } bit_pack_16_t;
bit_pack_16_t first = {0U, MODBUS_TRUE};
typedef struct { modbus_bool_t b_is_valid; unsigned value; } bit_pack_32_t;
bit_pack_32_t second = {MODBUS_TRUE, 1U};
"""
        self.assertEqual(self.inspect(code), ({"5.6.a":2, "5.6.b":3, "7.1.m":3}, []))
        _, hits = self.inspect(code.replace("MODBUS_TRUE", "1U"))
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.6.b", n) for n in (2, 4, 6)])

    def test_explicit_casts_do_not_replace_comparisons(self):
        code = """modbus_bool_t probe(modbus_uint8_t raw) {
    modbus_bool_t b_flag = (modbus_bool_t)0U;
    b_flag = (modbus_bool_t)raw;
    b_flag = (modbus_bool_t)(raw != 0U);
    return (modbus_bool_t)1U;
}
"""
        _, hits = self.inspect(code)
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.6.b", n) for n in range(3, 7)])

    def test_only_the_two_boolean_constant_definitions_exempt_casts(self):
        code = "modbus_bool_t probe(void) { return MODBUS_TRUE; }\n"
        self.assertEqual(self.inspect(code)[1], [])
        _, unused = self.inspect(code, TYPES + "#define UNUSED ((modbus_bool_t)1U)\n")
        self.assertEqual([(h["custom"], h["file"]) for h in unused], [("BARR-C 5.6.b", MAP)])
        for header, call in [(TYPES.replace("1U", "0U"), code), (TYPES.replace("1U", "2U"), code),
                             (TYPES.replace("0U", "1U"), code.replace("TRUE", "FALSE")),
                             (TYPES.replace("MODBUS_TRUE", "OTHER"), code.replace("MODBUS_TRUE", "OTHER"))]:
            with self.subTest(header=header):
                _, hits = self.inspect(call, header)
                self.assertEqual([h["custom"] for h in hits], ["BARR-C 5.6.b"])

    def test_boolean_reports_and_legacy_results(self):
        self.assertEqual(boolean_checks.RULES, ("5.6.a", "5.6.b", "7.1.m"))
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "bool_rules":boolean_checks.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for code, failed in [
                ("int result;", None),
                ("static modbus_bool_t sb_is_nvm_pending = MODBUS_FALSE;", None),
                ("static modbus_uint8_t sb_is_nvm_pending = 0U;", "5.6.a"),
                ("static modbus_bool_t sb_is_nvm_pending = 0U;", "5.6.b"),
                ("static modbus_bool_t s_nvm_dirty = MODBUS_TRUE;", "7.1.m"),
            ]:
                targets, hits = self.inspect(code + "\n")
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=2,
                     bool_targets=targets, max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(bool(failed)))
                data = read(root / "result.json")
                checks = data["families"]["barr"]["bool_checks"]
                self.assertEqual(checks, data["cases"][0]["bool_checks"])
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), int(bool(failed)))
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["bool_checks"], checks)
                for key, count in targets.items():
                    status = "FAIL" if key == failed else "PASS" if count else "NOT_APPLICABLE"
                    self.assertEqual(checks[key], dict(status=status, targets=count, failed=int(key == failed)))
                    label = {"FAIL":"NG", "PASS":"OK"}.get(status, status)
                    line = next(s for s in output.getvalue().splitlines() if s.startswith(f"BARR-C {key} "))
                    self.assertIn(f"{label} targets {count}", line)
                    self.assertEqual(line.endswith("(project policy)"), key == "5.6.a")
            run["engine"]["bool_rules"] = ["5.6.a", "5.6.b"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=2,
                 bool_targets={"5.6.a":1, "5.6.b":2}, max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["bool_checks"]
            self.assertEqual({k:v["status"] for k,v in checks.items()},
                             {"5.6.a":"PASS", "5.6.b":"PASS", "7.1.m":"NOT_RUN"})
            del run["engine"]["bool_rules"]
            save(root / "run.json", run)
            save(folder / "analysis.json", dict(issues=[], manifest="probe", input_count=2,
                 max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 0)
            checks = read(root / "result.json")["families"]["barr"]["bool_checks"]
            self.assertEqual({k:v["status"] for k,v in checks.items()}, dict.fromkeys(boolean_checks.RULES, "NOT_RUN"))


if __name__ == "__main__":
    unittest.main()

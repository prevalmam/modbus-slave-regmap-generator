"""BARR-C 5.5: record representation and shared TYPE-001 findings."""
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
from summary import summarize
import record_bytes
import signedness


TYPES = """#include <string.h>
typedef unsigned char modbus_uint8_t;
typedef struct point { unsigned value; } point_t;
typedef union { int value; modbus_uint8_t raw[4]; } data_t;
typedef struct { point_t part; data_t choice; unsigned word; modbus_uint8_t buf[8]; } packet_t;
typedef modbus_uint8_t *bytes_t;
typedef point_t *point_ptr_t;
"""


@unittest.skipUnless(shutil.which("clang"), "Clang required")
class RecordBytesTests(unittest.TestCase):
    def inspect(self, source, headers=None, sign_targets=None):
        with TemporaryDirectory() as tmp:
            work = Path(tmp)
            files = {"sample.c":source, **(headers or {})}
            for name, text in files.items():
                (work / name).write_bytes(text.encode("utf-8"))
            targets = {}
            hits = check_bitfields("clang", work, ["sample.c"], list(files), load_rule(),
                                   record_targets=targets, sign_targets=sign_targets)
            return targets, [h for h in hits if h["custom"] == "TYPE-001" or h["custom"].startswith("BARR-C 5.5.")]

    def test_whole_record_casts_and_typedefs_in_both_directions(self):
        source = """#include "types.h"
void f(struct point *p, data_t *u, packet_t *packet, bytes_t bytes) {
    (void)(unsigned char *)p;
    (void)(const char *)u;
    (void)(signed char *)&packet->part;
    (void)(modbus_uint8_t *)&packet->choice;
    (void)(point_t *)bytes;
    (void)(data_t *)packet->buf;
    (void)(struct point *)packet->buf;
    (void)(bytes_t)(void *)p;
    (void)(point_ptr_t)(void *)bytes;
}
"""
        _, hits = self.inspect(source, {"types.h":TYPES})
        self.assertCountEqual([(h["custom"], h["file"], h["line"]) for h in hits],
                              [("BARR-C 5.5.a", "sample.c", n) for n in range(3, 12)])

    def test_memory_copies_reject_whole_records_even_through_void_casts(self):
        source = """#include "types.h"
void f(packet_t *p, modbus_uint8_t *bytes) {
    (void)memcpy(bytes, p, sizeof(*p));
    (void)memcpy(p, bytes, sizeof(*p));
    (void)memmove(p->buf, &p->part, sizeof(p->part));
    (void)memmove(&p->choice, p->buf, sizeof(p->choice));
    (void)memcpy(bytes, (const void *)&p->choice, sizeof(p->choice));
    (void)memmove((void *)&p->part, bytes, sizeof(p->part));
    (void)memcpy(bytes, (const modbus_uint8_t *)p, sizeof(*p));
}
"""
        targets, hits = self.inspect(source, {"types.h":TYPES})
        self.assertEqual(targets["5.5.b"], 2)
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.5.a", n) for n in range(3, 10)])

    def test_assignments_scalars_and_byte_array_members_are_allowed(self):
        source = """#include "types.h"
void f(packet_t *p, packet_t *q, modbus_uint8_t *bytes) {
    *p = *q;
    p->part = q->part;
    (void)(const void *)p;
    (void)(modbus_uint8_t *)&p->word;
    (void)(const char *)&p->part.value;
    (void)memcpy(q, p, sizeof(*q));
    (void)memcpy(bytes, &p->word, sizeof(p->word));
    (void)memmove(p->buf, bytes, sizeof(p->buf));
    (void)memcpy(bytes, p->choice.raw, sizeof(p->choice.raw));
}
"""
        _, hits = self.inspect(source, {"types.h":TYPES})
        self.assertEqual(hits, [])

    def test_nested_anonymous_member_and_pointer_to_array(self):
        code = """#include <string.h>
#include <stdint.h>
typedef struct { struct { unsigned value; } sub; uint8_t buf[8]; } wrapper_t;
void f(wrapper_t *p, uint8_t *bytes) {
    (void)memcpy(&p->buf, &p->sub, sizeof(p->sub));
    (void)memmove(&p->sub, &p->buf, sizeof(p->sub));
    (void)(uint8_t *)&p->sub;
    (void)memcpy(bytes, &p->sub.value, sizeof(p->sub.value));
    (void)memcpy(bytes, &p, sizeof(p));
}
"""
        _, hits = self.inspect(code)
        self.assertCountEqual([(h["custom"], h["line"]) for h in hits],
                              [("BARR-C 5.5.a", n) for n in (5, 6, 7)])

    def test_unincluded_header_checks_include_type_001(self):
        header = """struct state { unsigned flag : 1; };
static char *to_bytes(struct state *p) { return (char *)p; }
"""
        targets, hits = self.inspect("void f(void) {}\n", {"unused.h":header})
        self.assertEqual(targets, {"5.5.a":1, "5.5.b":2})
        self.assertCountEqual([(h["custom"], h["file"], h["line"]) for h in hits],
                              [("TYPE-001", "unused.h", 1), ("BARR-C 5.5.a", "unused.h", 2)])

    def test_record_reports_share_bitfield_failure_with_5_3_a(self):
        self.assertEqual(record_bytes.RULES, ("5.5.a", "5.5.b"))
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine={"cppcheck":"test", "record_rules":record_bytes.RULES, "sign_rules":signedness.RULES},
                       specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            save(root / "run.json", run)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            for code, failed in [
                ("struct item { unsigned flag; };", None),
                ("struct item { unsigned flag : 1; };", "5.5.b"),
                ("struct item { unsigned flag; } data;\nchar *bytes = (char *)&data;", "5.5.a"),
                ("unsigned flag;\nchar *bytes = (char *)&flag;", None),
            ]:
                signs = {}
                targets, hits = self.inspect(code + "\n", sign_targets=signs)
                self.assertEqual(targets, {"5.5.a":int("bytes" in code), "5.5.b":1})
                save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                     sign_targets=signs, record_targets=targets, max_depth=0, syntax="PASS", analysis="COMPLETE"))
                with redirect_stdout(StringIO()) as output:
                    self.assertEqual(finish(root), int(bool(failed)))
                data = read(root / "result.json")
                barr = data["families"]["barr"]
                checks = barr["record_checks"]
                self.assertEqual(checks, data["cases"][0]["record_checks"])
                self.assertEqual(checks["5.5.b"], barr["sign_checks"]["5.3.a"])
                self.assertEqual(len(read(folder / "verdict.json")["findings"]), int(bool(failed)))
                html = (root / "report.html").read_text(encoding="utf-8")
                payload = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
                self.assertEqual(payload["families"]["barr"]["record_checks"], checks)
                for key, count in targets.items():
                    status = "FAIL" if key == failed else "PASS" if count else "NOT_APPLICABLE"
                    self.assertEqual(checks[key], dict(status=status, targets=count, failed=int(key == failed)))
                    label = {"FAIL":"NG", "PASS":"OK"}.get(status, status)
                    line = next(s for s in output.getvalue().splitlines() if s.startswith(f"BARR-C {key} "))
                    self.assertIn(f"{label} targets {count}", line)
                    self.assertEqual(line.endswith("(project policy)"), key == "5.5.a")
            del run["engine"]["record_rules"]
            save(root / "run.json", run)
            _, hits = self.inspect("struct item { unsigned flag : 1; };\n", sign_targets=signs)
            save(folder / "analysis.json", dict(issues=hits, manifest="probe", input_count=1,
                 sign_targets=signs, max_depth=0, syntax="PASS", analysis="COMPLETE"))
            with redirect_stdout(StringIO()):
                self.assertEqual(finish(root), 1)
            barr = read(root / "result.json")["families"]["barr"]
            self.assertEqual(barr["sign_checks"]["5.3.a"]["status"], "FAIL")
            checks = barr["record_checks"]
            self.assertEqual({k:v["status"] for k,v in checks.items()}, dict.fromkeys(record_bytes.RULES, "NOT_RUN"))

    def test_interrupted_analysis_cannot_pass_record_checks(self):
        families, _ = summarize([{"spec":{}, "findings":[], "complete":False}], False, has_records=True)
        checks = families["barr"]["record_checks"]
        self.assertEqual({k:v["status"] for k,v in checks.items()}, dict.fromkeys(record_bytes.RULES, "INCOMPLETE"))


if __name__ == "__main__":
    unittest.main()

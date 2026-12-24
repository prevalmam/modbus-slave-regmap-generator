"""Exercise the saved-run report without requiring Doxygen or a browser."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest

from cases import HERE, read
from engine import save
from report import finish


class CommentTagReport(unittest.TestCase):
    def report(self, tags):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            engine = {"cppcheck":"test"}
            run = dict(mode="quick", matrix=read(HERE / "matrix.json"), generator_sha256="probe",
                       engine=engine, specs=[dict(id="sample", kind="sample")], generation={"sample":{}})
            folder = root / "cases" / "sample"
            folder.mkdir(parents=True)
            save(folder / "modbus_manifest.json", dict(body_sha256="probe", files={}))
            save(folder / "modbus_design_decisions.json", {"rules":[]})
            raw = dict(issues=[], manifest="probe", input_count=1, max_depth=0, syntax="PASS", analysis="COMPLETE")
            if tags is not None:
                engine["tag_rules"] = ["COMMENT-002"]
                raw.update(comment_tags=tags, tag_targets={"COMMENT-002":len(tags)})
            save(root / "run.json", run)
            save(folder / "analysis.json", raw)
            with redirect_stdout(StringIO()) as output:
                self.assertEqual(finish(root), 0)
            html = (root / "report.html").read_text(encoding="utf-8")
            data = json.loads(html.split('id="payload">', 1)[1].split("</script>", 1)[0])
            return output.getvalue(), data, html

    def test_tags_round_trip_without_injection_or_todo_failure(self):
        text = "説明 </script><script>throw 1</script> & <b>"
        tags = [dict(file="sample.h", line=i, tag=k, text=text)
                for i, k in enumerate(("pre", "see", "note", "warning", "todo"), 1)]
        output, data, html = self.report(tags)
        self.assertIn("COMMENT-002 OK targets 5 failed 0", output)
        self.assertEqual(data["status"], "PASS")
        self.assertEqual(data["cases"][0]["comment_tags"], tags)
        self.assertNotIn(text, html)
        self.assertEqual(data["cases"][0]["tag_checks"], data["families"]["custom"]["tag_checks"])
        # Exercise the HTML's actual row grouping, including a repeated template
        # location in a second configuration and a case from an older run.
        script = html.split("<script>", 1)[1].split("</script>", 1)[0]
        model = script[script.index("const tagLabels="):script.index("const comments=commentRows(")]
        js = """
const cases=JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const compact=s=>s;
""" + model + """
const rows=commentRows([...cases,{id:'second',comment_tags:cases[0].comment_tags},{id:'old'}]);
console.log(JSON.stringify(rows.map(r=>[r.values,r.detail()])));
"""
        result = subprocess.run(["node", "-e", js], input=json.dumps(data["cases"]),
                                encoding="utf-8", capture_output=True, check=True)
        rows = json.loads(result.stdout)
        self.assertCountEqual([r[0][0] for r in rows], ["@" + t["tag"] for t in tags])
        values, detail = rows[0]
        self.assertEqual(values, ["@todo", "要確認", "sample.h", "5", "2", text])
        self.assertEqual(detail[1], text)
        self.assertIn("sample", detail[2])
        self.assertIn("second", detail[2])

    def test_pre_tag_run_is_not_reported_as_clean(self):
        output, data, _ = self.report(None)
        self.assertIn("COMMENT-002 NOT_RUN", output)
        self.assertEqual(data["families"]["custom"]["tag_checks"]["COMMENT-002"]["status"], "NOT_RUN")
        self.assertFalse(data["cases"][0].get("comment_tags"))

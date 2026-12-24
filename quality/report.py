"""Render a standalone report from the saved run. No source regeneration."""
import base64
from html import escape
import json
from pathlib import Path
from cases import HERE
from evaluate import evaluate, EXIT

LABEL = {"NOT_APPLICABLE":"対象なし", "NOT_RUN":"未実施", "CHECKED":"実施", "PASS":"合格", "REVIEW":"要確認", "FAIL":"不合格", "INCOMPLETE":"未完",
         "ACCEPTED":"許容", "INFO":"情報"}


def render(data, results, target):
    fonts = HERE.parent / "src/editor/fonts"
    style, licenses = "", ""
    for name, family in [("noto-sans-jp","Noto Sans JP"), ("noto-sans-mono","Noto Sans Mono")]:
        payload = base64.b64encode((fonts / (name+".woff2")).read_bytes()).decode("ascii")
        style += f'@font-face{{font-family:"{family}";src:url(data:font/woff2;base64,{payload})}}\n'
        licenses += "<pre hidden>" + escape((fonts / (name+"-OFL.txt")).read_text(encoding="utf-8")) + "</pre>"
    groups = {}
    rows = []
    for case in results:
        items = []
        for hit in case["findings"]:
            key = (hit["status"],hit["diagnostic"],hit["file"],hit["reason"])
            idx = groups.setdefault(key,len(groups))
            items.append([idx, hit["line"], hit["column"], hit["source"].strip()])
        rows.append(items)
    lookup = {tuple(g[k] for k in ("status","diagnostic","file","reason")): g for g in data["groups"]}
    payload = dict(data, labels=LABEL, groups=[lookup[k] for k in groups], rows=rows)
    text = json.dumps(payload, ensure_ascii=False, separators=(",",":")).replace("<",r"\u003c")
    html = (HERE / "report.html.in").read_text(encoding="utf-8")
    html = html.replace("@@FONTS@@", style).replace("@@LICENSES@@", licenses).replace("@@DATA@@",text)
    target.write_text(html, encoding="utf-8", newline="\n")


def finish(out):
    data, results = evaluate(out)
    render(data, results, out / "report.html")
    width = data["families"]["barr"].get("line_width")
    if width:
        label = {"PASS":"OK", "FAIL":"NG"}.get(width["status"], width["status"])
        print("BARR-C 1.2.a", label, "lines", width["lines"], "accepted", width["accepted"], "failed", width["failed"])
    barr = data["families"]["barr"]
    for key, check in (barr["language_checks"] | barr["brace_checks"] | barr["paren_checks"] | barr["cast_checks"]
                       | barr["keyword_checks"] | barr["parameter_checks"] | barr["comment_checks"]
                       | barr["spacing_checks"] | barr["byte_checks"] | barr["file_name_checks"]
                       | barr["header_checks"] | barr["module_checks"] | barr["banner_checks"] | barr["type_checks"]
                       | barr["width_checks"] | barr["sign_checks"] | barr["float_checks"]
                       | barr["record_checks"] | barr["bool_checks"] | barr["function_name_checks"]
                       | barr["variable_name_checks"] | barr["pointer_checks"] | barr["prefix_checks"]
                       | barr["control_checks"]).items():
        label = {"PASS":"OK", "FAIL":"NG"}.get(check["status"], check["status"])
        print("BARR-C", key, label, "targets", check["targets"], "accepted", check.get("accepted", 0),
              "failed", check["failed"], end=" (project policy)\n" if key in
              ("3.3.c", "4.1.b", "4.3.c", "5.1.a", "5.2.a", "5.2.c", "5.4.b", "5.5.a", "5.6.a", "7.1.o") else "\n")
    custom = data["families"]["custom"]
    for key, check in (custom.get("storage_checks", {}) | custom.get("tag_checks", {})).items():
        label = {"PASS":"OK", "FAIL":"NG"}.get(check["status"], check["status"])
        print(key, label, "targets", check["targets"], "failed", check["failed"])
    print(data["status"],data["counts"],out / "report.html")
    return EXIT[data["status"]]


if __name__ == "__main__":
    import sys
    sys.exit(finish(Path(sys.argv[1])))

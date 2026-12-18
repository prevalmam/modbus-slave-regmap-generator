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
    print(data["status"],data["counts"],out / "report.html")
    return EXIT[data["status"]]


if __name__ == "__main__":
    import sys
    sys.exit(finish(Path(sys.argv[1])))

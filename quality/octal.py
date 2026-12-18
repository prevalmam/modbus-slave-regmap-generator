"""NUM-001: reject octal integer tokens in the generated C and headers."""
from bisect import bisect_right
import re
from pathlib import Path

from cases import HERE, read


def load_numeric_rule(path=HERE / "numeric_rule.json"):
    rule = read(path)
    if rule != {"id": "NUM-001", "engine": "python", "check": "octal-integer",
                "severity": "error", "allow_deviation": False}:
        raise ValueError("Invalid NUM-001 configuration")
    return rule


# Match complete preprocessing numbers, including signs in decimal exponents.
# Check the source tokens before expansion so unused #defines are covered too.
TOKENS = re.compile(
    r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\''
    r'|[A-Za-z_]\w*|(?P<number>\.?\d(?:[eEpP][+-]|[\w.])*)', re.S | re.ASCII)
OCTAL = re.compile(r"0[0-7]+(?:[uU][lL]?|[lL][uU]?)?")


def check_octal(work, files, rule):
    issues = []
    for name in files:
        path = work / name
        raw = path.read_text(encoding="utf-8")
        # C89 replaces ??/ with a backslash before line splicing. Keep the
        # original offset of each removed sequence for physical diagnostics.
        trigraphs = [m.start() - 2 * i for i, m in enumerate(re.finditer(r"\?\?/", raw))]
        source = raw.replace("??/", "\\")
        splices = [m.start() - 2 * i for i, m in enumerate(re.finditer(r"\\\n", source))]
        source = source.replace("\\\n", "")
        for m in TOKENS.finditer(source):
            if not m.lastgroup or not OCTAL.fullmatch(m[0]):
                continue
            pos = m.start() + 2 * bisect_right(splices, m.start())
            pos += 2 * bisect_right(trigraphs, pos)
            start = raw.rfind("\n", 0, pos) + 1
            end = raw.find("\n", pos)
            issues.append(dict(diagnostic="octal-integer", custom=rule["id"],
                               file=Path(name).name, line=raw.count("\n", 0, pos) + 1,
                               column=pos - start + 1, severity=rule["severity"],
                               source=raw[start:end if end >= 0 else len(raw)].strip(),
                               message=f"8進整数定数 {m[0]} を10進数または16進数で表してください"))
    return issues


def verify_octal(work, rule):
    (work / "octal.h").write_text("#define BAD 010U\n", encoding="utf-8")
    (work / "octal.c").write_text('int x = 0U; /* 010 */\nint y = 0\\\n10L;\n', encoding="utf-8")
    hits = check_octal(work, ["octal.h", "octal.c"], rule)
    if [(h["file"], h["line"]) for h in hits] != [("octal.h", 1), ("octal.c", 2)]:
        raise ValueError("NUM-001 octal integer self-test failed")

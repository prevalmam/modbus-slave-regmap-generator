"""BARR-C 1.7. Keep FLOW-003 and FLOW-005 as the sole flow diagnostics."""
from pathlib import Path

from octal import matching_tokens

STORAGE = {"auto": "1.7.a", "register": "1.7.b"}
RULES = {"1.7.a": "auto", "1.7.b": "register", "1.7.c": "goto", "1.7.d": "continue"}
FLOW = {"1.7.c": "FLOW-003", "1.7.d": "FLOW-005"}


def check_keywords(sources):
    issues = []
    for path, lines in sources.items():
        raw = "\n".join(lines)
        for token, pos in matching_tokens(raw, lambda m: m[0] in STORAGE):
            key = STORAGE[token]
            n = raw.count("\n", 0, pos)
            issues.append(dict(diagnostic="barr-c-" + key, custom="BARR-C " + key,
                               file=Path(path).name, line=n+1, column=pos-raw.rfind("\n", 0, pos),
                               source=lines[n].strip(), severity="error",
                               message=f"{token} は使用できません"))
    return issues

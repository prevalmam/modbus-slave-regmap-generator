"""Recognize common C statements in comments, without parsing prose as C."""
from bisect import bisect_right
from pathlib import Path
import re

from cases import HERE, read
from preprocessor import LEX, NAME


def load_comment_rule():
    rule = read(HERE / "comment_rule.json")
    if rule != dict(id="COMMENT-001", engine="python", check="commented-code",
                    severity="error", allow_deviation=False):
        raise ValueError("Invalid COMMENT-001 policy")
    return rule


TARGET = rf"(?:\*\s*)?{NAME}(?:\s*(?:(?:->|\.)\s*{NAME}|\[[^\];]*\]))*"
CALL = rf"(?:\(\s*void\s*\)\s*)?{TARGET}\s*\([^;{{}}]*\)"
UPDATE = rf"(?:\+\+|--)\s*{TARGET}|{TARGET}\s*(?:\+\+|--)"
ASSIGN = rf"{TARGET}\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)\s*[^;{{}}]+"
DECL = (rf"(?:(?:static|extern|const|volatile|signed|unsigned)\s+)*"
        rf"(?:void|char|short|int|long|float|double|{NAME}_t|(?:struct|enum)\s+{NAME})"
        rf"(?:\s+|\s*\*+\s*){NAME}(?:\s*\[[^\];]*\])*(?:\s*=\s*[^;{{}}]+)?")
JUMP = rf"return\b(?:\s+[^;{{}}]+|\([^;{{}}]*\))?|break|continue|goto\s+{NAME}"
STATEMENT = re.compile(rf"(?<!\w)(?:{CALL}|{UPDATE}|{ASSIGN}|{DECL}|{JUMP})\s*;")
BLOCK = re.compile(r"(?:if|while|for|switch)\s*\([^{}]+\)\s*\{.*\}", re.S)
DIRECTIVE = re.compile(r"#\s*(?:define|undef|include|if|ifdef|ifndef|else|elif|endif|pragma)\b")
FRAGMENT = re.compile(r"\b(?:if|while|for|switch)\s*\(")


def classify(body):
    # Strip common comment margins; quoted examples cannot supply code tokens.
    text = LEX.sub("0", re.sub(r"^\s*\*(?=\s)", "", body, flags=re.M)).strip()
    if not text:
        return None
    if DIRECTIVE.match(text) or BLOCK.fullmatch(text):
        return "error"
    pos = 0
    for match in STATEMENT.finditer(text):
        if text[pos:match.start()].strip():
            return "warning"
        pos = match.end()
    if pos:
        return "warning" if text[pos:].strip() else "error"
    if DIRECTIVE.search(text) or FRAGMENT.search(text):
        return "warning"
    if "@no_action" in text and re.search(rf"(?:{CALL}|{UPDATE}|{ASSIGN}|{DECL}|\b(?:return|break|continue|goto)\b)", text):
        return "warning"
    return None


def check_comments(work, files, rule):
    issues = []
    for name in files:
        raw = (work / name).read_text(encoding="utf-8-sig")
        # Logical lines for tokenization, physical locations for the report.
        parts = re.split(r"(?:\\|\?\?/)\n", raw)
        offsets = []
        end = 0
        for part in parts[:-1]:
            end += len(part)
            offsets.append(end)
        code = "".join(parts)
        for match in LEX.finditer(code):
            token = match[0]
            if not token.startswith("/"):
                continue
            level = classify(token[2:-2] if token.startswith("/*") else token[2:])
            if level is None:
                continue
            start = match.start()
            spliced = bisect_right(offsets, start)
            line = 1 + code.count("\n", 0, start) + spliced
            line_start = max(code.rfind("\n", 0, start) + 1, offsets[spliced - 1] if spliced else 0)
            review = level == "warning"
            issues.append(dict(diagnostic="comment-code-review" if review else rule["check"],
                               custom=rule["id"], severity="warning" if review else rule["severity"],
                               file=Path(name).name, line=line, column=start - line_start + 1,
                               source=token.strip(), message="処理をコメントで残していないか確認してください" if review
                               else "コメントアウトした処理を削除してください"))
    return issues

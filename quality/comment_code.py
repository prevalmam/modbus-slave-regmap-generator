"""Recognize common C statements in comments, without parsing prose as C."""
from pathlib import Path
import re

from cases import HERE, read
from octal import logical_source
from preprocessor import LEX, NAME

RULES = ("2.1.b",)
RULE = "BARR-C 2.1.b"
FORBIDDEN = re.compile(r"/\*|//|\\")
SPLICE = re.compile(r"(?:\\|\?\?/)\n")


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


def forbidden_positions(raw, physical, start, body):
    # The opening and closing delimiters are outside the body. Capture even
    # a splice immediately after the opener or just before the closing star.
    left = physical(start - 1) + 1
    right = physical(start + len(body))
    positions = [(m.start(), "\\") for m in SPLICE.finditer(raw, left, right)]
    positions.extend((physical(start + m.start()), m[0]) for m in FORBIDDEN.finditer(body))
    return sorted(positions)


def check_comments(work, files, rule, comment_targets=None):
    issues = []
    for name in files:
        raw = (work / name).read_text(encoding="utf-8-sig")
        code, physical = logical_source(raw)
        for match in LEX.finditer(code):
            token = match[0]
            if not token.startswith("/"):
                continue
            body = token[2:-2] if token.startswith("/*") else token[2:]
            if comment_targets is not None:
                comment_targets["2.1.b"] += 1
                for pos, symbol in forbidden_positions(raw, physical, match.start() + 2, body):
                    left = raw.rfind("\n", 0, pos) + 1
                    right = raw.find("\n", pos)
                    issues.append(dict(diagnostic="barr-c-2.1.b", custom=RULE,
                                       file=Path(name).name, line=1 + raw.count("\n", 0, pos),
                                       column=pos - left + 1, severity="error",
                                       source=raw[left:right if right >= 0 else len(raw)].strip(),
                                       message=f"コメント本文に {symbol} は使用できません"))
            level = classify(body)
            if level is None:
                continue
            start = physical(match.start())
            line = 1 + raw.count("\n", 0, start)
            line_start = raw.rfind("\n", 0, start) + 1
            review = level == "warning"
            issues.append(dict(diagnostic="comment-code-review" if review else rule["check"],
                               custom=rule["id"], severity="warning" if review else rule["severity"],
                               file=Path(name).name, line=line, column=start - line_start + 1,
                               source=token.strip(), message="処理をコメントで残していないか確認してください" if review
                               else "コメントアウトした処理を削除してください"))
    return issues

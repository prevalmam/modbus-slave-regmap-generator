"""COMMENT-002: validate the agreed Doxygen markers, retaining valid descriptions."""
from pathlib import Path
import re

from octal import logical_source
from preprocessor import LEX

RULE = "COMMENT-002"
RULES = (RULE,)
TAGS = ("warning", "note", "todo", "pre", "see")
# Other commands such as @file also terminate a description. A former
# uppercase colon label (or a case variant) is a candidate without the @.
MARKER = re.compile(r"(?<![\w@])(?:@[ \t]*[a-z_]\w*|(?:warning|note|todo|pre|see)(?=[ \t]*[:：]))",
                    re.IGNORECASE | re.ASCII)


def description(body):
    lines = re.sub(r"^[ \t]*\*[ \t]?", "", body, flags=re.MULTILINE).splitlines()
    # These paragraph commands stop at a blank line, even within one block.
    parts = []
    for i, line in enumerate(lines):
        if line.strip():
            parts.append(line.strip())
        elif i:
            break
    return " ".join(parts)


def check_tags(work, files, targets, tags):
    issues = []
    targets[RULE] = 0
    for path in sorted(files):
        raw = (work / path).read_text(encoding="utf-8-sig")
        code, physical = logical_source(raw)
        for comment in LEX.finditer(code):
            token = comment[0]
            if not token.startswith("/"):
                continue
            body = token[2:-2] if token.startswith("/*") else token[2:]
            markers = list(MARKER.finditer(body))
            for index, marker in enumerate(markers):
                tag = marker[0].lstrip("@ \t").lower()
                if tag not in TAGS:
                    continue
                targets[RULE] += 1
                end = markers[index + 1].start() if index + 1 < len(markers) else len(body)
                remainder = body[marker.end():end]
                text = description(remainder)
                pos = physical(comment.start() + 2 + marker.start())
                file = Path(path).name
                line = raw.count("\n", 0, pos) + 1
                if not token.startswith("/**") or token.startswith("/***"):
                    message = "定型タグは /** ... */ 形式のコメントに記述してください"
                elif marker[0] != "@" + tag or text.startswith((":", "：")):
                    message = f"タグは小文字の @{tag} とし、コロンを付けないでください"
                elif not text or not remainder[0].isspace():
                    message = f"@{tag} の後に空白または改行と説明を入れてください"
                else:
                    tags.append(dict(file=file, line=line, tag=tag, text=text))
                    continue
                left = raw.rfind("\n", 0, pos) + 1
                right = raw.find("\n", pos)
                issues.append(dict(diagnostic="comment-tag-format", custom=RULE, severity="error",
                                   file=file, line=line, column=pos - left + 1,
                                   source=raw[left:right if right >= 0 else len(raw)].strip(),
                                   message=message))
    return issues

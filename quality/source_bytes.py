"""BARR-C 3.5.a and 3.6.a/b, before universal newline conversion."""
from pathlib import Path
import re

TAB, NEWLINE, CONTROL = RULES = ("3.5.a", "3.6.a", "3.6.b")
LINES = re.compile(rb"([^\r\n]*)(\r\n?|\n|\Z)")
# CR and LF belong to LINES. FF is allowed, and TAB has its own diagnostic.
FORBIDDEN = re.compile(rb"[\x00-\x09\x0b\x0e-\x1f\x7f]")


def check_bytes(work, files):
    issues = []
    for name in files:
        raw = (work / name).read_bytes()
        for line, match in enumerate(LINES.finditer(raw), 1):
            data, ending = match.groups()
            if not match[0] or (ending == b"\n" and not FORBIDDEN.search(data)):
                continue
            text = data.decode("utf-8")
            source = re.sub(r"[\x00-\x1f\x7f]", lambda m: f"\\x{ord(m[0]):02X}", text)

            def reject(key, column, message):
                issues.append(dict(custom="BARR-C " + key, diagnostic="barr-c-" + key,
                                   file=Path(name).name, line=line, column=column,
                                   source=source, severity="error", message=message))

            for hit in FORBIDDEN.finditer(data):
                # Display the character position, not the byte offset in UTF-8.
                column = len(data[:hit.start()].decode("utf-8")) + 1
                if hit[0] == b"\t":
                    reject(TAB, column, "タブ文字をスペースに置き換えてください")
                else:
                    reject(CONTROL, column, f"ASCII 制御文字 0x{hit[0][0]:02X} を削除してください")
            if ending != b"\n":
                # A final CR already identifies the incorrect line ending.
                label = "CRLF" if ending == b"\r\n" else "CR" if ending else None
                reject(NEWLINE, len(text) + 1, f"改行を {label} から LF に変更してください" if label
                       else "ファイルの末尾に LF を追加してください")
    return issues

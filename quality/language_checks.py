"""BARR-C 1.1.c/d on the generated C/H, before macro expansion."""
import re
from pathlib import Path

from identifiers import POLICY
from preprocessor import LEX, NAME, logical_lines


EXTENSIONS, MACROS = RULES = ("1.1.c", "1.1.d")
KEYWORDS = frozenset(POLICY["keywords"].split())
# Some compilers accept these spellings even in strict C89 mode.
EXTENSION_WORDS = frozenset("""
    asm __asm __asm__ _asm __attribute __attribute__ __declspec _Pragma __pragma
    __interrupt __interrupt__ __interrupt_func __no_init __root __persistent
    __data16 __data20 __near __far __inline __inline__ __forceinline
    typeof __typeof __typeof__ __extension__ __builtin_offsetof
    __restrict __restrict__ __alignof __alignof__ __int128 __thread
""".split())
DEFINE = re.compile(rf"#\s*define\s+({NAME})\b")
PRAGMA = re.compile(r"#\s*pragma\b")
WORD = re.compile(NAME)
OPERATOR = re.compile(r"(?:<<=?|>>=?|\+\+|--|->|&&|\|\||[+\-*/%&|^=!<>]=?|[~?:.()]|##?)")


def changes_syntax(macro, code):
    """Separate a renamed language element from a plain PP-002 formatting error."""
    if macro[1] in KEYWORDS:
        return True
    body = code[macro.end():]
    if body.startswith("("):  # Skip a function-like macro's parameters.
        body = body.partition(")")[2]
    body = body.strip()
    return (any(w in KEYWORDS for w in WORD.findall(body))
            or any(c in body for c in "{}[];") or bool(OPERATOR.fullmatch(body)))


def check_language(work, files, issues, targets):
    """Link existing diagnostics by source location, even on a PP/NAME failure."""
    targets.update({EXTENSIONS: len(files), MACROS: 0})
    existing = {(h["file"], h["line"], h["custom"]): h for h in issues
                if h.get("custom") in ("PP-001", "PP-002", "NAME-001", "NAME-002")}
    hits = []
    for path in sorted(files):
        name = Path(path).name
        text = (work / path).read_text(encoding="utf-8-sig")
        for n, line in logical_lines(text):
            if re.match(r"#\s*include\b", line):
                continue
            code = LEX.sub(" ", line)
            macro = DEFINE.match(code)
            if macro:
                targets[MACROS] += 1
            rules = []
            extension = next((word for word in WORD.findall(code) if word in EXTENSION_WORDS), None)
            if extension or PRAGMA.match(code):
                rules.append(EXTENSIONS)
            # PP-002 already rejects nonconstant replacements, including aliases
            # for operators and braces. NAME-002 also covers keyword macro names.
            if macro and changes_syntax(macro, code):
                rules.append(MACROS)
            if not rules:
                continue
            owner = next((existing[name, n, key] for key in ("PP-002", "PP-001", "NAME-002", "NAME-001")
                          if (name, n, key) in existing), None)
            if owner is not None:
                owner.setdefault("barr_rules", []).extend(rules)
                continue
            # A prior PP failure can prevent the normal identifier check.
            message = (f"処理系固有の構文 {extension or '#pragma'} は使用できません"
                       if EXTENSIONS in rules else f"マクロ {macro[1]} で C のキーワードや構文を置き換えないでください")
            hits.append(dict(diagnostic="barr-c-" + rules[0], custom="BARR-C " + rules[0],
                             file=name, line=n, column=1, source=line, severity="error", message=message,
                             barr_rules=rules))
    return hits

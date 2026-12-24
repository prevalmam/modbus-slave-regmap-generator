"""BARR-C 1.2.a. Inspect physical lines before expansion, including comments."""
from pathlib import Path
import re

from preprocessor import NAME, constant_dependencies

RULE = "BARR-C 1.2.a"
DIAGNOSTIC = "barr-c-1.2.a"
LIMIT = 80
POLICY = {"rule": RULE, "columns": LIMIT, "tab_width": 4}
REASONS = {
    "long_operand": "分割後に残った単独の識別子を含む行",
    "long_declarator": "戻り値の型と関数名、または単独の宣言",
    "long_macro": "単一のマクロ定義",
}

# Match only an already isolated fragment, never a substring of an expression.
# The generator emits one type name with optional qualifiers and pointers.
TYPE = rf"(?:const )?{NAME}(?: ?\*+)?"
DECLARATION = re.compile(
    rf"(?:(?:extern|static) )?(?:const )?{NAME}(?: \**|\* | ?\* ?const ){NAME}(?: ?\(|[,;]|\);?)")
OPERAND = re.compile(
    rf"(?:(?:return|if|=|\||&|\^|\+|-|&&|\|\||==|!=|<=|>=|<|>|<<|>>|\?|:) )?"
    rf"(?:\({TYPE}\))?\(*[~!&*-]?(?:sizeof\()?{NAME}(?:\])?"
    rf"(?:(?:\.|->){NAME})*(?:\(|(?:\(\))?[\])]*[,;]?)")
LABEL = re.compile(rf"case {NAME}:|/\* {NAME} \*/")
MASK_START = re.compile(rf"#define MODBUS_USED_{NAME}_BITS \\")
MASK_TERM = re.compile(rf"\(?{NAME}_MASK(?: \| \\|\))")


def line_form(line, casts, mask_term=False):
    """Keep the exceptions local even when adjacent lines share an identifier."""
    text = line.lstrip()
    if not text or line != line.rstrip():
        return "line_too_long"
    if mask_term:
        return "long_macro" if MASK_TERM.fullmatch(text) else "line_too_long"
    if MASK_START.fullmatch(text):
        return "long_macro"
    macro = re.fullmatch(rf"#define ({NAME}) +(\(.+\))", text)
    if (macro and len(" ".join(text.split())) > LIMIT
            and constant_dependencies(macro[2], casts) is not None):
        return "long_macro"
    if DECLARATION.fullmatch(text) and not text.startswith(("return ", "case ")):
        return "long_declarator"
    if OPERAND.fullmatch(text) or LABEL.fullmatch(text):
        return "long_operand"
    return "line_too_long"


def check_lines(sources, casts):
    issues = []
    for path, lines in sources.items():
        mask_term = False
        for n, line in enumerate(lines, 1):
            width = len(line.expandtabs(POLICY["tab_width"]))
            if width > LIMIT:
                form = line_form(line, casts, mask_term)
                issues.append(dict(diagnostic=DIAGNOSTIC, custom=RULE, file=Path(path).name,
                                   line=n, column=LIMIT+1, source=line, width=width, line_form=form,
                                   severity="style", message=f"{RULE}  {width} 桁"))
            mask_term = line.endswith("\\") and (mask_term or bool(MASK_START.fullmatch(line)))
    return issues


def decide_line(hit, scenarios):
    form = hit["line_form"]
    if form not in REASONS:
        return "FAIL", f"{RULE}  80桁を超過。改行位置を確認してください"
    matches = [s for s in scenarios if s["given"]["facts"] == {"line_form": form}
               and s["when"]["facts"] == {"over_80": True}]
    if len(matches) == 1 and matches[0]["id"] == form and matches[0]["then"]["decision"] == "accepted":
        return "ACCEPTED", f"{RULE}  {REASONS[form]} ({form})"
    return "FAIL", f"{RULE}  許容条件の一致なし"

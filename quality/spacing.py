"""BARR-C spacing in the unexpanded C89 source and headers."""
from dataclasses import dataclass
from pathlib import Path
import re

from octal import TOKENS, logical_source
from line_width import LIMIT
import line_breaks
import indentation

(KEYWORD, ASSIGN, BINARY, UNARY, POINTER, CONDITIONAL, MEMBER, INDEX, PAREN, FUNCTION, ARGUMENT,
 CLAUSE, TERMINATOR, VARIABLE, FIELD, ALIGN, DIRECTIVE) = SPACE_RULES = (
    "3.1.a", "3.1.b", "3.1.c", "3.1.d", "3.1.e", "3.1.f", "3.1.g", "3.1.h", "3.1.i",
    "3.1.j", "3.1.k", "3.1.l", "3.1.m", "3.2.a", "3.2.b", "3.2.c", "3.2.d")
RULES = SPACE_RULES + line_breaks.RULES + indentation.RULES
BINARY_OPS = {"/", "%", "==", "!=", "<", ">", "<=", ">=", "<<", ">>", "^", "|", "&&", "||"}
TYPES = {"char", "short", "int", "long", "float", "double", "void", "signed", "unsigned",
         "const", "volatile", "size_t", "ptrdiff_t", "wchar_t", "intptr_t", "uintptr_t",
         "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t"}
TAGS = {"struct", "union", "enum"}
PREFIX = {"return", "sizeof", "case", "else", "do", "if", "while", "for", "switch"}
ASSIGNMENTS = {"=", "+=", "-=", "*=", "/=", "%=", "<<=", ">>=", "&=", "^=", "|="}
LHS = re.compile(r"\**[a-zA-Z_]\w*(?:(?:\.|->)\w+|\[(?:[^\[\];=]|\[[^\[\];=]+\])+\])*", re.ASCII)
KEYWORDS = {"if", "while", "for", "switch", "return"}
NON_FUNCTIONS = KEYWORDS | {"sizeof", "int", "short", "long", "float", "double", "char",
                            "signed", "unsigned", "void", "const", "volatile", "case"}
IDENTIFIER = re.compile(r"[a-zA-Z_]\w*", re.ASCII)
POINTER_ALIAS = re.compile(r"\s*\*+\s*(?:(?:const|volatile)\s+)*([a-zA-Z_]\w*)", re.ASCII)
POINTER_TYPE_END = re.compile(r"(?:\s*(?:\*|const\b|volatile\b))*\s*\)")
FUNCTION_MACRO = re.compile(r"[ \t]*define[ \t]+([a-zA-Z_]\w*)\(", re.ASCII)
DECLARATION = re.compile(
    r"(?P<indent> *)(?P<type>(?:(?:static|extern|const|volatile)[ \t]+)*"
    r"(?P<base>(?:(?:struct|union|enum)[ \t]+)?[a-zA-Z_]\w*)"
    r"(?:[ \t]+(?:int|long|short|char|double|const|volatile))*"
    r"(?:[ \t]*\*(?:[ \t]*(?:const|volatile)\b)*)*)"
    r"(?P<gap>[ \t]+)(?P<name>[a-zA-Z_]\w*(?:\[[^\];]*\])*)"
    r"(?:(?P<pad>[ \t]*)(?P<eq>=)[ \t]*(?P<rhs>[^;]+))?;[ \t]*", re.ASCII)
# Consume literals, comments and complete preprocessing numbers before looking
# for member operators. Keep newlines to recognize directive introducers.
LEX = re.compile(TOKENS.pattern + r"|\.\.\.|\+\+|--|->|&&|\|\||\?\?=|%:|<<=?|>>=?|[=!<>+*/%&^|-]=|\n|\S", TOKENS.flags)


def source_names(sources):
    # Collect typedefs before scanning operators: generated headers may be
    # supplied after their users. Skip struct fields and enum member lists.
    names, macros = set(TYPES), set()
    for raw in sources:
        if "typedef" not in raw and "define" not in raw:
            continue
        active = False
        depth = 0
        alias = None
        for match in LEX.finditer(logical_source(raw)[0]):
            token = match[0]
            if token in {"#", "??=", "%:"}:
                macro = FUNCTION_MACRO.match(match.string, match.end())
                if macro:
                    macros.add(macro[1])
            elif token == "typedef":
                active = True
            elif active:
                if token in ("{", "[", "("):
                    # typedef int (*callback)(int) has its name inside (*...).
                    if token == "(" and not depth:
                        pointer = POINTER_ALIAS.match(match.string, match.end())
                        if pointer:
                            alias = pointer[1]
                    depth += 1
                elif token in ("}", "]", ")"):
                    depth -= 1
                elif not depth and token in (",", ";"):
                    if alias:
                        names.add(alias)
                    alias = None
                    active = token != ";"
                elif not depth and IDENTIFIER.fullmatch(token):
                    alias = token
    return names, macros


def paren_kind(previous, code, end, macros):
    if previous == "#define":
        return "macro_parameters"
    if previous == "for":
        return "infinite" if code.startswith(";;)", end) else "for"
    if previous in ("if", "while", "switch"):
        return "condition"
    if previous == "sizeof":
        return "sizeof"
    if previous == "]" or previous == "(*fn)":
        return "function"
    if previous not in NON_FUNCTIONS and previous not in macros and IDENTIFIER.fullmatch(previous):
        return "function"
    return "pointer" if code.startswith("*", end) else "expression"


def space_before(code, start):
    # Indentation of a continuation line is outside the bracket/parenthesis.
    return (start > 0 and code[start-1].isspace()
            and bool(code[code.rfind("\n", 0, start)+1:start].strip()))


def following(raw, end):
    # Measure horizontal gaps on physical lines, even in continued macros.
    if raw.startswith(("\\\n", "??/\n"), end):
        return "\n"
    return raw[end:end+2]


def one_space(gap):
    return gap.startswith(" ") and not gap[1:].isspace()


def operator_rule(token, operand, questions):
    if token in BINARY_OPS or (operand and token in ("+", "-", "*", "&")):
        return BINARY
    if token in ("+", "-", "++", "--", "!", "~"):
        return UNARY
    if token == "?" or (token == ":" and questions):
        return CONDITIONAL
    return None


def check_operator(raw, pos, stop, key, postfix, check, declaration=False, aligned=False):
    after = following(raw, stop)
    if key == UNARY or (key == POINTER and not declaration):
        valid = not space_before(raw, pos) if postfix else after[:1] == "\n" or not after[:1].isspace()
        check(key, valid, "単項演算子とオペランドの間の空白を削除してください", pos)
    else:
        left = raw[raw.rfind("\n", 0, pos)+1:pos]
        valid = (not left.strip() or one_space(left[-2:][::-1])) and (
            aligned or after[:1] in ("", "\n") or one_space(after))
        message = ("ポインタ宣言の * の両側に半角スペースを1つ置いてください" if key == POINTER
                   else "二項演算子の両側に半角スペースを1つ置いてください" if key == BINARY
                   else "三項演算子の ? と : の両側に半角スペースを1つ置いてください")
        check(key, valid, message, pos)


@dataclass
class Declaration:
    kind: str
    start: int
    end: int
    row: re.Match


def collect_declaration(raw, pos, kind, types, rows):
    start = raw.rfind("\n", 0, pos) + 1
    end = raw.find("\n", pos)
    if end < 0:
        end = len(raw)
    line = raw[start:end]
    if "/*" in line or "//" in line:
        return
    row = DECLARATION.fullmatch(line)
    if row and (row["base"] in types or row["base"].endswith("_t")
                or row["base"].split()[0] in TAGS):
        rows.append(Declaration(kind, start, end, row))


def check_declarations(rows, check):
    group, padded = [], set()
    width = names = rhs = plain = 0

    def flush():
        if len(group) < 2:
            return
        for item in group:
            row = item.row
            if row["type"].endswith("*") and not row["gap"].strip(" "):
                padded.add(item.start + row.end("type") - 1)
            valid = row["gap"] == " " * (width + 1 - row.end("type"))
            if row["eq"] and row["pad"] and not row["pad"].strip(" "):
                padded.add(item.start + row.start("eq"))
                valid = valid and len(row["name"]) + len(row["pad"]) == names + 1
            check(item.kind, valid, f"宣言の名前を {width + 2} 桁目に揃え、初期化の = も揃えてください",
                  item.start + row.start("name"))

    for item in rows:
        row = item.row
        # Compute columns without old alignment padding. An uninitialized
        # array's length affects its own line but never the '=' column.
        name = len(row["name"])
        tail = len(row["rhs"].strip()) + 3 if row["eq"] else 0
        prefix = row.end("type")
        if group and (item.start != group[-1].end + 1 or group[-1].kind != item.kind
                      or row["indent"] != group[-1].row["indent"]
                      or max(width, prefix) + 1 + max(plain, name + 1,
                          max(names, name if tail else 0) + max(rhs, tail) + 1) > LIMIT):
            flush()
            group.clear()
            width = names = rhs = plain = 0
        group.append(item)
        width = max(width, prefix)
        plain = max(plain, name + 1)
        if tail:
            names, rhs = max(names, name), max(rhs, tail)
    flush()
    return padded


@dataclass
class Assignment:
    pos: int
    start: int
    end: int
    left_width: int
    gap: str
    right_ok: bool
    indent: int
    tail_width: int


def assignment(raw, pos, stop, independent):
    start = raw.rfind("\n", 0, pos) + 1
    end = raw.find("\n", stop)
    if end < 0:
        end = len(raw)
    left = raw[start:pos].rstrip()
    gap = raw[start + len(left):pos]
    after = following(raw, stop)
    right_ok = after[:1] in ("", "\n") or one_space(after)
    rhs = raw[stop:end].strip()
    indent = -1
    # Only isolated one-line statements qualify. Exclude declarations, for
    # clauses, continuation lines, and lines mixed with comments or other code.
    if (independent and left and LHS.fullmatch(left.lstrip()) and rhs.endswith(";")
            and ";" not in rhs[:-1] and "/*" not in raw[start:end] and "//" not in raw[start:end]):
        indent = len(left) - len(left.lstrip())
    return Assignment(pos, start, end, len(left), gap, right_ok, indent, stop - pos + 1 + len(rhs))


def check_assignments(rows, check, padded):
    # Recompute the group boundaries with normalized gaps. Existing padding
    # must not force a different split or disguise an incorrectly aligned row.
    group = []
    width = tail = 0

    def flush():
        aligned = len(group) > 1
        for item in group:
            before_ok = not item.left_width or item.gap == " " or item.pos in padded or (
                aligned and item.gap and not item.gap.strip(" "))
            check(ASSIGN, before_ok and item.right_ok,
                  "代入演算子の両側に半角スペースを1つ置いてください", item.pos)
            if aligned:
                check(ALIGN, not before_ok or item.left_width + len(item.gap) == width + 1,
                      f"代入演算子の先頭を {width + 2} 桁目に揃えてください", item.pos)

    for item in rows:
        if group and (item.indent < 0 or item.indent != group[-1].indent
                      or item.start != group[-1].end + 1
                      or max(width, item.left_width) + 1 + max(tail, item.tail_width) > LIMIT):
            flush()
            group.clear()
            width = tail = 0
        group.append(item)
        width = max(width, item.left_width)
        tail = max(tail, item.tail_width)
    flush()


def check_spacing(work, files, targets):
    issues = []
    sources = {name:(work / name).read_bytes().decode("utf-8-sig") for name in files}
    types, function_macros = source_names(sources.values())
    for name, original in sources.items():
        raw = original.replace("\r\n", "\n").replace("\r", "\n")
        code, physical = logical_source(raw)

        def check(key, valid, message, pos=None):
            targets[key] += 1
            if valid:
                return
            if pos is None:
                pos = physical(match.start())
            left = raw.rfind("\n", 0, pos) + 1
            end = raw.find("\n", pos)
            issues.append(dict(custom="BARR-C " + key, diagnostic="barr-c-" + key,
                               file=Path(name).name, line=raw.count("\n", 0, pos) + 1,
                               column=pos - left + 1, source=raw[left:end if end >= 0 else None],
                               severity="error", message=message))

        layout = line_breaks.LineBreaks(raw, physical, types, check)
        indent = indentation.Indentation(raw, physical, check)
        first, directive, skip = True, False, False
        independent, assignments = False, []
        declarations, pointers, tagged = [], [], False
        previous, stack, macros = "", [], function_macros.copy()
        previous_end, functions, pending = 0, {}, None
        operand, type_end, questions = False, False, 0
        saved_context, macro_name = None, False
        for match in LEX.finditer(code):
            token = match[0]
            if token == "\n":
                first, directive, skip = True, False, False
                if saved_context is not None:
                    previous, stack, operand, type_end, questions, previous_end = saved_context
                    saved_context, macro_name = None, False
                continue
            if token == line_breaks.MARKER:
                layout.markers += 1
            if token.startswith(("/*", "//")):
                indent.comment(*match.span())
                continue
            if skip:
                continue
            start, end = match.span()
            if first and token in {"#", "??=", "%:"}:
                first, directive = False, True
                pos = physical(start)
                check(DIRECTIVE, not pos or raw[pos-1] == "\n", "プリプロセッサ指令の # は1列目に置いてください")
                continue
            if first:
                independent = previous in ("", ";", "{", "}", ":") and saved_context is None
                if (independent and (not stack or stack[-1] in ("{", FIELD))
                        and (token in types or token in TAGS or token in ("static", "extern")
                             or token.endswith("_t"))):
                    collect_declaration(raw, physical(start), FIELD if stack and stack[-1] == FIELD
                                        else VARIABLE, types, declarations)
            first = False
            if directive:
                # Check replacement text, but not #if keywords or include paths.
                directive, skip = False, token != "define"
                if not skip:
                    saved_context = previous, stack, operand, type_end, questions, previous_end
                    operand, type_end, questions = False, False, 0
                    previous, stack, macro_name = "", [], True
                continue
            if macro_name:
                macros.add(token)
                macro_name = False
                if code.startswith("(", end):
                    previous = "#define"
                continue

            # Wait for the first token after the matching ')' before deciding
            # whether the named function starts a definition.
            if pending and saved_context is None:
                pos, gap = pending
                definition = token == "{" and not stack
                check(FUNCTION, gap == (" " if definition else ""),
                      "関数定義の関数名と ( の間に半角スペースを1つ置いてください" if definition
                      else "プロトタイプと呼び出しでは関数名と ( を密着させてください", pos)
                pending = None
            # Only a comma immediately inside a function argument list separates
            # arguments. Nested expressions, indexes and initializers have scopes.
            scope = stack[-1] if stack else None
            if saved_context is None:
                layout.observe(token, scope, previous, start)
                if token == "switch" or indent.stack or indent.pending:
                    indent.observe(token, len(stack), start, questions)
            if token == "(":
                stack.append(paren_kind(previous, code, end, macros))
                if (saved_context is None and stack[-1] == "function" and not type_end
                        and previous not in PREFIX and IDENTIFIER.fullmatch(previous)):
                    pos = physical(start)
                    functions[len(stack)] = (pos, raw[physical(previous_end-1)+1:pos])
            elif token == "{" and (previous in {"struct", "union"} or tagged):
                stack.append(FIELD)
            elif token in {"[", "{"}:
                stack.append(token)
            elif token in {")", "]", "}"} and stack:
                if token == ")" and scope == "function" and saved_context is None:
                    pending = functions.pop(len(stack), None)
                stack.pop()
            rule = operator_rule(token, operand, questions)
            if rule:
                check_operator(raw, physical(start), physical(end-1)+1, rule,
                               operand and token in ("++", "--"), check)
            elif token in ("*", "&"):
                # Multiplication and bitwise AND were classified above. A *
                # after a type declares a pointer unless it closes an abstract
                # type name such as (const char *) in a cast or sizeof.
                declaration = token == "*" and type_end
                if not declaration:
                    check_operator(raw, physical(start), physical(end-1)+1, POINTER, False, check)
                elif not POINTER_TYPE_END.match(code, end):
                    pointers.append(physical(start))
            if rule == CONDITIONAL:
                questions += 1 if token == "?" else -1
            elif token == ";":
                questions = 0

            # A cast closes with a type, not a value. In contrast, sizeof(T)
            # ends a value. Keep the previous state for both prefix and postfix
            # ++/--, so a following +, -, * or & is classified independently.
            if token == ")":
                operand = scope == "sizeof" or (
                    not type_end and scope not in ("condition", "for", "infinite", "macro_parameters"))
            elif token not in ("++", "--"):
                operand = token == "]" or token[0] in ("'", '"') or match.lastgroup == "number" or (
                    token not in PREFIX and IDENTIFIER.fullmatch(token) is not None)
            type_end = ((token in types and previous not in (".", "->")) or previous in TAGS
                        or (token == "*" and type_end))
            if type_end:
                operand = False
            tagged = previous in {"struct", "union"} and IDENTIFIER.fullmatch(token) is not None
            previous = "(*fn)" if token == ")" and scope == "pointer" else token
            previous_end = end

            if token in KEYWORDS:
                gap = following(raw, physical(end-1) + 1)
                after = gap[:1]
                if not after or after == "\n" or (token == "return" and after == ";"):
                    continue
                check(KEYWORD, one_space(gap),
                      f"{token} の直後に半角スペースを1つ入れてください")
            elif token in ASSIGNMENTS:
                assignments.append(assignment(raw, physical(start), physical(end-1) + 1,
                                              independent and scope in (None, "{") and saved_context is None))
            elif token in {".", "->"}:
                before = code[start-1] if start else ""
                after = code[end:end+1]
                check(MEMBER, not (before.isspace() or after.isspace()),
                      f"{token} の前後の空白を削除してください")
            elif token in {"[", "]"}:
                pos = physical(start)
                after = following(raw, pos+1)[:1]
                valid = token == "]" or after == "\n" or not after.isspace()
                check(INDEX, not space_before(raw, pos) and valid,
                      "添字の [ の直前と角括弧の内側の空白を削除してください")
            elif token in {"(", ")"}:
                pos = physical(start)
                after = following(raw, pos+1)[:1]
                valid = (after == "\n" or not after.isspace()) if token == "(" else not space_before(raw, pos)
                check(PAREN, valid, "丸括弧の内側の空白を削除してください")
            elif token == "," and scope == "function":
                gap = following(raw, physical(start) + 1)
                if gap[:1] in ("", "\n"):
                    continue
                check(ARGUMENT, one_space(gap),
                      "引数を区切るカンマの直後に半角スペースを1つ入れてください")
            elif token == ";" and scope in {"for", "infinite"}:
                gap = following(raw, physical(start) + 1)
                if scope == "for" and gap[:1] not in ("", "\n", ")"):
                    check(CLAUSE, one_space(gap),
                          "for の句を区切る ; の直後に半角スペースを1つ入れてください")
            elif token == ";":
                before = code[start-1] if start else ""
                check(TERMINATOR, not before.isspace(), "文末の ; の直前の空白を削除してください")
        if pending:
            pos, gap = pending
            check(FUNCTION, gap == "", "関数名と ( を密着させてください", pos)
        padded = check_declarations(declarations, check)
        for pos in pointers:
            check_operator(raw, pos, pos+1, POINTER, False, check, declaration=True, aligned=pos in padded)
        check_assignments(assignments, check, padded)
        layout.finish(original)
        indent.lines()
    return issues

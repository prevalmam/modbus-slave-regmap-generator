"""Validate the unexpanded generated C/H, including unused and continued macros."""
import re
from pathlib import Path

from cases import HERE, read
import float_checks


def load_policy():
    policy = read(HERE / "preprocessor_rules.json")
    if policy != {
        "PP-001": {"directives": ["include", "define", "ifndef", "endif"], "guard_only": True},
        "PP-002": {"constants_only": True, "casts": ["uint16_t", "uint32_t", "modbus_bool_t", "modbus_write_result_t"]},
        "PP-003": {"system": ["stdint.h", "string.h"], "generated_headers": True},
        "NUM-002": {"forbidden": ["INTn_C", "UINTn_C", "INTMAX_C", "UINTMAX_C"]},
    }:
        raise ValueError("Invalid preprocessor policy")
    return policy


# Translation order matters: line splicing comes before comments, comments before directives.
LEX = re.compile(r"""/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'""", re.S)
NAME = r"[A-Za-z_][a-zA-Z_0-9]*"
INTEGER = r"(?:0[xX][0-9a-fA-F]+|[0-9]+)(?:[uU][lL]?|[lL][uU]?)?"
TOKEN = re.compile(rf"{NAME}|{INTEGER}|<<|>>|\+\+|--|&&|\|\||\S")


def logical_lines(text):
    # Retain physical line numbers, including when a comment spans lines.
    text = text.replace("??=", "#").replace("??/", "\\")
    numbers, parts = [], []
    for n, line in enumerate(text.split("\n"), 1):
        if not parts or not parts[-1].endswith("\\"):
            numbers.append(n)
            parts.append(line)
        else:
            parts[-1] = parts[-1][:-1] + line
    cleaned = LEX.sub(lambda m: " " + "\n" * m[0].count("\n") if m[0].startswith("/") else m[0],
                      "\n".join(parts))
    for n, line in zip(numbers, cleaned.split("\n")):
        line = line.strip()
        if line:
            yield n, re.sub(r"^%:", "#", line)


def constant_dependencies(expr, casts):
    """Recognize the generator's parenthesized integer expressions. Never execute C."""
    tokens = TOKEN.findall(expr)
    if not tokens or tokens[0] != "(" or tokens[-1] != ")":
        return None
    refs = set()
    depth, operand, i = 0, True, 0
    while i < len(tokens):
        tok = tokens[i]
        if operand:
            if tok == "(":
                if i and i+2 < len(tokens) and tokens[i+1] in casts and tokens[i+2] == ")":
                    i += 2
                else:
                    depth += 1
            elif re.fullmatch(NAME, tok):
                refs.add(tok)
                operand = False
            elif re.fullmatch(INTEGER, tok):
                operand = False
            elif tok not in ("+", "-", "~", "!"):
                return None
        elif tok == ")":
            depth -= 1
            if depth < 0 or (depth == 0 and i != len(tokens)-1):
                return None
        elif tok in ("+", "-", "*", "/", "%", "<<", ">>", "&", "^", "|"):
            operand = True
        else:
            return None
        i += 1
    return refs if depth == 0 and not operand else None


def check_preprocessor(work, files, policy):
    allowed = {'"' + Path(p).name + '"' for p in files if p.endswith(".h")}
    allowed.update("<" + name + ">" for name in policy["PP-003"]["system"])
    issues, guards, definitions = [], {}, {}
    names = (name.replace("n", "[1-9][0-9]*") for name in policy["NUM-002"]["forbidden"])
    forbidden = re.compile(r"\b(?:" + "|".join(names) + r")\b", re.ASCII)

    def report(key, loc, message, guard_header=None):
        name, line, source = loc
        issues.append(dict(diagnostic="preprocessor-" + key, custom=key, severity="error",
                           file=name, line=line, column=1, source=source, message=message))
        if guard_header:
            issues[-1]["guard_header"] = guard_header

    for path in sorted(files):
        name = Path(path).name
        text = (work / path).read_text(encoding="utf-8-sig")
        lines = list(logical_lines(text))
        # Match the name before expansion, even when used as an alias or
        # separated from '(' by a newline. Exclude literals and header names.
        for n, line in lines:
            if "INT" not in line or re.match(r"#\s*include\b", line):
                continue
            for match in forbidden.finditer(LEX.sub(" ", line)):
                report("NUM-002", (name, n, line), f"標準整数定数マクロ {match[0]} を使用しないでください")
        if name.endswith(".h"):
            n, line = lines[0] if lines else (1, "")
            guard = re.fullmatch(rf"#\s*ifndef\s+({NAME})", line)
            if (guard and len(lines) >= 3 and re.fullmatch(r"#\s*define\s+" + guard[1], lines[1][1])
                    and re.fullmatch(r"#\s*endif", lines[-1][1])):
                if guard[1] in guards:
                    report("PP-001", (name, n, line), "ヘッダーガード名が重複しています", guard_header=name)
                guards.setdefault(guard[1], name)
                lines = lines[2:-1]
            else:
                report("PP-001", (name, n, line), "ヘッダー全体を同名の #ifndef と #define、末尾の #endif で囲んでください", guard_header=name)
        for n, line in lines:
            loc = (name, n, line)
            if not line.startswith("#"):
                continue
            directive = re.match(r"#\s*(\w*)", line)
            op = directive[1]
            rest = line[directive.end():].strip()
            if op == "include":
                if rest not in allowed:
                    report("PP-003", loc, "許可した標準ヘッダーか生成一覧内のヘッダーを直接指定してください")
            elif op == "define":
                macro = re.fullmatch(rf"({NAME})\s+(.+)", rest)
                if not macro:
                    report("PP-002", loc, "ガード以外のマクロは引数なしの定数式に限定してください")
                else:
                    key = macro[1]
                    if key in definitions:
                        report("PP-002", loc, "定数マクロの重複定義です")
                    definitions[key] = (constant_dependencies(macro[2], policy["PP-002"]["casts"]), loc)
            else:
                report("PP-001", loc, "条件分岐と許可リスト外の指令を使用できません")

    # Resolve forward references. A cycle, variable or unknown name cannot establish a constant.
    verified = set()
    while True:
        ready = {key for key, (refs, _) in definitions.items()
                 if key not in verified and refs is not None and refs <= verified}
        if not ready:
            break
        verified.update(ready)
    for key, (_, loc) in definitions.items():
        if key in guards:
            report("PP-001", loc, "ヘッダーガードと同じ名前の定数です", guard_header=guards[key])
        if key not in verified:
            report("PP-002", loc, "マクロには全体を括弧で囲んだ整数定数式を使ってください")
    return issues


# Source spelling is intentional. The AST alone cannot distinguish the
# project's public type contract from compatible native C types.
WIDTH, LENGTH, CHAR = WIDTH_RULES = ("5.2.a", "5.2.b", "5.2.c")
WIDTH_POLICY = {
    "id": "TYPE-003", "header": "modbus_reg_map_slave.h",
    "aliases": {"modbus_uint8_t": "unsigned char", "modbus_float32_t": "float"},
    "forbidden": ["signed", "unsigned", "short", "int", "long", "float", "double", "uint8_t"],
}


def check_width_types(work, files, targets=None, float_targets=None):
    rule = WIDTH_POLICY
    aliases = {f"typedef {native} {alias};": alias for alias, native in rule["aliases"].items()}
    forbidden = re.compile(r"\b(?:" + "|".join(rule["forbidden"]) + r"|u?int(?:_(?:fast|least)\d+|ptr|max)_t)\b", re.ASCII)
    issues, found, used = [], set(), set()
    bad_float_alias = False

    if targets is not None:
        targets.update(dict.fromkeys(WIDTH_RULES, len(files)))
    if float_targets is not None:
        float_targets[float_checks.RULE] = 0

    def reject(file, line, source, message, linked=()):
        issues.append(dict(diagnostic="scalar-width", custom=rule["id"], severity="error",
                           file=file, line=line, column=1, source=source, message=message,
                           barr_rules=[WIDTH, *linked]))

    def reject_char(file, line, source, message):
        issues.append(dict(diagnostic="barr-c-" + CHAR, custom="BARR-C " + CHAR, severity="error",
                           file=file, line=line, column=1, source=source, message=message))

    for path in sorted(files):
        name = Path(path).name
        text = (work / path).read_text(encoding="utf-8-sig")
        if float_targets is not None:
            float_checks.check_tokens(text, name, float_targets, issues)
        for n, line in logical_lines(text):
            if re.match(r"#\s*include\b", line):
                continue
            code = " ".join(LEX.sub(" ", line).split())
            if name == rule["header"] and code in aliases and code not in found:
                found.add(code)
            else:
                if code not in aliases:
                    used.update(set(TOKEN.findall(code)).intersection(aliases.values()))
                linked = []
                declares_float = code.startswith("typedef ") and code.endswith(" " + float_checks.ALIAS + ";")
                if declares_float or re.search(r"\bfloat\b", code):
                    linked.append(float_checks.RULE)
                if re.search(r"\b(?:short|long)\b", code):
                    linked.append(LENGTH)
                if re.search(r"\b(?:signed|unsigned) char\b", code):
                    linked.append(CHAR)
                elif "char" in code:
                    rest = re.sub(r"\bsizeof\s*\(\s*char\s*\)", "", code)
                    if re.search(rf"\bchar\b(?!\s*(?:\*|{NAME}\s*\[))", rest):
                        reject_char(name, n, line, "char は文字列用の配列・ポインタ・sizeof(char) に限定してください")
                if declares_float:
                    bad_float_alias = True
                    reject(name, n, line, "modbus_float32_t はマップヘッダーで float として一度だけ定義してください", linked)
                    continue
                if not forbidden.search(code):
                    continue
                reject(name, n, line, "数値には規定の幅付き型を使ってください", linked)
    for code in sorted(aliases.keys() - found):
        if bad_float_alias and aliases[code] == float_checks.ALIAS:
            continue  # Already diagnosed the malformed or misplaced typedef.
        if aliases[code] in used:
            linked = [float_checks.RULE] if aliases[code] == float_checks.ALIAS else []
            reject(rule["header"], 1, code, "規定の型定義を確認してください", linked)
    return issues

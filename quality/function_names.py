"""BARR-C 6.1.a-c, 6.1.e-g and 6.1.i for generated declarations."""
from pathlib import Path

from header_checks import INTERNAL
from identifiers import POLICY, violation
from octal import logical_source
from spacing import IDENTIFIER, LEX, TAGS, source_names

KEYWORD, LIBRARY, PREFIX = RESERVED_RULES = ("6.1.a", "6.1.b", "6.1.c")
FUNCTION, MACRO, SEPARATOR = "6.1.e", "6.1.f", "6.1.g"
PUBLIC = "6.1.i"
RULES = (*RESERVED_RULES, FUNCTION, MACRO, SEPARATOR, PUBLIC)
KEYWORDS = frozenset(" ".join([POLICY["keywords"], *POLICY["function_keywords"]]).split())
FUNCTIONS = frozenset(" ".join([*POLICY["functions"], *POLICY["function_library"]]).split())
QUALIFIERS = {"static", "extern", "inline", "const", "volatile", "restrict"}


def return_type(words, types):
    """Recognize the generator's scalar, typedef, tagged and pointer returns."""
    base = tag = False
    for word in words:
        if tag and IDENTIFIER.fullmatch(word):
            base, tag = True, False
        elif word in TAGS:
            tag = True
        elif word in QUALIFIERS or word == "*" and base:
            continue
        elif word in types or word.endswith("_t"):
            base = True
        else:
            return False
    return base and not tag


def declarations(raw, types):
    # Keywords are themselves invalid declarators. A successful Clang parse
    # cannot be required for this check, nor for a rejected #define F(...).
    code, physical = logical_source(raw)
    directive = None
    head = []
    candidate = None
    internal = set()
    for match in LEX.finditer(code):
        token = match[0]
        if token == "\n":
            directive = None
            continue
        if token.startswith(("/*", "//")):
            continue
        if token in ("#", "??=", "%:"):
            directive = "#"
            continue
        if directive is not None:
            if directive == "#":
                directive = token
            elif directive == "define":
                if IDENTIFIER.fullmatch(token):
                    yield token, physical(match.start()), True, code.startswith("(", match.end()), False
                directive = ""
            continue
        if candidate:
            # T (*fn)(...) declares a pointer variable, not a function.
            if token != "*":
                # An earlier static prototype gives the definition internal linkage.
                if is_static:
                    internal.add(candidate[0])
                yield candidate[0], physical(candidate.start()), False, True, candidate[0] not in internal
            candidate = None
        if token in (";", "{", "}", ":"):
            head = []
        elif head is not None:
            if token == "(":
                if (len(head) >= 2 and IDENTIFIER.fullmatch(head[-1][0])
                        and return_type((m[0] for m in head[:-1]), types)):
                    candidate = head[-1]
                    is_static = any(m[0] == "static" for m in head[:-1])
                head = None
            elif token in ("=", "[", "typedef"):
                head = None
            else:
                head.append(match)


def check_functions(work, files, targets):
    sources = {f:(work / f).read_text(encoding="utf-8-sig") for f in files}
    types, _ = source_names(sources.values())
    issues = []
    targets.update(dict.fromkeys(RULES, 0))
    entries = {path:list(declarations(raw, types)) for path, raw in sources.items()}
    # Cross-file helpers can have external linkage without being public APIs.
    internal, exported = set(), set()
    for path, names in entries.items():
        if Path(path).suffix == ".h":
            dest = internal if Path(path).name in INTERNAL else exported
            dest.update(name for name, _, _, _, external in names if external)
    internal.difference_update(exported)
    for path, raw in sources.items():
        for name, pos, macro, procedure, external in entries[path]:
            rules = []
            if procedure:
                for key in RESERVED_RULES:
                    targets[key] += 1
                if name in KEYWORDS:
                    rules.append(KEYWORD)
                if name in FUNCTIONS:
                    rules.append(LIBRARY)
                if name.startswith("_"):
                    rules.append(PREFIX)
            targets[MACRO if macro else FUNCTION] += 1
            targets[SEPARATOR] += 1
            if macro and name != name.upper():
                rules.append(MACRO)
            if not macro and name != name.lower():
                rules.append(FUNCTION)
            # Check the separators, not the linguistic boundaries of words.
            if "__" in name or name.endswith("_"):
                rules.append(SEPARATOR)
            if external and name not in internal and Path(path).name not in INTERNAL:
                targets[PUBLIC] += 1
                if not name.startswith("modbus_"):
                    rules.append(PUBLIC)
            if not rules:
                continue
            if rules[0] in RESERVED_RULES:
                rule, message = violation(name) or ("NAME-002", "関数名が予約語または標準ライブラリ名と衝突しています: " + name)
                diagnostic = "identifier-" + rule
            else:
                rule = "BARR-C " + rules[0]
                diagnostic = "barr-c-" + rules[0]
                style = "UPPER_SNAKE_CASE" if macro else "snake_case"
                message = f"名前を {style} にしてください。連続または末尾のアンダースコアは使用できません。対象名 {name}"
            start = raw.rfind("\n", 0, pos)+1
            if PUBLIC in rules:
                prefix = f"公開関数名 {name} の先頭に modbus_ を付けてください"
                message = prefix if rules == [PUBLIC] else message + "。" + prefix
            end = raw.find("\n", pos)
            issues.append(dict(diagnostic=diagnostic, custom=rule, severity="error",
                               file=Path(path).name, line=raw.count("\n", 0, pos)+1, column=pos-start+1,
                               source=raw[start:end if end >= 0 else len(raw)].strip(),
                               message=message, barr_rules=rules))
    return issues

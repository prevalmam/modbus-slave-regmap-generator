"""BARR-C 7.1.a-c, e, f and h for named objects in generated C89 declarations."""
from pathlib import Path

from function_names import KEYWORDS
from identifiers import violation
from octal import logical_source
from spacing import IDENTIFIER, LEX, TAGS, source_names

KEYWORD, LIBRARY, PREFIX = RESERVED_RULES = ("7.1.a", "7.1.b", "7.1.c")
LENGTH, LOWER, SEPARATOR = STYLE_RULES = ("7.1.e", "7.1.f", "7.1.h")
RULES = RESERVED_RULES + STYLE_RULES
STYLE_MESSAGES = {
    LENGTH: "3 文字以上にしてください",
    LOWER: "英字は小文字を使用してください",
    SEPARATOR: "連続するアンダースコアと末尾のアンダースコアは使用できません",
}
STANDARD_OBJECTS = frozenset(("errno", "stdin", "stdout", "stderr"))
QUALIFIERS = {"const", "volatile", "restrict"}
STORAGE = {"auto", "extern", "register", "static", "inline"}
BUILTINS = {"char", "short", "int", "long", "float", "double", "signed", "unsigned", "void"}
SPECIFIERS = STORAGE | QUALIFIERS


def declarations(raw, types):
    # A C keyword in place of a name can prevent Clang from building an AST.
    # Keep token locations for diagnostics and skip complete initializers and
    # array bounds when looking for the next declarator in a list.
    code, physical = logical_source(raw)
    words, offsets, stack, pairs = [], [], [], {}
    directive = False
    for match in LEX.finditer(code):
        word = match[0]
        if word == "\n":
            directive = False
        elif word in ("#", "%:", "??="):
            directive = True
        elif not directive and not word.startswith(("/*", "//")):
            if word in ("(", "[", "{"):
                stack.append(len(words))
            elif word in (")", "]", "}") and stack:
                pairs[stack.pop()] = len(words)
            words.append(word)
            offsets.append(match.start())
    end = len(words)
    words.extend(("", "", ""))

    def next_comma(i, stop):
        while i < stop and words[i] not in (",", ";"):
            i = pairs.get(i, i) + 1
        return i

    def declaration(i, stop, parameter=False):
        while i < stop and words[i] in SPECIFIERS:
            i += 1
        if i >= stop:
            return
        if words[i] in TAGS:
            i += 1
            if IDENTIFIER.fullmatch(words[i]):
                i += 1
            if words[i] == "{" and i in pairs:
                i = pairs[i] + 1
        elif words[i] in BUILTINS:
            i += 1
            while i < stop and words[i] in BUILTINS and (
                    parameter and i+1 == stop or words[i+1] not in (";", ",", ")", "=")):
                i += 1
        elif words[i] in types or words[i].endswith("_t"):
            i += 1
        else:
            return

        while i < stop:
            while i < stop and (words[i] == "*" or words[i] in QUALIFIERS):
                if words[i+1] == "=" or (not parameter and words[i+1] in (";", ",", "[")):
                    break
                i += 1
            if i in pairs and words[i:i+2] == ["(", "*"]:
                # Function pointer object. Its nested signature describes a type.
                i += 2
                while i < stop and (words[i] == "*" or words[i] in QUALIFIERS):
                    i += 1
            if i >= stop or not IDENTIFIER.fullmatch(words[i]):
                return
            if words[i+1] == "(" and i+1 in pairs:
                close = pairs[i+1]
                arg = i + 2
                while arg < close:
                    comma = next_comma(arg, close)
                    yield from declaration(arg, comma, True)
                    arg = comma + 1
                return
            if words[i+1] in (";", "=", ",", "[", ":", ")"):
                yield words[i], physical(offsets[i])
            if parameter:
                return
            i = next_comma(i + 1, stop)
            if words[i] != ",":
                return
            i += 1

    for index in range(end):
        if index == 0 or words[index-1] in (";", "{", "}"):
            yield from declaration(index, end)


def check_variables(work, files, targets):
    sources = {path:(work / path).read_text(encoding="utf-8-sig") for path in files}
    types, _ = source_names(sources.values())
    issues = []
    count = 0
    for path, raw in sources.items():
        for name, pos in declarations(raw, types):
            count += 1
            rules = []
            if name in KEYWORDS:
                rules.append(KEYWORD)
            if name in STANDARD_OBJECTS:
                rules.append(LIBRARY)
            if name.startswith("_"):
                rules.append(PREFIX)
            if len(name) < 3:
                rules.append(LENGTH)
            if name != name.lower():
                rules.append(LOWER)
            if "__" in name or name.endswith("_"):
                rules.append(SEPARATOR)
            if not rules:
                continue
            reserved = violation(name)
            if reserved or rules[0] in RESERVED_RULES:
                rule, message = reserved or ("NAME-002", "変数名が予約語と衝突しています: " + name)
                diagnostic = "identifier-" + rule
            else:
                rule, diagnostic = "BARR-C " + rules[0], "barr-c-" + rules[0]
                message = f"変数名 {name}"
            for key in rules:
                if key in STYLE_MESSAGES:
                    message += "。" + STYLE_MESSAGES[key]
            start = raw.rfind("\n", 0, pos) + 1
            end = raw.find("\n", pos)
            issues.append(dict(diagnostic=diagnostic, custom=rule, severity="error",
                               file=Path(path).name, line=raw.count("\n", 0, pos)+1, column=pos-start+1,
                               source=raw[start:end if end >= 0 else len(raw)].strip(),
                               message=message, barr_rules=rules))
    targets.update(dict.fromkeys(RULES, count))
    return issues

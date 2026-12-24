"""BARR-C 1.8.a, 4.3, 6.2.d-f and 7.2.c for the generated C translation unit and its includes."""
from pathlib import Path
import re

from header_checks import INCLUDE
from preprocessor import LEX, NAME, logical_lines

ORDER, PUBLIC, ABSOLUTE, UNUSED, SOURCE, API_HEADER, STATIC, SIGNATURE, DATA_ORDER, INTERNAL = RULES = (
    "4.3.b", "4.3.c", "4.3.d", "4.3.e", "4.3.f", "6.2.d", "6.2.e", "6.2.f", "7.2.c", "1.8.a")
STRING_H = frozenset("""
    size_t NULL memcpy memmove strcpy strncpy strcat strncat memcmp strcmp strcoll
    strncmp strxfrm memchr strchr strcspn strpbrk strrchr strspn strstr strtok
    memset strerror strlen
""".split())
STDINT = re.compile(r"(?:u?int(?:(?:_fast|_least)?\d+|max|ptr)_t|"
                    r"U?INT(?:_(?:FAST|LEAST))?(?:\d+|MAX|PTR)_(?:C|MIN|MAX)|"
                    r"(?:SIZE|PTRDIFF|SIG_ATOMIC|WCHAR|WINT)_(?:MIN|MAX))")
INDEX = re.compile(r"MODBUS_INDEX_\w+", re.ASCII)
NOTIFY = re.compile(r"modbus_register_update_notify_\w+|modbus_register_update_source_t|"
                    r"MODBUS_REGISTER_UPDATE_SOURCE_\w+|modbus_user_\w+_updated", re.ASCII)
INCLUDE_LINE = re.compile(r"#\s*include\b")


def exports(lines):
    """Names provided directly by the generator's header declaration forms."""
    names = set()
    body = []
    for _, line in lines:
        if line.startswith("#"):
            macro = re.match(rf"#\s*define\s+({NAME})\s+", line)
            if macro:
                names.add(macro[1])
        else:
            body.append(LEX.sub(" ", line))
    code = "\n".join(body)
    names.update(re.findall(rf"\b({NAME})\s*\(", code))
    names.update(re.findall(rf"(?:\btypedef\b[^;{{]+|\}})\s+({NAME})\s*;", code))
    for enum in re.findall(r"\benum\b[^{;]*\{([^{}]+)\}", code):
        names.update(re.findall(rf"(?:^|,)\s*({NAME})", enum))
    return names


def used(name, identifiers, headers):
    if name == "string.h":
        return not identifiers.isdisjoint(STRING_H)
    if name == "stdint.h":
        return any(STDINT.fullmatch(word) for word in identifiers)
    if name == "modbus_reg_idx_slave.h":
        return any(INDEX.fullmatch(word) for word in identifiers)
    if name == "modbus_reg_update_notify_slave.h":
        return any(NOTIFY.fullmatch(word) for word in identifiers)
    # Implementing a public function is itself a use of its prototype.
    return not identifiers.isdisjoint(headers[name])


def cppcheck_units(work, inputs, units):
    """Also analyze generated headers no longer included by the C source."""
    paths = {Path(path).name:path for path in inputs}
    pending = list(units)
    reached = set()
    while pending:
        path = pending.pop()
        if path in reached:
            continue
        reached.add(path)
        for _, line in logical_lines((work / path).read_text(encoding="utf-8-sig")):
            match = INCLUDE.fullmatch(line)
            if match and match[1] in paths:
                pending.append(paths[match[1]])
    extra = sorted(path for path in inputs if path.endswith(".h") and path not in reached)
    if not extra:
        return units
    # A header with only macros has no C tokens. Give the add-on a real
    # translation unit, separate from production C and outside generated/.
    probe = "header_probe.c"
    with (work / probe).open("x", encoding="utf-8", newline="\n") as out:
        for path in extra:
            out.write(f'#include "{Path(path).as_posix()}"\n')
        out.write("typedef int header_probe_t;\n")
    return [*units, probe]


def check_includes(work, files, preprocessor_hits, targets):
    """Link absolute and .c paths to PP-003, then check direct dependencies."""
    denied = {(h["file"], h["line"]):h for h in preprocessor_hits if h["custom"] == "PP-003"}
    lines = {Path(path).name:list(logical_lines((work / path).read_text(encoding="utf-8-sig")))
             for path in files}
    headers = {name:exports(rows) for name, rows in lines.items() if name.endswith(".h")}
    issues = []
    targets.update(dict.fromkeys((ABSOLUTE, UNUSED, SOURCE), 0))
    for name, rows in lines.items():
        identifiers = set()
        if name.endswith(".c"):
            for _, line in rows:
                if not INCLUDE_LINE.match(line):
                    identifiers.update(re.findall(NAME, LEX.sub(" ", line)))
        for n, line in rows:
            match = INCLUDE.fullmatch(line)
            if not match:
                continue
            target = match[1] or match[2]
            targets[ABSOLUTE] += 1
            targets[SOURCE] += 1
            if (name, n) in denied:
                linked = []
                if re.match(r"^(?:[A-Za-z]:)?[\\/]", target):
                    linked.append(ABSOLUTE)
                if target.lower().endswith(".c"):
                    linked.append(SOURCE)
                if linked:
                    denied[name, n]["barr_rules"] = linked
                continue
            if not name.endswith(".c") or target not in headers and target not in ("string.h", "stdint.h"):
                continue
            targets[UNUSED] += 1
            if not used(target, identifiers, headers):
                issues.append(dict(custom="BARR-C " + UNUSED, diagnostic="barr-c-" + UNUSED, severity="error",
                                   file=name, line=n, column=1, source=line,
                                   message="生成Cから参照されないヘッダーの include を削除してください"))
    return issues

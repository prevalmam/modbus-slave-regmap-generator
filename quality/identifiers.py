"""NAME-001..004. Check the names emitted by this generator, before substitution."""
from bisect import bisect_right
from pathlib import Path
import re

from cases import HERE, read
from octal import TOKENS
from preprocessor import logical_lines, LEX, NAME


POLICY = read(HERE / "name_rules.json")
RESERVED = frozenset(" ".join([POLICY["keywords"], *POLICY["functions"], *POLICY["names"]]).split())
STANDARD = re.compile("|".join(POLICY["patterns"]))
EXTERNAL = re.compile("|".join(POLICY["external"]))
IDENTIFIER = re.compile(rf"\b{NAME}\b")


def violation(name, external=False):
    if name.startswith("_"):
        return "NAME-001", "識別子は英字で始めてください: " + name
    if name in RESERVED or STANDARD.match(name) or (external and EXTERNAL.match(name)):
        return "NAME-002", "Cの予約名と衝突しています: " + name
    return None


def check_declaration(node, kind, report):
    if kind not in ("VarDecl", "ParmVarDecl", "FunctionDecl", "TypedefDecl", "FieldDecl",
                    "RecordDecl", "EnumDecl", "EnumConstantDecl", "LabelStmt"):
        return
    name = node.get("name")
    loc = node.get("loc") or node.get("range", {}).get("begin")
    if name and loc and not node.get("isImplicit"):
        issue = violation(name, kind == "FunctionDecl" and node.get("storageClass") != "static")
        if issue:
            report(loc, "clang-name", *issue)


def check_names(work, files, project):
    """Only user length macros have bare user names. Ignore their own definition
    and the generated register table's size expressions, not local declarations."""
    definitions = {d["name"].strip() for d in project["lengthDefs"]}
    used = definitions.intersection(str(r["length"]).strip() for r in project["registers"])
    seen, conflicts, issues = set(), set(), []

    def report(rule, message):
        issues.append(dict(diagnostic="identifier-" + rule, custom=rule, severity="error",
                           file=name, line=n, column=1, source=line, message=message))

    for path in sorted(files):
        name = Path(path).name
        table = False
        for n, line in logical_lines((work / path).read_text(encoding="utf-8-sig")):
            if re.match(r"#\s*include\b", line):
                continue
            macro = re.match(rf"#\s*define\s+({NAME})\b", line)
            if macro:
                key = macro[1]
                issue = violation(key, True)
                if issue:
                    report(*issue)
                if key in used and name == "modbus_reg_map_slave.h" and key not in seen:
                    seen.add(key)
                    continue
            # A generated enum/struct can redefine a standard typedef before
            # Clang can provide the declaration tree (e.g. enum id "size").
            if line.startswith("}"):
                alias = re.fullmatch(rf"}}\s*({NAME})\s*;", line)
                if alias and (issue := violation(alias[1])):
                    report(*issue)
            if not used:
                continue
            if name == "modbus_slave.c" and line.startswith("static const register_table_entry_t s_register_table_slave["):
                table = True
            if line == "};":
                table = False
            code = LEX.sub(" ", line)
            if table:
                code = re.sub(rf"^sizeof\((?:char|uint16_t|uint32_t|modbus_float32_t)\)\s*\*\s*{NAME},$", "", code)
            for token in IDENTIFIER.findall(code):
                if token in used and token not in conflicts:
                    report("NAME-003", "配列長マクロが生成コードの識別子と重複しています: " + token)
                    conflicts.add(token)
    return issues


def similarity_key(name):
    rule = POLICY["NAME-004"]
    if rule["lowercase"]:
        name = name.lower()
    name = name.replace(rule["remove"], "")
    for before, after in rule["replace"]:
        name = name.replace(before, after)
    return name


def check_similar_names(work, files):
    # One review per normalized key across the configuration. Keep the first
    # physical location of each spelling, independent of its number of uses.
    keywords = set(POLICY["keywords"].split())
    names = set()
    groups = {}
    for filename in sorted(files):
        text = (work / filename).read_text(encoding="utf-8-sig")
        parts = re.split(r"(?:\\|\?\?/)\n", text)
        offsets, end = [], 0
        for part in parts[:-1]:
            end += len(part)
            offsets.append(end)
        # Preserve coordinates while hiding strings, character literals and
        # comments. Number tokens (including suffixes) are consumed as a unit.
        code = LEX.sub(lambda m: re.sub(r"[^\n]", " ", m[0]), "".join(parts))
        offset = 0
        for number, line in enumerate(code.split("\n"), 1):
            start = offset
            offset += len(line) + 1
            directive = re.match(r"\s*(?:#|%:|\?\?=)\s*(\w+)", line)
            if directive:
                if directive[1] == "include":
                    continue
                line = " " * directive.end() + line[directive.end():]
            for token in TOKENS.finditer(line):
                name = token[0]
                if token.lastgroup or name in keywords or name in names:
                    continue
                pos = start + token.start()
                count = bisect_right(offsets, pos)
                column = pos - max(start, offsets[count - 1] if count else 0) + 1
                names.add(name)
                location = dict(name=name, file=Path(filename).name, line=number + count, column=column)
                groups.setdefault(similarity_key(name), []).append(location)
    issues = []
    for key, group in sorted(groups.items()):
        if len(group) < 2:
            continue
        description = " / ".join(f"{item['name']} ({item['file']}:{item['line']}:{item['column']})"
                                 for item in group)
        first = group[0]
        issues.append(dict(diagnostic="identifier-similarity", custom="NAME-004",
                           severity=POLICY["NAME-004"]["severity"], file=first["file"], line=first["line"],
                           column=first["column"], source=first["name"], normalized=key, identifiers=group,
                           message=f"識別子の見分けやすさを確認してください。比較キー {key}　{description}"))
    return issues

"""GEN-001: verify both directions against the original enum definitions."""
from collections import Counter
import json
import re
import subprocess

from cases import HERE, read

HEADER = "modbus_reg_enums_slave.h"
SOURCE = "modbus_slave.c"


def load_enum_rule(path=HERE / "enum_rule.json"):
    rule = read(path)
    if rule != {"id": "GEN-001", "engine": "clang", "check": "register_enum_lookup",
                "severity": "error", "allow_deviation": False}:
        raise ValueError("Invalid GEN-001 configuration")
    return rule


def assigned_enums(project):
    used = {row["enumDomain"]["enumId"] for row in project["registers"] if row.get("enumDomain")}
    enums = {e["id"]: e["members"] for e in project["enums"] if e["id"] in used}
    if enums.keys() != used:
        raise ValueError("GEN-001: missing enum definition")
    return enums


def enum_type(key):
    return (key if key.startswith("modbus_") else "modbus_" + key) + "_t"


def expected(key, members):
    """Build independent C89 contracts from the input, not from generated C."""
    typ = enum_type(key)
    table = "s_" + key + "_register_values"
    prefix = "modbus_" if key.startswith("modbus_") else ""
    name = prefix + "from_register_" + key[len(prefix):]
    constants = ", ".join(f"{key.upper()}_{m['id'].upper()} = {i}" for i, m in enumerate(members))
    pairs = ", ".join(f"{{ {m['value']}U, {key.upper()}_{m['id'].upper()} }}" for m in members)
    declaration = f"typedef enum {{ {constants} }} {typ};"
    mapping = f"static const struct {{ uint16_t raw; {typ} value; }} {table}[] = {{ {pairs} }};"
    forward = f"""int16_t {name}(const uint16_t raw, {typ} * const p_value)
    {{
        const size_t count = sizeof({table}) / sizeof({table}[0]);
        int16_t result = 0;
        if (p_value != (void *)0)
        {{
            uint16_t index = 0U;
            while ((index < count) && ({table}[index].raw != raw))
            {{
                ++index;
            }}
            if (index < count)
            {{
                *p_value = {table}[index].value;
                result = 1;
            }}
        }}
        return result;
    }}"""
    reverse = f"""int16_t {prefix}to_register_{key[len(prefix):]}(const {typ} value, uint16_t * const p_raw)
    {{
        const size_t count = sizeof({table}) / sizeof({table}[0]);
        int16_t result = 0;
        if (p_raw != (void *)0)
        {{
            uint16_t index = 0U;
            while ((index < count) && ({table}[index].value != value))
            {{
                ++index;
            }}
            if (index < count)
            {{
                *p_raw = {table}[index].raw;
                result = 1;
            }}
        }}
        return result;
    }}"""
    return declaration, mapping, forward, reverse


def tokens(text):
    # Whitespace is insignificant. Quoted text cannot supply code tokens.
    return " " + " ".join(re.findall(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\w+|!=|==|&&|\+\+|\S''', text)) + " "


def enum_casts(tree, types):
    """Include casts through typedef aliases and macros in the active translation unit."""
    stack = [tree]
    while stack:
        node = stack.pop()
        if node.get("kind") == "CStyleCastExpr":
            info = node["type"]
            name = info.get("desugaredQualType", info["qualType"]).split()[-1]
            if name in types:
                yield name
        stack.extend(node.get("inner", []))


def preprocess(clang, work, unit):
    proc = subprocess.run([clang, "-std=c89", "-E", "-P", unit], cwd=work, capture_output=True, timeout=120)
    if proc.returncode:
        raise ValueError(proc.stderr[:1000].decode("utf-8", "replace") or "Clang preprocessing failed")
    return tokens(proc.stdout.decode("utf-8"))


def check_enums(clang, work, unit, project, rule, expanded=None):
    enums = assigned_enums(project)
    path = work / unit
    header = path.with_name(HEADER)
    issues = []
    verified = {}

    def reject(file, needle, message):
        lines = file.read_text(encoding="utf-8").splitlines() if file.exists() else []
        line, source = next(((i, s) for i, s in enumerate(lines, 1) if needle in s), (1, ""))
        issues.append(dict(diagnostic="register-enum-lookup", custom=rule["id"], file=file.name,
                           line=line, column=1, severity=rule["severity"], source=source,
                           message=message))

    if not enums and not header.exists():
        return issues, verified

    def run(flags):
        proc = subprocess.run([clang, "-std=c89", *flags, unit], cwd=work, capture_output=True, timeout=120)
        if proc.returncode:
            raise ValueError(proc.stderr[:1000].decode("utf-8", "replace") or "GEN-001 check failed")
        return proc.stdout

    if expanded is None:
        expanded = preprocess(clang, work, unit)
    found = Counter(re.findall(r"\bs_(\w+)_register_values \[ \] =", expanded))
    if found != Counter(enums.keys()):
        reject(path, "_register_values", "変換表の一覧が割り当て済みの列挙型と一致しません")
    if not header.exists():
        reject(path, HEADER, "列挙定数のヘッダーがありません")
        return issues, verified
    typedefs = tokens(header.read_text(encoding="utf-8"))
    casts = Counter(enum_casts(json.loads(run(["-fsyntax-only", "-Xclang", "-ast-dump=json"])),
                               {enum_type(k) for k in enums}))
    for key, members in enums.items():
        typ = enum_type(key)
        table = f"s_{key}_register_values"
        values = [m["value"] for m in members]
        declaration, mapping, forward, reverse = map(tokens, expected(key, members))
        if (not values or len(set(values)) != len(values)
                or any(type(v) is not int or not 0 <= v <= 65535 for v in values)):
            reject(path, table, f"{key} の通信値または選択肢数が不正です")
        elif typedefs.count(declaration) != 1 or expanded.count(declaration) != 1:
            reject(header, typ, f"{typ} の列挙定数または順序が定義と一致しません")
        elif expanded.count(mapping) != 1:
            reject(path, table, f"{key} の通信値の件数・値・順序を確認してください")
        elif expanded.count(forward) != 1 or expanded.count(reverse) != 1 or casts[typ]:
            reject(path, table, f"{typ} の双方向検索、範囲確認、出力先、キャストの有無を確認してください")
        else:
            verified[key] = typ
    return issues, {} if issues else verified


def verify_enums(clang, work, rule):
    project = {"registers": [{"enumDomain": {"enumId": "state"}}],
               "enums": [{"id": "state", "members": [{"id": "idle", "value": 42}]}]}
    declaration, mapping, forward, reverse = expected("state", project["enums"][0]["members"])
    (work / HEADER).write_text(declaration, encoding="utf-8")
    code = '#include "' + HEADER + '"\ntypedef unsigned short uint16_t;\ntypedef short int16_t;\ntypedef unsigned long size_t;\n'
    lookup = forward + "\n" + reverse
    for body, valid in ((lookup, True), (lookup.replace("s_state_register_values[index].value;", "(modbus_state_t)raw;"), False),
                        (lookup.replace("s_state_register_values[index].raw;", "0U;"), False)):
        (work / SOURCE).write_text(code + mapping + "\n" + body, encoding="utf-8")
        issues, checked = check_enums(clang, work, SOURCE, project, rule)
        if bool(issues) == valid or bool(checked) != valid:
            raise ValueError("GEN-001 enum conversion self-test failed")

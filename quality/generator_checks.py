"""Generator contracts evaluated separately from C coding policies."""
from collections import Counter
import re

from cases import HERE, read
from enum_lookup import assigned_enums, check_enums, load_enum_rule, tokens


def rules():
    arrays = read(HERE / "array_rules.json")
    expected = {k: dict(id=k, engine="python", check=check, severity="error", allow_deviation=False)
                for k, check in (("GEN-002", "register-array-bounds"), ("GEN-003", "write-check-count"))}
    if arrays != expected:
        raise ValueError("Invalid generator array rules")
    copies = dict(id="GEN-004", engine="python", check="string-copy-length",
                  severity="error", allow_deviation=False)
    return {"GEN-001": load_enum_rule(), **arrays, copies["id"]: copies}


def arrays(project):
    lengths = {r["name"]: int(r["length"]) for r in project["lengthDefs"]}
    for row in project["registers"]:
        if row["type"] in ("uint16_t", "uint32_t", "float"):
            n = int(lengths.get(row["length"], row["length"]))
            if n > 1:
                yield row, n


def functions(code, signature=r"\b((?:get|set)_\w+) \( uint16_t index(?: , \w+ value)? \) \{ "):
    # Preprocessed C tokens contain spaces between operators. Match the
    # generated accessor signatures and balance the braces in each body.
    braces = re.compile(r" [{}](?= )")
    for m in re.finditer(signature, code):
        depth = 1
        for brace in braces.finditer(code, m.end() - 1):
            depth += 1 if brace[0] == " {" else -1
            if not depth:
                yield m[1], code[m.end():brace.start()]
                break


def guarded(body, n, setter):
    # The only allowed additional predicate narrows the index guard.
    prefix, marker, tail = body.partition(" if ( ")
    guard, block, rest = tail.partition(" ) { ")
    if not marker or not block or " index " in " " + prefix + " ":
        return False
    test = f"index < {n}U"
    if guard != test:
        if not setter or guard not in (
                f"( {test} ) && ( value < = max )",
                f"( {test} ) && ( value > = min )",
                f"( {test} ) && ( value > = min ) && ( value < = max )",
                f"( {test} ) && ! ( ( value < min ) | | ( value > max ) )"):
            return False
    # Do not accept code that moves memory accesses below the closing brace.
    depth = 1
    for m in re.finditer(r"[{}]", rest):
        depth += 1 if m[0] == "{" else -1
        if not depth:
            return rest[m.end():] == " return result ;"
    return False


def check_arrays(path, project, expanded, policies):
    issues = []
    lines = path.read_text(encoding="utf-8").splitlines()
    counts = {"GEN-002": 0, "GEN-003": 0}

    def reject(rule, needle, message):
        line, text = next(((i, s) for i, s in enumerate(lines, 1) if needle in s), (1, ""))
        spec = policies[rule]
        issues.append(dict(diagnostic=spec["check"], custom=rule, file=path.name,
                           line=line, column=1, severity=spec["severity"], source=text, message=message))

    index = {}
    for name, body in functions(expanded):
        index.setdefault(name, []).append(body)
    table = re.search(r"g_reg_table_slave \[ [^\]]+ \] = \{ (.*?) \} ;", expanded)
    entries = re.findall(r"\{ ([^{}]*) \}", table[1]) if table else []
    for row, n in arrays(project):
        name, typ = row["name"], row["type"]
        counts["GEN-002"] += 1
        for fn in ("get_" + name, "set_" + name, "get_" + name + "_default"):
            bodies = index.pop(fn, [])
            if len(bodies) != 1 or not guarded(bodies[0], n, fn.startswith("set_")):
                reject("GEN-002", fn + "(", f"{fn} のアクセス条件を index < {n}U と照合してください")
        if not row["writeCheck"]:
            continue
        counts["GEN-003"] += 1
        callback = "modbus_user_write_check_" + name
        kind = {"uint16_t": "UINT16", "uint32_t": "UINT32", "float": "FLOAT"}[typ]
        typ = "modbus_float32_t" if typ == "float" else typ
        signature = tokens(f"{callback}(const {typ} current_value[], const {typ} new_value[], uint16_t count);")
        # The case index comes from the active macro expansion, NOT the JSON
        # row position (which can differ for internal or reordered registers).
        branch = re.search(
            rf"case \( (\d+) \) : \{{ {typ} current_value \[ {n}U \] ; {typ} new_value \[ {n}U \] ; "
            rf"[^{{}}]*?result = {callback} \( current_value , new_value , entry - > length \) ; break ; \}}", expanded)
        valid = False
        if branch and int(branch[1]) < len(entries):
            entry = entries[int(branch[1])]
            valid = (entry.startswith(str(int(row["address"])) + " , ") and
                     f" , REG_TYPE_{kind}_ARRAY , {n} , " in entry)
        if not valid or expanded.count(signature) != 1 or expanded.count(f" {callback} ( ") != 2:
            reject("GEN-003", callback + "(", f"{name} の書き込み検査の型・配列長・管理表・件数を確認してください")
    for fn in index:
        reject("GEN-002", fn + "(", "入力定義に対応しない配列アクセサです")
    return issues, counts


def check_string_copies(path, project, expanded, policy):
    # Require the guard and the sole variable-length copy in the same block.
    # Fixed-length copies of the whole (zero-padded) field remain unconditional.
    definitions = {}
    for name, body in functions(expanded, r"\bint16_t ((?:get|set)_\w+) \( [^;{}]*? \) \{ "):
        definitions.setdefault(name, []).append(body)
    issues = []
    count = 0
    for row in project["registers"]:
        if row["type"] != "string":
            continue
        name = row["name"]
        for fn, args in ((f"get_{name}_copy", "dst, src"), (f"set_{name}", "temp, value")):
            count += 1
            copies = definitions.get(fn, [])
            guard = tokens(f"if (len > 0U) {{ (void)memmove({args}, len); }}")
            if (len(copies) == 1 and guard in copies[0] and
                    len(re.findall(r"\bmemmove \( [^;{}]*? , len \)", copies[0])) == 1):
                continue
            lines = path.read_text(encoding="utf-8").splitlines()
            line, text = next(((i, s) for i, s in enumerate(lines, 1) if fn + "(" in s), (1, ""))
            issues.append(dict(diagnostic=policy["check"], custom=policy["id"], file=path.name,
                               line=line, column=1, severity=policy["severity"], source=text,
                               message=f"{fn} の可変長コピーは len > 0U のときだけ行ってください"))
    return issues, count


def check_generator(clang, work, unit, project, policies, expanded):
    issues, verified = check_enums(clang, work, unit, project, policies["GEN-001"], expanded)
    failures, counts = check_arrays(work / unit, project, expanded, policies)
    issues.extend(failures)
    failures, counts["GEN-004"] = check_string_copies(work / unit, project, expanded, policies["GEN-004"])
    issues.extend(failures)
    counts["GEN-001"] = len(assigned_enums(project))
    totals = Counter(h["custom"] for h in issues)
    evidence = {key: dict(targets=counts[key], findings=totals[key],
                          status="FAIL" if totals[key] else "PASS" if counts[key] else "NOT_APPLICABLE")
                for key in policies}
    return issues, evidence, verified

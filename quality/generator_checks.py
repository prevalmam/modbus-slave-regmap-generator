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


def functions(code, signature):
    # Preprocessed C tokens contain spaces between operators. Match the
    # generated accessor signatures and balance the braces in each body.
    braces = re.compile(r" [{}](?= )")
    for m in re.finditer(signature, code):
        depth = 1
        for brace in braces.finditer(code, m.end() - 1):
            depth += 1 if brace[0] == " {" else -1
            if not depth:
                yield m, code[m.end():brace.start()]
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
                f"( {test} ) && ( value < = maximum )",
                f"( {test} ) && ( value > = minimum )",
                f"( {test} ) && ( value > = minimum ) && ( value < = maximum )",
                f"( {test} ) && ! ( ( value < minimum ) | | ( value > maximum ) )"):
            return False
    # Do not accept code that moves memory accesses below the closing brace.
    depth = 1
    for m in re.finditer(r"[{}]", rest):
        depth += 1 if m[0] == "{" else -1
        if not depth:
            return rest[m.end():] == " return result ;"
    return False


def function_location(lines, name):
    # Prefer the definition. Also locate older generated code or a callback call.
    for suffix in (r" \(", r"\("):
        marker = re.compile(r"\b" + re.escape(name) + suffix)
        for i, line in enumerate(lines, 1):
            if marker.search(line):
                return i, line
    return 1, ""


def check_arrays(path, project, expanded, policies):
    issues = []
    lines = path.read_text(encoding="utf-8").splitlines()
    counts = {"GEN-002": 0, "GEN-003": 0}

    def reject(rule, name, message):
        line, text = function_location(lines, name)
        spec = policies[rule]
        issues.append(dict(diagnostic=spec["check"], custom=rule, file=path.name,
                           line=line, column=1, severity=spec["severity"], source=text, message=message))

    index = {}
    accessors = r"\b(modbus_(?:get|set)_\w+) \( ((?:const )?uint16_t index(?: , [\w ]+ value)?) \) \{ "
    for match, body in functions(expanded, accessors):
        index.setdefault(match[1], []).append((match[2], body))
    table = re.search(r"s_register_table_slave \[ [^\]]+ \] = \{ (.*?) \} ;", expanded)
    entries = re.findall(r"\{ ([^{}]*) \}", table[1]) if table else []
    for row, n in arrays(project):
        name = row["name"]
        typ = "modbus_float32_t" if row["type"] == "float" else row["type"]
        counts["GEN-002"] += 1
        for fn in ("modbus_get_" + name, "modbus_set_" + name, "modbus_get_" + name + "_default"):
            bodies = index.pop(fn, [])
            setter = fn.startswith("modbus_set_")
            args = "const uint16_t index" + (f" , const {typ} value" if setter else "")
            if (len(bodies) != 1 or bodies[0][0] != args or
                    expanded.count(f" {fn} ( {args} ) ;") != 1 or not guarded(bodies[0][1], n, setter)):
                reject("GEN-002", fn, f"{fn} の仮引数とアクセス条件 index < {n}U を照合してください")
        if not row["writeCheck"]:
            continue
        counts["GEN-003"] += 1
        callback = "modbus_user_write_check_" + name
        kind = {"uint16_t": "UINT16", "uint32_t": "UINT32", "float": "FLOAT"}[row["type"]]
        signature = tokens(f"extern modbus_write_result_t {callback}(const {typ} * const p_current_value, "
                           f"const {typ} * const p_new_value, const uint16_t count);")
        # The case index comes from the active macro expansion, NOT the JSON
        # row position (which can differ for internal or reordered registers).
        branch = re.search(
            rf"case \( (\d+)U \) : \{{ {typ} current_value \[ {n}U \] ; {typ} new_value \[ {n}U \] ; "
            rf"[^{{}}]*?result = {callback} \( current_value , new_value , p_entry - > length \) ; \}} break ;", expanded)
        valid = False
        if branch and int(branch[1]) < len(entries):
            entry = entries[int(branch[1])]
            valid = (entry.startswith(str(int(row["address"])) + "U , ") and
                     f" , REGISTER_TYPE_{kind}_ARRAY , {n}U , " in entry)
        if not valid or expanded.count(signature) != 1 or expanded.count(f" {callback} ( ") != 2:
            reject("GEN-003", callback, f"{name} の書き込み検査の型・配列長・管理表・件数を確認してください")
    for fn in index:
        reject("GEN-002", fn, "入力定義に対応しない配列アクセサです")
    return issues, counts


def check_string_copies(path, project, expanded, policy):
    # Require the guard and the sole variable-length copy in the same block.
    # Fixed-length copies of the whole (zero-padded) field remain unconditional.
    definitions = {}
    for match, body in functions(expanded, r"\bint16_t (modbus_(?:get|set)_\w+) \( [^;{}]*? \) \{ "):
        definitions.setdefault(match[1], []).append(body)
    issues = []
    count = 0
    for row in project["registers"]:
        if row["type"] != "string":
            continue
        name = row["name"]
        for fn, args in ((f"modbus_get_{name}_copy", "p_destination, p_source"), (f"modbus_set_{name}", "temporary, p_value")):
            count += 1
            copies = definitions.get(fn, [])
            guard = tokens(f"if (length > 0U) {{ (void)memmove({args}, length); }}")
            if (len(copies) == 1 and guard in copies[0] and
                    len(re.findall(r"\bmemmove \( [^;{}]*? , length \)", copies[0])) == 1):
                continue
            lines = path.read_text(encoding="utf-8").splitlines()
            line, text = function_location(lines, fn)
            issues.append(dict(diagnostic=policy["check"], custom=policy["id"], file=path.name,
                               line=line, column=1, severity=policy["severity"], source=text,
                               message=f"{fn} の可変長コピーは length > 0U のときだけ行ってください"))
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

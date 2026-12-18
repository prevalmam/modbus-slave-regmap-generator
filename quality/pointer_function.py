"""General C policies. These checks do not depend on the register model."""
import re
from cases import HERE, read


def load_policies():
    policies = read(HERE / "pointer_function_rules.json")
    expected = {"FUNC-001": "variadic", "PTR-001": "pointer-subtract", "PTR-002": "pointer-order"}
    if policies != {key: dict(check=value, severity="error", allow_deviation=False)
                    for key, value in expected.items()}:
        raise ValueError("Invalid pointer/function policies")
    return policies


def check_operations(node, kind, children, canonical, report):
    # A call may contain several function names. Only the callee (operand 0)
    # is a direct use. Preserve Clang's implicit decay until its parent is known.
    if kind == "DeclRefExpr" and node.get("referencedDecl", {}).get("kind") == "FunctionDecl":
        node["function_designator"] = node["range"]["begin"]
    for index, child in enumerate(children):
        if "function_designator" not in child:
            continue
        loc = child["function_designator"]
        if kind == "ImplicitCastExpr" and node.get("castKind") in ("FunctionToPointerDecay", "BuiltinFnToFnPtr"):
            node["function_designator"] = loc
        elif not ((kind == "CallExpr" and index == 0) or (kind == "UnaryOperator" and node.get("opcode") == "&")):
            report(loc, "clang-function-designator", "MISRA 17.12",
                   "関数を呼び出さずにアドレスを使うときは、関数名に & を付けてください")
    if kind == "FunctionDecl" and node.get("variadic") and "loc" in node:
        report(node["loc"], "clang-variadic", "FUNC-001", "可変長引数を宣言しないでください")
    if kind != "BinaryOperator" or node.get("opcode") not in ("-", "<", ">", "<=", ">="):
        return
    if len(children) == 2 and all("*" in canonical(child) for child in children):
        if node["opcode"] == "-":
            report(node["range"]["begin"], "clang-pointer-subtract", "PTR-001",
                   "ポインタ同士を減算せず、添字で距離を求めてください")
        else:
            report(node["range"]["begin"], "clang-pointer-order", "PTR-002",
                   "ポインタの大小を比較せず、添字を比較してください")


LEX = re.compile(r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', re.S)
ARG = re.compile(r'^\s*#\s*include\s*(?:<stdarg\.h>|"stdarg\.h")|\bva_(?:list|arg|start|end|copy)\b|\.\.\.', re.M)


def check_stdarg(work, inputs):
    issues = []
    for name in inputs:
        path = work / name
        source = path.read_text(encoding="utf-8")
        def mask(m):
            if m[0] == '"stdarg.h"':
                return m[0]
            return re.sub(r"[^\n]", " ", m[0])
        clean = LEX.sub(mask, source)
        for m in ARG.finditer(clean):
            line = clean.count("\n", 0, m.end()) + 1
            issues.append(dict(diagnostic="variadic-source", custom="FUNC-001", file=path.name,
                               line=line, column=1, severity="error", source=source.splitlines()[line-1],
                               message="可変長引数と stdarg.h の機能は使用できません"))
    return issues

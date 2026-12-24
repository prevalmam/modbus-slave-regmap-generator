"""BARR-C 1.8.b: const on each parameter object in declarations and definitions."""
import re

RULES = ("1.8.b",)
RULE = "BARR-C 1.8.b"
DIAGNOSTIC = "barr-c-1.8.b"


def top_level_const(type_info):
    # Clang adjusts C89 array parameters (even const T a[]) to unqualified
    # pointers. Use the parameter's own type; the function type drops top-level
    # qualifiers and cannot distinguish a declaration from its definition.
    spelling = type_info.get("desugaredQualType") or type_info["qualType"]
    # A pointer to an array or a function has the qualifier inside (*const).
    # Ignore nested parameter types in the callback's signature.
    pointer = re.search(r"\((\*[^()]*)\)", spelling)
    declarator = pointer[1] if pointer else spelling
    return "const" in declarator.rsplit("*", 1)[-1].split()


def observe_parameters(children, paths, report, targets):
    for child in children:
        if child.get("kind") != "ParmVarDecl" or child.get("isImplicit"):
            continue
        loc = child.get("range", {}).get("begin", {})
        if loc.get("expansionLoc", loc).get("path") not in paths:
            continue
        targets["1.8.b"] += 1
        if not top_level_const(child["type"]):
            report(loc, DIAGNOSTIC, RULE, "仮引数自身を const にしてください。配列引数は const ポインタで宣言してください")

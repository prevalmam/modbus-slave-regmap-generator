"""BARR-C 1.3.a/b on the generated files in the existing Clang AST."""
import re

BLOCK = "1.3.a"
LAYOUT = "1.3.b"
RULES = (BLOCK, LAYOUT)
CONTROLS = {"IfStmt", "SwitchStmt", "ForStmt", "WhileStmt", "DoStmt"}
TYPE_END = re.compile(rb"}(?:\s*[A-Za-z_]\w*(?:\[\])?\s*(?:;|=)|;)?")


def observe_braces(node, kind, children, paths, sources, report, targets):
    """Count branches and pairs separately. InitListExpr never identifies a block."""
    if kind not in CONTROLS and kind not in (
            "FunctionDecl", "CompoundStmt", "CaseStmt", "DefaultStmt", "LabelStmt",
            "RecordDecl", "EnumDecl"):
        return
    start = node.get("range", {}).get("begin", {})
    start = start.get("expansionLoc", start)
    path = start.get("path")
    if path not in paths:
        return
    if path not in sources:
        sources[path] = path.read_bytes()
    raw = sources[path]

    def line_at(offset):
        begin = raw.rfind(b"\n", 0, offset) + 1
        end = raw.find(b"\n", offset)
        return raw[begin:end if end >= 0 else len(raw)].expandtabs(4).rstrip()

    def indent(line):
        return len(line) - len(line.lstrip())

    def pair(block, type_definition=False):
        opening, closing = (block["range"][key] for key in ("begin", "end"))
        if type_definition:
            # Clang starts a record range at its keyword, not the opening brace.
            end = closing["offset"]
            if raw[end:end+1] != b"}":  # Reference or forward declaration.
                return
            offset = raw.find(b"{", start["offset"], end)
            if offset < 0:
                raise ValueError("Missing type definition brace")
            opening = dict(path=path, offset=offset, col=offset-raw.rfind(b"\n", 0, offset))
        targets[LAYOUT] += 1
        first, last = line_at(opening["offset"]), line_at(closing["offset"])
        # A label can precede an independent block at the same or a deeper level.
        anchored = kind in CONTROLS or kind == "FunctionDecl" or type_definition
        anchor = line_at(start["offset"]) if anchored else first
        if first.strip() != b"{" or indent(first) != indent(anchor):
            report(opening, "barr-c-1.3.b", "BARR-C 1.3.b", "開き波括弧を独立した行に置き、文頭と位置を揃えてください")
        end_ok = TYPE_END.fullmatch(last.strip()) if type_definition else last.strip() == b"}"
        if not end_ok or indent(last) != indent(first):
            report(closing, "barr-c-1.3.b", "BARR-C 1.3.b", "閉じ波括弧を独立した行に置き、開き波括弧と位置を揃えてください")

    if kind in ("RecordDecl", "EnumDecl"):
        pair(node, type_definition=True)
    elif kind in CONTROLS:
        if kind == "IfStmt":
            bodies = children[1:]  # C has no init-statement before the condition.
        elif kind == "DoStmt":
            bodies = children[:1]
        else:
            bodies = children[-1:]
        for i, body in enumerate(bodies):
            if i == 1 and body["kind"] == "IfStmt":  # else if
                continue
            targets[BLOCK] += 1
            if body["kind"] == "CompoundStmt":
                pair(body)
            else:
                report(body["range"]["begin"], "barr-c-1.3.a", "BARR-C 1.3.a",
                       "単文・空文を含む制御文の本体を波括弧で囲んでください")
    else:
        for child in children:
            if child.get("kind") == "CompoundStmt":
                pair(child)

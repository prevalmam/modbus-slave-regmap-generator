"""Cppcheck add-on for final else, switch default and enum coverage and nesting depth. Loaded only by the Slave check."""
import json
import re
from pathlib import Path
from types import SimpleNamespace

import cppcheck

TAG = json.loads((Path(__file__).with_name("rules") / "slave_rule.json").read_text(encoding="utf-8"))["tag"]


def direct_comments(sources, start, end):
    # 2.23 replaces non-ASCII bytes in rawTokens with "x" and omits header
    # comments. Inspect the original bytes between Cppcheck's brace locations.
    if start.file not in sources:
        sources[start.file] = Path(start.file).read_bytes().splitlines(keepends=True)
    lines = sources[start.file][start.linenr - 1:end.linenr]
    lines[-1] = lines[-1][:end.column - 1]
    lines[0] = lines[0][start.column:]
    body = b"".join(lines).decode("utf-8")
    tokens = re.findall(r'''/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{}]''',
                        body, re.DOTALL)
    # A tag in an inner branch belongs to that branch, never to its parent.
    depth = 0
    for text in tokens:
        if text == "{":
            depth += 1
        elif text == "}":
            depth -= 1
        elif not depth and text.startswith("/*"):
            yield text[2:-2].strip()



def enum_names(enum):
    """Walk the enumerator list, skipping commas inside initializers."""
    names = []
    token = enum.bodyStart.next
    while token != enum.bodyEnd:
        names.append(token.str)
        while token != enum.bodyEnd and token.str != ",":
            if token.str in ("(", "[", "{"):
                token = token.link
            token = token.next
        if token != enum.bodyEnd:
            token = token.next
    return names


def switch_arms(scope):
    """Yield each label, colon and the next label or end of this switch."""
    end = scope.bodyEnd
    token = scope.bodyStart.next
    while token != end:
        if token.str in ("case", "default"):
            label = token
            colon = token.next
            while colon != end and colon.str != ":":
                if colon.str == "(":
                    colon = colon.link
                colon = colon.next
            if colon == end:
                raise ValueError("Malformed switch label")
            token = colon.next
            while token != end and token.str not in ("case", "default"):
                if token.str == "{":
                    token = token.link
                token = token.next
            yield label, colon, token
        else:
            if token.str == "{":
                token = token.link
            token = token.next


def check_enum_switch(scope, sources):
    control = scope.bodyStart.previous.link
    expression = control.astOperand2
    value_type = expression.valueType if expression else None
    enum = value_type.typeScope if value_type else None
    names = enum_names(enum) if enum and enum.type == "Enum" else []
    seen = set()
    for label, colon, stop in switch_arms(scope):
        first = colon.next
        while first != stop and first.str == ";" and first.column == 0:
            first = first.next
        if first == stop and stop != scope.bodyEnd and label.str != stop.str:
            cppcheck.reportError(label, "style", "Separate case and default bodies", "sharedDefault")
        if not names or label.str != "case":
            continue
        if label.next.next != colon or label.next.str not in names:
            cppcheck.reportError(label, "style", "Use a named enumerator of the switch type", "enumLabel")
        else:
            seen.add(label.next.str)
        if first == stop and stop != scope.bodyEnd:
            continue  # Only the last label in a group owns its body.
        comments = list(direct_comments(sources, colon, stop))
        if first != stop and first.str == "{" and first.link.next == stop:
            comments.extend(direct_comments(sources, first, first.link))
        tags = [c for c in comments if c and c.split(maxsplit=1)[0] == TAG]
        token = first
        while token != stop and token.str in (";", "{", "}", "break"):
            token = token.next
        if token == stop and (len(tags) != 1 or not tags[0].isascii()):
            cppcheck.reportError(label, "style", "Expected " + TAG + " in enum case", "enumUntagged")
        elif token != stop and tags:
            cppcheck.reportError(label, "style", "No-action tag with enum case code", "enumConflict")
    missing = [name for name in names if name not in seen]
    if missing:
        cppcheck.reportError(control.previous, "style", "Missing enum cases: " + ", ".join(missing), "enumMissing")


def check_default(scope, sources):
    """Check a single switch, ignoring nested switches."""
    end = scope.bodyEnd
    label = scope.bodyStart.next
    while label != end and label.str != "default":
        if label.str == "{":
            label = label.link
        label = label.next
    if label == end:
        return  # Missing label is diagnosed by misra-c2012-16.4.
    colon = label.next
    stop = colon.next
    while stop != end and stop.str not in ("case", "default"):
        if stop.str == "{":
            stop = stop.link
        stop = stop.next

    first = colon.next
    while first != stop and first.str == ";" and first.column == 0:
        first = first.next
    # An adjacent case label shares its body with default.
    while first != end and first.str == "case":
        while first != end and first.str != ":":
            first = first.next
        if first == end:
            break
        first = first.next
        while first != end and first.str == ";" and first.column == 0:
            first = first.next
        stop = first
        while stop != end and stop.str not in ("case", "default"):
            if stop.str == "{":
                stop = stop.link
            stop = stop.next

    comments = list(direct_comments(sources, colon, stop))
    if first != stop and first.str == "{" and first.link.next == stop:
        comments.extend(direct_comments(sources, first, first.link))
    token = first
    while token != stop and token.str in {";", "{", "}", "break"}:
        token = token.next
    tagged = [c for c in comments if c and c.split(maxsplit=1)[0] == TAG]
    if tagged and token != stop:
        cppcheck.reportError(label, "style", "No-action tag with default code", "defaultConflict")
    elif token != stop:
        cppcheck.reportError(label, "information", "Default contains code", "defaultCode")
    elif len(tagged) == 1 and tagged[0].isascii():
        cppcheck.reportError(label, "information", "Tagged default", "defaultNoAction")
    else:
        cppcheck.reportError(label, "style", "Expected " + TAG + " in default", "defaultUntagged")


def report_depths(cfg, main_file):
    """Count control statements, not braces, case labels or conditional expressions."""
    depths = {}
    for scope in cfg.scopes:
        if not scope.isExecutable:
            continue
        path = scope.bodyStart.file
        if path != main_file and not path.replace("\\", "/").startswith("generated/"):
            continue
        depth = 0
        node = scope
        while node.type != "Function":
            start = node.bodyStart
            # Cppcheck inserts a synthetic else block around an else-if chain.
            if node.type == "Else":
                if not (start.column == 0 and start.next.str == "if"):
                    depth += 1
            elif node.type in ("If", "Switch", "While", "Do", "For"):
                depth += 1
            node = node.nestedIn
        depths[node] = max(depths.get(node, 0), depth)
    for function, depth in depths.items():
        # tokenDef may point at a forward declaration. Use the definition in the C file.
        close = function.bodyStart.previous
        name = close.link.previous if close.str == ")" and close.link else function.bodyStart
        cppcheck.reportError(name, "information",
                             f"Depth {depth} {function.className}", "nestingDepth")


@cppcheck.checker
def check_flow(cfg, data):
    # Verify that the addon actually saw every staged input, including headers.
    for name in data.files:
        if name.replace("\\", "/").startswith("generated/"):
            loc = SimpleNamespace(file=name, linenr=1, column=1)
            cppcheck.reportError(loc, "information", "Input read by addon", "input")

    # Use preprocessed tokens so comments and quoted text are never statements.
    for token in cfg.tokenlist:
        if token.str == "continue" and (token.file == data.rawTokens[0].file or
                                        token.file.replace("\\", "/").startswith("generated/")):
            cppcheck.reportError(token, "style", "Do not use continue", "continueStatement")

    # Like misra_15_7, use Cppcheck's synthetic braces (column 0) around "else if".
    # A real "else { if (...) ... }" is a separate nesting level.
    report_depths(cfg, data.rawTokens[0].file)
    sources = {}
    for scope in cfg.scopes:
        if scope.type == "Switch":
            if scope.bodyStart.file == data.rawTokens[0].file or scope.bodyStart.file.replace("\\", "/").startswith("generated/"):
                check_default(scope, sources)
                check_enum_switch(scope, sources)
            continue
        parent = scope.nestedIn
        if scope.type != "Else" or not parent or parent.type != "Else":
            continue
        if parent.bodyStart.column != 0 or parent.bodyStart.next.str != "if":
            continue
        start, end = scope.bodyStart, scope.bodyEnd
        if start.column == 0:
            continue
        if start.file != data.rawTokens[0].file and not start.file.replace("\\", "/").startswith("generated/"):
            continue
        token = start.next
        while token != end and token.str in {";", "{", "}"}:
            token = token.next
        # Emit positive evidence separately from violations, once per chain.
        comments = list(direct_comments(sources, start, end))
        tagged = [c for c in comments if c and c.split(maxsplit=1)[0] == TAG]
        if token != end and tagged:
            cppcheck.reportError(start.previous, "style", "No-action tag with code", "tagWithCode")
        elif token != end:
            cppcheck.reportError(start.previous, "information", "Final else contains code", "code")
        elif len(tagged) == 1 and tagged[0].isascii():
            cppcheck.reportError(start.previous, "information", "Tagged final else", "noAction")
        elif any(comments):
            cppcheck.reportError(start.previous, "style", "Expected " + TAG, "invalidTag")
        else:
            cppcheck.reportError(start.previous, "style", "Empty final else", "emptyFinalElse")

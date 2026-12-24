"""BARR-C 4.2.b-d for generated headers."""
from collections import deque
from pathlib import Path
import re

from preprocessor import logical_lines

GUARD, STORAGE, PUBLIC = RULES = ("4.2.b", "4.2.c", "4.2.d")
INTERNAL = frozenset(("modbus_reg_map_slave_internal.h",))
INCLUDE = re.compile(r'#\s*include\s*(?:"([^"]+)"|<([^>]+)>)')


def internal_path(graph, root):
    """Return one shortest offending path and its first include location."""
    seen = {root}
    pending = deque([([root], None)])
    while pending:
        chain, first = pending.popleft()
        for name, line, source in graph.get(chain[-1], ()):
            if name in seen:
                continue
            seen.add(name)
            step = chain + [name], first or (line, source)
            if name in INTERNAL:
                return step
            pending.append(step)


def check_headers(work, files, preprocessor_hits, targets):
    headers = {Path(path).name:path for path in files if Path(path).suffix == ".h"}
    targets[GUARD] = len(headers)
    # PP-001 also covers unrelated directives. Reuse only actual guard failures.
    for hit in preprocessor_hits:
        if hit.get("custom") == "PP-001" and hit.get("guard_header") in headers:
            hit["barr_rule"] = GUARD
    graph = {}
    for name, path in headers.items():
        if name in INTERNAL:
            continue
        graph[name] = []
        for line, source in logical_lines((work / path).read_text(encoding="utf-8-sig")):
            match = INCLUDE.fullmatch(source)
            if match:
                graph[name].append((match[1] or match[2], line, source))
    targets[PUBLIC] = len(graph)
    issues = []
    for name in sorted(graph):
        violation = internal_path(graph, name)
        if violation:
            chain, (line, source) = violation
            issues.append(dict(custom="BARR-C " + PUBLIC, diagnostic="barr-c-" + PUBLIC, severity="error",
                               file=name, line=line, column=1, source=source, include_chain=chain,
                               message="公開ヘッダーから内部ヘッダーを参照しています " + " → ".join(chain)))
    return issues

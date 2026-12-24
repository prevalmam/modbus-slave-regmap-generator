"""BARR-C 4.1.a-c on output names, before any C/H filtering."""
import json
import re

from standard_headers import STANDARD_HEADERS

BASE, UNIQUE, STANDARD = RULES = ("4.1.a", "4.1.b", "4.1.c")


def manifest_names(path):
    # A regular JSON object would silently discard duplicate file names.
    class Entries(dict):
        def __init__(self, pairs):
            super().__init__(pairs)
            self.names = [name for name, _ in pairs]

    manifest = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=Entries)
    return [name for name in manifest["files"].names if name != "modbus_design_decisions.json"]


def check_names(names):
    issues, seen = [], set()
    for name in names:
        stem, dot, extension = name.rpartition(".")
        if not dot:
            stem = name

        def reject(rule, message):
            issues.append(dict(custom="BARR-C " + rule, diagnostic="barr-c-" + rule,
                               severity="error", file=name, line=1, column=1, source=name, message=message))

        if not re.fullmatch(r"[a-z0-9_]+", stem):
            reject(BASE, "ベース名は半角英小文字、数字、アンダースコアで構成してください")
        if not dot or extension not in ("c", "h"):
            reject(UNIQUE, "拡張子には .c または .h を使用してください")
        elif name in seen:
            reject(UNIQUE, "拡張子を含むファイル名が重複しています")
        if dot and extension.lower() == "h" and stem.lower() in STANDARD_HEADERS:
            reject(STANDARD, "C または C++ の標準ヘッダーと異なるベース名を使用してください")
        seen.add(name)
    return issues


def analyze(names):
    targets = dict.fromkeys(RULES, len(names))
    targets[STANDARD] = sum(name.lower().endswith(".h") for name in names)
    return dict(issues=check_names(names), file_name_targets=targets)

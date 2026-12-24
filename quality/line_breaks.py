"""BARR-C 3.3 on generated physical lines, using the spacing scanner's tokens."""
import re

STATEMENT, SEPARATION, TRAILER = RULES = ("3.3.a", "3.3.b", "3.3.c")
MARKER = "/* End of file */"
EOF = "\n\n" + MARKER + "\n"
CONTROL = {"if", "else", "switch", "while", "for"}
BLANK_RUN = re.compile(r"(?m)^(?:[ \t]*\n){2,}")


class LineBreaks:
    def __init__(self, raw, physical, types, check):
        self.raw, self.physical, self.check = raw, physical, check
        self.types = types | {"static", "extern", "struct", "union", "enum", "typedef"}
        self.blocks = []
        self.current = self.last = None
        self.end = self.initializer = 0
        self.statements = {}
        self.separators = set()
        self.markers = 0

    def boundary(self, current, offset):
        # A run of standalone comments belongs to the following statement.
        # Its first line, not the first token of the statement, follows the gap.
        if (self.last in ("{", "label") or current == "else"
                or not (current in CONTROL or self.last in CONTROL
                        or (self.last == "declaration" and current != "declaration"))):
            return
        pos = self.physical(offset)
        between = self.raw[self.end:pos].split("\n")
        middle = between[1:-1]
        valid = bool(middle and not middle[0].strip() and all(line.strip() for line in middle[1:]))
        if middle:
            self.separators.add(self.end + len(between[0]) + 1)
        self.check(SEPARATION, valid, "処理に付くコメントを含めたまとまりの前に空行を1行置いてください", pos)

    def observe(self, token, scope, previous, offset):
        if token == ";" and scope not in ("for", "infinite"):
            pos = self.physical(offset)
            line = self.raw.rfind("\n", 0, pos) + 1
            self.statements.setdefault(line, []).append(pos)
        if not self.blocks:
            if token == "{" and previous == ")" and scope is None:
                self.blocks.append("function")
                self.last, self.end = "{", self.physical(offset)
            return
        if self.initializer:
            self.initializer += (token == "{") - (token == "}")
            return
        if token == "}":
            self.last, self.end = self.blocks.pop(), self.physical(offset)
            self.current = None
            return
        if self.current is None:
            if token in ("case", "default"):
                self.current = "label"
            elif token in self.types or token.endswith("_t"):
                self.current = "declaration"
            else:
                self.current = token if token in CONTROL else "statement"
            self.boundary(self.current, offset)
        if token == "{":
            if self.current == "declaration":
                self.initializer = 1
                return
            self.blocks.append(self.current)
            self.last, self.end = "{", self.physical(offset)
            self.current = None
        elif ((token == ";" and scope not in ("for", "infinite"))
              or (token == ":" and self.current == "label")):
            self.last, self.end = self.current, self.physical(offset)
            self.current = None

    def finish(self, original):
        for positions in self.statements.values():
            self.check(STATEMENT, len(positions) == 1, "1行には1文だけ記述してください",
                       positions[1] if len(positions) > 1 else positions[0])
        for run in BLANK_RUN.finditer(self.raw):
            if run.start() not in self.separators:
                self.check(SEPARATION, False, "連続する空行を1行にまとめてください", run.start())
        valid = (self.markers == 1 and original.endswith(EOF)
                 and bool(original[:-len(EOF)].rsplit("\n", 1)[-1].strip()))
        pos = self.raw.rfind("\n", 0, len(self.raw.rstrip("\n"))) + 1
        self.check(TRAILER, valid, "空行1つの後に /* End of file */ を置き、LF 1つで終了してください", pos)

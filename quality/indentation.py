"""BARR-C 3.4.a/b on physical lines and statement starts in generated switches."""
from dataclasses import dataclass

STEP = 4
INDENT, SWITCH = RULES = ("3.4.a", "3.4.b")


@dataclass
class Switch:
    depth: int
    pos: int
    column: int
    case_block: bool = False
    label: bool = False
    start: bool = True
    error: tuple = ()


class Indentation:
    def __init__(self, raw, physical, check):
        self.raw, self.physical, self.check = raw, physical, check
        self.comments = []
        self.stack = []
        self.pending = None

    def comment(self, start, end):
        self.comments.append((self.physical(start), self.physical(end-1)+1))

    def lines(self):
        # Remove only comment text, retaining physical line boundaries and the
        # actual indentation of mixed comment/code lines. Include directives.
        pieces, cursor = [], 0
        for start, end in self.comments:
            pieces.extend((self.raw[cursor:start], "\n" * self.raw.count("\n", start, end)))
            cursor = end
        pieces.append(self.raw[cursor:])
        cursor = 0
        for line, code in zip(self.raw.split("\n"), "".join(pieces).split("\n")):
            if code.strip():
                width = len(line) - len(line.lstrip(" "))
                self.check(INDENT, width % STEP == 0, "行頭の空白を4桁単位にしてください", cursor + width)
            cursor += len(line) + 1

    def column(self, pos):
        return pos - self.raw.rfind("\n", 0, pos)

    def expect(self, switch, offset, extra=0):
        if switch.error:
            return
        pos = self.physical(offset)
        expected = switch.column + STEP + extra
        if self.column(pos) != expected:
            switch.error = pos, expected

    def observe(self, token, depth, offset, questions):
        if self.stack:
            switch = self.stack[-1]
            direct = switch.depth + int(switch.case_block)
            if token == "}" and depth == direct + 1:
                switch.start = True
            elif depth == direct:
                if token == "}":
                    if switch.case_block:
                        self.expect(switch, offset)
                        switch.case_block = False
                        switch.start = True
                    else:
                        self.stack.pop()
                        pos, col = switch.error or (switch.pos, 0)
                        self.check(SWITCH, not switch.error,
                                   f"switch 内のラベル、文、break の位置を確認し、この行を {col} 桁目に揃えてください", pos)
                        if self.stack:
                            self.stack[-1].start = True
                elif token in ("case", "default"):
                    self.expect(switch, offset)
                    switch.label, switch.start = True, False
                elif switch.label and token == ":" and not questions:
                    switch.label, switch.start = False, True
                elif token == ";":
                    switch.start = True
                elif switch.start:
                    if token == "{" and not switch.case_block:
                        switch.case_block = True
                        self.expect(switch, offset)
                    else:
                        self.expect(switch, offset, 0 if token == "break" else STEP)
                        switch.start = False
        if token == "switch":
            pos = self.physical(offset)
            self.pending = Switch(depth + 1, pos, self.column(pos))
        elif self.pending and self.pending.depth == depth + 1 and token in ("{", ";"):
            if token == "{":
                self.stack.append(self.pending)
            self.pending = None

"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const {generatedIdentifierStats} = require("./editor-core.cjs");

test("prefix length comes from distinct spellings across generated files", () => {
  const base = "get_" + "reading_".repeat(10);
  const files = {
    "a.h": "int " + base + "min(void);\nint " + base + "min(void);",
    "a.c": "int " + base + "max(void) {return 0;}"
  };
  const stats = generatedIdentifierStats(files);
  assert.equal(stats.maxLength, base.length + 3);
  assert.equal(stats.requiredPrefix, base.length + 2);
  assert.deepEqual(Array.from(stats.pair), [base + "max", base + "min"]);
  assert.equal(stats.longest, base + "max");
});

test("only C identifier tokens count, including macros but excluding include paths", () => {
  const stats = generatedIdentifierStats({"bits.h": [
    '#include "some_long_filename.h"', '#include <more_long_names.h>',
    "/* block_comment */", "// long_line_comment", "const char *s = \"string_with_\\\"quote\";",
    "unsigned long u = 0xFFFFFFFFUL;", "float f = 1.23456789e-20f;",
    "#define FLAG_A 1U", "#define FLAG_B 2U"
  ].join("\n")});
  assert.equal(stats.maxLength, 6);
  assert.equal(stats.requiredPrefix, 6);
  assert.deepEqual(Array.from(stats.pair), ["FLAG_A", "FLAG_B"]);
});

test("shorter exact prefixes require one more character and comparison is case sensitive", () => {
  assert.equal(generatedIdentifierStats({"a.c": "int abc, abcd;"}).requiredPrefix, 4);
  assert.equal(generatedIdentifierStats({"a.c": "int abc, Abc;"}).requiredPrefix, 1);
  assert.equal(generatedIdentifierStats({"a.c": "int abc; int abc;"}).requiredPrefix, 0);
  assert.equal(generatedIdentifierStats({}).maxLength, 0);
});

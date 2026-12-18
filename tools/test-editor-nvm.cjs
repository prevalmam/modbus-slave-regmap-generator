"use strict";

// Exercise the shipped HTML's model and generator without a browser DOM.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
assert.ok(!html.includes("\r"), "The shipped HTML must use LF consistently");
const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)]
  .filter(match => !/type="application\/json"/i.test(match[1])).map(match => match[2]);
assert.equal(scripts.length, 1);
const script = scripts[0];
new vm.Script(script); // Check the entire bundle, including the UI code.
const boundary = script.indexOf("const editorTabs =");
assert.ok(boundary > 0, "The pure model/generator prefix must exist");
const context = vm.createContext({});
vm.runInContext(script.slice(0, boundary), context);

function row(type, count, offset = 0, name = "value", address = 1) {
  return context.draftRow({address, name, type, length: count, nvmOffset: offset,
    ...(type === "string" ? {default: "ABC"} : {})});
}

function project(registers, lengthDefs = []) {
  return {config: {nvmSize: "256"}, lengthDefs, enums: [], groupValidationDefs: [], registers};
}

function maximum(draft, expected) {
  const inspection = context.inspectProject(draft);
  assert.equal(inspection.errors.length, 0, JSON.stringify(inspection.errors));
  const files = context.generateModbusFiles(inspection.validated);
  const header = files["modbus_reg_map_slave.h"];
  const matches = [...header.matchAll(/^#define NVM_MAX_ENTRY_SIZE_BYTES \((\d+)U\)$/gm)];
  if (expected === 0) {
    assert.doesNotMatch(Object.values(files).join("\n").replace(/^#include .*$/gm, ""),
      /\b(?:NVM_MAX_ENTRY_SIZE_BYTES|NVM_OFFSET_UNUSED|NVM_TOTAL_SIZE|nvm_offset|modbus_reg_nvm_\w+)\b/);
  } else {
    assert.equal(matches.length, 1);
    assert.equal(Number(matches[0][1]), expected);
    const unused = header.indexOf("#define NVM_OFFSET_UNUSED");
    assert.ok(unused >= 0 && unused < matches[0].index);
    assert.ok(matches[0].index < header.indexOf("#endif"));
  }
  assert.ok(!header.includes("@NVM_MAX_ENTRY_SIZE_BYTES@"));
  const count = draft.registers.length;
  assert.ok(files["modbus_reg_map_slave_internal.h"].includes("#define MODBUS_REG_TABLE_COUNT (" + count + "U)\n"));
  assert.doesNotMatch(files["modbus_reg_map_slave_internal.h"], /\bg_reg_table_slave\b/);
  const table = files["modbus_slave.c"].split("static const reg_table_entry_t g_reg_table_slave[MODBUS_REG_TABLE_COUNT] = {")[1].split("\n};")[0];
  assert.equal([...table.matchAll(/^    \{$/gm)].length, count);
  return files;
}

for (const [type, bytes] of [["uint16_t", 2], ["uint32_t", 4], ["float", 4]]) {
  test(type + " scalar and array sizes are bytes", () => {
    maximum(project([row(type, 1)]), bytes);
    maximum(project([row(type, 3)]), bytes * 3);
  });
}

test("NVM checks the next entry only while ready and in bounds", () => {
  const files = maximum(project([row("uint16_t", 1)]), 2);
  const source = files["modbus_slave.c"];
  const body = source.split("static modbus_uint8_t nvm_storage_is_ready(void)")[1].split("\n}")[0];
  assert.equal(body.replace(/\s+/g, " ").trim(), [
    "{ uint16_t i = 0U; modbus_uint8_t ready = 1U; const reg_table_entry_t *entry;",
    "while ((i < MODBUS_REG_TABLE_COUNT) && (ready != 0U)) {",
    "entry = &g_reg_table_slave[i];",
    "if (nvm_entry_is_valid(entry) != 0U) {",
    "if (modbus_reg_bytes(entry) == (void *)0) {",
    "ready = 0U; } } ++i; } return ready;"
  ].join(" "));
});

test("table holds typed element indices and public headers hide the pools", () => {
  const files = maximum(project([
    row("uint16_t", 1), row("float", 2, 8, "samples", 10), row("string", 12, 16, "label", 20)
  ]), 12);
  const source = files["modbus_slave.c"];
  const [definitions, table] = source.split("static const reg_table_entry_t g_reg_table_slave[MODBUS_REG_TABLE_COUNT] = {");
  assert.ok(table);
  const internal = files["modbus_reg_map_slave_internal.h"];
  assert.doesNotMatch(files["modbus_reg_map_slave.h"], /g_mb_|value_index/);
  assert.doesNotMatch(internal, /void\s*\*/);
  for (const [i, [type, name, count, suffix]] of [["uint16_t", "value", 1, "uint16"],
      ["modbus_float32_t", "samples", 2, "float"], ["char", "label", 12, "string"]].entries()) {
    const slot = "MB_I" + i + "_" + name;
    assert.ok(internal.includes("#define " + slot + " (0U)"));
    assert.ok(table.includes("\n        " + slot + ","));
    assert.ok(definitions.includes("static " + type + " g_mb_ram_" + suffix + "[" + count + "] = "));
    const parameterCount = type === "char" ? count : 1;
    for (const prefix of type === "char" ? ["default"] : ["default", "min", "max"]) {
      const symbol = "g_mb_" + prefix + "_" + suffix;
      assert.ok((type === "char" ? table : definitions).includes("static const " + type + " " + symbol + "[" + parameterCount + "] = "), symbol);
    }
  }
});

test("strings use the fixed field length without an extra terminator", () => {
  const files = maximum(project([row("string", 12)]), 12);
  assert.match(files["modbus_slave.c"], /sizeof\(char\) \* 12U,/);
});

test("length macros are resolved for arrays and strings", () => {
  for (const [type, bytes] of [["uint16_t", 12], ["string", 6]]) {
    const files = maximum(project([row(type, "VALUE_COUNT")], [{name: "VALUE_COUNT", length: "6"}]), bytes);
    if (type === "string") assert.match(files["modbus_slave.c"], /sizeof\(char\) \* VALUE_COUNT,/);
  }
});

test("reserved rows keep their slot without an index macro and public sizes stay available", () => {
  const files = maximum(project([
    row("string", 4, 0, "label"), row("reserved", 3, "-", "gap", 10),
    row("uint16_t", 1, "-", "after_gap", 20)
  ]), 4);
  const index = files["modbus_reg_idx_slave.h"];
  assert.doesNotMatch(index, /MODBUS_IDX_gap/);
  assert.match(index, /^#define MODBUS_IDX_after_gap  \(2\)$/m);
  assert.match(files["modbus_slave.c"], /REG_TYPE_RESERVED/);
  const output = Object.values(files).join("\n");
  assert.doesNotMatch(output, /\b(?:NVM_MAX_OFFSET|MODBUS_SINGLE_REG_DATA_LENGTH|MODBUS_DIAG_SUBFUNC_RETURN_QUERY|MODBUS_IDX_gap)\b/);
  assert.match(output, /#define MODBUS_label_MAX_LENGTH\s+\(4U\)/);
  assert.match(output, /#define MODBUS_label_BUFFER_SIZE\s+\(MODBUS_label_MAX_LENGTH \+ 1U\)/);
});

test("larger RAM-only and reserved entries do not increase the maximum", () => {
  maximum(project([
    row("uint16_t", 1), row("string", 12, 16, "largest", 10),
    row("float", 2, 32, "middle", 30), row("uint32_t", 20, "-", "ram_only", 100),
    row("reserved", 50, "-", "reserved_area", 200)
  ]), 12);
});

test("no NVM entries omit persistence symbols; an empty table stays an invalid UI input", () => {
  maximum(project([row("uint32_t", 20, "-"), row("reserved", 50, "-", "reserved_area", 100)]), 0);
  assert.equal(context.inspectProject(project([])).validated, null);
});

test("NVM validation copies complete numeric values through byte pointers", () => {
  const draft = project([row("uint16_t", 2)]);
  const source = maximum(draft, 4)["modbus_slave.c"];
  for (const type of ["uint16_t", "uint32_t", "modbus_float32_t"]) {
    const offset = "(uint16_t)(i * (uint16_t)sizeof(" + type + "))";
    assert.ok(source.includes("memmove((modbus_uint8_t *)&value, &data[" + offset + "], sizeof(value));"), type);
  }
});

test("enum registers contribute their uint16 wire size", () => {
  const draft = project([row("uint16_t", 1)]);
  draft.enums = [{id: "mode", label: "Mode", members: [{id: "off", value: 0, label: "Off"}]}];
  draft.registers[0].enumDomain = {kind: "enum", enumId: "mode", defaultMemberId: "off"};
  const files = maximum(draft, 2);
  assert.ok(files["modbus_reg_enums_slave.h"]);
  assert.ok(files["modbus_slave.c"].includes("memmove((modbus_uint8_t *)&raw, data, sizeof(raw));"));
});

test("string and numeric arrays expose their register index without element aliases", () => {
  const files = maximum(project([
    row("string", "FIELD_LEN", 0, "label"), row("uint16_t", "FIELD_LEN", 8, "samples", 10),
    context.draftRow({address: "-", access: "-", name: "private_ram", nvmOffset: "-"})
  ], [{name: "FIELD_LEN", length: "4"}]), 8);
  const index = files["modbus_reg_idx_slave.h"];
  assert.match(index, /^#define MODBUS_IDX_label  \(0\)$/m);
  assert.doesNotMatch(index, /MODBUS_IDX_label_\d/);
  assert.match(index, /^#define MODBUS_IDX_samples  \(1\)$/m);
  assert.doesNotMatch(index, /MODBUS_IDX_samples_\d/);
  assert.match(index, /^#define MODBUS_IDX_private_ram  \(2\)$/m);
});

for (const name of ["NVM_MAX_ENTRY_SIZE_BYTES", "MODBUS_REG_TABLE_COUNT"]) {
  test(name + " cannot be reused as a variable or length macro", () => {
    for (const draft of [project([row("uint16_t", 1, 0, name)]),
      project([row("uint16_t", name)], [{name, length: "1"}])]) {
      const inspection = context.inspectProject(draft);
      assert.equal(inspection.validated, null);
      assert.ok(inspection.errors.some(error => error.text.includes(name)));
    }
  });
}

test("enum members cannot collide with the generated macro", () => {
  const draft = project([]);
  draft.enums = [{id: "nvm_max_entry", label: "Size", members: [{id: "size_bytes", value: 0, label: "Zero"}]}];
  const inspection = context.inspectProject(draft);
  assert.equal(inspection.validated, null);
  assert.ok(inspection.errors.some(error => error.text.includes("NVM_MAX_ENTRY_SIZE_BYTES")));
});

test("storage generation rejects a missing type case or slot outside its pool", () => {
  const entries = context.generatorEntries(context.inspectProject(project([row("uint16_t", 1)])).validated);
  for (const invalid of [{enumType: "REG_TYPE_UNKNOWN"}, {start: 1}, {count: 0}, {bytes: 3}]) {
    assert.throws(() => context.generateStorage([{...entries[0], ...invalid}]), /storage or type dispatch missing/);
  }
  assert.doesNotThrow(() => context.generateStorage(entries));
});

test("inactive storage types are named separately from unknown values", () => {
  const check = context.inspectProject(project([row("float", 1)]));
  assert.equal(check.errors.length, 0);
  const files = context.generateModbusFiles(check.validated);
  const names = ["UINT16", "UINT32", "FLOAT", "STRING", "UINT16_ARRAY", "UINT32_ARRAY", "FLOAT_ARRAY", "RESERVED"];
  for (const file of ["modbus_slave.c"]) {
    const arms = files[file].split("switch (entry->type)").slice(1);
    assert.ok(arms.length, file);
    for (const arm of arms) {
      const cases = arm.split("default:")[0];
      assert.deepEqual([...cases.matchAll(/case REG_TYPE_(\w+):/g)].map(m => m[1]).sort(), [...names].sort());
      assert.match(cases, /break;\s*$/);
    }
  }
  const map = files["modbus_slave.c"];
  assert.match(map, /case REG_TYPE_RESERVED:\s*\/\* @no_action [^*]+\*\/\s*break;\s*default:/);
  assert.doesNotMatch(map, /g_mb_ram_(uint16|uint32|string)\[/);
  assert.match(files["modbus_slave.c"], /case REG_TYPE_RESERVED:\s*result = -1;\s*break;\s*default:\s*result = -1;/);
});

test("unclassified enum extensions stop generation before an unused case can be emitted", () => {
  const altered = script.slice(0, boundary).replace("REG_TYPE_RESERVED\n} reg_type_t;",
    "REG_TYPE_RESERVED,\n    REG_TYPE_NEW\n} reg_type_t;");
  assert.notEqual(altered, script.slice(0, boundary));
  const next = vm.createContext({});
  vm.runInContext(altered, next);
  assert.throws(() => next.generateStorage([]), /Review enum switch policy for reg_type_t/);
  assert.throws(() => context.requireEnumPolicy("typedef enum { X, Y, COUNT } groups;", "groups", ["X", "COUNT"]),
    /Review enum switch policy/);
});

test("NVM float bounds accept both signed zeros and reject NaN and infinity", () => {
  const inspection = context.inspectProject(project([row("float", 1)]));
  assert.equal(inspection.errors.length, 0);
  const source = context.generateModbusFiles(inspection.validated)["modbus_slave.c"];
  const validator = source.split("static modbus_uint8_t validate_float_data(")[1].split("return valid;")[0];
  assert.doesNotMatch(validator, /\bvalue\s*[!=]=/);
  const condition = validator.match(/if \(([^{}]+)\) \{\s*valid = 0U;/);
  assert.ok(condition);
  const invalid = new Function("value", "min_value", "max_value", "return " + condition[1]);
  for (const value of [-1, -0, +0, 1]) assert.equal(invalid(value, -1, 1), false);
  for (const value of [NaN, Infinity, -Infinity, -2, 2]) assert.equal(invalid(value, -1, 1), true);
  assert.equal(invalid(-0, 1, 2), true);
});

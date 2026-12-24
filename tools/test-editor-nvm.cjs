"use strict";
const {joinCExpressions, definitionBody} = require("./c-test-layout.cjs");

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
  return {userDictionary: require("./fixture-words.cjs").fixtureWords(), config: {nvmSize: "256"}, lengthDefs, enums: [], groupValidationDefs: [], registers};
}

function maximum(draft, expected) {
  const inspection = context.inspectProject(draft);
  assert.equal(inspection.errors.length, 0, JSON.stringify(inspection.errors));
  const files = context.generateModbusFiles(inspection.validated);
  const header = files["modbus_reg_map_slave.h"];
  const matches = [...header.matchAll(/^#define NVM_MAXIMUM_ENTRY_SIZE_BYTES \((\d+)U\)$/gm)];
  if (expected === 0) {
    assert.doesNotMatch(Object.values(files).join("\n").replace(/^(?:#include | \* File: ).*$/gm, ""),
      /\b(?:NVM_MAXIMUM_ENTRY_SIZE_BYTES|NVM_OFFSET_UNUSED|NVM_TOTAL_SIZE|nvm_offset|modbus_register_nvm_\w+)\b/);
  } else {
    assert.equal(matches.length, 1);
    assert.equal(Number(matches[0][1]), expected);
    const unused = header.indexOf("#define NVM_OFFSET_UNUSED");
    assert.ok(unused >= 0 && unused < matches[0].index);
    assert.ok(matches[0].index < header.indexOf("#endif"));
  }
  assert.ok(!header.includes("@NVM_MAXIMUM_ENTRY_SIZE_BYTES@"));
  const count = draft.registers.length;
  assert.ok(files["modbus_reg_map_slave_internal.h"].includes("#define MODBUS_REGISTER_TABLE_COUNT (" + count + "U)\n"));
  assert.doesNotMatch(files["modbus_reg_map_slave_internal.h"], /\bs_register_table_slave\b/);
  const table = files["modbus_slave.c"].split(/static const register_table_entry_t s_register_table_slave\[\s*MODBUS_REGISTER_TABLE_COUNT\]\s*= \{/)[1].split("\n};")[0];
  assert.equal([...table.matchAll(/^    \{$/gm)].length, count);
  const entries = context.generatorEntries(inspection.validated);
  assert.deepEqual([...table.matchAll(/^    \{\n +(\d+U),$/gm)].map(m => m[1]),
    Array.from(entries, entry => entry.address + "U"));
  assert.deepEqual([...table.matchAll(/^ +REGISTER_TYPE_\w+,\n +(\d+U),$/gm)].map(m => m[1]),
    Array.from(entries, entry => entry.count + "U"));
  return files;
}

for (const [type, bytes] of [["uint16_t", 2], ["uint32_t", 4], ["float", 4]]) {
  test(type + " scalar and array sizes are bytes", () => {
    maximum(project([row(type, 1)]), bytes);
    maximum(project([row(type, 3)]), bytes * 3);
  });
}

test("5.3.c array getters and absent bounds use unsigned zero only for unsigned types", () => {
  for (const [type, bytes, zero] of [
    ["uint16_t", 2, "(uint16_t)0U"], ["uint32_t", 4, "(uint32_t)0U"], ["float", 4, "(modbus_float32_t)0"]
  ]) {
    const c = maximum(project([row(type, 3)]), bytes * 3)["modbus_slave.c"];
    assert.equal(c.split("result = " + zero + ";").length - 1, 2, type);
    assert.doesNotMatch(c, /\(uint(?:16|32)_t\)0\b|\(modbus_float32_t\)0U\b|\(void \*\)0U\b/);
  }
  const c = joinCExpressions(maximum(project([row("string", 4)]), 4)["modbus_slave.c"]);
  for (const width of [16, 32]) {
    const zero = "(uint" + width + "_t)0U;";
    for (const name of ["validate_uint" + width + "_data", "decode_uint" + width + "_entry"]) {
      assert.ok(definitionBody(c, name).includes("maximum_value = " + zero), name);
    }
  }
  assert.match(c, /maximum_value += \(modbus_float32_t\)0;/);
});

test("6.2.f and 7.1.e NVM restore uses register_table_index in the signature and caller loop", () => {
  const inspection = context.inspectProject(context.sampleProject());
  assert.equal(inspection.errors.length, 0, JSON.stringify(inspection.errors));
  const source = context.generateModbusFiles(inspection.validated)["modbus_slave.c"];
  const declarations = [...source.matchAll(/^static modbus_bool_t nvm_restore_entry ?\(\s*const uint16_t (\w+),/gm)];
  assert.deepEqual(declarations.map(match => match[1]), ["register_table_index", "register_table_index"]);
  const entry = joinCExpressions(definitionBody(source, "nvm_restore_entry"));
  assert.match(entry, /&s_register_table_slave\[register_table_index\]/);
  assert.match(entry, /modbus_register_enum_wire_value_is_valid\(register_table_index, raw\)/);
  assert.doesNotMatch(entry, /\bi\b/);
  const restore = joinCExpressions(definitionBody(source, "modbus_register_nvm_restore"));
  assert.match(restore, /for \(register_table_index = 0U;\s+register_table_index < MODBUS_REGISTER_TABLE_COUNT;\s+\+\+register_table_index\)\s*\{\s*if \(nvm_restore_entry\(register_table_index, p_source\)/);
});

test("NVM checks the next entry only while ready and in bounds", () => {
  const files = maximum(project([row("uint16_t", 1)]), 2);
  const source = files["modbus_slave.c"];
  const body = source.split("static modbus_bool_t nvm_storage_is_ready (void)")[1].split("\n}")[0];
  assert.equal(body.replace(/\s+/g, " ").trim(), [
    "{ uint16_t register_table_index = 0U; modbus_bool_t b_is_ready = MODBUS_TRUE;",
    "while ((register_table_index < MODBUS_REGISTER_TABLE_COUNT) && (b_is_ready != MODBUS_FALSE)) {",
    "const register_table_entry_t * const p_entry = &s_register_table_slave[register_table_index];",
    "if (nvm_entry_is_valid(p_entry) != MODBUS_FALSE) {",
    "if (modbus_register_bytes(p_entry) == (void *)0) {",
    "b_is_ready = MODBUS_FALSE; } } ++register_table_index; } return b_is_ready;"
  ].join(" "));
});

test("table holds typed element indices and public headers hide the pools", () => {
  const files = maximum(project([
    row("uint16_t", 1), row("float", 2, 8, "samples", 10), row("string", 12, 16, "label", 20)
  ]), 12);
  const source = files["modbus_slave.c"];
  const [definitions, table] = source.split(/static const register_table_entry_t s_register_table_slave\[\s*MODBUS_REGISTER_TABLE_COUNT\]\s*= \{/);
  assert.ok(table);
  const internal = files["modbus_reg_map_slave_internal.h"];
  assert.doesNotMatch(files["modbus_reg_map_slave.h"], /s_modbus_|value_index/);
  assert.doesNotMatch(internal, /void\s*\*/);
  for (const [i, [type, name, count, suffix]] of [["uint16_t", "value", 1, "uint16"],
      ["modbus_float32_t", "samples", 2, "float"], ["char", "label", 12, "string"]].entries()) {
    const slot = "MODBUS_I" + i + "_" + name.toUpperCase();
    assert.ok(internal.includes("#define " + slot + " (0U)"));
    assert.ok(table.includes("\n        " + slot + ","));
    assert.ok(definitions.includes("static " + type + " s_modbus_ram_" + suffix + "[" + count + "] = "));
    const parameterCount = type === "char" ? count : 1;
    for (const prefix of type === "char" ? ["default"] : ["default", "minimum", "maximum"]) {
      const symbol = "s_modbus_" + prefix + "_" + suffix;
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
  assert.doesNotMatch(index, /MODBUS_INDEX_GAP/);
  assert.match(index, /^#define MODBUS_INDEX_AFTER_GAP  \(2U\)$/m);
  assert.match(files["modbus_slave.c"], /REGISTER_TYPE_RESERVED/);
  const output = Object.values(files).join("\n");
  assert.doesNotMatch(output, /\b(?:NVM_MAX_OFFSET|MODBUS_SINGLE_REGISTER_DATA_LENGTH|MODBUS_DIAG_SUBFUNC_RETURN_QUERY|MODBUS_INDEX_GAP)\b/);
  assert.match(output, /#define MODBUS_LABEL_MAXIMUM_LENGTH\s+\(4U\)/);
  assert.match(output, /#define MODBUS_LABEL_BUFFER_SIZE\s+\(MODBUS_LABEL_MAXIMUM_LENGTH \+ 1U\)/);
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
  const source = joinCExpressions(maximum(draft, 4)["modbus_slave.c"]);
  for (const type of ["uint16_t", "uint32_t", "modbus_float32_t"]) {
    const offset = "(uint16_t)(element_index * (uint16_t)sizeof(" + type + "))";
    assert.ok(source.includes("memmove((modbus_uint8_t *)&value, &p_data[" + offset + "], sizeof(value));"), type);
  }
});

test("enum registers contribute their uint16 wire size", () => {
  const draft = project([row("uint16_t", 1)]);
  draft.enums = [{id: "mode", label: "Mode", members: [{id: "off", value: 0, label: "Off"}]}];
  draft.registers[0].enumDomain = {kind: "enum", enumId: "mode", defaultMemberId: "off"};
  const files = maximum(draft, 2);
  assert.ok(files["modbus_reg_enums_slave.h"]);
  assert.ok(files["modbus_slave.c"].includes("memmove((modbus_uint8_t *)&raw, p_data, sizeof(raw));"));
});

test("string and numeric arrays expose their register index without element aliases", () => {
  const files = maximum(project([
    row("string", "FIELD_LENGTH", 0, "label"), row("uint16_t", "FIELD_LENGTH", 8, "samples", 10),
    context.draftRow({address: "-", access: "-", name: "private_ram", nvmOffset: "-"})
  ], [{name: "FIELD_LENGTH", length: "4"}]), 8);
  const index = files["modbus_reg_idx_slave.h"];
  assert.match(index, /^#define MODBUS_INDEX_LABEL  \(0U\)$/m);
  assert.doesNotMatch(index, /MODBUS_INDEX_LABEL_\d/);
  assert.match(index, /^#define MODBUS_INDEX_SAMPLES  \(1U\)$/m);
  assert.doesNotMatch(index, /MODBUS_INDEX_SAMPLES_\d/);
  assert.match(index, /^#define MODBUS_INDEX_PRIVATE_RAM  \(2U\)$/m);
});

for (const name of ["NVM_MAXIMUM_ENTRY_SIZE_BYTES", "MODBUS_REGISTER_TABLE_COUNT"]) {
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
  draft.enums = [{id: "nvm_maximum_entry", label: "Size", members: [{id: "size_bytes", value: 0, label: "Zero"}]}];
  const inspection = context.inspectProject(draft);
  assert.equal(inspection.validated, null);
  assert.ok(inspection.errors.some(error => error.text.includes("NVM_MAXIMUM_ENTRY_SIZE_BYTES")));
});

test("storage generation rejects a missing type case or slot outside its pool", () => {
  const entries = context.generatorEntries(context.inspectProject(project([row("uint16_t", 1)])).validated);
  for (const invalid of [{enumType: "REGISTER_TYPE_UNKNOWN"}, {start: 1}, {count: 0}, {bytes: 3}]) {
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
    const arms = files[file].split("switch (p_entry->type)").slice(1);
    assert.ok(arms.length, file);
    for (const arm of arms) {
      const cases = arm.split("default:")[0];
      assert.deepEqual([...cases.matchAll(/case REGISTER_TYPE_(\w+):/g)].map(m => m[1]).sort(), [...names].sort());
      assert.match(cases, /break;\s*$/);
    }
  }
  const map = files["modbus_slave.c"];
  assert.match(map, /case REGISTER_TYPE_RESERVED:\s*\/\* @no_action [^*]+\*\/\s*break;\s*default:/);
  assert.doesNotMatch(map, /s_modbus_ram_(uint16|uint32|string)\[/);
  assert.match(files["modbus_slave.c"], /case REGISTER_TYPE_RESERVED:\s*result = -1;\s*break;\s*default:\s*result = -1;/);
});

test("unclassified enum extensions stop generation before an unused case can be emitted", () => {
  const altered = script.slice(0, boundary).replace("REGISTER_TYPE_RESERVED\n} register_type_t;",
    "REGISTER_TYPE_RESERVED,\n    REGISTER_TYPE_NEW\n} register_type_t;");
  assert.notEqual(altered, script.slice(0, boundary));
  const next = vm.createContext({});
  vm.runInContext(altered, next);
  assert.throws(() => next.generateStorage([]), /Review enum switch policy for register_type_t/);
  assert.throws(() => context.requireEnumPolicy("typedef enum { X, Y, COUNT } groups;", "groups", ["X", "COUNT"]),
    /Review enum switch policy/);
});

test("NVM float validation checks every element against its inclusive bounds", () => {
  const scalar = {...row("float", 1), min: 1, max: 2, default: 1};
  const array = {...row("float", 3, 4, "samples", 3), min: -1, max: 1, default: 0};
  const inspection = context.inspectProject(project([scalar, array]));
  assert.equal(inspection.errors.length, 0);
  const source = context.generateModbusFiles(inspection.validated)["modbus_slave.c"];
  assert.match(definitionBody(source, "nvm_restore_entry"), /nvm_data_is_valid\(p_entry, p_data\)/);
  assert.match(definitionBody(source, "nvm_data_is_valid"),
    /case REGISTER_TYPE_FLOAT:\s+case REGISTER_TYPE_FLOAT_ARRAY:\s+b_is_valid = validate_float_data\(p_entry, p_data\);/);
  const validator = joinCExpressions(definitionBody(source, "validate_float_data"));
  assert.doesNotMatch(validator, /\bvalue\s*[!=]=/);
  // Keep the emitted size check, byte offset, loop, pool lookups and return value.
  const js = validator.replace(/->/g, ".").replace(/\b(\d+)U\b/g, "$1")
    .replaceAll("sizeof(modbus_float32_t)", "4").replaceAll("(uint16_t)", "")
    .replace(/\(void\)memmove\(\(modbus_uint8_t \*\)&value, &p_data\[([^\]]+)\], sizeof\(value\)\);/,
      "value = p_data.getFloat32($1, true);")
    .replace(/\b(?:const )?(?:modbus_bool_t|uint16_t|modbus_float32_t) /g, "let ");
  const validate = new Function("p_entry", "p_data", "s_modbus_minimum_float", "s_modbus_maximum_float", "MODBUS_FALSE", "MODBUS_TRUE", js);
  const entries = context.generatorEntries(inspection.validated);
  function valid(slot, values) {
    const {parameter: value_index, count: length, bytes: size} = entries[slot];
    const data = new DataView(new ArrayBuffer(size));
    values.forEach((value, i) => data.setFloat32(i * 4, value, true));
    return validate({value_index, length, size}, data, entries.map(e => e.min), entries.map(e => e.max), 0, 1);
  }
  for (const value of [1, 2]) assert.equal(valid(0, [value]), 1);
  for (const value of [-0, 3, NaN, Infinity, -Infinity]) assert.equal(valid(0, [value]), 0);
  for (const zero of [-0, +0]) assert.equal(valid(1, [-1, zero, 1]), 1);
  for (const invalid of [NaN, Infinity, -Infinity, -2, 2]) {
    for (let i = 0; i < 3; ++i) {
      const values = [-1, 0, 1];
      values[i] = invalid;
      assert.equal(valid(1, values), 0, String(invalid) + " at index " + i);
    }
  }
});

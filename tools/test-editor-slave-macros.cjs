"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");

function generate(project) {
  const result = core.inspectProject(project);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  return core.generateModbusFiles(result.validated);
}

function enumProject(id, member, lengthName) {
  const p = fixtureProject(core.sampleProject());
  const e = p.enums[0];
  for (const r of p.registers) {
    if (r.enumDomain?.enumId === e.id) {
      r.enumDomain.enumId = id;
      r.enumDomain.defaultMemberId = member;
    }
    if (r.length === p.lengthDefs[0].name) r.length = lengthName;
  }
  p.lengthDefs[0].name = lengthName;
  e.id = id;
  e.members[0].id = member;
  return p;
}

test("moving parser macros ahead of the enum table cannot substitute a register value", () => {
  const p = enumProject("modbus_crc", "size_bytes", "MODBUS_PRIVATE_1");
  const files = generate(p), c = files["modbus_slave.c"];
  assert.match(files["modbus_reg_enums_slave.h"], /MODBUS_CRC_SIZE_BYTES = 0,/);
  assert.match(files["modbus_reg_map_slave.h"], /#define MODBUS_PRIVATE_1 \(12U\)/);
  assert.match(c, /\{ 0U, MODBUS_CRC_SIZE_BYTES \}/);
  assert.doesNotMatch(c, /^#define MODBUS_CRC_SIZE_BYTES\b/m);
  assert.match(c, /^#define MODBUS_PRIVATE_2 +\(2U\)/m);
  assert.match(c, /\(length - MODBUS_PRIVATE_2\)/);
  assert.equal(generate(p)["modbus_slave.c"], c);
});

test("uppercase group member names cannot collide with parser macros", () => {
  const p = fixtureProject(core.sampleProject());
  const row = p.registers.find(r => r.name === "lower_limit");
  row.name = "MODBUS_REGISTER_SIZE_BYTES";
  assert.ok(core.inspectProject(p).errors.some(e => e.field === "name" && e.text.includes("snake_case")));
  row.name = "modbus_register_size_bytes";
  const files = generate(p);
  assert.match(files["modbus_reg_write_guard_slave.h"], /uint16_t +modbus_register_size_bytes;/);
  assert.match(files["modbus_slave.c"], /^#define MODBUS_REGISTER_SIZE_BYTES +\(2U\)/m);
});

test("a partial bitset mask cannot overwrite an enum constant", () => {
  const p = enumProject("modbus_used", "system_status_bits", "MODBUS_USED_PRIVATE_1_BITS");
  p.bitsetDefs[0].bits.pop();
  const files = generate(p), c = files["modbus_slave.c"];
  assert.match(files["modbus_reg_enums_slave.h"], /MODBUS_USED_SYSTEM_STATUS_BITS = 0,/);
  assert.match(c, /\{ 0U, MODBUS_USED_SYSTEM_STATUS_BITS \}/);
  assert.doesNotMatch(c, /^#define MODBUS_USED_SYSTEM_STATUS_BITS\b/m);
  assert.match(c, /^#define MODBUS_USED_PRIVATE_2_BITS \\\n    \(/m);
  assert.match(c, /~MODBUS_USED_PRIVATE_2_BITS\)/);
});

test("private aliases replace whole identifiers only and leave comments and literals intact", () => {
  const text = '#include "MAC.h"\n#define MAC (2U)\n/* MAC */\nMAC_EXTRA = MAC + sizeof("MAC");\n';
  const result = core.replaceMacroTokens(text, new Map([["MAC", "ALT"]]));
  assert.equal(result, '#include "MAC.h"\n#define ALT (2U)\n/* MAC */\nMAC_EXTRA = ALT + sizeof("MAC");\n');
  const c = generate(fixtureProject(core.sampleProject()))["modbus_slave.c"];
  assert.match(c, /^#define MODBUS_CRC_SIZE_BYTES +\(2U\)/m);
  assert.doesNotMatch(c, /\bMODBUS_PRIVATE_\d+\b/);
});

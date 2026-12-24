"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const core = require("./editor-core.cjs");

function sample() {
  const project = core.inspectProject(core.sampleProject());
  assert.deepEqual(Array.from(project.errors), []);
  return core.generateModbusFiles(project.validated)["modbus_slave.c"];
}

test("1.6.a explains narrowing and byte access directly before the generated statement", () => {
  const c = sample();
  assert.match(c, /\/\* cast: [^\n]*register width\. \*\/\n +current &= \(uint16_t\)\(~mask\);/);
  assert.match(c, /\/\* cast: [^\n]*65536[^\n]* \*\/\n +p_plan->end_address = \(uint16_t\)end_address_exclusive;/);
  assert.match(c, /\/\* cast: [^\n]*const unsigned char\. \*\/\n +p_snapshot->p_lower_limit\s+= \(const modbus_uint8_t \*\)/);
  assert.match(c, /\/\* cast: [^\n]*object bytes\. \*\/\n +\(void\)memmove\(\s*\(modbus_uint8_t \*\)&validation_copy\.lower_limit,/);
  const notes = c.split("\n").filter(line => line.includes("/* cast:"));
  for (const note of notes) {
    assert.match(note, /^ *\/\* cast: .+ \*\/$/);
    assert.ok(note.length <= 80, note);
  }
});

test("1.6.a explains both cast types in one NVM copy and leaves masked bytes uncluttered", () => {
  const c = sample();
  const copy = c.indexOf("&p_data[(uint16_t)(element_index * (uint16_t)sizeof(uint16_t))]");
  assert.notEqual(copy, -1);
  const before = c.slice(0, copy).trimEnd().split("\n").slice(-4).map(s => s.trim());
  assert.match(before[0], /^\/\* cast: .*byte pointer.* \*\/$/);
  assert.match(before[1], /^\/\* cast: .*offsets.*16-bit.* \*\/$/);
  assert.equal(before[2], "(void)memmove(");
  assert.equal(before[3], "(modbus_uint8_t *)&value,");
  assert.match(c, /\+\+used;\n +p_tx_buffer\[used\] = \(modbus_uint8_t\)\(raw_value & 0xFFU\);/);
});

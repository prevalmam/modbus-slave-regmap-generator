"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");

function named(name) {
  return JSON.parse(JSON.stringify(core.sampleProject()).replaceAll("NAME_LEN", name));
}
function rejects(project, code, name) {
  const {errors, validated} = core.inspectProject(project);
  assert.equal(validated, null);
  assert.ok(errors.some(e => e.text.includes(code) && e.text.includes(name)), JSON.stringify(errors));
}
function files(project) {
  const result = core.inspectProject(project);
  assert.deepEqual(Array.from(result.errors), []);
  return core.generateModbusFiles(result.validated);
}

test("NAME-001 rejects all leading underscores, but preserves embedded underscores", () => {
  for (const name of ["_local", "_Upper", "__TEST"]) rejects(named(name), "NAME-001", name);
  const project = core.sampleProject();
  project.registers[0].name = "_bad";
  rejects(project, "NAME-001", "");
  assert.match(files(named("my_length"))["modbus_reg_map_slave.h"], /#define my_length \(12U\)/);
});

test("NAME-002 checks reserved names and final enum type without rejecting size", () => {
  for (const name of ["int", "memmove", "NULL", "uint8_t", "UINT16_MAX", "strlen", "memexample"]) {
    rejects(named(name), "NAME-002", name);
  }
  const p = core.sampleProject();
  const id = p.enums[0].id;
  const renamed = JSON.parse(JSON.stringify(p).replaceAll(id, "size"));
  rejects(renamed, "NAME-002", "size_t");
  p.registers[0].name = "size";
  assert.match(files(p)["modbus_reg_access_slave.h"], /\bget_size\(/);
});

test("NAME-003 finds local names, public macros and guards, even when the probe is reused", () => {
  for (const name of ["len", "value", "MB_TRUE", "MODBUS_REG_MAP_SLAVE_H",
    "MODBUS_IDX_DeviceName", "MODBUS_DeviceName_MAX_LENGTH", "get_DeviceName_copy"]) {
    rejects(named(name), "NAME-003", name);
  }
  const p = named("get_fresh_copy");
  const before = JSON.stringify(p);
  files(p);
  assert.equal(JSON.stringify(p), before);
  p.registers.find(row => row.name === "DeviceName").name = "fresh";
  rejects(p, "NAME-003", "get_fresh_copy");
  const unused = named("len");
  for (const row of unused.registers) if (row.length === "len") row.length = "12";
  assert.doesNotMatch(files(unused)["modbus_reg_map_slave.h"], /#define len\b/);
});

test("NAME-003 probes once for note edits and rechecks renamed lengths against cached identifiers", t => {
  const generate = core.generateModbusFiles;
  let calls = 0;
  core.generateModbusFiles = (...args) => {
    ++calls;
    return generate(...args);
  };
  t.after(() => { core.generateModbusFiles = generate; });
  const p = core.sampleProject();
  p.registers[0].name = "probe_counter";
  for (const note of ["first", "second"]) {
    p.registers[0].summary = note;
    assert.ok(core.inspectProject(p).validated);
  }
  const renamed = JSON.parse(JSON.stringify(p).replaceAll("NAME_LEN", "len"));
  rejects(renamed, "NAME-003", "len");
  assert.equal(calls, 1);
});

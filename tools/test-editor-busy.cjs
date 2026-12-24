"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const core = require("./editor-core.cjs");
const {functionBody} = require("./bitset-test-support.cjs");

function project() {
  const p = fixtureProject(core.sampleProject());
  p.registers = ["first", "second", "plain"].map((name, index) => core.draftRow({
    address: index, name, type: "uint16_t", length: 1, access: "RW", nvmOffset: index * 2,
    busyReject: index < 2
  }));
  return p;
}
function files(p = project()) {
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  return core.generateModbusFiles(result.validated);
}
test("5.6.a makes Boolean flags available to NVM without communication headers", () => {
  const p = project();
  const row = core.draftRow({name: "level", type: "uint16_t", address: "-", access: "-", nvmOffset: "0"});
  p.registers = [row];
  const f = files(p), map = f["modbus_reg_map_slave.h"];
  assert.ok(!Object.hasOwn(f, "modbus_reg_busy_slave.h"));
  assert.match(map, /typedef modbus_uint8_t modbus_bool_t;/);
  assert.match(map, /#define MODBUS_FALSE\s+\(\(modbus_bool_t\)0U\)/);
  assert.match(map, /#define MODBUS_TRUE\s+\(\(modbus_bool_t\)1U\)/);
  assert.match(f["modbus_slave.c"], /static modbus_bool_t sb_is_nvm_pending = MODBUS_FALSE;/);
  row.nvmOffset = "-";
  assert.doesNotMatch(files(p)["modbus_reg_map_slave.h"], /modbus_bool_t|#define MODBUS_(TRUE|FALSE)\b/);
});

test("5.6.a checks Boolean macro conflicts only for names emitted together", () => {
  for (const name of ["MODBUS_FALSE", "MODBUS_TRUE"]) {
    const p = fixtureProject(core.sampleProject());
    const limit = p.registers.find(r => r.name === "lower_limit");
    limit.name = name;
    assert.ok(core.inspectProject(p).errors.some(e => e.field === "name" && e.text.includes(name)));
    limit.groupValidate = "-";
    assert.ok(core.inspectProject(p).errors.some(e => e.text.includes("snake_case")));
    limit.name = name.toLowerCase();
    files(p);
    const row = core.draftRow({name: "choice", type: "uint16_t", address: "-", access: "-", nvmOffset: "-"});
    p.registers = [row];
    p.enums = [{id: "modbus", label: "Flag", members: [
      {id: "none", value: 0, label: "None"}, {id: name.slice(7).toLowerCase(), value: 1, label: "Value"}
    ]}];
    row.enumDomain = {kind: "enum", enumId: "modbus", defaultMemberId: "none"};
    assert.ok(files(p)["modbus_reg_enums_slave.h"].includes(name + " = 1"));
    row.nvmOffset = "0";
    assert.ok(core.inspectProject(p).errors.some(e => e.text.includes(name)));
    row.enumDomain = null;
    files(p);
  }
});

function dispatch(f = files()) {
  const calls = [], values = [0, 0];
  const c = functionBody(f["modbus_slave.c"], "modbus_write_guard_entry_is_busy");
  const context = vm.createContext({MODBUS_FALSE: 0, MODBUS_INDEX_FIRST: 0, MODBUS_INDEX_SECOND: 1,
    modbus_user_is_busy_first() { calls.push(0); return values[0]; },
    modbus_user_is_busy_second() { calls.push(1); return values[1]; }
  });
  vm.runInContext("function check(register_table_index) {" + c.body.replace("modbus_bool_t b_is_busy;", "let b_is_busy;").replace("(void)register_table_index;", "void register_table_index;") + "}", context);
  return {check: context.check, calls, values};
}

test("busy flags emit required modbus_bool_t callbacks without stored state, old accessors or defaults", () => {
  const f = files(), h = f["modbus_reg_busy_slave.h"], c = f["modbus_slave.c"].split("/* --- Write guards --- */")[1].split("/* --- Register access --- */")[0];
  assert.match(f["modbus_reg_map_slave.h"], /typedef modbus_uint8_t modbus_bool_t;/);
  assert.match(h, /#include "modbus_reg_map_slave\.h"/);
  assert.doesNotMatch(h, /typedef modbus_uint8_t modbus_bool_t;|#define MODBUS_(TRUE|FALSE)\b/);
  assert.doesNotMatch(h, /struct|modbus_reg_write_guard_slave|modbus_user_group_validate|modbus_user_write_check/);
  assert.doesNotMatch(f["modbus_reg_write_guard_slave.h"], /modbus_user_is_busy|modbus_reg_busy_slave/);
  assert.equal((c.match(/\breturn\b/g) || []).length, 1);
  assert.match(c, /return b_is_busy;/);
  for (const name of ["first", "second"]) {
    assert.match(h, new RegExp("modbus_bool_t modbus_user_is_busy_" + name + "\\(void\\);"));
    assert.match(c, new RegExp("case MODBUS_INDEX_" + name.toUpperCase() + ":\\s+b_is_busy = modbus_user_is_busy_" + name + "\\(\\);"));
  }
  assert.doesNotMatch(h, /modbus_user_is_busy_plain/);
  for (const text of Object.values(f)) assert.doesNotMatch(text, /s_busy_reject_bits|modbus_get_busy_reject_|modbus_set_busy_reject_/);
  assert.doesNotMatch(c, /weak|__attribute__|modbus_bool_t modbus_user_is_busy_/);
});

test("dispatch queries current user state once per call and unknown or unguarded entries stay idle", () => {
  const d = dispatch();
  assert.equal(d.check(0), 0);
  d.values[0] = 1; assert.equal(d.check(0), 1);
  d.values[0] = 255; assert.equal(d.check(0), 255);
  d.values[1] = 1; assert.equal(d.check(1), 1);
  assert.equal(d.check(2), 0); assert.equal(d.check(65535), 0);
  assert.deepEqual(d.calls, [0, 0, 0, 1]);
});

test("no busy flags emit no callbacks or hidden default state", () => {
  const p = project(); for (const row of p.registers) row.busyReject = false;
  const f = files(p), d = dispatch(f);
  assert.equal(d.check(0), 0); assert.equal(d.check(1), 0);
  assert.deepEqual(d.calls, []);
  assert.doesNotMatch(f["modbus_reg_busy_slave.h"], /modbus_user_is_busy_/);
  const source = f["modbus_slave.c"];
  assert.match(source, /^static modbus_bool_t modbus_write_guard_entry_is_busy \(/m);
  assert.doesNotMatch(functionBody(source, "modbus_write_guard_entry_is_busy").body, /modbus_user_is_busy_|static|busy_reject/);
});

function preflight(f, d) {
  const {writeBody} = require("./write-test-support.cjs");
  const code = writeBody(f["modbus_slave.c"], "check_write_range");
  const check = vm.runInNewContext("(function(plan,start_address,register_count,data) {" + code + "})", {
    MODBUS_MAXIMUM_DATA_LENGTH: 246, MODBUS_REGISTER_SIZE_BYTES: 2,
    REGISTER_TYPE_RESERVED: 99, ACCESS_READ: 0, ACCESS_INTERNAL: 3, MODBUS_FALSE: 0,
    MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS: 2, MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE: 3, MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY: 6,
    modbus_register_bytes: entry => entry, MODBUS_WRITE_DEVICE_FAILURE: 4,
    modbus_write_guard_entry_is_busy: d.check, entry_register_count: entry => entry.count,
    find_entry_at_address: address => [{type: 0, access: 1, count: 1}, address, address + 1]
  });
  return (count, start = 0, plan = {}) => check(plan, start, count, new Uint8Array(count * 2));
}

test("write preflight wraps only the exclusive endpoint at 65536", () => {
  const visited = [], plan = {};
  const run = preflight(files(), {check(index) {
    assert.equal(index, 65535);
    visited.push(index);
    return 0;
  }});
  assert.equal(run(1, 65535, plan), 0);
  assert.equal(plan.end_address, 0);
  assert.equal(run(2, 65535), 2);
  assert.deepEqual(visited, [65535]);
});

test("all requested entries are preflighted before validation and RAM application with exception 06 on busy", () => {
  const f = files(), d = dispatch(), run = preflight(f, d);
  assert.equal(run(3), 0); assert.deepEqual(d.calls, [0, 1]);
  d.calls.length = 0; d.values[1] = 255;
  assert.equal(run(3), 6); assert.deepEqual(d.calls, [0, 1]);
  d.calls.length = 0; d.values[0] = 1;
  assert.equal(run(3), 6); assert.deepEqual(d.calls, [0]);
  const body = functionBody(f["modbus_slave.c"], "write_multiple_modbus_registers").body;
  assert.match(body, /check_write_range\([^]*prepare_write_values\([^]*validate_write_groups\([^]*commit_write_values\(/);
  const prep = functionBody(f["modbus_slave.c"], "prepare_write_values").body;
  assert.doesNotMatch(prep, /snapshot_/);
  assert.match(prep, /decode_entry_after_value\([^]*run_user_write_check\(/);
  assert.doesNotMatch(prep, /memmove\(p_ram,/);
  assert.match(f["modbus_parser.h"], /MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY\s+\(0x06U\)/);
  assert.match(f["modbus_slave.c"], /status\s+= write_multiple_modbus_registers\(start_address, 1U, p_data\);/);
});

test("busy callback symbols reject register, length, enum, bitset and group-type collisions", () => {
  const mutations = [
    p => { p.registers[2].name = "modbus_user_is_busy_first"; },
    p => { p.lengthDefs.push({name: "modbus_user_is_busy_first", length: "1"}); },
    p => { p.registers[0].name = "first_t"; p.enums[0].id = "modbus_user_is_busy_first"; },
    p => { p.registers[0].name = "modbus_from_register_operation_request"; },
    p => { p.registers[0].name = "first_bits_t"; p.bitsetDefs = [{id: "modbus_user_is_busy_first", label: "Bits", width: 16, bits: [{bit: 0, id: "on", label: "On"}]}]; },
    p => { p.registers[0].name = "first_after_t"; p.groupValidationDefs.push({id: "user_is_busy_first", label: "Busy"}); p.registers[1].groupValidate = "user_is_busy_first"; }
  ];
  for (const mutate of mutations) {
    const p = project(); mutate(p);
    assert.equal(core.inspectProject(p).validated, null);
  }
  const p = project(); p.registers[0].busyReject = false; p.registers[2].name = "modbus_user_is_busy_first";
  files(p);
});

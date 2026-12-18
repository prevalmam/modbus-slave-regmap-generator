"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");

function fixture() {
  const p = core.sampleProject();
  p.groupValidationDefs.push({id: "mixed", label: "Mixed values"});
  p.registers = [
    core.draftRow({address: 0, name: "number", type: "uint16_t", length: 1, nvmOffset: 0}),
    core.draftRow({address: 1, name: "array", type: "uint32_t", length: 2, nvmOffset: 2}),
    core.draftRow({address: 5, name: "text", type: "string", length: 6, default: "ABC", nvmOffset: 10}),
    core.draftRow({address: 8, name: "mode", type: "uint16_t", length: 1, nvmOffset: 16})
  ];
  for (const row of p.registers) Object.assign(row, {access: "RW", writeCheck: true, groupValidate: "mixed"});
  p.registers[3].enumDomain = {kind: "enum", enumId: "modbus_operation_request", defaultMemberId: "none"};
  return p;
}

function files(p) {
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  return core.generateModbusFiles(result.validated);
}

test("group callback payload owns scalar, array, string and enum values", () => {
  const f = files(fixture());
  const h = f["modbus_reg_write_guard_slave.h"];
  const c = f["modbus_slave.c"];
  const payload = h.match(/typedef struct\s*\{([^}]+)\} modbus_mixed_after_t;/)[1];
  assert.ok(!payload.includes("*"));
  assert.match(payload, /uint16_t number;/);
  assert.match(payload, /uint32_t array\[2U\];/);
  assert.match(payload, /char text\[6U\];/);
  assert.match(payload, /modbus_operation_request_t mode;/);
  assert.ok(!h.includes("modbus_reg_snapshot_t"));
  assert.match(c, /memmove\(\(modbus_uint8_t \*\)validation_copy.array, plan->snapshot.array, sizeof\(validation_copy.array\)\)/);
  assert.match(c, /memmove\(\(modbus_uint8_t \*\)validation_copy.text, plan->snapshot.text, sizeof\(validation_copy.text\)\)/);
  assert.match(c, /modbus_user_group_validate_mixed\(&validation_copy\)/);
  assert.match(c, /modbus_mixed_after_t validation_copy;/);
  assert.ok(!c.includes("modbus_user_group_validate_mixed(&snapshot)"));
});

test("numeric group members copy current or candidate bytes into the typed callback field", () => {
  for (const type of ["uint16_t", "uint32_t", "float"]) {
    const p = fixture();
    p.registers = [core.draftRow({address: 0, name: "reading", type, length: 1,
      access: "RW", nvmOffset: 0, groupValidate: "mixed"})];
    const f = files(p);
    const c = f["modbus_slave.c"];
    assert.ok(f["modbus_reg_write_guard_slave.h"].includes((type === "float" ? "modbus_float32_t" : type) + " reading;"));
    assert.match(c, /const modbus_uint8_t \*reading;/);
    assert.ok(c.includes("snapshot->reading = (const modbus_uint8_t *)&g_mb_ram_" + type.replace("_t", "") + "[MB_I0_reading];"));
    assert.ok(c.includes("plan->snapshot.reading = after_value;"));
    assert.ok(c.includes("(void)memmove((modbus_uint8_t *)&validation_copy.reading, plan->snapshot.reading, sizeof(validation_copy.reading));"));
    assert.ok(!c.includes("*plan->snapshot.reading"));
  }
});

test("individual string and array checks receive independent current and candidate copies", () => {
  const c = files(fixture())["modbus_slave.c"];
  assert.match(c, /char current_data\[6U\];\s*char new_data\[6U\];/);
  assert.match(c, /uint32_t current_value\[2U\];\s*uint32_t new_value\[2U\];/);
  assert.match(c, /memmove\(\(modbus_uint8_t \*\)new_data, after_value, sizeof\(new_data\)\)/);
  assert.match(c, /memmove\(\(modbus_uint8_t \*\)new_value, after_value, sizeof\(new_value\)\)/);
});

test("plain groups also reserve their public value-copy type name", () => {
  const p = fixture();
  p.registers[3].enumDomain = null;
  p.registers[0].name = "modbus_mixed_after_t";
  assert.equal(core.inspectProject(p).validated, null);
});

test("no validation groups omit the internal snapshot and its placeholder", () => {
  const p = fixture();
  for (const row of p.registers) row.groupValidate = "-";
  const f = files(p);
  assert.ok(!f["modbus_reg_write_guard_slave.h"].includes("modbus_reg_snapshot_t"));
  assert.doesNotMatch(f["modbus_slave.c"], /modbus_reg_snapshot_t|record_group_write|const modbus_uint8_t \*unused;/);
  assert.doesNotMatch(f["modbus_reg_write_guard_slave.h"], /modbus_user_group_validate_mixed/);
});

test("validation groups require a registered ID but accept read-only members", () => {
  const p = fixture();
  p.registers[0].access = "RO";
  p.registers[0].writeCheck = false;
  const original = files(p);
  p.groupValidationDefs.find(group => group.id === "mixed").label = "別の表示名";
  assert.deepEqual(files(p), original);
  p.groupValidationDefs = p.groupValidationDefs.filter(group => group.id !== "mixed");
  assert.match(core.inspectProject(p).errors[0].text, /登録済みのグループ検証/);
});

module.exports = {fixture};

test("write helpers have a single exit; only the commit stage changes RAM or marks NVM", () => {
  const parser = files(fixture())["modbus_slave.c"];
  for (const name of ["run_user_write_check", "check_write_range", "prepare_write_values",
    "validate_write_groups", "commit_write_values", "handle_modbus_multi_write"]) {
    const match = new RegExp("\\b" + name + "\\([^;{}]*\\)\\n\\{\\n([\\s\\S]*?)^\\}", "m").exec(parser);
    assert.ok(match, name);
    const body = match[1], commit = name === "commit_write_values";
    assert.equal((body.match(/\breturn\b/g) || []).length, commit ? 0 : 1, name);
    if (!commit) assert.match(body, /return result;\s*$/);
    assert.equal(body.includes("memmove(ram,"), commit);
    assert.equal(body.includes("modbus_reg_nvm_mark_dirty()"), commit);
  }
});

test("enum write errors preserve priority and callback checks receive current then requested value", () => {
  const parser = files(fixture())["modbus_slave.c"];
  const body = parser.match(/static modbus_write_result_t run_user_write_check\([^;{}]*\)\n\{\n([\s\S]*?)^\}/m)[1];
  const branch = body.slice(body.indexOf("case MODBUS_IDX_mode:"), body.indexOf("default:"));
  const code = branch.replace(/modbus_operation_request_t (\w+);/g, "let $1 = {};")
    .replaceAll("load_write_u16(after_value)", "requested")
    .replaceAll("load_write_u16(modbus_reg_bytes(entry))", "current")
    .replace(/&(\w+_value)/g, "$1");
  const log = [];
  const check = new Function("current", "requested", "modbus_from_reg_operation_request",
    "modbus_user_write_check_mode", "const MODBUS_IDX_mode=1, MODBUS_WRITE_ILLEGAL_VALUE=3, " +
    "MODBUS_WRITE_DEVICE_FAILURE=4; let result=0; switch(1) {" + code + "} return result;");
  const run = (current, requested) => check(current, requested, (raw, out) => {
    log.push(raw); out.value = raw; return raw > 2 ? 0 : 1;
  }, (a, b) => {log.push([a.value, b.value]); return 6;});
  assert.equal(run(7, 9), 3); assert.deepEqual(log.splice(0), [9]);
  assert.equal(run(7, 1), 4); assert.deepEqual(log.splice(0), [1, 7]);
  assert.equal(run(2, 1), 6); assert.deepEqual(log, [1, 2, [2, 1]]);
});

test("group validation stops on a bad enum conversion or first rejected group", () => {
  const p = fixture();
  p.groupValidationDefs.push({id:"other", label:"Other"});
  p.registers[1].groupValidate = "other";
  p.registers[2].groupValidate = "-";
  const source = files(p)["modbus_slave.c"];
  const calls = [];
  const ctx = require("node:vm").createContext({
    MB_FALSE:0, MODBUS_WRITE_DEVICE_FAILURE:4, load_write_u16: raw => raw,
    modbus_from_reg_operation_request: (raw, output) => { calls.push("convert"); output.v = raw; return raw < 3 ? 1 : 0; },
    modbus_user_group_validate_mixed: group => { calls.push("mixed"); return group.number === 9 ? 3 : 0; },
    modbus_user_group_validate_other: () => { calls.push("other"); return 0; },
    memmove: () => {}, normalize_user_write_result: value => value
  });
  const body = require("./write-test-support.cjs").writeBody(source, "validate_write_groups")
    .replace("validation_copy.mode)", "(validation_copy.mode = {}))")
    .replace("sizeof(validation_copy.array)", "8");
  const check = require("node:vm").runInContext("(function(plan) {" + body + "})", ctx);
  const run = (number,mode) => check({group_mixed_affected:1, group_other_affected:1,
    snapshot:{number,mode,array:[1,2]}});
  assert.equal(run(1,7),4); assert.deepEqual(calls.splice(0),["convert"]);
  assert.equal(run(9,1),3); assert.deepEqual(calls.splice(0),["convert","mixed"]);
  assert.equal(run(1,1),0); assert.deepEqual(calls,["convert","mixed","other"]);
});

test("an enum without any write checks still rejects invalid wire values", () => {
  const p = fixture();
  for (const row of p.registers) {
    row.writeCheck = false;
    row.groupValidate = "-";
  }
  const parser = files(p)["modbus_slave.c"];
  const {body} = require("./bitset-test-support.cjs").functionBody(parser, "run_user_write_check");
  assert.doesNotMatch(body, /switch|modbus_user_write_check_/);
  const code = body.replace("modbus_write_result_t result", "let result").replaceAll("entry->", "entry.");
  const check = new Function("table_index", "entry", "after_value", "modbus_reg_enum_wire_value_is_valid",
    "const MODBUS_WRITE_OK=0, MODBUS_WRITE_ILLEGAL_VALUE=3, REG_TYPE_UINT16=1, load_write_u16=x=>x;" + code);
  const calls = [];
  const valid = (id, raw) => { calls.push([id,raw]); return id !== 3 || raw <= 2 ? 1 : 0; };
  assert.equal(check(3, {type:1}, 2, valid), 0);
  assert.equal(check(3, {type:1}, 3, valid), 3);
  assert.equal(check(0, {type:1}, 3, valid), 0);
  assert.equal(check(2, {type:2}, 3, valid), 0);
  assert.deepEqual(calls, [[3,2],[3,3],[0,3]]);
});

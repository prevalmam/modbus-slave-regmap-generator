"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");
const plain = value => JSON.parse(JSON.stringify(value));
function draft() { return core.sampleProject(); }
function generate(p) {
 const result = core.inspectProject(p);
 assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
 return {files: core.generateModbusFiles(result.validated), doc: result.validated.documentValue};
}
test("current schema roundtrip retains definitions and multiple memberships", () => {
 const p = draft();
 p.resetGroupDefs.push({id: "factory", label: "Factory"});
 p.registers[0].resetGroups = ["settings", "factory"];
 const {doc} = generate(p);
 assert.equal(doc.schemaVersion, 9);
 const {doc: again} = generate(core.decodeProject(plain(doc)).project);
 assert.deepEqual(plain(again), plain(doc));
});
for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) test("old JSON schema " + version + " is rejected", () => {
 const {doc} = generate(draft());
 doc.schemaVersion = version;
 assert.throws(() => core.decodeProject(plain(doc)));
});

test("invalid group definitions, references and reserved membership reject export", () => {
 const mutations = [p => p.resetGroupDefs.push({...p.resetGroupDefs[0]}),
 p => p.resetGroupDefs[0].id = "count", p => p.resetGroupDefs[0].id = "Bad-ID",
 p => p.resetGroupDefs[0].label = "", p => p.registers[0].resetGroups = ["missing"],
 p => p.registers[0].resetGroups = ["settings", "settings"],
 p => {p.registers[0].type = "reserved"; p.registers[0].resetGroups = ["settings"];}];
 for (const mutate of mutations) { const p = draft(); mutate(p); assert.equal(core.inspectProject(p).validated, null); }
});
test("read-only and RAM-only entries can belong to reset groups", () => {
 const p = draft(); const row = p.registers[0];
 row.access = "RO"; row.nvmOffset = "-"; row.resetGroups = ["settings"];
 const {files} = generate(p);
 assert.ok(files["modbus_slave.c"].includes("MODBUS_IDX_" + row.name));
});
test("NVM APIs reserve their identifiers", () => {
 for (const name of ["modbus_reg_nvm_restore", "MODBUS_RESET_GROUP_SETTINGS", "modbus_reset_result_t"]) {
  const p = draft(); p.registers[0].name = name; assert.equal(core.inspectProject(p).validated, null);
 }
});
test("reset and capture expose the agreed flag and ownership contract", () => {
 const {files} = generate(draft()); const c = files["modbus_slave.c"];
 assert.match(c, /default:\s*result = MODBUS_RESET_INVALID_GROUP/);
 assert.match(c, /if \(result == MODBUS_RESET_OK\) \{[^]*?modbus_reg_nvm_mark_dirty\(\);\s*}\s*return result;/);
 assert.ok(c.indexOf("capacity <") < c.indexOf("s_nvm_dirty == 0U"));
 assert.match(c, /memset\(dst, 0xFF, \(uint16_t\)NVM_TOTAL_SIZE\)/);
 assert.match(c, /s_nvm_dirty = 0U;\s*result = MODBUS_NVM_CAPTURE_CAPTURED/);
 assert.match(c, /s_nvm_dirty = repaired/);
 assert.ok(!/modbus_uint8_t\s+\w+\[NVM_TOTAL_SIZE\]/.test(c));
 for (const text of Object.values(files)) { assert.ok(text.endsWith("\n")); assert.ok(!text.includes("\r")); assert.ok(!text.includes("NVM_Request_Write_Bytes")); }
});
test("atomic parser marks dirty only after complete validation and application", () => {
 const {files} = generate(draft()); const c = files["modbus_slave.c"];
 const body = require("./bitset-test-support.cjs").functionBody(c, "commit_write_values").body;
 assert.ok(body.includes("memmove(ram, after_value,"));
 assert.ok(body.indexOf("modbus_reg_nvm_mark_dirty();") > body.lastIndexOf("memmove(ram,"));
 assert.match(body, /nvm_changed = 1U/);
 assert.equal((body.match(/modbus_reg_nvm_mark_dirty\(\)/g) || []).length, 1);
});
test("string, scalar, array, notify and guard outputs retain their contracts", () => {
 const p = draft();
 p.registers[0].access = "RW";
 p.registers[0].updateNotify = true;
 p.registers[0].busyReject = true;
 p.registers[0].writeCheck = true;
 const text = p.registers.find(row => row.type === "string");
 text.access = "RW";
 text.writeCheck = true;
 p.groupValidationDefs.push({id: "pair", label: "Pair"});
 p.registers[0].groupValidate = "pair";
 const {files} = generate(p);
 const access = files["modbus_slave.c"], parser = files["modbus_slave.c"].split("/* --- Protocol parser --- */")[1];
 assert.match(access, /write_nvm_if_used/);
 assert.match(files["modbus_slave.c"], /modbus_string_field_is_valid/);
 assert.match(files["modbus_reg_write_guard_slave.h"], /const char \*data/);
 assert.ok(parser.indexOf("modbus_send_write_multi_ack(") < parser.indexOf("modbus_reg_update_notify_master_write("));
 assert.match(parser, /modbus_write_guard_entry_is_busy/);
 assert.match(parser, /modbus_user_group_validate_pair/);
});

test("reset group arrays and write scratch stay static and private to their users", () => {
 const {files} = generate(draft());
 const nvm = files["modbus_slave.c"], parser = files["modbus_slave.c"].split("/* --- Protocol parser --- */")[1];
 const reset = nvm.match(/modbus_reset_result_t modbus_reg_reset_defaults\([^;]*?\n\{([\s\S]*?)^\}/m)[1];
 const arrays = /static const uint16_t s_reset_group_\d+\[\] = \{[^}]+\};/g;
 assert.ok(reset.match(arrays)?.length);
 assert.deepEqual(nvm.match(arrays), reset.match(arrays));
 const scratch = require("./bitset-test-support.cjs").functionBody(parser, "handle_modbus_multi_write").body;
 assert.doesNotMatch(parser, /\bunion\b|scratch_allocate|scratch_reset/);
 assert.match(parser, /#define MODBUS_WRITE_MULTI_MAX_REGS\s+\(123U\)/);
 assert.match(parser, /#define MODBUS_MAX_DATA_LENGTH\s+\(MODBUS_WRITE_MULTI_MAX_REGS \* MODBUS_REG_SIZE_BYTES\)/);
 assert.match(scratch, /static modbus_uint8_t s_write_scratch\[MODBUS_MAX_DATA_LENGTH\];/);
 assert.equal(parser.match(/\bs_write_scratch\b/g).length, scratch.match(/\bs_write_scratch\b/g).length);
});

test("a project without reset groups emits no index arrays or references", () => {
 const p = draft();
 p.resetGroupDefs = [];
 for (const row of p.registers) row.resetGroups = [];
 const {files} = generate(p);
 const nvm = files["modbus_slave.c"];
 assert.doesNotMatch(nvm, /\bs_reset_group_\d+\b/);
 const {body} = require("./bitset-test-support.cjs").functionBody(nvm, "modbus_reg_reset_defaults");
 assert.equal(body.trim(), `/*
     * Keep the reset interface when no groups are configured.
     * @design MISRA-C:2012 2.7
     * @design MISRA-C:2012 8.7
     */
    (void)group;
    return MODBUS_RESET_INVALID_GROUP;`);
});

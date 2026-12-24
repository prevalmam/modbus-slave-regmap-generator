"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const {featureDefinitions} = require("./c-test-layout.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");
const plain = value => JSON.parse(JSON.stringify(value));
function draft() { return fixtureProject(core.sampleProject()); }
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
 assert.ok(files["modbus_slave.c"].includes("MODBUS_INDEX_" + row.name.toUpperCase()));
});
test("NVM APIs reserve their identifiers", () => {
 for (const name of ["modbus_register_nvm_restore", "MODBUS_RESET_GROUP_SETTINGS", "modbus_reset_result_t"]) {
  const p = draft(); p.registers[0].name = name; assert.equal(core.inspectProject(p).validated, null);
 }
});
test("reset and capture expose the agreed flag and ownership contract", () => {
 const {files} = generate(draft()); const c = files["modbus_slave.c"];
 assert.match(c, /default:\s*result = MODBUS_RESET_INVALID_GROUP/);
 assert.match(c, /if \(MODBUS_RESET_OK == result\)\n +\{[^]*?modbus_register_nvm_mark_pending\(\);\s*}\s*return result;/);
 assert.ok(c.indexOf("capacity <") < c.indexOf("MODBUS_FALSE == sb_is_nvm_pending"));
 assert.match(c, /memset\(p_destination, 0xFF, \(uint16_t\)NVM_TOTAL_SIZE\)/);
 assert.match(c, /sb_is_nvm_pending = MODBUS_FALSE;\s*result[ ]+= MODBUS_NVM_CAPTURE_CAPTURED/);
 assert.match(c, /sb_is_nvm_pending = b_is_repaired/);
 assert.ok(!/modbus_uint8_t\s+\w+\[NVM_TOTAL_SIZE\]/.test(c));
 for (const text of Object.values(files)) { assert.ok(text.endsWith("\n")); assert.ok(!text.includes("\r")); assert.ok(!text.includes("NVM_Request_Write_Bytes")); }
});
test("atomic parser marks dirty only after complete validation and application", () => {
 const {files} = generate(draft()); const c = files["modbus_slave.c"];
 const body = require("./bitset-test-support.cjs").functionBody(c, "commit_write_values").body;
 assert.ok(body.includes("memmove(p_ram, p_after_value,"));
 assert.ok(body.indexOf("modbus_register_nvm_mark_pending();") > body.lastIndexOf("memmove(p_ram,"));
 assert.match(body, /b_has_nvm_changes = MODBUS_TRUE/);
 assert.equal((body.match(/modbus_register_nvm_mark_pending\(\)/g) || []).length, 1);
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
 const access = files["modbus_slave.c"], parser = featureDefinitions(files["modbus_slave.c"], "Protocol parser");
 assert.match(access, /write_nvm_if_used/);
 assert.match(files["modbus_slave.c"], /modbus_string_field_is_valid/);
 assert.match(files["modbus_reg_write_guard_slave.h"], /const char \* p_data;/);
 const multi = require("./c-test-layout.cjs").definitionBody(parser, "apply_multiple_write");
 assert.ok(multi.includes("modbus_send_write_multiple_ack("));
 assert.ok(multi.indexOf("modbus_send_write_multiple_ack(") < multi.indexOf("modbus_register_update_notify_master_write("));
 assert.match(parser, /modbus_write_guard_entry_is_busy/);
 assert.match(parser, /modbus_user_group_validate_pair/);
});

test("reset group arrays and write scratch stay static and private to their users", () => {
 const {files} = generate(draft());
 const nvm = files["modbus_slave.c"], parser = featureDefinitions(files["modbus_slave.c"], "Protocol parser");
 const reset = nvm.match(/modbus_reset_result_t modbus_register_reset_defaults \([^;]*?\n\{([\s\S]*?)^\}/m)[1];
 const arrays = /static const uint16_t s_reset_group_\d+\[\] = \{[^}]+\};/g;
 assert.ok(reset.match(arrays)?.length);
 assert.deepEqual(nvm.match(arrays), reset.match(arrays));
 const scratch = require("./bitset-test-support.cjs").functionBody(parser, "write_multiple_modbus_registers").body;
 assert.doesNotMatch(parser, /\bunion\b|scratch_allocate|scratch_reset/);
 assert.match(nvm, /#define MODBUS_WRITE_MULTIPLE_MAXIMUM_REGISTER_COUNT\s+\(123U\)/);
 assert.match(nvm, /#define MODBUS_MAXIMUM_DATA_LENGTH\s+\(MODBUS_WRITE_MULTIPLE_MAXIMUM_REGISTER_COUNT \* MODBUS_REGISTER_SIZE_BYTES\)/);
 assert.match(scratch, /static modbus_uint8_t s_write_buffer\[MODBUS_MAXIMUM_DATA_LENGTH\];/);
 assert.equal(parser.match(/\bs_write_buffer\b/g).length, scratch.match(/\bs_write_buffer\b/g).length);
});

test("a project without reset groups emits no index arrays or references", () => {
 const p = draft();
 p.resetGroupDefs = [];
 for (const row of p.registers) row.resetGroups = [];
 const {files} = generate(p);
 const nvm = files["modbus_slave.c"];
 assert.doesNotMatch(nvm, /\bs_reset_group_\d+\b/);
 const {body} = require("./bitset-test-support.cjs").functionBody(nvm, "modbus_register_reset_defaults");
 assert.equal(body.trim(), `/*
     * Keep the reset interface when no groups are configured.
     * @design MISRA-C:2012 2.7
     * @design MISRA-C:2012 8.7
     */
    (void)group;
    return MODBUS_RESET_INVALID_GROUP;`);
});

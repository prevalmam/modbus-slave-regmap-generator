"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const core = require("./editor-core.cjs");

for (const type of ["uint16_t", "uint32_t", "float", "string"]) {
  const string = type === "string";
  for (const length of string ? [4, "FIELD_LEN"] : [1, 4, "FIELD_LEN"]) {
    test(`${type} length ${length} generates only the required symbols across RW callbacks and NVM settings`, () => {
      for (const nvmOffset of ["-", 0]) {
        for (let mask = 0; mask < 16; mask++) {
          const project = core.sampleProject();
          const updateNotify = Boolean(mask & 1), busyReject = Boolean(mask & 2);
          const writeCheck = Boolean(mask & 4), group = Boolean(mask & 8);
          const label = JSON.stringify({nvmOffset, updateNotify, busyReject, writeCheck, group});
          project.lengthDefs = length === "FIELD_LEN" ? [{name: length, length: "4"}] : [];
          project.registers = [core.draftRow({
            name: "Field", type, length, access: "RW", nvmOffset,
            updateNotify, busyReject, writeCheck, groupValidate: group ? "limit_pair" : "-",
            ...(string ? {min: "-", max: "-", default: "A"} : {})
          })];
          const result = core.inspectProject(project);
          assert.equal(result.errors.length, 0, label + JSON.stringify(result.errors));
          const files = core.generateModbusFiles(result.validated);
          const guard = files["modbus_reg_write_guard_slave.h"];
          const idx = files["modbus_reg_idx_slave.h"];
          const notify = files["modbus_reg_update_notify_slave.h"];
          const parser = files["modbus_parser.c"];
          for (const file of ["modbus_reg_map_slave.c", "modbus_reg_map_slave_internal.h"]) {
            assert.equal(files[file].includes("modbus_string_field_length("), string, label);
            assert.ok(files[file].includes("modbus_string_field_is_valid("), label);
          }
          assert.equal(guard.includes("#define MB_TRUE "), busyReject || group, label);
          assert.equal(guard.includes("modbus_user_is_busy_Field("), busyReject, label);
          assert.equal(files["modbus_reg_write_guard_slave.c"].includes("switch (reg_table_index)"), busyReject, label);
          assert.equal(notify.includes("} modbus_reg_update_source_t;"), updateNotify, label);
          for (const file of [notify, files["modbus_reg_update_notify_slave.c"], files["modbus_reg_access_slave.c"]]) {
            assert.equal(file.includes("modbus_reg_update_notify_internal_set("), updateNotify, label);
          }
          assert.equal(parser.includes("prepare_write_values(const struct modbus_write_plan *plan"), !group, label);
          assert.equal(parser.includes("modbus_reg_snapshot_t"), group, label);
          assert.equal(parser.includes("snapshot_set_after_pointer("), group, label);
          assert.equal(parser.includes("snapshot_initialize("), group, label);
          assert.equal((parser.match(/switch \(table_index\)/g) || []).length, Number(writeCheck) + Number(group), label);
          assert.equal(guard.includes("modbus_user_write_check_Field("), writeCheck, label);
          assert.equal(guard.includes("modbus_user_group_validate_limit_pair("), group, label);
          assert.equal(notify.includes("modbus_user_Field_updated("), updateNotify, label);
          assert.equal(guard.includes("} modbus_string_view_t;"), string && writeCheck, label);
          assert.equal(files["modbus_parser.c"].includes("modbus_string_view_t"), string && writeCheck, label);
          assert.match(idx, /^#define MODBUS_IDX_Field\s+\(0\)$/m, label);
          assert.doesNotMatch(idx, /MODBUS_IDX_Field_\d/, label);
          const size = "sizeof(" + (string ? "char" : type) + ")" +
            (length === 1 ? "" : " * " + (length === 4 ? "4U" : length));
          assert.ok(files["modbus_reg_map_slave.c"].includes("        " + size + ","), label);
        }
      }
    });
  }
}

test("unsigned lower bounds are kept exactly for the mapped integer types", () => {
  for (const types of [["uint16_t"], ["uint32_t"], ["uint16_t", "uint32_t"], ["float"]]) {
    const p = core.sampleProject();
    p.registers = types.map((type,i) => core.draftRow({type, name: "Field"+i, address: 4*i,
      min: 1, max: 8, default: 2, nvmOffset: "-"}));
    const result = core.inspectProject(p);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    const files = core.generateModbusFiles(result.validated);
    const parser = files["modbus_parser.c"], nvm = files["modbus_reg_nvm_slave.c"];
    for (const width of [16,32]) {
      const active = types.includes("uint"+width+"_t");
      const check = nvm.split("static uint8_t validate_u"+width+"_data(")[1].split("return valid;")[0];
      assert.equal(parser.includes("value"+width+" < min"+width), active);
      assert.equal(check.includes("value < min_value"), active);
      assert.ok(parser.includes("value"+width+" > max"+width));
      assert.ok(check.includes("value > max_value"));
      for (const source of [parser,check]) {
        assert.equal(source.includes("g_mb_min_uint"+width+"[entry->value_index]"), active);
      }
    }
  }
});

test("master write notifications cover the whole register, including address zero", () => {
  const p = core.sampleProject();
  p.registers = [0,2].map((address,i) => core.draftRow({name: "Field"+i, type: "uint32_t",
    address, updateNotify:true, nvmOffset:"-"}));
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const src = core.generateModbusFiles(result.validated)["modbus_reg_update_notify_slave.c"];
  assert.doesNotMatch(src, /start_addr <= 0UL/);
  const body = src.split("void modbus_reg_update_notify_master_write(")[1].split("{").slice(1).join("{").split("\n}")[0]
    .replace("const uint32_t", "const").replaceAll("(uint32_t)", "").replaceAll(/(\d+)UL?\b/g, "$1");
  const invoke = new Function("start_addr","num_regs","modbus_user_Field0_updated",
    "modbus_user_Field1_updated","MODBUS_REG_UPDATE_SOURCE_MASTER_WRITE",body);
  for (const start of [0,1,2,3,65535]) for (const count of [0,1,2,3,4,123,65535]) {
    const got = [];
    invoke(start, count, () => got.push(0), () => got.push(2), 1);
    assert.deepEqual(got,[0,2].filter(a => start <= a && start + count >= a + 2));
  }
});

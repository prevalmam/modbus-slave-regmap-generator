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
          const busy = files["modbus_reg_busy_slave.h"];
          const idx = files["modbus_reg_idx_slave.h"];
          const notify = files["modbus_reg_update_notify_slave.h"];
          const parser = files["modbus_slave.c"].split("/* --- Protocol parser --- */")[1];
          for (const file of ["modbus_slave.c", "modbus_reg_map_slave_internal.h"]) {
            assert.equal(files[file].includes("modbus_string_field_length("), string, label);
            assert.equal(files[file].includes("modbus_string_field_is_valid("), file === "modbus_slave.c", label);
          }
          assert.equal(busy.includes("#define MB_TRUE "), busyReject || group, label);
          assert.equal(busy.includes("modbus_user_is_busy_Field("), busyReject, label);
          assert.equal(files["modbus_slave.c"].includes("switch (reg_table_index)"), busyReject, label);
          assert.equal(notify.includes("} modbus_reg_update_source_t;"), updateNotify, label);
          for (const file of [notify, ...files["modbus_slave.c"].split("/* --- Register access --- */")]) {
            assert.equal(file.includes("modbus_reg_update_notify_internal_set("), updateNotify, label);
          }
          assert.equal(parser.includes("prepare_write_values(const struct modbus_write_plan *plan"), !group, label);
          assert.equal(parser.includes("modbus_reg_snapshot_t"), group, label);
          assert.equal(parser.includes("record_group_write("), group, label);
          assert.equal(parser.includes("snapshot_initialize("), group, label);
          assert.equal((parser.match(/switch \(table_index\)/g) || []).length, Number(writeCheck) + Number(group), label);
          assert.equal(guard.includes("modbus_user_write_check_Field("), writeCheck, label);
          assert.equal(guard.includes("modbus_user_group_validate_limit_pair("), group, label);
          assert.equal(notify.includes("modbus_user_Field_updated("), updateNotify, label);
          assert.equal(guard.includes("} modbus_string_view_t;"), string && writeCheck, label);
          assert.equal(files["modbus_slave.c"].includes("modbus_string_view_t"), string && writeCheck, label);
          assert.match(idx, /^#define MODBUS_IDX_Field\s+\(0\)$/m, label);
          assert.doesNotMatch(idx, /MODBUS_IDX_Field_\d/, label);
          const size = "sizeof(" + (string ? "char" : type === "float" ? "modbus_float32_t" : type) + ")" +
            (length === 1 ? "" : " * " + (length === 4 ? "4U" : length));
          assert.ok(files["modbus_slave.c"].includes("        " + size + ","), label);
        }
      }
    });
  }
}

test("unsigned lower bounds are kept exactly for the mapped integer types", () => {
  for (const persistent of [false, true]) for (const types of [["uint16_t"], ["uint32_t"], ["uint16_t", "uint32_t"], ["float"]]) {
    const p = core.sampleProject();
    p.registers = types.map((type,i) => core.draftRow({type, name: "Field"+i, address: 4*i,
      min: 1, max: 8, default: 2, nvmOffset: persistent ? 4*i : "-"}));
    const result = core.inspectProject(p);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    const files = core.generateModbusFiles(result.validated);
    const [nvm, parser] = files["modbus_slave.c"].split("/* --- Nonvolatile storage --- */")[1].split("/* --- Protocol parser --- */");
    for (const width of [16,32]) {
      const active = types.includes("uint"+width+"_t");
      assert.equal(parser.includes("value"+width+" < min"+width), active);
      assert.ok(parser.includes("value"+width+" > max"+width));
      const min = "g_mb_min_uint"+width+"[entry->value_index]";
      assert.equal(parser.includes(min), active);
      const validator = "validate_u"+width+"_data(";
      assert.equal(nvm.includes(validator), persistent);
      if (!persistent) continue;
      const check = nvm.split("static modbus_uint8_t "+validator)[1].split("return valid;")[0];
      assert.equal(check.includes("value < min_value"), active);
      assert.ok(check.includes("value > max_value"));
      assert.equal(check.includes(min), active);
    }
  }
});

test("master write notifications cover the whole register, including address zero", () => {
  const p = core.sampleProject();
  p.registers = [0,2].map((address,i) => core.draftRow({name: "Field"+i, type: "uint32_t",
    address, updateNotify:true, nvmOffset:"-"}));
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const src = core.generateModbusFiles(result.validated)["modbus_slave.c"];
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

test("group writes record the pointer and mark the matching group in a single dispatch", () => {
  for (const count of [1, 2]) {
    const project = core.sampleProject();
    project.registers = ["Low", "High", "Other"].map((name, address) =>
      core.draftRow({name, address, access: "RW", nvmOffset: "-", groupValidate: address < count ? "limit_pair" : "-"}));
    const result = core.inspectProject(project);
    assert.deepEqual(Array.from(result.errors), []);
    const parser = core.generateModbusFiles(result.validated)["modbus_slave.c"];
    const body = parser.match(/static void record_group_write\([^;{]*\)\n\{([\s\S]*?)\n\}/)[1];
    const record = new Function("plan", "table_index", "after_value", "MB_TRUE", "MODBUS_IDX_Low", "MODBUS_IDX_High",
      body.replaceAll("plan->", "plan."));
    for (const [i, name] of ["Low", "High", "Other"].entries()) {
      const plan = {snapshot: {}};
      const value = [i];
      record(plan, i, value, true, 0, 1);
      assert.deepEqual(plan, i < count ? {snapshot: {[name]: value}, group_limit_pair_affected: true} : {snapshot: {}});
      if (i < count) assert.equal(plan.snapshot[name], value);
    }
  }
});

test("array setters check indices and only the unsigned bounds inside the type limits", () => {
  for (const [type, limit] of [["uint16_t", 65535], ["uint32_t", 4294967295], ["float", 65535]]) {
    for (const min of [0, 1]) {
      for (const max of [limit, limit - 1]) {
        const project = core.sampleProject();
        project.registers = [core.draftRow({
          name: "Field", type, length: 4, access: "RW", min, max, default: 1, nvmOffset: 0, updateNotify: true
        })];
        const result = core.inspectProject(project);
        assert.deepEqual(Array.from(result.errors), []);
        const source = core.generateModbusFiles(result.validated)["modbus_slave.c"];
        const setter = source.split("int16_t set_Field(")[1].split("\n}")[0];
        const lower = type === "float" || min !== 0;
        const upper = type === "float" || max !== limit;
        assert.equal(setter.includes(" min = g_mb_min_"), lower);
        assert.equal(setter.includes(" max = g_mb_max_"), upper);
        const check = setter.match(/^    if (.*)$/m)[1];
        if (type === "float") assert.equal(check, "((index < 4U) && (value >= min) && (value <= max))");
        else if (lower && upper) assert.equal(check, "((index < 4U) && !((value < min) || (value > max)))");
        else if (lower) assert.equal(check, "((index < 4U) && (value >= min))");
        else if (upper) assert.equal(check, "((index < 4U) && (value <= max))");
        else assert.equal(check, "(index < 4U)");
        assert.match(setter, /write_nvm_if_used\(nvm_offset\)/);
        assert.match(setter, /modbus_reg_update_notify_internal_set\(MODBUS_IDX_Field\)/);
      }
    }
  }
});

"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const {definitionBody, featureDefinitions} = require("./c-test-layout.cjs");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const core = require("./editor-core.cjs");

for (const type of ["uint16_t", "uint32_t", "float", "string"]) {
  const string = type === "string";
  for (const length of string ? [4, "FIELD_LENGTH"] : [1, 4, "FIELD_LENGTH"]) {
    test(`${type} length ${length} generates only the required symbols across RW callbacks and NVM settings`, () => {
      for (const nvmOffset of ["-", 0]) {
        for (let mask = 0; mask < 16; mask++) {
          const project = fixtureProject(core.sampleProject());
          const updateNotify = Boolean(mask & 1), busyReject = Boolean(mask & 2);
          const writeCheck = Boolean(mask & 4), group = Boolean(mask & 8);
          const label = JSON.stringify({nvmOffset, updateNotify, busyReject, writeCheck, group});
          project.lengthDefs = length === "FIELD_LENGTH" ? [{name: length, length: "4"}] : [];
          project.registers = [core.draftRow({
            name: "field", type, length, access: "RW", nvmOffset,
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
          const source = files["modbus_slave.c"];
          const parser = featureDefinitions(source, "Protocol parser");
          const internal = files["modbus_reg_map_slave_internal.h"];
          assert.equal(source.includes("static uint16_t modbus_string_field_length ("), string, label);
          assert.equal(source.includes("static uint16_t modbus_string_field_length("), string, label);
          assert.equal(internal.includes("modbus_string_field_length("), false, label);
          assert.ok(source.includes("modbus_string_field_is_valid ("), label);
          assert.ok(source.includes("modbus_string_field_is_valid("), label);
          assert.ok(!internal.includes("modbus_string_field_is_valid"), label);
          assert.doesNotMatch(busy, /^#define MODBUS_(?:TRUE|FALSE)\b/m, label);
          const map = files["modbus_reg_map_slave.h"];
          assert.match(map, /^#define MODBUS_TRUE +\(\(modbus_bool_t\)1U\)$/m, label);
          assert.match(map, /^#define MODBUS_FALSE +\(\(modbus_bool_t\)0U\)$/m, label);
          assert.equal(busy.includes("modbus_user_is_busy_field("), busyReject, label);
          assert.doesNotMatch(busy, /modbus_write_guard_entry_is_busy/, label);
          assert.equal(source.includes('#include "modbus_reg_busy_slave.h"'), busyReject, label);
          assert.equal(source.includes("switch (register_table_index)"), busyReject, label);
          assert.equal(notify.includes("} modbus_register_update_source_t;"), updateNotify, label);
          const access = featureDefinitions(source, "Register access");
          assert.doesNotMatch(notify, /modbus_reg_update_notify_(?:internal_set|master_write)|<stdint\.h>/, label);
          assert.equal(source.includes('#include "modbus_reg_update_notify_slave.h"'), updateNotify, label);
          assert.equal(source.includes("static void modbus_register_update_notify_internal_set("), updateNotify, label);
          assert.equal(source.includes("static void modbus_register_update_notify_internal_set ("), updateNotify, label);
          assert.ok(source.includes("static void modbus_register_update_notify_master_write("), label);
          assert.ok(source.includes("static void modbus_register_update_notify_master_write ("), label);
          assert.equal(access.includes("modbus_register_update_notify_internal_set("), updateNotify, label);
          assert.equal(/prepare_write_values \(\s*const modbus_write_plan_t \* const p_plan/.test(parser), !group, label);
          assert.equal(parser.includes("modbus_register_snapshot_t"), group, label);
          assert.equal(parser.includes("record_group_write("), group, label);
          assert.equal(parser.includes("snapshot_initialize("), group, label);
          assert.equal((parser.match(/switch \(table_index\)/g) || []).length, Number(writeCheck) + Number(group), label);
          assert.equal(guard.includes("modbus_user_write_check_field("), writeCheck, label);
          assert.equal(guard.includes("modbus_user_group_validate_limit_pair("), group, label);
          assert.equal(notify.includes("modbus_user_field_updated("), updateNotify, label);
          assert.equal(guard.includes("} modbus_string_view_t;"), string && writeCheck, label);
          assert.equal(source.includes("modbus_string_view_t"), string && writeCheck, label);
          assert.match(idx, /^#define MODBUS_INDEX_FIELD\s+\(0U\)$/m, label);
          assert.doesNotMatch(idx, /MODBUS_INDEX_FIELD_\d/, label);
          const size = "sizeof(" + (string ? "char" : type === "float" ? "modbus_float32_t" : type) + ")" +
            (length === 1 ? "" : " * " + (length === 4 ? "4U" : length));
          assert.ok(source.includes("        " + size + ","), label);
        }
      }
    });
  }
}

test("unsigned lower bounds are kept exactly for the mapped integer types", () => {
  for (const persistent of [false, true]) for (const types of [["uint16_t"], ["uint32_t"], ["uint16_t", "uint32_t"], ["float"]]) {
    const p = fixtureProject(core.sampleProject());
    p.registers = types.map((type,i) => core.draftRow({type, name: "field"+i, address: 4*i,
      min: 1, max: 8, default: 2, nvmOffset: persistent ? 4*i : "-"}));
    const result = core.inspectProject(p);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    const files = core.generateModbusFiles(result.validated);
    const nvm = featureDefinitions(files["modbus_slave.c"], "Nonvolatile storage");
    const parser = featureDefinitions(files["modbus_slave.c"], "Protocol parser");
    for (const width of [16,32]) {
      const active = types.includes("uint"+width+"_t");
      const decoder = definitionBody(parser, "decode_uint"+width+"_entry");
      assert.equal(decoder.includes("value < minimum_value"), active);
      assert.ok(decoder.includes("value > maximum_value"));
      const min = "s_modbus_minimum_uint"+width+"[p_entry->value_index]";
      assert.equal(decoder.includes(min), active);
      const validator = "validate_uint"+width+"_data";
      assert.equal(nvm.includes(validator+"("), persistent);
      if (!persistent) continue;
      const check = nvm.split("static modbus_bool_t "+validator+" (")[1].split("return b_is_valid;")[0];
      assert.equal(check.includes("value < minimum_value"), active);
      assert.ok(check.includes("value > maximum_value"));
      assert.equal(check.includes(min), active);
    }
  }
});

test("master write notifications cover the whole register, including address zero", () => {
  const p = fixtureProject(core.sampleProject());
  p.registers = [0,2].map((address,i) => core.draftRow({name: "field"+i, type: "uint32_t",
    address, updateNotify:true, nvmOffset:"-"}));
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const src = core.generateModbusFiles(result.validated)["modbus_slave.c"];
  assert.doesNotMatch(src, /start_address <= 0UL/);
  const body = src.split("void modbus_register_update_notify_master_write (")[1].split("{").slice(1).join("{").split("\n}")[0]
    .replace("const uint32_t", "const").replaceAll("(uint32_t)", "").replaceAll(/(\d+)UL?\b/g, "$1");
  const invoke = new Function("start_address","register_count","modbus_user_field0_updated",
    "modbus_user_field1_updated","MODBUS_REGISTER_UPDATE_SOURCE_MASTER_WRITE",body);
  for (const start of [0,1,2,3,65535]) for (const count of [0,1,2,3,4,123,65535]) {
    const got = [];
    invoke(start, count, () => got.push(0), () => got.push(2), 1);
    assert.deepEqual(got,[0,2].filter(a => start <= a && start + count >= a + 2));
  }
});

test("group writes record the pointer and mark the matching group in a single dispatch", () => {
  for (const count of [1, 2]) {
    const project = fixtureProject(core.sampleProject());
    project.registers = ["low", "high", "other"].map((name, address) =>
      core.draftRow({name, address, access: "RW", nvmOffset: "-", groupValidate: address < count ? "limit_pair" : "-"}));
    const result = core.inspectProject(project);
    assert.deepEqual(Array.from(result.errors), []);
    const parser = core.generateModbusFiles(result.validated)["modbus_slave.c"];
    const body = parser.match(/static void record_group_write \([^;{]*\)\n\{([\s\S]*?)\n\}/)[1];
    const record = new Function("p_plan", "table_index", "p_after_value", "MODBUS_TRUE", "MODBUS_INDEX_LOW", "MODBUS_INDEX_HIGH",
      body.replaceAll("p_plan->", "p_plan."));
    for (const [i, name] of ["low", "high", "other"].entries()) {
      const plan = {snapshot: {}};
      const value = [i];
      record(plan, i, value, true, 0, 1);
      assert.deepEqual(plan, i < count ? {snapshot: {["p_" + name]: value}, b_is_group_limit_pair_affected: true} : {snapshot: {}});
      if (i < count) assert.equal(plan.snapshot["p_" + name], value);
    }
  }
});

test("array setters check indices and only the unsigned bounds inside the type limits", () => {
  for (const [type, limit] of [["uint16_t", 65535], ["uint32_t", 4294967295], ["float", 65535]]) {
    for (const min of [0, 1]) {
      for (const max of [limit, limit - 1]) {
        const project = fixtureProject(core.sampleProject());
        project.registers = [core.draftRow({
          name: "field", type, length: 4, access: "RW", min, max, default: 1, nvmOffset: 0, updateNotify: true
        })];
        const result = core.inspectProject(project);
        assert.deepEqual(Array.from(result.errors), []);
        const source = core.generateModbusFiles(result.validated)["modbus_slave.c"];
        const setter = source.split("int16_t modbus_set_field (")[1].split("\n}")[0];
        const lower = type === "float" || min !== 0;
        const upper = type === "float" || max !== limit;
        assert.equal(/ minimum += s_modbus_minimum_/.test(setter), lower);
        assert.equal(/ maximum += s_modbus_maximum_/.test(setter), upper);
        const check = setter.match(/^    if (.*)$/m)[1];
        if (lower && upper) assert.equal(check, "((index < 4U) && (value >= minimum) && (value <= maximum))");
        else if (lower) assert.equal(check, "((index < 4U) && (value >= minimum))");
        else if (upper) assert.equal(check, "((index < 4U) && (value <= maximum))");
        else assert.equal(check, "(index < 4U)");
        const accepts = new Function("index", "value", "minimum", "maximum", "return " + check.replace("4U", "4"));
        for (const value of [min, max, ...(lower ? [min - 1] : []), ...(upper ? [max + 1] : [])]) {
          assert.equal(accepts(3, value, min, max), min <= value && value <= max);
          assert.equal(accepts(4, value, min, max), false);
        }
        if (type === "float") assert.equal(accepts(0, NaN, min, max), false);
        assert.match(setter, /write_nvm_if_used\(\s*s_register_table_slave\[MODBUS_INDEX_FIELD\]\.nvm_offset\)/);
        assert.match(setter, /modbus_register_update_notify_internal_set\(MODBUS_INDEX_FIELD\)/);
      }
    }
  }
});

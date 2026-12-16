"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const core = require("./editor-core.cjs");
const {functionBody} = require("./bitset-test-support.cjs");

function generate() {
  const project = core.sampleProject();
  project.registers.find(r => r.name === "DeviceName").updateNotify = true;
  const result = core.inspectProject(project);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  return core.generateModbusFiles(result.validated);
}

test("emitted register helpers have one return at the end", () => {
  const files = generate();
  for (const [file, names] of Object.entries({
    access: ["get_ChannelOffsets", "get_ChannelOffsets_default", "set_ChannelOffsets",
      "reg_slave_set_uint16", "reg_slave_set_uint32", "reg_slave_set_float",
      "set_OperationRequest", "string_length_limited", "is_valid_string_value",
      "is_same_string_field", "get_DeviceName_copy", "set_DeviceName"],
    map: ["modbus_string_field_length", "modbus_string_field_is_valid"],
    enums: ["modbus_from_reg_operation_request", "modbus_to_reg_operation_request",
      "modbus_reg_enum_wire_value_is_valid"]
  })) {
    for (const name of names) {
      const {body} = functionBody(files["modbus_slave.c"], name);
      assert.equal((body.match(/\breturn\b/g) || []).length, 1, name);
      assert.match(body, /return \w+;\s*$/, name);
    }
  }
});

test("array writes preserve bounds, change-only NVM writes and successful-write notifications", () => {
  const project = core.sampleProject();
  const row = project.registers.find(r => r.name === "ChannelOffsets");
  Object.assign(row, {updateNotify: true, nvmOffset: "128"});
  const result = core.inspectProject(project);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const code = core.generateModbusFiles(result.validated)["modbus_slave.c"];
  const {body} = functionBody(code, "set_ChannelOffsets");
  const ram = [0, 0, 0, 0], events = [];
  const entry = {nvm_offset: 128};
  const context = vm.createContext({
    ram, min: -10, max: 10, NVM_OFFSET_UNUSED: 65535,
    MODBUS_IDX_ChannelOffsets: 0, g_reg_table_slave: [entry],
    write_nvm_if_used(offset) { events.push(offset); },
    modbus_reg_update_notify_internal_set(id) { events.push("notify " + id); }
  });
  // Run the emitted control flow with the C storage bindings supplied above.
  const js = body.replace(/^ +(?:const float (?:min|max)|float \* const ram) = .*;$/gm, "")
    .replace(/\b(?:const )?(?:int|float|uint16_t) /g, "let ").replaceAll("sizeof(float)", "4")
    .replaceAll("(uint16_t)", "").replace(/(\d+)U\b/g, "$1");
  const set = vm.runInContext("(function(index, value) {" + js + "})", context);
  for (const [i, v] of [[4, 1], [65535, 2], [0, -11], [3, 11]]) assert.equal(set(i, v), 0);
  assert.deepEqual(ram, [0, 0, 0, 0]);
  assert.deepEqual(events, []);
  assert.equal(set(3, 10), 1);
  assert.equal(set(3, 10), 1);
  assert.deepEqual(events.splice(0), [140, "notify 0", "notify 0"]);
  entry.nvm_offset = context.NVM_OFFSET_UNUSED;
  assert.equal(set(0, -10), 1);
  assert.deepEqual(events, ["notify 0"]);
  assert.deepEqual(ram, [-10, 0, 0, 10]);
});

test("failed enum conversion skips the write and only a successful write notifies", () => {
  const {body} = functionBody(generate()["modbus_slave.c"], "set_OperationRequest");
  const calls = [];
  const context = vm.createContext({
    MODBUS_IDX_OperationRequest: 12,
    modbus_to_reg_operation_request(value, out) {
      calls.push("convert");
      out.value = value + 10;
      return value < 0 ? 0 : 1;
    },
    reg_slave_set_uint16(id, raw) { calls.push(["write", id, raw]); return raw === 11 ? 1 : 0; },
    modbus_reg_update_notify_internal_set(id) { calls.push(["notify", id]); }
  });
  const js = body.replace("uint16_t raw;", "let raw = {};").replace("int result", "let result")
    .replace("&raw", "raw").replace("OperationRequest, raw)", "OperationRequest, raw.value)");
  const set = vm.runInContext("(function(value) {" + js + "})", context);
  assert.equal(set(-1), 0);
  assert.deepEqual(calls.splice(0), ["convert"]);
  assert.equal(set(0), 0);
  assert.deepEqual(calls.splice(0), ["convert", ["write", 12, 10]]);
  assert.equal(set(1), 1);
  assert.deepEqual(calls, ["convert", ["write", 12, 11], ["notify", 12]]);
});

test("C strings stop at NUL, fixed fields require zero padding and allow full width", () => {
  const files = generate();
  function validator(file, name, args) {
    const {body} = functionBody(files["modbus_slave.c"], name);
    const js = body.replace(/\(void \*\)0/g, "null").replace(/\(unsigned char\)/g, "")
      .replace(/\b(?:uint16_t|unsigned char|int) /g, "let ").replace(/([0-9A-F])U\b/g, "$1");
    return vm.runInNewContext("(function(" + args + ") {" + js + "})");
  }
  const string = validator("access", "is_valid_string_value", "value,max_chars");
  const field = validator("map", "modbus_string_field_is_valid", "data,field_size");
  for (const validate of [string, field]) {
    assert.equal(validate(null, 3), 0);
    assert.equal(validate([0], 0), 0);
    assert.equal(validate([32, 126, 0], 3), 1);
    assert.equal(validate([31, 0], 2), 0);
    assert.equal(validate([127, 0], 2), 0);
  }
  assert.equal(string([65, 0, 66], 3), 1);
  assert.equal(field([65, 0, 66], 3), 0);
  assert.equal(field([65, 66], 2), 1);
  assert.equal(string([65, 66, 0], 2), 1);
  assert.equal(string([65, 66, 67], 2), 0);
});

test("string setters compare the full fixed field, including bytes after NUL", () => {
  const access = generate()["modbus_slave.c"].split("/* --- Register access --- */")[1].split("/* --- Nonvolatile storage --- */")[0];
  const setter = functionBody(access, "set_DeviceName").body;
  assert.match(setter, /if \(is_same_string_field\(ram, temp, sizeof\(temp\)\) == 0\)/);
  assert.doesNotMatch(access, /\bmemcmp\s*\(/);
  const {body} = functionBody(access, "is_same_string_field");
  const js = body.replace(/\b(?:size_t|int) /g, "let ").replace(/0U\b/g, "0");
  const same = vm.runInNewContext("(function(lhs, rhs, field_size) {" + js + "})");
  for (const width of [10, 12, 16]) {
    for (const length of [0, 1, width - 1, width]) {
      const field = Buffer.alloc(width);
      field.fill(65, 0, length);
      const other = Buffer.from(field);
      assert.equal(same(field, other, width), 1);
      for (let i = 0; i < width; ++i) {
        other[i] = 88;
        assert.equal(same(field, other, width), 0);
        assert.equal(same(other, field, width), 0);
        other[i] = field[i];
      }
      assert.equal(same(field, Buffer.concat([field, Buffer.from([88])]), width), 1);
    }
  }
});

test("NVM and parser helpers have one exit, including implicit exit for the void parser", () => {
  const files = generate();
  for (const [file, names] of Object.entries({
    nvm: ["nvm_entry_is_valid", "nvm_storage_is_ready", "validate_u16_data", "validate_u32_data",
      "validate_float_data", "validate_string_data", "nvm_data_is_valid", "modbus_reg_reset_defaults",
      "modbus_reg_nvm_capture_if_changed", "nvm_restore_entry", "modbus_reg_nvm_restore"],
    parser: ["find_read_entry_at_address", "append_read_entry", "handle_modbus_read", "calculate_crc",
      "process_read_request", "process_single_write_request", "process_multi_write_request", "modbus_parse_and_reply",
      "find_entry_at_address", "load_write_u16", "decode_uint16_entry", "decode_uint32_entry", "decode_float_entry",
      "decode_string_entry", "decode_entry_after_value", "normalize_user_write_result"]
  })) {
    for (const name of names) {
      const match = new RegExp("\\b" + name + "\\([^;{}]*\\)\\n\\{\\n([\\s\\S]*?)^\\}", "m").exec(files["modbus_slave.c"]);
      assert.ok(match, name);
      const isVoid = name === "modbus_parse_and_reply" || name.startsWith("process_");
      assert.equal((match[1].match(/\breturn\b/g) || []).length, isVoid ? 0 : 1, name);
      if (!isVoid) assert.match(match[1], /return \w+;\s*$/, name);
    }
  }
});

test("generated C uses the same void pointer spelling for null across variants", () => {
  for (const grouped of [true, false]) {
    const project = core.sampleProject();
    if (!grouped) for (const row of project.registers) row.groupValidate = "-";
    project.resetGroupDefs.push({id:"empty", label:"Empty"});
    const result = core.inspectProject(project);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    for (const [file, text] of Object.entries(core.generateModbusFiles(result.validated))) {
      if (!file.endsWith(".c")) continue;
      for (const match of text.matchAll(/\((?:const )?\w+\s*\*\)\s*0\b/g)) {
        assert.equal(match[0], "(void *)0", file);
      }
      assert.doesNotMatch(text, /\bNULL\b/, file);
    }
  }
});

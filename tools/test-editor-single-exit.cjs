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

test("private string helpers avoid shared names in other translation units", () => {
  const files = generate();
  const source = files["modbus_slave.c"];
  assert.doesNotMatch(source, /\b(?:string_length_limited|is_valid_string_value)\b/);
  for (const name of ["slave_string_length_limited", "slave_is_valid_string_value"]) {
    assert.match(source, new RegExp("^static (?:uint16_t|int16_t) " + name + "\\(", "m"));
    assert.ok(source.split(name + "(").length >= 3, name);
    for (const [file, content] of Object.entries(files)) {
      if (file.endsWith(".h")) assert.ok(!content.includes(name), file);
    }
  }
});

test("emitted register helpers have one return at the end", () => {
  const files = generate();
  for (const [file, names] of Object.entries({
    access: ["get_ChannelOffsets", "get_ChannelOffsets_default", "set_ChannelOffsets",
      "reg_slave_set_uint16", "reg_slave_set_uint32", "reg_slave_set_float",
      "set_OperationRequest", "slave_string_length_limited", "slave_is_valid_string_value",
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
  const js = body.replace(/^ +(?:const modbus_float32_t (?:min|max)|modbus_float32_t \* const ram) = .*;$/gm, "")
    .replace(/\b(?:const )?(?:int16_t|modbus_float32_t|uint16_t) /g, "let ").replaceAll("sizeof(modbus_float32_t)", "4")
    .replaceAll("(uint16_t)", "").replace(/(\d+)U\b/g, "$1");
  const set = vm.runInContext("(function(index, value) {" + js + "})", context);
  for (const [i, v] of [[4, 1], [65535, 2], [0, -11], [3, 11], [1, NaN], [1, Infinity], [1, -Infinity]]) {
    assert.equal(set(i, v), 0, String(v));
  }
  assert.deepEqual(ram, [0, 0, 0, 0]);
  assert.deepEqual(events, []);
  for (const v of [-0, 0]) assert.equal(set(1, v), 1);
  assert.equal(ram[1], 0);
  assert.deepEqual(events.splice(0), ["notify 0", "notify 0"]);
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
  const js = body.replace("uint16_t raw;", "let raw = {};").replace("int16_t result", "let result")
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
    const js = body.replace(/\(void \*\)0/g, "null").replace(/\(modbus_uint8_t\)/g, "")
      .replace(/\b(?:uint16_t|modbus_uint8_t|int16_t) /g, "let ").replace(/([0-9A-F])U\b/g, "$1");
    return vm.runInNewContext("(function(" + args + ") {" + js + "})");
  }
  const string = validator("access", "slave_is_valid_string_value", "value,max_chars");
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

test("empty strings retain NUL, zero padding, change-only NVM and notification semantics", () => {
  const source = generate()["modbus_slave.c"];
  const ram = Buffer.alloc(12, 65), events = [];
  const context = vm.createContext({
    ram, Buffer, is_same_string_field: comparison("is_same_string_field"),
    MODBUS_IDX_DeviceName: 0, g_reg_table_slave: [{nvm_offset: 32}],
    write_nvm_if_used(offset) { events.push(["write", offset]); },
    modbus_reg_update_notify_internal_set(id) { events.push(["notify", id]); },
    memset(dst, value, size) { dst.fill(value, 0, size); },
    memmove(dst, src, size) {
      assert.ok(size > 0);
      events.push(["copy", size]);
      src.copy(dst, 0, 0, size);
    }
  });
  function emitted(name, args) {
    const {body} = functionBody(source, name);
    const js = body.replace(/const char \*src = .*;/, "const src = ram;")
      .replace(/char \* const ram = .*;/, "").replace(/char temp\[(\d+)\];/, "const temp = Buffer.alloc($1, 255);")
      .replaceAll("(void *)0", "null").replaceAll("'\\0'", "0").replaceAll("sizeof(temp)", "temp.length")
      .replace(/\((?:uint16_t|modbus_uint8_t|void)\)/g, "")
      .replace(/\b(?:const )?(?:int16_t|uint16_t|modbus_uint8_t) /g, "let ").replace(/([0-9A-F])U\b/g, "$1");
    return vm.runInContext("(function(" + args + ") {" + js + "})", context);
  }
  context.slave_string_length_limited = emitted("slave_string_length_limited", "value,max_size");
  context.slave_is_valid_string_value = emitted("slave_is_valid_string_value", "value,max_chars");
  context.modbus_string_field_length = emitted("modbus_string_field_length", "data,field_size");
  const get = emitted("get_DeviceName_copy", "dst,dst_size");
  const set = emitted("set_DeviceName", "value");
  assert.equal(set(Buffer.from([0])), 1);
  assert.deepEqual(ram, Buffer.alloc(12));
  assert.deepEqual(events.splice(0), [["copy", 12], ["write", 32], ["notify", 0]]);
  assert.equal(set(Buffer.from([0, 98])), 1);
  assert.deepEqual(events.splice(0), [["notify", 0]]);
  const dst = Buffer.alloc(3, 88);
  assert.equal(get(dst, 0), 0);
  assert.equal(dst[0], 88);
  assert.equal(get(dst, 1), 1);
  assert.deepEqual([...dst], [0, 88, 88]);
  assert.deepEqual(events, []);
  assert.equal(set(Buffer.from([65, 0])), 1);
  assert.equal(get(dst, 2), 1);
  assert.deepEqual([...dst], [65, 0, 88]);
  assert.deepEqual(events, [["copy", 1], ["copy", 12], ["write", 32], ["notify", 0], ["copy", 1]]);
});

function comparison(name) {
  const {writeBody} = require("./write-test-support.cjs");
  const body = writeBody(generate()["modbus_slave.c"], name);
  return vm.runInNewContext("(function(lhs, rhs, size) {" + body + "})");
}

test("the setter and write commit dispatch to the right comparison without memcmp", () => {
  const c = generate()["modbus_slave.c"];
  assert.doesNotMatch(c, /\bmemcmp\s*\(/);
  assert.match(functionBody(c, "set_DeviceName").body,
    /if \(is_same_string_field\(ram, temp, \(uint16_t\)sizeof\(temp\)\) == 0\)/);
  const body = functionBody(c, "commit_write_values").body;
  assert.match(body, /if \(entry->type == REG_TYPE_STRING\)\s*\{\s*same = is_same_string_field\(/);
  assert.match(body, /else\s*\{\s*same = is_same_binary_field\(ram, after_value, entry->size\);/);
  assert.match(body, /if \(same == 0\)\s*\{\s*\(void\)memmove\(ram, after_value, entry->size\);/);
});

test("validated fields stop at a matching NUL, first mismatch or field boundary", () => {
  const same = comparison("is_same_string_field");
  for (const width of [2, 10, 12, 16, 246]) {
    for (const length of [0, 1, width - 1, width]) {
      const field = Buffer.alloc(width);
      field.fill(65, 0, length);
      assert.equal(same(field, Buffer.from(field), width), 1);
      for (let i = 0; i < Math.min(length + 1, width); ++i) {
        const other = Buffer.from(field);
        other[i] = 88;
        assert.equal(same(field, other, width), 0);
        assert.equal(same(other, field, width), 0);
      }
      assert.equal(same(field, Buffer.concat([field, Buffer.from([88])]), width), 1);
    }
  }
  const stop = {0: 65, 1: 0, get 2() { throw Error("read after NUL"); }};
  assert.equal(same(stop, stop, 4), 1);
  assert.equal(same(stop, [65, 66], 4), 0);
});

test("numeric comparison checks changes beyond zero bytes, including signed zero", () => {
  const same = comparison("is_same_binary_field");
  const zero = Buffer.alloc(246);
  assert.equal(same(zero, zero, zero.length), 1);
  for (let i = 0; i < zero.length; ++i) {
    const changed = Buffer.from(zero);
    changed[i] = 1;
    assert.equal(same(zero, changed, zero.length), 0);
    assert.equal(same(zero, changed, i), 1);
  }
  assert.equal(same([0,0,0,0], [0,0,0,128], 4), 0);
  const first = {0: 0, get 1() { throw Error("read after mismatch"); }};
  assert.equal(same(first, [1,0], 2), 0);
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

"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const core = require("./editor-core.cjs");
const {mockBindings} = require("./c-test-layout.cjs");
const {readRuntime} = require("./read-test-support.cjs");
const plain = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const p = fixtureProject(core.sampleProject());
  p.enums = [];
  p.registers = [
    core.draftRow({address: "-", access: "-", name: "private_saved", min: 0, max: 9999, default: 123,
      nvmOffset: 0, updateNotify: true, resetGroups: ["settings"]}),
    core.draftRow({address: 0, name: "public_first", min: 0, max: 100, default: 7, nvmOffset: 2, updateNotify: true}),
    core.draftRow({address: "-", access: "-", name: "private_ram", min: 0, max: 9999, default: 456,
      nvmOffset: "-", updateNotify: true}),
    core.draftRow({address: 1, name: "public_second", min: 0, max: 100, default: 8, nvmOffset: 4})
  ];
  return p;
}
function generate(p = fixture()) {
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  return {files: core.generateModbusFiles(result.validated), doc: plain(result.validated.documentValue), validated: result.validated};
}
function body(source, name) {
  const match = new RegExp("\\b" + name + " \\([^;{}]*\\)\\s*\\{").exec(source);
  assert.ok(match, name);
  let end = match.index + match[0].length, depth = 1;
  while (depth) {if (source[end] === "{") depth++; if (source[end] === "}") depth--; end++;}
  return mockBindings(source.slice(match.index + match[0].length, end - 1));
}
function expressions(c) {
  return c.replace(/\((?:const )?(?:void|register_table_entry_t|modbus_uint8_t|uint16_t)\s*\*\)0/g, "null")
    .replace(/&s_register_table_slave\[/g, "s_register_table_slave[")
    .replace(/->/g, ".").replace(/\((?:(?:modbus_uint8_t|uint16_t|uint32_t)|int16_t)\)/g, "")
    .replace(/\(void\)/g, "").replace(/\b(0x[\da-f]+|\d+)(?:UL|U)\b/gi, "$1");
}
function declarations(c) {
  return c.replace(/\b(?:const )?(?:(?:modbus_uint8_t|uint16_t|uint32_t)|register_table_entry_t|modbus_\w+_t|int16_t|void)\s*(?:\*\s*(?:const\s+)?)?(\w+)(\s*=\s*[^;]+)?;/g, "let $1$2;");
}

function scalarSetter(source, suffix, size) {
  const code = body(source, "register_slave_set_" + suffix)
    .replace("&value, sizeof(value)", "encode(value), sizeof(value)")
    .replaceAll("sizeof(value)", String(size))
    .replace(/const modbus_float32_t (\w+) =/g, "const $1 =");
  return declarations(expressions(code));
}

test("internal map and shared codecs in all four profiles without FLOAT32 registers", () => {
  for (const communication of [false, true]) {
    for (const persistent of [false, true]) {
      const p = fixture();
      p.registers = [core.draftRow({name: "field", type: "uint16_t", address: communication ? 0 : "-",
        access: communication ? "RW" : "-", nvmOffset: persistent ? 0 : "-"})];
      const {files} = generate(p);
      const source = files["modbus_slave.c"];
      for (const [file, text] of Object.entries(files)) {
        if (file.endsWith(".h")) assert.doesNotMatch(text, /\bs_reg_table_slave(?:_size)?\b|modbus_string_field_is_valid/);
      }
      assert.doesNotMatch(source, /s_reg_table_slave_size/);
      assert.match(source, /^static const register_table_entry_t s_register_table_slave\[\s*MODBUS_REGISTER_TABLE_COUNT\]\s*= \{$/m);
      assert.match(source, /register_table_index < MODBUS_REGISTER_TABLE_COUNT/);
      assert.equal(files["modbus_reg_map_slave.h"].includes("typedef float modbus_float32_t;"),
        communication || persistent);
      assert.equal(source.includes("decode_float_entry ("), communication);
      assert.equal(source.includes("validate_float_data ("), persistent);
      assert.doesNotMatch(Object.values(files).join("\n"), /\bs_mb_(?:ram|default|min|max)_float\b/);
      if (communication) assert.match(body(source, "decode_float_entry"), /decoded >= minimum_float/);
      if (persistent) assert.match(body(source, "validate_float_data"), /value >= minimum_value/);
      if (communication || persistent) {
        assert.match(source, /^static modbus_bool_t modbus_string_field_is_valid \(/m);
      } else {
        assert.doesNotMatch(source, /modbus_string_field_is_valid/);
      }
    }
  }
});

test("bitset defaults use the matching typed pool and slot", () => {
  const source = generate(fixtureProject(core.sampleProject())).files["modbus_slave.c"];
  for (const [name, width] of [["system_flags", 16], ["system_flags_32", 32]]) {
    assert.match(body(source, "modbus_get_" + name + "_default").trim(),
      new RegExp("^return s_modbus_default_uint" + width + "\\[MODBUS_I\\d+_" + name.toUpperCase() + "\\];$"));
  }
});

test("numeric-only access copies the exact scalar width and marks NVM only for accepted changes", () => {
  const p = fixture();
  p.registers = [
    core.draftRow({address: 0, name: "small", type: "uint16_t", nvmOffset: 0}),
    core.draftRow({address: 1, name: "large", type: "uint32_t", nvmOffset: 2}),
    core.draftRow({address: 3, name: "real", type: "float", nvmOffset: 6})
  ];
  const source = generate(p).files["modbus_slave.c"];
  assert.ok(source.includes("#include <string.h>"));
  for (const [suffix, Type, low, high] of [
    ["uint16", Uint16Array, 1, 65534], ["uint32", Uint32Array, 1, 0xfffffffe], ["float", Float32Array, -2.5, 3.25]
  ]) {
    const size = Type.BYTES_PER_ELEMENT;
    const encode = value => new Uint8Array(new Type([value]).buffer);
    const ram = new Type([0, low]);
    const changes = [];
    const ctx = vm.createContext({
      s_register_table_slave: [{value_index: 1, nvm_offset: 8}],
      ["s_modbus_ram_" + suffix]: ram, ["s_modbus_minimum_" + suffix]: new Type([0, low]),
      ["s_modbus_maximum_" + suffix]: new Type([0, high]),
      write_nvm_if_used: offset => changes.push(offset)
    });
    const set = vm.runInContext("(function(table_index, value) {" + scalarSetter(source, suffix, size) + "})", ctx);
    assert.equal(set(0, low - 1), 0);
    assert.equal(set(0, high + 1), 0);
    assert.equal(set(0, low), 1);
    assert.deepEqual(new Uint8Array(ram.buffer, size), encode(low));
    assert.deepEqual(changes, []);
    assert.equal(set(0, high), 1);
    assert.equal(set(0, high), 1);
    assert.deepEqual(new Uint8Array(ram.buffer, size), encode(high));
    assert.deepEqual(changes, [8]);
  }
});

test("5.4.b.v FLOAT32 bounds and defaults must stay finite at register precision", () => {
  const p = fixture();
  const field = core.draftRow({name: "bounded", type: "float", address: 0, access: "RW",
    min: "-3.4e38", max: "3.4e38", default: 0, nvmOffset: "-"});
  p.registers = [field];
  assert.equal(core.inspectProject(p).errors.length, 0);
  for (const key of ["min", "max", "default"]) {
    for (const value of ["NaN", "Infinity", "-Infinity", "3.5e38", "-3.5e38"]) {
      p.registers = [{...field, [key]: value}];
      const result = core.inspectProject(p);
      assert.equal(result.validated, null);
      assert.ok(result.errors.some(e => e.field === key), key + " " + value);
    }
  }
});

test("direct float writes reject non-finite inputs and preserve zero sign on unchanged writes", () => {
  const p = fixture();
  p.registers = [core.draftRow({address: "-", access: "-", name: "real", type: "float",
    min: -2.5, max: 3.25, default: 0, nvmOffset: 8, updateNotify: true})];
  const source = generate(p).files["modbus_slave.c"];
  const ram = new Float32Array([-0]), events = [];
  const ctx = vm.createContext({
    MODBUS_INDEX_REAL: 0, s_register_table_slave: [{value_index: 0, nvm_offset: 8}],
    s_modbus_ram_float: ram, s_modbus_minimum_float: [-2.5], s_modbus_maximum_float: [3.25],
    write_nvm_if_used: offset => events.push(offset),
    modbus_register_update_notify_internal_set: index => events.push("notify " + index)
  });
  ctx.register_slave_set_float = vm.runInContext("(function(table_index, value) {" + scalarSetter(source, "float", 4) + "})", ctx);
  const set = vm.runInContext("(function(value) {" + declarations(body(source, "modbus_set_real")) + "})", ctx);
  for (const v of [NaN, Infinity, -Infinity, -3, 4]) assert.equal(set(v), 0, String(v));
  assert.equal(ram[0], -0);
  assert.deepEqual(events, []);
  for (const v of [0, -0]) assert.equal(set(v), 1);
  assert.equal(ram[0], -0);
  assert.deepEqual(events.splice(0), ["notify 0", "notify 0"]);
  for (const v of [-2.5, 3.25]) {
    assert.equal(set(v), 1);
    assert.equal(set(v), 1);
    assert.equal(ram[0], v);
    assert.deepEqual(events.splice(0), [8, "notify 0", "notify 0"]);
  }
});

// Execute emitted selection, transaction and persistence loops. Byte buffers,
// value decoding and NVM value validation are mocked.
// Target C89 syntax and static analysis are checked separately.
function runtime(p = fixture()) {
  const {files, validated} = generate(p), parser = files["modbus_slave.c"];
  const entries = core.generatorEntries(validated);
  const bytes = n => Uint8Array.of(n & 255, n >> 8);
  const read16 = data => data[0] | data[1] << 8;
  const lookupStats = {visits: 0};
  const table = entries.map(entry => new Proxy({name: entry.name, modbus_address: entry.address,
    access: entry.internal ? 3 : {RO: 0, WO: 1, RW: 2}[entry.access], type: 0, size: entry.bytes, length: entry.count,
    nvm_offset: entry.nvmOffset === "-" ? 256 : entry.nvmOffset,
    value_index: entry.start, minimum_value: bytes(entry.min), maximum_value: bytes(entry.max), default_value: bytes(entry.default), ram_ptr: bytes(entry.default)},
    {get(target, key) { if (key === "modbus_address") lookupStats.visits++; return target[key]; }}));
  const notifications = [];
  const context = vm.createContext({
    s_register_table_slave: table, MODBUS_REGISTER_TABLE_COUNT: table.length,
    ACCESS_READ: 0, ACCESS_WRITE: 1, ACCESS_READ_WRITE: 2, ACCESS_INTERNAL: 3,
    REGISTER_TYPE_RESERVED: 99, MODBUS_FALSE: 0, MODBUS_TRUE: 1, MODBUS_MAXIMUM_DATA_LENGTH: 246, MODBUS_REGISTER_SIZE_BYTES: 2,
    MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE: 3, MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS: 2, MODBUS_WRITE_DEVICE_FAILURE: 4,
    MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY: 6, MODBUS_WRITE_OK: 0,
    NVM_TOTAL_SIZE: 256, NVM_OFFSET_UNUSED: 256,
    MODBUS_REGISTER_UPDATE_SOURCE_MASTER_WRITE: 1, MODBUS_REGISTER_UPDATE_SOURCE_INTERNAL_SET: 2,
    read16, encode: bytes, modbus_register_bytes: entry => entry.ram_ptr,
    reset_entry: entry => entry.ram_ptr.set(entry.default_value),
    s_modbus_ram_uint16: [], s_modbus_minimum_uint16: [], s_modbus_maximum_uint16: [],
    modbus_write_guard_entry_is_busy: () => 0,
    snapshot_initialize: () => {}, record_group_write: () => {},
    run_user_write_check: () => 0, normalize_user_write_result: value => value,
    decode_entry_after_value: (entry, data, after) => {
      const value = data[0] << 8 | data[1];
      if (value < read16(entry.minimum_value) || value > read16(entry.maximum_value)) return -1;
      after.set(bytes(value)); return 0;
    },
    memmove: (dst, src, size) => {dst.set(src.subarray(0, size)); return dst;},
    memset: (dst, value, size) => dst.fill(value, 0, size),
    REGISTER_TYPE_STRING: 6,
    nvm_entry_is_valid: entry => entry.nvm_offset !== 256 ? 1 : 0,
    nvm_data_is_valid: (entry, data) => read16(data) >= read16(entry.minimum_value) && read16(data) <= read16(entry.maximum_value) ? 1 : 0
  });
  entries.forEach((entry, i) => {
    context[entry.slot] = entry.start;
    if (entry.type === "uint16_t") {
      Object.defineProperty(context.s_modbus_ram_uint16, entry.start, {
        get: () => read16(table[i].ram_ptr), set: value => table[i].ram_ptr.set(bytes(value))
      });
      context.s_modbus_minimum_uint16[entry.start] = entry.min;
      context.s_modbus_maximum_uint16[entry.start] = entry.max;
    }
    context["MODBUS_INDEX_" + entry.name.toUpperCase()] = i;
    context["modbus_user_" + entry.name + "_updated"] = source => notifications.push([entry.name, source]);
  });
  for (const [, block] of files["modbus_reg_nvm_slave.h"].matchAll(/typedef enum\s*\{([^}]+)\}/g)) {
    let value = 0;
    for (const member of block.split(",")) {
      const match = member.trim().match(/^(MODBUS_\w+)(?:\s*=\s*(\d+))?$/);
      if (match) {if (match[2]) value = Number(match[2]); context[match[1]] = value++;}
    }
  }
  const find = body(parser, "find_entry_at_address")
    .replace("*table_index = register_table_index;", "index = register_table_index;")
    .replace(/\bregister_table_index[ ]+= \*cursor;/, "register_table_index = cursor;")
    .replace(/\*cursor[ ]+= \(uint16_t\)\(register_table_index \+ 1U\);/, "cursor = (uint16_t)(register_table_index + 1U);")
    .replace("return found;", "return [found, index, cursor];");
  vm.runInContext("function find_entry_at_address(address, cursor = 0) {let index = 0;" +
    declarations(expressions(find)) + "}", context);
  vm.runInContext("function entry_register_count(entry) {" + expressions(body(parser, "entry_register_count")) + "}", context);
  const reads = readRuntime(parser, table);
  context.select_read = (start, quantity) => reads.select(start, quantity);
  require("./write-test-support.cjs").loadWrite(parser, context);
  for (const name of ["modbus_register_update_notify_master_write", "modbus_register_update_notify_internal_set"]) {
    if (name.endsWith("internal_set") && !p.registers.some(row => row.updateNotify)) {
      assert.ok(!files["modbus_slave.c"].includes(name));
      continue;
    }
    const args = name.endsWith("master_write") ? "start_address,register_count" : "table_index";
    vm.runInContext("function " + name + "(" + args + "){" + declarations(expressions(body(files["modbus_slave.c"], name))) + "}", context);
  }
  const nvm = files["modbus_slave.c"];
  // Bind the function-local static arrays once, outside the simulated call.
  const resetArrays = /static const uint16_t (s_reset_group_\d+)\[\] = \{([^}]+)\};/g;
  for (const [, name, values] of body(nvm, "modbus_register_reset_defaults").matchAll(resetArrays)) {
    context[name] = values.split(",").map(value => value.trim()).filter(Boolean).map(name => context[name]);
  }
  const operations = [["modbus_register_load_defaults", ""], ["modbus_register_reset_defaults", "group"]];
  if (entries.some(entry => entry.nvmOffset !== "-")) {
    vm.runInContext("var sb_is_nvm_pending=0;", context);
    operations.push(["nvm_storage_is_ready", ""], ["modbus_register_nvm_mark_pending", ""],
      ["modbus_register_nvm_capture_if_changed", "destination,capacity"],
      ["nvm_restore_entry", "register_table_index,source"], ["modbus_register_nvm_restore", "source,size"]);
  } else {
    assert.doesNotMatch(nvm, /nvm_storage_is_ready|modbus_register_nvm_\w+\s*\(|nvm_restore_entry|sb_is_nvm_pending/);
  }
  for (const [name, args] of operations) {
    let c = body(nvm, name).replace(resetArrays, "")
      .replace("&destination[entry->nvm_offset]", "destination.subarray(entry->nvm_offset)")
      .replace("&source[entry->nvm_offset]", "source.subarray(entry->nvm_offset)")
      .replace(/sizeof\((s_reset_group_\d+)\) \/ sizeof\(\1\[0\]\)/g, "$1.length");
    vm.runInContext("function " + name + "(" + args + "){" + declarations(expressions(c)) + "}", context);
  }
  const access = files["modbus_slave.c"];
  const setter = scalarSetter(access, "uint16", 2);
  vm.runInContext("function register_slave_set_uint16(table_index,value){" + setter + "}", context);
  context.write_nvm_if_used = offset => {if (offset !== 256) context.modbus_register_nvm_mark_pending();};
  for (const entry of entries.filter(entry => entry.internal)) {
    for (const prefix of ["modbus_get_", "modbus_set_"]) {
      const name = prefix + entry.name;
      vm.runInContext("function " + name + "(" + (prefix === "modbus_set_" ? "value" : "") + "){" +
        declarations(expressions(body(access, name))) + "}", context);
    }
  }
  return {context, table, notifications, read16, bytes, lookupStats};
}

test("addressless RAM and saved fields roundtrip with schema 7 and retain named APIs", () => {
  const {files, doc} = generate();
  assert.equal(doc.schemaVersion, 9);
  assert.equal(doc.registers[0].address, "-");
  assert.equal(doc.registers[0].access, "-");
  assert.deepEqual(generate(core.decodeProject(doc).project).doc, doc);
  assert.match(files["modbus_reg_access_slave.h"], /uint16_t modbus_get_private_saved\(void\);/);
  assert.match(files["modbus_reg_access_slave.h"], /int16_t modbus_set_private_saved\(const uint16_t value\);/);
  assert.match(files["modbus_reg_map_slave_internal.h"], /ACCESS_READ_WRITE,\s+ACCESS_INTERNAL/);
  assert.equal((files["modbus_slave.c"].split("/* --- Update notifications --- */")[0].match(/ACCESS_INTERNAL/g) || []).length, 2);
  assert.match(files["modbus_slave.c"], /MODBUS_INDEX_PRIVATE_SAVED/);
});

test("numeric arrays, strings, enums and bitsets also support addressless fields", () => {
  for (const [type, length, initial] of [["uint16_t", 3, 1], ["uint32_t", 1, 1], ["float", 1, 1.5], ["string", 8, "VALUE"]]) {
    const p = fixture();
    p.registers = [core.draftRow({name: "private_value", address: "-", access: "-", type, length, default: initial, nvmOffset: 0})];
    assert.equal(generate(p).doc.registers[0].address, "-");
  }
  const p = fixtureProject(core.sampleProject());
  p.registers[2].address = "-"; p.registers[2].access = "-"; p.registers[2].writeCheck = false;
  assert.equal(generate(p).doc.registers[2].valueDomain.kind, "enum");
  p.bitsetDefs.push({id: "local_bits", label: "Local bits", width: 32, bits: [{bit: 31, id: "top", label: "Top"}]});
  p.registers.push({...core.draftRow({name: "private_bits", address: "-", access: "-", type: "uint32_t", nvmOffset: "-"}),
    bitsetDomain: {kind: "bitset", bitsetId: "local_bits", default: 0x80000000}});
  assert.match(generate(p).files["modbus_reg_access_slave.h"], /modbus_set_private_bits_top/);
});

test("invalid addresses, reserved fields and contradictory communication settings are rejected", () => {
  for (const mutate of [
    p => {p.registers[0].address = "";}, p => {p.registers[0].address = "65536";},
    p => {p.registers[0].type = "reserved";}, p => {p.registers[0].access = "RW";},
    p => {p.registers[0].busyReject = true;}, p => {p.registers[0].writeCheck = true;},
    p => {p.registers[0].groupValidate = "pair";}, p => {p.registers[0].nvmOffset = "2";},
    p => {p.registers[0].name = "public_first";}, p => {p.registers[0].default = "10000";},
    p => {p.registers[0].name = "ACCESS_INTERNAL";},
    p => {p.lengthDefs.push({name: "ACCESS_INTERNAL", length: "2"});},
    p => {p.enums.push({id: "access", label: "Access", members: [{id: "internal", value: 0, label: "Internal"}]});}
  ]) {const p = fixture(); mutate(p); assert.equal(core.inspectProject(p).validated, null, mutate.toString());}
  const p = fixture(); p.registers[0].address = " - ";
  assert.equal(generate(p).doc.registers[0].address, "-");
  p.registers[3].address = "65535";
  assert.equal(generate(p).doc.registers[3].address, 65535);
});

test("internal entries never join single or range reads, including a real address zero", () => {
  const {context: c} = runtime();
  assert.deepEqual(plain(c.select_read(0, 1)), ["public_first"]);
  assert.deepEqual(plain(c.select_read(0, 2)), ["public_first", "public_second"]);
  assert.equal(c.select_read(0, 3), -1);
  assert.equal(c.select_read(2, 1), -1);
  assert.equal(c.find_entry_at_address(0)[0].name, "public_first");
  assert.equal(c.find_entry_at_address(2)[0], null);
  const p = fixture(); p.registers = p.registers.filter(row => row.address === "-");
  const {files} = generate(p);
  assert.ok(!("modbus_parser.h" in files));
  assert.doesNotMatch(files["modbus_slave.c"], /find_read_entry_at_address|find_entry_at_address|modbus_parse_and_reply/);
});

test("single and multi writes reach only public RAM; an invalid range commits nothing", () => {
  const {context: c, table, read16} = runtime();
  assert.equal(c.write_multiple_modbus_registers(0, 1, Uint8Array.of(0, 11)), 0);
  assert.equal(read16(table[1].ram_ptr), 11);
  assert.equal(c.write_multiple_modbus_registers(0, 2, Uint8Array.of(0, 12, 0, 13)), 0);
  assert.equal(read16(table[1].ram_ptr), 12); assert.equal(read16(table[3].ram_ptr), 13);
  assert.equal(c.write_multiple_modbus_registers(0, 3, Uint8Array.of(0, 20, 0, 21, 0, 22)), 2);
  assert.equal(read16(table[1].ram_ptr), 12); assert.equal(read16(table[3].ram_ptr), 13);
  assert.equal(read16(table[0].ram_ptr), 123); assert.equal(read16(table[2].ram_ptr), 456);
  const p = fixture(); p.registers = p.registers.filter(row => row.address === "-");
  const {files} = generate(p);
  assert.doesNotMatch(files["modbus_slave.c"], /write_multiple_modbus_registers|modbus_parse_and_reply/);
  assert.match(files["modbus_reg_access_slave.h"], /modbus_set_private_saved\(/);
});

test("internal setters keep range checks, RAM/NVM policy and internal-only notification", () => {
  const {context: c, notifications} = runtime();
  assert.equal(c.modbus_set_private_saved(9999), 1); assert.equal(c.modbus_get_private_saved(), 9999);
  assert.equal(c.modbus_set_private_saved(10000), 0); assert.equal(c.modbus_get_private_saved(), 9999);
  assert.deepEqual(notifications, [["private_saved", 2]]);
  notifications.length = 0;
  c.modbus_register_update_notify_master_write(0, 125);
  assert.deepEqual(notifications, [["public_first", 1]]);
  c.modbus_set_private_ram(777); assert.equal(c.modbus_get_private_ram(), 777);
  assert.deepEqual(notifications.at(-1), ["private_ram", 2]);
  const image = new Uint8Array(256);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_CAPTURED);
  assert.equal(image[0] | image[1] << 8, 9999);
  c.modbus_set_private_ram(888);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_UNCHANGED);
  c.modbus_set_private_saved(25);
  assert.equal(c.modbus_register_nvm_restore(image, 256), c.MODBUS_NVM_RESTORE_OK);
  assert.equal(c.modbus_get_private_saved(), 9999); assert.equal(c.modbus_get_private_ram(), 888);
  image[0] = 255; image[1] = 255;
  assert.equal(c.modbus_register_nvm_restore(image, 256), c.MODBUS_NVM_RESTORE_REPAIRED);
  assert.equal(c.modbus_get_private_saved(), 123);
  c.modbus_set_private_saved(45);
  assert.equal(c.modbus_register_reset_defaults(c.MODBUS_RESET_GROUP_SETTINGS), c.MODBUS_RESET_OK);
  assert.equal(c.modbus_get_private_saved(), 123); assert.equal(c.modbus_get_private_ram(), 888);
  c.modbus_register_load_defaults(); assert.equal(c.modbus_get_private_ram(), 456);
});

test("the actual address input handler updates R/W and preserves input focus", () => {
  const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
  const script = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].find(m => !m[1].includes("application/json"))[2];
  class Input {
    constructor() {this.dataset = {field: "address"}; this.selectionStart = 1; this.value = "-"; this.focused = false;}
    focus() {this.focused = true;}
    setSelectionRange(start, end) {this.selectionStart = start; this.selectionEnd = end;}
  }
  const input = new Input(), p = fixture(); p.registers = [p.registers[1]];
  p.registers[0].busyReject = true;
  p.registers[0].writeCheck = true;
  let handler, renders = 0, edits = 0;
  const element = {addEventListener: (_event, callback) => {handler = callback;}, querySelector: () => input};
  const c = vm.createContext({project: p, TABLE_FIELDS: plain(vm.runInContext("TABLE_FIELDS", core)),
    ACCESS: ["RO", "RW", "WO"], FLAGS: plain(vm.runInContext("FLAGS", core)),
    UNUSED: "-", HTMLInputElement: Input, HTMLSelectElement: class {},
    isOneOf: core.isOneOf, rowIndex: () => 0, $: () => element,
    renderTable: () => renders++, recordEdit: () => edits++});
  const start = script.indexOf('$("register-body").addEventListener("input"');
  const end = script.indexOf('$("register-body").addEventListener("click"', start);
  const ruleStart = script.indexOf("function registerFlagApplies(");
  const ruleEnd = script.indexOf("function groupValidationDisplayLabel(", ruleStart);
  vm.runInContext(script.slice(ruleStart, ruleEnd), c);
  Object.assign(c, {groupValidationApplies: core.groupValidationApplies, renderGroupValidationDefs: () => {}});
  vm.runInContext(script.slice(start, end), c);
  handler({target: input});
  assert.equal(p.registers[0].address, "-"); assert.equal(p.registers[0].access, "-");
  assert.equal(p.registers[0].busyReject, false); assert.equal(p.registers[0].writeCheck, false);
  assert.equal(p.registers[0].updateNotify, true);
  assert.equal(input.focused, true); assert.equal(input.selectionStart, 1);
  input.value = "12"; handler({target: input});
  assert.equal(p.registers[0].address, "12"); assert.equal(p.registers[0].access, "RO");
  assert.equal(renders, 2); assert.equal(edits, 2);
});

test("current HTML saved drafts retain addressless fields and reject old drafts", () => {
  const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
  const source = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].find(m => !m[1].includes("application/json"))[2];
  const parse = source.slice(source.indexOf("function parseHtmlDraft("), source.indexOf("function currentHtmlDraft("));
  const c = vm.createContext({decodeUserWords: core.decodeUserWords, isObject: vm.runInContext("isObject", core), isList: Array.isArray, decodeEnum: core.decodeEnum,
    decodeBitset: core.decodeBitset, decodeGroupValidationDefs: core.decodeGroupValidationDefs,
    registerTypeFromName: core.registerTypeFromName, TEXT_FIELDS: plain(vm.runInContext("TEXT_FIELDS", core)), FLAGS: ["updateNotify", "busyReject", "writeCheck"]});
  vm.runInContext(parse, c);
  const project = plain(fixture());
  const draft = {version: 4, sourceName: "local.json", project: plain(project), enumForm: null, bitsetForm: null};
  const typeNames = vm.runInContext("REGISTER_TYPE_NAMES", core);
  draft.project.registers.forEach(row => {row.type = typeNames[row.type];});
  assert.deepEqual(plain(c.parseHtmlDraft(JSON.stringify(draft))), {...draft, project});
  assert.throws(() => c.parseHtmlDraft(JSON.stringify({...draft, version: 3})));
  assert.throws(() => c.parseHtmlDraft(JSON.stringify({...draft, project})));
});

test("multi-write cursor wraps a descending table and restarts all passes and requests", () => {
  const p = fixture();
  p.registers = [2, 1, 0].map(address => core.draftRow({address, name: "word_" + address,
    access: "RW", min: 0, max: 100, default: address, nvmOffset: address * 2}));
  p.registers.splice(1, 0, core.draftRow({address: "-", name: "private_word", access: "-",
    min: 0, max: 100, default: 77, nvmOffset: "-"}));
  const r = runtime(p), c = r.context;
  for (const [start, values] of [[0, [10, 11, 12]], [1, [21, 22]], [0, [30, 31, 32]]]) {
    assert.equal(c.write_multiple_modbus_registers(start, values.length, Uint8Array.from(values.flatMap(v => [0, v]))), 0);
    for (let i = 0; i < values.length; i++) {
      assert.equal(r.read16(r.table.find(entry => entry.name === "word_" + (start + i)).ram_ptr), values[i]);
    }
    assert.equal(r.read16(r.table.find(entry => entry.name === "private_word").ram_ptr), 77);
  }
});

test("mixed-width candidates at offset 2 survive validation and commit only on success", () => {
  const p = fixture();
  p.registers = [
    core.draftRow({address: 20, name: "first", type: "uint16_t", length: 1, access: "RW", nvmOffset: "-"}),
    core.draftRow({address: 21, name: "wide", type: "uint32_t", length: 2, access: "RW", nvmOffset: "-"}),
    core.draftRow({address: 25, name: "last", type: "float", length: 1, access: "RW", nvmOffset: "-"})
  ];
  const {context: c, table} = runtime(p);
  for (const entry of table) entry.ram_ptr = new Uint8Array(entry.size);
  const offsets = [];
  c.decode_entry_after_value = (entry, data, after) => {
    offsets.push([data.byteOffset, after.byteOffset]);
    after.set(data.subarray(0, entry.size));
    return 0;
  };
  const values = Uint8Array.from({length: 14}, (_, i) => i + 1);
  const ram = () => Array.from(table).flatMap(entry => Array.from(entry.ram_ptr));
  assert.equal(c.write_multiple_modbus_registers(20, 7, values), 0);
  assert.deepEqual(offsets, [[0, 0], [2, 2], [10, 10]]);
  assert.deepEqual(ram(), Array.from(values));
  c.run_user_write_check = (index, entry) => entry.name === "last" ? 3 : 0;
  assert.equal(c.write_multiple_modbus_registers(20, 7, new Uint8Array(14)), 3);
  assert.deepEqual(ram(), Array.from(values));
  assert.equal(c.write_multiple_modbus_registers(21, 4, new Uint8Array(8).fill(42)), 0);
  assert.deepEqual(ram(), Array.from(values.fill(42, 2, 10)));
});

test("multi-write contiguous lookup work stays bounded across all three passes", () => {
  const p = fixture();
  p.registers = [...Array.from({length: 80}, (_, address) => core.draftRow({address,
    name: "prefix_" + address, access: "RO", nvmOffset: "-"})),
    ...Array.from({length: 123}, (_, i) => core.draftRow({address: 100 + i,
      name: "word_" + i, access: "RW", min: 0, max: 1000, default: 0, nvmOffset: "-"}))];
  const r = runtime(p);
  assert.equal(r.context.write_multiple_modbus_registers(100, 123,
    Uint8Array.from(Array.from({length: 123}, (_, i) => [0, i]).flat())), 0);
  assert.ok(r.lookupStats.visits <= 3 * r.table.length, "Each field must not restart a full table search");
  for (let i = 0; i < 123; i++) assert.equal(r.read16(r.table[80 + i].ram_ptr), i);
  assert.equal(r.context.write_multiple_modbus_registers(100, 124, new Uint8Array(248)), 3);
  assert.equal(r.read16(r.table.at(-1).ram_ptr), 122);
  r.lookupStats.visits = 0;
  assert.equal(r.context.write_multiple_modbus_registers(222, 1, Uint8Array.of(0, 99)), 0);
  assert.equal(r.read16(r.table.at(-1).ram_ptr), 99);
  assert.ok(r.lookupStats.visits <= r.table.length + 2, "Later passes must reuse the first validated index");
});

test("multi-write still completes BUSY preflight before checks and rejects without changes", () => {
  const p = fixture();
  p.registers = [2, 1, 0].map(address => core.draftRow({address, name: "word_" + address,
    access: "RW", min: 0, max: 100, default: address, nvmOffset: address * 2}));
  const r = runtime(p), events = [];
  r.context.modbus_write_guard_entry_is_busy = index => {events.push("busy:" + r.table[index].name); return 0;};
  r.context.run_user_write_check = (index, entry) => {events.push("check:" + entry.name); return 0;};
  assert.equal(r.context.write_multiple_modbus_registers(0, 3, Uint8Array.of(0, 10, 0, 11, 0, 12)), 0);
  assert.deepEqual(events, ["busy:word_0", "busy:word_1", "busy:word_2", "check:word_0", "check:word_1", "check:word_2"]);
  const before = r.table.map(entry => Array.from(entry.ram_ptr));
  events.length = 0;
  r.context.run_user_write_check = (index, entry) => {events.push(entry.name); return entry.name === "word_2" ? 3 : 0;};
  assert.equal(r.context.write_multiple_modbus_registers(0, 3, Uint8Array.of(0, 20, 0, 21, 0, 22)), 3);
  assert.deepEqual(r.table.map(entry => Array.from(entry.ram_ptr)), before);
  r.context.modbus_write_guard_entry_is_busy = index => r.table[index].name === "word_2" ? 1 : 0;
  events.length = 0;
  assert.equal(r.context.write_multiple_modbus_registers(0, 3, Uint8Array.of(0, 20, 0, 21, 0, 22)), 6);
  assert.deepEqual(events, []);
  assert.deepEqual(r.table.map(entry => Array.from(entry.ram_ptr)), before);
});

module.exports = {fixture, generate, runtime};

test("failed NVM operations preserve RAM, the pending image and the caller's buffer", () => {
  const {context: c} = runtime();
  const image = new Uint8Array(256).fill(0xa5);
  assert.equal(c.modbus_register_reset_defaults(65535), c.MODBUS_RESET_INVALID_GROUP);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 255), c.MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_UNCHANGED);
  assert.equal(c.modbus_set_private_saved(2345), 1);
  assert.equal(c.modbus_register_nvm_capture_if_changed(null, 0), c.MODBUS_NVM_CAPTURE_INVALID_ARGUMENT);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 255), c.MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL);
  assert.equal(c.modbus_register_nvm_restore(null, 0), c.MODBUS_NVM_RESTORE_INVALID_ARGUMENT);
  for (const size of [0, 255, 257]) {
    assert.equal(c.modbus_register_nvm_restore(image, size), c.MODBUS_NVM_RESTORE_SIZE_MISMATCH);
  }
  assert.ok(image.every(byte => byte === 0xa5));
  assert.equal(c.modbus_get_private_saved(), 2345);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_CAPTURED);
  assert.equal(c.read16(image), 2345);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_UNCHANGED);
});

test("a late missing RAM location rejects the entire write and both NVM transfers", () => {
  const {context: c, table} = runtime();
  const before = table.map(row => Array.from(row.ram_ptr));
  let callbacks = 0;
  c.run_user_write_check = () => { ++callbacks; return 0; };
  c.modbus_register_bytes = entry => entry === table[3] ? null : entry.ram_ptr;
  assert.equal(c.write_multiple_modbus_registers(0, 2, Uint8Array.of(0, 21, 0, 22)), 4);
  assert.equal(callbacks, 0);
  assert.equal(c.sb_is_nvm_pending, 0);
  const image = new Uint8Array(256).fill(0x55);
  c.modbus_register_nvm_mark_pending();
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_STORAGE_ERROR);
  assert.ok(image.every(byte => byte === 0x55));
  assert.equal(c.sb_is_nvm_pending, 1);
  assert.equal(c.modbus_register_nvm_restore(image.fill(0), 256), c.MODBUS_NVM_RESTORE_STORAGE_ERROR);
  assert.equal(c.sb_is_nvm_pending, 1);
  assert.deepEqual(table.map(row => Array.from(row.ram_ptr)), before);
  c.modbus_register_bytes = entry => entry.ram_ptr;
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_CAPTURED);
});

test("no reset groups leave both RAM and the dirty flag untouched for any group", () => {
  const p = fixture();
  p.resetGroupDefs = [];
  for (const row of p.registers) row.resetGroups = [];
  const {context:c, table} = runtime(p);
  for (const dirty of [0, 1]) {
    c.sb_is_nvm_pending = dirty;
    const before = table.map(row => Array.from(row.ram_ptr));
    for (const value of [0, 1, 65535]) {
      assert.equal(c.modbus_register_reset_defaults(value), c.MODBUS_RESET_INVALID_GROUP);
      assert.equal(c.sb_is_nvm_pending, dirty);
      assert.deepEqual(table.map(row => Array.from(row.ram_ptr)), before);
    }
  }
});

test("NVM restore repairs an early entry and restores later entries across RAM-only rows", () => {
  const {context: c, table, read16} = runtime();
  const image = new Uint8Array(256);
  image.set([255, 255, 12, 0, 13, 0]);
  c.modbus_set_private_saved(25);
  c.modbus_set_private_ram(888);
  assert.equal(c.modbus_register_nvm_restore(image, 256), c.MODBUS_NVM_RESTORE_REPAIRED);
  assert.equal(c.modbus_get_private_saved(), 123);
  assert.equal(read16(table[1].ram_ptr), 12);
  assert.equal(c.modbus_get_private_ram(), 888);
  assert.equal(read16(table[3].ram_ptr), 13);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_CAPTURED);
  assert.deepEqual([...image.slice(0, 6)], [123, 0, 12, 0, 13, 0]);
  assert.equal(c.modbus_register_nvm_capture_if_changed(image, 256), c.MODBUS_NVM_CAPTURE_UNCHANGED);
});

test("reset sentinel and unknown groups leave registers and pending saves unchanged", () => {
  const {context: c, table} = runtime();
  c.modbus_set_private_saved(678);
  const before = table.map(entry => Array.from(entry.ram_ptr));
  for (const dirty of [0, 1]) {
    c.sb_is_nvm_pending = dirty;
    for (const group of [c.MODBUS_RESET_GROUP_COUNT, 65535]) {
      assert.equal(c.modbus_register_reset_defaults(group), c.MODBUS_RESET_INVALID_GROUP);
      assert.deepEqual(table.map(entry => Array.from(entry.ram_ptr)), before);
      assert.equal(c.sb_is_nvm_pending, dirty);
    }
  }
});

test("internal RAM-only maps omit unused aliases and both communication headers", () => {
  for (const type of ["uint16_t", "uint32_t", "float", "string"]) {
    const p = fixture();
    p.registers = [core.draftRow({address: "-", access: "-", name: "private_value", type,
      length: type === "string" ? 4 : 1, nvmOffset: "-"})];
    const {files} = generate(p);
    const header = files["modbus_reg_map_slave.h"];
    assert.equal(header.includes("typedef unsigned char modbus_uint8_t;"), type === "string");
    assert.equal(header.includes("typedef float modbus_float32_t;"), type === "float");
    assert.ok(!("modbus_reg_busy_slave.h" in files));
    assert.ok(!("modbus_reg_write_guard_slave.h" in files));
  }
});

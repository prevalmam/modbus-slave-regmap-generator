"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");

function named(name) {
  return JSON.parse(JSON.stringify(fixtureProject(core.sampleProject())).replaceAll("NAME_LENGTH", name));
}
function rejects(project, code, name) {
  const {errors, validated} = core.inspectProject(project);
  assert.equal(validated, null);
  assert.ok(errors.some(e => e.text.includes(code) && e.text.includes(name)), JSON.stringify(errors));
}
function files(project) {
  const result = core.inspectProject(project);
  assert.deepEqual(Array.from(result.errors), []);
  return core.generateModbusFiles(result.validated);
}

test("NAME-001 rejects all leading underscores, but preserves embedded underscores", () => {
  for (const name of ["_local", "_Upper", "__TEST"]) rejects(named(name), "NAME-001", name);
  const project = fixtureProject(core.sampleProject());
  project.registers[0].name = "_bad";
  rejects(project, "NAME-001", "");
  assert.match(files(named("MY_LENGTH"))["modbus_reg_map_slave.h"], /#define MY_LENGTH \(12U\)/);
});

test("NAME-002 checks reserved names and final enum type without rejecting size", () => {
  for (const name of ["int", "memmove", "NULL", "uint8_t", "UINT16_MAX", "strlen", "memexample"]) {
    rejects(named(name), "NAME-002", name);
  }
  const p = fixtureProject(core.sampleProject());
  const id = p.enums[0].id;
  const renamed = JSON.parse(JSON.stringify(p).replaceAll(id, "size"));
  assert.match(files(renamed)["modbus_reg_enums_slave.h"], /\bmodbus_size_t;/);
  p.registers[0].name = "size";
  assert.match(files(p)["modbus_reg_access_slave.h"], /\bmodbus_get_size\(/);
});

test("NAME-003 finds local names, public macros and guards, even when the probe is reused", () => {
  for (const name of ["MODBUS_TRUE", "MODBUS_REGISTER_MAP_SLAVE_H",
    "MODBUS_ADDRESS_SIZE_BYTES", "MODBUS_CRC_SIZE_BYTES",
    "MODBUS_INDEX_DEVICE_NAME", "MODBUS_DEVICE_NAME_MAXIMUM_LENGTH", "MODBUS_DEVICE_NAME_BUFFER_SIZE"]) {
    rejects(named(name), "NAME-003", name);
  }
  const p = named("MODBUS_FRESH_BUFFER_SIZE");
  const before = JSON.stringify(p);
  files(p);
  assert.equal(JSON.stringify(p), before);
  p.registers.find(row => row.name === "device_name").name = "fresh";
  rejects(p, "NAME-003", "MODBUS_FRESH_BUFFER_SIZE");
  const unused = named("UNUSED_COUNT");
  for (const row of unused.registers) if (row.length === "UNUSED_COUNT") row.length = "12";
  assert.doesNotMatch(files(unused)["modbus_reg_map_slave.h"], /#define UNUSED_COUNT\b/);
});

test("echo size macros cannot replace group validation members", () => {
  for (const name of ["MODBUS_ADDRESS_SIZE_BYTES", "MODBUS_CRC_SIZE_BYTES"]) {
    const p = fixtureProject(core.sampleProject());
    const row = p.registers.find(r => r.name === "lower_limit");
    row.name = name;
    const result = core.inspectProject(p);
    assert.equal(result.validated, null);
    assert.ok(result.errors.some(e => e.field === "name" && e.text.includes(name)));
    row.groupValidate = "-";
    assert.ok(core.inspectProject(p).errors.some(e => e.text.includes("snake_case")));
    row.name = name.toLowerCase();
    assert.ok(files(p)["modbus_reg_access_slave.h"].includes("modbus_get_" + row.name + "("));
  }
});

test("NAME-003 probes once for note edits and rechecks renamed lengths against cached identifiers", t => {
  const generate = core.generateModbusFiles;
  let calls = 0;
  core.generateModbusFiles = (...args) => {
    ++calls;
    return generate(...args);
  };
  t.after(() => { core.generateModbusFiles = generate; });
  const p = fixtureProject(core.sampleProject());
  p.registers[0].name = "probe_counter";
  for (const note of ["first", "second"]) {
    p.registers[0].summary = note;
    assert.ok(core.inspectProject(p).validated);
  }
  const renamed = JSON.parse(JSON.stringify(p).replaceAll("NAME_LENGTH", "MODBUS_TRUE"));
  rejects(renamed, "NAME-003", "MODBUS_TRUE");
  assert.equal(calls, 1);
});

test("7.1.e and 7.1.i name indices and values for their use in generated C", () => {
  const output = files(fixtureProject(core.sampleProject()));
  const code = output["modbus_slave.c"].replace(/\/\*[\s\S]*?\*\//g, " ");
  assert.doesNotMatch(code, /\b(?:i|j|v|ch|on)\b/);
  assert.match(code, /char_code = \(modbus_uint8_t\)p_data\[char_index\]/);
  assert.match(code, /frame\[byte_index\]/);
  assert.match(code, /bit_index < MODBUS_BITS_PER_BYTE/);
  assert.match(code, /s_register_table_slave\[p_indices\[reset_index\]\]/);
  assert.match(code, /raw_value\s+= s_modbus_ram_uint16\[p_entry->value_index \+ element_index\]/);
  assert.match(code, /modbus_set_system_flags_running \(const modbus_bit_state_t bit_state\)/);
  assert.match(output["modbus_reg_access_slave.h"],
    /modbus_set_system_flags_running\(const modbus_bit_state_t bit_state\);/);
});

test("7.1.g keeps channel and pool numbers while dropping redundant type widths from locals", () => {
  const project = fixtureProject(core.sampleProject());
  project.registers.find(row => row.name === "lower_limit").name = "channel_1_limit";
  const code = files(project)["modbus_slave.c"];
  assert.doesNotMatch(code, /\b(?:(?:min|max|value)(?:16|32)|end_addr32)\b/);
  assert.match(code, /\bconst uint32_t +end_address_exclusive\b/);
  assert.match(code, /\bchannel_1_limit\b/);
  for (const width of [16, 32]) assert.ok(code.includes("s_modbus_ram_uint" + width + "["));
});

test("7.1.j uses s_ for static arrays at file and function scope and keeps storage out of headers", () => {
  const output = files(fixtureProject(core.sampleProject()));
  const source = output["modbus_slave.c"];
  assert.match(source, /^static const register_table_entry_t s_register_table_slave\[/m);
  assert.match(source, /^static uint16_t s_modbus_ram_uint16\[/m);
  assert.match(source, /^    static const char s_modbus_default_string\[/m);
  assert.match(source, /^    static modbus_uint8_t s_write_buffer\[/m);
  for (const [name, text] of Object.entries(output)) {
    assert.doesNotMatch(text, /\bg_\w+/, name);
    if (name.endsWith(".h")) assert.doesNotMatch(text, /\b(?:s_register_table_slave|s_modbus_\w+|s_write_buffer|sb_is_nvm_pending)\b/, name);
  }
});

test("7.1.j keeps both RAM offset lookup variants local to the helper", () => {
  const {definitionBody} = require("./c-test-layout.cjs");
  for (const scalarFirst of [false, true]) {
    const p = fixtureProject(core.sampleProject());
    p.registers = (scalarFirst ? [1, 2, 3] : [2, 3]).map((length, index) =>
      core.draftRow({name: "channel_" + index, address: 4 * index, length, nvmOffset: "-"}));
    const source = files(p)["modbus_slave.c"];
    const body = definitionBody(source, "ram_offset_uint16");
    assert.match(body, /^    static const uint16_t s_starts\[2\] = \{/m);
    assert.ok(body.includes(scalarFirst ? "offset = s_starts[slot - 1U];" : "return s_starts[slot];"));
    assert.doesNotMatch(source.replace(body, ""), /\bs_starts\b/);
    assert.doesNotMatch(body, /\bstarts\b/);
  }
});

test("7.1.k prefixes generated pointers while retaining scalar, array and public field names", () => {
  const output = files(fixtureProject(core.sampleProject()));
  const source = output["modbus_slave.c"];
  const guard = output["modbus_reg_write_guard_slave.h"];
  assert.match(source, /modbus_uint8_t \* const p_tx_buffer,/);
  assert.match(source, /modbus_uint8_t tx_buffer\[256\];/);
  assert.match(source, /modbus_write_plan_t \* const p_plan,/);
  assert.match(source, /modbus_write_plan_t +plan;/);
  assert.match(source, /const modbus_uint8_t \* +p_lower_limit;/);
  assert.match(guard, /uint16_t +lower_limit;/);
  assert.match(guard, /const modbus_limit_pair_after_t \* const p_after\);/);
  assert.match(guard, /const modbus_operation_request_t current_value,/);
  for (const [file, text] of Object.entries(output)) {
    const pointers = /\b(static +)?(?:const +)?(char|\w+_t)\s+((?:\*\s+(?:const\s+)?){1,2})(\w+)\s*(?=[;=,)])/g;
    for (const [, storage, type, stars, name] of text.matchAll(pointers)) {
      const depth = stars.match(/\*/g).length;
      const prefix = (storage ? "s" : "") + "p".repeat(depth) + (type === "modbus_bool_t" ? "b" : "");
      assert.match(name, new RegExp("^" + prefix + "_\\w+$"), file + " " + name);
    }
  }
});

test("7.1.m and 7.1.o prefix Boolean objects while keeping bit states, status codes and functions distinct", () => {
  const output = files(fixtureProject(core.sampleProject()));
  const source = output["modbus_slave.c"];
  const {definitionBody} = require("./c-test-layout.cjs");
  assert.match(definitionBody(source, "modbus_validate_crc"), /return b_is_crc_valid;/);
  assert.match(definitionBody(source, "modbus_write_guard_entry_is_busy"), /return b_is_busy;/);
  assert.match(source, /modbus_bool_t +b_has_nul\b/);
  assert.match(source, /modbus_bool_t +b_is_group_limit_pair_affected;/);
  assert.match(source, /static modbus_bool_t sb_is_nvm_pending = MODBUS_FALSE;/);
  assert.doesNotMatch(source, /\bs_b_is_nvm_dirty\b/);
  assert.match(source, /\bint16_t +result = 0;/);
  assert.match(output["modbus_reg_bits_slave.h"], /modbus_bit_state_t +ready;/);
  for (const [file, text] of Object.entries(output)) {
    const flags = /\b(static +)?modbus_bool_t +(\w+)\s*(?=[;=,)])/g;
    for (const [, storage, name] of text.matchAll(flags)) {
      assert.match(name, storage ? /^sb_\w+$/ : /^b_\w+$/, file + " " + name);
    }
  }
});

test("6.1.e-g enforce register and length case without silently rewriting input", () => {
  for (const name of ["DeviceName", "deviceName", "DEVICE_NAME", "device__name", "device_"]) {
    const p = fixtureProject(core.sampleProject());
    p.registers[0].name = name;
    rejects(p, "snake_case", "");
    assert.equal(p.registers[0].name, name);
  }
  for (const name of ["name_len", "NameLen", "NAME__LEN", "NAME_"]) {
    rejects(named(name), "UPPER_SNAKE_CASE", name);
  }
  const f = files(named("MAXIMUM_COUNT_2"));
  assert.match(f["modbus_parser.h"], /modbus_port_request_send\(/);
  assert.match(f["modbus_reg_idx_slave.h"], /#define MODBUS_INDEX_DEVICE_NAME /);
  assert.match(f["modbus_reg_access_slave.h"], /#define MODBUS_DEVICE_NAME_BUFFER_SIZE /);
  assert.match(f["modbus_reg_access_slave.h"], /modbus_get_device_name_copy\(/);
});

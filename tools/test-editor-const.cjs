"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");
const {definitionBody, joinCExpressions} = require("./c-test-layout.cjs");
const {definition} = require("./read-test-support.cjs");

const inspection = core.inspectProject(core.sampleProject());
assert.equal(inspection.errors.length, 0);
const files = core.generateModbusFiles(inspection.validated);
const c = joinCExpressions(files["modbus_slave.c"]);

test("1.8.b fixes parameter objects while keeping output storage writable", () => {
  for (const [header, signature] of [
    ["modbus_parser.h", "void modbus_parse_and_reply(const modbus_uint8_t * const p_rx_buffer, const uint16_t length)"],
    ["modbus_reg_access_slave.h", "int16_t modbus_get_device_name_copy(char * const p_destination, const uint16_t destination_size)"],
    ["modbus_reg_access_slave.h", "int16_t modbus_set_device_name(const char * const p_value)"]
  ]) {
    assert.ok(joinCExpressions(files[header]).includes(signature + ";"), header + " " + signature);
    assert.ok(c.includes(signature.replace("(", " (") + "\n{"), signature);
  }
  assert.ok(joinCExpressions(files["modbus_parser.h"]).includes(
    "modbus_port_request_send(const modbus_uint8_t * const p_frame, const uint16_t length);"));
});

test("3.1.e spaces pointer declarations and returns without separating unary operators", () => {
  const source = files["modbus_slave.c"];
  assert.deepEqual([...source.matchAll(/static const register_table_entry_t \* find_read_entry_at_address( *)\(/g)]
    .map(match => match[1]), ["", " "]);
  assert.match(source, /static const register_table_entry_t \* find_entry_at_address \(/);
  assert.match(source, /static modbus_uint8_t \* modbus_register_bytes \(/);
  assert.match(c, /modbus_register_bytes \(const register_table_entry_t \* const p_entry\)/);
  assert.match(source, /modbus_uint8_t \* p_data = \(void \*\)0;/);
  assert.ok(source.includes([
    "    const uint16_t *      p_indices = (void *)0;",
    "    uint16_t              count;",
    "    modbus_reset_result_t result    = MODBUS_RESET_OK;"
  ].join("\n")));
  const lookup = definition(c, "find_read_entry_at_address");
  assert.match(lookup, /const register_table_entry_t \* p_found = \(void \*\)0;/);
  assert.match(lookup, /\bregister_table_index += \*p_cursor;/);
  assert.match(lookup, /\*p_cursor += register_table_index;/);
  assert.match(lookup, /p_entry += &s_register_table_slave\[/);
});

test("7.2.d initializes pointer locals before a loop or switch selects the address", () => {
  for (const [name, declaration] of [
    ["find_read_entry_at_address", "const register_table_entry_t * p_entry"],
    ["append_read_entry", "const modbus_uint8_t * p_source"],
    ["modbus_register_reset_defaults", "const uint16_t * p_indices"]
  ]) {
    assert.ok(definitionBody(c, name).includes(declaration + " = (void *)0;"), name);
  }
});

test("1.8.b initializes the read-only FC03 fields in their original validation scope", () => {
  const request = definition(c, "process_read_request");
  const check = request.indexOf("if (MODBUS_MINIMUM_FRAME_LENGTH == length)");
  assert.ok(check >= 0);
  for (const field of ["start_address", "register_count"]) {
    assert.ok(request.indexOf("const uint16_t " + field + " =") > check, field);
  }
  assert.match(request, /read_modbus_registers\(slave_address, start_address, register_count\);/);
  const read = definition(files["modbus_slave.c"], "read_modbus_registers");
  assert.match(read, /const uint32_t end_address\s*= \(uint32_t\)start_address \+ \(uint32_t\)register_count;/);
  assert.match(read, /\n    uint32_t {7}expected;/);
});

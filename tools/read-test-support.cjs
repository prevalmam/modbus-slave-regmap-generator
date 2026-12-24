"use strict";
const {mockBindings, joinCExpressions} = require("./c-test-layout.cjs");
const assert = require("node:assert/strict");
const vm = require("node:vm");

function definition(source, name) {
  const match = new RegExp("(?:^|\\n)(?:static\\s+)?(?:void|int16_t|uint16_t|const register_table_entry_t \\*)\\s*" +
    name + " \\([^;{]*\\)\\s*\\{", "m").exec(source);
  assert.ok(match, "Missing emitted C function: " + name);
  let end = match.index + match[0].length, depth = 1;
  while (depth) {
    if (source[end] === "{") depth++;
    else if (source[end] === "}") depth--;
    end++;
  }
  return source.slice(match.index, end);
}

function adapt(source, name, parameters) {
  return mockBindings(joinCExpressions(definition(source, name)))
    .replace(/^[\s\S]*?\)\s*\{/, "function " + name + "(" + parameters + ") {")
    .replace("modbus_uint8_t response[5];", "let response = new Uint8Array(5);")
    .replace(/modbus_uint8_t tx_buffer\[256\];/, "let tx_buffer = new Uint8Array(256);")
    .replace(/uint16_t cursor;/, "let cursor = {value: 0};")
    .replace(/\bcursor[ ]+= (0U|first_index);/g, "cursor.value = $1;")
    .replace(/&cursor\b/g, "cursor")
    .replace(/\*cursor\b/g, "cursor.value")
    .replace(/\(cursor - 1U\)/g, "(cursor.value - 1U)")
    .replace("uint16_t used = 0U;", "let offset = {value: 0};")
    .replace(/&used\b/g, "offset")
    .replace(/\bused\b/g, name === "read_modbus_registers" ? "offset.value" : "used")
    .replace(/\*position\b/g, "position.value")
    .replace("s_modbus_ram_uint16[entry->value_index + element_index]", "littleEndian(modbus_register_bytes(entry), element_index * 2, 2)")
    .replace(/memmove\(\(modbus_uint8_t \*\)&raw_value, &source\[element_index \* 4U\], sizeof\(raw_value\)\);/g,
      "raw_value = littleEndian(source, element_index * 4, 4);")
    .replace(/\(void \*\)0/g, "null")
    .replace(/\(const modbus_uint8_t \*\)/g, "")
    .replace(/&s_register_table_slave\[/g, "s_register_table_slave[")
    .replace(/\b(?:const )?(?:(?:modbus_uint8_t|uint16_t|uint32_t)|register_table_entry_t|int16_t)\s*(?:\*\s*(?:const\s+)?)?(\w+)(\s*=\s*[^;]+)?;/g, "let $1$2;")
    .replace(/->/g, ".")
    .replace(/\(uint16_t\)\(expected \+ \((entry\.size \/ MODBUS_REGISTER_SIZE_BYTES)\)\)/g, "((expected + ($1)) & 65535)")
    .replace(/\(uint16_t\)\(([^()]*)\)/g, "(($1) & 65535)")
    .replace(/\((?:modbus_uint8_t|uint16_t|uint32_t)\)/g, "")
    .replace(/\(void\)/g, "")
    .replace(/\b(0x[\da-f]+|\d+)(?:UL|U)\b/gi, "$1");
}

const constants = {
  ACCESS_READ: 0, ACCESS_WRITE: 1, ACCESS_READ_WRITE: 2, ACCESS_INTERNAL: 3,
  REGISTER_TYPE_UINT16: 0, REGISTER_TYPE_UINT16_ARRAY: 1, REGISTER_TYPE_UINT32: 2,
  REGISTER_TYPE_UINT32_ARRAY: 3, REGISTER_TYPE_FLOAT: 4, REGISTER_TYPE_FLOAT_ARRAY: 5,
  REGISTER_TYPE_STRING: 6, REGISTER_TYPE_RESERVED: 99, MODBUS_REGISTER_SIZE_BYTES: 2
};

// Run the emitted lookup, range walk, serialization and CRC together. Adapt only
// C declarations, casts and byte/pointer operations; keep control flow intact.
function protocolConstants(source) {
  const result = {};
  for (const name of ["MODBUS_BITS_PER_BYTE", "MODBUS_CRC_INITIAL", "MODBUS_CRC_POLYNOMIAL", "MODBUS_REGISTER_SIZE_BYTES",
    "MODBUS_ADDRESS_SIZE_BYTES", "MODBUS_CRC_SIZE_BYTES",
    "MODBUS_FUNCTION_READ_HOLDING_REGISTERS", "MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS"]) {
    const match = new RegExp("^#define " + name + "\\s+\\((0x[\\dA-F]+|\\d+)U\\)", "m").exec(source);
    assert.ok(match, name);
    result[name] = Number(match[1]);
  }
  assert.match(source, /#define MODBUS_UINT32_SIZE_BYTES\s+\(2U \* MODBUS_REGISTER_SIZE_BYTES\)/);
  result.MODBUS_UINT32_SIZE_BYTES = 2 * result.MODBUS_REGISTER_SIZE_BYTES;
  return result;
}

function readRuntime(source, entries) {
  const sent = [], selected = [];
  let lookupVisits = 0;
  const table = entries.map(entry => new Proxy(entry, {get(target, key) {
    if (key === "modbus_address") lookupVisits++;
    if (key === "ram_ptr") selected.push(target.name);
    return target[key];
  }}));
  const context = vm.createContext({
    ...constants, ...protocolConstants(source), Uint8Array, modbus_register_bytes: entry => entry.ram_ptr,
    s_register_table_slave: table, MODBUS_REGISTER_TABLE_COUNT: table.length,
    littleEndian(source, offset, size) {
      assert.ok(offset >= 0 && offset + size <= source.length, "RAM read bounds");
      let value = 0;
      for (let i = 0; i < size; i++) value += source[offset + i] * 2 ** (8 * i);
      return value;
    },
    modbus_port_request_send(data, length) {
      assert.ok(length <= data.length, "Response buffer bounds");
      sent.push(Array.from(data.slice(0, length)));
    }
  });
  for (const [name, args] of [
    ["find_read_entry_at_address", "address, end_address, cursor"],
    ["append_read_entry", "entry, tx_buffer, position"],
    ["calculate_crc", "frame, length"],
    ["modbus_append_crc", "frame, length_without_crc"],
    ["modbus_send_frame", "slave_address, frame, length"],
    ["modbus_send_exception_response", "slave_address, function_code, exception_code"],
    ["read_modbus_registers", "slave_address, start_address, register_count"]
  ]) vm.runInContext(adapt(source, name, args), context);
  return {sent, selected,
    visits() { return lookupVisits; },
    read(address, start, quantity) {
      sent.length = 0; selected.length = 0;
      lookupVisits = 0;
      context.read_modbus_registers(address, start, quantity);
      // The handler now sends its own FC03 exception. Keep select()'s status convention.
      assert.equal(sent.length, address === 0 ? 0 : 1);
      return sent[0]?.[1] === 0x83 ? -1 : 0;
    },
    select(start, quantity) {
      return this.read(1, start, quantity) === 0 ? [...selected] : -1;
    }
  };
}

module.exports = {protocolConstants, constants, definition, readRuntime};

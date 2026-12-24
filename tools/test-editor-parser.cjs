"use strict";
const {mockBindings, joinCExpressions} = require("./c-test-layout.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const core = require("./editor-core.cjs");
const {protocolConstants} = require("./read-test-support.cjs");
const inspection = core.inspectProject(core.sampleProject());
assert.equal(inspection.errors.length, 0);
const generated = core.generateModbusFiles(inspection.validated);
const parser = generated["modbus_slave.c"];

test("generated Doxygen blocks stay attached to the API and protocol constants", () => {
  function commentFor(source, symbol) {
    const blocks = [...source.matchAll(/\/\*\*[^]*?\*\/\s*([^\n]+)/g)];
    const block = blocks.find(match => match[1].includes(symbol));
    assert.ok(block, symbol);
    return block[0];
  }
  const header = generated["modbus_parser.h"];
  assert.match(commentFor(header, "modbus_port_request_send("), /@warning\s/);
  const parse = commentFor(header, "modbus_parse_and_reply(");
  assert.match(parse, /@pre\s/);
  assert.match(parse, /@see\s+MODBUS over Serial Line/);
  assert.match(commentFor(parser, "MODBUS_CRC_INITIAL"), /@see\s+MODBUS over Serial Line/);
  assert.match(commentFor(parser, "is_same_binary_field "), /@note\s/);
});

function definition(name) {
  const match = new RegExp("(?:^|\\n)(?:static\\s+)?(?:void|int16_t|uint16_t|uint32_t|modbus_bool_t)\\s+" + name + " \\([^;{]*\\)\\s*\\{", "m").exec(parser);
  assert.ok(match, "Missing C function: " + name);
  let end = match.index + match[0].length, depth = 1;
  while (depth) {
    if (parser[end] === "{") depth++;
    else if (parser[end] === "}") depth--;
    end++;
  }
  return joinCExpressions(parser.slice(match.index, end));
}

// Execute the emitted algorithms in JS after adapting C declarations/casts.
// C89 syntax and target-specific types are checked separately with Clang.
function expressions(c) {
  return c.replace(/\(void \*\)0/g, "null")
    .replace(/\bMODBUS_FALSE\b/g, "0").replace(/\bMODBUS_TRUE\b/g, "1")
    .replace(/->/g, ".")
    .replace(/\((?:modbus_uint8_t|uint16_t|uint32_t)\)/g, "")
    .replace(/sizeof\(frame\)/g, "frame.length")
    .replace(/\b(0x[\da-f]+|\d+)(?:UL|U)\b/gi, "$1");
}
function jsFunction(name, parameters) {
  return expressions(mockBindings(definition(name))
    .replace(/\bfunction\b/g, "function_code")
    .replace(/^[\s\S]*?\)\s*\{/, "function " + name + "(" + parameters + ") {")
    .replace(/\bmodbus_uint8_t\s+(\w+)\[(\d+)(?:U)?\];/g, "let $1 = new Uint8Array($2);")
    .replace(/const modbus_uint8_t \* const data\s*=/g, "const data =")
    .replace(/&rx_buffer\[(\d+)\]/g, "rx_buffer.subarray($1)")
    .replace(/\(void\)/g, "")
    .replace(/&data\[([^\]]+)\]/g, "pointer(data, $1)")
    .replace(/\b(?:const )?(?:modbus_uint8_t|uint16_t|uint32_t|int16_t|modbus_bool_t)\s+(\w+)(\s*=\s*[^;]+)?;/g, "let $1$2;"));
}

const decoded = definition("decode_entry_after_value");
function numericDecoder(kind) {
  const name = "decode_" + kind.toLowerCase() + "_entry";
  for (const suffix of ["", "_ARRAY"]) {
    const start = decoded.indexOf("case REGISTER_TYPE_" + kind + suffix + ":");
    assert.ok(start >= 0 && decoded.slice(start, decoded.indexOf("break;", start)).includes(name + "("));
  }
  const fn = mockBindings(definition(name));
  const code = fn.slice(fn.indexOf("{") + 1, fn.lastIndexOf("}"))
    .replace("int16_t result = 0;", "").replace("return result;", "")
    .replace(/\b(?:const )?(?:uint16_t|uint32_t|modbus_float32_t) (\w+)(\s*=\s*[^;]+)?;/g, "let $1$2;")
    .replace(/&data\[([^\]]+)\]/g, "pointer(data, $1)")
    .replace(new RegExp("s_modbus_(minimum|maximum)_" + kind.toLowerCase() + "\\[entry->value_index\\]", "g"), "entry.$1_value")
    .replace("(void)memmove((modbus_uint8_t *)&decoded, (const modbus_uint8_t *)&wire_bits, sizeof(decoded));",
      "view.setUint32(0, wire_bits, false); decoded = view.getFloat32(0, false);")
    .replace(/\(void\)memmove\(&after_value\[element_index \* sizeof\((\w+)\)\],\s*\((?:const )?modbus_uint8_t \*\)&\1, sizeof\(\1\)\);/,
      "dst[element_index] = $1;")
    // JavaScript bitwise operators produce signed 32-bit values.
    .replace(/\bvalue = (read_big_endian_32\([^;]+\));/, "value = ($1) >>> 0;");
  return new Function("data", "lower", "upper", "dst", `
    const {MODBUS_BITS_PER_BYTE, MODBUS_REGISTER_SIZE_BYTES, MODBUS_UINT32_SIZE_BYTES} = ${JSON.stringify(protocolConstants(parser))};
    function pointer(data, offset) {
      return new Proxy({}, {get: (_, key) => data[offset + Number(key)]});
    }
    ${jsFunction("read_big_endian_16", "data")}
    ${jsFunction("read_big_endian_32", "data")}
    const entry = {length: dst.length, minimum_value: lower, maximum_value: upper};
    const view = new DataView(new ArrayBuffer(4));
    let result = 0;
    ${expressions(code)}
    return result;
  `);
}
const decodeFloat = numericDecoder("FLOAT");
const bytes = bits => [bits >>> 24, (bits >>> 16) & 255, (bits >>> 8) & 255, bits & 255];
function bits(value) {
  const v = new DataView(new ArrayBuffer(4));
  v.setFloat32(0, value, false);
  return v.getUint32(0, false);
}
function decode(values) {
  return decodeFloat(values.flatMap(bytes), -100, 100, new Float32Array(values.length));
}

test("numeric arrays share bounds and default but keep RAM for every element", () => {
  const project = core.sampleProject();
  project.registers = ["uint16_t", "uint32_t", "float"].map((type, i) =>
    core.draftRow({name: "values_" + i, address: i * 6, type, length: 3,
      min: 1, max: 9, default: 5, access: "RW", nvmOffset: "-"}));
  const result = core.inspectProject(project);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const map = core.generateModbusFiles(result.validated)["modbus_slave.c"];
  for (const row of project.registers) {
    const type = row.type.replace(/_t$/, "");
    const suffix = {uint16: "U", uint32: "UL", float: ".0f"}[type];
    for (const field of ["min", "max", "default", "ram"]) {
      const ram = field === "ram";
      const size = ram ? 3 : 1;
      const values = Array(size).fill(row[ram ? "default" : field] + suffix).join(", ");
      const name = ram ? row.name : field + "_" + row.name;
      const declaration = `static ${ram ? "" : "const "}${row.type === "float" ? "modbus_float32_t" : row.type} s_modbus_${field === "min" || field === "max" ? field + "imum" : field}_${type}[${size}]`;
      assert.ok(map.includes(`${declaration} = {\n    ${values}, /* ${name} */\n};`), declaration);
    }
  }
});

test("numeric writes check both inclusive bounds at every array position", () => {
  for (const [type, Type, low, high, wire] of [
    ["UINT16", Uint16Array, 1, 65534, v => bytes(v).slice(2)],
    ["UINT32", Uint32Array, 1, 0xfffffffe, bytes],
    ["FLOAT", Float32Array, -2.5, 3.25, v => bytes(bits(v))]
  ]) {
    const run = numericDecoder(type);
    const dst = new Type(3);
    const valid = [low, high, low];
    assert.equal(run(valid.flatMap(wire), low, high, dst), 0);
    assert.deepEqual(Array.from(dst), valid);
    for (const invalid of [low - 1, high + 1]) {
      for (let index = 0; index < valid.length; ++index) {
        const values = valid.slice();
        values[index] = invalid;
        assert.equal(run(values.flatMap(wire), low, high, dst), -1, type + " index " + index);
      }
    }
  }
});

test("generated float decoder accepts finite bounds and normal values", () => {
  for (const value of [-100, -1, 0, 1, 100]) assert.equal(decode([bits(value)]), 0);
  assert.equal(decode([-100, 0, 100].map(bits)), 0);
});
test("float writes preserve both signed zeros and the exact bits of finite values", () => {
  const words = [0, 0x80000000, 0x3f800001, 0xc0200000, 0x42c80000];
  const dst = new Float32Array(words.length);
  assert.equal(decodeFloat(words.flatMap(bytes), -100, 100, dst), 0);
  assert.deepEqual(Array.from(dst, bits), words);
});

test("generated float decoder rejects positive, negative and signaling NaN encodings", () => {
  for (const value of [0x7fc00000, 0xffc00000, 0x7f800001, 0xff800001, 0x7fffffff]) {
    assert.equal(decode([value]), -1, value.toString(16));
  }
});
test("generated float-array decoder rejects NaN and both infinities in every element position", () => {
  for (let i = 0; i < 3; i++) {
    for (const invalid of [0x7fc00000, bits(Infinity), bits(-Infinity)]) {
      const values = [bits(-1), bits(0), bits(1)];
      values[i] = invalid;
      assert.equal(decode(values), -1);
    }
  }
});
test("generated float decoder retains range and infinity rejection", () => {
  for (const value of [-101, 101, -Infinity, Infinity]) assert.equal(decode([bits(value)]), -1);
});

const sent = [];
const echo = vm.runInNewContext(
  jsFunction("calculate_crc", "frame, length") + "\n" +
  jsFunction("modbus_append_crc", "frame, length_without_crc") + "\n" +
  jsFunction("modbus_send_frame", "slave_address, frame, length") + "\n" +
  jsFunction("modbus_send_echo_response", "slave_address, rx_buffer, length") +
  "\n({append: modbus_append_crc, reply: modbus_send_echo_response});",
  {...protocolConstants(parser), Uint8Array, MODBUS_MINIMUM_FRAME_LENGTH: 8, modbus_port_request_send(frame, length) { sent.push(Array.from(frame.slice(0, length))); }});
function frame(length, addr = 1) {
  const data = Uint8Array.from({length}, (_, i) => i & 255);
  data.set([addr, 8, 0, 0]);
  assert.equal(echo.append(data, length - 2), length);
  return data;
}
test("emitted CRC helper matches the known Modbus CRC check vector", () => {
  const data = new Uint8Array(11);
  data.set(Buffer.from("123456789"));
  assert.equal(echo.append(data, 9), 11);
  assert.deepEqual(Array.from(data.slice(9)), [0x37, 0x4b]);
});
test("echo and string loops use the sizes of the fields they traverse", () => {
  const sizes = protocolConstants(parser);
  assert.equal(sizes.MODBUS_ADDRESS_SIZE_BYTES, 1);
  assert.equal(sizes.MODBUS_CRC_SIZE_BYTES, 2);
  const reply = definition("modbus_send_echo_response");
  assert.match(reply, /if \(b_is_valid != MODBUS_FALSE\)\s*\{[^{}]*const uint16_t length_without_crc = \(uint16_t\)\(length - MODBUS_CRC_SIZE_BYTES\);/);
  assert.match(reply, /for \(byte_index = MODBUS_ADDRESS_SIZE_BYTES;\s+byte_index < length_without_crc;\s+\+\+byte_index\)/);
  assert.match(reply, /modbus_append_crc\(frame, length_without_crc\)/);
  assert.match(definition("append_read_entry"),
    /for \(element_index = 0U;\s+element_index < p_entry->length;\s+element_index = \(uint16_t\)\(element_index \+ MODBUS_REGISTER_SIZE_BYTES\)\)/);
});

test("diagnostic echo preserves frame length and data including at buffer boundaries", () => {
  for (const length of [8, 9, 12, 254, 255, 256]) {
    sent.length = 0;
    const data = frame(length);
    echo.reply(data[0], data, length);
    assert.deepEqual(sent, [Array.from(data)]);
  }
});
test("diagnostic echo recalculates CRC when the response slave address changes", () => {
  sent.length = 0;
  const input = frame(8), expected = input.slice();
  expected[0] = 7;
  echo.append(expected, expected.length - 2);
  echo.reply(7, input, input.length);
  assert.deepEqual(sent, [Array.from(expected)]);
  assert.equal(input[0], 1);
});
test("diagnostic echo stays silent for broadcast address 0", () => {
  sent.length = 0;
  const data = frame(8, 0);
  echo.reply(0, data, data.length);
  assert.deepEqual(sent, []);
});
test("diagnostic echo rejects null, short and oversized frames", () => {
  sent.length = 0;
  echo.reply(1, null, 8);
  for (let length = 0; length < 8; length++) echo.reply(1, new Uint8Array(length), length);
  echo.reply(1, new Uint8Array(257), 257);
  assert.deepEqual(sent, []);
});

const parseDefinition = mockBindings(definition("modbus_parse_and_reply"));
const maxFrameLength = /^#define MODBUS_MAXIMUM_FRAME_LENGTH\s+\((\d+)U\)$/m.exec(parser);
assert.ok(maxFrameLength, "Missing private parser frame limit");
assert.equal(Number(maxFrameLength[1]), 256);
assert.doesNotMatch(core.generateModbusFiles(inspection.validated)["modbus_parser.h"], /MODBUS_MAXIMUM_FRAME_LENGTH/);
const validationPrefix = expressions(parseDefinition.slice(
  parseDefinition.indexOf("{") + 1, parseDefinition.indexOf("if (b_is_frame_valid != MODBUS_FALSE)")))
  .replace(/\bfunction\b/g, "function_code")
  .replace(/const modbus_uint8_t\s*\*data\s*=\s*null;/g, "let data = null;")
  .replace(/\b(?:modbus_uint8_t|uint16_t|uint32_t|int16_t|modbus_bool_t)\s+(\w+)(\s*=\s*[^;]+)?;/g, "let $1$2;");
// Return the internal b_is_frame_valid flag from the validation prefix.
function addressGate(accept, crcResult = 1) {
  const calls = {addresses: [], crc: 0, exceptions: []};
  const events = [];
  const parse = new Function("rx_buffer", "length", "modbus_user_accept_slave_address",
    "modbus_validate_crc", "modbus_send_exception_response",
    "MODBUS_MINIMUM_FRAME_LENGTH", "MODBUS_MAXIMUM_FRAME_LENGTH", "MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE",
    validationPrefix + "\nreturn b_is_frame_valid;");
  return {
    calls,
    events,
    parse(data, length) {
      return parse(data, length,
        address => { calls.addresses.push(address); events.push(["address", address]); return accept(address); },
        (_data, length) => { calls.crc++; events.push(["crc", length]); return crcResult; },
        (...args) => { calls.exceptions.push(args); events.push(["exception", ...args]); }, 8, Number(maxFrameLength[1]), 3);
    }
  };
}

test("parser rejects null, short and oversized frames before reading data or calling the address hook", () => {
  const gate = addressGate(() => 1);
  for (const length of [0, 7, 8, 256, 257]) assert.equal(gate.parse(null, length), 0);
  for (let n = 0; n < 8; n++) gate.parse(new Uint8Array(n), n);
  const unreadable = new Proxy({}, {get() { throw Error("Rejected input must not be read"); }});
  for (const length of [7, 257, 65535]) assert.equal(gate.parse(unreadable, length), 0);
  assert.deepEqual(gate.calls, {addresses: [], crc: 0, exceptions: []});
  assert.deepEqual(gate.events, []);
});

test("parser accepts lengths 8 and 256 with the address hook preceding CRC", () => {
  for (const length of [8, 256]) {
    const gate = addressGate(() => 1);
    assert.equal(gate.parse(frame(length, 7), length), 1);
    assert.deepEqual(gate.calls, {addresses: [7], crc: 1, exceptions: []});
    assert.deepEqual(gate.events, [["address", 7], ["crc", length]]);
  }
});

test("rejected addresses stop before CRC validation and exception responses", () => {
  const gate = addressGate(address => address === 1 ? 1 : 0, 0);
  for (const address of [0, 2, 241, 255]) {
    const data = frame(8, address), before = data.slice();
    assert.equal(gate.parse(data, data.length), 0);
    assert.deepEqual(data, before);
  }
  assert.deepEqual(gate.calls, {addresses: [0, 2, 241, 255], crc: 0, exceptions: []});
  assert.deepEqual(gate.events, [0, 2, 241, 255].map(address => ["address", address]));
});

test("accepted addresses use the hook once; CRC errors are discarded without a response", () => {
  const gate = addressGate(() => 255);
  assert.equal(gate.parse(frame(8, 7), 8), 1);
  assert.deepEqual(gate.calls, {addresses: [7], crc: 1, exceptions: []});
  for (const length of [8, 256]) {
    const invalid = addressGate(() => 1, 0);
    assert.equal(invalid.parse(frame(length, 7), length), 0);
    assert.deepEqual(invalid.calls, {addresses: [7], crc: 1, exceptions: []});
    assert.deepEqual(invalid.events, [["address", 7], ["crc", length]]);
  }
});

test("address policy changes take effect on the next request without registration", () => {
  let currentAddress = 1;
  const gate = addressGate(address => address === currentAddress ? 1 : 0);
  assert.equal(gate.parse(frame(8, 1), 8), 1);
  currentAddress = 2;
  assert.equal(gate.parse(frame(8, 1), 8), 0);
  assert.equal(gate.parse(frame(8, 2), 8), 1);
  assert.deepEqual(gate.calls, {addresses: [1, 1, 2], crc: 2, exceptions: []});
});


// Execute the emitted parser and its real CRC/ACK/exception routines together.
// Read/write handlers are boundary mocks: a rejected format must never reach RAM
// application, user validation, NVM dirty handling or update notifications.
const parserConstants = Object.fromEntries([...parser.matchAll(
  /^#define\s+(\w+)\s+\((0x[\da-f]+|\d+)(?:UL|U)\)/gmi
)].map(match => [match[1], Number(match[2])]));
function parserFixture(writeResult = 0) {
  const calls = {writes: [], notifications: [], sent: [], order: [], addresses: []};
  const reads = [];
  const functions = [
    ["process_read_request", "slave_address, rx_buffer, length"],
    ["process_single_write_request", "slave_address, rx_buffer, length"],
    ["apply_multiple_write", "slave_address, start_address, register_count, data"],
    ["process_multiple_write_request", "slave_address, rx_buffer, length"],
    ["calculate_crc", "frame, length"],
    ["modbus_parse_and_reply", "rx_buffer, length"],
    ["modbus_validate_crc", "frame, length"],
    ["modbus_append_crc", "frame, length_without_crc"],
    ["modbus_send_frame", "slave_address, frame, length"],
    ["modbus_send_write_multiple_ack", "slave_address, start_address, register_count"],
    ["modbus_send_write_single_ack", "slave_address, address, value"],
    ["modbus_send_exception_response", "slave_address, function_code, exception_code"]
  ];
  const port = vm.runInNewContext(
    functions.map(([name, args]) => jsFunction(name, args)).join("\n") +
    "\n({parse: modbus_parse_and_reply});", {
      ...parserConstants, Uint8Array,
      read_modbus_registers(address, start, quantity) {
        reads.push({address, start, quantity});
      },
      modbus_user_accept_slave_address(address) {
        calls.addresses.push(address);
        return address === 0 || address === 1 ? 1 : 0;
      },
      write_multiple_modbus_registers(start, quantity, data) {
        calls.writes.push({start, quantity, data: Array.from(data.slice(0, quantity * 2))});
        calls.order.push("write");
        return writeResult;
      },
      modbus_register_update_notify_master_write(start, quantity) {
        calls.notifications.push([start, quantity]);
        calls.order.push("notify");
      },
      modbus_port_request_send(data, length) {
        calls.sent.push(Array.from(data.slice(0, length)));
        calls.order.push("send");
      }
    });
  return {calls, reads, parse: (data, length = data === null ? 0 : data.length) => port.parse(data, length)};
}
function writeRequest(quantity, {address = 1, byteCount = quantity * 2,
    payloadLength = quantity * 2} = {}) {
  const data = new Uint8Array(9 + payloadLength);
  data.set([address, 0x10, 0, 16, quantity >>> 8, quantity & 255, byteCount]);
  for (let i = 0; i < payloadLength; i++) data[7 + i] = (i + 17) & 255;
  echo.append(data, data.length - 2);
  return data;
}
function assertFormatRejected(data) {
  const f = parserFixture();
  f.parse(data);
  assert.deepEqual(f.calls.writes, []);
  assert.deepEqual(f.calls.notifications, []);
  const expected = new Uint8Array([1, 0x90, 3, 0, 0]);
  echo.append(expected, 3);
  assert.deepEqual(f.calls.sent, [Array.from(expected)]);
}

test("0x10 accepts 1, 2 and 123 registers with an exact request length", () => {
  for (const quantity of [1, 2, 123]) {
    const f = parserFixture(), data = writeRequest(quantity), before = data.slice();
    f.parse(data);
    assert.deepEqual(f.calls.writes, [{start: 16, quantity,
      data: Array.from(data.slice(7, -2))}]);
    assert.deepEqual(f.calls.notifications, [[16, quantity]]);
    const expected = new Uint8Array([1, 0x10, 0, 16, quantity >>> 8, quantity & 255, 0, 0]);
    echo.append(expected, 6);
    assert.deepEqual(f.calls.sent, [Array.from(expected)]);
    assert.deepEqual(f.calls.order, ["write", "send", "notify"]);
    assert.deepEqual(data, before);
  }
});

test("0x10 rejects zero and out-of-range counts before the write handler", () => {
  for (const quantity of [0, 124, 125, 126, 127, 65535]) {
    assertFormatRejected(writeRequest(quantity, {payloadLength: 0}));
  }
});

test("0x10 rejects byte counts that disagree with the register count", () => {
  for (const quantity of [1, 123]) {
    for (const byteCount of [0, quantity * 2 - 1, quantity * 2 + 1, 255]) {
      assertFormatRejected(writeRequest(quantity, {byteCount}));
    }
  }
});

test("0x10 rejects truncated and trailing data even with a valid CRC", () => {
  for (const payloadLength of [0, 1, 2, 3, 5, 6]) {
    assertFormatRejected(writeRequest(2, {payloadLength}));
  }
  const noByteCount = new Uint8Array([1, 0x10, 0, 16, 0, 1, 0, 0]);
  echo.append(noByteCount, 6);
  assertFormatRejected(noByteCount);
});

test("0x10 rejects a 256-byte request with one trailing byte at the count limit", () => {
  const data = writeRequest(123, {payloadLength: 247});
  assert.equal(data.length, 256);
  assertFormatRejected(data);
});

test("0x10 retains silent discard for oversized frames and corrupt CRCs", () => {
  for (const quantity of [123, 124]) {
    const f = parserFixture(), data = writeRequest(quantity, {payloadLength: 248});
    assert.equal(data.length, 257);
    f.parse(data);
    assert.deepEqual(f.calls, {writes: [], notifications: [], sent: [], order: [], addresses: []});
  }
  const f = parserFixture(), data = writeRequest(2, {payloadLength: 5});
  data[data.length - 1] ^= 1;
  f.parse(data);
  assert.deepEqual(f.calls.writes, []);
  assert.deepEqual(f.calls.notifications, []);
  assert.deepEqual(f.calls.sent, []);
});

test("0x10 broadcast applies valid writes silently and rejects invalid formats silently", () => {
  const f = parserFixture(), data = writeRequest(1, {address: 0});
  f.parse(data);
  assert.equal(f.calls.writes.length, 1);
  assert.deepEqual(f.calls.notifications, [[16, 1]]);
  assert.deepEqual(f.calls.sent, []);
  assert.deepEqual(f.calls.order, ["write", "notify"]);
  for (const invalid of [writeRequest(1, {address: 0, payloadLength: 3}),
      writeRequest(0, {address: 0, payloadLength: 0})]) {
    const rejected = parserFixture();
    rejected.parse(invalid);
    assert.deepEqual(rejected.calls.writes, []);
    assert.deepEqual(rejected.calls.notifications, []);
    assert.deepEqual(rejected.calls.sent, []);
  }
});

test("0x10 retains write-handler errors after the format checks", () => {
  const f = parserFixture(6);
  f.parse(writeRequest(1));
  assert.equal(f.calls.writes.length, 1);
  assert.deepEqual(f.calls.notifications, []);
  assert.deepEqual(f.calls.sent[0].slice(0, 3), [1, 0x90, 6]);
});


function fixedRequest(functionCode, {address = 1, start = 16, value = 1, length = 8} = {}) {
  const data = new Uint8Array(length);
  const header = [address, functionCode, start >>> 8, start & 255, value >>> 8, value & 255];
  data.set(header.slice(0, Math.max(0, length - 2)));
  if (length >= 2) echo.append(data, length - 2);
  return data;
}
function assertFixedRejected(data) {
  const f = parserFixture(), before = data.slice();
  f.parse(data);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.calls.writes, []);
  assert.deepEqual(f.calls.notifications, []);
  const expected = new Uint8Array([1, data[1] | 0x80, 3, 0, 0]);
  echo.append(expected, 3);
  assert.deepEqual(f.calls.sent, [Array.from(expected)]);
  assert.deepEqual(data, before);
}

for (const functionCode of [0x03, 0x06]) {
  const label = "0x" + functionCode.toString(16).padStart(2, "0");
  test(label + " rejects trailing bytes with a valid CRC before any read or write", () => {
    for (const length of [9, 10, 255, 256]) {
      assertFixedRejected(fixedRequest(functionCode, {length}));
    }
  });
  test(label + " retains silent discard for null, short and oversized requests", () => {
    for (const length of [0, 1, 7, 257]) {
      const f = parserFixture();
      f.parse(fixedRequest(functionCode, {length}));
      assert.deepEqual(f.reads, []);
      assert.deepEqual(f.calls, {writes: [], notifications: [], sent: [], order: [], addresses: []});
    }
    const f = parserFixture();
    f.parse(null, 8);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.calls, {writes: [], notifications: [], sent: [], order: [], addresses: []});
  });
  test(label + " discards invalid CRCs before fixed-length checks", () => {
    for (const length of [8, 9, 256]) {
      const f = parserFixture(), data = fixedRequest(functionCode, {length});
      data[data.length - 1] ^= 1;
      f.parse(data);
      assert.deepEqual(f.reads, []);
      assert.deepEqual(f.calls, {writes: [], notifications: [], sent: [], order: [], addresses: [1]});
    }
  });
  test(label + " rejects malformed broadcasts silently before the handlers", () => {
    for (const length of [9, 256]) {
      const f = parserFixture();
      f.parse(fixedRequest(functionCode, {address: 0, length}));
      assert.deepEqual(f.reads, []);
      assert.deepEqual(f.calls, {writes: [], notifications: [], sent: [], order: [], addresses: [0]});
    }
  });
  test(label + " retains address-policy rejection before format errors", () => {
    const f = parserFixture();
    f.parse(fixedRequest(functionCode, {address: 2, length: 9}));
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.calls, {writes: [], notifications: [], sent: [], order: [], addresses: [2]});
  });
}

test("0x03 dispatches exact requests and retains count limits", () => {
  for (const quantity of [1, 125]) {
    const f = parserFixture(), data = fixedRequest(3, {value: quantity}), before = data.slice();
    f.parse(data);
    assert.deepEqual(f.reads, [{address: 1, start: 16, quantity}]);
    assert.deepEqual(f.calls.writes, []);
    assert.deepEqual(f.calls.notifications, []);
    assert.deepEqual(data, before);
  }
  for (const quantity of [0, 126, 65535]) assertFixedRejected(fixedRequest(3, {value: quantity}));
});

test("0x06 writes exact requests and emits an eight-byte ACK before notification", () => {
  for (const value of [0, 0x1234, 0xffff]) {
    const f = parserFixture(), data = fixedRequest(6, {start: 0x1234, value}), before = data.slice();
    f.parse(data);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.calls.writes, [{start: 0x1234, quantity: 1, data: [value >>> 8, value & 255]}]);
    assert.deepEqual(f.calls.notifications, [[0x1234, 1]]);
    assert.deepEqual(f.calls.sent, [Array.from(data)]);
    assert.deepEqual(f.calls.order, ["write", "send", "notify"]);
    assert.deepEqual(data, before);
  }
});

test("0x06 retains silent application and notification for valid broadcasts", () => {
  const f = parserFixture();
  f.parse(fixedRequest(6, {address: 0, value: 0x1234}));
  assert.deepEqual(f.calls.writes, [{start: 16, quantity: 1, data: [0x12, 0x34]}]);
  assert.deepEqual(f.calls.notifications, [[16, 1]]);
  assert.deepEqual(f.calls.sent, []);
  assert.deepEqual(f.calls.order, ["write", "notify"]);
});

test("0x03 delegates its response and 0x06 retains handler errors after valid requests", () => {
  const read = parserFixture();
  read.parse(fixedRequest(3));
  assert.deepEqual(read.reads, [{address: 1, start: 16, quantity: 1}]);
  assert.deepEqual(read.calls.sent, []); // The mocked read handler owns the response.
  const write = parserFixture(6);
  write.parse(fixedRequest(6));
  assert.equal(write.calls.writes.length, 1);
  assert.deepEqual(write.calls.notifications, []);
  assert.deepEqual(write.calls.sent[0].slice(0, 3), [1, 0x86, 6]);
});

test("decode stops on the first invalid float without touching later elements", () => {
  const dst = new Float32Array([42, 42, 42]);
  const data = [bits(3), bits(101), bits(7)].flatMap(bytes);
  const guarded = new Proxy(data, {get(values, key) {
    if (Number(key) >= 8) throw Error("Unexpected read after failure");
    return values[key];
  }});
  assert.equal(decodeFloat(guarded, -100, 100, dst), -1);
  assert.deepEqual([...dst], [3, 42, 42]);
});

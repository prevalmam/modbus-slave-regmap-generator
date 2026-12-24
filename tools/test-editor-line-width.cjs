"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {formatGeneratedC, sampleProject, inspectProject, generateModbusFiles} = require("./editor-core.cjs");

test("1.2.a counts indentation, accepts 80 columns and wraps only the long call", () => {
  const atLimit = "    fn(" + "x".repeat(68) + ", y);";
  assert.equal(atLimit.length, 80);
  const over = atLimit.replace("fn(", "fns(");
  assert.equal(formatGeneratedC(atLimit + "\n" + over + "\n"),
    atLimit + "\n    fns(\n        " + "x".repeat(68) + ",\n        y);\n");
});

test("1.2.a wraps a long for header between clauses before splitting assignments", () => {
  const indent = " ".repeat(16);
  const clauses = ["for (j = 0U;", "j < entry->length;", "j = (uint16_t)(j + MODBUS_REGISTER_SIZE_BYTES))"];
  const wrapped = indent + clauses.join("\n" + indent + "    ");
  assert.equal(formatGeneratedC(indent + clauses.join(" ")), wrapped);
  assert.equal(formatGeneratedC(wrapped), wrapped);
});

test("1.2.a wraps first at the assignment and then at nested calls", () => {
  assert.equal(formatGeneratedC(
    "    result = normalize_user_write_result(modbus_user_group_validate_communication_limit_bounds(&validation_copy));"),
    ["    result", "        = normalize_user_write_result(",
      "            modbus_user_group_validate_communication_limit_bounds(",
      "                &validation_copy));"].join("\n"));
  assert.equal(formatGeneratedC(
    "    if (register_slave_set_uint16(MODBUS_INDEX_COMMUNICATION_PERIODIC_TRANSMISSION_ENABLE, raw) != 0)"),
    ["    if (register_slave_set_uint16(", "        MODBUS_INDEX_COMMUNICATION_PERIODIC_TRANSMISSION_ENABLE,",
      "        raw) != 0)"].join("\n"));
});

test("1.2.a keeps operators with the next operand, including pre-wrapped conditions", () => {
  const a = "start_value_with_a_long_identifier", b = "center_value_with_a_long_identifier";
  const c = "last_value_with_a_long_identifier";
  assert.equal(formatGeneratedC("    result = " + a + " + " + b + " + " + c + ";"),
    ["    result", "        = " + a, "        + " + b, "        + " + c + ";"].join("\n"));
  assert.equal(formatGeneratedC("    if ((" + a + " != 0U) &&\n        (" + b + " != 0U))"),
    "    if ((" + a + " != 0U)\n        && (" + b + " != 0U))");
});

test("1.2.a retains the cast and long mask together, wrapping adjacent expressions independently", () => {
  const mask = "MODBUS_COMMUNICATION_DIAGNOSTICS_RECEIVE_BUFFER_OVERFLOW_MASK";
  const call = "    copy(" + mask + ", current_value);";
  const text = "    result = (uint32_t)(get_CommunicationDiagnostics() & (uint32_t)~" + mask + ");\n" + call;
  const expected = ["    result", "        = (uint32_t)(get_CommunicationDiagnostics()",
    "            & (uint32_t)~" + mask + ");", "    copy(", "        " + mask + ",", "        current_value);"];
  assert.ok(expected[2].length > 80);
  assert.equal(formatGeneratedC(text), expected.join("\n"));
});

test("1.2.a preserves continued macros, then resumes formatting at the next line", () => {
  const macro = ["#define MODBUS_USED_SAMPLE_BITS \\", "    (MODBUS_COMMUNICATION_DIAGNOSTICS_RUNNING_MASK | \\",
    "     MODBUS_COMMUNICATION_DIAGNOSTICS_WAIT_MASK | \\", "     MODBUS_COMMUNICATION_DIAGNOSTICS_READY_MASK)"].join("\n");
  const fn = "int16_t modbus_from_register_operation_request(uint16_t raw, modbus_operation_request_t *out_value);";
  assert.equal(formatGeneratedC(macro + "\n" + fn), macro +
    "\nint16_t modbus_from_register_operation_request(\n    uint16_t raw,\n    modbus_operation_request_t *out_value);");
});

test("3.1.j inserts one space only in definitions, keeping prototypes and calls tight", () => {
  const files = generateModbusFiles(inspectProject(sampleProject()).validated);
  const source = files["modbus_slave.c"];
  assert.match(files["modbus_reg_nvm_slave.h"], /^void modbus_register_nvm_mark_pending\(void\);$/m);
  assert.match(source, /^void modbus_register_nvm_mark_pending \(void\)\n\{$/m);
  assert.match(source, /^ +modbus_register_nvm_mark_pending\(\);$/m);
  assert.doesNotMatch(source, /^ +modbus_register_nvm_mark_pending +\(/m);

  const signature = "static uint16_t normalize(const uint16_t value)";
  const input = [signature + ";", signature, "{", "    return value;", "}",
    "void save(void)", "{", "    store(normalize(3U));", "}"].join("\n");
  const expected = [signature + ";", "static uint16_t normalize (const uint16_t value)",
    "{", "    return value;", "}", "void save (void)", "{", "    store(normalize(3U));", "}"].join("\n");
  assert.equal(formatGeneratedC(input), expected);
  assert.equal(formatGeneratedC(expected), expected);
});

test("3.1.j counts the definition space before wrapping a signature at 80 columns", () => {
  const type = "static uint16_t ", parameter = "const uint16_t value";
  const name = "f".repeat(80 - type.length - parameter.length - 2);
  const signature = type + name + "(" + parameter + ")";
  const body = "\n{\n    return value;\n}";
  assert.equal(signature.length, 80);
  const wrapped = type + name + " (\n    " + parameter + ")" + body;
  assert.equal(formatGeneratedC(signature + body), wrapped);
  assert.equal(formatGeneratedC(wrapped), wrapped);
});

test("3.2.a aligns pointer and array names and pads only initialized declarations to the equals column", () => {
  const lines = [
    "    uint16_t * ptr = &value;",
    "    uint16_t items[4] = { 0U };",
    "    const uint32_t * uninitialized;",
    "    uint16_t * const output = &value;"
  ];
  const expected = [
    "    uint16_t *       ptr      = &value;",
    "    uint16_t         items[4] = { 0U };",
    "    const uint32_t * uninitialized;",
    "    uint16_t * const output   = &value;"
  ].join("\n");
  assert.equal(formatGeneratedC(lines.join("\n")), expected);
  assert.equal(formatGeneratedC(expected), expected);
});

test("3.2.b aligns members independently in each structure and union", () => {
  for (const kind of ["struct", "union"]) {
    const input = ["typedef " + kind, "{", "    uint16_t count;", "    const char * data;",
      "    uint32_t sizes[4];", "} sample_t;"].join("\n");
    const expected = ["typedef " + kind, "{", "    uint16_t     count;", "    const char * data;",
      "    uint32_t     sizes[4];", "} sample_t;"].join("\n");
    assert.equal(formatGeneratedC(input), expected);
    assert.equal(formatGeneratedC(expected), expected);
  }
});

test("3.2.a and 3.2.b stop at blank lines, comments, statements, multiline declarations and depth changes", () => {
  for (const separator of ["", "    /* separate group */", "    /*\n    uint16_t x;\n    */",
    "    run();", "    i = 1U;", "    uint16_t values[2] = {\n        1U, 2U\n    };",
    "    uint16_t n; /* counter */", "        uint16_t nested;"]) {
    const text = ["    uint16_t first;", separator, "    const uint32_t * last;"].join("\n");
    assert.equal(formatGeneratedC(text), text, separator);
  }
});

test("3.2.a splits before an extra column would overflow either an earlier or incoming declaration", () => {
  const value = "v".repeat(80 - "uint16_t abcde = ;".length);
  const short = "uint16_t a = " + value + ";";
  const aligned = "uint16_t a     = " + value + ";";
  const middle = "uint16_t abcde = 1U;";
  const longer = "uint16_t abcdef = 2U;";
  assert.equal(aligned.length, 80);
  for (const [input, expected] of [
    [[short, middle, longer, "uint16_t b = 3U;"], [aligned, middle, longer, "uint16_t b      = 3U;"]],
    [[longer, short, middle], [longer, aligned, middle]]
  ]) {
    assert.equal(formatGeneratedC(input.join("\n")), expected.join("\n"));
    assert.equal(formatGeneratedC(expected.join("\n")), expected.join("\n"));
  }
});

test("3.1.b and 3.2.c align the start of each operator, including after labels", () => {
  const lines = ["case RUN:", "    *cursor=   next;", "    p->slot[i] += step;", "    count   >>=  1U;",
    "break;", "default:", "    state.a   &= mask;", "    b = 1;", "break;", "single  =  value;"];
  const formatted = ["case RUN:", "    *cursor    = next;", "    p->slot[i] += step;", "    count      >>= 1U;",
    "break;", "default:", "    state.a &= mask;", "    b       = 1;", "break;", "single = value;"].join("\n");
  assert.equal(formatGeneratedC(lines.join("\n")), formatted);
  assert.equal(formatGeneratedC(formatted), formatted);
});

test("3.2.c ends runs at declarations, other statements, comments and changes of depth", () => {
  for (const separator of ["", "    /* explanation */", "    /*\n    x = 1;\n    longer = 2;\n    */",
    "    const uint16_t initial = 0U;", "    run();", "    ++i;", "        other = 2;",
    "    x = 3; /* note */", "    if (x == y)", "    x", "        = very_long_expression();"]) {
    const lines = ["    a = 1;", separator, "    longer = 2;"].join("\n");
    assert.equal(formatGeneratedC(lines), lines, separator);
  }
});

test("3.2.c starts a new run if padding would overflow an earlier or incoming line", () => {
  const value = "v".repeat(71);
  const expected = ["a     = " + value + ";", "abcde = 1;", "abcdef += 2;", "b      <<= 1;"];
  assert.equal(expected[0].length, 80);
  const input = ["a = " + value + ";", "abcde = 1;", "abcdef += 2;", "b <<= 1;"];
  assert.equal(formatGeneratedC(input.join("\n")), expected.join("\n"));
  const reversed = ["abcdef = 1;", "a = " + value + ";", "bc = 2;"].join("\n");
  assert.equal(formatGeneratedC(reversed), reversed.replace("a = ", "a  = "));
  assert.equal(formatGeneratedC(expected.join("\n")), expected.join("\n"));
});

test("1.2.a generated sample wraps data and comments, and formatting is stable", () => {
  const files = generateModbusFiles(inspectProject(sampleProject()).validated);
  const source = files["modbus_slave.c"];
  assert.match(source, /p_frame\[length_without_crc\] {6}= [^\n]+;\n    p_frame\[length_without_crc \+ 1U\] = /);
  assert.match(source, /\/\* device_name \*\/\n    0x4D, 0x4F,/);
  assert.match(source, /\/\* 0x03: Read Holding Registers \*\/\n +case MODBUS_FUNCTION_READ_HOLDING_REGISTERS:/);
  for (const [file, text] of Object.entries(files)) {
    assert.equal(formatGeneratedC(text), text, file);
    for (const line of text.split("\n")) {
      if (line.length > 80) assert.match(line, /^#define |^ +[&|] (?:\(uint32_t\)~)?[A-Z0-9_]+\);$/, file + ": " + line);
    }
  }
});

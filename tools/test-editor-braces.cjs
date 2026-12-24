"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {draftRow, formatGeneratedC, sampleProject, inspectProject, generateModbusFiles} = require("./editor-core.cjs");

function generate(persistent, partialBits = false) {
  const project = sampleProject();
  if (partialBits) for (const def of project.bitsetDefs) def.bits.pop();
  if (!persistent) for (const entry of project.registers) entry.nvmOffset = "-";
  const {validated, errors} = inspectProject(project);
  assert.ok(validated, JSON.stringify(errors));
  return generateModbusFiles(validated);
}

test("1.3.a generated controls have a block even for a single action, with else if chains intact", () => {
  const source = generate(true)["modbus_slave.c"];
  assert.ok(source.includes(`    if ((void *)0 == p_destination)
    {
        result = MODBUS_NVM_CAPTURE_INVALID_ARGUMENT;
    }
    else if (capacity < (uint16_t)NVM_TOTAL_SIZE)
    {`));
  assert.ok(source.includes(`    }
    else
    {
        uint16_t      register_table_index;`));
  assert.ok(source.includes(`        for (register_table_index = 0U;
            register_table_index < MODBUS_REGISTER_TABLE_COUNT;
            ++register_table_index)
        {
            if (nvm_restore_entry(
                register_table_index,
                p_source) != MODBUS_FALSE)
            {
                b_is_repaired = MODBUS_TRUE;
            }
        }`));
  assert.match(source, /        switch \(p_entry->type\)\n        \{/);
  assert.match(source, /        while \(\(b_is_valid != MODBUS_FALSE\)\n            && \(element_index < p_entry->length\)\)\n        \{/);
});

test("1.3.b generated function and type braces use aligned lines, including nonpersistent profiles", () => {
  for (const persistent of [false, true]) {
    const files = generate(persistent);
    assert.match(files["modbus_reg_nvm_slave.h"], /typedef enum\n\{\n[^{}]+\n\} modbus_reset_result_t;/);
    assert.match(files["modbus_reg_map_slave_internal.h"], /typedef struct\n\{\n[^{}]+\n\} register_table_entry_t;/);
    assert.match(files["modbus_slave.c"], /void modbus_register_load_defaults \(void\)\n\{\n[^{}]+\n    \{\n[^{}]+\n    \}\n\}/);
    // A row of data is an initializer, not a control or definition body.
    assert.match(files["modbus_slave.c"], /\{ 2U, MODBUS_OPERATION_REQUEST_STOP \}/);
    for (const [name, text] of Object.entries(files)) {
      assert.doesNotMatch(text, /(?:\)|\belse|\bdo|\benum|\bstruct) +\{|\} +(?:else|while)\b/, name);
    }
  }
});

test("3.3.a keeps statements on separate lines, including loop bodies", () => {
  for (const persistent of [false, true]) {
    const source = generate(persistent)["modbus_slave.c"];
    const code = source.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
      token => token.replace(/[^\n]/g, " "));
    for (const line of code.split("\n")) {
      if (/^ *for \(/.test(line)) {
        assert.ok((line.match(/;/g) || []).length <= 2, line);
      } else {
        assert.doesNotMatch(line, /;.*\S/, line);
      }
    }
  }
});

test("3.3.b separates declarations, control blocks and statements while keeping attached comments", () => {
  const expected = `void run (void)
{
    uint16_t i;
    uint16_t limit;

    /* Fetch the limit. */
    limit = read_limit();

    /* Process the entries. */
    /* Stop after the last one. */
    for (i = 0U; i < limit; ++i)
    {
        if (ready(i))
        {
            consume(i);
        }
        else if (busy(i))
        {
            defer(i);
        }
        else
        {
            /* @no_action */
        }
    }

    while (pending())
    {
        drain();
    }

    finish();
}`;
  const compact = expected.replace(/\n\n/g, "\n");
  assert.equal(formatGeneratedC(compact), expected);
  assert.equal(formatGeneratedC(expected.replace(/\n\n/g, "\n\n\n")), expected);
  assert.equal(formatGeneratedC(expected), expected);
});

test("3.3.b keeps switch labels next to their first block and leaves no gap before closing braces", () => {
  const expected = `void dispatch (void)
{
    prepare();

    switch (state)
    {
        case READY:
            if (enabled())
            {
                send();
            }

        break;
        default:
            /* @no_action */
        break;
    }

    finish();
}`;
  assert.equal(formatGeneratedC(expected.replace(/\n\n/g, "\n")), expected);
});

test("3.3.b preserves a cast rationale directly before its generated statement", () => {
  const source = generate(true)["modbus_slave.c"];
  assert.match(source, /    modbus_bool_t b_is_valid = MODBUS_FALSE;\n\n    \/\* cast: [^\n]+ \*\/\n    if \(/);
  assert.match(source, /        b_is_valid = MODBUS_TRUE;\n\n        while \(/);
  assert.match(source, /        \}\n\n        \+\+register_table_index;\n    \}\n\n    return b_is_ready;/);
});

test("3.3.c ends every generated C source and header with one separated marker and a single LF", () => {
  for (const persistent of [false, true]) {
    for (const [name, source] of Object.entries(generate(persistent))) {
      if (!/\.[ch]$/.test(name)) continue;
      assert.match(source, /\S\n\n\/\* End of file \*\/\n$/, name);
      assert.equal(source.split("/* End of file */").length, 2, name);
    }
  }
});

test("3.4.a indents non-comment C and header lines in four-space steps", () => {
  // Leaving one bit undefined in both widths emits continued mask macros.
  const partial = generate(true, true);
  assert.equal(partial["modbus_slave.c"].match(/^#define MODBUS_USED_\w+ \\\n/gm)?.length, 2);
  for (const files of [generate(false), generate(true), partial]) {
    for (const [name, source] of Object.entries(files)) {
      if (!/\.[ch]$/.test(name)) continue;
      const lines = source.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, " ")).split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.trim()) assert.match(line, /^(?: {4})*\S/, name + ":" + (index + 1));
      }
    }
  }
});

test("3.4.b indents grouped cases and breaks four spaces and their statements eight", () => {
  const source = generate(true)["modbus_slave.c"];
  assert.ok(source.includes(`        switch (p_entry->type)
        {
            case REGISTER_TYPE_UINT16:
            case REGISTER_TYPE_UINT16_ARRAY:
                b_is_valid = validate_uint16_data(p_entry, p_data);
            break;`));
  assert.ok(source.includes(`    switch (group)
    {
        case MODBUS_RESET_GROUP_SETTINGS:
            p_indices = s_reset_group_0;
            count     = 2U;
        break;
        case MODBUS_RESET_GROUP_COUNT:
            result = MODBUS_RESET_INVALID_GROUP;
        break;
        default:
            result = MODBUS_RESET_INVALID_GROUP;
        break;
    }`));
});

test("3.4.b keeps a case block's braces aligned with its label and break", () => {
  const source = generate(false)["modbus_slave.c"];
  assert.ok(source.includes(`    switch (table_index)
    {
        case MODBUS_INDEX_OPERATION_REQUEST:
        {
            modbus_operation_request_t value;

            result = modbus_from_register_operation_request(raw, &value);
        }
        break;
        default:
            result = 1;
        break;
    }`));
});

test("3.4.b aligns the read case block for multiple uint16_t arrays", () => {
  const project = sampleProject();
  project.registers = ["first", "second"].map((name, i) => draftRow({
    name, address: i * 2, length: 2, type: "uint16_t", access: "RO", nvmOffset: "-"
  }));
  const {validated, errors} = inspectProject(project);
  assert.ok(validated, JSON.stringify(errors));
  const source = generateModbusFiles(validated)["modbus_slave.c"];
  assert.ok(source.includes(`        case REGISTER_TYPE_UINT16_ARRAY:
        {
            const uint16_t offset = ram_offset_uint16(p_entry->value_index);

            for (element_index = 0U;
                element_index < p_entry->length;
                ++element_index)`));
});

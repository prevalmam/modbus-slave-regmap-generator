"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {webcrypto, createHash} = require("node:crypto");
const {inspectHtml} = require("./check-html.cjs");

const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
const catalog = html.match(/<script id="modbus-design-decisions" type="application\/json">([^<]+)<\/script>/)[1];
const {context: core} = inspectHtml(html);
Object.assign(core, {crypto: webcrypto, TextEncoder, TextDecoder});
const definition = core.inspected.validated;
const create = () => core.makeOutputPackage(definition, catalog);
const manifest = "modbus_manifest.json";
const decisions = "modbus_design_decisions.json";
const digest = text => createHash("sha256").update(text).digest("hex");

test("4.1.b rejects duplicate outputs before merging and keeps distinct complete names", () => {
  const access = {"modbus_reg_access_slave.h": "a"};
  const map = {"modbus_reg_map_slave.h": "m", "modbus_reg_map_slave.c": "c"};
  assert.deepEqual({...core.mergeGeneratedFiles(access, map)}, {...access, ...map});
  assert.throws(() => core.mergeGeneratedFiles(access, map, {"modbus_reg_access_slave.h": "b"}), error => {
    assert.match(error.message, /modbus_reg_access_slave\.h/);
    assert.deepEqual([...error.fileNames], [...Object.keys(access), ...Object.keys(map), ...Object.keys(access)]);
    return true;
  });
});

test("4.3.b separates public and internal implementations with feature headings", () => {
  const sample = core.inspectProject(fixtureProject(core.sampleProject())).validated;
  const source = core.generateModbusFiles(sample)["modbus_slave.c"];
  const sections = [...source.matchAll(/^\/\* === (.+) === \*\/$/gm)];
  assert.deepEqual(sections.map(match => match[1]), [
    "Includes", "Types, constants and macros", "Static data", "Internal function prototypes",
    "Public function definitions", "Internal function definitions"
  ]);
  const declarations = source.slice(sections[3].index, sections[4].index);
  const external = source.slice(sections[4].index, sections[5].index);
  const internal = source.slice(sections[5].index);
  for (const block of [external, internal]) {
    assert.match(block, /\/\* --- Register access --- \*\//);
    assert.match(block, /\/\* --- Protocol parser --- \*\//);
  }
  assert.match(external, /^int16_t modbus_set_measurement \(/m);
  assert.match(internal, /^static int16_t register_slave_set_float \(/m);
  assert.match(internal, /^static modbus_bool_t modbus_validate_crc \(/m);
  const protos = [...declarations.matchAll(/^static [^()\n]*?(\w+)\(/gm)].map(m => m[1]);
  const definitions = [...internal.matchAll(/^\w[^()\n]*?(\w+) \(/gm)].map(m => m[1]);
  assert.deepEqual(protos.sort(), definitions.sort());
  assert.equal(new Set(protos).size, protos.length);
});

test("6.2.e keeps static prototypes and definitions together in the C file", () => {
  const files = core.generateModbusFiles(core.inspectProject(fixtureProject(core.sampleProject())).validated);
  const source = files["modbus_slave.c"];
  const internal = source.split("/* === Internal function definitions === */")[1];
  const headers = Object.entries(files).filter(([file]) => file.endsWith(".h")).map(([, text]) => text).join("\n");
  const names = new Set();
  for (const [line, name] of internal.matchAll(/^\w[^()\n]*?(\w+) \(/gm)) {
    assert.match(line, /^static /, name);
    assert.doesNotMatch(headers, new RegExp("\\b" + name + "\\s*\\("), name);
    names.add(name);
  }
  for (const name of [
    "modbus_send_echo_response", "modbus_send_write_multiple_ack", "modbus_send_write_single_ack",
    "modbus_validate_crc", "modbus_append_crc", "modbus_string_field_length", "modbus_write_guard_entry_is_busy",
    "modbus_register_update_notify_internal_set", "modbus_register_update_notify_master_write",
    "modbus_from_register_operation_request", "modbus_to_register_operation_request", "modbus_register_enum_wire_value_is_valid"
  ]) assert.ok(names.has(name), name);
  assert.doesNotMatch(headers, /^static .*\(/m);
  assert.doesNotMatch(source, /^static \w+ (?:modbus_user_\w+|modbus_port_request_send)\s*\(/m);
});

test("4.3.e ignores comments and literals and preserves conditional dependencies", () => {
  const inc = ['#include "modbus_reg_idx_slave.h"', '#include "modbus_reg_update_notify_slave.h"',
    '#include "modbus_reg_busy_slave.h"', '#include <string.h>'];
  const unused = '/* MODBUS_INDEX_X */ "modbus_register_update_notify_internal_set" my_memmove()';
  assert.deepEqual([...core.usedSlaveIncludes(inc, unused)], []);
  assert.deepEqual([...core.usedSlaveIncludes(inc, "modbus_register_update_notify_master_write modbus_write_guard_entry_is_busy")], []);
  for (const [i, name] of ["MODBUS_INDEX_X", "modbus_user_field_updated", "modbus_user_is_busy_field", "size_t"].entries()) {
    assert.deepEqual([...core.usedSlaveIncludes(inc, name)], [inc[i]]);
  }
  const p = fixtureProject(core.sampleProject());
  p.registers = [core.draftRow({name: "value", type: "uint16_t", length: 3, address: "-", access: "-", nvmOffset: "-"})];
  const result = core.inspectProject(p);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const src = core.generateModbusFiles(result.validated)["modbus_slave.c"];
  for (const line of inc) assert.ok(!src.includes(line), line);
  assert.doesNotMatch(src, /=== \*\/\s+\/\* ===/);
});

test("4.4.a every generated C and header starts with a single date-free file notice", () => {
  const files = core.generateModbusFiles(core.inspectProject(fixtureProject(core.sampleProject())).validated);
  assert.ok(files["modbus_slave.c"] && files["modbus_parser.h"]);
  for (const [name, source] of Object.entries(files)) {
    const notice = [
      "/*", " * File: " + name, " *",
      " * Generated by Modbus Slave Regmap Generator.",
      " * Do not edit this file directly.", " */", "", ""
    ].join("\n");
    const first = name.endsWith(".h") ? "#ifndef " : "/* === Includes === */";
    assert.ok(source.startsWith(notice + first), name);
    assert.equal(source.lastIndexOf(notice), 0, name);
  }
});

test("5.2 fixed-width data and string APIs keep the eight-bit byte assumption outside generated code", () => {
  for (const internal of [false, true]) {
    const p = fixtureProject(core.sampleProject());
    if (internal) p.registers = [core.draftRow({name: "only_number", type: "uint16_t",
      address: "-", access: "-", nvmOffset: "-"})];
    const result = core.inspectProject(p);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    const files = core.generateModbusFiles(result.validated);
    const header = files["modbus_reg_map_slave.h"];
    const access = files["modbus_reg_access_slave.h"];
    assert.deepEqual(header.match(/^#(?:if|include|endif|error).*$/gm), [
      "#ifndef MODBUS_REGISTER_MAP_SLAVE_H", "#include <stdint.h>", "#endif"
    ]);
    const code = Object.values(files).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(code, /#\s*include\s*[<"]limits\.h[>"]|\bCHAR_BIT\b/);
    const alias = "typedef unsigned char modbus_uint8_t;";
    assert.equal(header.includes(alias), !internal);
    assert.doesNotMatch(code.replace(alias, ""), /\bunsigned\s+char\b/);
    if (internal) {
      assert.doesNotMatch(code, /\bchar\b/);
      assert.match(access, /int16_t modbus_set_only_number\(const uint16_t value\);/);
    } else {
      assert.match(access, /uint32_t modbus_get_internal_counter\(void\);/);
      assert.match(access, /int16_t modbus_set_device_name\(const char \* const p_value\);/);
      assert.match(files["modbus_parser.h"], /const modbus_uint8_t \* const p_rx_buffer/);
    }
  }
});

function folder(initial = {}) {
  const data = new Map(Object.entries(initial));
  const writes = [];
  return {
    data, writes,
    async getFileHandle(name, options) {
      if (!data.has(name)) {
        if (!options?.create) throw new DOMException("absent", "NotFoundError");
        data.set(name, "");
      }
      return {
        getFile: async () => new Blob([data.get(name)]),
        createWritable: async () => {
          let next;
          return {
            write: async text => { next = text; },
            close: async () => {
              if (name === this.stop) throw Error("disk full");
              data.set(name, next);
              writes.push(name);
            },
            abort: async () => {}
          };
        }
      };
    }
  };
}

test("6.1.i prefixes every public function and preserves the full register name", async () => {
  const project = fixtureProject(core.sampleProject());
  for (const [from, to] of [["measurement", "modbus_device_address"], ["lower_limit", "device_address"],
    ["device_name", "modbus_device_name"], ["system_flags", "modbus_system_flags"]]) {
    project.registers.find(row => row.name === from).name = to;
  }
  const before = JSON.stringify(project);
  const {validated, errors} = core.inspectProject(project);
  assert.equal(errors.length, 0, JSON.stringify(errors));
  const {files} = await core.makeOutputPackage(validated, catalog);
  assert.equal(JSON.stringify(project), before);
  const {public_apis, integration_hooks, public_macros} = JSON.parse(files[manifest]);
  for (const fn of [...public_apis, ...integration_hooks]) assert.match(fn.name, /^modbus_/);
  const header = files["modbus_reg_access_slave.h"];
  const source = files["modbus_slave.c"];
  for (const text of [header, source]) assert.doesNotMatch(text, /\b(?:get|set|clear)_\w+ *\(/);
  for (const [name, register] of [
    ["modbus_get_modbus_device_address", "modbus_device_address"],
    ["modbus_set_modbus_device_address", "modbus_device_address"],
    ["modbus_get_device_address", "device_address"],
    ["modbus_set_device_address_masked", "device_address"],
    ["modbus_get_modbus_device_name_copy", "modbus_device_name"],
    ["modbus_clear_modbus_system_flags_all", "modbus_system_flags"],
    ["modbus_get_modbus_system_flags_running", "modbus_system_flags"]
  ]) {
    assert.ok(header.includes(" " + name + "("), name);
    assert.ok(source.includes(" " + name + " ("), name);
    assert.deepEqual(public_apis.filter(f => f.name === name).map(f => f.register), [register], name);
  }
  assert.deepEqual(public_macros.filter(m => m.register === "modbus_device_name" && m.macro_type === "public_size")
    .map(m => m.name).sort(), ["MODBUS_MODBUS_DEVICE_NAME_BUFFER_SIZE", "MODBUS_MODBUS_DEVICE_NAME_MAXIMUM_LENGTH"]);
});

test("manifest locates both index macros sharing a long prefix", async () => {
  const project = fixtureProject(core.sampleProject());
  const names = ["example_series_channel_left", "example_series_channel_right"];
  for (const [i, name] of names.entries()) project.registers[i].name = name;
  const {validated, errors} = core.inspectProject(project);
  assert.equal(errors.length, 0);
  const {files} = await core.makeOutputPackage(validated, catalog);
  const header = "modbus_reg_idx_slave.h";
  const lines = files[header].split("\n");
  const facts = JSON.parse(files[manifest]).public_macros.filter(m => m.header === header);
  assert.equal(facts.length, lines.filter(line => line.startsWith("#define MODBUS_INDEX_")).length);
  for (const [i, name] of names.entries()) {
    const matches = facts.filter(m => m.name === "MODBUS_INDEX_" + name.toUpperCase());
    assert.equal(matches.length, 1);
    const [macro] = matches;
    assert.equal(macro.macro_type, "register_index");
    assert.equal(macro.expression, "(" + i + "U)");
    assert.equal(lines[macro.line - 1], "#define " + macro.name + "  " + macro.expression);
  }
});

test("only an exact non-reserved index in the index header is a register index", () => {
  const input = {registers: [{type: "reserved", name: "Gap"}, {type: "UINT16", name: "Value"}]};
  const files = {
    "modbus_reg_idx_slave.h": [
      "#define MODBUS_INDEX_GAP  (0U)",
      "#define MODBUS_INDEX_VALUE  (0U)",
      "#define MODBUS_INDEX_OTHER  (1U)",
      "#define MODBUS_INDEX_VALUE  (1U)",
      "#define MODBUS_INDEX_VALUE  (2U)",
      "#define MODBUS_INDEX_VALUE  (1)"
    ].join("\n"),
    "modbus_reg_map_slave.h": "#define MODBUS_INDEX_VALUE  (1U)"
  };
  const matches = core.outputFacts(files, new Map(), input).public_macros.filter(m => m.macro_type === "register_index");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].header, "modbus_reg_idx_slave.h");
  assert.equal(matches[0].line, 4);
});

test("one deterministic package describes exact C/H bytes, rules and API ownership", async () => {
  const {files, identifiers} = await create();
  assert.deepEqual((await create()).files, files);
  const obj = JSON.parse(files[manifest]);
  assert.deepEqual(JSON.parse(files[decisions]), JSON.parse(catalog));
  const code = core.generateModbusFiles(definition);
  assert.deepEqual(Object.keys(files), [...Object.keys(code), decisions, manifest]);
  assert.deepEqual(identifiers, core.generatedIdentifierStats(code));
  assert.deepEqual(Object.keys(obj.files), [...Object.keys(code), decisions]);
  for (const [name, meta] of Object.entries(obj.files)) {
    if (name !== decisions) assert.equal(files[name], code[name]);
    assert.equal(meta.sha256, digest(files[name]));
    assert.equal(meta.bytes, Buffer.byteLength(files[name]));
  }
  const {body_sha256, ...body} = obj;
  assert.equal(body_sha256, digest(JSON.stringify(body, null, 2) + "\n"));
  assert(obj.public_apis.some(f => f.name === "modbus_parse_and_reply"));
  assert(obj.public_apis.some(f => f.name === "modbus_get_device_name_copy" && f.register === "device_name"));
  assert(obj.integration_hooks.some(f => f.name === "modbus_port_request_send"));
  const busy = obj.integration_hooks.filter(f => f.name.startsWith("modbus_user_is_busy_"));
  assert.ok(busy.length && busy.every(f => f.header === "modbus_reg_busy_slave.h"));
  const guards = obj.integration_hooks.filter(f => /^modbus_user_(write_check|group_validate)_/.test(f.name));
  assert.ok(guards.length && guards.every(f => f.header === "modbus_reg_write_guard_slave.h"));
  assert(!obj.public_apis.some(f => f.name.includes("modbus_user_") || f.name === "modbus_port_request_send"));
  for (const f of [...obj.public_apis, ...obj.public_macros, ...obj.integration_hooks]) {
    assert(code[f.header].split("\n")[f.line - 1].includes(f.name));
    if (f.area === "register") assert(f.register);
  }
  for (const f of obj.public_apis) {
    assert.match(code["modbus_slave.c"], new RegExp("^\\w+ " + f.name + " \\(", "m"), f.name);
  }
  assert.deepEqual(obj.public_macros.filter(m => m.macro_type === "public_size").map(m => m.name).sort(),
    ["MODBUS_DEVICE_NAME_BUFFER_SIZE", "MODBUS_DEVICE_NAME_MAXIMUM_LENGTH", "NVM_MAXIMUM_ENTRY_SIZE_BYTES"]);
});

test("direct output adopts identical files, skips unchanged data and writes manifest last", async () => {
  const {files} = await create();
  const dir = folder({"user.c": "keep", ...core.generateModbusFiles(definition)});
  const first = await core.writeOutputFolder(dir, files);
  assert.deepEqual([first.created, first.updated, first.unchanged], [2, 0, Object.keys(files).length - 2]);
  assert.deepEqual(dir.writes, [decisions, manifest]);
  const repeat = await core.writeOutputFolder(dir, files);
  assert.equal(repeat.written, 0);
  assert.deepEqual([repeat.created, repeat.updated, repeat.unchanged], [0, 0, Object.keys(files).length]);
  const changed = JSON.parse(catalog);
  changed.rules[0].reason += "変更";
  const next = await core.makeOutputPackage(definition, JSON.stringify(changed));
  const result = await core.writeOutputFolder(dir, next.files);
  assert.equal(result.written, 2);
  assert.deepEqual([result.created, result.updated, result.unchanged], [0, 2, Object.keys(files).length - 2]);
  assert.deepEqual(dir.writes, [decisions, manifest, decisions, manifest]);
  assert.equal(dir.data.get("user.c"), "keep");
  for (const [name, text] of Object.entries(next.files)) assert.equal(dir.data.get(name), text);
});

test("an empty destination counts the manifest and every payload as new", async () => {
  const {files} = await create();
  const result = await core.writeOutputFolder(folder(), files);
  assert.deepEqual([result.created, result.updated, result.unchanged], [Object.keys(files).length, 0, 0]);
});

test("all conflicts stop before the first write, including late conflicts and damaged metadata", async () => {
  const {files} = await create();
  for (const values of [{"modbus_slave.c":"manual"}, {...files,[manifest]:"{}"},
    {...files,[manifest]:files[manifest]+" "}, {...files,[decisions]:"manual"}, {...files,"modbus_parser.h":"manual"}]) {
    const dir = folder(values);
    await assert.rejects(core.writeOutputFolder(dir, files));
    assert.deepEqual(Object.fromEntries(dir.data), values);
    assert.equal(dir.writes.length, 0);
  }
  const dir = folder(files);
  dir.data.delete("modbus_slave.c");
  await assert.rejects(core.writeOutputFolder(dir, files), /modbus_slave\.c/);
  assert.equal(dir.writes.length, 0);
});

test("a failed file commit does not publish a new manifest", async () => {
  const {files} = await create();
  const dir = folder();
  dir.stop = decisions;
  await assert.rejects(core.writeOutputFolder(dir, files), /modbus_design_decisions/);
  assert(!dir.data.has(manifest));
  assert.equal(dir.writes.length, Object.keys(files).length - 2);
});

test("a definition change writes exactly the changed C/H files and the manifest", async () => {
  const {files} = await create();
  const dir = folder(files);
  const edited = structuredClone(definition);
  edited.documentValue.config.nvmSize += 16;
  const next = await core.makeOutputPackage(edited, catalog);
  const changed = Object.keys(files).filter(n => files[n] !== next.files[n]);
  assert(changed.includes("modbus_reg_map_slave.h"));
  assert(!changed.includes(decisions));
  await core.writeOutputFolder(dir, next.files);
  assert.deepEqual(dir.writes, changed);
  assert.equal(dir.writes.at(-1), manifest);
});

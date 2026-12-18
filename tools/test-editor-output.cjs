"use strict";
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

test("manifest locates both index macros sharing a long prefix", async () => {
  const project = core.sampleProject();
  const names = ["ExampleSeriesChannelLeft", "ExampleSeriesChannelRight"];
  for (const [i, name] of names.entries()) project.registers[i].name = name;
  const {validated, errors} = core.inspectProject(project);
  assert.equal(errors.length, 0);
  const {files} = await core.makeOutputPackage(validated, catalog);
  const header = "modbus_reg_idx_slave.h";
  const lines = files[header].split("\n");
  const facts = JSON.parse(files[manifest]).public_macros.filter(m => m.header === header);
  assert.equal(facts.length, lines.filter(line => line.startsWith("#define MODBUS_IDX_")).length);
  for (const [i, name] of names.entries()) {
    const matches = facts.filter(m => m.name === "MODBUS_IDX_" + name);
    assert.equal(matches.length, 1);
    const [macro] = matches;
    assert.equal(macro.macro_type, "register_index");
    assert.equal(macro.expression, "(" + i + ")");
    assert.equal(lines[macro.line - 1], "#define " + macro.name + "  " + macro.expression);
  }
});

test("only an exact non-reserved index in the index header is a register index", () => {
  const input = {registers: [{type: "reserved", name: "Gap"}, {type: "UINT16", name: "Value"}]};
  const files = {
    "modbus_reg_idx_slave.h": [
      "#define MODBUS_IDX_Gap  (0)",
      "#define MODBUS_IDX_Value  (0)",
      "#define MODBUS_IDX_Other  (1)",
      "#define MODBUS_IDX_Value  (1)",
      "#define MODBUS_IDX_Value  (2)"
    ].join("\n"),
    "modbus_reg_map_slave.h": "#define MODBUS_IDX_Value  (1)"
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
  assert(obj.public_apis.some(f => f.name === "get_DeviceName_copy" && f.register === "DeviceName"));
  assert(obj.integration_hooks.some(f => f.name === "ModbusPort_RequestSend"));
  const busy = obj.integration_hooks.filter(f => f.name.startsWith("modbus_user_is_busy_"));
  assert.ok(busy.length && busy.every(f => f.header === "modbus_reg_busy_slave.h"));
  const guards = obj.integration_hooks.filter(f => /^modbus_user_(write_check|group_validate)_/.test(f.name));
  assert.ok(guards.length && guards.every(f => f.header === "modbus_reg_write_guard_slave.h"));
  assert(!obj.public_apis.some(f => f.name.includes("modbus_user_") || f.name === "ModbusPort_RequestSend"));
  for (const f of [...obj.public_apis, ...obj.public_macros, ...obj.integration_hooks]) {
    assert(code[f.header].split("\n")[f.line - 1].includes(f.name));
    if (f.area === "register") assert(f.register);
  }
  assert.deepEqual(obj.public_macros.filter(m => m.macro_type === "public_size").map(m => m.name).sort(),
    ["MODBUS_DeviceName_BUFFER_SIZE", "MODBUS_DeviceName_MAX_LENGTH", "NVM_MAX_ENTRY_SIZE_BYTES"]);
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

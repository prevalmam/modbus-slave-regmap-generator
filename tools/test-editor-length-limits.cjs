"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const assert = require("node:assert/strict");
const {test} = require("node:test");
const core = require("./editor-core.cjs");

function inspect(type, access, length, named = false) {
  const project = fixtureProject(core.sampleProject());
  const reserved = type === "reserved";
  const row = core.draftRow({
    type, access, address: access === "-" && !reserved ? "-" : 0, name: "field",
    length: named ? "FIELD_LENGTH" : length, nvmOffset: "-",
    default: reserved ? "-" : type === "string" ? "" : 0
  });
  if (reserved || type === "string") row.min = row.max = "-";
  project.registers = [row];
  project.lengthDefs = named ? [{name: "FIELD_LENGTH", length: String(length)}] : [];
  return core.inspectProject(project);
}

function rejected(result, expected) {
  assert.equal(result.validated, null);
  const issue = result.errors.find(e => e.row === 0 && e.field === "length");
  assert.ok(issue, JSON.stringify(result.errors));
  assert.match(issue.text, expected);
}

for (const [type, read, write, internal] of [
  ["uint16_t", 125, 123, 32767],
  ["uint32_t", 62, 61, 16383],
  ["float", 62, 61, 16383],
  ["string", 250, 246, 65534]
]) {
  test(type + " limits apply to both literal and named lengths", () => {
    for (const [access, max] of [["RO", read], ["RW", write], ["WO", write], ["-", internal]]) {
      for (const named of [false, true]) {
        const ok = inspect(type, access, max, named);
        assert.ok(ok.validated, JSON.stringify(ok.errors));
        const tooLong = inspect(type, access, max + (type === "string" ? 2 : 1), named);
        rejected(tooLong, new RegExp(String(max)));
      }
    }
  });
}

test("reserved ranges use the complete read limit and strings still require even lengths", () => {
  assert.ok(inspect("reserved", "-", 125).validated);
  rejected(inspect("reserved", "-", 126), /125/);
  rejected(inspect("string", "RW", 245), /偶数/);
  rejected(inspect("uint32_t", "RW", 16385), /61/);
  rejected(inspect("uint32_t", "-", 16385), /16383/);
});

test("only referenced length names are emitted, even for equal numeric lengths", () => {
  const p = fixtureProject(core.sampleProject());
  p.lengthDefs = ["ACTIVE_LENGTH", "SPARE_LENGTH"].map(name => ({name, length: "4"}));
  const row = core.draftRow({name: "field", address: 0, length: "ACTIVE_LENGTH", nvmOffset: "-"});
  p.registers = [row];
  function header() {
    const result = core.inspectProject(p);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    assert.equal(result.validated.documentValue.lengthDefs.length, 2);
    return core.generateModbusFiles(result.validated)["modbus_reg_map_slave.h"];
  }
  const first = header();
  assert.match(first, /#define ACTIVE_LENGTH \(4U\)/);
  assert.doesNotMatch(first, /SPARE_LENGTH/);
  row.length = "4";
  assert.doesNotMatch(header(), /ACTIVE_LENGTH|SPARE_LENGTH/);
  row.length = "SPARE_LENGTH";
  assert.equal(header(), first.replaceAll("ACTIVE_LENGTH", "SPARE_LENGTH"));
});

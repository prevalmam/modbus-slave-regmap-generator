"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const core = require("./editor-core.cjs");
const {definition} = require("./read-test-support.cjs");

for (const width of [16, 32]) {
  test("masked uint" + width + " setter preserves unselected bits and forwards the setter result", () => {
    const type = "uint" + width + "_t", max = 2 ** width - 1;
    const project = fixtureProject(core.sampleProject());
    project.registers = [core.draftRow({address: 0, name: "word", type, max, nvmOffset: "-"})];
    const result = core.inspectProject(project);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    const code = core.generateModbusFiles(result.validated)["modbus_slave.c"];
    const fn = definition(code, "modbus_set_word_masked");
    // Make the two input parameters immutable in the adapted function.
    const body = fn.slice(fn.indexOf("{")).replace(type + " current", "let current")
      .replaceAll("(" + type + ")", "");
    const calls = [];
    let previous = 0, status = 0;
    const run = vm.runInNewContext("(args) => { const {mask, value} = args; " + body + " }", {
      modbus_get_word() { calls.push("read"); return previous; },
      modbus_set_word(value) { calls.push(value >>> 0); return status; }
    });
    const patterns = [0, max, 1, 2 ** (width - 1), (0xaaaaaaaa & max) >>> 0, (0x55555555 & max) >>> 0];
    for (previous of patterns) for (const mask of patterns) for (const value of patterns) {
      for (status of [0, 1]) {
        calls.length = 0;
        assert.equal(run({mask, value}), status);
        const expected = previous ^ ((previous ^ value) & mask);
        assert.deepEqual(calls, ["read", expected >>> 0]);
      }
    }
  });
}

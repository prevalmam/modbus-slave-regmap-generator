"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const core = require("./editor-core.cjs");

const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
const script = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)]
  .find(m => !m[1].includes("application/json"))[2];
const fields = [
  ["enum", "enumId", "enumForm", "_t", ["mode_t"]],
  ["bitset", "bitsetId", '$("bitset-form")', "_bits_t", ["system_status_bits", "flags_t", "flags_bits_t"]],
  ["group-validation", "groupValidationId", "groupValidationForm", "_after_t", ["limit_pair_after", "range_t", "range_after_t"]]
];

function block(start, end) {
  const from = script.indexOf(start);
  const to = script.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return script.slice(from, to + end.length);
}

// Run the distributed input and submit listeners with just the controls they use.
function editor() {
  const project = fixtureProject(core.sampleProject());
  const nodes = {};
  function $(id) {
    const classes = new Set();
    return nodes[id] ??= {
      id, value: "", hidden: true,
      classList: {
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      replaceChildren(...items) { this.items = items; },
      append(...items) { this.items.push(...items); },
      addEventListener(name, handler) { this[name] = handler; }
    };
  }
  const bitset = project.bitsetDefs[0];
  const ctx = vm.createContext({
    $, project, document: { createElement: tagName => ({tagName}) },
    publicTypeName: core.publicTypeName, groupAfterType: core.groupAfterType,
    enumDefinitionError: core.enumDefinitionError, bitsetDefinitionError: core.bitsetDefinitionError,
    isGroupValidationId: core.isGroupValidationId, unsigned: core.unsigned,
    enumForm: $("enum-form"), groupValidationForm: $("group-validation-form"),
    editedEnum: 0, editedBitset: 0, enumLabel: {value: project.enums[0].label},
    readEnumForm: () => project.enums[0],
    readBitsetForm: () => ({...bitset, id: $("bitset-id").value,
      bits: bitset.bits.map(bit => ({...bit, bit: String(bit.bit)}))}),
    groupValidationLabel: {value: "Range"}, groupValidationError: {}, groupValidationDialog: {close() {}},
    enumStatus() {}, editEnum() {}, editBitset() {}, renderGroupValidationDefs() {}, renderTable() {}, recordEdit() {}
  });
  vm.runInContext(block("function showTypePreview(", "\n}"), ctx);
  for (const [field, input, form] of fields) {
    ctx[input] = $(field + "-id");
    vm.runInContext(block(input + '.addEventListener("input"', ");"), ctx);
    vm.runInContext(block(form + '.addEventListener("submit"', "\n});"), ctx);
  }
  return {project, $};
}

for (const [field, , , suffix, warnings] of fields) {
  test(field + " previews the generated type and clears suffix warnings on input", () => {
    const {$} = editor();
    const input = $(field + "-id");
    const preview = $(field + "-type-preview");
    const control = html.match(new RegExp('<input[^>]*id="' + input.id + '"[^>]*>'))?.[0];
    const status = html.match(new RegExp('<[^>]*id="' + preview.id + '"[^>]*>'))?.[0];
    assert.ok(control?.includes('aria-describedby="' + preview.id + '"'), input.id);
    assert.ok(status?.includes('role="status"') && /\bhidden\b/.test(status), preview.id);
    for (const id of ["sample", ...warnings, "modbus_sample", "name_t_extra", warnings[0], "  "]) {
      input.value = id;
      input.input();
      const warning = warnings.includes(id);
      assert.equal(input.value, id);
      assert.equal(preview.classList.contains("suffix-warning"), warning, id);
      assert.equal(preview.hidden, !id.trim());
      const code = preview.items.filter(item => item.tagName === "code").map(item => item.textContent);
      const type = "modbus_" + id.replace(/^modbus_/, "") + suffix;
      assert.deepEqual(code, !id.trim() ? [] : warning ? [type, suffix] : [type]);
      assert.equal(preview.items.join("").includes("注意"), warning);
    }
  });
}

test("suffix warnings permit registration and match actual generated typedefs", () => {
  const {project, $} = editor();
  const types = [];
  for (const [field, , , , warnings] of fields) {
    const input = $(field + "-id");
    input.value = warnings[0];
    input.input();
    types.push($(field + "-type-preview").items.find(item => item.tagName === "code").textContent);
    $(field + "-form").submit({preventDefault() {}});
  }
  assert.equal(project.enums[0].id, "mode_t");
  assert.equal(project.bitsetDefs[0].id, "system_status_bits");
  assert.equal(project.groupValidationDefs.at(-1).id, "limit_pair_after");
  for (const row of project.registers) {
    if (row.groupValidate === "limit_pair") row.groupValidate = "limit_pair_after";
  }
  const result = core.inspectProject(project);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  const files = core.generateModbusFiles(result.validated);
  ["enums", "bits", "write_guard"].forEach((name, index) => {
    assert.ok(files["modbus_reg_" + name + "_slave.h"].includes("} " + types[index] + ";"), types[index]);
  });
});

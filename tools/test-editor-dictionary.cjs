"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const core = require("./editor-core.cjs");
const {inspectHtml} = require("./check-html.cjs");

const entry = (word, ...variants) => ({word, variants, fullName: word, japanese: "試験", kind: "試験語"});
function withName(name) {
  const p = core.sampleProject();
  p.registers[0].name = name;
  return p;
}
function rejected(p, reason) {
  const r = core.inspectProject(p);
  assert.equal(r.validated, null);
  assert.ok(r.errors.some(e => e.text.includes(reason)), JSON.stringify(r.errors));
}
test("dictionary rejects exact banned tokens, missing words and empty segments", () => {
  for (const key of ["reg", "x", "u16", "min", "out", "sec"]) rejected(withName("device_" + key), "禁止語 " + key);
  rejected(withName("device_nonexistent"), "未登録語 nonexistent");
  rejected(withName("device__value"), "空の単語");
  const p = withName("device_1_registers");
  assert.ok(core.inspectProject(p).validated);
});
test("user words, variants and digit-bearing symbols round trip in JSON and saved HTML", () => {
  const p = withName("probe9_packets");
  p.userDictionary.push(entry("probe9"), entry("packet", "packets"));
  const r = core.inspectProject(p);
  assert.ok(r.validated, JSON.stringify(r.errors));
  const doc = r.validated.documentValue;
  assert.ok(core.inspectProject(core.decodeProject(JSON.parse(JSON.stringify(doc))).project).validated);
  const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
  p.registers.forEach((row, i) => { row.type = doc.registers[i].type; });
  const saved = JSON.stringify({version: 4, sourceName: "test", project: p, enumForm: null, bitsetForm: null});
  const result = inspectHtml(html.replace(/(<script id="html-project-data"[^>]*>)[^<]+/, (_, h) => h + saved));
  assert.deepEqual(result.errors, []);
  assert.equal(result.inspection.validated.documentValue.userDictionary.at(-1).variants[0], "packets");
});
test("a user cannot shadow a standard, variant or prohibited spelling", () => {
  for (const words of [[entry("address")], [entry("registers")], [entry("fresh", "registers")],
      [entry("fresh", "newer"), entry("newer")], [entry("x")], [entry("fresh", "num")], [entry("99")]]) {
    const p = core.sampleProject();
    p.userDictionary.push(...words);
    rejected(p, "ユーザー辞書");
  }
});
test("all definition categories are checked, including definitions not yet assigned", () => {
  for (const group of ["lengthDefs", "enums", "bitsetDefs", "groupValidationDefs", "resetGroupDefs", "bits", "members"]) {
    const p = core.sampleProject();
    if (group === "lengthDefs") p.lengthDefs.push({name: "FICTIONAL_LENGTH", length: "4"});
    else if (group === "bits") p.bitsetDefs[0].bits[0].id = "fictional";
    else if (group === "members") p.enums[0].members[0].id = "fictional";
    else p[group][0].id = "fictional";
    rejected(p, "未登録語 fictional");
  }
});
test("generation checks both mutated inputs and the internal vocabulary", () => {
  const {validated} = core.inspectProject(core.sampleProject());
  const doc = validated.documentValue;
  core.checkGeneratedWords(doc, {"test.h": "/* ignored_unknown */\n#define MODBUS_INDEX_DEVICE_NAME (2U)"});
  for (const word of ["adc", "fictional", "reg", "private9"]) {
    assert.throws(() => core.checkGeneratedWords(doc, {"test.c": "int modbus_" + word + ";"}), /生成器辞書 NG/);
  }
  doc.registers[0].name = "bad_reg";
  assert.throws(() => core.generateModbusFiles(validated), /辞書 NG/);
});

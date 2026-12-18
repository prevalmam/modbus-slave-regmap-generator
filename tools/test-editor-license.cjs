"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {spawnSync} = require("node:child_process");
const root = path.join(__dirname, "..");
const original = fs.readFileSync(path.join(root, "modbus-regmap-editor.html"), "utf8");
const license = fs.readFileSync(path.join(root, "LICENSE"), "utf8").replace(/\r\n?/g, "\n");
const script = [...original.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  .find(match => !match[1].includes("application/json"))[2];
const draftSlot = /(<script id="html-project-data" type="application\/json">)([^<]*)(<\/script>)/;
const licenseSlot = /<pre id="license-text" lang="en">([\s\S]*?)<\/pre>/;
const fontStyleSlot = /<style id="editor-fonts">([\s\S]*?)<\/style>/;
const readmeSlot = /<article class="readme-article">([\s\S]*?)<\/article>/;
const decisionsSlot = /<section [^>]*id="decisions-panel"[^>]*>([\s\S]*?)<\/section>/;
const escaped = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

test("standalone HTML contains the complete unchanged LICENSE and accessible dialog controls", () => {
  assert.equal(original.match(licenseSlot)[1], escaped(license));
  assert(original.includes('id="open-license" aria-haspopup="dialog" aria-controls="license-dialog"'));
  assert(original.includes('id="license-dialog" aria-labelledby="license-title"'));
  assert(!original.includes("<!-- @license-text -->"));
});

test("HTML rebuilding retains the documentation, license and saved definition on repeated builds", t => {
  const build = path.join(root, "build");
  fs.mkdirSync(build, {recursive: true});
  const directory = fs.mkdtempSync(path.join(build, "regmap-license-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  for (const name of ["tools", "src/editor", "build/editor", "images", "quality"]) fs.mkdirSync(path.join(directory, name), {recursive: true});
  fs.cpSync(path.join(root, "src/editor/fonts"), path.join(directory, "src/editor/fonts"), {recursive: true});
  fs.cpSync(path.join(root, "images/readme"), path.join(directory, "images/readme"), {recursive: true});
  for (const name of ["tools/build-editor.mjs", "tools/render-editor-readme.mjs", "tools/check-decision-coverage.cjs", "src/editor/editor.template.html",
    "LICENSE", "README.md", "quality/library_rule.json", "quality/name_rules.json", "modbus-regmap-editor.html"]) {
    fs.copyFileSync(path.join(root, name), path.join(directory, name));
  }
  fs.writeFileSync(path.join(directory, "build/editor/editor.js"), script);
  const rebuild = () => spawnSync(process.execPath, ["tools/build-editor.mjs"], {cwd: directory, encoding: "utf8"});
  for (let count = 0; count < 2; count++) {
    const result = rebuild(); assert.equal(result.status, 0, result.stderr);
    const html = fs.readFileSync(path.join(directory, "modbus-regmap-editor.html"), "utf8");
    assert.equal(html.match(licenseSlot)[1], escaped(license));
    assert.equal(html.match(readmeSlot)[1], original.match(readmeSlot)[1]);
    assert.equal(html.match(decisionsSlot)[1], original.match(decisionsSlot)[1]);
    assert.equal(html.match(draftSlot)[2], original.match(draftSlot)[2]);
    const embeddedFonts = [...html.match(fontStyleSlot)[1].matchAll(/data:font\/woff2;base64,([^\"]+)/g)];
    for (const [index, name] of ["noto-sans-jp", "noto-sans-mono"].entries()) {
      const fontPath = path.join(directory, "src/editor/fonts", name);
      assert.deepEqual(Buffer.from(embeddedFonts[index][1], "base64"), fs.readFileSync(`${fontPath}.woff2`));
      const fontLicense = fs.readFileSync(`${fontPath}-OFL.txt`, "utf8").replace(/\r\n?/g, "\n");
      assert(html.includes(escaped(fontLicense)));
    }
  }
  const special = license + "\n<&> $& </pre><script>\n";
  fs.writeFileSync(path.join(directory, "LICENSE"), special);
  assert.equal(rebuild().status, 0);
  assert.equal(fs.readFileSync(path.join(directory, "modbus-regmap-editor.html"), "utf8").match(licenseSlot)[1], escaped(special));
  const policyFile = path.join(directory, "quality/library_rule.json");
  const policy = JSON.parse(fs.readFileSync(policyFile, "utf8"));
  delete policy.allow.memmove;
  fs.writeFileSync(policyFile, JSON.stringify(policy));
  const mismatch = rebuild();
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /LIB-001/);
});

test("the actual HTML save handler retains the full license while updating embedded data", async () => {
  let disk = original;
  const embedded = {textContent: original.match(draftSlot)[2]};
  const saved = JSON.parse(embedded.textContent);
  saved.project.registers[0].summary = "edited";
  const draft = JSON.stringify(saved);
  const handle = {name: "saved.html", getFile: async () => ({text: async () => disk}),
    createWritable: async () => ({write: async text => {disk = text;}, close: async () => {}, abort: async () => {}})};
  const context = vm.createContext({DOMException, htmlSaving: false, htmlDirty: true,
    htmlFileHandle: undefined, lastWrittenHtml: undefined, savedHtmlDraft: "",
    embeddedHtmlDraft: embedded,
    htmlTemplate: {get outerHTML() {return original.replace(/^<!doctype html>\s*/i, "")
      .replace(draftSlot, (_, open, _data, close) => open + embedded.textContent + close);}},
    window: {showSaveFilePicker: async () => handle}, chooseHtmlFile: async () => handle,
    currentHtmlDraft: () => draft, refreshHtmlSaveState: () => {}, htmlSaveMessage: () => {}});
  const start = script.indexOf("async function saveEditorHtml(");
  const end = script.indexOf("function requestProjectReplacement(", start);
  assert(start >= 0 && end > start);
  vm.runInContext(script.slice(start, end), context);
  assert.equal(await context.saveEditorHtml(), true);
  assert.equal(disk.match(licenseSlot)[1], escaped(license));
  assert.equal(disk.match(fontStyleSlot)[1], original.match(fontStyleSlot)[1]);
  assert.equal(disk.match(readmeSlot)[1], original.match(readmeSlot)[1]);
  assert.equal(disk.match(decisionsSlot)[1], original.match(decisionsSlot)[1]);
  assert.equal(JSON.parse(disk.match(draftSlot)[2]).project.registers[0].summary, "edited");
});

test("README chapter 11 separates policy decisions from automated checks", () => {
  const chapter = original.match(readmeSlot)[1].split('id="readme-section-11"')[1];
  assert.ok(chapter);
  const tables = [...chapter.matchAll(/<table data-table-type="record"(?: class="after-legend")?>([\s\S]*?)<\/table>/g)];
  assert.equal(tables.length, 6);
  assert.deepEqual(tables.map(t => t[0].includes('class="after-legend"')), [false, true, false, false, false, false]);
  assert.match(original, /\.readme-article table\[data-table-type="record"\]:not\(\.after-legend\) thead th \{ border-top:/);
  assert.match(original, /\.readme-article table\[data-table-type="record"\] tbody tr:last-child td \{ border-bottom:/);
  const library = JSON.parse(fs.readFileSync(path.join(root, "quality/library_rule.json"), "utf8"));
  const rows = [...tables[5][1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].slice(1);
  assert.deepEqual(rows.map(row => [...row[1].matchAll(/<td data-column-type="(\w+)">([\s\S]*?)<\/td>/g)]
    .map(([, type, value]) => [type, value])), Object.entries(library.allow).map(([fn, rule]) =>
      [["identifier", "<code>" + fn + "</code>"], ["text", rule.purpose], ["text", rule.condition]]));
  const legend = tables[0][1];
  assert.match(chapter, /<h3>凡例<\/h3>\s*<table data-table-type="record">/);
  assert.ok(chapter.slice(tables[0].index + tables[0][0].length).trimStart().startsWith("<h3>11.1 "));
  assert.deepEqual([...legend.matchAll(/<th [^>]*>([^<]+)<\/th>/g)].map(m => m[1]), ["欄", "表示", "意味"]);
  const symbols = [...legend.matchAll(/<td data-column-type="category">([^<]+)<\/td>/g)];
  assert.deepEqual(symbols.map(m => m[1]), ["是正", "条件付許容", "利用側確認", "対象外", "○", "×", "―", "?"]);
  const [misra, barr, local, generated] = tables.slice(1, 5).map(([, table]) => {
    const headers = [...table.matchAll(/<th scope="col" data-column-type="(\w+)">([^<]+)<\/th>/g)];
    assert.deepEqual(headers.map(h => h[1]), ["identifier", "category", "category", "text"]);
    assert.deepEqual(headers.map(h => h[2]), ["規則番号", "対応方針", "自動検査", "生成コードの方針"]);
    const rows = new Map();
    for (const [, row] of table.split("<tbody>")[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row.matchAll(/<td data-column-type="(\w+)">([\s\S]*?)<\/td>/g)];
      assert.deepEqual(cells.map(c => c[1]), headers.map(h => h[1]));
      const [id, policy, check, description] = cells.map(c => c[2].trim());
      assert.ok(id && description && !rows.has(id), id);
      assert.ok(["是正", "条件付許容", "利用側確認", "対象外", "?"].includes(policy), id);
      assert.ok(["○", "×", "―", "?"].includes(check), id);
      assert.equal(policy === "対象外", check === "―", id);
      if (id === "15.2" || id === "15.3") assert.match(description, /FLOW-003/);
      if (id === "15.4") assert.match(description, /FLOW-007/);
      if (id === "7.1") assert.match(description, /\bNUM-001\b/);
      if (id === "6.1" || id === "6.2") assert.match(description, /\bTYPE-001\b/);
      rows.set(id, [policy, check]);
    }
    return rows;
  });
  const catalog = original.match(/<script id="modbus-design-decisions" type="application\/json">([^<]+)<\/script>/);
  for (const {rule, category} of JSON.parse(catalog[1]).rules) {
    assert.deepEqual(misra.get(rule), [category === "tool_false_positive" ? "是正" : "条件付許容", "○"], rule);
  }
  const limits = [5, 8, 2, 2, 9, 3, 6, 17, 7, 8, 10, 6, 6, 4, 7, 7, 13, 10, 2, 14, 26, 20, 8];
  const expectedRules = limits.flatMap((count, chapter) =>
    Array.from({length:count}, (_, i) => (chapter + 1) + "." + (i + 1)));
  assert.deepEqual([...misra.keys()].filter(id => /^\d+\.\d+$/.test(id)), expectedRules);
  for (const id of ["Dir 5.1", "Dir 5.2", "Dir 5.3"]) {
    assert.deepEqual(misra.get(id), ["対象外", "―"], id);
  }
  assert.deepEqual(misra.get("Dir 1.1"), ["利用側確認", "×"]);
  assert.deepEqual(misra.get("Dir 2.1"), ["利用側確認", "○"]);
  assert.deepEqual(misra.get("Dir 3.1"), ["利用側確認", "×"]);
  for (const rule of ["1.1", "1.2", "1.3", "2.1", "2.2", "2.3", "2.4", "2.6", "2.8", "8.4", "8.11", "9.3", "10.4", "10.8", "11.4", "11.5", "12.1", "12.2", "17.7", "17.8", "18.4"]) {
    assert.deepEqual(misra.get(rule), ["是正", "○"], rule);
  }
  assert.deepEqual(misra.get("1.4"), ["対象外", "―"]);
  assert.deepEqual(misra.get("3.1"), ["是正", "○"]);
  assert.deepEqual(misra.get("3.2"), ["対象外", "―"]);
  assert.deepEqual(misra.get("4.1"), ["是正", "○"]);
  assert.deepEqual(misra.get("4.2"), ["是正", "○"]);
  for (const rule of ["5.3", "5.5", "5.6", "5.7", "5.8", "5.9"]) {
    assert.deepEqual(misra.get(rule), ["是正", "○"], rule);
  }
  for (const rule of ["7.1", "7.2", "7.4"]) assert.deepEqual(misra.get(rule), ["是正", "○"], rule);
  for (const rule of ["6.1", "6.2", "6.3"]) assert.deepEqual(misra.get(rule), ["対象外", "―"], rule);
  const chapter8 = [...misra.keys()].filter(id => id.startsWith("8."));
  assert.deepEqual(chapter8, Array.from({length: 17}, (_, i) => "8." + (i + 1)));
  for (const rule of ["8.1", "8.2", "8.3", "8.5", "8.6", "8.8", "8.12", "8.13"]) {
    assert.deepEqual(misra.get(rule), ["是正", "○"], rule);
  }
  for (const rule of ["8.10", "8.14"]) assert.deepEqual(misra.get(rule), ["対象外", "―"], rule);
  const chapter14 = [...misra.keys()].filter(id => id.startsWith("14."));
  assert.deepEqual(chapter14, ["14.1", "14.2", "14.3", "14.4"]);
  for (const id of chapter14) assert.deepEqual(misra.get(id), ["是正", "○"], id);
  const chapter13 = [...misra.keys()].filter(id => id.startsWith("13."));
  assert.deepEqual(chapter13, ["13.1", "13.2", "13.3", "13.4", "13.5", "13.6"]);
  for (const id of chapter13) assert.deepEqual(misra.get(id), ["是正", "○"], id);
  const chapter12 = [...misra.keys()].filter(id => id.startsWith("12."));
  assert.deepEqual(chapter12, ["12.1", "12.2", "12.3", "12.4", "12.5", "12.6"]);
  for (const id of chapter12) assert.deepEqual(misra.get(id), id === "12.6" ? ["対象外", "―"] : ["是正", "○"], id);
  const chapter11 = [...misra.keys()].filter(id => id.startsWith("11."));
  assert.deepEqual(chapter11, ["11.1", "11.2", "11.3", "11.4", "11.5", "11.6", "11.7", "11.8", "11.9", "11.10"]);
  for (const id of chapter11) assert.deepEqual(misra.get(id), id === "11.10" ? ["対象外", "―"] : ["是正", "○"], id);
  const chapter10 = [...misra.keys()].filter(id => id.startsWith("10."));
  assert.deepEqual(chapter10, ["10.1", "10.2", "10.3", "10.4", "10.5", "10.6", "10.7", "10.8"]);
  for (const id of chapter10) assert.deepEqual(misra.get(id), ["是正", "○"], id);
  const chapter9 = [...misra.keys()].filter(id => id.startsWith("9."));
  assert.deepEqual(chapter9, ["9.1", "9.2", "9.3", "9.4", "9.5", "9.6", "9.7"]);
  for (const rule of ["9.1", "9.2"]) assert.deepEqual(misra.get(rule), ["是正", "○"], rule);
  for (const rule of ["9.4", "9.5"]) assert.deepEqual(misra.get(rule), ["対象外", "―"], rule);
  const notes = chapter.slice(tables[1].index + tables[1][0].length, tables[2].index);
  assert.match(notes, /8\.3、8\.5、8\.6[^<]*結合時[^<]*手書きコード[^<]*引数名[^<]*定義の重複・不足/);
  assert.deepEqual(misra.get("2.7"), ["条件付許容", "○"]);
  assert.deepEqual(misra.get("Dir 4.1"), ["利用側確認", "○"]);
  assert.deepEqual(misra.get("Dir 4.13"), ["利用側確認", "×"]);
  assert.deepEqual(misra.get("Dir 4.15"), ["利用側確認", "×"]);
  assert.deepEqual(misra.get("Dir 4.7"), ["利用側確認", "○"]);
  for (const n of [8, 9, 10, 11, 12]) assert.deepEqual(misra.get("Dir 4." + n), ["是正", "○"]);
  assert.deepEqual(misra.get("Dir 4.6"), ["是正", "○"]);
  assert.deepEqual(misra.get("Dir 4.5"), ["是正", "○"]);
  assert.deepEqual(misra.get("Dir 4.4"), ["是正", "○"]);
  assert.deepEqual(misra.get("Dir 4.3"), ["対象外", "―"]);
  const chapter15 = [...misra.keys()].filter(id => id.startsWith("15."));
  assert.deepEqual(chapter15, ["15.1", "15.2", "15.3", "15.4", "15.5", "15.6", "15.7"]);
  for (const id of chapter15) {
    const policy = id === "15.2" || id === "15.3" ? ["対象外", "―"] : ["是正", "○"];
    assert.deepEqual(misra.get(id), policy, id);
  }
  const chapter16 = [...misra.keys()].filter(id => id.startsWith("16."));
  assert.deepEqual(chapter16, ["16.1", "16.2", "16.3", "16.4", "16.5", "16.6", "16.7"]);
  for (const id of chapter16) assert.deepEqual(misra.get(id), ["是正", "○"], id);
  for (const [n, size] of [[17, 13], [18, 10], [22, 20], [23, 8]]) {
    for (let i = 1; i <= size; i++) {
      const id = `${n}.${i}`;
      const excluded = n >= 22 || (n === 17 && i >= 9 && i <= 11) || ["17.6", "18.7", "18.8", "18.10"].includes(id);
      assert.deepEqual(misra.get(id), excluded ? ["対象外", "―"] : ["是正", "○"], id);
    }
  }
  for (const id of ["1.5", "7.5", "7.6", "8.15", "8.16", "8.17", "9.6", "9.7"]) {
    assert.deepEqual(misra.get(id), ["対象外", "―"], id);
  }
  for (const id of ["21.15", "21.18", "21.21", "21.24"]) assert.deepEqual(misra.get(id), ["是正", "○"], id);
  for (const id of ["21.16", "21.17", "21.19", "21.20", "21.22", "21.23", "21.25", "21.26"]) assert.deepEqual(misra.get(id), ["対象外", "―"], id);
  assert.deepEqual([...generated.keys()], ["GEN-001", "GEN-002", "GEN-003", "GEN-004"]);
  for (const [id, policy] of generated) {
    assert.deepEqual(policy, ["是正", "○"]);
    assert.ok(!local.has(id));
  }
  assert.ok(!local.has("TYPE-002"));
  assert.deepEqual([...barr.keys()], ["5.2.b", "5.4.b", "7.2.a", "8.4.a"]);
  assert.deepEqual(barr.get("5.4.b"), ["是正", "×"]);
  for (const [, check] of barr.values()) assert.equal(check, "×");
  for (const id of ["NUM-001", "NUM-002", "NAME-004", "COMMENT-001", "TYPE-001", "TYPE-003", "RETURN-001", "FUNC-001", "PTR-001", "PTR-002", "MEM-001", "LIB-001", "LIB-002", "LIB-003", "FLOW-001", "FLOW-002", "FLOW-003", "FLOW-004", "FLOW-005", "FLOW-006", "FLOW-007", "FLOW-008"]) {
    assert.deepEqual(local.get(id), ["是正", "○"], id);
  }
  assert.deepEqual(local.get("SIZE-01"), ["条件付許容", "×"]);
  assert.doesNotMatch(original, /^td:last-child, th:last-child/m);
});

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

function createEditorBuildFixture(t) {
  const build = path.join(root, "build");
  fs.mkdirSync(build, {recursive: true});
  const directory = fs.mkdtempSync(path.join(build, "regmap-license-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  for (const name of ["tools", "src/editor", "build/editor", "images", "quality"]) fs.mkdirSync(path.join(directory, name), {recursive: true});
  fs.cpSync(path.join(root, "src/editor/fonts"), path.join(directory, "src/editor/fonts"), {recursive: true});
  fs.cpSync(path.join(root, "images/readme"), path.join(directory, "images/readme"), {recursive: true});
  for (const name of ["tools/build-editor.mjs", "tools/render-editor-readme.mjs", "tools/check-decision-coverage.cjs", "src/editor/editor.template.html",
    "src/editor/standard-dictionary.json",
    "src/editor/forbidden-dictionary.json",
    "LICENSE", "README.md", "quality/library_rule.json", "quality/name_rules.json", "modbus-regmap-editor.html"]) {
    fs.copyFileSync(path.join(root, name), path.join(directory, name));
  }
  fs.writeFileSync(path.join(directory, "build/editor/editor.js"), script);
  const rebuild = () => spawnSync(process.execPath, ["tools/build-editor.mjs"], {cwd: directory, encoding: "utf8"});
  return {directory, rebuild};
}

test("dictionary rows keep variants together and show only distinct full names", t => {
  const {directory, rebuild} = createEditorBuildFixture(t);
  const entries = [
    {word: "read", variants: [], fullName: "read", japanese: "Read", kind: "verb", usedByGenerator: true},
    {word: "id", variants: ["ids"], fullName: "identifier", japanese: "ID", kind: "abbr", usedByGenerator: null},
    {word: "write", variants: ["written", "writing", "<&>"], fullName: "write", japanese: "Write", kind: "verb", usedByGenerator: true}
  ];
  fs.writeFileSync(path.join(directory, "src/editor/standard-dictionary.json"), JSON.stringify(entries));
  const result = rebuild();
  assert.equal(result.status, 0, result.stderr);
  const html = fs.readFileSync(path.join(directory, "modbus-regmap-editor.html"), "utf8");
  const body = html.match(/id="dictionary-standard-panel"[^>]*>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/)[1];
  const rows = [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)];
  assert.equal(rows.length, entries.length);
  for (const [i, {word, variants, fullName, japanese}] of entries.entries()) {
    const cells = [...rows[i][1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1].trim());
    assert.equal(cells.length, 5);
    assert.equal(cells[0], word);
    assert.deepEqual([...cells[1].matchAll(/<span\b[^>]*>(.*?)<\/span>/g)].map(m => m[1]), variants.map(escaped));
    if (!variants.length) assert.equal(cells[1], "");
    assert.equal(cells[2], japanese + (word === fullName ? "" : "<small>" + fullName + "</small>"));
  }
});

test("HTML rebuilding retains the documentation, license and saved definition on repeated builds", t => {
  const {directory, rebuild} = createEditorBuildFixture(t);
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

test("README callback examples keep value and pointer parameters const", () => {
  const readme = original.match(readmeSlot)[1].replace(/\s+/g, " ").replace(/\( /g, "(");
  assert.ok(readme.includes("modbus_port_request_send(const modbus_uint8_t * const p_frame, const uint16_t length)"));
  assert.ok(readme.includes("modbus_user_accept_slave_address(const modbus_uint8_t address)"));
  assert.ok(readme.includes("modbus_user_device_mode_updated(const modbus_register_update_source_t source)"));
  assert.ok(readme.includes("modbus_user_write_check_device_mode(const uint16_t current_value, const uint16_t new_value)"));
  assert.ok(readme.includes("modbus_user_write_check_thresholds(const uint16_t * const p_current_value, const uint16_t * const p_new_value, const uint16_t count)"));
  assert.ok(readme.includes("modbus_user_group_validate_alarms(const modbus_alarms_after_t * const p_after)"));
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
  assert.deepEqual(symbols.map(m => m[1]), ["独自方針", "是正", "条件付許容", "推奨", "利用側確認", "対象外", "○", "×", "―", "?"]);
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
      assert.ok(["独自方針", "是正", "条件付許容", "推奨", "利用側確認", "対象外", "?"].includes(policy), id);
      assert.ok(["○", "×", "―", "?"].includes(check), id);
      assert.equal(policy === "対象外", check === "―", id);
      if (id === "1.5.b") assert.match(description, /略語.*頭字語.*意味.*単語辞書.*バージョン管理.*レビュー/);
      if (id === "1.7.a") assert.match(description, /<code>auto<\/code>/);
      if (id === "1.7.b") assert.match(description, /<code>register<\/code>/);
      if (id === "1.7.c") assert.match(description, /<code>goto<\/code>.*FLOW-003/);
      if (id === "1.7.d") assert.match(description, /<code>continue<\/code>.*FLOW-005/);
      if (id === "1.8.a") assert.match(description, /内部関数.*ファイルスコープ変数.*<code>static<\/code>.*6\.2\.e.*LINK-001.*公開 API.*コールバック/);
      if (id === "1.8.b") assert.match(description, /仮引数自身.*<code>const<\/code>/);
      if (id === "1.8.c") assert.match(description, /<code>volatile<\/code>/);
      if (id === "2.1.a") assert.match(description, /C89.*<code>\/\* .* \*\/<\/code>/);
      if (id === "2.1.b") assert.match(description, /<code>\/\*<\/code>.*<code>\/\/<\/code>.*バックスラッシュ/);
      if (id === "2.1.c") assert.match(description, /COMMENT-001/);
      if (id === "2.2.b") assert.match(description, /直前.*同じ深さ.*字下げ.*工程の後に空行.*AI.*生成・修正・レビュー.*直す.*3\.3\.b.*3\.4\.a/);
      if (id === "2.2.c") assert.match(description, /自明.*行末コメント.*必要がある場合に限る.*識別用ラベルは残す/);
      if (id === "2.2.d") assert.match(description, /処理の複雑さ.*コメントの数と長さ/);
      if (id === "2.2.e") assert.match(description, /外部仕様.*名称.*版.*該当節.*@see.*レビュー/);
      if (id === "2.2.f") assert.match(description, /図.*版管理.*ファイル名.*表題/);
      if (id === "2.2.g") assert.match(description, /前提条件.*@pre.*コメント.*レビュー/);
      if (id === "2.2.h") assert.match(description, /レジスタ定義と生成器の仕様.*必要になった場合.*元の定義から直接生成.*全関数.*Doxygen.*求めない/);
      if (id === "2.2.i") assert.match(description, /@warning.*@note.*@todo.*COMMENT-002/);
      if (id === "COMMENT-002") assert.match(description, /@warning.*@note.*@todo.*@pre.*@see.*コロンなし.*要確認/);
      if (id === "3.1.a") assert.match(description, /if.*while.*for.*switch.*return.*半角スペースを1つ.*return;.*改行/);
      if (id === "3.1.b") assert.match(description, /代入演算子.*半角スペースを1つ.*3\.2\.c.*縦揃え/);
      if (id === "3.1.c") assert.match(description, /二項演算子.*算術.*比較.*シフト.*ビット.*論理.*前後.*半角スペースを1つ/);
      if (id === "3.1.d") assert.match(description, /単項演算子.*\+\+.*--.*!.*~.*オペランド.*空白を入れない/);
      if (id === "3.1.e") assert.match(description, /ポインタの宣言.*戻り値.*前後.*半角スペースを1つ.*単項演算子.*オペランド/);
      if (id === "3.1.f") assert.match(description, /三項演算子.*<code>\?<\/code>.*<code>:<\/code>.*前後.*半角スペースを1つ/);
      if (id === "3.1.g") assert.match(description, /メンバー参照.*<code>\.<\/code>.*<code>-&gt;<\/code>.*前後/);
      if (id === "3.1.h") assert.match(description, /添字.*直前.*角括弧の内側.*他の規則/);
      if (id === "3.1.i") assert.match(description, /丸括弧の内側.*直後.*直前/);
      if (id === "3.1.j") assert.match(description, /関数定義.*関数名.*半角スペースを1つ.*プロトタイプ宣言.*呼び出し.*詰める/);
      if (id === "3.1.k") assert.match(description, /宣言・定義・呼び出し.*引数.*カンマ.*半角スペースを1つ.*行末/);
      if (id === "3.1.l") assert.match(description, /<code>for<\/code>.*<code>;<\/code>.*半角スペースを1つ/);
      if (id === "3.1.m") assert.match(description, /文末.*<code>;<\/code>.*直前.*<code>for<\/code>.*対象外/);
      if (id === "3.2.a") assert.match(description, /変数宣言.*変数名の先頭.*初期化.*=/);
      if (id === "3.2.b") assert.match(description, /構造体・共用体.*メンバー名の先頭.*縦に揃える/);
      if (id === "3.2.c") assert.match(description, /同じ階層.*1行完結.*複合代入.*演算子の先頭/);
      if (id === "3.2.d") assert.match(description, /プリプロセッサ指令.*<code>#<\/code>.*1列目/);
      if (id === "3.3.a") assert.match(description, /1行に複数の文.*for.*セミコロン/);
      if (id === "3.3.b") assert.match(description, /変数宣言群.*制御文.*空行を1行/);
      if (id === "3.3.c") assert.match(description, /End of file.*LF1つ.*独自方針.*自動検査/);
      if (id === "3.4.a") assert.match(description, /インデント.*4の倍数/);
      if (id === "3.4.b") assert.match(description, /case.*default.*switch.*1段.*さらに1段.*break;.*同じ桁/);
      if (id === "3.4.c") assert.match(description, /折り返す.*まとまり.*継続行/);
      if (id === "3.5.a") assert.match(description, /タブ文字.*エスケープ表記.*<code>\\t<\/code>/);
      if (id === "3.6.a") assert.match(description, /改行.*LF.*CR .*CRLF.*末尾.*LF/);
      if (id === "4.1.a") assert.match(description, /拡張子を除く.*英小文字.*数字.*アンダースコア/);
      if (id === "4.1.b") assert.match(description, /先頭8文字.*<code>\.c<.*<code>\.h<.*ファイル名全体.*一意性.*自動検査/);
      if (id === "4.1.c") assert.match(description, /C\/C\+\+標準ライブラリ.*同名/);
      if (id === "4.2.a") assert.match(description, /modbus_slave\.c.*用途別/);
      if (id === "4.2.b") assert.match(description, /一意.*インクルードガード.*PP-001/);
      if (id === "4.2.c") assert.match(description, /レビュー.*extern.*変数宣言.*記憶領域.*自動検査/);
      if (id === "4.2.d") assert.match(description, /公開ヘッダー.*内部ヘッダー.*直接・間接/);
      if (id === "4.3.a") assert.match(description, /責務.*Modbus Slave.*レビュー/);
      if (id === "4.3.b") assert.match(description, /型・定数・マクロ.*静的データ.*全内部関数のプロトタイプ.*公開関数定義.*内部関数定義.*機能別/);
      if (id === "4.3.c") assert.match(description, /用途別.*定義より先にヘッダー.*自動検査/);
      if (id === "4.3.d") assert.match(description, /絶対パス.*PP-003/);
      if (id === "4.3.e") assert.match(description, /未使用.*ヘッダー/);
      if (id === "5.1.a") assert.match(description, /英小文字.*数字.*アンダースコア.*_t.*自動検査/);
      if (id === "5.1.b") assert.match(description, /構造体.*共用体.*列挙型.*typedef.*匿名/);
      if (id === "5.3.a") assert.match(description, /ビットフィールド.*禁止.*TYPE-001/);
      if (id === "5.3.b") assert.match(description, /ビット演算.*本質型.*符号なし.*整数昇格/);
      if (id === "5.4.a") assert.match(description, /整数型.*固定小数点.*通信.*NVM.*共通処理.*FLOAT32/);
      if (id === "5.5.a") assert.match(description, /構造体.*共用体.*バイト列.*直接変換.*禁止.*自動検査/);
      if (id === "5.6.a") assert.match(description, /フラグ.*modbus_bool_t.*自動検査/);
      if (id === "6.1.a") assert.match(description, /関数形式マクロ.*C\/C\+\+.*キーワード.*interrupt.*NAME-002/);
      if (id === "6.1.b") assert.match(description, /関数形式マクロ.*標準ライブラリ.*同じ名前.*NAME-002/);
      if (id === "6.1.e") assert.match(description, /コールバック.*英大文字/);
      if (id === "6.1.f") assert.match(description, /マクロ名.*英小文字/);
      if (id === "6.1.g") assert.match(description, /アンダースコア.*自動検査.*レビュー/);
      if (id === "6.1.h") assert.match(description, /関数名.*処理の内容と対象.*レビュー/);
      if (id === "6.1.i") assert.match(description, /公開関数名.*modbus_.*登録名.*重複.*許容/);
      if (id === "6.2.a") assert.match(description, /1関数.*印刷.*1ページ.*100行以内.*行数だけで分割を求めず.*SIZE-01.*別の基準/);
      if (id === "6.2.b") assert.match(description, /生成器.*印刷レイアウト.*改ページ.*印刷側で調整/);
      if (id === "6.2.c") assert.match(description, /値を返す関数.*末尾.*式付き.*return.*1つ.*void.*自然終了.*末尾.*return;.*1つ.*途中.*複数.*禁止.*MISRA C:2012 Rule 15\.5.*個数と位置.*自動検査/);
      if (id === "6.2.d") assert.match(description, /公開 API.*定義より前.*用途別の公開ヘッダー.*プロトタイプ宣言.*内部専用ヘッダーだけ.*認めない.*4\.3\.c.*宣言先.*自動検査/);
      if (id === "6.2.e") assert.match(description, /内部関数.*modbus_slave\.c.*プロトタイプ宣言.*関数定義.*static.*自動検査/);
      if (id === "7.1.e") assert.match(description, /変数名.*ループカウンタ.*3文字以上.*自動検査/);
      if (id === "7.1.f") assert.match(description, /変数名.*英大文字.*使わない/);
      if (id === "7.1.g") assert.match(description, /ビット幅.*要素数.*識別.*数字.*許容.*レビュー/);
      if (id === "7.1.h") assert.match(description, /アンダースコア.*連続.*末尾.*自動検査.*レビュー/);
      if (id === "7.1.i") assert.match(description, /用途.*対象.*単位.*添字.*レビュー/);
      if (id === "7.1.j") assert.match(description, /外部リンケージ.*禁止.*static.*接頭辞.*s_.*NAME-005.*NAME-006.*LINK-001/);
      if (id === "NAME-005") assert.match(description, /ファイル内.*関数内.*static.*const.*s_/);
      if (id === "NAME-006") assert.match(description, /変数.*仮引数.*メンバー.*g_.*始めない/);
      if (id === "LINK-001") assert.match(description, /外部リンケージ.*変数.*宣言・定義.*禁止.*関数.*対象外/);
      if (id === "6.1.d") assert.match(description, /公開 API.*コールバック.*内部関数.*31文字.*許容.*自動短縮しない/);
      if (id === "6.1.c") assert.match(description, /関数形式マクロ.*先頭.*アンダースコア.*NAME-001/);
      if (id === "5.6.b") assert.match(description, /比較演算子.*キャスト.*禁止/);
      if (id === "5.5.b") assert.match(description, /ビットフィールド.*TYPE-001.*ビットマスク/);
      if (id === "5.4.b") assert.match(description, /modbus_float32_t.*接尾辞.*等値.*自動検査.*非有限値/);
      if (id === "5.3.c") assert.match(description, /比較.*算術.*符号付き.*符号なし.*シフト量.*接尾辞.*U/);
      if (id === "5.2.a") assert.match(description, /固定幅.*modbus_uint8_t.*TYPE-003.*自動検査/);
      if (id === "5.2.b") assert.match(description, /short.*long.*禁止.*TYPE-003/);
      if (id === "5.2.c") assert.match(description, /char.*文字列.*unsigned char.*modbus_uint8_t.*自動検査/);
      if (id === "5.1.c") assert.match(description, /公開ヘッダー.*modbus_/);
      if (id === "4.4.a") assert.match(description, /テンプレート.*先頭コメント.*ファイル名.*生成器名.*直接編集禁止.*自動検査/);
      if (id === "4.3.f") assert.match(description, /Cファイル.*#include.*PP-003/);
      if (id === "4.1.d") assert.match(description, /main.*生成しない/);
      if (id === "3.6.b") assert.match(description, /LF.*FF.*ASCII制御文字.*DEL.*3\.5\.a.*3\.6\.a/);
      if (id === "8.1.a") assert.match(description, /変数は1つ.*宣言子/);
      if (id === "8.2.a") assert.match(description, /<code>if<\/code>.*<code>else if<\/code>.*短い分岐を先に/);
      if (id === "8.2.b") assert.match(description, /最大2段.*<code>else if<\/code>/);
      if (id === "8.2.c") assert.match(description, /条件式内.*代入.*Rule 13\.4/);
      if (id === "8.2.d") assert.match(description, /<code>else if<\/code>.*<code>else<\/code>.*@no_action.*Rule 15\.7.*FLOW-001/);
      if (id === "8.3.a") assert.match(description, /<code>break<\/code>.*<code>case<\/code>.*<code>default<\/code>.*同じ桁/);
      if (id === "8.3.b") assert.match(description, /<code>switch<\/code>.*<code>default<\/code>.*@no_action.*Rule 16\.4.*FLOW-002/);
      if (id === "8.3.c") assert.match(description, /フォールスルー.*禁止.*ラベル.*Rule 16\.3.*FLOW-006/);
      if (id === "8.4.a") assert.match(description, /<code>for<\/code>.*<code>while<\/code>.*<code>do-while<\/code>.*開始・終了条件.*更新幅/);
      if (id === "8.4.b") assert.match(description, /制御式.*代入.*第1句.*初期化.*第3句.*更新/);
      if (id === "8.4.c") assert.match(description, /無限ループ.*<code>for \(;;\)<\/code>/);
      if (id === "8.4.d") assert.match(description, /空ループ.*波括弧.*理由.*コメント/);
      if (id === "8.5.a") assert.match(description, /1\.7\.c.*<code>goto<\/code>.*FLOW-003/);
      if (id === "8.5.b") assert.match(description, /abort.*exit.*setjmp.*longjmp.*LIB-001.*PP-003/);
      if (id === "8.6.a") assert.match(description, /<code>==<\/code>.*定数を左辺/);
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
  assert.deepEqual([...barr.keys()], ["1.1.a", "1.1.b", "1.1.c", "1.1.d", "1.2.a", "1.3.a", "1.3.b", "1.4.a", "1.4.b", "1.5.a", "1.5.b", "1.6.a", "1.7.a", "1.7.b", "1.7.c", "1.7.d", "1.8.a", "1.8.b", "1.8.c", "2.1.a", "2.1.b", "2.1.c", "2.2.a", "2.2.b", "2.2.c", "2.2.d", "2.2.e", "2.2.f", "2.2.g", "2.2.h", "2.2.i", "3.1.a", "3.1.b", "3.1.c", "3.1.d", "3.1.e", "3.1.f", "3.1.g", "3.1.h", "3.1.i", "3.1.j", "3.1.k", "3.1.l", "3.1.m", "3.2.a", "3.2.b", "3.2.c", "3.2.d", "3.3.a", "3.3.b", "3.3.c", "3.4.a", "3.4.b", "3.4.c", "3.5.a", "3.6.a", "3.6.b", "4.1.a", "4.1.b", "4.1.c", "4.1.d", "4.2.a", "4.2.b", "4.2.c", "4.2.d", "4.3.a", "4.3.b", "4.3.c", "4.3.d", "4.3.e", "4.3.f", "4.4.a", "5.1.a", "5.1.b", "5.1.c", "5.2.a", "5.2.b", "5.2.c", "5.3.a", "5.3.b", "5.3.c", "5.4.a", "5.4.b", "5.5.a", "5.5.b", "5.6.a", "5.6.b", "6.1.a", "6.1.b", "6.1.c", "6.1.d", "6.1.e", "6.1.f", "6.1.g", "6.1.h", "6.1.i", "6.2.a", "6.2.b", "6.2.c", "6.2.d", "6.2.e", "6.2.f", "6.3.a", "6.3.b", "6.4.a", "6.5.a", "6.5.b", "6.5.c", "6.5.d", "7.1.a", "7.1.b", "7.1.c", "7.1.d", "7.1.e", "7.1.f", "7.1.g", "7.1.h", "7.1.i", "7.1.j", "7.1.k", "7.1.l", "7.1.m", "7.1.n", "7.1.o", "7.2.a", "7.2.b", "7.2.c", "7.2.d", "8.1.a", "8.2.a", "8.2.b", "8.2.c", "8.2.d", "8.3.a", "8.3.b", "8.3.c", "8.4.a", "8.4.b", "8.4.c", "8.4.d", "8.5.a", "8.5.b", "8.6.a"]);
  assert.deepEqual(barr.get("4.1.b"), ["独自方針", "×"]);
  assert.deepEqual(barr.get("4.1.d"), ["対象外", "―"]);
  for (const id of ["5.1.a", "5.2.a", "5.2.c", "5.4.b", "5.5.a", "5.6.a", "6.1.d", "7.1.d", "7.1.j", "7.1.o"]) assert.deepEqual(barr.get(id), ["独自方針", "×"], id);
  assert.deepEqual(barr.get("4.3.c"), ["独自方針", "×"]);
  assert.deepEqual(barr.get("4.2.a"), ["独自方針", "×"]);
  assert.deepEqual(barr.get("3.3.c"), ["独自方針", "×"]);
  assert.deepEqual(barr.get("1.1.a"), ["独自方針", "×"]);
  for (const id of ["2.2.h", "2.2.i"]) assert.deepEqual(barr.get(id), ["独自方針", "×"], id);
  assert.deepEqual(barr.get("7.1.g"), ["条件付許容", "×"]);
  assert.deepEqual(barr.get("1.5.a"), ["独自方針", "○"]);
  for (const id of ["1.2.a", "1.4.b", "1.6.a"]) assert.deepEqual(barr.get(id), ["条件付許容", "○"], id);
  for (const id of ["1.1.c", "1.1.d", "1.3.a", "1.3.b", "1.4.a", "1.7.a", "1.7.b", "1.7.c", "1.7.d", "1.8.a", "1.8.b", "2.1.b", "2.1.c", "3.1.a", "3.1.b", "3.1.c", "3.1.d", "3.1.e", "3.1.f", "3.1.g", "3.1.h", "3.1.i", "3.1.j", "3.1.k", "3.1.l", "3.1.m", "3.2.a", "3.2.b", "3.2.c", "3.2.d", "3.3.a", "3.3.b", "3.4.a", "3.4.b", "3.5.a", "3.6.a", "3.6.b", "4.1.a", "4.1.c", "4.2.b", "4.2.c", "4.2.d", "4.3.b", "4.3.d", "4.3.e", "4.3.f", "4.4.a", "5.1.b", "5.1.c", "5.2.b", "5.3.a", "5.3.b", "5.3.c", "5.5.b", "5.6.b", "6.1.a", "6.1.b", "6.1.c", "6.1.e", "6.1.f", "6.1.g", "6.1.i", "6.2.c", "6.2.d", "6.2.e", "6.2.f", "6.3.a", "7.1.a", "7.1.b", "7.1.c", "7.1.e", "7.1.f", "7.1.h", "7.1.k", "7.1.l", "7.1.m", "7.2.c", "7.2.d", "8.1.a", "8.2.b", "8.2.c", "8.2.d", "8.3.a", "8.3.b", "8.3.c", "8.4.a", "8.4.b", "8.4.c", "8.4.d", "8.5.a", "8.5.b", "8.6.a"]) assert.deepEqual(barr.get(id), ["是正", "○"], id);
  assert.deepEqual(barr.get("1.8.c"), ["利用側確認", "×"]);
  assert.deepEqual(barr.get("2.1.a"), ["対象外", "―"]);
  assert.deepEqual(barr.get("6.2.b"), ["対象外", "―"]);
  for (const id of ["1.1.b", "6.3.b", "6.4.a", "6.5.a", "6.5.b", "6.5.c", "6.5.d", "7.1.n"]) assert.deepEqual(barr.get(id), ["対象外", "―"], id);
  for (const id of ["2.2.a", "2.2.b", "2.2.c", "2.2.d", "2.2.f", "3.4.c", "5.4.a", "6.1.h", "6.2.a", "7.1.i", "7.2.b", "8.2.a"]) assert.deepEqual(barr.get(id), ["推奨", "×"], id);
  for (const id of ["1.5.b", "2.2.e", "2.2.g", "4.3.a", "7.2.a"]) assert.deepEqual(barr.get(id), ["是正", "×"], id);
  for (const id of ["NUM-001", "NUM-002", "NAME-004", "NAME-005", "NAME-006", "NAME-007", "LINK-001", "COMMENT-001", "COMMENT-002", "TYPE-001", "TYPE-003", "RETURN-001", "FUNC-001", "PTR-001", "PTR-002", "MEM-001", "LIB-001", "LIB-002", "LIB-003", "FLOW-001", "FLOW-002", "FLOW-003", "FLOW-004", "FLOW-005", "FLOW-006", "FLOW-007", "FLOW-008"]) {
    assert.deepEqual(local.get(id), ["是正", "○"], id);
  }
  assert.deepEqual(local.get("SIZE-01"), ["条件付許容", "×"]);
  assert.doesNotMatch(original, /^td:last-child, th:last-child/m);
});

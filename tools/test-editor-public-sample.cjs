const test = require("node:test");
const assert = require("node:assert/strict");
const {isDeepStrictEqual} = require("node:util");
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {inspectHtml} = require("./check-html.cjs");

test("distribution HTML contains only the public sample draft", () => {
  const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
  // Pin the entire published JSON, including fields ignored by draft migration.
  // Review sample edits before changing this digest. Never print the draft on failure.
  const drafts = [...html.matchAll(/<script\b[^>]*\bid="html-project-data"[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(drafts.length, 1);
  assert.equal(createHash("sha256").update(drafts[0][1]).digest("hex"),
    "48054dbe30782482ad742c19492637d3986d43eafd1f2352bf6f4253cd67b8ff",
    "Unreviewed saved definition. Do not publish this HTML.");
  const {context} = inspectHtml(html);
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.ok(isDeepStrictEqual(plain(context.savedDraft.project), plain(context.sampleProject())),
    "Saved definition differs from the generator sample.");
});

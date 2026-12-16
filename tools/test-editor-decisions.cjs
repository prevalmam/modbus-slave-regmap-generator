"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function catalog(file) {
  const html = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  const blocks = [...html.matchAll(/<script id="modbus-design-decisions" type="application\/json">([^<]+)<\/script>/g)];
  assert.equal(blocks.length, 1, file);
  return JSON.parse(blocks[0][1]);
}

const data = catalog("modbus-regmap-editor.html");

test("the standalone editor carries the template's decision catalog independently of the draft", () => {
  assert.deepEqual(data, catalog("src/editor/editor.template.html"));
  assert.equal(data.schema_version, 1);
  assert.equal(data.otherwise, "review_required");
  assert.deepEqual(data.decisions, {
    false_positive: "誤検知", accepted: "許容対象", action_required: "要対応", review_required: "要確認"
  });
  const ids = new Set();
  const rules = new Set();
  for (const rule of data.rules) {
    assert(!rules.has(rule.rule));
    rules.add(rule.rule);
    assert.ok(Object.hasOwn(data.categories, rule.category));
    assert.equal(rule.category, rule.rule === "7.3" ? "tool_false_positive" : "design_acceptance");
    for (const value of [rule.rule, rule.target, rule.design, rule.reason]) assert(value.trim());
    for (const s of rule.scenarios) {
      assert.match(s.id, /^[a-z][a-z0-9_]*$/);
      assert(!ids.has(s.id));
      ids.add(s.id);
      assert(s.title.trim());
      for (const step of [s.given, s.when]) {
        assert(step.text.trim());
        assert(Object.keys(step.facts).length);
      }
      assert(Object.hasOwn(data.decisions, s.then.decision));
    }
  }
});

function casesFor(number) {
  return data.rules.find(r => r.rule === number).scenarios
    .map(s => [s.given.facts, s.when.facts, s.then.decision]);
}

test("2.5 distinguishes public size macros, the BUSY hook contract and internal macros", () => {
  const unused = {analysis_scope: "integrated", diagnostic: "unused_macro"};
  const sizes = data.rules.find(r => r.rule === "2.5").scenarios.filter(s => s.given.facts.macro_type === "public_size");
  assert.deepEqual(sizes.map(s => s.id), ["public_size_macro_generated_only", "public_size_macro"]);
  assert.ok(sizes.every(s => s.then.reason.trim()));
  assert.deepEqual(casesFor("2.5"), [
    [{macro_type: "public_size"}, {analysis_scope: "generated_only", diagnostic: "unused_macro"}, "accepted"],
    [{macro_type: "public_size"}, unused, "accepted"],
    [{macro_type: "busy_callback_constant", macro_name: "MB_TRUE", busy_callback_declared: true},
      {analysis_scope: "generated_only", diagnostic: "unused_macro"}, "accepted"],
    [{macro_type: "internal"}, unused, "action_required"]
  ]);
});

test("5.2 requires an explicit identifier comparison", () => {
  const names = {name_kind: "internal_identifier", shared_prefix: true};
  const api = {name_kind: "public_api", shared_prefix: true};
  assert.deepEqual(casesFor("5.2"), [
    [names, {distinguishable: true}, "accepted"],
    [names, {distinguishable: false}, "action_required"],
    [api, {analysis_scope: "generated_only", required_prefix_verified: true}, "accepted"],
    [api, {analysis_scope: "integrated", distinguishable: "unknown"}, "review_required"],
    [api, {analysis_scope: "integrated", distinguishable: true}, "accepted"],
    [api, {analysis_scope: "integrated", distinguishable: false}, "action_required"]
  ]);
});

test("5.4 separates the generated prefix report from the consuming project's checks", () => {
  const names = {name_kind: "macro_name", shared_prefix: true};
  assert.deepEqual(casesFor("5.4"), [
    [names, {analysis_scope: "generated_only", required_prefix_verified: true}, "accepted"],
    [names, {analysis_scope: "integrated", distinguishable: "unknown"}, "review_required"],
    [names, {analysis_scope: "integrated", distinguishable: true}, "accepted"],
    [names, {analysis_scope: "integrated", distinguishable: false}, "action_required"]
  ]);
});

test("8.7 accepts generated public APIs and retains review for unresolved integration needs", () => {
  const scenarios = data.rules.find(r => r.rule === "8.7").scenarios;
  assert.deepEqual(scenarios.map(s => s.id), ["public_api_generated_only", "public_api_unreferenced"]);
  assert.ok(scenarios[0].then.reason.trim());
  const api = {function_role: "public_api"};
  assert.deepEqual(casesFor("8.7"), [
    [api, {analysis_scope: "generated_only", diagnostic: "external_linkage"}, "accepted"],
    [api, {analysis_scope: "integrated", external_reference: false, public_need: "unconfirmed"}, "review_required"]
  ]);
});

test("21.16 accepts only a fully defined register representation at write commit", () => {
  const commit = {operation: "commit_write_values", comparison: "memcmp"};
  assert.deepEqual(casesFor("21.16"), [
    [commit, {complete_defined_representation: true}, "accepted"],
    [commit, {complete_defined_representation: false}, "action_required"]
  ]);
  assert.equal(data.otherwise, "review_required");
});

test("7.3 requires an identified token at the reported location and keeps actual suffixes actionable", () => {
  assert.deepEqual(data.categories, {
    design_acceptance: "設計上の許容", tool_false_positive: "解析ツールの誤検知"
  });
  assert.deepEqual(casesFor("7.3"), [
    [{tool: "cppcheck", tool_version: "2.23.0", diagnostic: "misra-c2012-7.3"},
      {token_kind: "identifier", source_location_verified: true}, "false_positive"],
    [{token_kind: "integer_constant", source_location_verified: true},
      {suffix_contains_lowercase_l: true}, "action_required"]
  ]);
  assert.equal(data.otherwise, "review_required");
});

test("the generator review criterion stays separate from MISRA decisions", () => {
  const rule = data.generator_rules.find(r => r.rule === "SIZE-01");
  assert.ok(!data.rules.some(r => r.rule === rule.rule));
  for (const s of rule.scenarios) {
    assert.deepEqual(s.given.facts, {
      function: "modbus_reg_update_notify_master_write", statements_gt: 50, cognitive_complexity_gt: 25
    });
  }
  assert.deepEqual(rule.scenarios.map(s => [s.when.facts.independent_ordered_notifications_only, s.then.decision]),
    [[true, "accepted"], [false, "action_required"]]);
});

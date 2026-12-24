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
  for (const rule of [...data.rules, ...data.barr_rules]) {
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

function casesFor(number, rules = data.rules) {
  return rules.find(r => r.rule === number).scenarios
    .map(s => [s.given.facts, s.when.facts, s.then.decision]);
}

test("2.5 distinguishes sizes, the BUSY contract, register indices and internal macros", () => {
  const unused = {analysis_scope: "integrated", diagnostic: "unused_macro"};
  const sizes = data.rules.find(r => r.rule === "2.5").scenarios.filter(s => s.given.facts.macro_type === "public_size");
  assert.deepEqual(sizes.map(s => s.id), ["public_size_macro_generated_only", "public_size_macro"]);
  assert.ok(sizes.every(s => s.then.reason.trim()));
  assert.deepEqual(casesFor("2.5"), [
    [{macro_type: "public_size"}, {analysis_scope: "generated_only", diagnostic: "unused_macro"}, "accepted"],
    [{macro_type: "public_size"}, unused, "accepted"],
    [{macro_type: "busy_callback_constant", macro_name: "MODBUS_TRUE", busy_callback_declared: true},
      {analysis_scope: "generated_only", diagnostic: "unused_macro"}, "accepted"],
    [{macro_type: "register_index"}, {analysis_scope: "generated_only", diagnostic: "unused_macro"}, "accepted"],
    [{macro_type: "internal"}, unused, "action_required"]
  ]);
});

test("2.7 accepts only explicit non-use for an interface shared across configurations", () => {
  assert.deepEqual(casesFor("2.7"), [
    [{shared_signature: true, used_in_other_configuration: true},
      {unused_reason: "configuration", explicit_void: true}, "accepted"],
    [{required_in_configuration: true}, {unused_reason: "missing_processing"}, "action_required"],
    [{all_configurations_reviewed: true}, {unused_reason: "never_used"}, "action_required"],
    [{explicit_void: true}, {unused_reason: "warning_only"}, "action_required"]
  ]);
});

test("BARR-C 1.2.a limits acceptance to individual lines with indivisible content", () => {
  assert.deepEqual(casesFor("1.2.a", data.barr_rules), [
    [{line_form: "long_operand"}, {over_80: true}, "accepted"],
    [{line_form: "long_declarator"}, {over_80: true}, "accepted"],
    [{line_form: "long_macro"}, {over_80: true}, "accepted"],
    [{line_form: "line_too_long"}, {over_80: true}, "action_required"]
  ]);
});

test("BARR-C 1.4.b only accepts intermediate results in same-operator chains", () => {
  const rule = data.barr_rules.find(r => r.rule === "1.4.b");
  assert.deepEqual(rule.scenarios.filter(s => s.then.decision === "accepted").map(s => s.id), ["logical_chain"]);
  assert.deepEqual(casesFor("1.4.b", data.barr_rules), [
    [{same_logical_operator: true}, {intermediate_parentheses: false}, "accepted"],
    [{same_logical_operator: false}, {intermediate_parentheses: false}, "action_required"],
    [{operand_requires_parentheses: true}, {operand_parentheses: false}, "action_required"]
  ]);
});

test("BARR-C 1.6.a has exactly four shared cast rationales and flags missing comments", () => {
  const rule = data.barr_rules.find(r => r.rule === "1.6.a");
  const accepted = ["widening", "masked", "discard", "constant"];
  assert.deepEqual(rule.scenarios.filter(s => s.then.decision === "accepted").map(s => s.id), accepted);
  assert.deepEqual(casesFor("1.6.a", data.barr_rules), [
    ...accepted.map(cast_form => [{cast_form}, {value_verified: true}, "accepted"]),
    [{cast_form: "other"}, {reason_comment: false}, "action_required"]
  ]);
  for (const scenario of rule.scenarios) assert.ok(scenario.then.reason.trim());
});

test("BARR-C 7.1.g accepts identifying numbers and rejects redundant declared properties", () => {
  assert.deepEqual(casesFor("7.1.g", data.barr_rules), [
    [{meaning: "identifier"}, {distinguishes_target: true}, "accepted"],
    [{meaning: "storage_type"}, {distinguishes_target: true}, "accepted"],
    [{meaning: "declared_property"}, {distinguishes_target: false}, "action_required"]
  ]);
});

test("conditional policies require one matching, complete acceptance BDD within each rule family", () => {
  const {checkDecisionCoverage} = require("./check-decision-coverage.cjs");
  const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
  const ids = checkDecisionCoverage(html);
  assert.ok(ids.includes("7.1.g"));
  assert.ok(ids.includes("2.7") && ids.includes("5.1") && ids.includes("1.2.a") && ids.includes("1.4.b") && ids.includes("1.6.a") && ids.includes("SIZE-01"));
  assert.ok(!ids.includes("7.3"));
  function edit(change) {
    const copy = structuredClone(data);
    change(copy, copy.rules.find(r => r.rule === "2.7"));
    return html.replace(/(<script id="modbus-design-decisions" type="application\/json">)[^<]+/,
      (_, start) => start + JSON.stringify(copy));
  }
  for (const change of [
    (c, rule) => c.rules.splice(c.rules.indexOf(rule), 1),
    (c, rule) => c.rules.push(rule),
    (_, rule) => { rule.reason = " "; },
    (_, rule) => { rule.scenarios[0].given.text = ""; },
    (_, rule) => { rule.scenarios[0].when.facts = {}; },
    (_, rule) => { rule.scenarios[0].then.decision = "action_required"; },
    (_, rule) => { rule.category = "tool_false_positive"; }
  ]) assert.throws(() => checkDecisionCoverage(edit(change)), /2\.7/);
  assert.throws(() => checkDecisionCoverage(edit(c => { c.barr_rules = []; })), /1\.2\.a/);
  assert.throws(() => checkDecisionCoverage(edit(c => {
    c.barr_rules = c.barr_rules.filter(r => r.rule !== "1.4.b");
  })), /1\.4\.b/);
  assert.throws(() => checkDecisionCoverage(edit(c => {
    c.barr_rules = c.barr_rules.filter(r => r.rule !== "1.6.a");
  })), /1\.6\.a/);
  assert.throws(() => checkDecisionCoverage(edit(c => {
    c.barr_rules = c.barr_rules.filter(r => r.rule !== "7.1.g");
  })), /7\.1\.g/);
  assert.throws(() => checkDecisionCoverage(edit(c => { c.generator_rules = []; })), /SIZE-01/);
  const changed = html.replace(/(>2\.7<\/td>\s*<td[^>]*>)条件付許容/, "$1是正");
  assert.throws(() => checkDecisionCoverage(changed), /2\.7/);
  const unpaired = html.replace(/(>5\.4\.b<\/td>\s*<td[^>]*>)独自方針/, "$1条件付許容");
  assert.notEqual(unpaired, html);
  assert.throws(() => checkDecisionCoverage(unpaired), /5\.4\.b/);
});

test("5.1 requires separate evidence for generated names and integrated external identifiers", () => {
  const api = {name_kind: "public_api", shared_prefix: true};
  assert.deepEqual(casesFor("5.1"), [
    [api, {analysis_scope: "generated_only", required_prefix_verified: true}, "accepted"],
    [api, {analysis_scope: "integrated", distinguishable: "unknown"}, "review_required"],
    [api, {analysis_scope: "integrated", distinguishable: true}, "accepted"],
    [api, {analysis_scope: "integrated", distinguishable: false}, "action_required"]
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

test("8.9 limits acceptance to the generated register table and numeric parameter tables", () => {
  assert.deepEqual(casesFor("8.9"), [
    [{object_role: "numeric_parameter_table"},
      {analysis_scope: "generated_only", diagnostic: "single_function_reference"}, "accepted"],
    [{object_role: "register_table"},
      {analysis_scope: "generated_only", diagnostic: "single_function_reference"}, "accepted"]
  ]);
});

test("10.5 no longer needs a casting exception", () => {
  assert.ok(!data.rules.some(rule => rule.rule === "10.5"));
});

test("no design decision authorizes memcmp for a register write", () => {
  assert.ok(!data.rules.some(rule => rule.rule === "21.16"));
  assert.doesNotMatch(JSON.stringify(data), /\bmemcmp\b/);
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
      function: "modbus_register_update_notify_master_write", statements_gt: 50, cognitive_complexity_gt: 25
    });
  }
  assert.deepEqual(rule.scenarios.map(s => [s.when.facts.independent_ordered_notifications_only, s.then.decision]),
    [[true, "accepted"], [false, "action_required"]]);
});

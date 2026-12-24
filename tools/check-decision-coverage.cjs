"use strict";
const fs = require("node:fs");

// Only the generated README's fixed four-column policy tables are read.
// Keep the rule families separate, including when two IDs look alike.
function checkDecisionCoverage(html) {
  const article = html.match(/<article class="readme-article">([\s\S]*?)<\/article>/)?.[1];
  const blocks = [...html.matchAll(/<script id="modbus-design-decisions" type="application\/json">([^<]+)<\/script>/g)];
  if (!article || blocks.length !== 1) throw Error("READMEまたは設計判断集を特定できません");
  const catalog = JSON.parse(blocks[0][1]);
  const matched = [];
  const sections = [
    ["11.1 MISRA C:2012", catalog.rules],
    ["11.2 BARR-C:2018", catalog.barr_rules],
    ["11.3 独自規約", catalog.generator_rules],
    ["11.4 生成器固有の整合性検査", []]
  ];
  for (const [heading, rules] of sections) {
    const parts = article.split(`<h3>${heading}</h3>`);
    const body = parts[1]?.split("<h3>")[0].match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1];
    if (parts.length !== 2 || !body || !Array.isArray(rules)) throw Error(`${heading} の規則表または設計判断集がありません`);
    const policies = new Map();
    for (const [, row] of body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1].trim());
      const [id, policy] = cells;
      if (cells.length !== 4 || !id || !policy || policies.has(id)) throw Error(`${heading} ${id} の行が不正または重複しています`);
      policies.set(id, policy);
    }
    if (!policies.size) throw Error(`${heading} の規則がありません`);
    for (const [id, policy] of policies) {
      if (policy !== "条件付許容") continue;
      const entries = rules.filter(r => r.rule === id);
      const rule = entries[0];
      if (entries.length !== 1 || rule.category !== "design_acceptance" ||
          !text(rule.reason) || !Array.isArray(rule.scenarios) ||
          !rule.scenarios.some(s => s?.then?.decision === "accepted") ||
          !rule.scenarios.every(s => validScenario(s, catalog.decisions))) {
        throw Error(`${heading} ${id} の条件付許容には、根拠と許容シナリオを持つBDDが1件必要です`);
      }
      matched.push(id);
    }
    for (const rule of rules) {
      if (rule.category === "design_acceptance" && policies.get(rule.rule) !== "条件付許容") {
        throw Error(`${heading} ${rule.rule} のBDDに対応する条件付許容がREADMEにありません`);
      }
    }
  }
  return matched;
}

const text = value => typeof value === "string" && value.trim().length > 0;
function validScenario(s, decisions) {
  return text(s?.id) && text(s.title) && [s.given, s.when].every(step =>
    text(step?.text) && step.facts && typeof step.facts === "object" &&
    !Array.isArray(step.facts) && Object.keys(step.facts).length > 0
  ) && Object.hasOwn(decisions, s.then?.decision);
}

if (require.main === module) {
  try {
    const file = process.argv[2] || "modbus-regmap-editor.html";
    const rules = checkDecisionCoverage(fs.readFileSync(file, "utf8"));
    console.log(JSON.stringify({ok: true, rules}));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = {checkDecisionCoverage};

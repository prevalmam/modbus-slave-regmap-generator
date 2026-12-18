"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {inspectHtml} = require("../tools/check-html.cjs");
const html = fs.readFileSync(path.join(__dirname, "../modbus-regmap-editor.html"), "utf8");
const {checkDecisionCoverage} = require("../tools/check-decision-coverage.cjs");
checkDecisionCoverage(html);
const catalog = html.match(/<script id="modbus-design-decisions" type="application\/json">([^<]+)<\/script>/)[1];
const {context: core} = inspectHtml(html);
Object.assign(core, {crypto: require("node:crypto").webcrypto, TextEncoder, TextDecoder});
const out = process.argv[2];
const specs = JSON.parse(fs.readFileSync(0, "utf8"));
const flags = ["updateNotify", "busyReject", "writeCheck", "groupValidate", "resetGroups"];

function field(type, length, index, access = "RW", nvm = false) {
  const internal = access === "internal";
  return core.draftRow({name:"Field" + index, type, length, address:internal ? "-" : index * 32,
    access:internal ? "-" : access, nvmOffset:nvm ? index * 64 : "-",
    ...(type === "string" ? {min:"-", max:"-", default:"A"} : {})});
}

function project(spec) {
  const p = core.sampleProject();
  if (spec.kind === "sample") return p;
  const rows = [];
  if (spec.kind === "mix") {
    for (const type of ["uint16_t", "uint32_t", "float", "string"]) {
      for (const length of type === "string" ? [4,"NAME_LEN"] : [1,4,"NAME_LEN"]) {
        rows.push(field(type, length, rows.length, "RW", rows.length % 2 === 0));
      }
    }
  } else if (spec.kind === "variant") {
    rows.push(p.registers.find(r => r.name === spec.name));
  } else if (spec.kind === "multi" || spec.kind === "sparse") {
    const add = (name, type, length, address, min, max, value) => {
      rows.push(core.draftRow({name, type, length, address, access:"RW", nvmOffset:2 * address,
        min:String(min), max:String(max), default:String(value)}));
    };
    if (spec.kind === "multi") {
      p.lengthDefs = [{name:"NAME_LEN", length:"4"}];
      add("First", "uint16_t", 3, 0, 10, 30, 17);
      add("Only", "uint16_t", 1, 3, 3, 77, 5);
      add("Second", "uint16_t", "NAME_LEN", 4, 1, 9, 4);
      add("Words", "uint32_t", 2, 8, 2, 900000, 70000);
      add("LongValue", "uint32_t", 1, 12, 0, 300000, 12345);
      add("More", "uint32_t", 3, 14, 100, 80000, 125);
      add("Floats", "float", 2, 20, -3, 7, 1.25);
      add("Gain", "float", 1, 24, -9, 9, -1);
      add("Bias", "float", 3, 26, -8, 5, -2.5);
      add("Text", "string", 8, 32, "-", "-", "Hello");
    } else {
      let address = 0;
      for (let i = 0; i < 100; i++) {
        const length = (i === 0 && spec.arrays >= 1) || (i === 2 && spec.arrays === 2) ? 4 : 1;
        add("Value" + i, "uint16_t", length, address, 1, 100, 2);
        address += length;
      }
    }
  } else if (spec.kind === "field") {
    rows.push(field(spec.type, spec.form === "named" ? "NAME_LEN" : spec.length, 0, spec.access, spec.nvm ?? spec.enabled));
  } else {
    rows.push(field("uint16_t", 1, 0));
    if (spec.kind === "reserved") rows.push(core.draftRow({name:"reserved_1", type:"reserved", address:1,
        length:spec.length, access:"-", min:"-", max:"-", default:"-", nvmOffset:"-"}));
    else if (!["unused-bits","unused-enum","unused-length"].includes(spec.kind)) throw Error(spec.kind);
  }
  p.config.nvmSize = spec.profile ? "4096" : "1024";
  p.registers = rows;
  p.resetGroupDefs.push({id:"factory", label:"Factory"});
  for (const [i, row] of rows.entries()) {
    if (row.type === "reserved") continue;
    for (const flag of flags) {
      const level = spec.levels?.[flag] ?? Number(flag === spec.flag || (spec.enabled && flag !== "resetGroups"));
      const active = level === 2 || (level === 1 && i === 0);
      if (flag === "groupValidate") row[flag] = active ? p.groupValidationDefs[i % 2].id : "-";
      else if (flag === "resetGroups") row[flag] = spec.kind === "multi"
        ? ([0, 3, 6, 9].includes(i) ? ["factory"] : [])
        : (active ? [p.resetGroupDefs[i % 2].id] : []);
      else row[flag] = active;
    }
  }
  if (spec.kind !== "unused-bits") p.bitsetDefs = p.bitsetDefs.filter(b => rows.some(r => r.bitsetDomain?.bitsetId === b.id));
  if (spec.kind !== "unused-enum") p.enums = p.enums.filter(e => rows.some(r => r.enumDomain?.enumId === e.id));
  if (spec.kind !== "unused-length" && !rows.some(r => r.length === "NAME_LEN")) p.lengthDefs = [];
  if (spec.form === "named") p.lengthDefs[0].length = String(spec.length);
  p.resetGroupDefs = p.resetGroupDefs.filter(g => rows.some(r => r.resetGroups.includes(g.id)));
  p.groupValidationDefs = p.groupValidationDefs.filter(g => rows.some(r => r.groupValidate === g.id));
  return p;
}

async function generate(spec, dir) {
  const p = project(spec);
  fs.writeFileSync(path.join(dir, "input.json"), JSON.stringify(p, null, 2) + "\n");
  const result = core.inspectProject(p);
  if (result.errors.length || spec.reject)
    return {errors:result.errors, rejected:result.validated === null};
  const {files} = await core.makeOutputPackage(result.validated, catalog);
  for (const [name, text] of Object.entries(files)) {
    if (!/^[\w]+\.(c|h|json)$/.test(name)) throw Error(name);
    fs.writeFileSync(path.join(dir, name), text, {flag:"wx"});
  }
  const rows = p.registers;
  const levels = Object.fromEntries(flags.map(f => [f, Math.min(2, rows.filter(r =>
    f === "groupValidate" ? r[f] !== "-" : f === "resetGroups" ? r[f].length : r[f]).length)]));
  const comm = rows.some(r => r.address !== "-");
  const nvm = rows.some(r => r.nvmOffset !== "-");
  const profile = nvm ? (comm ? "D" : "C") : (comm ? "B" : "A");
  return {levels, profile, warnings:result.warnings};
}
(async () => {
  const results = {};
  for (const spec of specs) {
    if (!/^[a-zA-Z0-9_-]+$/.test(spec.id)) throw Error(spec.id);
    const dir = path.join(out, spec.id);
    fs.mkdirSync(dir);
    try { results[spec.id] = await generate(spec, dir); }
    catch (err) { results[spec.id] = {error: String(err)}; }
  }
  process.stdout.write(JSON.stringify(results));
})().catch(err => {console.error(err); process.exitCode = 1;});

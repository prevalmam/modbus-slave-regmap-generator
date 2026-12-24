"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const {joinCExpressions} = require("./c-test-layout.cjs");
const assert=require("node:assert/strict"),{test}=require("node:test"),core=require("./editor-core.cjs");
function generate(project=fixtureProject(core.sampleProject())) {
 const result=core.inspectProject(project);assert.equal(result.errors.length,0,JSON.stringify(result.errors));
 return core.generateModbusFiles(result.validated);
}
function headerClosure(files,name,seen=new Set()) {
 if(seen.has(name))return "";
 seen.add(name);const text=files[name];assert.equal(typeof text,"string","missing include "+name);
 return text+"\n"+[...text.matchAll(/^#include "([^"]+)"/gm)].map(m=>headerClosure(files,m[1],seen)).join("\n");
}
test("normal accessor headers expose enum types and typed APIs without codec or wire-validator declarations",()=>{
 const files=generate(),types=files["modbus_reg_enums_slave.h"];
 assert.match(types,/typedef enum/);assert.match(types,/MODBUS_OPERATION_REQUEST_START = 1/);
 assert.doesNotMatch(types,/#include|from_register_|to_register_|wire_value_is_valid/);
 const closure=joinCExpressions(headerClosure(files,"modbus_reg_access_slave.h"));
 assert.match(closure,/int16_t modbus_get_operation_request\(modbus_operation_request_t \* const p_value\);/);
 assert.match(closure,/int16_t modbus_set_operation_request\(const modbus_operation_request_t value\);/);
 assert.doesNotMatch(closure,/from_register_|to_register_|wire_value_is_valid|enum_codec|enum_internal/);
 for(const name of Object.keys(files).filter(name=>name.endsWith(".h")))
  assert.doesNotMatch(headerClosure(files,name),/from_register_|to_register_|wire_value_is_valid|enum_codec|enum_internal/);
});
test("6.2.e enum conversions and wire validation are private to the implementation",()=>{
 const files=generate(),source=joinCExpressions(files["modbus_slave.c"]);
 assert.ok(!Object.hasOwn(files,"modbus_reg_enum_codec_slave.h"));
 assert.ok(!Object.hasOwn(files,"modbus_reg_enum_internal_slave.h"));
 for(const [name,text] of Object.entries(files))
  assert.doesNotMatch(text,/modbus_reg_enum_(?:codec|internal)_slave\.h/,name);
 for(const signature of [
  "static int16_t modbus_from_register_operation_request(const uint16_t raw, modbus_operation_request_t * const p_value)",
  "static int16_t modbus_to_register_operation_request(const modbus_operation_request_t value, uint16_t * const p_raw)",
  "static int16_t modbus_register_enum_wire_value_is_valid(const uint16_t table_index, const uint16_t raw)"
 ]) {
  assert.ok(source.includes(signature+";"),signature);
  assert.ok(source.includes(signature.replace("("," (")+"\n{"),signature);
 }
});
test("generated implementations directly include the enum headers they use",()=>{
 const files=generate();
 assert.equal((files["modbus_slave.c"].match(/^#include "modbus_reg_enums_slave\.h"$/gm)||[]).length,1);
});
test("RAM-only enum access keeps conversions and omits the unused wire validator",()=>{
 const p=fixtureProject(core.sampleProject()),row=p.registers.find(r=>r.enumDomain);
 p.registers=[{...row,address:"-",access:"-",nvmOffset:"-",updateNotify:false,writeCheck:false}];
 const source=generate(p)["modbus_slave.c"];
 assert.match(source,/^static int16_t modbus_from_register_operation_request \(/m);
 assert.match(source,/^static int16_t modbus_to_register_operation_request \(/m);
 assert.doesNotMatch(source,/modbus_register_enum_wire_value_is_valid/);
});
test("unassigned enums stay in project data and emit no C files or references",()=>{
 const p=fixtureProject(core.sampleProject());for(const row of p.registers)row.enumDomain=null;
 const saved=JSON.stringify(p);
 const unused=generate(p);
 assert.equal(JSON.stringify(p),saved);
 assert.deepEqual(generate({...p,enums:[]}),unused);
 for(const [name,text] of Object.entries(unused)){
  assert.doesNotMatch(name,/modbus_reg_enum/);
  assert.doesNotMatch(text,/modbus_reg_enum|modbus_operation_request|MODBUS_OPERATION_REQUEST/);
 }
});

test("public type names get one module prefix, keeping the input IDs and bit suffix",()=>{
 const p=fixtureProject(core.sampleProject()), saved=JSON.stringify(p);
 const files=generate(p), c=files["modbus_slave.c"];
 assert.equal(JSON.stringify(p),saved);
 assert.match(files["modbus_reg_enums_slave.h"],/\bmodbus_operation_request_t;/);
 assert.match(files["modbus_reg_bits_slave.h"],/\bmodbus_system_status_bits_t;/);
 assert.match(files["modbus_reg_access_slave.h"],/\bmodbus_system_status_bits_t modbus_get_system_flags_bits\(void\);/);
 assert.match(files["modbus_reg_bits_slave.h"],/\bmodbus_system_status_extended_bits_t;/);
 assert.match(files["modbus_reg_access_slave.h"],/\bmodbus_system_status_extended_bits_t modbus_get_system_flags_32_bits\(void\);/);
 assert.match(files["modbus_reg_map_slave.h"],/typedef modbus_uint8_t modbus_bool_t;/);
 assert.match(c,/\} modbus_write_plan_t;/);
 assert.doesNotMatch(Object.values(files).join("\n"),/\bMODBUS_BOOL\b|\bstruct modbus_write_plan\b|\bmodbus_modbus_/);
 const prefixed=generate(JSON.parse(saved.replaceAll('"system_status"','"modbus_system_status"')));
 assert.match(prefixed["modbus_reg_bits_slave.h"],/\bmodbus_system_status_bits_t;/);
});

test("an existing group prefix is used once in the parameter and local type",()=>{
 const project=JSON.parse(JSON.stringify(fixtureProject(core.sampleProject())).replaceAll("limit_pair","modbus_address"));
 const files=generate(project);
 const header=files["modbus_reg_write_guard_slave.h"];
 assert.match(header,/\} modbus_address_after_t;/);
 assert.match(header,/modbus_user_group_validate_modbus_address\(\s*const modbus_address_after_t \*/);
 assert.match(files["modbus_slave.c"],/\bmodbus_address_after_t\s+\w+;/);
 assert.doesNotMatch(Object.values(files).join("\n"),/modbus_modbus_address_after_t/);
});

test("duplicate final type names are rejected across definitions and generated types",()=>{
 const collision=(p,name)=>{
  const result=core.inspectProject(p);
  assert.equal(result.validated,null);
  assert.ok(result.errors.some(error=>error.text.includes(name)),JSON.stringify(result.errors));
 };
 for(const id of ["operation_request","bool","write_plan","uint8","float32","system_status_bits"]){
  const p=fixtureProject(core.sampleProject());
  p.enums.push({...p.enums[0],id});
  collision(p,"modbus_"+id+"_t");
 }
 const p=fixtureProject(core.sampleProject());
 p.bitsetDefs.push({...p.bitsetDefs[0],id:"modbus_system_status"});
 collision(p,"modbus_system_status_bits_t");
 const grouped=fixtureProject(core.sampleProject());
 grouped.groupValidationDefs.push({id:"modbus_limit_pair",label:"Duplicate"});
 grouped.registers.find(r=>r.name==="upper_limit").groupValidate="modbus_limit_pair";
 collision(grouped,"modbus_limit_pair_after_t");
});

test("conversion names distinguish directions early and preserve distinct IDs",()=>{
 const p=fixtureProject(core.sampleProject());
 const first="modbus_sample_operation_status", second="sample_operation_mode";
 const row=p.registers.find(r=>r.name==="operation_request");
 for(const [i,id] of [first,second].entries()) {
  p.enums.push({...p.enums[0],id});
  p.registers.push({...row,address:String(200+i),name:"request"+i,enumDomain:{...row.enumDomain,enumId:id}});
 }
 const source=generate(p)["modbus_slave.c"];
 const names=["modbus_from_register_sample_operation_status","modbus_to_register_sample_operation_status","from_register_"+second,"to_register_"+second];
 assert.equal(new Set(names.map(name=>name.slice(0,31))).size,names.length);
 for(const name of names) {
  assert.ok(source.includes("static int16_t "+name+"("));
  assert.ok(source.includes("static int16_t "+name+" ("));
  const draft=fixtureProject(core.sampleProject());
  draft.enums=p.enums;
  draft.registers[0].name=name;
  assert.ok(core.inspectProject(draft).errors.some(error=>JSON.stringify(error).includes(name)));
 }
});

test("enum types, constants and codecs follow assigned IDs and survive reassignment",()=>{
 const p=fixtureProject(core.sampleProject());
 const original=generate(p);
 const row=p.registers.find(r=>r.name==="operation_request");
 p.enums.push({...p.enums[0],id:"spare_request"});
 const saved=JSON.stringify(p);
 const mixed=generate(p);
 assert.equal(JSON.stringify(p),saved);
 assert.deepEqual(mixed,original);
 row.name="request_value";
 row.enumDomain.enumId="spare_request";
 const swapped=generate(p);
 assert.match(swapped["modbus_reg_enums_slave.h"],/\bmodbus_spare_request_t\b/);
 assert.match(swapped["modbus_reg_enums_slave.h"],/SPARE_REQUEST_START = 1/);
 for(const text of Object.values(swapped))
  assert.doesNotMatch(text,/operation_request/i);
 assert.match(swapped["modbus_slave.c"],/s_spare_request_register_values/);
 assert.doesNotMatch(swapped["modbus_slave.c"],/operation_request/);
 row.name="operation_request";
 row.enumDomain.enumId=p.enums[0].id;
 assert.deepEqual(generate(p),mixed);
});

test("shared defaults stay file-local and reset-only defaults stay in reset_entry",()=>{
 const p=fixtureProject(core.sampleProject());
 const mixed=generate(p);
 assert.match(mixed["modbus_slave.c"],/^static const uint16_t s_modbus_default_uint16\[/m);
 for(const [name,text] of Object.entries(mixed))
  if(name.endsWith(".h"))assert.doesNotMatch(text,/\bs_mb_(?:default|ram|min|max)_/);
 p.registers=p.registers.filter(row=>row.enumDomain);
 const only=generate(p)["modbus_slave.c"];
 assert.match(only,/static void reset_entry \([^)]*\)\s*\{[^}]*\bstatic const uint16_t s_modbus_default_uint16\[/);
 assert.doesNotMatch(only,/^static const uint16_t s_modbus_default_uint16\[/m);
 p.registers[0].enumDomain=null;
 const plain=generate(p);
 assert.deepEqual(Object.keys(plain).filter(name=>name.endsWith(".c")),["modbus_slave.c"]);
 assert.doesNotMatch(plain["modbus_slave.c"],/Enumeration conversions|modbus_reg_enum_internal_slave\.h/);
 assert.match(plain["modbus_slave.c"],/^static const uint16_t s_modbus_default_uint16\[/m);
});

test("the same typed pairs support bounded lookups in both directions", () => {
 const source=joinCExpressions(generate()["modbus_slave.c"]);
 assert.doesNotMatch(source,/\b(?:short|long)\b/);
 const table="s_modbus_operation_request_register_values";
 assert.match(source,/static const struct\s*\{\s*uint16_t raw;\s*modbus_operation_request_t value;\s*\} s_modbus_operation_request_register_values\[\]/);
 assert.ok(source.includes("{ 1U, MODBUS_OPERATION_REQUEST_START }"));
 assert.equal(source.replace(/\s+/g," ").split("sizeof("+table+") / sizeof("+table+"[0])").length-1,2);
 for(const [input,output] of [["raw","value"],["value","raw"]]) {
  assert.ok(source.includes("while ((index < count) && ("+table+"[index]."+input+" != "+input+"))"));
  assert.ok(source.includes("*p_"+output+" = "+table+"[index]."+output+";"));
 }
 assert.doesNotMatch(source,/\(modbus_operation_request_t\)index|\(uint32_t\)value/);
});

test("member limit is per enum, keeps sparse wire values and rejects overflow before generation", () => {
 const p=fixtureProject(core.sampleProject()), def=p.enums[0];
 const member=i=>({id:i?"v_"+i:"none",label:"Value "+i,value:i===99?65535:i*2});
 def.members=Array.from({length:100},(_,i)=>member(i));
 p.enums.push({...def,id:"spare",members:def.members.slice()});
 const output=generate(p);
 assert.ok(output["modbus_slave.c"].includes("{ 65535U, MODBUS_OPERATION_REQUEST_V_99 }"));
 def.members.push(member(100));
 const over=core.inspectProject(p);
 assert.equal(over.validated,null);
 assert.ok(over.errors.some(e=>e.text.includes("100件")));
 def.members=[member(0)];
 generate(p);
 def.members=[];
 assert.equal(core.inspectProject(p).validated,null);
});

test("the fallback checks uint16 before loading the candidate with or without write hooks", () => {
 for (const hasHook of [true, false]) {
  const p=fixtureProject(core.sampleProject());
  const row=p.registers.find(r=>r.enumDomain);
  if (!hasHook) {
   for (const r of p.registers) r.writeCheck=false;
  }
  assert.equal(row.writeCheck,hasHook);
  const source=joinCExpressions(generate(p)["modbus_slave.c"]).replace(/\s+/g," ");
  const branch="if (REGISTER_TYPE_UINT16 == p_entry->type) { if (modbus_register_enum_wire_value_is_valid(table_index, "+
    "load_write_uint16(p_after_value)) == 0) { result = MODBUS_WRITE_ILLEGAL_VALUE; } }";
  const handler=source.split("static modbus_write_result_t run_user_write_check (")[1].split("return result;")[0];
  const fallback=hasHook ? handler.split("default:")[1] : handler;
  assert.ok(fallback.includes(branch));
  assert.equal(fallback.split("load_write_uint16(p_after_value)").length-1,1);
 }
});

"use strict";
const assert=require("node:assert/strict"),{test}=require("node:test"),core=require("./editor-core.cjs");
function generate(project=core.sampleProject()) {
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
 assert.doesNotMatch(types,/#include|from_reg_|to_reg_|wire_value_is_valid/);
 const closure=headerClosure(files,"modbus_reg_access_slave.h");
 assert.match(closure,/int get_OperationRequest\(modbus_operation_request_t \*out_value\)/);
 assert.match(closure,/int set_OperationRequest\(modbus_operation_request_t value\)/);
 assert.doesNotMatch(closure,/from_reg_|to_reg_|wire_value_is_valid|enum_codec|enum_internal/);
 for(const name of Object.keys(files).filter(name=>name.endsWith(".h")&&!name.endsWith("_internal_slave.h")&&!name.endsWith("_internal.h")))
  assert.doesNotMatch(headerClosure(files,name),/from_reg_|to_reg_|wire_value_is_valid|enum_codec|enum_internal/);
});
test("one internal header declares conversions and validation with its direct type dependencies",()=>{
 const files=generate(),internal=files["modbus_reg_enum_internal_slave.h"];
 assert.ok(!Object.hasOwn(files,"modbus_reg_enum_codec_slave.h"));
 assert.match(internal,/^#include <stdint.h>$/m);assert.match(internal,/^#include "modbus_reg_enums_slave.h"$/m);
 assert.match(internal,/int modbus_from_reg_operation_request\(uint16_t raw, modbus_operation_request_t \*out_value\);/);
 assert.match(internal,/int modbus_to_reg_operation_request\(modbus_operation_request_t value, uint16_t \*out_raw\);/);
 assert.match(internal,/int modbus_reg_enum_wire_value_is_valid\(uint16_t table_index, uint16_t raw\);/);
 for(const [name,text] of Object.entries(files)) {
  assert.doesNotMatch(text,/modbus_reg_enum_codec_slave\.h/,name);
  if(name.endsWith(".h")&&name!=="modbus_reg_enum_internal_slave.h")
   assert.doesNotMatch(text,/from_reg_|to_reg_|wire_value_is_valid/,name);
 }
});
test("generated implementations directly include the enum headers they use",()=>{
 const files=generate();
 for(const name of ["modbus_slave.c"])
  assert.equal((files[name].match(/^#include "modbus_reg_enum_internal_slave.h"$/gm)||[]).length,1,name);
});
test("unassigned enums stay in project data and emit no C files or references",()=>{
 const p=core.sampleProject();for(const row of p.registers)row.enumDomain=null;
 const saved=JSON.stringify(p);
 const unused=generate(p);
 assert.equal(JSON.stringify(p),saved);
 assert.deepEqual(generate({...p,enums:[]}),unused);
 for(const [name,text] of Object.entries(unused)){
  assert.doesNotMatch(name,/modbus_reg_enum/);
  assert.doesNotMatch(text,/modbus_reg_enum|modbus_operation_request|MODBUS_OPERATION_REQUEST/);
 }
});

test("conversion names distinguish directions early and preserve distinct IDs",()=>{
 const p=core.sampleProject();
 const first="modbus_sample_operation_status", second="sample_operation_status";
 const row=p.registers.find(r=>r.name==="OperationRequest");
 for(const [i,id] of [first,second].entries()) {
  p.enums.push({...p.enums[0],id});
  p.registers.push({...row,address:String(200+i),name:"Request"+i,enumDomain:{...row.enumDomain,enumId:id}});
 }
 const files=generate(p),internal=files["modbus_reg_enum_internal_slave.h"];
 const names=["modbus_from_reg_"+second,"modbus_to_reg_"+second,"from_reg_"+second,"to_reg_"+second];
 assert.equal(new Set(names.map(name=>name.slice(0,31))).size,names.length);
 for(const name of names) {
  assert.ok(internal.includes("int "+name+"("));
  assert.ok(files["modbus_slave.c"].includes("int "+name+"("));
  const draft=core.sampleProject();
  draft.enums=p.enums;
  draft.registers[0].name=name;
  assert.ok(core.inspectProject(draft).errors.some(error=>JSON.stringify(error).includes(name)));
 }
});

test("enum types, constants and codecs follow assigned IDs and survive reassignment",()=>{
 const p=core.sampleProject();
 const original=generate(p);
 const row=p.registers.find(r=>r.name==="OperationRequest");
 p.enums.push({...p.enums[0],id:"spare_request"});
 const saved=JSON.stringify(p);
 const mixed=generate(p);
 assert.equal(JSON.stringify(p),saved);
 assert.deepEqual(mixed,original);
 row.enumDomain.enumId="spare_request";
 const swapped=generate(p);
 assert.match(swapped["modbus_reg_enums_slave.h"],/spare_request_t/);
 assert.match(swapped["modbus_reg_enums_slave.h"],/SPARE_REQUEST_START = 1/);
 for(const text of Object.values(swapped))
  assert.doesNotMatch(text,/operation_request/i);
 assert.match(swapped["modbus_slave.c"],/s_spare_request_register_values/);
 assert.doesNotMatch(swapped["modbus_slave.c"],/operation_request/);
 row.enumDomain.enumId=p.enums[0].id;
 assert.deepEqual(generate(p),mixed);
});

test("shared defaults stay file-local and reset-only defaults stay in reset_entry",()=>{
 const p=core.sampleProject();
 const mixed=generate(p);
 assert.match(mixed["modbus_slave.c"],/^static const uint16_t g_mb_default_uint16\[/m);
 for(const [name,text] of Object.entries(mixed))
  if(name.endsWith(".h"))assert.doesNotMatch(text,/\bg_mb_(?:default|ram|min|max)_/);
 p.registers=p.registers.filter(row=>row.enumDomain);
 const only=generate(p)["modbus_slave.c"];
 assert.match(only,/static void reset_entry\([^)]*\)\s*\{[^}]*\bstatic const uint16_t g_mb_default_uint16\[/);
 assert.doesNotMatch(only,/^static const uint16_t g_mb_default_uint16\[/m);
 p.registers[0].enumDomain=null;
 const plain=generate(p);
 assert.deepEqual(Object.keys(plain).filter(name=>name.endsWith(".c")),["modbus_slave.c"]);
 assert.doesNotMatch(plain["modbus_slave.c"],/Enumeration conversions|modbus_reg_enum_internal_slave\.h/);
 assert.match(plain["modbus_slave.c"],/^static const uint16_t g_mb_default_uint16\[/m);
});

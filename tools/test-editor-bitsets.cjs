"use strict";
const {fixtureProject} = require("./fixture-words.cjs");
const {featureDefinitions} = require("./c-test-layout.cjs");
const assert=require("node:assert/strict"),{test}=require("node:test"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const core=require("./editor-core.cjs"),{loadBitsetApi,functionBody}=require("./bitset-test-support.cjs");
const plain=value=>JSON.parse(JSON.stringify(value));
function editorSource(){const html=fs.readFileSync(path.join(__dirname,"../modbus-regmap-editor.html"),"utf8");return {html,source:[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].find(m=>!m[1].includes("application/json"))[2]};}
function editorFunction(source,name){const start=source.indexOf("function "+name+"(");assert.ok(start>=0,name);let end=source.indexOf("{",start)+1,depth=1;while(depth){if(source[end]==="{")depth++;if(source[end]==="}")depth--;end++;}return source.slice(start,end);}
function draft() {
 const p=fixtureProject(core.sampleProject());p.enums=[];
 p.bitsetDefs=[{id:"flags_16",label:"Flags 16",width:16,bits:[{bit:0,id:"low",label:"Low"},{bit:15,id:"high",label:"High"}]},
 {id:"flags_32",label:"Flags 32",width:32,bits:[{bit:0,id:"low",label:"Low"},{bit:31,id:"high",label:"High"}]}];
 p.registers=[{...core.draftRow({address:0,name:"flags16",type:"uint16_t",nvmOffset:0,updateNotify:true}),bitsetDomain:{kind:"bitset",bitsetId:"flags_16",default:0}},
 {...core.draftRow({address:2,name:"flags32",type:"uint32_t",max:4294967295,nvmOffset:4,updateNotify:true}),bitsetDomain:{kind:"bitset",bitsetId:"flags_32",default:0}}];
 return p;
}
function generate(p=draft()) {const result=core.inspectProject(p);assert.equal(result.errors.length,0,JSON.stringify(result.errors));return {doc:result.validated.documentValue,files:core.generateModbusFiles(result.validated)};}

test("schema 7 roundtrips bitsets and reset groups",()=>{
 const {doc}=generate();assert.equal(doc.schemaVersion,9);assert.deepEqual(plain(generate(core.decodeProject(plain(doc)).project).doc),plain(doc));
 const current=generate(fixtureProject(core.sampleProject())).doc;
 const loaded=core.decodeProject(plain(current)).project;assert.deepEqual(plain(loaded.resetGroupDefs),plain(current.resetGroupDefs));
});

test("sample bitsets use bare IDs while saved IDs ending in _bits roundtrip unchanged",()=>{
 const saved=plain(generate(fixtureProject(core.sampleProject())).doc);
 for(const [name,id] of [["system_flags","system_status"],["system_flags_32","system_status_extended"]]){
  const definition=saved.bitsetDefs.find(d=>d.id===id);
  const domain=saved.registers.find(r=>r.name===name).valueDomain;
  assert.ok(definition,id);
  assert.equal(domain.bitsetId,id);
  definition.id=domain.bitsetId=id+"_bits";
 }
 const {doc,files}=generate(core.decodeProject(plain(saved)).project);
 assert.deepEqual(plain(doc),saved);
 assert.match(files["modbus_reg_bits_slave.h"],/\bmodbus_system_status_bits_bits_t;/);
 assert.match(files["modbus_reg_bits_slave.h"],/\bmodbus_system_status_extended_bits_bits_t;/);
 assert.match(files["modbus_reg_access_slave.h"],/\bmodbus_system_status_bits_bits_t modbus_get_system_flags_bits\(void\);/);
 assert.match(files["modbus_reg_access_slave.h"],/\bmodbus_system_status_extended_bits_bits_t modbus_get_system_flags_32_bits\(void\);/);
});

test("invalid widths, duplicate positions/names, fields, types and references are rejected",()=>{
 const changes=[p=>p.bitsetDefs[0].width=8,p=>p.bitsetDefs[0].bits[1].bit=16,p=>p.bitsetDefs[0].bits[0].bit=-1,
 p=>p.bitsetDefs[0].bits[0].bit=0.5,p=>p.bitsetDefs[0].bits[1].bit=0,p=>p.bitsetDefs[0].bits[1].id="low",
 p=>p.bitsetDefs[0].bits[0].id="int",p=>p.bitsetDefs[0].bits[0].id="bits",p=>p.bitsetDefs[0].bits[0].id="default",
 p=>p.bitsetDefs[0].bits=[],p=>p.bitsetDefs[0].bits[0].label="",p=>p.bitsetDefs.push({...p.bitsetDefs[0]}),
 p=>p.registers[0].type="float",p=>p.registers[0].type="uint32_t",p=>p.registers[0].length="2",
 p=>p.registers[0].bitsetDomain.bitsetId="missing",p=>p.registers[1].bitsetDomain.default=4294967296,
 p=>p.registers[1].bitsetDomain.default=-1,p=>p.registers[1].bitsetDomain.default=0.5,p=>p.registers[0].default="invalid",
 p=>p.registers.push(core.draftRow({address:20,name:"flags16_low",nvmOffset:"-"}))];
 for(const change of changes){const p=draft();change(p);assert.equal(core.inspectProject(p).validated,null,change.toString());}
});
test("bit types and masks use ordinary structs and width-safe constants without raw setters",()=>{
 const {files}=generate(),h=files["modbus_reg_bits_slave.h"],api=files["modbus_reg_access_slave.h"];
 assert.match(h,/#define FLAGS_16_HIGH_MASK \(\(uint16_t\)1U << 15U\)/);assert.match(h,/#define FLAGS_32_HIGH_MASK \(1UL << 31U\)/);
 assert.match(h,/modbus_bit_state_t low;/);assert.doesNotMatch(h,/\blow\s*:/);
 assert.match(api,/\bmodbus_flags_32_bits_t modbus_get_flags32_bits\(void\)/);assert.match(api,/int16_t modbus_set_flags32_bits\(const modbus_flags_32_bits_t bits\)/);
 assert.doesNotMatch(api,/int16_t modbus_set_flags(?:16|32)\(/);assert.doesNotMatch(api,/int16_t modbus_set_flags(?:16|32)_masked\(/);
 assert.match(api,/uint32_t modbus_get_flags32\(void\)/);assert.ok(!Object.hasOwn(files,"modbus_reg_bits_slave.c"));
 assert.ok(!h.includes("modbus_reg_access_slave.h"));
});
test("32-bit masks clear only the selected bit without widening the complement",()=>{
 const p=draft();
 p.bitsetDefs[1].bits=Array.from({length:32},(_,bit)=>({bit,id:"b"+bit,label:"Bit "+bit}));
 const {files}=generate(p);
 const {api,state}=loadBitsetApi(files,"flags32","flags_32",32);
 for(let bit=0;bit<32;bit++){
  const fn="modbus_set_flags32_b"+bit;
  const {body}=functionBody(files["modbus_slave.c"],fn);
  assert.ok(body.includes("& ~FLAGS_32_B"+bit+"_MASK"));
  state.raw=0xffffffff;
  assert.equal(api[fn](0),1);
  assert.equal(state.raw,0xffffffff-2**bit);
  assert.equal(api[fn](1),1);
  assert.equal(state.raw,0xffffffff);
 }
});
test("16-bit masks declare the left operand width for every bit, including 8 and 9",()=>{
 const p=draft();
 p.bitsetDefs[0].bits=Array.from({length:16},(_,bit)=>({bit,id:"b"+bit,label:"Bit "+bit}));
 const {files}=generate(p);
 const header=files["modbus_reg_bits_slave.h"];
 const {api,state}=loadBitsetApi(files,"flags16","flags_16",16);
 for(let bit=0;bit<16;bit++){
  assert.ok(header.includes("#define FLAGS_16_B"+bit+"_MASK ((uint16_t)1U << "+bit+"U)"));
  state.raw=0;
  assert.equal(api["modbus_set_flags16_b"+bit](1),1);
  assert.equal(state.raw,2**bit);
  assert.equal(api["modbus_get_flags16_b"+bit](),1);
  state.raw=0xffff;
  assert.equal(api["modbus_set_flags16_b"+bit](0),1);
  assert.equal(state.raw,0xffff-2**bit);
 }
});
for(const width of [16,32])test("single exit and guarded commit for "+width+" bit setters",()=>{
 const {files}=generate(),name="flags"+width,{api,state}=loadBitsetApi(files,name,"flags_"+width,width);
 for(const suffix of ["low","high","bits"]){
  const fn="modbus_set_"+name+"_"+suffix;
  const {body}=functionBody(files["modbus_slave.c"],fn);
  assert.equal((body.match(/\breturn\b/g)||[]).length,1);
  assert.match(body,/return result;\s*$/);
  const input=v=>suffix==="bits"?{low:v,high:1}:v;
  state.reject=true;
  const before={...state};
  assert.equal(api[fn](input(2)),0);
  assert.deepEqual(state,before);
  assert.equal(api[fn](input(1)),0);
  assert.deepEqual(state,{...before,reads:before.reads+1,attempts:before.attempts+1});
 }
});
for(const width of [16,32])test("emitted "+width+" bit APIs preserve reserved bits, validate before commit and notify once",()=>{
 const {files}=generate(),name="flags"+width,{api,state}=loadBitsetApi(files,name,"flags_"+width,width);
 state.raw=4;
 assert.equal(api["modbus_set_"+name+"_high"](1),1);assert.equal(state.raw,2**(width-1)+4);assert.equal(state.attempts,1);assert.equal(state.notifications,1);
 assert.equal(api["modbus_get_"+name+"_high"](),1);assert.equal(api["modbus_get_"+name+"_low"](),0);
 assert.deepEqual(plain(api["modbus_get_"+name+"_bits"]()),{low:0,high:1});
 for(const invalid of [-1,2,65535]){const before={...state};assert.equal(api["modbus_set_"+name+"_low"](invalid),0);assert.deepEqual(state,before);
  assert.equal(api["modbus_set_"+name+"_bits"]({low:1,high:invalid}),0);assert.deepEqual(state,before);}
 let before={...state};assert.equal(api["modbus_set_"+name+"_bits"]({low:1,high:0}),1);assert.equal(state.raw,5);assert.equal(state.attempts,before.attempts+1);assert.equal(state.notifications,before.notifications+1);
 before={...state};assert.equal(api["modbus_set_"+name+"_bits"]({low:1,high:0}),1);assert.equal(state.dirty,before.dirty);assert.equal(state.notifications,before.notifications+1);
 state.reject=true;before={...state};assert.equal(api["modbus_clear_"+name+"_all"](),0);assert.equal(state.raw,before.raw);assert.equal(state.notifications,before.notifications);
 state.reject=false;before={...state};assert.equal(api["modbus_clear_"+name+"_all"](),1);assert.equal(state.raw,0);assert.equal(state.notifications,before.notifications+1);
});
test("unnotified bit registers have no notification and unknown raw bits stay valid for RAM/NVM/parser",()=>{
 const p=draft();p.registers[1].updateNotify=false;p.registers[1].bitsetDomain.default=0xffffffff;
 const {files,doc}=generate(p);assert.equal(doc.registers[1].valueDomain.default,0xffffffff);
 const {api,state}=loadBitsetApi(files,"flags32","flags_32",32);state.raw=0xffffffff;
 assert.equal(api.modbus_set_flags32_low(0),1);assert.equal(state.raw,0xfffffffe);assert.equal(state.notifications,0);
 assert.match(files["modbus_slave.c"],/4294967295UL, \/\* max_flags32 \*\//);
 assert.doesNotMatch(featureDefinitions(files["modbus_slave.c"], "Protocol parser"),/FLAGS_32_(?:LOW|HIGH)_MASK/);
});

test("bitset detail uses numeric masks including bit 31 and refuses unsupported rows",()=>{
 const {html,source}=editorSource();
 assert.match(html,/id="bitset-tab"/);assert.match(html,/\.range-label > span \{ white-space: nowrap;/);
 assert.match(html,/data-default-bit/);
 const c=vm.createContext({project:draft(),unsigned:core.unsigned});
 const take=name=>editorFunction(source,name);
 vm.runInContext([take("supportsBitset"),take("bitsetHex")].join("\n"),c);
 assert.equal(c.supportsBitset({type:"uint32_t",length:"1"}),true);assert.equal(c.supportsBitset({type:"uint16_t",length:"2"}),false);assert.equal(c.supportsBitset({type:"float",length:"1"}),false);
 assert.equal(c.bitsetHex(2**31,32),"0x80000000");assert.equal(c.bitsetHex(0xffffffff,32),"0xFFFFFFFF");
});

test("actual detail events synchronize hex and bit-31 checkbox while retaining reserved bits",()=>{
 const {source}=editorSource();
 class Input {constructor(){this.value="";this.dataset={};this.checked=false;this.events={};}addEventListener(name,fn){this.events[name]=fn;}}
 const field=new Input(),definition=new Input(),container=new Input(),pattern=new Input();definition.value="flags_32";
 const p=draft(),row=p.registers[1];let edits=0;
 const c=vm.createContext({project:p,detailIndex:1,detailKind:{value:"bitset"},detailBitset:definition,detailBitsetHex:field,
  HTMLInputElement:Input,unsigned:core.unsigned,escapeHtml:value=>value,$:id=>id==="bitset-detail-pattern"?pattern:container,recordEdit:()=>edits++});
 vm.runInContext(["bitsetHex","bitIsSet","renderBitsetPattern","updateBitsetSelection","renderBitsetDefaultBits"].map(name=>editorFunction(source,name)).join("\n"),c);
 const start=source.indexOf('detailBitset.addEventListener("change"');const end=source.indexOf("const htmlTemplate",start);
 vm.runInContext(source.slice(start,end),c);
 field.value="0x80000004";field.events.input();assert.equal(row.bitsetDomain.default,0x80000004);assert.match(container.innerHTML,/data-default-bit="31"[^>]* checked/);
 assert.match(pattern.innerHTML,/>31<\/span><span class="bitset-value" data-value="1">1/);
 assert.match(pattern.innerHTML,/>2<\/span><span class="bitset-value" data-value="1">1/);
 let checkbox=new Input();checkbox.dataset.defaultBit="31";checkbox.checked=false;container.events.input({target:checkbox});
 assert.equal(field.value,"0x00000004");assert.equal(row.bitsetDomain.default,4);
 assert.match(pattern.innerHTML,/>31<\/span><span class="bitset-value" data-value="0">0/);
 checkbox.checked=true;container.events.input({target:checkbox});assert.equal(field.value,"0x80000004");
 field.value="0xFFFFFFFF";field.events.input();assert.equal(row.bitsetDomain.default,0xffffffff);
 assert.match(container.innerHTML,/data-default-bit="0"[^>]* checked/);assert.match(container.innerHTML,/data-default-bit="31"[^>]* checked/);
 checkbox.dataset.defaultBit="0";checkbox.checked=false;container.events.input({target:checkbox});assert.equal(field.value,"0xFFFFFFFE");
 field.value="invalid";field.events.input();assert.equal(core.inspectProject(p).validated,null);assert.equal(row.bitsetDomain.default,0xfffffffe);assert.ok(edits>=6);
});

test("HTML draft loader rejects old drafts and preserves current unfinished bitset forms",()=>{
 const {source}=editorSource();
 const names=["isObject","isList","TEXT_FIELDS","FLAGS","decodeEnum","decodeBitset","decodeGroupValidationDefs","registerTypeFromName"];
 const c=vm.createContext(Object.fromEntries(names.map(name=>[name,vm.runInContext(name,core)])));
 c.decodeUserWords=core.decodeUserWords;
 vm.runInContext(editorFunction(source,"parseHtmlDraft"),c);
 const old={version:1,sourceName:"old.json",project:fixtureProject(core.sampleProject()),enumForm:null};delete old.project.bitsetDefs;
 for(const row of old.project.registers)delete row.bitsetDomain;
 assert.throws(()=>c.parseHtmlDraft(JSON.stringify(old)));
 const current={version:4,sourceName:"bits.json",project:draft(),enumForm:null,bitsetForm:{index:null,id:"pending",label:"Pending",width:"32",bits:[{bit:"",id:"",label:""}]}};
 const typeNames=vm.runInContext("REGISTER_TYPE_NAMES",core);
 current.project.registers.forEach(row=>{row.type=typeNames[row.type];});
 assert.deepEqual(plain(c.parseHtmlDraft(JSON.stringify(current)).bitsetForm),current.bitsetForm);
 current.bitsetForm.bits[0].bit=31;assert.throws(()=>c.parseHtmlDraft(JSON.stringify(current)));
});

test("bit headers follow assignments while saved definitions remain available",()=>{
 const p=draft(),original=generate(p).files;
 const second=p.registers.pop();
 const {doc,files}=generate(p);
 assert.equal(doc.bitsetDefs.length,2);
 assert.match(files["modbus_reg_bits_slave.h"],/modbus_flags_16_bits_t/);
 assert.doesNotMatch(files["modbus_reg_bits_slave.h"],/flags_32/i);
 const domain=p.registers[0].bitsetDomain;
 p.registers[0].bitsetDomain=null;
 const unused=generate(p);
 assert.equal(unused.doc.bitsetDefs.length,2);
 assert.deepEqual(unused.files,generate({...p,bitsetDefs:[]}).files);
 assert.ok(!Object.hasOwn(unused.files,"modbus_reg_bits_slave.h"));
 p.registers[0].bitsetDomain=domain;
 p.registers.push(second);
 assert.deepEqual(generate(p).files,original);
});

for(const width of [16,32]) test("full "+width+" bit writes replace every bit without reading RAM",()=>{
 const p=draft(),name="flags"+width;
 const def=p.bitsetDefs.find(d=>d.width===width);
 def.bits=Array.from({length:width},(_,i)=>({bit:width-i-1,id:"flag"+i,label:"Flag"+i}));
 const {files}=generate(p);
 const {api,state}=loadBitsetApi(files,name,def.id,width);
 const write=api["modbus_set_"+name+"_bits"];
 const values=n=>Object.fromEntries(def.bits.map(b=>[b.id,(n>>>b.bit)&1]));
 state.raw=123;
 for(const n of [0,1,2**(width-1),2**width-1,0xaaaa,0x5555]){
  const prev=state.raw,dirty=state.dirty,notify=state.notifications;
  assert.equal(write(values(n)),1);
  assert.equal(state.raw,n);
  assert.equal(state.dirty,dirty+Number(prev!==n));
  assert.equal(state.notifications,notify+1);
 }
 assert.equal(state.reads,0);
 const before={...state};
 assert.equal(write({...values(0),flag0:2}),0);
 assert.deepEqual(state,before);
 state.reject=true;
 assert.equal(write(values(0)),0);
 assert.deepEqual(state,{...before,reject:true,attempts:before.attempts+1});
});

test("shared partial bitsets emit one private mask and preserve the high reserved bit", () => {
 const p=draft();
 p.bitsetDefs[1].bits=Array.from({length:31},(_,bit)=>({bit,id:"flag_"+bit,label:"Flag "+bit}));
 p.registers.push({...p.registers[1],name:"other_flags",address:"4",nvmOffset:"8"});
 const {files}=generate(p);
 const source=files["modbus_slave.c"];
 assert.equal((source.match(/^#define MODBUS_USED_FLAGS_32_BITS /gm)||[]).length,1);
 assert.equal((source.match(/~MODBUS_USED_FLAGS_32_BITS/g)||[]).length,2);
 assert.ok(source.split("\n").filter(line=>line.includes("_bits_raw(")).every(line=>line.length<120));
 for(const name of ["flags32","other_flags"]) {
  const {api,state,bits}=loadBitsetApi(files,name,"flags_32",32);
  state.raw=0x80000000;
  assert.equal(api["modbus_set_"+name+"_bits"](Object.fromEntries(bits.map(bit=>[bit,1]))),1);
  assert.equal(state.raw,0xffffffff);
 }
});

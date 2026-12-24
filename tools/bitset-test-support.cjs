"use strict";
const vm = require("node:vm");
const {withoutDeclarationPadding} = require("./c-test-layout.cjs");

function functionBody(source, name) {
  const match = source.match(new RegExp("(?:static )?[A-Za-z_][A-Za-z0-9_]* " + name + " \\(([^)]*)\\)\\n\\{"));
  if (!match) throw Error("Missing emitted C function: " + name);
  const start = match.index + match[0].length;
  let depth = 1, end = start;
  while (depth && end < source.length) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
    end++;
  }
  return {parameters:match[1], body:source.slice(start,end - 1)};
}

// Execute the emitted bit algorithms with declarations/casts adapted to JS.
// The private scalar RAM/NVM setter and notification boundary are mocked.
function loadBitsetApi(files, register, bitsetId, width) {
  const source = files["modbus_slave.c"];
  const header = files["modbus_reg_bits_slave.h"];
  const state = {raw:0, reads:0, attempts:0, dirty:0, notifications:0, reject:false};
  const context = vm.createContext({MODBUS_FALSE:0, MODBUS_TRUE:1, MODBUS_BIT_OFF:0, MODBUS_BIT_ON:1,
    ["MODBUS_INDEX_" + register.toUpperCase()]:0,
    ["modbus_get_" + register]:()=>{state.reads++;return state.raw;},
    ["register_slave_set_uint" + width]:(_index, value)=>{
      state.attempts++;
      if(state.reject)return 0;
      value=width===16 ? value&65535 : value>>>0;
      if(value!==state.raw){state.raw=value;state.dirty++;}
      return 1;
    },
    modbus_register_update_notify_internal_set:()=>{state.notifications++;}
  });
  for(const [,name,expression] of header.matchAll(/^#define (\w+_MASK) (.+)$/gm)) {
    vm.runInContext("var "+name+" = "+expression.replace("(uint16_t)1U","1U").replace(/(\d+)(?:UL|U)\b/g,"$1")+";",context);
  }
  const joined = source.replace(/\\\n/g, " ");
  for (const [, name, expression] of joined.matchAll(/^#define (MODBUS_USED_\w+_BITS) (.+)$/gm)) {
    vm.runInContext("var " + name + " = " + expression + ";", context);
  }
  const bits = [...header.matchAll(new RegExp("#define " + bitsetId.toUpperCase() + "_(\\w+)_MASK", "g"))].map(m=>m[1].toLowerCase());
  const names = ["pack_bit_"+width, "apply_"+register+"_bits_raw", "modbus_get_"+register+"_bits", "modbus_set_"+register+"_bits", "modbus_clear_"+register+"_all",
    ...bits.flatMap(bit=>["modbus_get_"+register+"_"+bit,"modbus_set_"+register+"_"+bit])];
  for(const name of names) {
    const c=functionBody(source,name);
    const parameters=c.parameters==="void" ? "" : c.parameters.split(",").map(p=>p.trim().split(/\s+/).at(-1).replace(/^\*/, "")).join(",");
    const body=withoutDeclarationPadding(c.body)
      .replace(/bit_pack_(16|32)_t pack = \{ 0(?:UL|U), MODBUS_TRUE \};/g,"let pack = { value: 0, b_is_valid: MODBUS_TRUE };")
      .replaceAll("p_pack->","p_pack.").replaceAll("&pack,","pack,")
      .replace(/\bint16_t result = 0;/g,"let result = 0;")
      .replace(/\b\w+_bits_t bits;/g,"let bits = {};")
      .replace(/\b(?:const )?(?:uint16_t|uint32_t) (\w+)(\s*=\s*[^;]+)?;/g,"let $1$2;")
      .replace(/\((?:uint16_t|uint32_t)\)/g,"").replace(/(\d+)(?:UL|U)\b/g,"$1");
    vm.runInContext("function "+name+"("+parameters+") {"+body+"}",context);
  }
  return {api:context,state,bits};
}

module.exports={loadBitsetApi,functionBody};

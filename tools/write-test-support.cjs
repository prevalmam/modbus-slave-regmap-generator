"use strict";
const vm = require("node:vm");
const {functionBody} = require("./bitset-test-support.cjs");

// Preserve the generated control flow. Pointers, byte buffers and scalar
// snapshot fields are represented by the test runtime's objects and arrays.
function writeBody(source, name) {
  return functionBody(source, name).body
    .replaceAll("entry = find_entry_at_address(expected, &table_index, &cursor);",
      "[entry, table_index, cursor] = find_entry_at_address(expected, cursor);")
    .replaceAll("(modbus_uint8_t *)", "")
    .replaceAll("(const char *)", "")
    .replaceAll("'\\0'", "0")
    .replace("modbus_uint8_t *ram;", "let ram;")
    .replace("static modbus_uint8_t s_write_scratch[MODBUS_MAX_DATA_LENGTH];", "")
    .replace("struct modbus_write_plan plan;", "let plan = {snapshot:{}};")
    .replace(/modbus_\w+_after_t validation_copy;/g, "let validation_copy = {};")
    .replace(/&(scratch|data)\[offset\]/g, "$1.subarray(offset)")
    // Model a scalar copy only when sizeof names the exact destination.
    .replace(/\(void\)memmove\(&(validation_copy\.\w+), (plan->snapshot\.\w+), sizeof\(\1\)\);/g, "$1 = $2;")
    .replace(/&plan\b|&validation_copy\b/g, word => word.slice(1))
    .replace(/\*plan->snapshot\./g, "plan->snapshot.")
    .replace(/\((?:const )?(?:void|reg_table_entry_t|modbus_uint8_t) \*\)0/g, "null")
    .replace(/->/g, ".").replace(/\(uint16_t\)end_addr32/g, "(end_addr32 & 65535)")
    .replace(/\(uint16_t\)\(expected \+ ([^\n]+)\);/g, "((expected + $1) & 65535);")
    .replace(/\((?:(?:modbus_uint8_t|uint16_t|uint32_t)|int16_t|void)\)/g, "")
    .replace(/\b(0x[\da-f]+|\d+)(?:UL|U)\b/gi, "$1")
    .replace(/\b(?:const )?(?:(?:modbus_uint8_t|uint16_t|uint32_t)|reg_table_entry_t|modbus_\w+_t|int16_t|void)\s*\*?\s*(\w+)(\s*=\s*[^;]+)?;/g, "let $1$2;");
}

function loadWrite(source, context) {
  // Bind the function-local static buffer once across all requests.
  context.s_write_scratch = new Uint8Array(context.MODBUS_MAX_DATA_LENGTH);
  for (const [name, args] of [
    ["is_same_string_field", "lhs,rhs,size"],
    ["is_same_binary_field", "lhs,rhs,size"],
    ["check_write_range", "plan,start_addr,num_regs,data"],
    ["prepare_write_values", "plan,data,scratch"],
    ["validate_write_groups", "plan"],
    ["commit_write_values", "plan,scratch"],
    ["handle_modbus_multi_write", "start_addr,num_regs,data"]
  ]) {
    vm.runInContext("function " + name + "(" + args + ") {" + writeBody(source, name) + "}", context);
  }
}
module.exports = {writeBody, loadWrite};

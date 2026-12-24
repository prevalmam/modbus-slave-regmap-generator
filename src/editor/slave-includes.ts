// Conditional dependencies of the generated C templates (BARR-C 4.3.e).
// Keep headers that check the signature of a definition, even without a call.
function usedSlaveIncludes(includes: string[], source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " ");
  const stringHeader = /\b(?:size_t|NULL|mem(?:chr|cmp|cpy|move|set)|str(?:cat|chr|cmp|coll|cpy|cspn|error|len|ncat|ncmp|ncpy|pbrk|rchr|spn|str|tok|xfrm))\b/;
  return includes.filter(line => {
    switch (line) {
      case '#include "modbus_reg_idx_slave.h"':
        return /\bMODBUS_INDEX_\w+/.test(code);
      case '#include "modbus_reg_busy_slave.h"':
        return /\bmodbus_user_is_busy_\w+\b/.test(code);
      case '#include "modbus_reg_update_notify_slave.h"':
        return /\b(?:modbus_register_update_source_t|MODBUS_REGISTER_UPDATE_SOURCE_\w+|modbus_user_\w+_updated)\b/.test(code);
      case "#include <string.h>":
        return stringHeader.test(code);
      default:
        return true;
    }
  });
}

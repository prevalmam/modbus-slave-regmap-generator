
/* Generate C90-compatible slave code from the validated JSON definition. */
type GeneratedFiles = Record<string, string>;
type GeneratorEntry = Omit<RegisterDefinition, "valueDomain" | "address"> & {
  address: number;
  internal: boolean;
  min: number | Unused;
  max: number | Unused;
  default: number | string;
  definition?: RegisterEnum;
  bitsetDefinition?: BitsetDefinition;
  count: number;
  bytes: number;
  registerCount: number;
  array: boolean;
  enumType: string;
  slot: string;
  start: number;
};
type NumericEntry = GeneratorEntry & {
  type: NumericType;
  min: number;
  max: number;
  default: number;
};

const C_ACCESS: Record<RegisterDefinition["access"], string> = {
  RO: "ACCESS_READ", WO: "ACCESS_WRITE", RW: "ACCESS_READWRITE", "-": "ACCESS_READ"
};
const C_TYPES: Record<RegisterType, string> = {
  uint16_t: "REG_TYPE_UINT16", uint32_t: "REG_TYPE_UINT32", float: "REG_TYPE_FLOAT",
  string: "REG_TYPE_STRING", reserved: "REG_TYPE_RESERVED"
};
const SCALAR_SUFFIX: Record<NumericType, string> = {uint16_t: "uint16", uint32_t: "uint32", float: "float"};
const indexMacro = (entry: GeneratorEntry) => "MODBUS_IDX_" + entry.name;
const isNumericEntry = (entry: GeneratorEntry): entry is NumericEntry =>
  isOneOf(NUMERIC_TYPES, entry.type) && typeof entry.min === "number" &&
  typeof entry.max === "number" && typeof entry.default === "number";
const hasGroup = (entry: GeneratorEntry) => entry.type !== "reserved" && entry.groupValidate !== UNUSED;
const hex = (value: number, width: number) => value.toString(16).toUpperCase().padStart(width, "0");

function generatorEntries(project: ValidatedProject): GeneratorEntry[] {
  const {lengthDefs, registers, enums, bitsetDefs} = project.documentValue;
  const lengths = new Map(lengthDefs.map(entry => [entry.name, entry.length]));
  const definitions = new Map(enums.map(definition => [definition.id, definition]));
  const bitsById = new Map(bitsetDefs.map(definition => [definition.id, definition]));
  const used: Record<RegisterType, number> = {uint16_t: 0, uint32_t: 0, float: 0, string: 0, reserved: 0};
  return registers.map((row, index) => {
    const count = typeof row.length === "number" ? row.length : lengths.get(row.length);
    if (count === undefined) throw Error("配列長定義が見つかりません。" + row.name);
    const {valueDomain, type: typeName, ...fields} = row;
    const type = registerTypeFromName(typeName);
    if (!type) throw Error("Unknown register type: " + typeName);
    const bytes = TYPE_BYTES[type] * count;
    const start = used[type];
    if (type !== "reserved") {
      used[type] += count;
      if (used[type] > 65536) throw Error("Storage index exceeds uint16_t: " + row.name);
    }
    const array = isOneOf(NUMERIC_TYPES, type) && count > 1;
    let definition: RegisterEnum | undefined;
    let bitsetDefinition: BitsetDefinition | undefined;
    let values: Pick<GeneratorEntry, "min" | "max" | "default">;
    if (valueDomain.kind === "enum") {
      definition = definitions.get(valueDomain.enumId);
      const range = definition && enumRange(definition, valueDomain.defaultMemberId);
      if (!range) throw Error("列挙型または初期値が見つかりません。" + row.name);
      values = range;
    } else if (valueDomain.kind === "bitset") {
      bitsetDefinition = bitsById.get(valueDomain.bitsetId);
      if (!bitsetDefinition) throw Error("Missing bitset definition: " + row.name);
      values = {min: 0, max: bitsetDefinition.width === 32 ? 4294967295 : 65535, default: valueDomain.default};
    } else if (valueDomain.kind === "range") {
      values = {min: valueDomain.min, max: valueDomain.max, default: valueDomain.default};
    } else {
      values = {min: UNUSED, max: UNUSED, default: valueDomain.kind === "string" ? valueDomain.default : UNUSED};
    }
    return {...fields, ...values, type, address: row.address === UNUSED ? 0 : row.address, internal: row.address === UNUSED,
      definition, bitsetDefinition, groupValidate: row.groupValidate.toLowerCase(), count, bytes, array,
      registerCount: bytes / 2, start, slot: type === "reserved" ? "0U" : "MB_I" + index + "_" + row.name,
      enumType: C_TYPES[type] + (array ? "_ARRAY" : "")};
  });
}

function scalarLiteral(type: NumericType, value: number): string {
  if (type !== "float") return String(value) + (type === "uint32_t" ? "UL" : "U");
  if (Number.isInteger(value)) return BigInt(value).toString() + ".0f";
  // Python uses exponent notation below 1e-4 and pads the exponent to two digits.
  const text = Math.abs(value) < 0.0001 ? value.toExponential() : String(value);
  return text.replace(/e([+-])(\d)$/, (_, sign: string, digit: string) => "e" + sign + "0" + digit) + "f";
}

function stringInitializer(text: string, length: number): string {
  const bytes = Array.from(text, character => "0x" + hex(character.charCodeAt(0), 2));
  return "{" + bytes.concat(Array<string>(length - bytes.length).fill("0x00")).join(", ") + "}";
}

function generateRegisterIndex(entries: readonly GeneratorEntry[]): string {
  const definitions: string[] = [];
  entries.forEach((entry, index) => {
    if (entry.type === "reserved") return;
    definitions.push(`#define ${indexMacro(entry)}  (${index})`);
  });
  return ["#ifndef MODBUS_REG_IDX_SLAVE_H", "#define MODBUS_REG_IDX_SLAVE_H", "",
    "/* Modbus register index definitions */",
    ...definitions, "", "#endif", ""].join("\n");
}

const storageTypes = [...NUMERIC_TYPES, "string"] as const;
const storageSuffix = (type: RegisterType) => isOneOf(NUMERIC_TYPES, type) ? SCALAR_SUFFIX[type] : type;

// Only explicitly supported storage families can produce unused case labels.
const storageLabels: Record<typeof storageTypes[number], readonly string[]> = {
  uint16_t: ["REG_TYPE_UINT16", "REG_TYPE_UINT16_ARRAY"],
  uint32_t: ["REG_TYPE_UINT32", "REG_TYPE_UINT32_ARRAY"],
  float: ["REG_TYPE_FLOAT", "REG_TYPE_FLOAT_ARRAY"],
  string: ["REG_TYPE_STRING"]
};

// These two generated enums have simple comma-separated names. Reject an
// unclassified addition rather than silently routing it to a no-action case.
function requireEnumPolicy(header: string, type: string, classified: readonly string[]): void {
  const declaration = [...header.matchAll(/typedef enum\s*\{([^{}]*)\}\s*(\w+);/g)]
    .find(match => match[2] === type);
  const names = declaration?.[1].split(",").map(name => name.trim()).filter(Boolean);
  const expected = new Set(classified);
  if (!names || expected.size !== classified.length || names.length !== expected.size ||
      names.some(name => !expected.delete(name)) || expected.size) {
    throw Error("Review enum switch policy for " + type);
  }
}

// The table stores an element index, shared by RAM and its immutable value arrays.
function generateStorage(entries: readonly GeneratorEntry[]) {
  const header = entries.filter(e => e.type !== "reserved").map(e => `#define ${e.slot} (${e.start}U)`);
  const source: string[] = [];
  const bytes: string[] = [], reset: string[] = [], resetLocals: string[] = [];
  const capacity = new Map<string, number>();
  const inactive: string[] = [];
  requireEnumPolicy(REGMAP_INTERNAL_HEADER, "reg_type_t",
    [...storageTypes.flatMap(type => storageLabels[type]), "REG_TYPE_RESERVED"]);
  for (const type of storageTypes) {
    const members = entries.filter(e => e.type === type);
    const labels = storageLabels[type];
    if (!members.length) {
      inactive.push(...labels);
      continue;
    }
    const suffix = storageSuffix(type);
    const size = members.reduce((sum, e) => sum + e.count, 0);
    const fields = ["ram", "default", "min", "max"] as const;
    for (const field of fields) {
      if (type === "string" && (field === "min" || field === "max")) continue;
      const cType = type === "string" ? "char" : type;
      const declaration = `${field === "ram" ? "" : "const "}${cType} g_mb_${field}_${suffix}[${size}]`;
      // reset_entry always uses the defaults. Only numeric non-enum accessors
      // also expose a default getter (including arrays and bit sets).
      const localDefault = field === "default" && members.every(e => e.type === "string" || e.definition);
      const array = localDefault ? resetLocals : source;
      const indent = localDefault ? "    " : "";
      array.push(indent + "static " + declaration + " = {");
      for (const entry of members) {
        const key = field === "ram" ? "default" : field;
        const init = isNumericEntry(entry)
          ? Array<string>(entry.count).fill(scalarLiteral(entry.type, entry[key])).join(", ")
          : stringInitializer(String(entry.default), entry.count).slice(1, -1);
        array.push(`${indent}    ${init}, /* ${field === "ram" ? "" : field + "_"}${entry.name} */`);
      }
      array.push(indent + "};", "");
    }
    for (const label of labels) capacity.set(label, size);
    const cases = labels.map(label => "        case " + label + ":");
    const ram = `&g_mb_ram_${suffix}[entry->value_index]`;
    bytes.push(...cases, `            data = (unsigned char *)${ram};`, "            break;");
    reset.push(...cases, `            (void)memcpy(${ram}, &g_mb_default_${suffix}[entry->value_index], entry->size);`,
      "            break;");
  }
  // Only types used in this map need backing storage. A reserved range has no RAM.
  for (const entry of entries) {
    if (entry.type === "reserved") continue;
    const size = capacity.get(entry.enumType);
    if (size === undefined || !storageTypes.some(type => type === entry.type) ||
        entry.enumType !== C_TYPES[entry.type] + (entry.array ? "_ARRAY" : "") ||
        !Number.isInteger(entry.start) || entry.start < 0 ||
        !Number.isInteger(entry.count) || entry.count < 1 || entry.start + entry.count > size ||
        entry.bytes !== entry.count * TYPE_BYTES[entry.type]) {
      throw Error("Register storage or type dispatch missing: " + entry.name);
    }
  }
  const dispatch = (body: string[], note: string) => ["    switch (entry->type)", "    {", ...body,
    ...[...inactive, "REG_TYPE_RESERVED"].map(label => "        case " + label + ":"),
    "            /* @no_action No storage for this entry. */", "            break;",
    "        default:", "            /* @no_action " + note + " */", "            break;", "    }"];
  source.push("static unsigned char *modbus_reg_bytes(const reg_table_entry_t *entry)", "{",
    "    unsigned char *data = (void *)0;", "", ...dispatch(bytes, "Keep the null pointer for entries without storage."), "    return data;", "}");
  return {header: header.join("\n"), source, reset: [...resetLocals, ...dispatch(reset, "Keep unknown types unchanged.")].join("\n")};
}

// Decoder and NVM validation also contain cases for types absent from a given project.
function bindStorageBounds(template: string, entries: readonly GeneratorEntry[]): string {
  for (const type of NUMERIC_TYPES) {
    const suffix = SCALAR_SUFFIX[type];
    const present = entries.some(e => e.type === type);
    // A missing unsigned type uses the fallback range [0, 0]. Only its upper bound can fail.
    if (type !== "float") {
      const optional = new RegExp("@if_" + suffix + "@(.*?)@end@(\\n?)", "g");
      template = template.replace(optional, present ? "$1$2" : "");
    }
    for (const field of ["min", "max"]) {
      const key = field + "_" + suffix;
      template = template.replaceAll("@" + key + "@", present ? "g_mb_" + key + "[entry->value_index]" : "(" + type + ")0");
    }
  }
  return template.replace("@READ_WORDS@", entries.some(e => e.type === "uint16_t")
    ? READ_WORDS : "            result = -1;");
}

function generateRegisterMap(project: RegmapDocument, entries: readonly GeneratorEntry[], storage = generateStorage(entries)): GeneratedFiles {
  const hasStrings = entries.some(entry => entry.type === "string");
  const referencedLengths = new Set(entries.map(entry => entry.length));
  const lengthMacros = project.lengthDefs.filter(def => referencedLengths.has(def.name))
    .map(({name,length}) => `#define ${name} (${length}U)\n`).join("");
  const maxEntrySize = entries.reduce((maximum, entry) =>
    entry.type !== "reserved" && entry.nvmOffset !== UNUSED ? Math.max(maximum, entry.bytes) : maximum, 0);
  const header = REGMAP_HEADER.replace("@NVM_SIZE@", String(project.config.nvmSize))
    .replace("@NVM_MAX_ENTRY_SIZE_BYTES@", String(maxEntrySize)).replace("@LENGTH_DEFS@", lengthMacros);
  const tableRows: string[] = [];
  for (const entry of entries) {
    const {type, count} = entry;
    const offset = entry.nvmOffset === UNUSED ? "NVM_OFFSET_UNUSED" : "0x" + hex(entry.nvmOffset,4) + "U";
    const length = typeof entry.length === "number" ? entry.length + "U" : entry.length;
    const size = type === "reserved" ? entry.bytes + "U" :
      type === "string" ? "sizeof(char) * " + length :
      "sizeof(" + type + ")" + (entry.array ? " * " + length : "");
    tableRows.push("    {", ...[entry.address, offset, size, entry.slot,
      entry.enumType, count, entry.internal ? "ACCESS_INTERNAL" : C_ACCESS[entry.access]].map(value => "        " + value + ","), "    },");
  }
  return {
    "modbus_reg_map_slave.h": header,
    "modbus_reg_map_slave_internal.h": REGMAP_INTERNAL_HEADER
      .replace("@STORAGE@", storage.header).replace("@REG_TABLE_COUNT@", String(entries.length))
      .replace("@STRING_LENGTH_DECL@", hasStrings ? STRING_LENGTH_DECL : ""),
    "modbus_reg_map_slave.c": ['#include "modbus_reg_map_slave_internal.h"', "", ...storage.source, "",
      "const reg_table_entry_t g_reg_table_slave[MODBUS_REG_TABLE_COUNT] = {", ...tableRows, "};", "",
      REGMAP_FOOTER.replace("@STRING_LENGTH_IMPL@", hasStrings ? STRING_LENGTH_IMPL : "")].join("\n")
  };
}


function fillC(template: string, bindings: Record<string, string | number>): string {
  return template.replace(/@([A-Z_]+)@/g, (_, key: string) => {
    if (!Object.hasOwn(bindings, key)) throw Error("Missing C template binding: " + key);
    return String(bindings[key]);
  });
}

function accessBindings(entry: GeneratorEntry) {
  const suffix = isOneOf(NUMERIC_TYPES, entry.type) ? SCALAR_SUFFIX[entry.type] : "";
  return {NAME: entry.name, BASE: entry.type, COUNT: entry.count, COUNT_PLUS_ONE: entry.count + 1,
    SLOT: entry.slot, POOL: storageSuffix(entry.type), SET: "reg_slave_set_" + suffix,
    NOTIFY: entry.updateNotify ? (entry.type === "string" || entry.array ? "    " : "") + `    modbus_reg_update_notify_internal_set(${indexMacro(entry)});\n` : ""};
}

const ENUM_INCLUDE = '#include "modbus_reg_enums_slave.h"';
const ENUM_INTERNAL_INCLUDE = '#include "modbus_reg_enum_internal_slave.h"';

function generateEnums(definitions: readonly RegisterEnum[], entries: readonly GeneratorEntry[]): GeneratedFiles {
  const assigned = entries.filter(entry => entry.definition);
  if (!assigned.length) return {};
  const assignedIds = new Set(assigned.map(entry => entry.definition!.id));
  const header = ["#ifndef MODBUS_REG_ENUMS_SLAVE_H", "#define MODBUS_REG_ENUMS_SLAVE_H", ""];
  const internal = ["#ifndef MODBUS_REG_ENUM_INTERNAL_SLAVE_H", "#define MODBUS_REG_ENUM_INTERNAL_SLAVE_H", "",
    "#include <stdint.h>", ENUM_INCLUDE, ""];
  const source = [ENUM_INTERNAL_INCLUDE, '#include "modbus_reg_idx_slave.h"', ""];
  for (const {id, members} of definitions) {
    if (!assignedIds.has(id)) continue;
    const type = id + "_t";
    const constants = members.map((member, index) => "    " + enumMemberCName(id, member.id) + " = " + index);
    header.push("typedef enum", "{", constants.join(",\n"), "} " + type + ";", "");
    internal.push(
      `int ${enumConversionName(id, "from")}(uint16_t raw, ${type} *out_value);`,
      `int ${enumConversionName(id, "to")}(${type} value, uint16_t *out_raw);`, "");

    const table = "s_" + id + "_register_values";
    const values = members.map(member => member.value + "U");
    source.push(`static const uint16_t ${table}[${values.length}U] =
{
${values.map(value => "    " + value).join(",\n")}
};

int ${enumConversionName(id, "from")}(uint16_t raw, ${type} *out_value)
{
    int result = 0;

    if (out_value != (void *)0)
    {
        uint16_t index = 0U;

        while ((index < ${values.length}U) && (${table}[index] != raw))
        {
            ++index;
        }
        if (index < ${values.length}U)
        {
            *out_value = (${type})index;
            result = 1;
        }
    }
    return result;
}

int ${enumConversionName(id, "to")}(${type} value, uint16_t *out_raw)
{
    unsigned long index;
    int result = 0;

    index = (unsigned long)value;
    if ((out_raw != (void *)0) && (index < ${values.length}UL))
    {
        *out_raw = ${table}[index];
        result = 1;
    }
    return result;
}`, "");
  }
  const check = "int modbus_reg_enum_wire_value_is_valid(uint16_t table_index, uint16_t raw)";
  internal.push(check + ";", "");
  source.push(check, "{", "    int result;", "", "    switch (table_index)", "    {");
  for (const entry of assigned) {
    const id = entry.definition!.id;
    source.push(`        case ${indexMacro(entry)}:
        {
            ${id}_t value;
            result = ${enumConversionName(id, "from")}(raw, &value);
            break;
        }`);
  }
  source.push("        default:", "            result = 1;", "            break;", "    }", "    return result;", "}", "");
  header.push("#endif", "");
  internal.push("#endif", "");
  return {"modbus_reg_enums_slave.h": header.join("\n"),
    "modbus_reg_enum_internal_slave.h": internal.join("\n"), "modbus_reg_enums_slave.c": source.join("\n")};
}

function enumAccessSource(entry: GeneratorEntry, definition: RegisterEnum): string {
  const {name} = entry;
  const {id} = definition;
  const notify = entry.updateNotify ? `
            modbus_reg_update_notify_internal_set(${indexMacro(entry)});` : "";
  return `int get_${name}(${id}_t *out_value)
{
    return ${enumConversionName(id, "from")}(g_mb_ram_uint16[${entry.slot}],
                                 out_value);
}


int set_${name}(${id}_t value)
{
    uint16_t raw;
    int result = 0;

    if (${enumConversionName(id, "to")}(value, &raw) != 0)
    {
        if (reg_slave_set_uint16(${indexMacro(entry)}, raw) != 0)
        {${notify}
            result = 1;
        }
    }
    return result;
}
`;
}

function generateBitsetTypes(definitions: readonly BitsetDefinition[]): GeneratedFiles {
  if (!definitions.length) return {};
  const header = ["#ifndef MODBUS_REG_BITS_SLAVE_H", "#define MODBUS_REG_BITS_SLAVE_H", "", "#include <stdint.h>", "",
    "typedef enum", "{", "    MODBUS_BIT_OFF = 0,", "    MODBUS_BIT_ON = 1", "} modbus_bit_state_t;", ""];
  for (const definition of definitions) {
    for (const bit of definition.bits) {
      header.push(`#define ${bitMaskName(definition, bit)} (${definition.width === 32 ? "1UL" : "(uint16_t)1U"} << ${bit.bit})`);
    }
    header.push("", "typedef struct", "{", ...definition.bits.map(bit => `    modbus_bit_state_t ${bit.id};`),
      `} ${definition.id}_bits_t;`, "");
  }
  header.push("#endif", "");
  return {"modbus_reg_bits_slave.h": header.join("\n")};
}

function bitPacker(width: number): string {
  const type = `uint${width}_t`;
  return `typedef struct
{
    ${type} value;
    int valid;
} bit_pack_${width}_t;

static void pack_bit_${width}(bit_pack_${width}_t *work, modbus_bit_state_t state, ${type} mask)
{
    if (state == MODBUS_BIT_ON)
    {
        work->value = (${type})(work->value | mask);
    }
    else if (state == MODBUS_BIT_OFF)
    {
        /* @no_action The bit is already clear. */
    }
    else
    {
        work->valid = 0;
    }
}`;
}

function bitsetAccess(entry: GeneratorEntry, definition: BitsetDefinition): {header: string; source: string} {
  const {name, type} = entry;
  const bitsType = definition.id + "_bits_t";
  const full = definition.bits.length === definition.width;
  const width = definition.width;
  const mask = definition.bits.map(bit => bitMaskName(definition, bit)).join(" | ");
  const packed = full ? "work.value" :
    `(${type})((get_${name}() & (${type})~(${mask})) | work.value)`;
  const {POOL: pool, SET: set} = accessBindings(entry);
  const notify = entry.updateNotify ? `\n        modbus_reg_update_notify_internal_set(${indexMacro(entry)});` : "";
  const header = [`${type} get_${name}(void);`, `${type} get_${name}_default(void);`,
    `${bitsType} get_${name}_bits(void);`, `int set_${name}_bits(${bitsType} bits);`, `int clear_${name}_all(void);`];
  const source = [`${type} get_${name}(void)
{
    return g_mb_ram_${pool}[${entry.slot}];
}

${type} get_${name}_default(void)
{
    return g_mb_default_${pool}[${entry.slot}];
}

static int apply_${name}_bits_raw(${type} raw)
{
    int result = 0;

    if (${set}(${indexMacro(entry)}, raw) != 0)
    {${notify}
        result = 1;
    }
    return result;
}

${bitsType} get_${name}_bits(void)
{
    ${bitsType} bits;
    ${type} raw;

    raw = get_${name}();
${definition.bits.map(bit => `    bits.${bit.id} = ((raw & ${bitMaskName(definition, bit)}) != 0${definition.width === 32 ? "UL" : "U"}) ? MODBUS_BIT_ON : MODBUS_BIT_OFF;`).join("\n")}
    return bits;
}

int set_${name}_bits(${bitsType} bits)
{
    int result = 0;
    bit_pack_${width}_t work = { ${width === 32 ? "0UL" : "0U"}, 1 };

${definition.bits.map(bit => `    pack_bit_${width}(&work, bits.${bit.id}, ${bitMaskName(definition, bit)});`).join("\n")}
    if (work.valid != 0)
    {
        result = apply_${name}_bits_raw(${packed});
    }
    return result;
}

int clear_${name}_all(void)
{
    return apply_${name}_bits_raw(0${definition.width === 32 ? "UL" : "U"});
}`];
  for (const bit of definition.bits) {
    const mask = bitMaskName(definition, bit);
    header.push(`modbus_bit_state_t get_${name}_${bit.id}(void);`, `int set_${name}_${bit.id}(modbus_bit_state_t on);`);
    source.push(`modbus_bit_state_t get_${name}_${bit.id}(void)
{
    return ((get_${name}() & ${mask}) != 0${definition.width === 32 ? "UL" : "U"}) ? MODBUS_BIT_ON : MODBUS_BIT_OFF;
}

int set_${name}_${bit.id}(modbus_bit_state_t on)
{
    int result = 0;

    if ((on == MODBUS_BIT_OFF) || (on == MODBUS_BIT_ON))
    {
        ${type} raw;

        raw = (${type})(get_${name}() & (${type})~${mask});
        if (on == MODBUS_BIT_ON)
        {
            raw = (${type})(raw | ${mask});
        }
        result = apply_${name}_bits_raw(raw);
    }
    return result;
}`);
  }
  return {header: header.join("\n") + "\n", source: source.join("\n\n") + "\n"};
}

function arraySetterChecks(entry: GeneratorEntry) {
  const unsignedMax = entry.type === "uint16_t" ? 65535 : entry.type === "uint32_t" ? 4294967295 : undefined;
  const checkMin = unsignedMax === undefined || entry.min !== 0;
  const checkMax = unsignedMax === undefined || entry.max !== unsignedMax;
  const index = "index < " + entry.count + "U";
  const bound = (name: "min" | "max") =>
    `    const ${entry.type} ${name} = g_mb_${name}_${storageSuffix(entry.type)}[${entry.slot}];\n`;
  const bounds = (checkMin ? bound("min") : "") + (checkMax ? bound("max") : "");
  // Keep the original rejection test for floats, including its NaN behavior.
  let valid = index;
  if (checkMin && checkMax) valid = `(${index}) && !((value < min) || (value > max))`;
  else if (checkMin) valid = `(${index}) && (value >= min)`;
  else if (checkMax) valid = `(${index}) && (value <= max)`;
  return {BOUNDS: bounds, VALID: valid};
}

function generateAccess(entries: readonly GeneratorEntry[], owners?: Map<string, AccessOwner>): GeneratedFiles {
  const actual = entries.filter(entry => entry.type !== "reserved");
  const types = new Set(actual.map(entry => entry.type));
  const scalarTypes = new Set(actual.filter(entry => entry.count === 1).map(entry => entry.type));
  const header = [actual.some(entry => entry.definition) ?
    ACCESS_HEADER_START.replace("#include <stdint.h>", "#include <stdint.h>\n" + ENUM_INCLUDE) : ACCESS_HEADER_START];
  if (actual.some(entry => entry.bitsetDefinition)) header.push('#include "modbus_reg_bits_slave.h"');
  const source = [ACCESS_SOURCE_START];
  if (actual.some(entry => entry.definition)) source.push(ENUM_INTERNAL_INCLUDE);
  if (types.size) source.push("#include <string.h>");
  source.push(ACCESS_NVM_HELPER);
  if (types.has("string")) source.push(ACCESS_STRING_HELPERS);
  for (const type of NUMERIC_TYPES) {
    if (scalarTypes.has(type)) source.push(fillC(ACCESS_SCALAR_CORE, {
      BASE: type, POOL: SCALAR_SUFFIX[type], SET: "reg_slave_set_" + SCALAR_SUFFIX[type]
    }));
  }
  for (const width of [16, 32]) {
    if (actual.some(entry => entry.bitsetDefinition?.width === width)) source.push(bitPacker(width));
  }
  source.push("/* Access function implementations */");
  for (const entry of actual) {
    const bindings = accessBindings(entry);
    if (entry.definition) {
      const type = entry.definition.id + "_t";
      header.push(`int get_${entry.name}(${type} *out_value);\nint set_${entry.name}(${type} value);\n`);
      source.push(enumAccessSource(entry, entry.definition));
    } else if (entry.bitsetDefinition) {
      const bits = bitsetAccess(entry, entry.bitsetDefinition);
      header.push(bits.header);
      source.push(bits.source);
    } else if (entry.type === "string") {
      header.push(fillC(ACCESS_STRING_H, bindings));
      source.push(fillC(ACCESS_STRING_C, bindings));
    } else if (entry.array) {
      header.push(fillC(ACCESS_ARRAY_H, bindings));
      source.push(fillC(ACCESS_ARRAY_C, {...bindings, ...arraySetterChecks(entry)}));
    } else {
      const masked = entry.type === "uint16_t" || entry.type === "uint32_t";
      const declaration = masked ? ACCESS_SCALAR_H.replace("@MASK_DECL@", ACCESS_MASK_H) :
        ACCESS_SCALAR_H.replace("@MASK_DECL@\n", "");
      const setter = entry.updateNotify ? ACCESS_SCALAR_SET_NOTIFY : ACCESS_SCALAR_SET;
      const body = ACCESS_SCALAR_C.replace("@SETTER@", setter);
      header.push(fillC(declaration, bindings));
      source.push(fillC(masked ? body + ACCESS_MASK_C : body.slice(0, -1), bindings));
    }
    // Capture the exact owner while emitting each block. Prefix matching would
    // confuse registers such as "level" and "level_min".
    if (owners) {
      const owner = {register: entry.name, address: entry.internal ? null : entry.address};
      for (const fn of header[header.length - 1].matchAll(/^\w+\s+(\w+)\s*\(/gm)) owners.set(fn[1], owner);
    }
  }
  header.push("#endif");
  return {"modbus_reg_access_slave.h": header.join("\n") + "\n",
    "modbus_reg_access_slave.c": source.join("\n").trimEnd() + "\n"};
}

function generateNotifications(entries: readonly GeneratorEntry[]): GeneratedFiles {
  const notified = entries.filter(entry => entry.updateNotify).sort((a,b) => a.address - b.address);
  const masterNotified = notified.filter(entry => !entry.internal);
  const header = [`#ifndef MODBUS_REG_UPDATE_NOTIFY_SLAVE_H
#define MODBUS_REG_UPDATE_NOTIFY_SLAVE_H

#include <stdint.h>
`];
  if (notified.length) header.push(`typedef enum
{
    MODBUS_REG_UPDATE_SOURCE_MASTER_WRITE = 1,
    MODBUS_REG_UPDATE_SOURCE_INTERNAL_SET = 2
} modbus_reg_update_source_t;
`);
  header.push("void modbus_reg_update_notify_master_write(uint16_t start_addr,",
    "                                           uint16_t num_regs);");
  if (notified.length) header.push("void modbus_reg_update_notify_internal_set(uint16_t table_index);");
  const source = [`#include "modbus_reg_idx_slave.h"
#include "modbus_reg_update_notify_slave.h"

void modbus_reg_update_notify_master_write(uint16_t start_addr,
                                           uint16_t num_regs)
{`];
  for (const entry of notified) {
    header.push("", `extern void modbus_user_${entry.name}_updated(`, "    modbus_reg_update_source_t source);");
  }
  if (masterNotified.length) {
    source.push("    const uint32_t end_addr = (uint32_t)start_addr + num_regs;", "");
    for (const entry of masterNotified) {
      const startsBefore = entry.address === 0 ? "start_addr == 0U" : `(uint32_t)start_addr <= ${entry.address}UL`;
      source.push(`    if ((${startsBefore}) &&
        (end_addr >= ${entry.address + entry.registerCount}UL))
    {
        modbus_user_${entry.name}_updated(
            MODBUS_REG_UPDATE_SOURCE_MASTER_WRITE);
    }`);
    }
  } else {
    source.push("    (void)start_addr;", "    (void)num_regs;");
  }
  source.push("}");
  if (notified.length) {
    source.push("", "void modbus_reg_update_notify_internal_set(uint16_t table_index)", "{",
      "    switch (table_index)", "    {");
    for (const entry of notified) {
      source.push(`        case ${indexMacro(entry)}:
            modbus_user_${entry.name}_updated(
                MODBUS_REG_UPDATE_SOURCE_INTERNAL_SET);
            break;`);
    }
    source.push("        default:", "            /* @no_action No internal update notification configured. */",
      "            break;", "    }", "}");
  }
  header.push("", "#endif");
  return {"modbus_reg_update_notify_slave.c": source.join("\n"),
    "modbus_reg_update_notify_slave.h": header.join("\n") + "\n"};
}

type ValidationGroups = ReadonlyMap<string, readonly GeneratorEntry[]>;

function snapshotField(entry: GeneratorEntry) {
  return `    const unsigned char *${entry.name};`;
}

function validationValueField(entry: GeneratorEntry) {
  const type = entry.definition ? entry.definition.id + "_t" : entry.type === "string" ? "char" : entry.type;
  return `    ${type} ${entry.name}${entry.array || entry.type === "string" ? `[${entry.count}U]` : ""};`;
}

function generateWriteGuards(entries: readonly GeneratorEntry[], groups: ValidationGroups): GeneratedFiles {
  const busy = entries.filter(entry => entry.busyReject);
  const checked = entries.filter(entry => entry.writeCheck);
  const header = [`#ifndef MODBUS_REG_WRITE_GUARD_SLAVE_H
#define MODBUS_REG_WRITE_GUARD_SLAVE_H

#include <stdint.h>${entries.some(entry => entry.definition && (entry.writeCheck || hasGroup(entry))) ? "\n" + ENUM_INCLUDE : ""}

typedef uint8_t MB_BOOL;
typedef uint8_t modbus_write_result_t;

#define MB_FALSE ((MB_BOOL)0U)${busy.length || groups.size ? "\n#define MB_TRUE  ((MB_BOOL)1U)" : ""}

#define MODBUS_WRITE_OK              ((modbus_write_result_t)0x00U)
#define MODBUS_WRITE_ILLEGAL_ADDRESS ((modbus_write_result_t)0x02U)
#define MODBUS_WRITE_ILLEGAL_VALUE   ((modbus_write_result_t)0x03U)
#define MODBUS_WRITE_DEVICE_FAILURE  ((modbus_write_result_t)0x04U)
#define MODBUS_WRITE_DEVICE_BUSY     ((modbus_write_result_t)0x06U)
`];
  if (checked.some(entry => entry.type === "string")) {
    header.push(`typedef struct
{
    const char *data;
    uint16_t length;
} modbus_string_view_t;
`);
  }
  header.push("/* Validation arguments own copies; valid only during the callback. */");
  for (const [group, groupEntries] of groups) {
    header.push("", "typedef struct", "{");
    for (const entry of groupEntries) {
      header.push(validationValueField(entry));
    }
    header.push(`} ${groupAfterType(group)};`);
  }
  header.push("", "/* User-provided synchronous BUSY_REJECT callbacks */");
  for (const entry of busy) {
    header.push(`MB_BOOL modbus_user_is_busy_${entry.name}(void);`);
  }
  if (!busy.length) header.push("/* No BUSY_REJECT entries. */");
  header.push("", "/* User-provided WRITE_CHECK callbacks */");
  for (const entry of checked) {
    header.push(`extern modbus_write_result_t modbus_user_write_check_${entry.name}(`);
    if (entry.type === "string") header.push("    const modbus_string_view_t *current_value,", "    const modbus_string_view_t *new_value);");
    else if (entry.array) header.push(`    const ${entry.type} current_value[],`, `    const ${entry.type} new_value[],`, "    uint16_t count);");
    else {
      const type = entry.definition ? entry.definition.id + "_t" : entry.type;
      header.push(`    ${type} current_value,`, `    ${type} new_value);`);
    }
  }
  if (!checked.length) header.push("/* No WRITE_CHECK callbacks. */");
  header.push("", "/* User-provided GROUP_VALIDATE callbacks */");
  for (const [group, groupEntries] of groups) {
    const afterType = groupAfterType(group);
    header.push(`extern modbus_write_result_t modbus_user_group_validate_${group}(`,
      `    const ${afterType} *after);`);
  }
  if (!groups.size) header.push("/* No GROUP_VALIDATE callbacks. */");
  header.push("", "MB_BOOL modbus_write_guard_entry_is_busy(uint16_t reg_table_index);", "", "#endif", "");

  const source = ['#include "modbus_reg_write_guard_slave.h"', '#include "modbus_reg_idx_slave.h"', ""];
  source.push("MB_BOOL modbus_write_guard_entry_is_busy(uint16_t reg_table_index)", "{");
  if (busy.length) {
    source.push("    MB_BOOL result;", "", "    switch (reg_table_index)", "    {");
    for (const entry of busy) {
      source.push(`        case ${indexMacro(entry)}:`, `            result = modbus_user_is_busy_${entry.name}();`, "            break;");
    }
    source.push("        default:", "            result = MB_FALSE;", "            break;", "    }", "    return result;");
  } else {
    source.push("    (void)reg_table_index;", "    return MB_FALSE;");
  }
  source.push("}", "");
  return {"modbus_reg_write_guard_slave.h": header.join("\n"), "modbus_reg_write_guard_slave.c": source.join("\n")};
}


function generateParser(entries: readonly GeneratorEntry[], groups: ValidationGroups): GeneratedFiles {
  const withEnums = entries.some(entry => entry.definition);
  const checks: string[] = [];
  for (const entry of entries.filter(row => row.writeCheck)) {
    const {name, type} = entry;
    checks.push(`        case ${indexMacro(entry)}:`);
    if (entry.definition) {
      const id = entry.definition.id;
      checks.push(`        {
            ${id}_t current_value;
            ${id}_t new_value;

            if (${enumConversionName(id, "from")}(
                    load_write_u16(after_value), &new_value) == 0)
            {
                result = MODBUS_WRITE_ILLEGAL_VALUE;
            }
            else if (${enumConversionName(id, "from")}(
                    load_write_u16(modbus_reg_bytes(entry)), &current_value) == 0)
            {
                result = MODBUS_WRITE_DEVICE_FAILURE;
            }
            else
            {
                result = modbus_user_write_check_${name}(current_value, new_value);
            }
            break;
        }`);
    } else if (type === "string") {
      checks.push(`        {
            char current_data[${entry.count}U];
            char new_data[${entry.count}U];
            modbus_string_view_t current_value;
            modbus_string_view_t new_value;

            (void)memcpy((unsigned char *)current_data, modbus_reg_bytes(entry), sizeof(current_data));
            (void)memcpy((unsigned char *)new_data, after_value, sizeof(new_data));
            current_value.data = current_data;
            current_value.length = modbus_string_field_length(
                current_value.data, entry->size);
            new_value.data = new_data;
            new_value.length = modbus_string_field_length(
                new_value.data, entry->size);
            result = modbus_user_write_check_${name}(
                &current_value, &new_value);
            break;
        }`);
    } else if (entry.array) {
      checks.push(`        {
            ${type} current_value[${entry.count}U];
            ${type} new_value[${entry.count}U];

            (void)memcpy((unsigned char *)current_value, modbus_reg_bytes(entry), sizeof(current_value));
            (void)memcpy((unsigned char *)new_value, after_value, sizeof(new_value));
            result = modbus_user_write_check_${name}(
                current_value, new_value, entry->length);
            break;
        }`);
    } else {
      checks.push(`        {
            ${type} current_value;
            ${type} new_value;

            (void)memcpy((unsigned char *)&current_value, modbus_reg_bytes(entry), sizeof(current_value));
            (void)memcpy((unsigned char *)&new_value, after_value, sizeof(new_value));
            result = modbus_user_write_check_${name}(current_value, new_value);
            break;
        }`);
    }
  }

  const init: string[] = [], pointers: string[] = [];
  const snapshots = entries.filter(hasGroup);
  for (const entry of snapshots) {
    const {name} = entry;
    init.push(`    snapshot->${name} = (const unsigned char *)&g_mb_ram_${storageSuffix(entry.type)}[${entry.slot}];`);
    pointers.push(`        case ${indexMacro(entry)}:`,
      `            plan->snapshot.${name} = after_value;`,
      `            plan->group_${entry.groupValidate}_affected = MB_TRUE;`,
      "            break;");
  }

  const flags: string[] = [], clearFlags: string[] = [], validation: string[] = [];
  if (!groups.size) validation.push("    (void)plan;");
  for (const [group, groupEntries] of groups) {
    const flag = `group_${group}_affected`;
    flags.push(`    MB_BOOL ${flag};`);
    clearFlags.push(`    plan->${flag} = MB_FALSE;`);
    const affected = `plan->${flag} != MB_FALSE`;
    validation.push(validation.length ? `    if ((result == 0) && (${affected}))` : `    if (${affected})`, "    {");
    const after = "validation_copy";
    validation.push(`        ${groupAfterType(group)} ${after};`, "");
    let canFail = false;
    for (const {definition, name, array, type} of groupEntries) {
      const source = `plan->snapshot.${name}`;
      const dest = `${after}.${name}`;
      const indent = canFail ? "            " : "        ";
      if (canFail) validation.push("        if (result == 0)", "        {");
      if (definition) {
        validation.push(`${indent}if (${enumConversionName(definition.id, "from")}(load_write_u16(${source}), &${dest}) == 0)
${indent}{
${indent}    result = (int)MODBUS_WRITE_DEVICE_FAILURE;
${indent}}`);
      } else if (array || type === "string") {
        validation.push(`${indent}(void)memcpy((unsigned char *)${dest}, ${source}, sizeof(${dest}));`);
      } else {
        validation.push(`${indent}(void)memcpy((unsigned char *)&${dest}, ${source}, sizeof(${dest}));`);
      }
      if (canFail) validation.push("        }");
      if (definition) canFail = true;
    }
    if (canFail) validation.push("        if (result == 0)", "        {");
    const indent = canFail ? "            " : "        ";
    validation.push(`${indent}result = (int)normalize_user_write_result(
${indent}    modbus_user_group_validate_${group}(&${after}));`);
    if (canFail) validation.push("        }");
    validation.push("    }");
  }

  const fallback = withEnums ? [
    "    if ((entry->type == REG_TYPE_UINT16) &&",
    "        (modbus_reg_enum_wire_value_is_valid(table_index,",
    "            load_write_u16(after_value)) == 0))",
    "    {",
    "        result = MODBUS_WRITE_ILLEGAL_VALUE;",
    "    }"
  ] : ["    /* @no_action No additional write check configured. */"];
  const writeBody = ["    modbus_write_result_t result = MODBUS_WRITE_OK;", ""];
  if (checks.length) {
    writeBody.push("    switch (table_index)", "    {", ...checks, "        default:",
      ...fallback.map(line => "        " + line), "            break;", "    }");
  } else if (withEnums) {
    writeBody.push(...fallback);
  } else {
    // Keep the common write pipeline and its result contract when no hook is configured.
    writeBody.push("    (void)table_index;", "    (void)entry;", "    (void)after_value;");
  }
  writeBody.push("    return result;");
  const blocks: Record<string, string[]> = {
    "@SNAPSHOT_TYPE@": snapshots.length ? ["/* Internal pointers never cross the validation callback boundary. */",
      "typedef struct", "{", ...snapshots.map(snapshotField), "} modbus_reg_snapshot_t;", ""] : [],
    "@SNAPSHOT_HELPERS@": snapshots.length ? [PARSER_SNAPSHOT_HELPERS
      .replace("@INITIALIZE@", () => init.join("\n")).replace("@SET_POINTER@", () => pointers.join("\n"))] : [],
    "@SNAPSHOT_FIELD@": snapshots.length ? ["    modbus_reg_snapshot_t snapshot;"] : [],
    "@SNAPSHOT_INIT@": snapshots.length ? ["    snapshot_initialize(&plan->snapshot);"] : [],
    "@SNAPSHOT_SET@": snapshots.length ? ["            record_group_write(plan, table_index, after_value);"] : [],
    "@LOAD_ENUM@": withEnums ? [`/* The candidate may start at any byte offset. */
static uint16_t load_write_u16(const unsigned char *source)
{
    uint16_t value;

    (void)memcpy((unsigned char *)&value, source, sizeof(value));
    return value;
}
`] : [],
    "@WRITE_CHECK_BODY@": writeBody,
    "@GROUP_FLAGS@": flags, "@GROUP_INIT@": clearFlags, "@GROUP_VALIDATE@": validation
  };
  const atomic = PARSER_ATOMIC.split("\n").flatMap(line => blocks[line] ?? [line]).join("\n")
    .replace("@PLAN_QUALIFIER@", snapshots.length ? "" : "const ");
  return {"modbus_parser.h": PARSER_HEADER, "modbus_parser.c": PARSER_SOURCE
    .replace("@ENUM_INCLUDE@\n", withEnums ? ENUM_INTERNAL_INCLUDE + "\n" : "").replace("@ATOMIC@", () => atomic)};
}

// Scan the generator's ASCII C90 output as one set, including macros and file-local
// names. This is a conservative spelling comparison, independent of C scopes.
function generatedIdentifierStats(files: GeneratedFiles) {
  const names = new Set<string>();
  // Skip header paths, directives, comments, literals and preprocessing numbers.
  const token = /^[ \t]*#[ \t]*(?:include[ \t]*<[^>\n]*>|[A-Za-z_]\w*)|\/\*[\s\S]*?\*\/|\/\/[^\n]*|L?"(?:\\.|[^"\\])*"|L?'(?:\\.|[^'\\])*'|\.?\d(?:[eEpP][+-]|[\w.])*|([A-Za-z_]\w*)/gm;
  for (const source of Object.values(files)) {
    for (const [, name] of source.replace(/\\\r?\n/g, "").matchAll(token)) {
      if (name && !C_KEYWORDS.has(name)) names.add(name);
    }
  }
  // A pair with the longest common prefix is adjacent in lexical order.
  let longest = "", previous = "";
  let required = 0;
  let pair: string[] = [];
  for (const name of [...names].sort()) {
    if (name.length > longest.length) longest = name;
    if (previous) {
      let common = 0;
      while (common < previous.length && previous[common] === name[common]) common++;
      if (common + 1 > required) {
        required = common + 1;
        pair = [previous, name];
      }
    }
    previous = name;
  }
  return {maxLength: longest.length, longest, requiredPrefix: required, pair};
}

// Keep each generator independent, then emit one translation unit with private storage.
function assembleSlave(files: GeneratedFiles): void {
  const includes = new Set<string>();
  const sections = [
    ["map", "Register map and storage"],
    ["enums", "Enumeration conversions"],
    ["update_notify", "Update notifications"],
    ["write_guard", "Write guards"],
    ["access", "Register access"],
    ["nvm", "Nonvolatile storage"],
    ["parser", "Protocol parser"]
  ].filter(([key]) => key !== "enums" || Object.hasOwn(files, "modbus_reg_enums_slave.c"))
    .map(([key, title]) => {
      const name = key === "parser" ? "modbus_parser.c" : `modbus_reg_${key}_slave.c`;
      const body = files[name].replace(/^#include [^\n]+/gm, line => {
        includes.add(line);
        return "";
      }).trim();
      delete files[name];
      return `/* --- ${title} --- */\n${body}`;
    });
  if (Object.keys(files).some(name => name.endsWith(".c"))) throw Error("Unassigned slave C source");
  files["modbus_slave.c"] = [...includes, "", sections.join("\n\n"), ""].join("\n");
}

function generateModbusFiles(validated: ValidatedProject, owners?: Map<string, AccessOwner>): GeneratedFiles {
  const entries = generatorEntries(validated);
  const groups = new Map<string, GeneratorEntry[]>();
  for (const entry of entries.filter(hasGroup)) {
    const members = groups.get(entry.groupValidate);
    if (members) members.push(entry);
    else groups.set(entry.groupValidate, [entry]);
  }
  const {enums, bitsetDefs} = validated.documentValue;
  const assignedBits = new Set(entries.map(entry => entry.bitsetDefinition?.id));
  const storage = generateStorage(entries);
  const files: GeneratedFiles = {
    ...generateNvm(validated.documentValue, entries, storage.reset),
    ...generateEnums(enums, entries),
    ...generateBitsetTypes(bitsetDefs.filter(def => assignedBits.has(def.id))),
    ...generateRegisterMap(validated.documentValue, entries, storage),
    "modbus_reg_idx_slave.h": generateRegisterIndex(entries),
    ...generateAccess(entries, owners),
    ...generateNotifications(entries),
    ...generateWriteGuards(entries, groups),
    ...generateParser(entries, groups)
  };
  for (const name of ["modbus_parser.c", "modbus_reg_nvm_slave.c"]) {
    files[name] = bindStorageBounds(files[name], entries);
  }
  assembleSlave(files);
  for (const name of Object.keys(files)) {
    if (!files[name].endsWith("\n")) files[name] += "\n";
  }
  return files;
}


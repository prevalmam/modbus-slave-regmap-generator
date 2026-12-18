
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
  parameter: number;
  parameterSlot: string;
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
const registerCType = (kind: RegisterType) => kind === "float" ? "modbus_float32_t" : kind === "string" ? "char" : kind;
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

  const entries = registers.map<GeneratorEntry>((row, index) => {
    const count = typeof row.length === "number" ? row.length : lengths.get(row.length);
    if (count === undefined) throw Error("配列長定義が見つかりません。" + row.name);
    const {valueDomain, type: typeName, ...fields} = row;
    const type = registerTypeFromName(typeName);
    if (!type) throw Error("Unknown register type: " + typeName);
    const bytes = TYPE_BYTES[type] * count;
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
      registerCount: bytes / 2, start: 0, parameter: 0, parameterSlot: "0U", slot: type === "reserved" ? "0U" : "MB_I" + index + "_" + row.name,
      enumType: C_TYPES[type] + (array ? "_ARRAY" : "")};
  });
  // Keep the public register order. Within each type, place scalars first so
  // only a second array of the same type needs a distinct parameter index.
  for (const type of storageTypes) {
    let offset = 0;
    for (const [i, entry] of storageMembers(entries, type).entries()) {
      entry.start = offset;
      entry.parameter = type === "string" ? offset : i;
      entry.parameterSlot = entry.parameter === offset ? entry.slot : "MB_P" + entry.slot.slice(4);
      offset += entry.count;
      if (offset > 65536) throw Error("Storage index exceeds uint16_t: " + entry.name);
    }
  }
  return entries;
}

function storageMembers(entries: readonly GeneratorEntry[], type: RegisterType) {
  return entries.filter(e => e.type === type).sort((a,b) => Number(a.array) - Number(b.array));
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

// Numeric RAM has one slot per element. Bounds and defaults have one per
// register. String defaults still hold all bytes, including the terminator.
function generateStorage(entries: readonly GeneratorEntry[], needsBytes: boolean) {
  const header = entries.filter(e => e.type !== "reserved").map(e => `#define ${e.slot} (${e.start}U)`);
  const separate = entries.filter(e => e.parameter !== e.start);
  for (const e of separate) header.push(`#define ${e.parameterSlot} (${e.parameter}U)`);
  let readWords = READ_WORDS;
  const source: string[] = [];
  const bytes: string[] = [], reset: string[] = [], resetLocals: string[] = [];
  const capacity = new Map<string, number>();
  const inactive: string[] = [];
  requireEnumPolicy(REGMAP_INTERNAL_HEADER, "reg_type_t",
    [...storageTypes.flatMap(type => storageLabels[type]), "REG_TYPE_RESERVED"]);
  for (const type of storageTypes) {
    const members = storageMembers(entries, type);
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
      const cType = registerCType(type);
      const extent = field === "ram" || type === "string" ? size : members.length;
      const declaration = `${field === "ram" ? "" : "const "}${cType} g_mb_${field}_${suffix}[${extent}]`;
      // reset_entry always uses the defaults. Only numeric non-enum accessors
      // also expose a default getter (including arrays and bit sets).
      const localDefault = field === "default" && members.every(e => e.type === "string" || e.definition);
      const array = localDefault ? resetLocals : source;
      const indent = localDefault ? "    " : "";
      array.push(indent + "static " + declaration + " = {");
      for (const entry of members) {
        const key = field === "ram" ? "default" : field;
        const init = isNumericEntry(entry)
          ? Array<string>(field === "ram" ? entry.count : 1).fill(scalarLiteral(entry.type, entry[key])).join(", ")
          : stringInitializer(String(entry.default), entry.count).slice(1, -1);
        array.push(`${indent}    ${init}, /* ${field === "ram" ? "" : field + "_"}${entry.name} */`);
      }
      array.push(indent + "};", "");
    }
    for (const label of labels) capacity.set(label, size);
    const cases = labels.map(label => "        case " + label + ":");
    // value_index addresses the compact parameter pool. Only arrays whose
    // RAM starts can diverge require a lookup. No per-scalar storage.
    const arrays = members.filter(entry => entry.array);
    let start = "entry->value_index";
    if (arrays.length > 1) {
      const first = arrays[0].parameter;
      const helper = "ram_offset_" + suffix;
      source.push(`static uint16_t ${helper}(uint16_t slot)`, "{",
        `    static const uint16_t starts[${arrays.length}] = {`,
        ...arrays.map(entry => `        ${entry.slot},`), "    };");
      if (first === 0) {
        source.push("    return starts[slot];");
      } else {
        source.push("    uint16_t offset = slot;", "",
          `    if (slot >= ${first}U)`, "    {",
          `        offset = starts[slot - ${first}U];`, "    }", "    return offset;");
      }
      source.push("}", "");
      start = `${helper}(entry->value_index)`;
      if (type === "uint16_t") {
        readWords = `            {
                const uint16_t offset = ${start};

${READ_WORDS.replace("entry->value_index", "offset").replace(/^/gm, "    ")}
            }`;
      }
    }
    const ram = `&g_mb_ram_${suffix}[${start}]`;
    bytes.push(...cases, `            data = (modbus_uint8_t *)${ram};`, "            break;");
    if (arrays.length) {
      reset.push(...cases, `        {
            uint16_t i;
            const ${registerCType(type)} initial = g_mb_default_${suffix}[entry->value_index];${arrays.length > 1 ? `\n            const uint16_t offset = ${start};` : ""}

            for (i = 0U; i < entry->length; ++i)
            {
                g_mb_ram_${suffix}[${arrays.length > 1 ? "offset" : start} + i] = initial;
            }
            break;
        }`);
    } else {
      reset.push(...cases, `            (void)memmove(${ram}, &g_mb_default_${suffix}[entry->value_index], entry->size);`,
        "            break;");
    }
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
  if (needsBytes) source.push("static modbus_uint8_t *modbus_reg_bytes(const reg_table_entry_t *entry)", "{",
    "    modbus_uint8_t *data = (void *)0;", "", ...dispatch(bytes, "Keep the null pointer for entries without storage."), "    return data;", "}");
  return {readWords, header: header.join("\n"), source, validator: needsBytes ? STRING_FIELD_VALIDATOR : "",
    reset: [...resetLocals, ...dispatch(reset, "Keep unknown types unchanged.")].join("\n")};
}

// Decoder and NVM validation also contain cases for types absent from a given project.
function bindStorageBounds(template: string, entries: readonly GeneratorEntry[], readWords: string): string {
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
      template = template.replaceAll("@" + key + "@", present ? `g_mb_${key}[entry->value_index]` : "(" + registerCType(type) + ")0");
    }
  }
  return template.replace("@READ_WORDS@", entries.some(e => e.type === "uint16_t")
    ? readWords : "            result = -1;");
}

type StringSupport = {decl: string; impl: string; helpers: string};

function generateRegisterMap(project: RegmapDocument, entries: readonly GeneratorEntry[],
  storage: ReturnType<typeof generateStorage>, nv: Persistence, strings: StringSupport): GeneratedFiles {
  const referencedLengths = new Set(entries.map(entry => entry.length));
  const lengthMacros = project.lengthDefs.filter(def => referencedLengths.has(def.name))
    .map(({name,length}) => `#define ${name} (${length}U)\n`).join("");
  const maxEntrySize = entries.reduce((maximum, entry) =>
    entry.type !== "reserved" && entry.nvmOffset !== UNUSED ? Math.max(maximum, entry.bytes) : maximum, 0);
  // Both codecs use byte and float operations even when those fields are absent.
  // A RAM-only internal map needs just the types used by its own accessors.
  const codecs = entries.some(e => e.type !== "reserved" && (!e.internal || e.nvmOffset !== UNUSED));
  const scalarTypes = [];
  if (codecs || strings.decl) scalarTypes.push("typedef unsigned char modbus_uint8_t;");
  if (codecs || entries.some(e => e.type === "float")) scalarTypes.push("typedef float modbus_float32_t;");
  const header = bindPersistence(REGMAP_HEADER, nv).replace("@NVM_SIZE@", String(project.config.nvmSize))
    .replace("@SCALAR_TYPES@", scalarTypes.join("\n"))
    .replace("@NVM_MAX_ENTRY_SIZE_BYTES@", String(maxEntrySize)).replace("@LENGTH_DEFS@", lengthMacros);
  const tableRows: string[] = [];
  for (const entry of entries) {
    const {type, count} = entry;
    const offset = entry.nvmOffset === UNUSED ? "NVM_OFFSET_UNUSED" : "0x" + hex(entry.nvmOffset,4) + "U";
    const length = typeof entry.length === "number" ? entry.length + "U" : entry.length;
    const size = type === "reserved" ? entry.bytes + "U" :
      type === "string" ? "sizeof(char) * " + length :
      "sizeof(" + registerCType(type) + ")" + (entry.array ? " * " + length : "");
    tableRows.push("    {", ...[entry.address, ...nv.offsets(offset), size, entry.parameterSlot,
      entry.enumType, count, entry.internal ? "ACCESS_INTERNAL" : C_ACCESS[entry.access]].map(value => "        " + value + ","), "    },");
  }
  return {
    "modbus_reg_map_slave.h": header,
    "modbus_reg_map_slave_internal.h": bindPersistence(REGMAP_INTERNAL_HEADER, nv)
      .replace("@STORAGE@", storage.header).replace("@REG_TABLE_COUNT@", String(entries.length))
      .replace("@STRING_LENGTH_DECL@", strings.decl),
    "modbus_reg_map_slave.c": ['#include "modbus_reg_map_slave_internal.h"', "", ...storage.source, "",
      "static const reg_table_entry_t g_reg_table_slave[MODBUS_REG_TABLE_COUNT] = {", ...tableRows, "};", "",
      strings.impl, storage.validator].join("\n")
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
  return {NAME: entry.name, BASE: registerCType(entry.type), COUNT: entry.count, COUNT_PLUS_ONE: entry.count + 1,
    SLOT: entry.slot, PARAM: entry.parameterSlot, POOL: storageSuffix(entry.type), SET: "reg_slave_set_" + suffix,
    NOTIFY: entry.updateNotify ? (entry.type === "string" || entry.array ? "    " : "") + `    modbus_reg_update_notify_internal_set(${indexMacro(entry)});\n` : ""};
}

const ENUM_INCLUDE = '#include "modbus_reg_enums_slave.h"';
const ENUM_INTERNAL_INCLUDE = '#include "modbus_reg_enum_internal_slave.h"';

type EnumSupport = {
  files: GeneratedFiles; include: string; internal: string; load: string[];
  validate: string; fallback: string[]; standalone: string[];
};

function generateEnums(definitions: readonly RegisterEnum[], entries: readonly GeneratorEntry[]): EnumSupport {
  const assigned = entries.filter(entry => entry.definition);
  if (!assigned.length) return {
    files: {}, include: "", internal: "", load: [], validate: "",
    fallback: ["    /* @no_action No additional write check configured. */"],
    standalone: [`    /*
     * Keep the write pipeline without extra checks.
     * @design MISRA-C:2012 2.7
     */`,
      "    (void)table_index;", "    (void)entry;", "    (void)after_value;"]
  };
  const assignedIds = new Set(assigned.map(entry => entry.definition!.id));
  const header = ["#ifndef MODBUS_REG_ENUMS_SLAVE_H", "#define MODBUS_REG_ENUMS_SLAVE_H", ""];
  const internal = ["#ifndef MODBUS_REG_ENUM_INTERNAL_SLAVE_H", "#define MODBUS_REG_ENUM_INTERNAL_SLAVE_H", "",
    "#include <stdint.h>", ENUM_INCLUDE, ""];
  const source = [ENUM_INTERNAL_INCLUDE, "#include <string.h>", '#include "modbus_reg_idx_slave.h"', ""];
  for (const {id, members} of definitions) {
    if (!assignedIds.has(id)) continue;
    const type = id + "_t";
    const constants = members.map((member, index) => "    " + enumMemberCName(id, member.id) + " = " + index);
    header.push("typedef enum", "{", constants.join(",\n"), "} " + type + ";", "");
    internal.push(
      `int16_t ${enumConversionName(id, "from")}(uint16_t raw, ${type} *out_value);`,
      `int16_t ${enumConversionName(id, "to")}(${type} value, uint16_t *out_raw);`, "");

    const table = "s_" + id + "_register_values";
    const count = `sizeof(${table}) /\n        sizeof(${table}[0])`;
    const values = members.map(member => `    { ${member.value}U, ${enumMemberCName(id, member.id)} }`);
    source.push(`static const struct
{
    uint16_t raw;
    ${type} value;
} ${table}[] =
{
${values.join(",\n")}
};`, "");
    for (const direction of ["from", "to"] as const) {
      const from = direction === "from";
      const input = from ? "raw" : "value";
      const output = from ? "value" : "raw";
      const args = from ? `uint16_t raw, ${type} *out_value` : `${type} value, uint16_t *out_raw`;
      source.push(`int16_t ${enumConversionName(id, direction)}(${args})
{
    const size_t count = ${count};
    int16_t result = 0;

    if (out_${output} != (void *)0)
    {
        uint16_t index = 0U;

        while ((index < count) && (${table}[index].${input} != ${input}))
        {
            ++index;
        }
        if (index < count)
        {
            *out_${output} = ${table}[index].${output};
            result = 1;
        }
    }
    return result;
}`, "");
    }
  }
  const check = "int16_t modbus_reg_enum_wire_value_is_valid(uint16_t table_index, uint16_t raw)";
  internal.push(check + ";", "");
  source.push(check, "{", "    int16_t result;", "", "    switch (table_index)", "    {");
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
  const fallback = [
    "    if (entry->type == REG_TYPE_UINT16)",
    "    {",
    "        if (modbus_reg_enum_wire_value_is_valid(table_index,",
    "                load_write_u16(after_value)) == 0)",
    "        {",
    "            result = MODBUS_WRITE_ILLEGAL_VALUE;",
    "        }",
    "    }"
  ];
  return {
    files: {"modbus_reg_enums_slave.h": header.join("\n"),
    "modbus_reg_enum_internal_slave.h": internal.join("\n"), "modbus_reg_enums_slave.c": source.join("\n")},
    include: ENUM_INCLUDE, internal: ENUM_INTERNAL_INCLUDE + "\n",
    validate: `
        if ((valid != 0U) && (entry->type == REG_TYPE_UINT16) && (entry->length == 1U)) {
            uint16_t raw;

            (void)memmove((modbus_uint8_t *)&raw, data, sizeof(raw));
            valid = (modbus_uint8_t)modbus_reg_enum_wire_value_is_valid(i, raw);
        }`,
    load: [`/* The candidate may start at any byte offset. */
static uint16_t load_write_u16(const modbus_uint8_t *source)
{
    uint16_t value;

    (void)memmove((modbus_uint8_t *)&value, source, sizeof(value));
    return value;
}
`],
    fallback, standalone: fallback
  };
}

function enumAccessSource(entry: GeneratorEntry, definition: RegisterEnum): string {
  const {name} = entry;
  const {id} = definition;
  const notify = entry.updateNotify ? `
            modbus_reg_update_notify_internal_set(${indexMacro(entry)});` : "";
  return `int16_t get_${name}(${id}_t *out_value)
{
    return ${enumConversionName(id, "from")}(g_mb_ram_uint16[${entry.slot}],
                                 out_value);
}


int16_t set_${name}(${id}_t value)
{
    uint16_t raw;
    int16_t result = 0;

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

function generateBitsetTypes(definitions: readonly BitsetDefinition[]) {
  if (!definitions.length) return {files: {} as GeneratedFiles, include: "", packers: [] as string[]};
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
  const widths = new Set(definitions.map(def => def.width));
  return {files: {"modbus_reg_bits_slave.h": header.join("\n")} as GeneratedFiles,
    include: '#include "modbus_reg_bits_slave.h"', packers: [...widths].sort().map(bitPacker)};
}

function bitPacker(width: number): string {
  const type = `uint${width}_t`;
  return `typedef struct
{
    ${type} value;
    int16_t valid;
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

function definedBitsName(definition: BitsetDefinition): string {
  return "MB_USED_" + definition.id.toUpperCase() + "_BITS";
}

function bitsetAccess(entry: GeneratorEntry, definition: BitsetDefinition): {header: string; source: string} {
  const {name, type} = entry;
  const bitsType = definition.id + "_bits_t";
  const full = definition.bits.length === definition.width;
  const width = definition.width;
  const preserve = full ? "" :
    `        const ${type} preserved = (${type})(get_${name}() &\n            (${type})~${definedBitsName(definition)});\n`;
  const packed = full ? "work.value" : `(${type})(preserved | work.value)`;
  const {POOL: pool, SET: set} = accessBindings(entry);
  const notify = entry.updateNotify ? `\n        modbus_reg_update_notify_internal_set(${indexMacro(entry)});` : "";
  const header = [`${type} get_${name}(void);`, `${type} get_${name}_default(void);`,
    `${bitsType} get_${name}_bits(void);`, `int16_t set_${name}_bits(${bitsType} bits);`, `int16_t clear_${name}_all(void);`];
  const source = [`${type} get_${name}(void)
{
    return g_mb_ram_${pool}[${entry.slot}];
}

${type} get_${name}_default(void)
{
    return g_mb_default_${pool}[${entry.slot}];
}

static int16_t apply_${name}_bits_raw(${type} raw)
{
    int16_t result = 0;

    if (${set}(${indexMacro(entry)}, raw) != 0)
    {${notify}
        result = 1;
    }
    return result;
}

${bitsType} get_${name}_bits(void)
{
    ${bitsType} bits;
    const ${type} raw = get_${name}();
${definition.bits.map(bit => `    bits.${bit.id} = ((raw & ${bitMaskName(definition, bit)}) != 0${definition.width === 32 ? "UL" : "U"}) ? MODBUS_BIT_ON : MODBUS_BIT_OFF;`).join("\n")}
    return bits;
}

int16_t set_${name}_bits(${bitsType} bits)
{
    int16_t result = 0;
    bit_pack_${width}_t work = { ${width === 32 ? "0UL" : "0U"}, 1 };

${definition.bits.map(bit => `    pack_bit_${width}(&work, bits.${bit.id}, ${bitMaskName(definition, bit)});`).join("\n")}
    if (work.valid != 0)
    {
${preserve}        result = apply_${name}_bits_raw(${packed});
    }
    return result;
}

int16_t clear_${name}_all(void)
{
    return apply_${name}_bits_raw(0${definition.width === 32 ? "UL" : "U"});
}`];
  for (const bit of definition.bits) {
    const mask = bitMaskName(definition, bit);
    header.push(`modbus_bit_state_t get_${name}_${bit.id}(void);`, `int16_t set_${name}_${bit.id}(modbus_bit_state_t on);`);
    source.push(`modbus_bit_state_t get_${name}_${bit.id}(void)
{
    return ((get_${name}() & ${mask}) != 0${definition.width === 32 ? "UL" : "U"}) ? MODBUS_BIT_ON : MODBUS_BIT_OFF;
}

int16_t set_${name}_${bit.id}(modbus_bit_state_t on)
{
    int16_t result = 0;

    if ((on == MODBUS_BIT_OFF) || (on == MODBUS_BIT_ON))
    {
        ${type} raw = (${type})(get_${name}() & (${type})~${mask});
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

function valueChanged(type: RegisterType) {
  // Stored and accepted floats are finite. Both signs of zero represent the same value.
  return type === "float" ? "(value < current) || (value > current)" : "value != current";
}

function arraySetterChecks(entry: GeneratorEntry) {
  const unsignedMax = entry.type === "uint16_t" ? 65535 : entry.type === "uint32_t" ? 4294967295 : undefined;
  const checkMin = unsignedMax === undefined || entry.min !== 0;
  const checkMax = unsignedMax === undefined || entry.max !== unsignedMax;
  const index = "index < " + entry.count + "U";
  const bound = (name: "min" | "max") =>
    `    const ${registerCType(entry.type)} ${name} = g_mb_${name}_${storageSuffix(entry.type)}[${entry.parameterSlot}];\n`;
  const bounds = (checkMin ? bound("min") : "") + (checkMax ? bound("max") : "");
  let valid = index;
  if (entry.type === "float") valid = `(${index}) && (value >= min) && (value <= max)`;
  else if (checkMin && checkMax) valid = `(${index}) && !((value < min) || (value > max))`;
  else if (checkMin) valid = `(${index}) && (value >= min)`;
  else if (checkMax) valid = `(${index}) && (value <= max)`;
  return {BOUNDS: bounds, VALID: valid, CHANGED: valueChanged(entry.type)};
}

function generateAccess(actual: readonly GeneratorEntry[], enums: EnumSupport,
  bits: ReturnType<typeof generateBitsetTypes>, strings: StringSupport, nv: Persistence,
  owners?: Map<string, AccessOwner>): GeneratedFiles {
  const scalarTypes = new Set(actual.filter(entry => entry.count === 1).map(entry => entry.type));
  const header = [ACCESS_HEADER_START, enums.include, bits.include].filter(Boolean);
  const source = [ACCESS_SOURCE_START, enums.internal.trim(), "#include <string.h>", nv.helper, strings.helpers].filter(Boolean);
  for (const type of NUMERIC_TYPES) {
    if (scalarTypes.has(type)) source.push(fillC(bindPersistence(ACCESS_SCALAR_CORE, nv), {
      BASE: registerCType(type), POOL: SCALAR_SUFFIX[type], SET: "reg_slave_set_" + SCALAR_SUFFIX[type],
      INVALID: type === "float" ? "!((value >= min_value) && (value <= max_value))" : "(value < min_value) || (value > max_value)",
      CHANGED: valueChanged(type)
    }));
  }
  source.push(...bits.packers);
  const masks = new Set<string>();
  for (const {bitsetDefinition: def} of actual) {
    if (!def || def.bits.length === def.width || masks.has(def.id)) continue;
    masks.add(def.id);
    const terms = def.bits.map(bit => bitMaskName(def, bit));
    source.push(`#define ${definedBitsName(def)} \\\n    (${terms.join(" | \\\n     ")})`, "");
  }
  source.push("/* Access function implementations */");
  for (const entry of actual) {
    const bindings = accessBindings(entry);
    if (entry.definition) {
      const type = entry.definition.id + "_t";
      header.push(`int16_t get_${entry.name}(${type} *out_value);\nint16_t set_${entry.name}(${type} value);\n`);
      source.push(enumAccessSource(entry, entry.definition));
    } else if (entry.bitsetDefinition) {
      const bits = bitsetAccess(entry, entry.bitsetDefinition);
      header.push(bits.header);
      source.push(bits.source);
    } else if (entry.type === "string") {
      header.push(fillC(ACCESS_STRING_H, bindings));
      source.push(fillC(bindPersistence(ACCESS_STRING_C, nv), bindings));
    } else if (entry.array) {
      header.push(fillC(ACCESS_ARRAY_H, bindings));
      source.push(fillC(bindPersistence(ACCESS_ARRAY_C, nv), {...bindings, ...arraySetterChecks(entry)}));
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

function generateNotifications(entries: readonly GeneratorEntry[], communication: boolean): GeneratedFiles {
  const notified = entries.filter(entry => entry.updateNotify).sort((a,b) => a.address - b.address);
  const header = [`#ifndef MODBUS_REG_UPDATE_NOTIFY_SLAVE_H
#define MODBUS_REG_UPDATE_NOTIFY_SLAVE_H

#include <stdint.h>
`];
  const source = [`#include "modbus_reg_idx_slave.h"
#include "modbus_reg_update_notify_slave.h"
`];
  if (notified.length) {
    header.push(`typedef enum
{
    MODBUS_REG_UPDATE_SOURCE_MASTER_WRITE = 1,
    MODBUS_REG_UPDATE_SOURCE_INTERNAL_SET = 2
} modbus_reg_update_source_t;
`);
    header.push("void modbus_reg_update_notify_internal_set(uint16_t table_index);");
    for (const entry of notified) {
      header.push("", `extern void modbus_user_${entry.name}_updated(`, "    modbus_reg_update_source_t source);");
    }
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
  if (communication) {
    const masterNotified = notified.filter(entry => !entry.internal);
    header.push("void modbus_reg_update_notify_master_write(uint16_t start_addr,",
      "                                           uint16_t num_regs);");
    source.push(`
void modbus_reg_update_notify_master_write(uint16_t start_addr,
                                           uint16_t num_regs)
{`);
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
      source.push(`    /*
       * Keep the notification interface without master targets.
       * @design MISRA-C:2012 2.7
       */`, "    (void)start_addr;", "    (void)num_regs;");
    }
    source.push("}");
  }
  header.push("", "#endif");
  return {"modbus_reg_update_notify_slave.c": source.join("\n"),
    "modbus_reg_update_notify_slave.h": header.join("\n") + "\n"};
}

type ValidationGroups = ReadonlyMap<string, readonly GeneratorEntry[]>;

function snapshotField(entry: GeneratorEntry) {
  return `    const modbus_uint8_t *${entry.name};`;
}

function validationValueField(entry: GeneratorEntry) {
  const type = entry.definition ? entry.definition.id + "_t" : registerCType(entry.type);
  return `    ${type} ${entry.name}${entry.array || entry.type === "string" ? `[${entry.count}U]` : ""};`;
}

function generateWriteGuards(entries: readonly GeneratorEntry[], groups: ValidationGroups, enums: EnumSupport): GeneratedFiles {
  const busy = entries.filter(entry => entry.busyReject);
  const checked = entries.filter(entry => entry.writeCheck);
  const busyHeader = [`#ifndef MODBUS_REG_BUSY_SLAVE_H
#define MODBUS_REG_BUSY_SLAVE_H

#include "modbus_reg_map_slave.h"

typedef modbus_uint8_t MB_BOOL;

#define MB_FALSE ((MB_BOOL)0U)${busy.length || groups.size ? "\n#define MB_TRUE  ((MB_BOOL)1U)" : ""}

/* User-provided synchronous BUSY_REJECT callbacks */`];
  for (const entry of busy) {
    busyHeader.push(`MB_BOOL modbus_user_is_busy_${entry.name}(void);`);
  }
  busyHeader.push("", "MB_BOOL modbus_write_guard_entry_is_busy(uint16_t reg_table_index);", "", "#endif", "");

  const header = [`#ifndef MODBUS_REG_WRITE_GUARD_SLAVE_H
#define MODBUS_REG_WRITE_GUARD_SLAVE_H

#include "modbus_reg_map_slave.h"
${enums.include}

typedef modbus_uint8_t modbus_write_result_t;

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
  header.push("", "/* User-provided WRITE_CHECK callbacks */");
  for (const entry of checked) {
    header.push(`extern modbus_write_result_t modbus_user_write_check_${entry.name}(`);
    if (entry.type === "string") header.push("    const modbus_string_view_t *current_value,", "    const modbus_string_view_t *new_value);");
    else if (entry.array) header.push(`    const ${registerCType(entry.type)} current_value[],`, `    const ${registerCType(entry.type)} new_value[],`, "    uint16_t count);");
    else {
      const type = entry.definition ? entry.definition.id + "_t" : registerCType(entry.type);
      header.push(`    ${type} current_value,`, `    ${type} new_value);`);
    }
  }
  header.push("", "/* User-provided GROUP_VALIDATE callbacks */");
  for (const [group, groupEntries] of groups) {
    const afterType = groupAfterType(group);
    header.push(`extern modbus_write_result_t modbus_user_group_validate_${group}(`,
      `    const ${afterType} *after);`);
  }
  header.push("", "#endif", "");

  const source = ['#include "modbus_reg_busy_slave.h"', '#include "modbus_reg_write_guard_slave.h"', '#include "modbus_reg_idx_slave.h"', ""];
  source.push("MB_BOOL modbus_write_guard_entry_is_busy(uint16_t reg_table_index)", "{");
  if (busy.length) {
    source.push("    MB_BOOL result;", "", "    switch (reg_table_index)", "    {");
    for (const entry of busy) {
      source.push(`        case ${indexMacro(entry)}:`, `            result = modbus_user_is_busy_${entry.name}();`, "            break;");
    }
    source.push("        default:", "            result = MB_FALSE;", "            break;", "    }", "    return result;");
  } else {
    source.push(`    /*
     * Keep the BUSY check without configured hooks.
     * @design MISRA-C:2012 2.7
     */`, "    (void)reg_table_index;", "    return MB_FALSE;");
  }
  source.push("}", "");
  return {"modbus_reg_busy_slave.h": busyHeader.join("\n"),
    "modbus_reg_write_guard_slave.h": header.join("\n"), "modbus_reg_write_guard_slave.c": source.join("\n")};
}


function generateParser(entries: readonly GeneratorEntry[], groups: ValidationGroups, enums: EnumSupport): GeneratedFiles {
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

            (void)memmove((modbus_uint8_t *)current_data, modbus_reg_bytes(entry), sizeof(current_data));
            (void)memmove((modbus_uint8_t *)new_data, after_value, sizeof(new_data));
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
            ${registerCType(type)} current_value[${entry.count}U];
            ${registerCType(type)} new_value[${entry.count}U];

            (void)memmove((modbus_uint8_t *)current_value, modbus_reg_bytes(entry), sizeof(current_value));
            (void)memmove((modbus_uint8_t *)new_value, after_value, sizeof(new_value));
            result = modbus_user_write_check_${name}(
                current_value, new_value, entry->length);
            break;
        }`);
    } else {
      checks.push(`        {
            ${registerCType(type)} current_value;
            ${registerCType(type)} new_value;

            (void)memmove((modbus_uint8_t *)&current_value, modbus_reg_bytes(entry), sizeof(current_value));
            (void)memmove((modbus_uint8_t *)&new_value, after_value, sizeof(new_value));
            result = modbus_user_write_check_${name}(current_value, new_value);
            break;
        }`);
    }
  }

  const init: string[] = [], pointers: string[] = [];
  const snapshots = entries.filter(hasGroup);
  for (const entry of snapshots) {
    const {name} = entry;
    init.push(`    snapshot->${name} = (const modbus_uint8_t *)&g_mb_ram_${storageSuffix(entry.type)}[${entry.slot}];`);
    pointers.push(`        case ${indexMacro(entry)}:`,
      `            plan->snapshot.${name} = after_value;`,
      `            plan->group_${entry.groupValidate}_affected = MB_TRUE;`,
      "            break;");
  }

  const flags: string[] = [], clearFlags: string[] = [], validation: string[] = [];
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
${indent}    result = (int16_t)MODBUS_WRITE_DEVICE_FAILURE;
${indent}}`);
      } else if (array || type === "string") {
        validation.push(`${indent}(void)memmove((modbus_uint8_t *)${dest}, ${source}, sizeof(${dest}));`);
      } else {
        validation.push(`${indent}(void)memmove((modbus_uint8_t *)&${dest}, ${source}, sizeof(${dest}));`);
      }
      if (canFail) validation.push("        }");
      if (definition) canFail = true;
    }
    if (canFail) validation.push("        if (result == 0)", "        {");
    const indent = canFail ? "            " : "        ";
    validation.push(`${indent}result = (int16_t)normalize_user_write_result(
${indent}    modbus_user_group_validate_${group}(&${after}));`);
    if (canFail) validation.push("        }");
    validation.push("    }");
  }

  const writeBody = ["    modbus_write_result_t result = MODBUS_WRITE_OK;", ""];
  if (checks.length) {
    writeBody.push("    switch (table_index)", "    {", ...checks, "        default:",
      ...enums.fallback.map(line => "        " + line), "            break;", "    }");
  } else {
    writeBody.push(...enums.standalone);
  }
  writeBody.push("    return result;");
  const blocks: Record<string, string[]> = {
    "@SNAPSHOT_TYPE@": [], "@SNAPSHOT_HELPERS@": [], "@SNAPSHOT_FIELD@": [],
    "@SNAPSHOT_INIT@": [], "@SNAPSHOT_SET@": [], "@LOAD_ENUM@": enums.load,
    "@WRITE_CHECK_BODY@": writeBody,
    "@GROUP_FLAGS@": flags, "@GROUP_INIT@": clearFlags, "@GROUP_VALIDATE@": validation
  };
  let qualifier = "const ";
  if (snapshots.length) {
    qualifier = "";
    blocks["@SNAPSHOT_TYPE@"] = ["/* Internal pointers never cross the validation callback boundary. */",
      "typedef struct", "{", ...snapshots.map(snapshotField), "} modbus_reg_snapshot_t;", ""];
    blocks["@SNAPSHOT_HELPERS@"] = [PARSER_SNAPSHOT_HELPERS
      .replace("@INITIALIZE@", () => init.join("\n")).replace("@SET_POINTER@", () => pointers.join("\n"))];
    blocks["@SNAPSHOT_FIELD@"] = ["    modbus_reg_snapshot_t snapshot;"];
    blocks["@SNAPSHOT_INIT@"] = ["    snapshot_initialize(&plan->snapshot);"];
    blocks["@SNAPSHOT_SET@"] = ["            record_group_write(plan, table_index, after_value);"];
  } else {
    validation.push(`    /*
     * Keep the validation step without configured groups.
     * @design MISRA-C:2012 2.7
     */`, "    (void)plan;");
  }
  const atomic = PARSER_ATOMIC.split("\n").flatMap(line => blocks[line] ?? [line]).join("\n")
    .replace("@PLAN_QUALIFIER@", qualifier);
  return {"modbus_parser.h": PARSER_HEADER, "modbus_parser.c": PARSER_SOURCE
    .replace("@ENUM_INCLUDE@\n", enums.internal).replace("@ATOMIC@", () => atomic)};
}

// Scan the generator's ASCII C90 output as one set, including macros and file-local
// names. This is a conservative spelling comparison, independent of C scopes.
function generatedIdentifiers(files: GeneratedFiles) {
  const names = new Set<string>();
  // Skip header paths, directives, comments, literals and preprocessing numbers.
  const token = /^[ \t]*#[ \t]*(?:include[ \t]*<[^>\n]*>|[A-Za-z_]\w*)|\/\*[\s\S]*?\*\/|\/\/[^\n]*|L?"(?:\\.|[^"\\])*"|L?'(?:\\.|[^'\\])*'|\.?\d(?:[eEpP][+-]|[\w.])*|([A-Za-z_]\w*)/gm;
  for (const source of Object.values(files)) {
    for (const [, name] of source.replace(/\\\r?\n/g, "").matchAll(token)) {
      if (name && !C_KEYWORDS.has(name)) names.add(name);
    }
  }
  return names;
}

// NAME-003: resolve all named lengths together so their own definitions and
// references cannot be mistaken for independent uses of the same name.
let lengthProbe: {key: string; names: Set<string>} | undefined;
function conflictingLengthNames(project: ValidatedProject): string[] {
  const doc = project.documentValue;
  const used = new Set(doc.registers.flatMap(r => typeof r.length === "string" ? [r.length] : []));
  if (!used.size) return [];
  const lengths = new Map(doc.lengthDefs.map(d => [d.name, d.length]));
  const registers = doc.registers.map(row => typeof row.length === "number" ? row :
    {...row, length: lengths.get(row.length)!});
  const probe = {...project, documentValue: {...doc, lengthDefs: [], registers}};
  // Reuse the last probe across redraws, note edits and length renames.
  const key = JSON.stringify(probe, (field, value) => NOTES.some(n => n === field) ? undefined : value);
  if (key !== lengthProbe?.key) {
    lengthProbe = {key, names: generatedIdentifiers(generateModbusFiles(probe))};
  }
  const {names} = lengthProbe;
  return [...used].filter(name => names.has(name));
}

function generatedIdentifierStats(files: GeneratedFiles) {
  const names = generatedIdentifiers(files);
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
  ].map(([key, title]) => ({title, name: key === "parser" ? "modbus_parser.c" : `modbus_reg_${key}_slave.c`}))
    .filter(({name}) => Object.hasOwn(files, name))
    .map(({name, title}) => {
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
  const actual = entries.filter(entry => entry.type !== "reserved");
  const communication = actual.some(entry => !entry.internal);
  const persistent = actual.some(entry => entry.nvmOffset !== UNUSED);
  const storage = generateStorage(entries, communication || persistent);
  const numericEnums = generateEnums(enums, entries);
  const nv = persistence(persistent, numericEnums.validate);
  const assignedBits = new Set(entries.map(entry => entry.bitsetDefinition?.id));
  const bits = generateBitsetTypes(bitsetDefs.filter(def => assignedBits.has(def.id)));
  const hasStrings = actual.some(entry => entry.type === "string");
  const strings = {
    decl: hasStrings ? STRING_LENGTH_DECL : "",
    impl: hasStrings ? STRING_LENGTH_IMPL : "",
    helpers: hasStrings ? ACCESS_STRING_HELPERS + "\n" + STRING_COMPARISON : communication ? STRING_COMPARISON : ""
  };
  const files: GeneratedFiles = {
    ...generateNvm(validated.documentValue, entries, storage.reset, nv, numericEnums),
    ...numericEnums.files, ...bits.files,
    ...generateRegisterMap(validated.documentValue, entries, storage, nv, strings),
    "modbus_reg_idx_slave.h": generateRegisterIndex(entries),
    ...generateAccess(actual, numericEnums, bits, strings, nv, owners),
    ...generateNotifications(entries, communication)
  };
  if (communication) {
    Object.assign(files, generateWriteGuards(entries, groups, numericEnums), generateParser(entries, groups, numericEnums));
    files["modbus_parser.c"] = bindStorageBounds(bindPersistence(files["modbus_parser.c"], nv), entries, storage.readWords);
  }
  files["modbus_reg_nvm_slave.c"] = bindStorageBounds(files["modbus_reg_nvm_slave.c"], entries, storage.readWords);
  assembleSlave(files);
  for (const name of Object.keys(files)) {
    if (!files[name].endsWith("\n")) files[name] += "\n";
  }
  return files;
}

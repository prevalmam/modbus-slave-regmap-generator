"use strict";

const FORMAT = "modbus-slave-regmap";
const SCHEMA_VERSION = 9;
const UNUSED = "-";
const NUMERIC_TYPES = ["uint16_t", "uint32_t", "float"] as const;
const TYPES = [...NUMERIC_TYPES, "string", "reserved"] as const;
const REGISTER_TYPE_NAMES = {
  uint16_t: "UINT16", uint32_t: "UINT32", float: "FLOAT32", string: "STRING", reserved: "reserved"
} as const;
const TYPE_BYTES = {uint16_t: 2, uint32_t: 4, float: 4, string: 1, reserved: 2};
const REGISTER_BYTES = 2;
const MAX_READ_REGISTERS = 125;
const MAX_WRITE_REGISTERS = 123;
const MAX_ENTRY_UINT16 = 65535;
const ACCESS = ["RO", "RW", "WO"] as const;
const TABLE_FIELDS = ["address", "name", "type", "length", "access", "min", "max", "default", "nvmOffset"] as const;
const FLAGS = ["updateNotify", "busyReject", "writeCheck"] as const;
const NOTES = ["unit", "summary", "description", "spec", "notes"] as const;
const DETAIL_TEXT_FIELDS = ["groupValidate", ...NOTES] as const;
const TEXT_FIELDS = [...TABLE_FIELDS, ...DETAIL_TEXT_FIELDS] as const;

type Unused = typeof UNUSED;
type NumericType = typeof NUMERIC_TYPES[number];
type RegisterType = typeof TYPES[number];
type RegisterTypeName = typeof REGISTER_TYPE_NAMES[RegisterType];
type RegisterAccess = typeof ACCESS[number];
type TableField = typeof TABLE_FIELDS[number];
type RegisterFlags = Record<typeof FLAGS[number], boolean>;
type RegisterNotes = Record<typeof NOTES[number], string>;
type EnumMember = {id: string; value: number; label: string};
type RegisterEnum = {id: string; label: string; members: EnumMember[]};
type RegisterBit = {bit: number; id: string; label: string};
type BitsetDefinition = {id: string; label: string; width: 16 | 32; bits: RegisterBit[]};
type BitsetDomain = {kind: "bitset"; bitsetId: string; default: number};
type ResetGroupDefinition = {id: string; label: string};
type GroupValidationDefinition = {id: string; label: string};
type EnumDomain = {kind: "enum"; enumId: string; defaultMemberId: string};
type ValueDomain = EnumDomain | BitsetDomain | {kind: "range"; min: number; max: number; default: number} |
  {kind: "string"; default: string} | {kind: "reserved"};
type DraftRegister = RegisterFlags & Record<typeof TEXT_FIELDS[number], string> & {
  enumDomain: EnumDomain | null;
  bitsetDomain: BitsetDomain | null;
  resetGroups: string[];
};
type DraftProject = {
  userDictionary?: UserWord[];
  config: {nvmSize: string};
  lengthDefs: {name: string; length: string}[];
  enums: RegisterEnum[];
  bitsetDefs: BitsetDefinition[];
  resetGroupDefs: ResetGroupDefinition[];
  groupValidationDefs: GroupValidationDefinition[];
  registers: DraftRegister[];
};
type RegisterDefinition = RegisterFlags & RegisterNotes & {
  address: number | Unused;
  name: string;
  type: RegisterType;
  length: number | string;
  access: RegisterAccess | Unused;
  valueDomain: ValueDomain;
  nvmOffset: number | Unused;
  groupValidate: string;
  resetGroups: string[];
};
type RegmapDocument = {
  userDictionary?: UserWord[];
  format: typeof FORMAT;
  schemaVersion: typeof SCHEMA_VERSION;
  config: {nvmSize: number};
  lengthDefs: {name: string; length: number}[];
  enums: RegisterEnum[];
  bitsetDefs: BitsetDefinition[];
  resetGroupDefs: ResetGroupDefinition[];
  groupValidationDefs: GroupValidationDefinition[];
  registers: (Omit<RegisterDefinition, "type"> & {type: RegisterTypeName})[];
};
type ValidatedProject = {documentValue: RegmapDocument; counts: number[]};
type Issue = {text: string; row: number | null; field: string};
type Inspection = {
  errors: Issue[];
  warnings: string[];
  counts: (number | null)[];
  validated: ValidatedProject | null;
};
type MemoryRange = {start: number; end: number; index: number; label: string};
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const NVM_API_SYMBOLS = new Set([
  "modbus_reset_group_t", "modbus_reset_result_t", "modbus_nvm_capture_result_t",
  "modbus_nvm_restore_result_t", "modbus_register_load_defaults", "modbus_register_reset_defaults",
  "modbus_register_nvm_mark_pending", "modbus_register_nvm_capture_if_changed", "modbus_register_nvm_restore",
  "MODBUS_REGISTER_NVM_SLAVE_H", "MODBUS_RESET_GROUP_COUNT", "MODBUS_RESET_OK", "MODBUS_RESET_INVALID_GROUP",
  "MODBUS_NVM_CAPTURE_UNCHANGED", "MODBUS_NVM_CAPTURE_CAPTURED", "MODBUS_NVM_CAPTURE_INVALID_ARGUMENT",
  "MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL", "MODBUS_NVM_RESTORE_OK", "MODBUS_NVM_RESTORE_REPAIRED",
  "MODBUS_NVM_RESTORE_INVALID_ARGUMENT", "MODBUS_NVM_RESTORE_SIZE_MISMATCH"
]);
const nameRules: {keywords: string; functions: string[]; names: string[]; patterns: string[]; external: string[]} =
  JSON.parse("@name-rules@");
const C_KEYWORDS = new Set(nameRules.keywords.split(" "));
const reservedNames = new Set([nameRules.keywords, ...nameRules.functions, ...nameRules.names].join(" ").split(" "));
const standardNames = nameRules.patterns.map(p => new RegExp(p));
const externalNames = nameRules.external.map(p => new RegExp(p));
function reservedIdentifier(name: string, external = false): boolean {
  return reservedNames.has(name) || standardNames.some(p => p.test(name)) ||
    (external && externalNames.some(p => p.test(name)));
}
const isName = (value: string): boolean => IDENTIFIER.test(value) &&
  !value.startsWith("_") && !C_KEYWORDS.has(value);
const scalarText = (value: unknown): string => value == null ? "" : String(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isList = (value: unknown): value is unknown[] => Array.isArray(value);
const isScalar = (value: unknown): value is string | number | null =>
  value === null || typeof value === "string" || typeof value === "number";

function isOneOf<T extends string>(values: readonly T[], candidate: unknown): candidate is T {
  return values.some(value => value === candidate);
}

function unsigned(raw: string): number | null {
  const text = scalarText(raw).trim();
  if (!/^(?:[0-9]+|0x[0-9a-f]+)$/i.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function numeric(raw: string, type: NumericType): number | null {
  if (type !== "float") {
    const value = unsigned(raw);
    const max = type === "uint16_t" ? 65535 : 4294967295;
    return value !== null && value <= max ? value : null;
  }
  const text = scalarText(raw).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(Math.fround(value)) ? value : null;
}

function draftRow(data: Record<string, unknown> = {}): DraftRegister {
  const row: DraftRegister = {
    address: "0", name: "", type: "uint16_t", length: "1",
    access: "RW", min: "0", max: "65535", default: "0", nvmOffset: "",
    updateNotify: false, busyReject: false, writeCheck: false, groupValidate: UNUSED,
    unit: UNUSED, summary: UNUSED, description: UNUSED, spec: UNUSED, notes: UNUSED,
    enumDomain: null, bitsetDomain: null, resetGroups: []
  };
  if (Object.hasOwn(data, "resetGroups")) {
    if (!isList(data.resetGroups) || !data.resetGroups.every(id => typeof id === "string")) {
      throw Error("resetGroups はグループIDの配列で指定してください。");
    }
    row.resetGroups = [...data.resetGroups] as string[];
  }
  for (const key of FLAGS) {
    if (!Object.hasOwn(data, key)) continue;
    const value = data[key];
    if (typeof value !== "boolean") throw Error(key + " は true または false で指定してください。");
    row[key] = value;
  }
  for (const key of TEXT_FIELDS) {
    const value = Object.hasOwn(data, key) ? data[key] : row[key];
    if (!isScalar(value)) throw Error(key + " の値を読み取れません。");
    row[key] = key === "default" && data.type === "string" && typeof value === "string" ?
      JSON.stringify(value) : scalarText(value);
  }
  return row;
}

function sampleProject(): DraftProject {
  const statusBits: RegisterBit[] = [
    {bit: 0, id: "running", label: "運転中"},
    {bit: 1, id: "alarm", label: "警報"},
    {bit: 2, id: "warning", label: "注意"},
    {bit: 3, id: "ready", label: "運転準備完了"},
    {bit: 4, id: "remote_control", label: "遠隔操作"},
    {bit: 5, id: "manual_mode", label: "手動モード"},
    {bit: 6, id: "interlock", label: "インターロック作動"},
    {bit: 7, id: "maintenance", label: "メンテナンス中"},
    {bit: 8, id: "communication_error", label: "通信異常"},
    {bit: 9, id: "sensor_error", label: "センサー異常"},
    {bit: 10, id: "over_range", label: "測定値上限超過"},
    {bit: 11, id: "under_range", label: "測定値下限超過"},
    {bit: 12, id: "output_hold", label: "出力保持中"},
    {bit: 13, id: "calibrating", label: "校正中"},
    {bit: 14, id: "write_pending", label: "設定保存待ち"},
    {bit: 15, id: "self_test_complete", label: "自己診断完了"}
  ];
  const extendedStatusBits: RegisterBit[] = [
    ...statusBits.map(bit => ({...bit})),
    {bit: 16, id: "logging", label: "ログ記録中"},
    {bit: 17, id: "configuration_changed", label: "設定変更あり"},
    {bit: 18, id: "backup_power", label: "予備電源使用中"},
    {bit: 19, id: "clock_synchronized", label: "時刻同期済み"},
    {bit: 20, id: "external_interlock", label: "外部機器からのインターロック作動"},
    {bit: 21, id: "remote_update", label: "遠隔更新中"},
    {bit: 22, id: "diagnostics", label: "診断実行中"},
    {bit: 23, id: "recovery_mode", label: "復旧モード"},
    {bit: 24, id: "internal_temperature_high", label: "内部温度が動作保証範囲の上限を超過"},
    {bit: 25, id: "memory_error", label: "設定メモリー異常"},
    {bit: 26, id: "output_protection", label: "出力保護作動中"},
    {bit: 27, id: "input_disconnected", label: "入力断線"},
    {bit: 28, id: "communication_recovered", label: "通信復旧済み"},
    {bit: 29, id: "configuration_restored", label: "設定復元完了"},
    {bit: 30, id: "reset_requested", label: "初期化要求あり"},
    {bit: 31, id: "status_valid", label: "状態データ有効"}
  ];
  const dateTimeOptions = {nvmOffset: UNUSED, updateNotify: true, busyReject: true, groupValidate: "date_time"};
  return {
    config: {nvmSize: "256"},
    userDictionary: [
      ["backup", "予備"],
      ["calibrating", "校正中"],
      ["channel", "チャンネル"],
      ["communication", "通信"],
      ["complete", "完了"],
      ["configuration", "構成"],
      ["counter", "カウンター"],
      ["disconnected", "切断済み"],
      ["extended", "拡張"],
      ["external", "外部"],
      ["flags", "フラグ"],
      ["interlock", "インターロック"],
      ["logging", "記録中"],
      ["offsets", "オフセット"],
      ["over", "超過"],
      ["pair", "対"],
      ["protection", "保護"],
      ["recovered", "復旧済み"],
      ["remote", "遠隔"],
      ["restored", "復元済み"],
      ["running", "運転中"],
      ["self", "自己"],
      ["sensor", "センサー"],
      ["settings", "設定"],
      ["synchronized", "同期済み"],
      ["under", "未満"],
      ["warning", "警告"]
    ].map(([word, japanese]) => ({word, japanese, variants: [], fullName: word, kind: "一般語"})),
    bitsetDefs: [
      {id: "system_status", label: "動作フラグ", width: 16, bits: statusBits},
      {id: "system_status_extended", label: "拡張動作フラグ", width: 32, bits: extendedStatusBits}
    ],
    resetGroupDefs: [{id: "settings", label: "設定の初期化"}],
    groupValidationDefs: [
      {id: "limit_pair", label: "上下限の整合"},
      {id: dateTimeOptions.groupValidate, label: "日時設定"}
    ],
    lengthDefs: [{name: "NAME_LENGTH", length: "12"}],
    enums: [{
      id: "modbus_operation_request", label: "操作要求", members: [
        {id: "none", value: 0, label: "なし"},
        {id: "start", value: 1, label: "開始"},
        {id: "stop", value: 2, label: "停止"}
      ]
    }],
    registers: [
      draftRow({address: 0, name: "measurement", type: "float", access: "RO",
        min: -100.25, max: 100.5, default: 1.125, nvmOffset: UNUSED, summary: "測定値の表示例"}),
      draftRow({address: 32, name: "device_name", type: "string", access: "RO",
        length: "NAME_LENGTH", min: UNUSED, max: UNUSED, default: "MODBUS DEMO", nvmOffset: UNUSED}),
      {...draftRow({address: 64, name: "operation_request", max: 2, nvmOffset: UNUSED,
        updateNotify: true, writeCheck: true, summary: "操作要求の書き込み判定例"}),
        enumDomain: {kind: "enum", enumId: "modbus_operation_request", defaultMemberId: "none"}},
      draftRow({address: 106, name: "lower_limit", max: 100, default: 20, nvmOffset: "0x000C",
        updateNotify: true, groupValidate: "limit_pair", summary: "下限値の設定例", resetGroups: ["settings"]}),
      draftRow({address: 107, name: "upper_limit", max: 100, default: 80, nvmOffset: "0x000E",
        updateNotify: true, groupValidate: "limit_pair", summary: "上限値の設定例", resetGroups: ["settings"]}),
      draftRow({address: 108, name: "reserved_108", type: "reserved", length: 2,
        access: UNUSED, min: UNUSED, max: UNUSED, default: UNUSED, nvmOffset: UNUSED}),
      {...draftRow({address: 110, name: "system_flags", default: "0x0001", nvmOffset: UNUSED, summary: "ビット定義の例"}),
        bitsetDomain: {kind: "bitset", bitsetId: "system_status", default: 1}},
      {...draftRow({address: 112, name: "system_flags_32", type: "uint32_t",
        default: "0x80010001", max: 0xffffffff, nvmOffset: UNUSED, summary: "32ビットのビット定義の例"}),
        bitsetDomain: {kind: "bitset", bitsetId: "system_status_extended", default: 0x80010001}},
      draftRow({...dateTimeOptions, address: 120, name: "date_time_year", min: 2000, max: 2099, default: 2000, summary: "年"}),
      draftRow({...dateTimeOptions, address: 121, name: "date_time_month", min: 1, max: 12, default: 1, summary: "月"}),
      draftRow({...dateTimeOptions, address: 122, name: "date_time_day", min: 1, max: 31, default: 1, summary: "日"}),
      draftRow({...dateTimeOptions, address: 123, name: "date_time_hour", max: 23, summary: "時"}),
      draftRow({...dateTimeOptions, address: 124, name: "date_time_minute", max: 59, summary: "分"}),
      draftRow({...dateTimeOptions, address: 125, name: "date_time_second", max: 59, summary: "秒"}),
      draftRow({address: 126, name: "channel_offsets", type: "float", length: 4, min: -10, max: 10,
        nvmOffset: UNUSED, summary: "4要素の数値配列の例"}),
      draftRow({address: 134, name: "clear_request", access: "WO", max: 1,
        nvmOffset: UNUSED, updateNotify: true, summary: "書き込み専用のクリア要求の例"}),
      draftRow({address: UNUSED, name: "internal_counter", type: "uint32_t", access: UNUSED,
        max: 0xffffffff, nvmOffset: UNUSED, summary: "内部専用のカウンタ例"})
    ]
  };
}

// Keep project IDs intact. Only the public C type name carries the module prefix.
function publicTypeName(id: string, suffix = "_t"): string {
  return (id.startsWith("modbus_") ? id : "modbus_" + id) + suffix;
}

function enumConversionName(id: string, direction: "from" | "to"): string {
  const prefix = "modbus_";
  const action = direction + "_register_";
  return id.startsWith(prefix) ? prefix + action + id.slice(prefix.length) : action + id;
}

function enumMemberCName(typeId: string, memberId: string) {
  return (typeId + "_" + memberId).toUpperCase();
}

function groupAfterType(group: string) {
  return publicTypeName(group, "_after_t");
}

function enumRange(definition: RegisterEnum, defaultMemberId: string) {
  let min = 65535, max = 0, initial: number | undefined;
  for (const member of definition.members) {
    min = Math.min(min, member.value);
    max = Math.max(max, member.value);
    if (member.id === defaultMemberId) initial = member.value;
  }
  return initial === undefined ? null : {min, max, default: initial};
}

// Recheck worst-case lookup time and Flash use before increasing this limit.
const MAX_ENUM_MEMBERS = 100;

function enumDefinitionError(definition: RegisterEnum): string {
  if (!SNAKE_CASE.test(definition.id) || !definition.label.trim()) return "型IDと表示名を入力してください。";
  if (!definition.members.length) return "選択肢を1件以上登録してください。";
  if (definition.members.length > MAX_ENUM_MEMBERS) {
    return `双方向の検索時間を考慮し、選択肢は1型あたり${MAX_ENUM_MEMBERS}件までとしています。`;
  }
  const ids = new Set<string>(), values = new Set<number>();
  for (const member of definition.members) {
    if (!SNAKE_CASE.test(member.id) || !member.label.trim() || !Number.isInteger(member.value) ||
        member.value < 0 || member.value > 65535) return "選択肢ID、Modbus値（0〜65535の整数）、表示名を確認してください。";
    if (ids.has(member.id) || values.has(member.value)) return "選択肢IDとModbus値の重複を確認してください。";
    ids.add(member.id);
    values.add(member.value);
  }
  return "";
}

function decodeEnum(value: unknown, invalid: string): RegisterEnum {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.label !== "string" || !isList(value.members)) {
    throw Error(invalid);
  }
  return {id: value.id, label: value.label, members: value.members.map(member => {
    if (!isObject(member) || typeof member.id !== "string" || typeof member.label !== "string" ||
        typeof member.value !== "number") throw Error(invalid);
    return {id: member.id, value: member.value, label: member.label};
  })};
}

function bitsetDefinitionError(definition: BitsetDefinition): string {
  if (!SNAKE_CASE.test(definition.id) || !definition.label.trim()) return "型IDと表示名を入力してください。";
  if (definition.width !== 16 && definition.width !== 32) return "幅は16または32にしてください。";
  if (!definition.bits.length || definition.bits.length > definition.width) return "ビット定義は1件以上、幅以下にしてください。";
  const ids = new Set<string>(), positions = new Set<number>();
  for (const bit of definition.bits) {
    if (!SNAKE_CASE.test(bit.id) || !isName(bit.id) || !bit.label.trim() || !Number.isInteger(bit.bit) ||
        bit.bit < 0 || bit.bit >= definition.width) return "ビット番号・識別名・表示名を確認してください。";
    if (ids.has(bit.id) || positions.has(bit.bit)) return "ビット番号と識別名の重複を確認してください。";
    ids.add(bit.id); positions.add(bit.bit);
  }
  return "";
}

function bitMaskName(definition: BitsetDefinition, bit: RegisterBit) {
  return (definition.id + "_" + bit.id + "_MASK").toUpperCase();
}

function bitsetHex(value: number, width: number) {
  return "0x" + value.toString(16).toUpperCase().padStart(width / 4, "0");
}

function decodeBitset(value: unknown, invalid: string): BitsetDefinition {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.label !== "string" ||
      (value.width !== 16 && value.width !== 32) || !isList(value.bits)) throw Error(invalid);
  return {id: value.id, label: value.label, width: value.width, bits: value.bits.map(bit => {
    if (!isObject(bit) || typeof bit.bit !== "number" || typeof bit.id !== "string" ||
        typeof bit.label !== "string") throw Error(invalid);
    return {bit: bit.bit, id: bit.id, label: bit.label};
  })};
}

function decodeGroupValidationDefs(value: unknown, invalid: string): GroupValidationDefinition[] {
  if (!isList(value)) throw Error(invalid);
  return value.map(group => {
    if (!isObject(group) || typeof group.id !== "string" || typeof group.label !== "string") throw Error(invalid);
    return {id: group.id, label: group.label};
  });
}

function isGroupValidationId(id: string) {
  return isName(id) && SNAKE_CASE.test(id);
}

function groupValidationApplies(row: DraftRegister) {
  return row.type !== "reserved" && row.address.trim() !== UNUSED;
}

const BOOLEAN_MACROS = new Set(["MODBUS_FALSE", "MODBUS_TRUE"]);
function usesBooleanFlags(rows: readonly Pick<RegisterDefinition, "address" | "nvmOffset" | "valueDomain">[]) {
  return rows.some(r => r.valueDomain.kind !== "reserved" && (r.address !== UNUSED || r.nvmOffset !== UNUSED ||
    r.valueDomain.kind === "string" || r.valueDomain.kind === "bitset"));
}

function registerTypeFromName(name: unknown): RegisterType | undefined {
  return TYPES.find(type => REGISTER_TYPE_NAMES[type] === name);
}

function importTableRow(row: unknown): DraftRegister {
  if (!isObject(row) || !Object.hasOwn(row, "Reg_Addr") || !Object.hasOwn(row, "VarName")) {
    throw Error("RegisterTableのレジスタ行を読み取れません。");
  }
  const type = registerTypeFromName(row.Type);
  if (!type) throw Error("RegisterTableの型を確認してください。");
  const isString = type === "string";
  let initial = row.Default;
  if (isString && initial === "-") initial = "";
  else if (isString && typeof initial === "string" && /^".*"$/s.test(initial)) initial = initial.slice(1, -1);
  return draftRow({
    address: row.Reg_Addr, name: row.VarName, type, length: row.ArrayLen,
    access: row.Access === "R" ? "RO" : row.Access === "W" ? "WO" : row.Access,
    min: row.Min, max: row.Max, default: initial,
    nvmOffset: row.NVM_Offset,
    updateNotify: row.UPDATE_NOTIFY, busyReject: row.BUSY_REJECT, writeCheck: row.WRITE_CHECK,
    groupValidate: row.GROUP_VALIDATE,
    unit: scalarText(row.unit).trim() ? row.unit : UNUSED,
    summary: scalarText(row["概要"]).trim() ? row["概要"] : UNUSED,
    description: scalarText(row["詳細"]).trim() ? row["詳細"] : UNUSED,
    spec: scalarText(row["機能仕様番号"]).trim() ? row["機能仕様番号"] : UNUSED,
    notes: scalarText(row["備考"]).trim() ? row["備考"] : UNUSED
  });
}

function decodeProject(input: unknown): {project: DraftProject; hint: string} {
  const documentValue = isObject(input) ? input : {};
  const {source, rows} = documentValue;
  if (isObject(source) && source.sheet === "RegisterTable" && isList(rows)) {
    if (documentValue.schema_version !== 2) throw Error("schema_version 2 のRegisterTable.jsonを選んでください。");
    return {
      project: {config: {nvmSize: ""}, lengthDefs: [], enums: [], bitsetDefs: [], resetGroupDefs: [], groupValidationDefs: [],
        registers: rows.map(importTableRow)},
      hint: "レジスタ表を読み込みました。NVMサイズを入力してください。"
    };
  }
  const {format, schemaVersion, config, lengthDefs, registers, enums, resetGroupDefs, bitsetDefs} = documentValue;
  const invalid = `schemaVersion ${SCHEMA_VERSION} の定義JSON、またはRegisterTable.jsonを選んでください。`;
  const fields = [...TABLE_FIELDS.filter(field =>
    (field !== "min" && field !== "max" && field !== "default")), ...FLAGS, ...DETAIL_TEXT_FIELDS];
  if (format !== FORMAT || schemaVersion !== SCHEMA_VERSION || !isObject(config) ||
      !isList(lengthDefs) || !isList(registers) ||
      Object.keys(config).length !== 1 || !Object.hasOwn(config, "nvmSize") || !isScalar(config.nvmSize)) {
    throw Error(invalid);
  }

  if (!isList(enums) || !isList(bitsetDefs)) throw Error(invalid);
  if (!isList(resetGroupDefs) ||
      !resetGroupDefs.every(group => isObject(group) && typeof group.id === "string" && typeof group.label === "string")) {
    throw Error(invalid);
  }
  const definitions = enums.map(value => decodeEnum(value, invalid));
  const project: DraftProject = {
    config: {nvmSize: scalarText(config.nvmSize)},
    userDictionary: decodeUserWords(documentValue.userDictionary, invalid),
    enums: definitions,
    bitsetDefs: bitsetDefs.map(value => decodeBitset(value, invalid)),
    resetGroupDefs: (resetGroupDefs as ResetGroupDefinition[]).map(group => ({...group})),
    groupValidationDefs: decodeGroupValidationDefs(documentValue.groupValidationDefs, invalid),
    lengthDefs: lengthDefs.map(row => {
      if (!isObject(row) || typeof row.name !== "string" || !isScalar(row.length)) throw Error(invalid);
      return {name: row.name, length: scalarText(row.length)};
    }),
    registers: registers.map(row => {
      if (!isObject(row) || !fields.every(key => Object.hasOwn(row, key))) throw Error(invalid);
      if (!isList(row.resetGroups) || !row.resetGroups.every(id => typeof id === "string")) throw Error(invalid);
      const type = registerTypeFromName(row.type);
      const domain = row.valueDomain;
      if (!type || !isObject(domain)) throw Error(invalid);
      if (domain.kind === "bitset" && typeof domain.bitsetId === "string" && typeof domain.default === "number") {
        return {...draftRow({...row, type, min: 0, max: type === "uint32_t" ? 4294967295 : 65535, default: domain.default}),
          bitsetDomain: {kind: "bitset", bitsetId: domain.bitsetId, default: domain.default}};
      }
      if (domain.kind === "enum" && typeof domain.enumId === "string" && typeof domain.defaultMemberId === "string") {
        const definition = definitions.find(item => item.id === domain.enumId);
        const range = definition ? enumRange(definition, domain.defaultMemberId) : null;
        return {...draftRow({...row, type, ...range}), enumDomain: {kind: "enum", enumId: domain.enumId,
          defaultMemberId: domain.defaultMemberId}};
      }
      if (type === "string" && domain.kind === "string" && typeof domain.default === "string") {
        return draftRow({...row, type, default: domain.default});
      }
      if (type === "reserved" && domain.kind === "reserved") return draftRow({...row, type});
      if (isOneOf(NUMERIC_TYPES, type) && domain.kind === "range" && typeof domain.min === "number" &&
          typeof domain.max === "number" && typeof domain.default === "number") {
        return draftRow({...row, type, min: domain.min, max: domain.max, default: domain.default});
      }
      throw Error(invalid);
    })
  };
  return {project, hint: "JSONを読み込みました。"};
}

function inspectProject(project: DraftProject): Inspection {
  const errors: Issue[] = [];
  const warnings: string[] = [];
  const issue = (text: string, row: number | null = null, field = "") => errors.push({text, row, field});
  const optionalSize = project.config.nvmSize.trim() === "" &&
    project.registers.every(row => row.nvmOffset.trim() === UNUSED);
  const nvmSize = optionalSize ? 0 : unsigned(project.config.nvmSize);
  if (Object.keys(project.config).length !== 1) {
    issue("基本設定はNVMサイズを指定してください。", null, "nvmSize");
  }
  if (nvmSize === null || (!optionalSize && nvmSize < 1) || nvmSize > 65535) {
    issue("NVMサイズは1〜65535 Bの整数を入力してください。", null, "nvmSize");
  }
  if (project.registers.length === 0) issue("レジスタを1件以上追加してください。");

  const lengths = new Map<string, number | null>();
  const lengthDefs: RegmapDocument["lengthDefs"] = [];
  const busyCallbackSymbols = new Set(project.registers.filter(row => row.busyReject && row.type !== "reserved")
    .map(row => "modbus_user_is_busy_" + row.name.trim()));
  const resetGroupDefs = (project.resetGroupDefs ?? []).map(group => ({id: group.id.trim(), label: group.label.trim()}));
  const resetIds = new Set<string>();
  for (const group of resetGroupDefs) {
    if (!SNAKE_CASE.test(group.id) || !group.label) issue("初期化グループのIDと表示名を確認してください。");
    if (group.id === "count" || resetIds.has(group.id)) issue("初期化グループIDが重複または予約名です: " + group.id);
    resetIds.add(group.id);
  }
  const groupValidationDefs = project.groupValidationDefs.map(group => ({id: group.id.trim(), label: group.label.trim()}));
  const validationIds = new Set<string>();
  for (const group of groupValidationDefs) {
    if (!isGroupValidationId(group.id) || !group.label) issue("グループ検証のIDと表示名を確認してください。");
    if (validationIds.has(group.id)) issue("グループ検証IDが重複しています: " + group.id);
    validationIds.add(group.id);
  }
  project.lengthDefs.forEach((entry, index) => {
    const name = entry.name.trim();
    if (NVM_API_SYMBOLS.has(name) || busyCallbackSymbols.has(name) || name.startsWith("MODBUS_RESET_GROUP_")) issue("配列長定義が生成APIの予約名です: " + name);
    const length = unsigned(entry.length);
    if (name === "NVM_MAXIMUM_ENTRY_SIZE_BYTES" || name === "MODBUS_REGISTER_TABLE_COUNT" || name === "ACCESS_INTERNAL") issue("配列長定義 " + name + " は生成器の予約名です。");
    if (name.startsWith("_")) issue("NAME-001 配列長名は英字で始めてください: " + name);
    else if (reservedIdentifier(name, true)) issue("NAME-002 配列長名がCの予約名です: " + name);
    else if (!isName(name)) issue("配列長定義 " + (index + 1) + " 行目の名前が無効です。");
    else if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(name)) issue("配列長名は UPPER_SNAKE_CASE で入力してください: " + name);
    else if (lengths.has(name)) issue("配列長定義 " + name + " が重複しています。");
    if (length === null || length < 1 || length > MAX_ENTRY_UINT16) {
      issue("配列長定義 " + (index + 1) + " 行目の長さは1〜" + MAX_ENTRY_UINT16 + "の整数にしてください。");
    }
    lengths.set(name, length);
    if (length !== null) lengthDefs.push({name, length});
  });

  const enumsById = new Map<string, RegisterEnum>();
  const booleanEnumNames = new Set<string>();
  const enumSymbols = new Set<string>([
    ...NVM_API_SYMBOLS, ...busyCallbackSymbols, ...resetGroupDefs.map(group => "MODBUS_RESET_GROUP_" + group.id.toUpperCase()),
    "modbus_bool_t", "modbus_uint8_t", "modbus_float32_t", "modbus_write_plan_t",
    "register_type_t", "access_mode_t", "register_table_entry_t", "modbus_write_result_t", "modbus_register_snapshot_t",
    "modbus_string_view_t", "modbus_register_update_source_t", "modbus_register_enum_wire_value_is_valid",
    "MODBUS_REGISTER_ENUMS_SLAVE_H",
    "NVM_TOTAL_SIZE", "NVM_OFFSET_UNUSED",
    "NVM_MAXIMUM_ENTRY_SIZE_BYTES", "MODBUS_REGISTER_TABLE_COUNT", "ACCESS_INTERNAL",
    ...lengths.keys(), ...project.registers.map(row => row.name.trim())
  ]);
  for (const definition of project.enums) {
    const error = enumDefinitionError(definition);
    if (project.registers.some(r => r.enumDomain?.enumId === definition.id)) {
      for (const symbol of [publicTypeName(definition.id), ...definition.members.map(m => enumMemberCName(definition.id, m.id))]) {
        if (BOOLEAN_MACROS.has(symbol)) booleanEnumNames.add(symbol);
        if (reservedIdentifier(symbol)) issue("NAME-002 生成する列挙型または列挙定数がCの予約名です: " + symbol);
      }
    }
    if (error) issue("列挙型 " + definition.id + "　" + error);
    if (enumsById.has(definition.id)) issue("列挙型ID " + definition.id + " が重複しています。");
    enumsById.set(definition.id, definition);
    for (const symbol of [publicTypeName(definition.id), enumConversionName(definition.id, "from"), enumConversionName(definition.id, "to"),
      ...definition.members.map(member => enumMemberCName(definition.id, member.id))]) {
      if (enumSymbols.has(symbol) || symbol.startsWith("MODBUS_INDEX_") || /^u?int(?:_fast|_least)?\d+_t$/.test(symbol)) {
        issue("生成するC識別子 " + symbol + " が重複しています。");
      }
      enumSymbols.add(symbol);
    }
  }

  const bitsetsById = new Map<string, BitsetDefinition>();
  if ((project.bitsetDefs ?? []).length) {
    for (const symbol of ["modbus_bit_state_t", "MODBUS_BIT_OFF", "MODBUS_BIT_ON", "MODBUS_REGISTER_BITS_SLAVE_H"]) {
      if (enumSymbols.has(symbol)) issue("ビットAPIのC識別子が重複しています: " + symbol);
      enumSymbols.add(symbol);
    }
  }
  for (const definition of project.bitsetDefs ?? []) {
    const error = bitsetDefinitionError(definition);
    if (project.registers.some(r => r.bitsetDomain?.bitsetId === definition.id)) {
      for (const symbol of [publicTypeName(definition.id, "_bits_t"), ...definition.bits.map(b => bitMaskName(definition, b))]) {
        if (reservedIdentifier(symbol)) issue("NAME-002 生成するビット定義がCの予約名です: " + symbol);
      }
    }
    if (error) issue("ビット定義 " + definition.id + "　" + error);
    if (bitsetsById.has(definition.id)) issue("ビット定義IDが重複しています: " + definition.id);
    bitsetsById.set(definition.id, definition);
    for (const symbol of [publicTypeName(definition.id, "_bits_t"), ...definition.bits.map(bit => bitMaskName(definition, bit))]) {
      if (enumSymbols.has(symbol) || symbol.startsWith("MODBUS_INDEX_")) issue("生成するC識別子が重複しています: " + symbol);
      enumSymbols.add(symbol);
    }
  }
  const apiSymbols = new Set(enumSymbols);

  const names = new Set<string>();
  const activeValidationGroups = new Set<string>();
  const addressRanges: MemoryRange[] = [], nvmRanges: MemoryRange[] = [];
  const counts: Inspection["counts"] = [];
  const registerCounts: number[] = [];
  const registers: RegisterDefinition[] = [];
  project.registers.forEach((row, index) => {
    const errorCount = errors.length;
    const name = row.name.trim();
    if (NVM_API_SYMBOLS.has(name) || busyCallbackSymbols.has(name) || name.startsWith("MODBUS_RESET_GROUP_")) issue("変数名が生成APIの予約名です: " + name, index, "name");
    if (name === "NVM_MAXIMUM_ENTRY_SIZE_BYTES" || name === "MODBUS_REGISTER_TABLE_COUNT" || name === "ACCESS_INTERNAL") issue("変数名 " + name + " は生成器の予約名です。", index, "name");
    const label = (index + 1) + " 行目" + (name ? " " + name : "");
    const fail = (field: string, message: string) => issue(label + "　" + message, index, field);
    const type = isOneOf(TYPES, row.type) ? row.type : null;
    const reserved = type === "reserved", string = type === "string";
    const resetGroups = row.resetGroups ?? [];
    if (new Set(resetGroups).size !== resetGroups.length || resetGroups.some(id => !resetIds.has(id))) {
      fail("resetGroups", "初期化グループの未定義参照または重複があります。");
    }
    if (reserved && resetGroups.length) fail("resetGroups", "予約領域は初期化グループへ所属できません。");
    if (type === null) fail("type", "型を選んでください。");
    if (name.startsWith("_")) fail("name", "NAME-001 変数名は英字で始めてください。");
    else if (!isName(name)) fail("name", "変数名に有効なC識別子を入力してください。");
    else if (!SNAKE_CASE.test(name)) fail("name", "変数名は snake_case で入力してください。例　device_name");
    else if (!reserved && names.has(name)) fail("name", "変数名が重複しています。");
    if (!reserved) names.add(name);

    const internal = row.address.trim() === UNUSED;
    const address = internal ? UNUSED : unsigned(row.address);
    if (address === null || (typeof address === "number" && address > 65535)) fail("address", "アドレスは0〜65535の整数、内部専用は - を指定してください。");
    if (internal && reserved) fail("address", "予約領域にはModbusアドレスを指定してください。");
    if (internal && row.access !== UNUSED) fail("access", "内部専用の権限は - を指定してください。");
    const literalLength = unsigned(row.length);
    const length = literalLength ?? (reserved ? null : lengths.get(row.length.trim())) ?? null;
    const validLength = length !== null && length >= 1 && length <= MAX_ENTRY_UINT16 && (!string || (length >= 2 && length % 2 === 0));
    if (!validLength) fail("length", string ? "文字列の配列長は2〜" + (MAX_ENTRY_UINT16 - 1) + "の偶数にしてください。" :
      reserved ? "予約領域の配列長は1〜" + MAX_ENTRY_UINT16 + "の整数にしてください。" : "配列長に1〜" + MAX_ENTRY_UINT16 + "の整数か定義名を入力してください。");
    const bytes = validLength && type !== null ? length * TYPE_BYTES[type] : null;
    const registerCount = bytes === null ? null : bytes / REGISTER_BYTES;
    counts.push(registerCount);
    if (typeof address === "number" && address <= 65535 && registerCount !== null) {
      if (address + registerCount > 65536) fail("address", "占有する範囲が65535を超えています。");
      else addressRanges.push({start: address, end: address + registerCount, index, label});
    }

    const access = reserved || internal ? UNUSED : isOneOf(ACCESS, row.access) ? row.access : null;
    // The parser transfers complete entries. RW must fit both operations.
    if (type !== null && bytes !== null && access !== null) {
      const writable = access === "RW" || access === "WO";
      const maxRegs = writable ? MAX_WRITE_REGISTERS : MAX_READ_REGISTERS;
      const limit = internal ? MAX_ENTRY_UINT16 : Math.min(MAX_ENTRY_UINT16, maxRegs * REGISTER_BYTES);
      if (bytes > limit) {
        const maxCount = string ? limit - limit % 2 : Math.floor(limit / TYPE_BYTES[type]);
        const scope = reserved ? "予約領域" : REGISTER_TYPE_NAMES[type] + "（" + (internal ? "内部専用" : access) + "）";
        const reason = internal ? "管理表のサイズ上限（16ビット）" :
          "Modbusの一括" + (writable ? "書き込み" : "読み出し") + "上限（" + maxRegs + "レジスタ）";
        fail("length", scope + "の配列長は最大" + maxCount + (string ? "文字" : reserved ? "レジスタ" : "要素") +
          "です。" + reason + "を超えています。");
      }
    }
    if (access === null) fail("access", "アクセス権限を選んでください。");
    if (!reserved && (access === "RO" || internal)) {
      const reason = internal ? "内部専用の行" : "Rの行";
      if (row.busyReject) fail("busyReject", reason + "ではBUSY拒否を解除してください。");
      if (row.writeCheck) fail("writeCheck", reason + "では書き込み判定を解除してください。");
    }
    const groupValidate = reserved ? UNUSED : row.groupValidate.trim();
    if (internal && groupValidate !== UNUSED) {
      fail("groupValidate", "内部専用の行ではグループ検証を解除してください。");
    }
    if (groupValidate !== UNUSED) {
      if (BOOLEAN_MACROS.has(name)) fail("name", "検証用のメンバー名が真偽値の定義と重複しています: " + name);
      if (name === "MODBUS_ADDRESS_SIZE_BYTES" || name === "MODBUS_CRC_SIZE_BYTES") {
        fail("name", "検証用のメンバー名が通信フレームのサイズ定義と重複しています: " + name);
      }
      if (reservedIdentifier(name)) fail("name", "NAME-002 検証用のメンバー名がCの予約名です: " + name);
      if (!validationIds.has(groupValidate)) fail("groupValidate", "登録済みのグループ検証を選択してください: " + groupValidate);
      if (!activeValidationGroups.has(groupValidate)) {
        for (const symbol of [groupAfterType(groupValidate), "modbus_user_group_validate_" + groupValidate]) {
          if (apiSymbols.has(symbol)) fail("groupValidate", "生成するC識別子 " + symbol + " が重複しています。");
          apiSymbols.add(symbol);
        }
        activeValidationGroups.add(groupValidate);
      }
    }
    for (const key of NOTES) {
      if (row[key].trim() === "") {
        fail("detail", "付加情報の空欄を埋めてください。記載事項がない場合は - を入力します。");
        break;
      }
    }

    let valueDomain: ValueDomain | null = null;
    if (row.enumDomain && row.bitsetDomain) fail("detail", "値の種類は1つだけ指定してください。");
    if (row.bitsetDomain) {
      const definition = bitsetsById.get(row.bitsetDomain.bitsetId);
      if ((type !== "uint16_t" && type !== "uint32_t") || length !== 1) fail("detail", "ビット定義は配列長1の符号なし整数で指定してください。");
      if (!definition) fail("detail", "ビット定義を選択してください。");
      else if ((type === "uint16_t" ? 16 : 32) !== definition.width) fail("detail", "ビット定義の幅とレジスタ型を揃えてください。");
      const initial = row.bitsetDomain.default;
      if (numeric(row.default, type === "uint32_t" ? "uint32_t" : "uint16_t") === null ||
          !Number.isSafeInteger(initial) || initial < 0 || initial > (type === "uint32_t" ? 4294967295 : 65535)) {
        fail("default", "ビット初期値が型の範囲外です。");
      }
      valueDomain = {...row.bitsetDomain};
    } else if (row.enumDomain) {
      const definition = enumsById.get(row.enumDomain.enumId);
      if (type !== "uint16_t" || length !== 1) fail("detail", "列挙型は配列長1のuint16_tで指定してください。");
      if (!definition) fail("detail", "列挙型を選択してください。");
      else if (!definition.members.some(member => member.id === row.enumDomain?.defaultMemberId)) {
        fail("detail", "列挙型の初期値を選択してください。");
      }
      valueDomain = {...row.enumDomain};
    } else if (string) {
      let initial: unknown;
      try {
        initial = JSON.parse(row.default);
      } catch {
        initial = null;
      }
      if (typeof initial !== "string" || !/^[\x20-\x7e]*$/.test(initial)) {
        fail("default", '文字列の初期値を引用符で囲んでください。空文字列は "" を入力します。');
      } else if (validLength && initial.length > length) {
        fail("default", "文字列の初期値が配列長を超えています。");
      } else valueDomain = {kind: "string", default: initial};
    } else if (isOneOf(NUMERIC_TYPES, type)) {
      const min = numeric(row.min, type);
      const max = numeric(row.max, type);
      const initial = numeric(row.default, type);
      if (min === null) fail("min", "型の範囲内の下限を入力してください。");
      if (max === null) fail("max", "型の範囲内の上限を入力してください。");
      if (initial === null) fail("default", "型の範囲内の初期値を入力してください。");
      if (min !== null && max !== null && min > max) fail("max", "上限は下限以上にしてください。");
      else if (min !== null && max !== null && typeof initial === "number" && (initial < min || initial > max)) {
        if (access === "RO") warnings.push(label + "　読取専用の初期値が下限〜上限の外にあります。");
        else fail("default", "初期値は下限〜上限に収めてください。");
      }
      if (min !== null && max !== null && initial !== null) valueDomain = {kind: "range", min, max, default: initial};
    } else if (reserved) valueDomain = {kind: "reserved"};

    const nvmInput = reserved ? UNUSED : row.nvmOffset.trim();
    let nvmOffset: RegisterDefinition["nvmOffset"] | null = UNUSED;
    if (nvmInput === "") {
      fail("nvmOffset", "NVMオフセットを指定してください。使わない場合は - を入力します。");
    } else if (nvmInput !== UNUSED) {
      nvmOffset = unsigned(nvmInput);
      if (nvmOffset === null || nvmOffset > 65535) fail("nvmOffset", "NVMオフセットは0〜65535の整数にしてください。");
      else if (bytes !== null) {
        if (nvmSize !== null && nvmOffset + bytes > nvmSize) fail("nvmOffset", "NVM領域を超えています。");
        nvmRanges.push({start: nvmOffset, end: nvmOffset + bytes, index, label});
        if (type !== null && nvmOffset % TYPE_BYTES[type] !== 0) {
          warnings.push(label + "　NVMオフセットが型サイズ境界にそろっていません。");
        }
      }
    }

    if (errors.length !== errorCount || address === null || type === null || access === null ||
        valueDomain === null || nvmOffset === null || registerCount === null) return;

    // Check only the accessors generated for this kind of register.
    if (!reserved) {
      const get = "modbus_get_" + name;
      const set = "modbus_set_" + name;
      const symbols = [string ? get + "_copy" : get, set];
      if (valueDomain.kind === "range") {
        symbols.push(get + "_minimum", get + "_maximum", get + "_default");
        if (length === 1 && type !== "float") symbols.push(set + "_masked");
      } else if (valueDomain.kind === "bitset") {
        symbols.push(get + "_default", get + "_bits", set + "_bits", "modbus_clear_" + name + "_all");
        for (const bit of bitsetsById.get(valueDomain.bitsetId)?.bits ?? []) {
          symbols.push(get + "_" + bit.id, set + "_" + bit.id);
        }
      }
      for (const symbol of symbols) {
        if (apiSymbols.has(symbol)) fail("name", "公開APIのC識別子が重複しています: " + symbol);
        apiSymbols.add(symbol);
      }
    }

    registers.push({
      address, name, type, length: literalLength ?? row.length.trim(), access, valueDomain, nvmOffset,
      updateNotify: !reserved && row.updateNotify, busyReject: !reserved && row.busyReject,
      writeCheck: !reserved && row.writeCheck, groupValidate, resetGroups: [...resetGroups],
      unit: row.unit, summary: row.summary, description: row.description, spec: row.spec, notes: row.notes
    });
    registerCounts.push(registerCount);
  });

  if (usesBooleanFlags(registers)) {
    for (const symbol of booleanEnumNames) issue("列挙定数が真偽値の定義と重複しています: " + symbol);
  }

  function checkOverlap(ranges: MemoryRange[], field: string, label: string) {
    ranges.sort((a, b) => a.start - b.start || a.index - b.index);
    let furthest: MemoryRange | null = null;
    for (const range of ranges) {
      if (furthest && range.start < furthest.end) {
        issue(range.label + " と " + furthest.label + " の" + label + "が重複しています。", range.index, field);
      }
      if (!furthest || range.end > furthest.end) furthest = range;
    }
  }
  checkOverlap(addressRanges, "address", "アドレス範囲");
  checkOverlap(nvmRanges, "nvmOffset", "NVM範囲");
  checkDefinitionWords(project, issue);
  if (errors.length || nvmSize === null) {
    return {errors, warnings, counts, validated: null};
  }
  const documentValue: RegmapDocument = {
    format: FORMAT, schemaVersion: SCHEMA_VERSION, config: {nvmSize},
    ...(project.userDictionary?.length ? {userDictionary: project.userDictionary} : {}),
    lengthDefs, enums: project.enums, bitsetDefs: project.bitsetDefs ?? [], resetGroupDefs, groupValidationDefs,
    registers: registers.map(row => ({...row, type: REGISTER_TYPE_NAMES[row.type]}))
  };
  const validated = {documentValue, counts: registerCounts};
  for (const name of conflictingLengthNames(validated)) {
    issue("NAME-003 配列長名が生成コードの識別子と重複しています: " + name);
  }
  return {errors, warnings, counts, validated: errors.length ? null : validated};
}

// The ZIP and folder writer consume the same immutable snapshot of the preview.
const DECISIONS_JSON = "modbus_design_decisions.json";
const MANIFEST_JSON = "modbus_manifest.json";
type OutputDigest = {bytes: number; sha256: string};
type OutputIndex = Record<string, OutputDigest>;
type AccessOwner = {register: string; address: number | null};

function outputJson(data: unknown) {
  return JSON.stringify(data, null, 2) + "\n";
}

async function outputDigest(data: string | ArrayBuffer): Promise<OutputDigest> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return {bytes: bytes.byteLength, sha256: Array.from(hash, b => b.toString(16).padStart(2, "0")).join("")};
}

// Match declarations in our generated headers only. Keep integration hooks and
// internal helpers separate from the API facts used for Rule 8.7.
function outputFacts(files: GeneratedFiles, owners: Map<string, AccessOwner>, definition: RegmapDocument) {
  const public_apis = [], public_macros = [], integration_hooks = [];
  const headers: Record<string, string> = {
    "modbus_reg_access_slave.h": "register",
    "modbus_reg_nvm_slave.h": "nvm",
    "modbus_parser.h": "parser",
    "modbus_reg_map_slave.h": "map",
    "modbus_reg_idx_slave.h": "index",
    "modbus_reg_bits_slave.h": "bits",
    "modbus_reg_enums_slave.h": "enums",
    "modbus_reg_busy_slave.h": "busy",
    "modbus_reg_write_guard_slave.h": "guard",
    "modbus_reg_update_notify_slave.h": "notification"
  };
  for (const [header, area] of Object.entries(headers)) {
    const lines = (files[header] ?? "").split("\n");
    for (const [i, line] of lines.entries()) {
      const where = {header, line: i + 1};
      const fn = /^(?:extern\s+)?\w+\s+(\w+)\s*\(/.exec(line)?.[1];
      if (fn) {
        if (fn.startsWith("modbus_user_") || fn === "modbus_port_request_send") {
          integration_hooks.push({name: fn, ...where});
        } else if (area === "register" || area === "nvm" || area === "parser") {
          if (area === "register" && !owners.has(fn)) throw Error("アクセサの対応を確認できません。 " + fn);
          public_apis.push({name: fn, ...where, area, function_role: "public_api", ...owners.get(fn)});
        }
      }
      const macro = /^#define\s+(\w+)\s+(.+)$/.exec(line);
      if (!macro) continue;
      const [, name, expression] = macro;
      const size = area === "register" && /^MODBUS_(\w+)_(MAXIMUM_LENGTH|BUFFER_SIZE)$/.exec(name);
      const owner = size ? owners.get("modbus_get_" + size[1].toLowerCase() + "_copy") : undefined;
      const index = area === "index" && /^\((0|[1-9]\d*)U\)$/.exec(expression);
      const row = index ? definition.registers[Number(index[1])] : undefined;
      const category = owner || name === "NVM_MAXIMUM_ENTRY_SIZE_BYTES" ? "public_size" :
        row && row.type !== "reserved" && name === "MODBUS_INDEX_" + row.name.toUpperCase() ? "register_index" :
        area === "busy" && name === "MODBUS_TRUE" ? "busy_callback_constant" : "other";
      public_macros.push({name, ...where, expression, macro_type: category, ...owner});
    }
  }
  return {public_apis, public_macros, integration_hooks};
}

async function makeOutputPackage(validated: ValidatedProject, catalog: string) {
  const owners = new Map<string, AccessOwner>();
  const code = generateModbusFiles(validated, owners);
  const identifiers = generatedIdentifierStats(code);
  const decisions = JSON.parse(catalog);
  if (decisions.schema_version !== 1 || !Array.isArray(decisions.rules) || !decisions.rules.length) {
    throw Error("設計判断のJSONを確認してください。");
  }
  const files: GeneratedFiles = {...code, [DECISIONS_JSON]: outputJson(decisions)};
  const index: OutputIndex = {};
  for (const [name, text] of Object.entries(files)) index[name] = await outputDigest(text);
  const definition = validated.documentValue;
  const body = {
    schema_version: 1, generator: "modbus-slave-regmap-generator",
    definition_sha256: (await outputDigest(outputJson(definition))).sha256,
    register_count: definition.registers.length, files: index, identifiers,
    ...outputFacts(code, owners, definition)
  };
  // The digest covers the UTF-8 JSON body before this field is appended.
  const body_sha256 = (await outputDigest(outputJson(body))).sha256;
  files[MANIFEST_JSON] = outputJson({...body, body_sha256});
  return {files, identifiers};
}

async function previousOutputIndex(data: ArrayBuffer): Promise<OutputIndex> {
  try {
    const text = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(data);
    const manifest = JSON.parse(text);
    const {body_sha256, ...body} = manifest;
    if (manifest.generator === "modbus-slave-regmap-generator" && manifest.schema_version === 1 &&
        outputJson(manifest) === text && (await outputDigest(outputJson(body))).sha256 === body_sha256 &&
        typeof manifest.files?.[DECISIONS_JSON]?.sha256 === "string") return manifest.files;
  } catch { /* Fail closed before opening a writer. */ }
  throw Error(MANIFEST_JSON + " が変更されているか、形式が異なります。別の出力先を選んでください。");
}

async function readOutput(dir: FileSystemDirectoryHandle, name: string) {
  try {
    const file = await dir.getFileHandle(name);
    return await (await file.getFile()).arrayBuffer();
  } catch (error) {
    if ((error as DOMException).name === "NotFoundError") return null;
    throw error;
  }
}

async function outputHash(dir: FileSystemDirectoryHandle, name: string) {
  const data = await readOutput(dir, name);
  return data === null ? null : (await outputDigest(data)).sha256;
}

async function writeOutputFolder(dir: FileSystemDirectoryHandle, files: GeneratedFiles) {
  const names = Object.keys(files).filter(name => name !== MANIFEST_JSON);
  if (!files[MANIFEST_JSON] || !files[DECISIONS_JSON] ||
      !names.every(name => name === DECISIONS_JSON || /^modbus_\w+\.[ch]$/.test(name))) {
    throw Error("出力対象のファイル名を確認してください。");
  }
  const manifest = await readOutput(dir, MANIFEST_JSON);
  const previous = manifest ? await previousOutputIndex(manifest) : null;
  const obsolete = Object.keys(previous ?? {}).filter(name => !names.includes(name));
  // Never mix profiles or remove obsolete files in this experiment.
  if (obsolete.length) {
    throw Error("実験版の出力先には新しいフォルダーを指定してください。旧構成のファイル " + obsolete.join("、"));
  }
  const changes: {name: string; before: string | null; after: string}[] = [];
  const conflicts: string[] = [];
  // Only current generator-owned names are opened, never names from disk.
  for (const name of names) {
    const before = await outputHash(dir, name);
    const after = (await outputDigest(files[name])).sha256;
    if (before === after) continue;
    const expected = previous?.[name]?.sha256 ?? null;
    if (before !== expected) conflicts.push(name);
    else changes.push({name, before, after});
  }
  if (conflicts.length) {
    throw Error("変更または削除を検出したため、出力を中止しました。差分を確認してください。 " + conflicts.join("、"));
  }
  const before = manifest ? (await outputDigest(manifest)).sha256 : null;
  const after = (await outputDigest(files[MANIFEST_JSON])).sha256;
  if (before !== after) changes.push({name: MANIFEST_JSON, before, after});
  let written = 0;
  for (const item of changes) {
    try {
      if (await outputHash(dir, item.name) !== item.before) throw Error("確認後にファイルが変更されました。");
      const file = await dir.getFileHandle(item.name, {create: item.before === null});
      const stream = await file.createWritable({mode: "exclusive"} as FileSystemCreateWritableOptions);
      try {
        const current = await file.getFile();
        if (item.before === null ? current.size !== 0 : (await outputDigest(await current.arrayBuffer())).sha256 !== item.before) {
          throw Error("書き込み直前にファイルが変更されました。");
        }
        await stream.write(files[item.name]);
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
      }
      if (await outputHash(dir, item.name) !== item.after) throw Error("保存後の照合が一致しません。");
      written++;
    } catch (error) {
      throw Error(item.name + " で出力を中断しました。照合済み " + written + " 件。出力先を確認してください。 " +
        (error instanceof Error ? error.message : String(error)));
    }
  }
  const created = changes.filter(item => item.before === null).length;
  return { written, created, updated: written - created, unchanged: names.length + 1 - written, obsolete };
}

// A dictionary belongs to a definition. Standard and forbidden entries ship with the editor.
type UserWord = {word: string; variants: string[]; fullName: string; japanese: string; kind: string};
type WordSource = Pick<DraftProject, "enums" | "bitsetDefs" | "resetGroupDefs" | "groupValidationDefs" | "userDictionary">
  & {registers: {name: string}[]; lengthDefs: {name: string}[]};
type WordIssue = (message: string, row?: number | null, field?: string) => void;
const wordPolicy: {standard: (UserWord & {usedByGenerator: boolean | null})[];
  forbidden: {word: string; alternatives: string[]}[]} = JSON.parse("@word-policy@");
const prohibited = new Map(wordPolicy.forbidden.map(e => [e.word, e.alternatives]));
const standardWords = new Set<string>();
const internalWords = new Set<string>();
const isWord = (v: unknown): v is string => typeof v === "string" && /^[a-z][a-z0-9]*$/.test(v);
for (const e of wordPolicy.standard) {
  for (const v of [e.word, ...e.variants]) {
    if (!isWord(v) || standardWords.has(v) || prohibited.has(v)) throw Error("標準辞書の不整合 " + v);
    standardWords.add(v);
    if (e.usedByGenerator === true) internalWords.add(v);
  }
}
if (prohibited.size !== wordPolicy.forbidden.length) throw Error("禁止語の重複");

function decodeUserWords(input: unknown, invalid: string): UserWord[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || !input.every(e => isObject(e) && typeof e.word === "string" &&
      typeof e.fullName === "string" && typeof e.japanese === "string" && typeof e.kind === "string" &&
      Array.isArray(e.variants) && e.variants.every((v: unknown) => typeof v === "string"))) throw Error(invalid);
  return input.map(({word, variants, fullName, japanese, kind}) => ({word, variants: [...variants], fullName, japanese, kind}));
}

function userWords(entries: UserWord[], issue: WordIssue) {
  const words = new Set(standardWords);
  for (const [i, entry] of entries.entries()) {
    for (const v of [entry.word, ...entry.variants]) {
      const label = "ユーザー辞書 " + (i + 1) + " 行目 " + v;
      if (!isWord(v)) issue(label + " は英小文字から始まる英小文字・数字で入力してください。");
      else if (prohibited.has(v)) issue(label + " は禁止語です。");
      else if (words.has(v)) issue(label + " は登録済みの単語または変化形と重複しています。");
      else words.add(v);
    }
  }
  return words;
}

function visitIds(p: WordSource, visit: (name: string, label: string, row?: number) => void) {
  p.registers.forEach((r, i) => visit(r.name.trim(), "レジスタ " + (i + 1) + " 行目", i));
  p.lengthDefs.forEach(r => visit(r.name.trim(), "配列長"));
  for (const e of p.enums) {
    visit(e.id, "列挙型");
    e.members.forEach(m => visit(m.id, e.id + " の列挙値"));
  }
  for (const def of p.bitsetDefs ?? []) {
    visit(def.id, "ビット型");
    def.bits.forEach(b => visit(b.id, def.id + " のビット " + b.bit));
  }
  p.groupValidationDefs?.forEach(g => visit(g.id, "グループ検証"));
  p.resetGroupDefs?.forEach(g => visit(g.id, "リセットグループ"));
}

function checkDefinitionWords(p: WordSource, issue: WordIssue) {
  const words = userWords(p.userDictionary ?? [], issue);
  visitIds(p, (name, label, row) => {
    if (!name) return; // The required field checks report missing names.
    for (const token of new Set(name.toLowerCase().split("_"))) {
      const alternatives = prohibited.get(token);
      const problem = alternatives ? "禁止語 " + token + "（候補 " + alternatives.join(" / ") + "）" :
        !token ? "空の単語" : !words.has(token) && !/^\d+$/.test(token) ? "未登録語 " + token : "";
      if (problem) issue("辞書 NG　" + label + " " + name + "　" + problem, row, "name");
    }
  });
}

// Match complete definition fragments, including the generator's optional modbus prefix.
// The remaining tokens come from the C templates, never from a user dictionary alone.
function checkGeneratedWords(doc: RegmapDocument, files: GeneratedFiles) {
  const fragments = new Map<string, string[][]>();
  visitIds(doc, name => {
    const parts = name.toLowerCase().replace(/^modbus_/, "").split("_");
    const group = fragments.get(parts[0]) ?? [];
    group.push(parts);
    fragments.set(parts[0], group);
  });
  for (const group of fragments.values()) group.sort((a, b) => b.length - a.length);
  const builtins = new Set(["memmove", "memset", "memcpy", "memcmp", "strlen", "NULL", "size_t",
    "uint8_t", "uint16_t", "uint32_t", "int16_t", "int32_t", "modbus_bool_t", "modbus_float32_t", "modbus_uint8_t"]);
  for (const name of generatedIdentifiers(files)) {
    if (builtins.has(name)) continue;
    const parts = name.toLowerCase().split("_");
    for (let i = 0; i < parts.length; i++) {
      const token = parts[i];
      const fragment = fragments.get(token)?.find(a => a.every((v, j) => parts[i + j] === v));
      if (fragment) { i += fragment.length - 1; continue; }
      if (internalWords.has(token) || /^\d+$/.test(token)) continue;
      if ((i === 0 && /^(?:b|p|s|sb)$/.test(token)) ||
          (i === 1 && parts[0] === "modbus" && /^[ip]\d+$/.test(token)) ||
          (i === parts.length - 1 && (token === "t" || (token === "h" && name.endsWith("_H"))))) continue;
      throw Error("生成器辞書 NG　" + name + "　内部使用できない語 " + token);
    }
  }
}

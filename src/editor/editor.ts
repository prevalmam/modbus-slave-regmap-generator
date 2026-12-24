const CODE_ZIP = "modbus-slave-generated.zip";
type TextControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const LABELS: Record<TableField, string> = {
  address: "アドレス", name: "変数名", type: "型", length: "配列長", access: "権限",
  min: "下限", max: "上限", default: "初期値", nvmOffset: "NVMオフセット"
};
const REGISTER_ATTRIBUTES = [...FLAGS, "groupValidate"] as const;
type RegisterAttribute = typeof REGISTER_ATTRIBUTES[number];
const FLAG_BADGES: Record<RegisterAttribute, {label: string; letter: string}> = {
  updateNotify: {label: "更新通知", letter: "N"},
  busyReject: {label: "BUSY拒否", letter: "B"},
  writeCheck: {label: "書き込み判定", letter: "W"},
  groupValidate: {label: "グループ検証", letter: "G"}
};
const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
};
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, char => HTML_ENTITIES[char]);

function $(id: string): HTMLElement;
function $<T extends HTMLElement>(id: string, type: new () => T): T;
function $(id: string, type = HTMLElement): HTMLElement {
  const element = document.getElementById(id);
  if (!(element instanceof type)) throw Error("Unexpected editor element: " + id);
  return element;
}

function showTypePreview(input: HTMLInputElement, suffix: "_t" | "_bits_t" | "_after_t") {
  const preview = $(input.id.replace(/-id$/, "-type-preview"));
  const id = input.value.trim();
  const duplicate = id.endsWith("_t") || (suffix !== "_t" && id.endsWith(suffix.slice(0, -2)));
  preview.classList.toggle("suffix-warning", duplicate);
  preview.hidden = !id;
  if (!id) {
    preview.replaceChildren();
    return;
  }
  const type = document.createElement("code");
  type.textContent = suffix === "_after_t" ? groupAfterType(id) : publicTypeName(id, suffix);
  preview.replaceChildren("生成型名　", type);
  if (duplicate) {
    const ending = document.createElement("code");
    ending.textContent = suffix;
    preview.append("　注意　末尾の ", ending, " は自動で付きます。");
  }
}

function rowIndex(element: HTMLElement): number | null {
  const index = element.closest("tr")?.dataset.index;
  return index === undefined ? null : unsigned(index);
}

function confirmDelete(kind: string, name: string): boolean {
  const label = name.trim();
  return window.confirm(label ? `${kind}「${label}」を削除しますか？` : `${kind}を削除しますか？`);
}

function download(filename: string, data: BlobPart, contentType: string) {
  const url = URL.createObjectURL(new Blob([data], {type: contentType}));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* Store the generated text files in a ZIP without adding browser dependencies. */
function zipFiles(files: Record<string, string>): ArrayBuffer {
  const encoder = new TextEncoder();
  const records = Object.entries(files).map(([name, text]) => {
    const bytes = encoder.encode(text);
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return {name: encoder.encode(name), bytes, crc: (crc ^ 0xffffffff) >>> 0};
  });
  const filesSize = records.reduce((sum, record) => sum + 30 + record.name.length + record.bytes.length, 0);
  const directorySize = records.reduce((sum, record) => sum + 46 + record.name.length, 0);
  const bytes = new Uint8Array(filesSize + directorySize + 22);
  const view = new DataView(bytes.buffer);
  let offset = 0, directory = filesSize;
  for (const record of records) {
    view.setUint32(offset, 0x04034b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 12, 0x21, true);
    view.setUint32(offset + 14, record.crc, true);
    view.setUint32(offset + 18, record.bytes.length, true);
    view.setUint32(offset + 22, record.bytes.length, true);
    view.setUint16(offset + 26, record.name.length, true);
    bytes.set(record.name, offset + 30);
    bytes.set(record.bytes, offset + 30 + record.name.length);

    view.setUint32(directory, 0x02014b50, true);
    view.setUint16(directory + 4, 20, true);
    view.setUint16(directory + 6, 20, true);
    view.setUint16(directory + 14, 0x21, true);
    view.setUint32(directory + 16, record.crc, true);
    view.setUint32(directory + 20, record.bytes.length, true);
    view.setUint32(directory + 24, record.bytes.length, true);
    view.setUint16(directory + 28, record.name.length, true);
    view.setUint32(directory + 42, offset, true);
    bytes.set(record.name, directory + 46);

    offset += 30 + record.name.length + record.bytes.length;
    directory += 46 + record.name.length;
  }
  view.setUint32(directory, 0x06054b50, true);
  view.setUint16(directory + 8, records.length, true);
  view.setUint16(directory + 10, records.length, true);
  view.setUint32(directory + 12, directorySize, true);
  view.setUint32(directory + 16, filesSize, true);
  return bytes.buffer;
}

const fileInput = $("file", HTMLInputElement);
const searchInput = $("search", HTMLInputElement);
const typeFilter = $("type-filter");
const typeFilterToggle = $("type-filter-toggle", HTMLButtonElement);
const typeFilterChoices = typeFilter.querySelectorAll<HTMLButtonElement>(".column-filter-choice");
const selectedRegisterTypes = new Set<string>();
const attributeFilterToggle = $("attribute-filter-toggle", HTMLButtonElement);
const attributeFilterChoices = REGISTER_ATTRIBUTES.map(key => ({key, button: $("filter-" + key, HTMLButtonElement)}));
const selectedRegisterAttributes = new Set<RegisterAttribute>();
const registerScroll = $("table-wrap");
const registerTable = $("register-table", HTMLTableElement);
const registerBody = $("register-body");
const registerInputTipIds: Partial<Record<TableField, string>> = {
  address: "address-input-tip",
  length: "length-input-tip",
  min: "range-input-tip",
  max: "range-input-tip",
  default: "numeric-default-input-tip",
  nvmOffset: "nvm-offset-input-tip"
};
const configInputs = {
  nvmSize: $("nvm-size", HTMLInputElement)
};
const detailDialog = $("detail-dialog", HTMLDialogElement);
const detailBody = $("detail-body");
const detailTooltip = $("detail-tooltip");
const codeDialog = $("code-dialog", HTMLDialogElement);
const codeSelection = $("code-selection", HTMLSelectElement);
const issueDialog = $("issue-dialog", HTMLDialogElement);

let activeRegisterInputTip: HTMLElement | null = null;
let project = sampleProject();
let sourceName = "サンプル";
let inspection: Inspection;
let detailIndex = -1;
let detailReturn: {row: DraftRegister; trigger: HTMLButtonElement} | null = null;
let codeFiles: GeneratedFiles = {};

function message(text = "", error = false) {
  const element = $("message");
  element.textContent = text;
  element.classList.toggle("error", error);
}

function renderSource() {
  const source = $("source");
  source.textContent = sourceName;
  source.title = source.textContent;
}

function updateValidation() {
  inspection = inspectProject(project);
  const {errors, warnings} = inspection;
  const button = $("validation-button");
  button.dataset.state = errors.length ? "bad" : "ok";
  button.textContent = errors.length ? "入力エラー " + errors.length + " 件" :
    warnings.length ? "検証済み · 注意 " + warnings.length + " 件" : "入力チェック OK";
  document.querySelectorAll('[aria-invalid="true"]').forEach(element => element.removeAttribute("aria-invalid"));
  for (const issue of errors) {
    if (issue.field === "nvmSize") {
      configInputs[issue.field].setAttribute("aria-invalid", "true");
    }
    if (issue.row !== null) {
      $("register-body").querySelector(`tr[data-index="${issue.row}"] [data-field="${issue.field}"]`)
        ?.setAttribute("aria-invalid", "true");
    }
  }
}

function recordEdit() {
  refreshHtmlSaveState();
  message();
  updateValidation();
}

function optionList(values: readonly string[], selected: string, display: Record<string, string> = {}) {
  const items = values.includes(selected) ? values : [selected, ...values];
  return items.map(value => `<option value="${escapeHtml(value)}"${value === "" ? " disabled" : ""}${value === selected ? " selected" : ""}>${escapeHtml(display[value] ?? (value || "未選択"))}</option>`).join("");
}

const ENUM_MARKER = "(enum)";
const BIT_MARKER = "(bit)";

function registerDomainText(row: DraftRegister) {
  if (row.bitsetDomain) {
    const {bitsetId, default: initial} = row.bitsetDomain;
    const name = project.bitsetDefs.find(item => item.id === bitsetId)?.label ?? "定義を選択";
    const initialText = Number.isSafeInteger(initial) ? bitsetHex(initial, row.type === "uint32_t" ? 32 : 16) : "初期値を入力";
    return {marker: BIT_MARKER, name, initialText} as const;
  }
  if (row.enumDomain) {
    const {enumId, defaultMemberId} = row.enumDomain;
    const definition = project.enums.find(item => item.id === enumId);
    const member = definition?.members.find(item => item.id === defaultMemberId);
    return {marker: ENUM_MARKER, name: definition?.label ?? "列挙型を選択",
      initialText: member ? `${member.label}（${member.value}）` : "初期値を選択"} as const;
  }
  return null;
}

function fitRegisterTextColumns() {
  const table = $("register-table", HTMLTableElement);
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return;
  const style = getComputedStyle(table);
  const bodyFont = style.fontFamily;
  const monoFont = style.getPropertyValue("--mono-font").trim();
  const smallSize = style.getPropertyValue("--text-small").trim();
  const gap = parseFloat(style.getPropertyValue("--space-4"));
  const measure = (value: string) => context.measureText(value).width;
  context.font = `${smallSize} ${bodyFont}`;
  const suffixWidths = {[ENUM_MARKER]: measure(ENUM_MARKER) + gap, [BIT_MARKER]: measure(BIT_MARKER) + gap};
  let nameWidth = 0, lengthWidth = 0, rangeWidth = 0, defaultWidth = 0;
  context.font = `${style.fontSize} ${monoFont}`;
  for (const row of project.registers) {
    nameWidth = Math.max(nameWidth, measure(row.name));
    lengthWidth = Math.max(lengthWidth, measure(row.length));
    if (row.type === "string") defaultWidth = Math.max(defaultWidth, measure(row.default));
  }
  context.font = `${style.fontSize} ${bodyFont}`;
  for (const row of project.registers) {
    const domain = registerDomainText(row);
    if (!domain) continue;
    const labelWidth = measure(domain.name) + 2 * suffixWidths[domain.marker];
    rangeWidth = Math.max(rangeWidth, labelWidth);
    defaultWidth = Math.max(defaultWidth, measure(domain.initialText));
  }
  table.style.setProperty("--name-text-width", `${Math.ceil(nameWidth)}px`);
  table.style.setProperty("--length-text-width", `${Math.ceil(lengthWidth)}px`);
  table.style.setProperty("--range-text-width", `${Math.ceil(rangeWidth)}px`);
  table.style.setProperty("--default-text-width", `${Math.ceil(defaultWidth)}px`);
}

function hasRegisterAttribute(row: DraftRegister, key: RegisterAttribute) {
  if (key !== "groupValidate") return row[key];
  const groupId = row.groupValidate.trim();
  return groupId !== "" && groupId !== UNUSED;
}

function registerMarkup(row: DraftRegister, index: number) {
  const reserved = row.type === "reserved", string = row.type === "string";
  const internal = row.address.trim() === UNUSED;
  const attrs = (key: keyof typeof LABELS, disabled = false) => {
    let tipId = registerInputTipIds[key];
    if (disabled || (reserved && key === "length")) tipId = undefined;
    else if (string && key === "default") tipId = "string-default-input-tip";
    return `data-field="${key}" aria-label="${LABELS[key]} ${index + 1} 行目"` +
      (tipId ? ` aria-describedby="${tipId}"` : "");
  };
  const input = (key: TableField, disabled = false, placeholder = "未入力") =>
    `<td><input ${attrs(key, disabled)} value="${disabled ? UNUSED : escapeHtml(row[key])}" placeholder="${escapeHtml(placeholder)}"${disabled ? " disabled" : ""}></td>`;
  const type = `<td><select ${attrs("type")}>${optionList(TYPES, row.type, {...REGISTER_TYPE_NAMES, reserved: "予約領域"})}</select></td>`;
  const access = reserved || internal ? input("access", true) :
    `<td><select ${attrs("access")}>${optionList(ACCESS, row.access, {RO: "R", WO: "W"})}</select></td>`;
  const flags = REGISTER_ATTRIBUTES.map(key => ({...FLAG_BADGES[key], enabled: hasRegisterAttribute(row, key)}));
  const badges = flags.filter(({enabled}) => enabled).map(({letter}) =>
    `<span class="flag-badge" data-flag="${letter}" aria-hidden="true">${letter}</span>`).join("");
  const rowName = row.name.trim() || `${index + 1} 行目`;
  const flagSummary = badges ? flags.map(({label, enabled}) => `${label} ${enabled ? "あり" : "なし"}`).join("、") : "属性なし";
  const flagButton = `<button type="button" class="small row-flags-trigger" data-field="detail" aria-haspopup="dialog"
    aria-label="${escapeHtml(`${rowName} の詳細を開く。${flagSummary}`)}">${badges}</button>`;
  const detailValue = (content: string) =>
    `<button type="button" class="enum-detail-trigger" data-field="detail" aria-label="${escapeHtml(row.name.trim() || String(index + 1))} の詳細を開く">${content}</button>`;
  const domain = registerDomainText(row);
  let valueCells: string;
  if (domain) {
    const {name, initialText, marker} = domain;
    const content = `<span class="range-label" data-marker="${marker}"><span>${escapeHtml(name)}</span><small>${marker}</small></span>`;
    valueCells = `<td colspan="2" class="enum-cell">${detailValue(content)}</td>
      <td class="enum-cell domain-default">${detailValue(escapeHtml(initialText))}</td>`;
  } else {
    valueCells = input("min", reserved || string) + input("max", reserved || string) + input("default", reserved);
  }
  return `<tr data-index="${index}">
    ${input("address")}${input("name")}${type}${input("length")}${access}${valueCells}${input("nvmOffset", reserved)}
    <td class="align-center">${flagButton}</td>
  </tr>`;
}

function alignColumnDecimals(field: "min" | "max" | "default") {
  const body = $("register-body");
  const widthProperty = field === "default" ? "--default-characters" : "--range-characters";
  const capacity = Number(getComputedStyle(body).getPropertyValue(widthProperty));
  const inputs = body.querySelectorAll<HTMLInputElement>(`input[data-field="${field}"]:enabled`);
  const tails = new Map<HTMLInputElement, number>();
  let maxTail = 0;
  for (const input of inputs) {
    const index = rowIndex(input);
    const type = index === null ? undefined : project.registers[index]?.type;
    const {value} = input;
    if (value.length > capacity || !isOneOf(NUMERIC_TYPES, type) || numeric(value, type) === null) continue;
    const text = value.trimStart();
    const separator = type === "float" ? text.search(/[.e]/i) : -1;
    const tail = separator < 0 ? text.length - text.trimEnd().length : text.length - separator;
    tails.set(input, tail);
    maxTail = Math.max(maxTail, tail);
  }
  for (const input of inputs) {
    const padding = maxTail - (tails.get(input) ?? maxTail);
    // Leave long values right-aligned when the extra space would hide part of the number.
    input.style.setProperty("--decimal-padding", padding > 0 && input.value.length + padding <= capacity ? `${padding}ch` : "");
  }
}

function clearRegisterFilters() {
  searchInput.value = "";
  selectedRegisterTypes.clear();
  selectedRegisterAttributes.clear();
}

function hideRegisterInputTip() {
  activeRegisterInputTip?.hidePopover();
  const modeTip = activeRegisterInputTip?.querySelector("[data-value-mode-tip]");
  if (modeTip) modeTip.textContent = "";
  activeRegisterInputTip = null;
}

function renderTable() {
  const search = searchInput.value.trim().toLowerCase();
  const typeFilterActive = selectedRegisterTypes.size > 0;
  const attributes = REGISTER_ATTRIBUTES.filter(key => selectedRegisterAttributes.has(key));
  const selectedTypeLabels: string[] = [];
  for (const choice of typeFilterChoices) {
    const selected = choice.value ? selectedRegisterTypes.has(choice.value) : !typeFilterActive;
    choice.setAttribute("aria-pressed", String(selected));
    if (selected) selectedTypeLabels.push(choice.textContent.trim());
  }
  typeFilterToggle.dataset.active = String(typeFilterActive);
  typeFilterToggle.setAttribute("aria-description", selectedTypeLabels.join("、"));
  for (const {key, button} of attributeFilterChoices) {
    button.setAttribute("aria-pressed", String(selectedRegisterAttributes.has(key)));
  }
  attributeFilterToggle.dataset.active = String(attributes.length > 0);
  attributeFilterToggle.setAttribute("aria-description",
    attributes.map(key => FLAG_BADGES[key].label).join("、") || "絞り込みなし");
  const matches = project.registers.map((row, index) => ({row, index})).filter(({row}) => {
    if (typeFilterActive && !selectedRegisterTypes.has(row.type)) return false;
    if (!attributes.every(key => hasRegisterAttribute(row, key))) return false;
    if (!search) return true;
    const address = unsigned(row.address);
    return [row.address, row.name, row.summary, address === null ? "" : "0x" + address.toString(16)]
      .some(value => value.toLowerCase().includes(search));
  });
  hideRegisterInputTip();
  registerBody.innerHTML = matches.length ?
    matches.map(({row, index}) => registerMarkup(row, index)).join("") :
    '<tr><td colspan="10" class="empty">該当するレジスタはありません。</td></tr>';
  fitRegisterTextColumns();
  alignColumnDecimals("min");
  alignColumnDecimals("max");
  alignColumnDecimals("default");
  $("row-count").textContent = matches.length === project.registers.length ? matches.length + " 件" :
    matches.length + " / " + project.registers.length + " 件";
  updateValidation();
}

function renderLengths() {
  $("length-count").textContent = "(" + project.lengthDefs.length + ")";
  $("length-body").innerHTML = project.lengthDefs.map((row, index) =>
    `<tr data-index="${index}"><td><input data-field="name" aria-label="配列長定義名 ${index + 1} 行目" value="${escapeHtml(row.name)}"></td>
      <td><input data-field="length" aria-label="配列長 ${index + 1} 行目" value="${escapeHtml(row.length)}"></td>
      <td><button type="button" class="small danger" data-delete-length>削除</button></td></tr>`).join("");
}

function renderResetGroups() {
  $("reset-group-body").innerHTML = project.resetGroupDefs.map((group, index) =>
    `<tr data-index="${index}"><td><input data-field="id" aria-label="グループID ${index + 1}" value="${escapeHtml(group.id)}"></td>
      <td><input data-field="label" aria-label="表示名 ${index + 1}" value="${escapeHtml(group.label)}"></td>
      <td><button type="button" class="small danger" data-delete-reset-group>削除</button></td></tr>`).join("");
}

function renderGroupValidationDefs() {
  $("group-validation-body").innerHTML = project.groupValidationDefs.map((group, index) => {
    const assigned = project.registers.filter(row => groupValidationApplies(row) && row.groupValidate.trim() === group.id).length;
    return `<tr data-index="${index}"><td><code>${escapeHtml(group.id)}</code></td>
      <td><input aria-label="${escapeHtml(group.id)} の表示名" value="${escapeHtml(group.label)}"></td>
      <td class="mono">${assigned}</td>
      <td><button type="button" class="small danger"${assigned ? ' disabled title="割り当てを解除してから削除できます"' : ""}>削除</button></td></tr>`;
  }).join("") || '<tr><td colspan="4" class="empty">登録済みのグループ検証はありません。</td></tr>';
}

function renderWordList() {
  $("word-list").innerHTML = (project.userDictionary ?? []).map((entry, i) =>
    `<tr><td data-column-type="identifier" data-ui-role="id"><button type="button" class="plain small"
      data-ui-type="dictionary-edit" data-word-index="${i}" aria-label="${escapeHtml(entry.word)} を編集">${escapeHtml(entry.word)}</button></td>
      <td class="dictionary-variants" data-column-type="identifier" data-ui-role="id">${entry.variants.map(v => "<span>" + escapeHtml(v) + "</span>").join("")}</td>
      <td data-column-type="text">${escapeHtml(entry.japanese)}${entry.fullName !== entry.word ? "<small>" + escapeHtml(entry.fullName) + "</small>" : ""}</td>
      <td data-column-type="category">${escapeHtml(entry.kind)}</td></tr>`).join("");
  editWord();
}

const wordInput = (id: string) => $("word-" + id, HTMLInputElement);
let wordIndex = -1;
function editWord(index = -1) {
  wordIndex = index;
  const entry = project.userDictionary?.[index];
  wordInput("key").value = entry?.word ?? "";
  wordInput("variants").value = entry?.variants.join(" ") ?? "";
  wordInput("meaning").value = entry?.japanese ?? "";
  wordInput("full").value = entry?.fullName ?? "";
  wordInput("kind").value = entry?.kind ?? "";
  $("word-submit").textContent = entry ? "更新" : "登録";
  $("word-remove").hidden = $("word-cancel").hidden = !entry;
  $("word-message").textContent = "";
}

function commitWords(words: UserWord[]) {
  const errors: string[] = [];
  userWords(words, text => errors.push(text));
  if (errors.length) {
    $("word-message").textContent = errors.join("　");
    return;
  }
  project.userDictionary = words;
  renderWordList();
  recordEdit();
  wordInput("key").focus();
}

$("word-list").addEventListener("click", event => {
  const button = (event.target as Element).closest<HTMLButtonElement>("button[data-word-index]");
  if (button) {
    editWord(Number(button.dataset.wordIndex));
    wordInput("key").focus();
  }
});
$("word-form").addEventListener("submit", event => {
  event.preventDefault();
  const word = wordInput("key").value.trim();
  const words = [...(project.userDictionary ?? [])];
  const entry = {word, variants: wordInput("variants").value.trim().split(/[\s,、]+/).filter(Boolean),
    japanese: wordInput("meaning").value.trim(), fullName: wordInput("full").value.trim() || word,
    kind: wordInput("kind").value.trim() || "一般語"};
  if (wordIndex < 0) words.push(entry);
  else words[wordIndex] = entry;
  commitWords(words);
});
$("word-cancel").addEventListener("click", () => editWord());
$("word-remove").addEventListener("click", () => {
  const words = project.userDictionary ?? [];
  if (words[wordIndex] && confirmDelete("ユーザー辞書", words[wordIndex].word)) {
    commitWords(words.filter((_, i) => i !== wordIndex));
  }
});

function replaceProject(next: DraftProject, name: string, enumForm: EnumFormDraft | null = null, bitsetForm: BitsetFormDraft | null = null) {
  project = next;
  renderWordList();
  setDetailReturn(null);
  sourceName = name;
  configInputs.nvmSize.value = project.config.nvmSize;
  clearRegisterFilters();
  renderSource();
  renderLengths();
  renderResetGroups();
  renderGroupValidationDefs();
  const enumIndex = enumForm ? enumForm.index : next.enums.length ? 0 : null;
  editEnum(enumIndex, enumForm ?? undefined);
  editBitset(bitsetForm ? bitsetForm.index : next.bitsetDefs.length ? 0 : null, bitsetForm ?? undefined);
  renderTable();
}

function showIssues(messages: string[] = []) {
  const {errors, warnings} = inspection;
  const descriptions = [...messages, ...errors.map(issue => issue.text), ...warnings.map(text => "注意　" + text)];
  $("issue-list").innerHTML = (descriptions.length ? descriptions : ["入力エラーはありません。"])
    .map(text => "<li>" + escapeHtml(text) + "</li>").join("");
  issueDialog.showModal();
}

function validatedForExport(): ValidatedProject | null {
  updateValidation();
  const pending: string[] = [];
  if (pendingEnumForm()) pending.push("列挙型に未登録の編集があります。登録してから出力してください。");
  if (pendingBitsetForm()) pending.push("ビット定義に未登録の編集があります。登録してから出力してください。");
  if (inspection.validated && !pending.length) return inspection.validated;
  if (inspection.errors.length) message("入力エラーを修正してください。", true);
  showIssues(pending);
  return null;
}

function setDetailControlTip(control: HTMLInputElement | HTMLSelectElement, reason: string) {
  const anchor = control.closest<HTMLElement>("label, .detail-control")!;
  if (reason) anchor.dataset.detailTip = reason;
  else delete anchor.dataset.detailTip;
  control.ariaDescription = reason || null;
  // A disabled control is skipped by Tab. Let its wrapper receive focus for the explanation.
  if (control.disabled && reason) {
    anchor.tabIndex = 0;
    anchor.ariaDescription = reason;
  } else {
    anchor.removeAttribute("tabindex");
    anchor.ariaDescription = null;
  }
}

function detailTooltipTarget(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-detail-tip], #bitset-detail-bits label") : null;
}

function showDetailTooltip({target}: Event) {
  detailTooltip.hidden = true;
  const wrapper = detailTooltipTarget(target);
  if (!wrapper) return;
  const reason = wrapper.dataset.detailTip;
  const anchor = reason ? wrapper : wrapper.querySelector<HTMLElement>(".bitset-name");
  if (!anchor || (!reason && anchor.scrollWidth <= anchor.clientWidth)) return;

  const bounds = detailBody.getBoundingClientRect();
  const position = anchor.getBoundingClientRect();
  detailTooltip.textContent = reason ?? anchor.textContent;
  detailTooltip.style.maxWidth = `${bounds.width}px`;
  detailTooltip.hidden = false;
  const gap = Number.parseFloat(getComputedStyle(detailTooltip).getPropertyValue("--space-4"));
  const left = Math.min(position.left, bounds.right - detailTooltip.offsetWidth);
  const top = position.bottom + gap + detailTooltip.offsetHeight <= bounds.bottom ?
    position.bottom + gap : Math.max(bounds.top, position.top - gap - detailTooltip.offsetHeight);
  detailTooltip.style.left = `${Math.max(bounds.left, left)}px`;
  detailTooltip.style.top = `${top}px`;
}

function hideDetailTooltip() {
  detailTooltip.hidden = true;
}

function hideDetailTooltipOnExit(event: PointerEvent | FocusEvent) {
  if (detailTooltipTarget(event.target) !== detailTooltipTarget(event.relatedTarget)) hideDetailTooltip();
}

detailBody.addEventListener("pointerover", showDetailTooltip);
detailBody.addEventListener("focusin", showDetailTooltip);
detailBody.addEventListener("pointerout", hideDetailTooltipOnExit);
detailBody.addEventListener("focusout", hideDetailTooltipOnExit);
detailBody.addEventListener("scroll", hideDetailTooltip);
detailDialog.addEventListener("close", hideDetailTooltip);
window.addEventListener("resize", hideDetailTooltip);

function renderResetMemberships(row: DraftRegister) {
  const memberships = $("detail-reset-memberships");
  memberships.innerHTML = project.resetGroupDefs.length ?
    project.resetGroupDefs.map(group => `<label><input type="checkbox" data-reset-group="${escapeHtml(group.id)}"${row.resetGroups.includes(group.id) ? " checked" : ""}${row.type === "reserved" ? " disabled" : ""}> ${escapeHtml(group.label)}</label>`).join("") :
    "<p>部分初期化グループを登録すると選択できます。</p>";
  for (const control of memberships.querySelectorAll<HTMLInputElement>("input:disabled")) {
    setDetailControlTip(control, "この行は予約領域です。部分初期化はレジスタを定義した行で使えます。");
  }
}

function registerFlagApplies(row: DraftRegister, key: keyof RegisterFlags) {
  return row.type !== "reserved" &&
    (key === "updateNotify" || (row.address.trim() !== UNUSED && row.access !== "RO"));
}

function renderDetailFlag(control: HTMLInputElement, row: DraftRegister, key: keyof RegisterFlags) {
  const applies = registerFlagApplies(row, key);
  control.checked = row[key];
  // Let users clear a checked flag from an incompatible saved draft.
  control.disabled = !applies && !control.checked;
  const reason = row.type === "reserved" ? "この行は予約領域です。レジスタを定義した行で使える設定です。" :
    row.address.trim() === UNUSED ? "この行は内部専用です。Modbusアドレスを指定した行で使える設定です。" :
    "この行は読み取り専用です。書き込み可能な行で使える設定です。";
  setDetailControlTip(control, control.disabled ? reason : "");
  if (!applies && control.checked) control.ariaDescription = "保存済みのチェックを外してください。";
}

function groupValidationDisplayLabel(group: GroupValidationDefinition) {
  const label = group.label.trim();
  return label === group.id ? "" : label;
}

function renderGroupValidationSelect(control: HTMLSelectElement, row: DraftRegister) {
  const applies = groupValidationApplies(row);
  const selected = row.groupValidate.trim();
  const options = (applies ? project.groupValidationDefs : []).map(group => {
    const label = groupValidationDisplayLabel(group);
    return new Option(label ? `${label}　${group.id}` : group.id, group.id);
  });
  control.replaceChildren(new Option("なし", UNUSED), ...options);
  const missingSelection = selected !== UNUSED && !Array.from(control.options).some(option => option.value === selected);
  if (missingSelection) {
    const missing = new Option(selected || "未登録のグループ", selected);
    missing.disabled = true;
    control.add(missing);
  }
  control.value = selected;
  control.disabled = !applies && selected === UNUSED;
  const reason = !applies ?
    (row.type === "reserved" ? "この行は予約領域です。" : "この行は内部専用です。") +
    "グループ検証はModbusアドレスを持つレジスタ行で使えます。" :
    missingSelection ? "保存されているグループIDは未登録です。登録済みのグループか「なし」を選択してください。" : "";
  setDetailControlTip(control, reason);
}

function setDetailReturn(destination: typeof detailReturn) {
  detailReturn = destination;
  document.querySelectorAll<HTMLButtonElement>("[data-return-to-detail]").forEach(button => {
    button.hidden = destination === null;
  });
}

function openDetail(index: number) {
  const row = project.registers[index];
  if (!row) return;
  setDetailReturn(null);
  detailIndex = index;
  $("detail-title").textContent = row.name.trim() || "レジスタの詳細";
  for (const control of detailBody.querySelectorAll<TextControl>("[data-detail]")) {
    const key = control.dataset.detail;
    if (control instanceof HTMLInputElement && isOneOf(FLAGS, key)) {
      renderDetailFlag(control, row, key);
    } else if (control instanceof HTMLSelectElement && key === "groupValidate") {
      renderGroupValidationSelect(control, row);
    } else if (isOneOf(NOTES, key)) {
      control.value = row[key];
    }
  }
  openEnumDetail(row);
  renderResetMemberships(row);
  detailDialog.showModal();
}

function showCode() {
  const code = $("code");
  code.textContent = codeFiles[codeSelection.value] ?? "";
  code.scrollTop = 0;
}

function registerAddressOrder(row: DraftRegister) {
  const address = unsigned(row.address);
  if (address !== null && address <= 65535) return address;
  return row.address.trim() === UNUSED ? 65537 : 65536;
}

$("open-json").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (!file) return;
  try {
    const input: unknown = JSON.parse((await file.text()).replace(/^\ufeff/, ""));
    const {project: next, hint} = decodeProject(input);
    requestProjectReplacement(() => {
      replaceProject(next, file.name);
      showEditorTab("register");
      message(hint);
    });
  } catch (error) {
    const reason = error instanceof SyntaxError ? "JSONの構文を確認してください。" :
      error instanceof Error ? error.message : "JSONを読み込めませんでした。";
    showEditorTab("register");
    message(reason, true);
  }
});
$("reset-sample").addEventListener("click", () => requestProjectReplacement(() => {
  replaceProject(sampleProject(), "サンプル");
  message("サンプルを開きました。");
}));
$("save-json").addEventListener("click", () => {
  const validated = validatedForExport();
  if (!validated) return;
  const filename = sourceName === "サンプル" || sourceName === "RegisterTable.json" ?
    "modbus-regmap.json" : sourceName;
  download(filename, JSON.stringify(validated.documentValue, null, 2) + "\n", "application/json");
  message("JSONのエクスポートを開始しました。");
});
type OutputDirectory = FileSystemDirectoryHandle & {
  requestPermission?: (options: {mode: "readwrite"}) => Promise<PermissionState>;
};
const pickOutput = (window as Window & {
  showDirectoryPicker?: (options: {id: string; mode: "readwrite"; startIn?: FileSystemDirectoryHandle}) => Promise<OutputDirectory>;
}).showDirectoryPicker;
const selectFolder = $("choose-output", HTMLButtonElement);
const saveFolder = $("save-folder", HTMLButtonElement);
const saveZip = $("save-zip", HTMLButtonElement);
const closeCode = $("close-code", HTMLButtonElement);
let outputDirectory: OutputDirectory | undefined;
let preparingOutput = false;
let writingOutput = false;

// A local HTML copy must not inherit a different project's destination.
// IndexedDB stores only the browser handle. Permission is requested on click.
function folderPreference(handle?: OutputDirectory): Promise<OutputDirectory | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("modbus-editor-output", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("folders");
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error("保存先の履歴を開けません。"));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("folders", handle ? "readwrite" : "readonly");
      const store = tx.objectStore("folders");
      const key = location.href.split(/[?#]/)[0];
      const read = handle ? undefined : store.get(key);
      if (handle) store.put(handle, key);
      tx.oncomplete = () => resolve(handle ?? read?.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

function updateOutputControls() {
  const busy = preparingOutput || writingOutput;
  closeCode.disabled = busy;
  selectFolder.disabled = busy || !pickOutput;
  saveFolder.disabled = busy || !outputDirectory || !pickOutput || !codeFiles[MANIFEST_JSON];
  saveZip.disabled = busy || !codeFiles[MANIFEST_JSON];
  $("output-folder").textContent = !pickOutput ? "このブラウザではZIP保存をご利用ください。" :
    outputDirectory ? outputDirectory.name : "未選択";
}

function outputMessage(text: string, error = false) {
  const status = $("output-message");
  status.textContent = text;
  status.dataset.error = String(error);
}

codeDialog.addEventListener("cancel", event => {
  if (preparingOutput || writingOutput) event.preventDefault();
});

$("open-code").addEventListener("click", async () => {
  const validated = validatedForExport();
  if (!validated || preparingOutput || writingOutput) return;
  preparingOutput = true;
  codeFiles = {};
  codeSelection.replaceChildren();
  $("identifier-stats").hidden = true;
  $("code").textContent = "";
  updateOutputControls();
  outputMessage("出力ファイルを準備しています。");
  codeDialog.showModal();
  try {
    const batch = await makeOutputPackage(validated, $("modbus-design-decisions").textContent ?? "");
    codeFiles = batch.files;
    const stats = batch.identifiers;
    $("identifier-max").textContent = String(stats.maxLength);
    $("identifier-prefix").textContent = String(stats.requiredPrefix);
    $("identifier-longest").textContent = stats.longest;
    $("identifier-first").textContent = stats.pair[0];
    $("identifier-second").textContent = stats.pair[1];
    $("identifier-stats").hidden = false;
    codeSelection.replaceChildren(...Object.keys(codeFiles).map(filename => new Option(filename, filename)));
    showCode();
    outputMessage("");
    if (pickOutput && !outputDirectory) outputDirectory = await folderPreference().catch(() => undefined);
  } catch (error) {
    outputMessage("一括生成に失敗しました。 " + String(error), true);
  } finally {
    preparingOutput = false;
    updateOutputControls();
  }
});
codeSelection.addEventListener("change", showCode);
selectFolder.addEventListener("click", async () => {
  if (!pickOutput || writingOutput) return;
  writingOutput = true;
  updateOutputControls();
  try {
    outputDirectory = await pickOutput.call(window, {id: "modbus-slave-output", mode: "readwrite", ...(outputDirectory ? {startIn: outputDirectory} : {})});
    outputMessage("出力先を選択しました。");
    await folderPreference(outputDirectory).catch(() => outputMessage("出力先はこのタブでのみ保持します。"));
  } catch (error) {
    if ((error as DOMException).name !== "AbortError") outputMessage("フォルダーを選択できません。 " + String(error), true);
  } finally {
    writingOutput = false;
    updateOutputControls();
  }
});
saveFolder.addEventListener("click", async () => {
  const dir = outputDirectory;
  if (!dir || saveFolder.disabled) return;
  writingOutput = true;
  updateOutputControls();
  outputMessage("出力先のファイルを照合しています。");
  try {
    if (dir.requestPermission && await dir.requestPermission({mode: "readwrite"}) !== "granted") {
      throw Error("書き込みが許可されていません。出力先を選び直してください。");
    }
    const write = () => writeOutputFolder(dir, codeFiles);
    const result = navigator.locks ? await navigator.locks.request("modbus-slave-output", write) : await write();
    outputMessage("出力完了　新規 " + result.created + " 件　更新 " + result.updated + " 件　変更なし " + result.unchanged + " 件" +
      (result.obsolete.length ? "　前回のみのファイルは削除していません。 " + result.obsolete.join("、") : ""));
  } catch (error) {
    outputMessage(error instanceof Error ? error.message : String(error), true);
  } finally {
    writingOutput = false;
    updateOutputControls();
  }
});
saveZip.addEventListener("click", () => {
  download(CODE_ZIP, zipFiles(codeFiles), "application/zip");
  outputMessage("ZIPのダウンロードを開始しました。");
});
$("validation-button").addEventListener("click", () => showIssues());
for (const field of ["nvmSize"] as const) {
  const input = configInputs[field];
  input.addEventListener("input", () => {
    project.config[field] = input.value;
    recordEdit();
  });
}
searchInput.addEventListener("input", renderTable);
for (const choice of typeFilterChoices) {
  choice.addEventListener("click", () => {
    const type = choice.value;
    if (!type) selectedRegisterTypes.clear();
    else if (selectedRegisterTypes.has(type)) selectedRegisterTypes.delete(type);
    else selectedRegisterTypes.add(type);
    renderTable();
  });
}
for (const {key, button} of attributeFilterChoices) {
  button.addEventListener("click", () => {
    if (selectedRegisterAttributes.has(key)) selectedRegisterAttributes.delete(key);
    else selectedRegisterAttributes.add(key);
    renderTable();
  });
}
$("clear-attribute-filter").addEventListener("click", () => {
  selectedRegisterAttributes.clear();
  renderTable();
});
$("sort-address").addEventListener("click", () => {
  const sorted = [...project.registers].sort((a, b) => registerAddressOrder(a) - registerAddressOrder(b));
  if (sorted.every((row, index) => row === project.registers[index])) return;
  project.registers = sorted;
  renderTable();
  recordEdit();
});
$("add-row").addEventListener("click", () => {
  const index = project.registers.length;
  project.registers.push(draftRow({address: "", type: "", access: "", min: "", max: "", default: ""}));
  clearRegisterFilters();
  renderTable();
  recordEdit();
  $("register-body").querySelector<HTMLInputElement>(`tr[data-index="${index}"] [data-field="name"]`)?.focus();
});
registerBody.addEventListener("focusin", ({target}) => {
  if (!(target instanceof HTMLInputElement)) return;
  const tip = document.getElementById(target.getAttribute("aria-describedby") ?? "");
  if (!tip?.matches(".register-input-tip")) return;
  const modeTip = tip.querySelector("[data-value-mode-tip]");
  if (modeTip) {
    const index = rowIndex(target);
    const row = index === null ? undefined : project.registers[index];
    const modes = [];
    if (row && supportsEnum(row)) modes.push("列挙型");
    if (row && supportsBitset(row)) modes.push("ビット定義");
    modeTip.textContent = modes.length ?
      `「詳細」→「値の指定」で${modes.join("や")}を選べます。` : "";
  }
  tip.showPopover();
  activeRegisterInputTip = tip;
});
registerBody.addEventListener("focusout", hideRegisterInputTip);
registerBody.addEventListener("keydown", ({key}) => {
  if (key === "Escape") hideRegisterInputTip();
});
$("register-body").addEventListener("input", event => {
  const {target} = event;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
  const field = target.dataset.field;
  const index = rowIndex(target);
  if (index === null) return;
  const row = project.registers[index];
  if (!row) return;
  if (!isOneOf(TABLE_FIELDS, field)) return;
  const previousType = row.type;
  const wasInternal = row.address.trim() === UNUSED;
  row[field] = target.value;
  const internal = row.address.trim() === UNUSED;
  const internalChanged = field === "address" && wasInternal !== internal;
  if (internalChanged) row.access = internal ? UNUSED : "RO";
  if (field === "address" || field === "type" || field === "access") {
    for (const key of FLAGS) {
      if (!registerFlagApplies(row, key)) row[key] = false;
    }
  }
  if ((internalChanged || field === "type") && !groupValidationApplies(row)) {
    row.groupValidate = UNUSED;
    renderGroupValidationDefs();
  }
  if (internalChanged) {
    const caret = target instanceof HTMLInputElement ? target.selectionStart : null;
    renderTable();
    const addressInput = $("register-body").querySelector<HTMLInputElement>(`tr[data-index="${index}"] [data-field="address"]`);
    addressInput?.focus({preventScroll: true});
    if (caret !== null) addressInput?.setSelectionRange(caret, caret);
  }
  if (field === "type" || field === "access") {
    if (field === "type") {
      if (row.type !== "reserved" && (previousType === "string") !== (row.type === "string")) row.default = "";
      if (row.type !== "reserved" && row.address.trim() !== UNUSED && row.access !== "" && !isOneOf(ACCESS, row.access)) {
        row.access = "RW";
      }
    }
    renderTable();
    $("register-body").querySelector<HTMLSelectElement>(`tr[data-index="${index}"] [data-field="${field}"]`)?.focus({preventScroll: true});
  }
  if (field === "name" || field === "length" || (field === "default" && row.type === "string")) fitRegisterTextColumns();
  if (field === "min" || field === "max" || field === "default") alignColumnDecimals(field);
  recordEdit();
});
$("register-body").addEventListener("click", event => {
  const {target} = event;
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLButtonElement>('button[data-field="detail"]');
  if (!button) return;
  const index = rowIndex(button);
  if (index !== null) openDetail(index);
});
detailBody.addEventListener("input", event => {
  const {target} = event;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) return;
  const row = project.registers[detailIndex];
  if (!row) return;
  if (target instanceof HTMLInputElement && target.dataset.resetGroup !== undefined) {
    if (row.type === "reserved") return;
    const id = target.dataset.resetGroup;
    row.resetGroups = target.checked ? [...new Set([...row.resetGroups, id])] : row.resetGroups.filter(value => value !== id);
    recordEdit();
    return;
  }
  const key = target.dataset.detail;
  if (target instanceof HTMLInputElement && isOneOf(FLAGS, key)) {
    row[key] = target.checked && registerFlagApplies(row, key);
    renderDetailFlag(target, row, key);
  } else if (target instanceof HTMLSelectElement && key === "groupValidate") {
    row.groupValidate = target.value;
    renderGroupValidationSelect(target, row);
    renderGroupValidationDefs();
  } else if (isOneOf(NOTES, key)) {
    row[key] = target.value;
  } else return;
  recordEdit();
});
detailDialog.addEventListener("close", renderTable);
detailDialog.addEventListener("click", ({target}) => {
  if (!(target instanceof Element)) return;
  const trigger = target.closest<HTMLButtonElement>("[data-open-definition]");
  const tab = trigger?.dataset.openDefinition;
  const row = project.registers[detailIndex];
  if (!trigger || !row || !isOneOf(editorTabs, tab)) return;
  setDetailReturn({row, trigger});
  detailDialog.close();
  showEditorTab(tab);
  $(tab + "-tab").focus();
});
document.querySelectorAll("[data-return-to-detail]").forEach(button => {
  button.addEventListener("click", () => {
    if (!detailReturn) return;
    const {row, trigger} = detailReturn;
    const index = project.registers.indexOf(row);
    if (index < 0) return;
    showEditorTab("register");
    openDetail(index);
    trigger.focus();
  });
});
$("delete-row").addEventListener("click", () => {
  const row = project.registers[detailIndex];
  if (!row || !confirmDelete("レジスタ", row.name)) return;
  project.registers.splice(detailIndex, 1);
  detailDialog.close();
  renderGroupValidationDefs();
  recordEdit();
  renderTable();
});
$("add-length").addEventListener("click", () => {
  project.lengthDefs.push({name: "", length: "1"});
  renderLengths();
  recordEdit();
  $("length-body").querySelector<HTMLInputElement>("tr:last-child input")?.focus();
});
$("length-body").addEventListener("input", event => {
  const {target} = event;
  if (!(target instanceof HTMLInputElement)) return;
  const field = target.dataset.field;
  const index = rowIndex(target);
  if ((field !== "name" && field !== "length") || index === null) return;
  const row = project.lengthDefs[index];
  if (!row) return;
  row[field] = target.value;
  recordEdit();
});
$("length-body").addEventListener("click", event => {
  const {target} = event;
  if (!(target instanceof HTMLButtonElement) || !Object.hasOwn(target.dataset, "deleteLength")) return;
  const index = rowIndex(target);
  if (index === null) return;
  const row = project.lengthDefs[index];
  if (!row || !confirmDelete("配列長定義", row.name)) return;
  project.lengthDefs.splice(index, 1);
  renderLengths();
  recordEdit();
});
$("add-reset-group").addEventListener("click", () => {
  project.resetGroupDefs.push({id: "", label: ""});
  renderResetGroups();
  recordEdit();
});
$("reset-group-body").addEventListener("input", event => {
  const {target} = event;
  if (!(target instanceof HTMLInputElement)) return;
  const index = rowIndex(target);
  const field = target.dataset.field;
  if (index === null || (field !== "id" && field !== "label")) return;
  const group = project.resetGroupDefs[index];
  if (!group) return;
  const previous = group.id;
  group[field] = target.value;
  if (field === "id" && previous) {
    for (const row of project.registers) row.resetGroups = row.resetGroups.map(id => id === previous ? target.value : id);
  }
  renderTable();
  recordEdit();
});
$("reset-group-body").addEventListener("click", event => {
  const {target} = event;
  if (!(target instanceof HTMLButtonElement) || !Object.hasOwn(target.dataset, "deleteResetGroup")) return;
  const index = rowIndex(target);
  if (index === null) return;
  const group = project.resetGroupDefs[index];
  if (!group) return;
  if (project.registers.some(row => row.resetGroups.includes(group.id))) {
    message("所属レジスタのチェックを外してからグループを削除してください。", true);
    return;
  }
  if (!confirmDelete("部分初期化グループ", group.label.trim() || group.id)) return;
  project.resetGroupDefs.splice(index, 1);
  renderResetGroups();
  renderTable();
  recordEdit();
});

const groupValidationDialog = $("group-validation-add-dialog", HTMLDialogElement);
const groupValidationForm = $("group-validation-form", HTMLFormElement);
const groupValidationId = $("group-validation-id", HTMLInputElement);
const groupValidationLabel = $("group-validation-label", HTMLInputElement);
const groupValidationError = $("group-validation-error");

groupValidationId.addEventListener("input", () => showTypePreview(groupValidationId, "_after_t"));
$("add-group-validation").addEventListener("click", () => {
  groupValidationForm.reset();
  showTypePreview(groupValidationId, "_after_t");
  groupValidationError.hidden = true;
  groupValidationDialog.showModal();
});
groupValidationForm.addEventListener("submit", event => {
  event.preventDefault();
  const id = groupValidationId.value.trim(), label = groupValidationLabel.value.trim();
  const error = !isGroupValidationId(id) || !label ? "有効なグループIDと表示名を入力してください。" :
    project.groupValidationDefs.some(group => group.id === id) ? "グループIDが重複しています。" : "";
  groupValidationError.textContent = error;
  groupValidationError.hidden = !error;
  if (error) return;
  project.groupValidationDefs.push({id, label});
  groupValidationDialog.close();
  renderGroupValidationDefs();
  renderTable();
  recordEdit();
});
$("group-validation-body").addEventListener("input", ({target}) => {
  if (!(target instanceof HTMLInputElement)) return;
  const index = rowIndex(target);
  if (index === null) return;
  project.groupValidationDefs[index].label = target.value;
  renderTable();
  recordEdit();
});
$("group-validation-body").addEventListener("click", ({target}) => {
  if (!(target instanceof HTMLButtonElement) || target.disabled) return;
  const index = rowIndex(target);
  if (index === null) return;
  const group = project.groupValidationDefs[index];
  if (!confirmDelete("グループ検証", group.label.trim() || group.id)) return;
  project.groupValidationDefs.splice(index, 1);
  renderGroupValidationDefs();
  renderTable();
  recordEdit();
});

$("open-ai-guide").addEventListener("click", () => $("ai-guide", HTMLDialogElement).showModal());
$("open-license").addEventListener("click", () => $("license-dialog", HTMLDialogElement).showModal());
$("readme-panel").addEventListener("click", event => {
  if (!(event.target instanceof Element)) return;
  const href = event.target.closest("a")?.getAttribute("href");
  if (href === "#register-tab") {
    event.preventDefault();
    showEditorTab("register");
    $("register-tab").focus();
  } else if (href === "#license-dialog") {
    event.preventDefault();
    $("license-dialog", HTMLDialogElement).showModal();
  }
});
document.querySelectorAll("[data-close]").forEach(button => {
  button.addEventListener("click", () => button.closest("dialog")?.close());
});
initializeHtmlSave();
if (location.hash === "#dictionary") showEditorTab("dictionary");
void document.fonts.ready.then(fitRegisterTextColumns);

const registerDragThreshold = 6;
let registerDrag: {
  pointerId: number;
  startX: number;
  startScroll: number;
  input: HTMLInputElement | null;
  active: boolean;
} | null = null;
let suppressRegisterDragClick = false;

registerScroll.addEventListener("pointerdown", event => {
  if (event.pointerType !== "mouse" || event.button !== 0 || !event.isPrimary) return;
  suppressRegisterDragClick = false;
  const {target} = event;
  if (!(target instanceof Element) || !registerTable.contains(target) || registerScroll.scrollWidth <= registerScroll.clientWidth) return;
  // Keep the browser's dropdown and Shift-assisted text selection gestures.
  if (event.shiftKey || target.closest("select")) return;
  const input = target.closest<HTMLInputElement>("input:not([type=checkbox])");
  registerDrag = {pointerId: event.pointerId, startX: event.clientX, startScroll: registerScroll.scrollLeft, input, active: false};
});

function endRegisterDrag(event: PointerEvent) {
  if (registerDrag?.pointerId !== event.pointerId) return;
  registerDrag = null;
  registerScroll.removeAttribute("data-drag-scrolling");
}

window.addEventListener("pointermove", event => {
  const drag = registerDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  if (!(event.buttons & 1)) {
    endRegisterDrag(event);
    return;
  }
  const offset = event.clientX - drag.startX;
  if (!drag.active) {
    if (Math.abs(offset) < registerDragThreshold) return;
    drag.active = true;
    suppressRegisterDragClick = true;
    registerScroll.setPointerCapture(event.pointerId);
    registerScroll.setAttribute("data-drag-scrolling", "");
    if (drag.input === document.activeElement) drag.input?.blur();
    const selection = document.getSelection();
    if (selection?.anchorNode && registerTable.contains(selection.anchorNode)) selection.removeAllRanges();
  }
  event.preventDefault();
  registerScroll.scrollLeft = drag.startScroll - offset;
});

window.addEventListener("pointerup", endRegisterDrag);
window.addEventListener("pointercancel", endRegisterDrag);
registerScroll.addEventListener("lostpointercapture", endRegisterDrag);
for (const name of ["selectstart", "dragstart"]) {
  registerTable.addEventListener(name, event => {
    if (registerDrag) event.preventDefault();
  });
}
registerScroll.addEventListener("click", event => {
  if (!suppressRegisterDragClick || event.detail === 0) return;
  suppressRegisterDragClick = false;
  event.preventDefault();
  event.stopImmediatePropagation();
}, {capture: true});

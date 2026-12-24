// BARR-C 1.2.a. This pass only consumes the generator's C templates: ASCII,
// spaced binary operators, no user-supplied C.
const C_LINE_WIDTH = 80;
const C_CONTINUATION = "    ";

function wrapCWords(words: string[], prefix: string, suffix = "", continuation = prefix): string[] {
  const rows: string[] = [];
  let row = prefix;
  for (const word of words) {
    if (row !== prefix && row.length + 1 + word.length + suffix.length > C_LINE_WIDTH) {
      rows.push(row);
      prefix = continuation;
      row = continuation;
    }
    row += (row === prefix ? "" : " ") + word;
  }
  rows.push(row + suffix);
  return rows;
}

// Break the outer expression first. Only the operator groups used in the
// templates are needed. A leading unary operator or cast stays with its operand.
const C_BINARY_GROUPS = [
  ["="], ["?", ":"], ["||"], ["&&"], ["|"], ["^"], ["&"],
  ["<<", ">>"], ["+", "-"], ["*", "/", "%"]
];
// For "if (test(...) != 0)" try the arguments before moving the comparison.
const C_CALL_RANK = C_BINARY_GROUPS.length;

function cBreaks(code: string): number[] {
  // Keep each loop clause together before wrapping its own expressions.
  if (code.startsWith("for (") && code.endsWith(")")) {
    return Array.from(code.matchAll(/;/g), m => m.index! + 1);
  }
  type Choice = {depth: number; rank: number; cuts: number[]};
  const stack: (Choice | undefined)[] = [];
  let best: Choice | undefined;
  function offer(rank: number, pos: number, group = false): Choice | undefined {
    const depth = stack.length;
    if (!best || depth < best.depth || (depth === best.depth && rank < best.rank)) {
      best = {depth, rank, cuts: [pos]};
      return best;
    }
    if (group && depth === best.depth && rank === best.rank) best.cuts.push(pos);
  }

  for (const m of code.matchAll(/\b\w+ ?\(|[()[\],]|(?<= )(?:==|!=|<=|>=|<<|>>|&&|\|\||[=?:|^&<>+*/%-])(?= )/g)) {
    const token = m[0], pos = m.index!;
    if (token.endsWith("(") || token === "[") {
      // A call, prototype or definition keeps '(' on its first line. Do not split a cast,
      // a control keyword or an empty argument list.
      let args: Choice | undefined;
      if (token === "[") {
        if (pos + 1 < code.length && code[pos + 1] !== "]") offer(C_CALL_RANK + 2, pos + 1);
      } else if (token !== "(" && !/^(?:if|while|switch|for|sizeof|return) ?\($/.test(token) && pos + token.length < code.length
          && code[pos + token.length] !== ")") {
        args = offer(C_CALL_RANK, pos + token.length);
      }
      stack.push(args);
    } else if (token === ")" || token === "]") {
      stack.pop();
    } else if (token === ",") {
      stack.at(-1)?.cuts.push(pos + 1);
    } else {
      // A pointer declarator belongs to its return type, not a product.
      if (token === "*" && /^(?:static )?(?:const )?(?:\w+_t|char|void) $/.test(code.slice(0, pos))) continue;
      const rank = C_BINARY_GROUPS.findIndex(group => group.includes(token));
      offer(rank < 0 ? C_CALL_RANK + 1 : rank, pos, true);
    }
  }
  return best?.cuts ?? [];
}

function wrapCExpression(line: string): string[] {
  if (line.length <= C_LINE_WIDTH) return [line];
  const code = line.trimStart();
  const indent = line.slice(0, line.length - code.length);
  const cuts = cBreaks(code);
  if (!cuts.length) return [line];
  const rows: string[] = [];
  let start = 0;
  for (const end of [...cuts, code.length]) {
    const part = code.slice(start, end).trim();
    const sameLevel = code.startsWith("= ") && /^[+*/%-] /.test(part);
    if (part) rows.push(...wrapCExpression(indent + (start && !sameLevel ? C_CONTINUATION : "") + part));
    start = end;
  }
  return rows;
}

function wrapGeneratedCLine(line: string): string[] {
  if (line.length <= C_LINE_WIDTH) return [line];
  const indent = line.match(/^ */)![0];
  const text = line.slice(indent.length);
  // A trailing comment identifies the whole row, including every byte of a
  // field. Move it before the row rather than leaving it on the last chunk.
  const trailing = text.match(/^(.*?)\s*\/\* (.*?) \*\/$/);
  if (trailing) {
    const rows = wrapCWords(trailing[2].split(" "), indent + "/* ", " */", indent + " * ");
    if (trailing[1]) rows.push(...wrapGeneratedCLine(indent + trailing[1]));
    return rows;
  }
  if (text.startsWith("* ") && text.endsWith(" */")) {
    return wrapCWords(text.slice(2, -3).split(" "), indent + "* ", " */");
  }
  if (/^(?:0x|\d|-)\S*,/.test(text) && text.endsWith(",")) {
    return wrapCWords(text.split(" "), indent);
  }
  if (/^(?:#|\/\*)/.test(text) || /["']|\/\*/.test(text)) return [line];
  return wrapCExpression(line);
}

// BARR-C 3.2.a/b. Match complete declarations in the generated dialect only.
// Pointer qualifiers belong to the type; array dimensions belong to the name.
const C_DECLARATION_HEAD = /^( *)((?:(?:static|extern|const|volatile) )*(?:(?:struct|union|enum) [A-Za-z_]\w*|[A-Za-z_]\w*_t|(?:(?:unsigned|signed) )?(?:char|short|int|long|float|double|void))(?: \*(?: const)?)?) +([A-Za-z_]\w*(?:\[[^\];]*\])*)/;
const C_DECLARATION = new RegExp(C_DECLARATION_HEAD.source + "(?: += +([^;]+))?;$");

function alignCDeclarations(lines: string[]) {
  const group: {type: string; name: string; value?: string}[] = [];
  let indent = "", typeWidth = 0, plainWidth = 0, initWidth = 0, valueWidth = 0;
  let comment = false, continued = false;
  function flush(end: number) {
    if (group.length >= 2) {
      let index = end - group.length;
      for (const {type, name, value} of group) {
        const field = value ? name.padEnd(initWidth) + " = " + value : name;
        lines[index++] = indent + type.padEnd(typeWidth) + " " + field + ";";
      }
    }
    group.length = 0;
    typeWidth = plainWidth = initWidth = valueWidth = 0;
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes("/*")) comment = true;
    const match = !comment && !continued && C_DECLARATION.exec(line);
    if (line.includes("*/")) comment = false;
    continued = line.endsWith("\\");
    if (!match) {
      flush(i);
      continue;
    }
    const [, spaces, type, name, value] = match;
    // Only initialized rows contribute to the '=' column. Recheck the widest
    // previous row too, since a new type or name can shift that row right.
    const plain = value ? 0 : name.length;
    const init = value ? name.length : 0;
    const rhs = value ? 3 + value.length : 0;  // " = " and initializer
    const width = spaces.length + Math.max(typeWidth, type.length) + 1
      + Math.max(plainWidth, plain, Math.max(initWidth, init) + Math.max(valueWidth, rhs)) + 1;
    if (indent !== spaces || width > C_LINE_WIDTH) flush(i);
    indent = spaces;
    typeWidth = Math.max(typeWidth, type.length);
    plainWidth = Math.max(plainWidth, plain);
    initWidth = Math.max(initWidth, init);
    valueWidth = Math.max(valueWidth, rhs);
    group.push({type, name, value});
  }
  flush(lines.length);
}

// 3.3.b. The templates use standalone braces and a column-one function body.
// Remember which blocks belong to a control statement, including wrapped tests.
function spaceGeneratedBlocks(lines: string[]): string[] {
  const output: string[] = [], comments: string[] = [];
  const blocks: boolean[] = [];
  let previous: "start" | "declaration" | "control" | "other" = "start";
  let blank = false, declaring = false, control = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], text = line.trimStart();
    if (text.startsWith("/*")) {
      // Delay the comment so a separator goes before it, never after it.
      const dest = blocks.length ? comments : output;
      dest.push(line);
      while (!lines[i].includes("*/") && i + 1 < lines.length) dest.push(lines[++i]);
      continue;
    }
    if (!blocks.length) {
      if (line === "{" && lines[i - 1]?.endsWith(")")) {
        blocks.push(false);
        previous = "start";
      }
      if (text || output.at(-1) !== "") output.push(line);
      if (text.startsWith("#")) {
        while (lines[i].endsWith("\\") && i + 1 < lines.length) output.push(lines[++i]);
      }
      continue;
    }
    if (!text) {
      blank = true;
      continue;
    }
    const chain = /^else\b/.test(text);
    const starts = /^(?:if|switch|while|for) \(/.test(text);
    const declaration = declaring || C_DECLARATION_HEAD.test(line);
    if (previous !== "start" && text !== "}" && !chain &&
        (blank || starts || previous === "control" || (previous === "declaration" && !declaration))) {
      output.push("");
    }
    output.push(...comments, line);
    comments.length = 0;
    blank = false;
    if (starts || chain) control = true;
    if (declaration) {
      declaring = !/;(?:\s*\/\*.*\*\/)?$/.test(text);
      previous = "declaration";
    } else if (text === "{") {
      blocks.push(control);
      control = false;
      previous = "start";
    } else if (text === "}") {
      previous = blocks.pop() ? "control" : "other";
    } else {
      previous = /^(?:case\b.*|default):$/.test(text) ? "start" : "other";
    }
  }
  return output;
}

// BARR-C 3.1.b / 3.2.c. Only the generator's single-statement lvalues are
// eligible. A type before the name, a wrapped RHS or a comment ends the run.
const C_ASSIGNMENT = /^( *)(\**[A-Za-z_]\w*(?:(?:\.|->)\w+|\[[^;=]+\])*) *(<<=|>>=|[+*/%&|^-]?=)(?!=) *(\S[^;]*;)$/;

function formatGeneratedC(source: string): string {
  const lines = source.split("\n");
  const output: string[] = [];
  const pending: {left: string; right: string}[] = [];
  let indent = "", column = 0, tail = 0;
  let inComment = false;
  function flushAssignments() {
    for (const row of pending) output.push(row.left.padEnd(column) + row.right);
    pending.length = 0;
    column = tail = 0;
  }
  for (let i = 0; i < lines.length; i++) {
    let first = lines[i];
    const assignment = !inComment && !first.includes("/*") && C_ASSIGNMENT.exec(first);
    if (assignment) {
      const [, spaces, name, op, rhs] = assignment;
      const left = spaces + name, right = op + " " + rhs;
      // A longer lvalue can also push an earlier line past column 80.
      if (spaces !== indent || Math.max(column, left.length + 1) + Math.max(tail, right.length) > C_LINE_WIDTH) {
        flushAssignments();
      }
      first = left + " " + right;
      if (first.length <= C_LINE_WIDTH) {
        indent = spaces;
        column = Math.max(column, left.length + 1);
        tail = Math.max(tail, right.length);
        pending.push({left, right});
        continue;
      }
    }
    flushAssignments();
    if (first.includes("/*")) inComment = true;
    if (first.includes("*/")) inComment = false;
    // Preserve every physical line of continued macros, including MODBUS_USED_*.
    if (/^\s*#/.test(first) && first.endsWith("\\")) {
      while (i + 1 < lines.length && lines[i].endsWith("\\")) output.push(lines[i++]);
      output.push(lines[i]);
      continue;
    }
    // Reconsider previously split argument lists and conditions as a unit.
    let end = i;
    let depth = 0;
    for (;;) {
      const line = lines[end];
      if (/["'#]|\/\*|\*\//.test(line)) break;
      depth += (line.match(/\(/g)?.length ?? 0) - (line.match(/\)/g)?.length ?? 0);
      if (end + 1 >= lines.length || (depth <= 0 && !/ (?:[+/&|]|&&|\|\|)$/.test(line))) break;
      end++;
    }
    let joined = first;
    for (; i < end; i++) joined += (joined.endsWith("(") ? "" : " ") + lines[i + 1].trimStart();
    // 3.1.j: only generated definitions have a typed signature followed by a
    // column-one opening brace. Add the space before measuring the line.
    if (!inComment && lines[i + 1] === "{") {
      joined = joined.replace(/^((?:[A-Za-z_]\w* )+(?:\* )?[A-Za-z_]\w*) *\(([\w*, ]*)\)$/, "$1 ($2)");
    }
    output.push(...wrapGeneratedCLine(joined));
  }
  flushAssignments();
  alignCDeclarations(output);
  return spaceGeneratedBlocks(output).join("\n");
}

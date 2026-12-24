// 4.3.b. Assemble the generator's C fragments before line wrapping. Top-level
// braces are in column one; indented braces belong to the current definition.
const SLAVE_FEATURES = [
  ["map", "Register map and storage"],
  ["enums", "Enumeration conversions"],
  ["update_notify", "Update notifications"],
  ["write_guard", "Write guards"],
  ["access", "Register access"],
  ["nvm", "Nonvolatile storage"],
  ["parser", "Protocol parser"]
];

type SlaveFunction = {feature: string; name: string; signature: string; text: string};
type SlaveParts = {
  includes: Set<string>;
  types: string[];
  data: string[];
  declarations: Map<string, string>;
  functions: SlaveFunction[];
};

function collectSlaveParts(parts: SlaveParts, feature: string, source: string) {
  const lines = source.split("\n");
  let i = 0;
  const comments: string[] = [];
  function takeUntil(done: (line: string) => boolean) {
    const start = i;
    while (i < lines.length) {
      if (done(lines[i++])) return lines.slice(start, i).join("\n");
    }
    throw Error("Unterminated slave C fragment in " + feature + ": " + lines[start]);
  }
  function withComments(block: string) {
    return [...comments.splice(0), block].join("\n");
  }
  while (i < lines.length) {
    const first = lines[i];
    if (!first.trim()) {
      i++;
    } else if (first.startsWith("#include ")) {
      parts.includes.add(first);
      i++;
    } else if (first.startsWith("/*")) {
      comments.push(takeUntil(line => line.includes("*/")));
    } else if (first.startsWith("#define ")) {
      parts.types.push(withComments(takeUntil(line =>
        !line.endsWith("\\") && !lines[i]?.startsWith("#define "))));
    } else if (/^(?:typedef |struct )/.test(first)) {
      parts.types.push(withComments(takeUntil(line => /^\S.*;$/.test(line))));
    } else {
      const fn = /^(?:static )?(?:const )?\w+ (?:\* )?(\w+)\(/.exec(first);
      if (fn) {
        const name = fn[1];
        const signature = takeUntil(line => /\);?$/.test(line));
        if (signature.endsWith(";")) {
          if (!signature.startsWith("static ") || parts.declarations.has(name)) {
            throw Error("Unexpected slave C prototype: " + name);
          }
          parts.declarations.set(name, withComments(signature));
        } else {
          if (lines[i] !== "{") throw Error("Missing slave C function body: " + name);
          const text = withComments(signature + "\n" + takeUntil(line => line === "}"));
          parts.functions.push({feature, name, signature, text});
        }
      } else if (first.startsWith("static ")) {
        // The enum lookup table has an anonymous struct before its initializer.
        parts.data.push(withComments(takeUntil(line => /^\S.*;$/.test(line))));
      } else {
        throw Error("Unexpected slave C fragment in " + feature + ": " + first);
      }
    }
  }
  if (comments.length) throw Error("Unattached slave C comment in " + feature);
}

function slaveDefinitions(functions: SlaveFunction[]): string[] {
  const result: string[] = [];
  let previous = "";
  for (const {feature, text} of functions) {
    if (feature !== previous) result.push("/* --- " + feature + " --- */");
    result.push(text);
    previous = feature;
  }
  return result;
}

function assembleSlave(files: GeneratedFiles): void {
  const parts: SlaveParts = {includes: new Set(), types: [], data: [], declarations: new Map(), functions: []};
  for (const [key, title] of SLAVE_FEATURES) {
    const name = key === "parser" ? "modbus_parser.c" : "modbus_reg_" + key + "_slave.c";
    if (!Object.hasOwn(files, name)) continue;
    collectSlaveParts(parts, title, files[name]);
    delete files[name];
  }
  if (Object.keys(files).some(name => name.endsWith(".c"))) throw Error("Unassigned slave C source");

  const prototypes: string[] = [];
  const external: SlaveFunction[] = [], internal: SlaveFunction[] = [];
  for (const fn of parts.functions) {
    const declaration = parts.declarations.get(fn.name);
    if (fn.signature.startsWith("static ")) {
      prototypes.push(declaration ?? fn.signature + ";");
      parts.declarations.delete(fn.name);
      internal.push(fn);
    } else {
      if (declaration) throw Error("Missing static on internal function definition: " + fn.name);
      external.push(fn);
    }
  }
  if (parts.declarations.size) throw Error("Missing internal function definition");

  const sectionsText = [
    parts.types.length ? "/* === Types, constants and macros === */" : "", ...parts.types,
    parts.data.length ? "/* === Static data === */" : "", ...parts.data,
    prototypes.length ? "/* === Internal function prototypes === */" : "", prototypes.join("\n"),
    external.length ? "/* === Public function definitions === */" : "", ...slaveDefinitions(external),
    internal.length ? "/* === Internal function definitions === */" : "", ...slaveDefinitions(internal)
  ].filter(Boolean).join("\n\n");
  const includes = usedSlaveIncludes([...parts.includes], sectionsText);
  files["modbus_slave.c"] = ["/* === Includes === */", ...includes, "", sectionsText, ""].join("\n");
}

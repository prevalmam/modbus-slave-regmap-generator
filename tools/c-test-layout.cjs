"use strict";

// The adapters execute declarations with JS bindings. Strip only alignment
// before a declared name or its initializer. Layout tests use the raw output.
function withoutDeclarationPadding(source) {
  const declaration = /^( *(?:static )?(?:const )?(?:\w+_t|char|struct \w+)(?: \*(?: const)?)?) +(\w+(?:\[[^\]\n]*\])*)( += |(?=;))/gm;
  return source.replace(declaration, (_, type, name, init) => type + " " + name + (init ? " = " : ""));
}

// Preserve statement boundaries, directives and block structure.
function joinCExpressions(source) {
  return withoutDeclarationPadding(source)
    .replace(/([(\[])\n[ \t]*/g, "$1")
    .replace(/,\n[ \t]*/g, ", ")
    .replace(/[ \t]*\n[ \t]*(?=(?:[=+*/%&|^<>?:-]|&&|\|\||!=|==|<=|>=|<<|>>) )/g, " ");
}

// Only a definition has the 3.1.j space and a block with column-one braces.
function definitionBody(source, name) {
  const match = new RegExp("\\b" + name + " \\([^;{}]*\\)\\n\\{\\n([\\s\\S]*?)^\\}", "m").exec(source);
  if (!match) throw Error("Missing emitted C function: " + name);
  return match[1];
}

// A feature can have definitions on both sides of the public/internal boundary.
function featureDefinitions(source, feature) {
  const parts = source.split("/* --- " + feature + " --- */").slice(1);
  if (!parts.length) throw Error("Missing emitted feature: " + feature);
  return parts.map(part => part.split(/^\/\* (?:---|===) /m)[0]).join("\n");
}

// JS adapters bind pointer parameters and locals to plain JS variables.
// Preserve member names, including register IDs that already start with p_.
function mockBindings(source) {
  return source.replace(/(?<!\.|->)\bpp?_(?=\w)/g, "");
}

module.exports = {featureDefinitions, joinCExpressions, definitionBody, withoutDeclarationPadding, mockBindings};

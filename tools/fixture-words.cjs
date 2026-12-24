"use strict";
// Extra vocabulary for synthetic definitions. Keep the shipped sample independent.
const vocabulary = `active bus choice dword dwords empty field0 field1 flag flags16 flags32 h last local bounded probe example label fresh samples gap area largest middle
  mixed my only other plain prefix public reading real reals request0 request1 sample saved spare t text
  third top v wide word words more floats gain bias long unaligned`.split(/\s+/);
for (let i = 0; i < 32; ++i) vocabulary.push("b" + i, "flag" + i);
function fixtureWords(words = vocabulary) {
  return words.map(word => ({word, variants: [], fullName: word, japanese: "試験用", kind: "試験語"}));
}
function fixtureProject(project) {
  return {...project, userDictionary: [...(project.userDictionary ?? []), ...fixtureWords()]};
}
module.exports = {fixtureWords, fixtureProject};

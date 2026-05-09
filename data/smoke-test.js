// Smoke test for the gazetteer + GEDCOM parser. Run with node.
const fs = require('fs');
const path = require('path');

global.window = {};

const gazCode = fs.readFileSync(path.join(__dirname, 'gazetteer.js'), 'utf8');
const gedCode = fs.readFileSync(path.join(__dirname, 'gedcom-module.js'), 'utf8');
eval(gazCode);
eval(gedCode);

const gedText = fs.readFileSync(path.join(__dirname, '..', 'sample-family.ged'), 'utf8');
const parsed = window.parseGedcom(gedText);
const result = window.buildPeopleAndFlows(parsed);

console.log('== GEDCOM smoke test ==');
console.log('Parsed individuals:', parsed.individuals.length);
console.log('Parsed families:   ', parsed.families.length);
console.log('People placed:     ', result.people.length, '/', parsed.individuals.length);
console.log('Flows generated:   ', result.flows.length);
console.log('Unmatched places:  ', Object.keys(result.unmatchedPlaces).length);
if (Object.keys(result.unmatchedPlaces).length) {
  console.log('  Unmatched list:', result.unmatchedPlaces);
}
console.log('');
console.log('-- Placements --');
for (const p of result.people) {
  const lat = p.location.lat.toFixed(2);
  const lon = p.location.lon.toFixed(2);
  console.log(`  ${p.name.padEnd(22)} (${p.time.start}-${p.time.end})  @ ${lat},${lon}`);
}
console.log('');
console.log('-- Migration arcs --');
for (const f of result.flows) {
  console.log(`  ${f.personName.padEnd(22)} ${f.from.label}  →  ${f.to.label}  (${f.time.start}-${f.time.end})`);
}

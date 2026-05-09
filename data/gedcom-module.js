// =============================================================================
// GEDCOM parser + PlaceResolver + registration hooks for the SimulationKernel
// Exposes:
//   window.parseGedcom(text) -> { individuals, families, warnings }
//   window.PlaceResolver.resolve(placeString) -> { lat, lon, matched, key } | null
//   window.buildPeopleAndFlows(parsed) -> { people, flows, unmatchedPlaces }
// =============================================================================

(function(){

// -----------------------------------------------------------------------------
// Low-level tokenizer: each line is "<level> [@xref@] <tag> [value]"
// -----------------------------------------------------------------------------
function tokenizeGedcom(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const m = raw.match(/^(\d+)\s+(?:(@[^@]+@)\s+)?([A-Z_]+)(?:\s(.*))?$/);
    if (!m) continue;
    out.push({ level: parseInt(m[1]), xref: m[2] || null, tag: m[3], value: (m[4] || '').trim() });
  }
  return out;
}

// -----------------------------------------------------------------------------
// Build a tree of nodes from the flat token list.
// Each record is { level, xref, tag, value, children: [...] }
// Returns an array of top-level (level 0) records.
// -----------------------------------------------------------------------------
function buildTree(tokens) {
  const roots = [];
  const stack = [];   // stack[i] = current node at level i
  for (const t of tokens) {
    const node = { ...t, children: [] };
    if (t.level === 0) {
      roots.push(node);
      stack.length = 0;
      stack[0] = node;
    } else {
      const parent = stack[t.level - 1];
      if (!parent) continue; // malformed
      parent.children.push(node);
      stack[t.level] = node;
      stack.length = t.level + 1;
    }
  }
  return roots;
}

function findChild(node, tag) {
  return node.children.find(c => c.tag === tag);
}
function findAllChildren(node, tag) {
  return node.children.filter(c => c.tag === tag);
}

// -----------------------------------------------------------------------------
// Date parsing: extract a 4-digit year from common GEDCOM date formats.
// Handles BEF, AFT, ABT, CAL, EST, BET/AND, FROM/TO, plain "3 JAN 1842", "1842".
// -----------------------------------------------------------------------------
function parseGedcomYear(s) {
  if (!s) return null;
  // Match the first 4-digit run (with optional minus prefix)
  const m = s.match(/-?\d{3,4}/);
  if (!m) return null;
  const y = parseInt(m[0], 10);
  // Detect "BC" / "BCE" suffix
  if (/\b(BC|BCE)\b/i.test(s)) return -Math.abs(y);
  return y;
}

// -----------------------------------------------------------------------------
// Extract { year, place, coords } from a BIRT/DEAT/MARR/etc node.
// coords from `1 MAP / 2 LATI / 2 LONG` or legacy `_LATI` / `_LONG` tags.
// -----------------------------------------------------------------------------
function parseGedLat(s) {
  if (!s) return null;
  const m = s.match(/^\s*([NS])?\s*(-?[\d.]+)/i);
  if (!m) return null;
  const v = parseFloat(m[2]);
  return m[1] && m[1].toUpperCase() === 'S' ? -v : v;
}
function parseGedLon(s) {
  if (!s) return null;
  const m = s.match(/^\s*([EW])?\s*(-?[\d.]+)/i);
  if (!m) return null;
  const v = parseFloat(m[2]);
  return m[1] && m[1].toUpperCase() === 'W' ? -v : v;
}

function parseEventNode(node) {
  if (!node) return null;
  const dateNode = findChild(node, 'DATE');
  const placeNode = findChild(node, 'PLAC');
  const mapNode = findChild(node, 'MAP');
  const latNode = mapNode ? findChild(mapNode, 'LATI') : findChild(node, '_LATI');
  const lonNode = mapNode ? findChild(mapNode, 'LONG') : findChild(node, '_LONG');
  const year = dateNode ? parseGedcomYear(dateNode.value) : null;
  const place = placeNode ? placeNode.value : null;
  let lat = null, lon = null;
  if (latNode) lat = parseGedLat(latNode.value);
  if (lonNode) lon = parseGedLon(lonNode.value);
  if (year == null && !place && lat == null) return null;
  return { year, place, lat, lon };
}

// -----------------------------------------------------------------------------
// PlaceResolver — tries progressively shorter suffixes of the place string
// against the bundled gazetteer. Caches results.
// -----------------------------------------------------------------------------
const placeCache = new Map();
function resolvePlace(placeString) {
  if (!placeString) return null;
  if (placeCache.has(placeString)) return placeCache.get(placeString);
  const gaz = window.GAZETTEER || {};
  // Split on commas FIRST (preserve the GEDCOM city/state/country hierarchy),
  // then normalize each token individually.
  const rawTokens = String(placeString).split(',').map(s => window.normalizePlace(s)).filter(Boolean);
  const attempts = [];
  if (rawTokens.length > 1) {
    // Try each token alone — most specific first
    for (const t of rawTokens) attempts.push(t);
    // Then progressive 2-word suffixes (e.g. "springfield illinois")
    for (let i = 0; i + 1 < rawTokens.length; i++) {
      attempts.push(rawTokens[i] + ' ' + rawTokens[i+1]);
    }
    // Then the full joined string as a last resort
    attempts.push(rawTokens.join(' '));
  } else {
    const only = rawTokens[0] || '';
    attempts.push(only);
    const words = only.split(' ');
    if (words.length > 1) {
      attempts.push(words[words.length - 1]);
      attempts.push(words[0]);
    }
  }
  for (const a of attempts) {
    if (gaz[a]) {
      const [lat, lon] = gaz[a];
      const hit = { lat, lon, matched: true, key: a };
      placeCache.set(placeString, hit);
      return hit;
    }
  }
  placeCache.set(placeString, null);
  return null;
}

window.PlaceResolver = { resolve: resolvePlace };

// -----------------------------------------------------------------------------
// Top-level parser
// -----------------------------------------------------------------------------
function parseGedcom(text) {
  const roots = buildTree(tokenizeGedcom(text));
  const individuals = [];
  const families = [];
  const warnings = [];
  for (const r of roots) {
    if (r.tag === 'INDI' && r.xref) {
      const nameNode = findChild(r, 'NAME');
      const sexNode = findChild(r, 'SEX');
      const birt = parseEventNode(findChild(r, 'BIRT'));
      const deat = parseEventNode(findChild(r, 'DEAT'));
      const residences = findAllChildren(r, 'RESI').map(parseEventNode).filter(Boolean);
      const famcs = findAllChildren(r, 'FAMC').map(c => c.value); // child in these families
      const famss = findAllChildren(r, 'FAMS').map(c => c.value); // spouse in these families
      individuals.push({
        xref: r.xref,
        name: nameNode ? nameNode.value.replace(/\//g, '').trim() : '(unknown)',
        sex: sexNode ? sexNode.value.trim() : null,
        birth: birt,
        death: deat,
        residences,
        famcs, famss
      });
    } else if (r.tag === 'FAM' && r.xref) {
      const husb = findChild(r, 'HUSB');
      const wife = findChild(r, 'WIFE');
      const children = findAllChildren(r, 'CHIL').map(c => c.value);
      const marr = parseEventNode(findChild(r, 'MARR'));
      families.push({
        xref: r.xref,
        husb: husb ? husb.value : null,
        wife: wife ? wife.value : null,
        children, marriage: marr
      });
    }
  }
  return { individuals, families, warnings };
}
window.parseGedcom = parseGedcom;

// -----------------------------------------------------------------------------
// Transform parsed GEDCOM into kernel entities: people + flows (migration arcs).
// A flow is drawn from birth → death and between consecutive residences.
// -----------------------------------------------------------------------------
function coordsForEvent(ev) {
  if (!ev) return null;
  if (typeof ev.lat === 'number' && typeof ev.lon === 'number') {
    return { lat: ev.lat, lon: ev.lon, source: 'gedcom-map', place: ev.place || '' };
  }
  if (ev.place) {
    const r = resolvePlace(ev.place);
    if (r) return { lat: r.lat, lon: r.lon, source: 'gazetteer:' + r.key, place: ev.place };
  }
  return null;
}

function buildPeopleAndFlows(parsed) {
  const people = [];
  const flows = [];
  const unmatchedPlaces = new Map(); // place -> count

  const byXref = new Map();
  for (const ind of parsed.individuals) byXref.set(ind.xref, ind);

  const trackUnmatched = (ev) => {
    if (ev && ev.place && !(typeof ev.lat === 'number' && typeof ev.lon === 'number')) {
      if (!resolvePlace(ev.place)) {
        unmatchedPlaces.set(ev.place, (unmatchedPlaces.get(ev.place) || 0) + 1);
      }
    }
  };

  let flowId = 0;
  for (const ind of parsed.individuals) {
    const birthCoord = coordsForEvent(ind.birth);
    const deathCoord = coordsForEvent(ind.death);
    const resCoords = ind.residences.map(coordsForEvent);
    trackUnmatched(ind.birth); trackUnmatched(ind.death);
    for (const r of ind.residences) trackUnmatched(r);

    // Person entity — placed at birth by default, or residence, or death
    const anchor = birthCoord || resCoords.find(Boolean) || deathCoord;
    if (!anchor) continue; // nothing to place — skip quietly

    const startYear = (ind.birth && ind.birth.year != null) ? ind.birth.year :
                      (ind.death && ind.death.year != null) ? ind.death.year - 80 : null;
    const endYear = (ind.death && ind.death.year != null) ? ind.death.year :
                    (ind.birth && ind.birth.year != null) ? ind.birth.year + 80 : null;

    people.push({
      id: 'p' + ind.xref.replace(/@/g, ''),
      type: 'person',
      name: ind.name,
      sex: ind.sex,
      location: { lat: anchor.lat, lon: anchor.lon, h3: {} },
      time: { start: startYear, end: endYear },
      birth: ind.birth ? { year: ind.birth.year, place: ind.birth.place, coord: birthCoord } : null,
      death: ind.death ? { year: ind.death.year, place: ind.death.place, coord: deathCoord } : null,
      residences: ind.residences.map((r, i) => ({
        year: r.year, place: r.place, coord: resCoords[i]
      })),
      confidence: anchor.source.startsWith('gedcom-map') ? 0.95 : 0.6,
      source: 'gedcom'
    });

    // Build a life path: birth → residences (in order) → death
    const path = [];
    if (birthCoord) path.push({ year: ind.birth.year, lat: birthCoord.lat, lon: birthCoord.lon, label: 'birth · ' + (ind.birth.place || '') });
    for (let i = 0; i < resCoords.length; i++) {
      if (resCoords[i]) path.push({ year: ind.residences[i].year, lat: resCoords[i].lat, lon: resCoords[i].lon, label: 'residence · ' + (ind.residences[i].place || '') });
    }
    if (deathCoord) path.push({ year: ind.death.year, lat: deathCoord.lat, lon: deathCoord.lon, label: 'death · ' + (ind.death.place || '') });

    // Emit a flow for each consecutive segment that actually moves
    for (let i = 0; i + 1 < path.length; i++) {
      const a = path[i], b = path[i+1];
      if (Math.abs(a.lat - b.lat) < 0.01 && Math.abs(a.lon - b.lon) < 0.01) continue;
      flows.push({
        id: 'f' + (flowId++),
        type: 'flow',
        subtype: 'migration',
        personId: 'p' + ind.xref.replace(/@/g, ''),
        personName: ind.name,
        from: { lat: a.lat, lon: a.lon, year: a.year, label: a.label },
        to:   { lat: b.lat, lon: b.lon, year: b.year, label: b.label },
        time: {
          start: a.year != null ? a.year : (b.year != null ? b.year : null),
          end:   b.year != null ? b.year : (a.year != null ? a.year : null)
        },
        confidence: 0.6
      });
    }
  }

  return { people, flows, unmatchedPlaces: Object.fromEntries(unmatchedPlaces) };
}
window.buildPeopleAndFlows = buildPeopleAndFlows;

})();

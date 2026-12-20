#!/usr/bin/env node
/**
 * build-menifee-geography.cjs: build the zone data for the organizing map
 * prototype (prototype/menifee-map.html) from locally downloaded files,
 * driven by the layer catalog in data/map-layers.json (ADR-0031).
 *
 * NOTHING in this script fetches from the network. David downloads the
 * inputs (see data/bulk/geography/README.md and `--list`) and drops them in
 * place. CSV-only phase (Rule 3) and the URL rule (Rule 13) both hold.
 *
 * The catalog declares three kinds of thing:
 *   geographies  boundary + zone polygons (place, tracts, ZCTAs, precincts)
 *   layers       statistics joined onto a geography by id (ACS, CalEnviroScreen,
 *                precinct registration, ...) plus two built-in aggregators
 *                (FEC individual contributions by ZIP; Cal-Access, planned)
 *   overlays     polygons or points drawn on top of any view (council
 *                districts, fire zones, mobile home parks, ...)
 *
 * Every input is optional. The script reports what it found, builds what it
 * can, and lists what is still missing.
 *
 * Outputs:
 *   data/derived/menifee-geography.json
 *   prototype/menifee-map.html  (JSON inlined between the MENIFEE-DATA markers)
 *
 * Usage:
 *   node scripts/build-menifee-geography.cjs --list        # what the catalog expects, and what is on disk
 *   node scripts/build-menifee-geography.cjs --dry-run     # full report, write nothing
 *   node scripts/build-menifee-geography.cjs               # build + inline
 *   node scripts/build-menifee-geography.cjs --skip-fec
 *   node scripts/build-menifee-geography.cjs --bulk-dir X --html Y --out Z --fec-dir W
 *   node scripts/build-menifee-geography.cjs --ids tract2020=06065042710,06065042712
 */

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function flag(name, dflt) {
  const i = args.indexOf(name);
  if (i === -1) return dflt;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const LIST = args.includes('--list');
const DRY = args.includes('--dry-run');
const SKIP_FEC = args.includes('--skip-fec');
const BULK_DIR = path.resolve(ROOT, String(flag('--bulk-dir', 'data/bulk/geography')));
const HTML_PATH = path.resolve(ROOT, String(flag('--html', 'prototype/menifee-map.html')));
const OUT_PATH = path.resolve(ROOT, String(flag('--out', 'data/derived/menifee-geography.json')));
const FEC_DIR = flag('--fec-dir', null);
const CATALOG_PATH = path.resolve(ROOT, String(flag('--catalog', 'data/map-layers.json')));
const CATALOG = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf-8'));
const PILOT = CATALOG.pilot;

// --ids geo=id1,id2;geo2=id3  forces zones into a geography regardless of selection
const FORCE_IDS = {};
for (const part of String(flag('--ids', '')).split(';').filter(Boolean)) {
  const [g, ids] = part.split('=');
  if (g && ids) FORCE_IDS[g.trim()] = ids.split(',').map(s => s.trim()).filter(Boolean);
}

const report = { found: [], missing: [], warnings: [] };
function note(kind, msg) { report[kind].push(msg); }

// ---------- file helpers ----------
function existsIn(file) { return fs.existsSync(path.join(BULK_DIR, file)); }
function readIfExists(file) {
  const p = path.join(BULK_DIR, file);
  if (!fs.existsSync(p)) { note('missing', file); return null; }
  note('found', file);
  return fs.readFileSync(p, 'utf-8');
}
function readJsonIfExists(file) {
  const raw = readIfExists(file);
  if (raw === null) return null;
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch (e) { note('warnings', `${file}: not valid JSON (${e.message})`); return null; }
}
function firstExisting(bases) {
  for (const b of bases) if (existsIn(b)) return b;
  return null;
}
function featuresOf(fc) { return fc ? (fc.type === 'FeatureCollection' ? fc.features || [] : [fc]) : []; }
function featureProp(f, keys) {
  const p = f.properties || {};
  for (const k of keys || []) if (p[k] !== undefined && p[k] !== null && p[k] !== '') return String(p[k]);
  return null;
}

// ---------- geometry helpers (no deps) ----------
function ringArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i]; const [x2, y2] = ring[(i + 1) % n];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}
function ringCentroid(ring) {
  let cx = 0, cy = 0;
  const a = ringArea(ring);
  if (Math.abs(a) < 1e-12) {
    const n = ring.length;
    return [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n];
  }
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i]; const [x2, y2] = ring[(i + 1) % n];
    const f = x1 * y2 - x2 * y1;
    cx += (x1 + x2) * f; cy += (y1 + y2) * f;
  }
  return [cx / (6 * a), cy / (6 * a)];
}
function polygons(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates];
  if (geom.type === 'MultiPolygon') return geom.coordinates;
  return [];
}
function centroid(geom) {
  let best = null, bestA = -1;
  for (const poly of polygons(geom)) {
    const a = Math.abs(ringArea(poly[0]));
    if (a > bestA) { bestA = a; best = poly[0]; }
  }
  return best ? ringCentroid(best) : null;
}
function pointInRing(pt, ring) {
  const [x, y] = pt; let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
    const hit = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}
function pointInGeom(pt, geom) {
  for (const poly of polygons(geom)) {
    if (!pointInRing(pt, poly[0])) continue;
    let inHole = false;
    for (let h = 1; h < poly.length; h++) if (pointInRing(pt, poly[h])) { inHole = true; break; }
    if (!inHole) return true;
  }
  return false;
}
// Grid-sample estimate of the share of a zone inside the place. Display only.
function shareInside(geom, placeGeom) {
  if (!placeGeom) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const poly of polygons(geom)) for (const [x, y] of poly[0]) {
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const N = 24; let inGeom = 0, inBoth = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const pt = [minX + (maxX - minX) * (i + 0.5) / N, minY + (maxY - minY) * (j + 0.5) / N];
    if (!pointInGeom(pt, geom)) continue;
    inGeom++;
    if (pointInGeom(pt, placeGeom)) inBoth++;
  }
  return inGeom ? inBoth / inGeom : null;
}

// ---------- tabular parsing ----------
function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
function toNumber(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === '' || s === '-' || s === 'N' || s === 'NA' || s === '(X)' || /^\*+$/.test(s)) return null;
  const n = Number(s.replace(/[,$%+]/g, ''));
  if (!isFinite(n)) return null;
  if (n <= -222222222) return null; // Census sentinel values for suppressed/unavailable
  return n;
}
/** Read a .json (Census API array-of-arrays) or .csv file into {header, rows}. */
function readTable(base) {
  const file = firstExisting([`${base}.json`, `${base}.csv`]);
  if (!file) { note('missing', `${base}.json (or .csv)`); return null; }
  const raw = readIfExists(file);
  let rows;
  if (file.endsWith('.json')) {
    try { rows = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (e) { note('warnings', `${file}: invalid JSON`); return null; }
  } else {
    rows = raw.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim()).map(parseCsvLine);
    if (rows[1] && /^Geograph/i.test(String(rows[1][0]))) rows.splice(1, 1); // data.census.gov label row
  }
  if (!Array.isArray(rows) || rows.length < 2) { note('warnings', `${file}: no data rows`); return null; }
  const header = rows[0].map(h => String(h).trim());
  return { file, header, idx: Object.fromEntries(header.map((h, i) => [h, i])), rows: rows.slice(1) };
}
function padId(v, pad) {
  let s = String(v).trim();
  if (/^\d+(\.0+)?$/.test(s)) s = s.replace(/\.0+$/, '');
  return pad && /^\d+$/.test(s) ? s.padStart(pad, '0') : s;
}
/** Work out the join id of a row for a geography. */
function rowGeoid(t, r, geoId, join) {
  const idx = t.idx;
  if (join && join.column && idx[join.column] !== undefined) return padId(r[idx[join.column]], join.pad);
  if (idx.GEO_ID !== undefined) { const g = String(r[idx.GEO_ID]); return g.includes('US') ? g.split('US')[1] : g; }
  if (idx.GEOID !== undefined) return padId(r[idx.GEOID], join && join.pad);
  if (geoId.startsWith('tract') && idx.state !== undefined && idx.county !== undefined && idx.tract !== undefined) return r[idx.state] + r[idx.county] + r[idx.tract];
  if (geoId === 'zcta') { const k = Object.keys(idx).find(h => /zip code tabulation area/i.test(h)); if (k) return String(r[idx[k]]); }
  return null;
}
/** Returns Map<geoid, props> for a catalog layer file on one geography. */
function parseLayerTable(layer, geoId) {
  const base = layer.files && layer.files[geoId];
  if (!base) return null;
  const t = readTable(base);
  if (!t) return null;
  const out = new Map();
  if (layer.format === 'csv-long') {
    const { key, value } = layer.pivot;
    if (t.idx[key] === undefined || t.idx[value] === undefined) { note('warnings', `${t.file}: pivot columns ${key}/${value} missing`); return null; }
    for (const r of t.rows) {
      const geoid = rowGeoid(t, r, geoId, layer.join);
      if (!geoid) continue;
      const rec = out.get(geoid) || {};
      rec[`__${r[t.idx[key]]}`] = toNumber(r[t.idx[value]]);
      out.set(geoid, rec);
    }
    for (const rec of out.values()) for (const f of layer.fields) rec[f.key] = rec[`__${f.column}`] === undefined ? null : rec[`__${f.column}`];
    for (const rec of out.values()) for (const k of Object.keys(rec)) if (k.startsWith('__')) delete rec[k];
    return out;
  }
  for (const f of layer.fields) {
    if (f.column && t.idx[f.column] === undefined) note('warnings', `${t.file}: column ${f.column} (${f.key}) missing; left blank`);
    if (f.moe && t.idx[f.moe] === undefined) note('warnings', `${t.file}: margin column ${f.moe} missing`);
  }
  for (const r of t.rows) {
    const geoid = rowGeoid(t, r, geoId, layer.join);
    if (!geoid) continue;
    const rec = {};
    if (t.idx.NAME !== undefined) rec.source_name = r[t.idx.NAME];
    for (const f of layer.fields) {
      let v = f.column && t.idx[f.column] !== undefined ? toNumber(r[t.idx[f.column]]) : null;
      if (f.derive && v !== null) {
        const m = /^pct_of:(.+)$/.exec(f.derive);
        if (m) { const d = t.idx[m[1]] !== undefined ? toNumber(r[t.idx[m[1]]]) : null; v = d ? v / d * 100 : null; }
      }
      rec[f.key] = v;
      if (f.moe) rec[`${f.key}_moe`] = t.idx[f.moe] !== undefined ? toNumber(r[t.idx[f.moe]]) : null;
    }
    out.set(geoid, rec);
  }
  return out;
}

// ---------- FEC individual contributions (built-in aggregator) ----------
async function* zipLines(zipPath) {
  if (process.platform === 'win32') {
    const helpers = require('./lib/fec-ingest-helpers.cjs');
    yield* helpers.streamZip(zipPath);
    return;
  }
  const list = execSync(`unzip -l "${zipPath}"`, { encoding: 'utf-8' });
  const txt = (list.match(/\s(\S+\.txt)\s*$/m) || [])[1];
  if (!txt) throw new Error(`no .txt inside ${zipPath}`);
  const proc = spawn('unzip', ['-p', zipPath, txt]);
  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  for await (const line of rl) yield line;
}
function listIndividualZips() {
  if (FEC_DIR) {
    const d = path.resolve(ROOT, String(FEC_DIR));
    if (!fs.existsSync(d)) return [];
    return fs.readdirSync(d).filter(f => f.endsWith('.zip')).sort().map(f => path.join(d, f));
  }
  try {
    const helpers = require('./lib/fec-ingest-helpers.cjs');
    const dir = helpers.resolveBulkSubdir('Contributions by Individuals');
    if (dir) return fs.readdirSync(dir).filter(f => f.endsWith('.zip')).sort().map(f => path.join(dir, f));
  } catch (e) { /* helper unavailable; fall through */ }
  const local = path.join(ROOT, 'data', 'bulk');
  if (!fs.existsSync(local)) return [];
  return fs.readdirSync(local).filter(f => /^fec-individual-contributions-\d{2}\.zip$/.test(f)).sort().map(f => path.join(local, f));
}
function cycleFromZip(zipPath) {
  const m = path.basename(zipPath).match(/(\d{2})\.zip$/);
  return m ? `20${m[1]}` : 'unknown';
}
function loadCommitteeNames() {
  const names = new Map();
  for (const f of ['data/fec-committee-cache.jsonl', 'data/fec-party-committees.jsonl']) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o.id && o.name) names.set(o.id, o.name);
        for (const r of (o.top_results || [])) if (r.committee_id && r.name) names.set(r.committee_id, r.name);
      } catch (e) { /* skip bad line */ }
    }
  }
  return names;
}
async function aggregateFec() {
  const zips = listIndividualZips();
  if (!zips.length) { note('missing', 'FEC individual contribution zips (Contributions by Individuals/*.zip, data/bulk/fec-individual-contributions-*.zip, or --fec-dir)'); return { byZip: new Map(), cycles: [] }; }
  const zipSet = new Set(PILOT.zips);
  const byZip = new Map();
  const cycles = [];
  for (const z of zips) {
    const cycle = cycleFromZip(z);
    cycles.push(cycle);
    let scanned = 0, kept = 0;
    process.stdout.write(`  scanning ${path.basename(z)} ... `);
    for await (const line of zipLines(z)) {
      scanned++;
      const c = line.split('|');
      if (c.length < 15) continue;
      const zip5 = (c[10] || '').slice(0, 5);
      if (!zipSet.has(zip5)) continue;
      if ((c[9] || '').toUpperCase() !== 'CA') continue;
      if ((c[18] || '').toUpperCase() === 'X') continue;      // memo rows double-count earmarks
      const amt = Number(c[14]);
      if (!isFinite(amt) || amt <= 0) continue;
      kept++;
      const rec = byZip.get(zip5) || { fec_total: 0, fec_count: 0, donors: new Set(), committees: new Map(), employers: new Map(), cycles: {}, cities: new Map() };
      rec.fec_total += amt; rec.fec_count++;
      rec.donors.add(`${(c[7] || '').toUpperCase().replace(/[^A-Z]/g, '')}|${zip5}`);
      rec.committees.set(c[0], (rec.committees.get(c[0]) || 0) + amt);
      const emp = (c[11] || '').trim().toUpperCase();
      if (emp && !/^(N\/A|NA|NONE|RETIRED|SELF|SELF-EMPLOYED|SELF EMPLOYED|NOT EMPLOYED|UNEMPLOYED|INFORMATION REQUESTED.*)$/.test(emp)) rec.employers.set(emp, (rec.employers.get(emp) || 0) + amt);
      rec.cycles[cycle] = (rec.cycles[cycle] || 0) + amt;
      const city = (c[8] || '').trim().toUpperCase();
      if (city) rec.cities.set(city, (rec.cities.get(city) || 0) + 1);
      byZip.set(zip5, rec);
    }
    console.log(`${scanned.toLocaleString()} rows, ${kept} in pilot ZIPs`);
  }
  const names = loadCommitteeNames();
  const top = (m, n, label) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => label ? { id: k, name: names.get(k) || null, amount: Math.round(v) } : { name: k, amount: Math.round(v) });
  for (const [zip, rec] of byZip) {
    byZip.set(zip, {
      fec_total: Math.round(rec.fec_total),
      fec_count: rec.fec_count,
      fec_donors: rec.donors.size,
      fec_by_cycle: rec.cycles,
      fec_top_committees: top(rec.committees, 10, true),
      fec_top_employers: top(rec.employers, 8, false),
      fec_city_names: [...rec.cities.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k),
      fec_unexpected_city_rows: [...rec.cities.entries()].filter(([k]) => !PILOT.legacy_city_names.includes(k)).reduce((s, [, v]) => s + v, 0),
    });
  }
  return { byZip, cycles };
}

// ---------- --list ----------
function listCatalog() {
  const mark = f => (f && existsIn(f)) ? 'on disk ' : 'missing ';
  console.log(`Layer catalog: ${path.relative(ROOT, CATALOG_PATH)}  (bulk dir ${path.relative(ROOT, BULK_DIR)})\n`);
  console.log('GEOGRAPHIES');
  for (const g of CATALOG.geographies) console.log(`  ${mark(g.file)} ${g.file.padEnd(34)} ${g.label}`);
  console.log('\nLAYERS');
  for (const l of CATALOG.layers) {
    const files = l.files ? Object.entries(l.files).map(([g, b]) => `${mark(firstExisting([`${b}.json`, `${b}.csv`]) || `${b}.csv`)}${b}.{json|csv} (${g})`).join('; ') : (l.format || 'builtin');
    console.log(`  [${l.status}] ${l.title}\n           ${files}`);
    if (l.source) console.log(`           source: ${l.source.name}${l.source.url ? ' · ' + l.source.url : ''}`);
  }
  console.log('\nOVERLAYS');
  for (const o of CATALOG.overlays) console.log(`  ${mark(o.file)} ${o.file.padEnd(34)} ${o.title} [${o.status}]`);
}

// ---------- main ----------
async function main() {
  if (LIST) { listCatalog(); return; }
  console.log(`${PILOT.city} geography build${DRY ? ' (dry run)' : ''}`);
  console.log(`  bulk dir: ${BULK_DIR}`);

  // Geographies
  let place = null;
  const zones = {};   // geoId -> { label, features }
  const boundaryDef = CATALOG.geographies.find(g => g.role === 'boundary');
  if (boundaryDef) {
    const feats = featuresOf(readJsonIfExists(boundaryDef.file));
    let pick = feats.find(f => (featureProp(f, boundaryDef.name_fields) || '').toLowerCase() === PILOT.city.toLowerCase()) || feats[0] || null;
    if (feats.length > 1) note('warnings', `${boundaryDef.file} has ${feats.length} features; using "${featureProp(pick, boundaryDef.name_fields)}"`);
    if (pick) place = { type: 'Feature', properties: { name: featureProp(pick, boundaryDef.name_fields) || PILOT.city, geoid: featureProp(pick, boundaryDef.id_fields) }, geometry: pick.geometry };
  }
  for (const g of CATALOG.geographies.filter(x => x.role === 'zones')) {
    const feats = featuresOf(readJsonIfExists(g.file));
    if (!feats.length) continue;
    const forced = FORCE_IDS[g.id] || [];
    const kept = [];
    let considered = 0;
    for (const f of feats) {
      let id = featureProp(f, g.id_fields);
      if (!id) continue;
      if (g.id === 'zcta') id = id.slice(-5);
      if (g.id_prefix && !id.startsWith(g.id_prefix)) continue;
      considered++;
      let keep = forced.includes(id);
      if (!keep && g.select === 'in-pilot-zips') keep = PILOT.zips.includes(id);
      if (!keep && g.select === 'centroid-in-place') { if (!place) continue; const c = centroid(f.geometry); keep = !!c && pointInGeom(c, place.geometry); }
      if (!keep) continue;
      let name = featureProp(f, g.name_fields);
      if (g.id.startsWith('tract') && !name) { const t = id.slice(5); name = `Tract ${parseInt(t.slice(0, 4), 10)}${t.slice(4) !== '00' ? '.' + t.slice(4) : ''}`; }
      if (g.id === 'zcta') name = `ZIP ${id}`;
      if (g.id === 'precinct' && name === id) name = `Precinct ${id}`;
      kept.push({ type: 'Feature', properties: { geoid: id, name: name || id, share_in_city: shareInside(f.geometry, place && place.geometry) }, geometry: f.geometry });
    }
    if (g.select === 'centroid-in-place' && !place && !forced.length) note('warnings', `${g.file}: no place boundary and no --ids override, so no ${g.label} kept`);
    if (g.id === 'zcta') { const miss = PILOT.zips.filter(z => !kept.some(f => f.properties.geoid === z)); if (miss.length) note('warnings', `${g.file} lacks ${miss.join(', ')}`); }
    console.log(`  ${g.label}: ${considered} read, ${kept.length} kept`);
    if (kept.length) zones[g.id] = { label: g.label, features: kept };
  }

  // Attribute layers
  const stats = [];
  const layerStatus = [];
  const seenKeys = new Set();
  const addStat = (layer, f, geos) => {
    if (seenKeys.has(f.key)) { note('warnings', `duplicate stat key ${f.key} in catalog; second ignored`); return; }
    seenKeys.add(f.key);
    stats.push({ key: f.key, label: f.label, unit: f.unit, geos, group: layer.group, layer: layer.id, source: (layer.source ? layer.source.name.replace(/\s*\(.*$/, '') : '') + (f.column ? ' · ' + f.column : ''), moe: f.moe ? `${f.key}_moe` : null });
  };
  let fec = { byZip: new Map(), cycles: [] };
  for (const layer of CATALOG.layers) {
    if (layer.status === 'deferred') { layerStatus.push({ id: layer.id, title: layer.title, status: 'deferred' }); continue; }
    if (layer.format === 'builtin:fec-itcont') {
      if (SKIP_FEC) { note('warnings', 'FEC step skipped (--skip-fec)'); layerStatus.push({ id: layer.id, title: layer.title, status: 'skipped' }); continue; }
      if (!zones.zcta) { layerStatus.push({ id: layer.id, title: layer.title, status: 'no zcta geometry' }); continue; }
      console.log('  FEC: aggregating individual contributions by pilot ZIP');
      fec = await aggregateFec();
      let matched = 0;
      for (const f of zones.zcta.features) {
        const r = fec.byZip.get(f.properties.geoid);
        if (!r) continue;
        matched++;
        Object.assign(f.properties, r);
        const pop = f.properties.population;
        f.properties.fec_per_1000 = pop ? Math.round(r.fec_total / pop * 1000) : null;
        if (r.fec_unexpected_city_rows) note('warnings', `ZIP ${f.properties.geoid}: ${r.fec_unexpected_city_rows} FEC rows list a city other than ${PILOT.legacy_city_names.join('/')} (kept; ZIP is the filter)`);
      }
      if (matched) for (const f of layer.fields) addStat(layer, f, ['zcta']);
      layerStatus.push({ id: layer.id, title: layer.title, status: matched ? 'built' : 'no data', zones_matched: matched });
      continue;
    }
    if (String(layer.format || '').startsWith('builtin:')) { layerStatus.push({ id: layer.id, title: layer.title, status: 'planned (builder not written)' }); continue; }
    const geosWithData = [];
    for (const geoId of layer.geographies || []) {
      if (!zones[geoId]) { if (layer.files && layer.files[geoId] && firstExisting([`${layer.files[geoId]}.json`, `${layer.files[geoId]}.csv`])) note('warnings', `${layer.id}: file present for ${geoId} but that geometry was not loaded`); continue; }
      const table = parseLayerTable(layer, geoId);
      if (!table) continue;
      let matched = 0;
      for (const f of zones[geoId].features) { const r = table.get(f.properties.geoid); if (r) { Object.assign(f.properties, r); matched++; } }
      console.log(`  ${layer.title}: ${matched}/${zones[geoId].features.length} ${zones[geoId].label} matched`);
      if (matched) geosWithData.push(geoId);
      else note('warnings', `${layer.id}: 0 rows matched ${geoId} ids (check join column / padding)`);
    }
    if (geosWithData.length) for (const f of layer.fields) addStat(layer, f, geosWithData);
    layerStatus.push({ id: layer.id, title: layer.title, status: geosWithData.length ? 'built' : (layer.files ? 'missing input' : layer.status), geographies: geosWithData });
  }
  // Population-based derivations need ACS loaded after FEC; recompute per-1000 if order left it null.
  if (zones.zcta) for (const f of zones.zcta.features) if (f.properties.fec_total && f.properties.population && f.properties.fec_per_1000 === null) f.properties.fec_per_1000 = Math.round(f.properties.fec_total / f.properties.population * 1000);

  // Overlays
  const overlays = [];
  for (const o of CATALOG.overlays) {
    const feats = featuresOf(readJsonIfExists(o.file));
    if (!feats.length) continue;
    overlays.push({ id: o.id, title: o.title, kind: o.kind, category_field: o.category_field || null, categories: o.categories || null, label_field: o.label_field || null, size_field: o.size_field || null, use_class: o.use_class, source: o.source ? o.source.name : null, type: 'FeatureCollection', features: feats });
    console.log(`  overlay ${o.title}: ${feats.length} features`);
  }

  const geographies = {};
  for (const [id, z] of Object.entries(zones)) geographies[id] = { label: z.label, type: 'FeatureCollection', features: z.features };
  const acsLayer = CATALOG.layers.find(l => l.id === 'acs-profile');
  const out = {
    status: Object.keys(zones).length ? 'ok' : 'empty',
    built_at: new Date().toISOString(),
    pilot: { city: PILOT.city, center: PILOT.center, zips: PILOT.zips },
    acs_vintage: layerStatus.some(s => s.id === 'acs-profile' && s.status === 'built') ? (acsLayer && acsLayer.vintage) || null : null,
    fec_cycles: [...new Set(fec.cycles)].sort(),
    place,
    geographies,
    overlays,
    stats,
    layer_status: layerStatus,
    inputs: report,
    method: {
      zone_selection: 'zone kept when its area centroid falls inside the Census place boundary (tracts, precincts), when its id is a pilot ZIP (ZCTAs), or when listed in --ids',
      share_in_city: 'grid-sample estimate of the fraction of each zone inside the city boundary; display only',
      fec_filter: 'FEC itcont rows with ZIP_CODE in pilot ZIPs, STATE=CA, positive amount, MEMO_CD != X; aggregate by ZIP only',
      caveats: ['ZCTAs approximate ZIP codes', 'ACS figures carry margins of error', 'FEC files hold itemized contributions only', 'CalEnviroScreen 4.0 sits on 2010 tract lines'],
    },
  };

  console.log('\nInputs found:   ' + (report.found.join(', ') || 'none'));
  console.log('Inputs missing: ' + (report.missing.join('; ') || 'none'));
  console.log('Layers:         ' + layerStatus.map(s => `${s.id}=${s.status}`).join(', '));
  if (report.warnings.length) console.log('Warnings:\n  - ' + report.warnings.join('\n  - '));

  if (DRY) { console.log('\nDry run: nothing written.'); return; }

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(out));
  console.log(`\nWrote ${path.relative(ROOT, OUT_PATH)} (${(fs.statSync(OUT_PATH).size / 1024).toFixed(0)} KB)`);

  if (!fs.existsSync(HTML_PATH)) { console.log(`HTML not found at ${HTML_PATH}; skipped inline`); return; }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');
  const start = html.indexOf('<!-- MENIFEE-DATA:START -->');
  const end = html.indexOf('<!-- MENIFEE-DATA:END -->');
  if (start === -1 || end === -1) { console.log('HTML has no MENIFEE-DATA markers; skipped inline'); return; }
  const safe = JSON.stringify(out).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');
  const block = `<!-- MENIFEE-DATA:START -->\n<script id="menifee-data" type="application/json">${safe}</script>\n`;
  fs.writeFileSync(HTML_PATH, html.slice(0, start) + block + html.slice(end));
  console.log(`Inlined data block into ${path.relative(ROOT, HTML_PATH)}`);
}

main().catch(e => { console.error(e); process.exit(1); });

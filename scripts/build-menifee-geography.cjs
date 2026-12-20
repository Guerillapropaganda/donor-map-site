#!/usr/bin/env node
/**
 * build-menifee-geography.cjs: build the zone data for the Menifee map
 * prototype (prototype/menifee-map.html) from locally downloaded files.
 *
 * NOTHING in this script fetches from the network. David downloads the
 * inputs (see data/bulk/geography/README.md) and drops them in place.
 * CSV-only phase (Rule 3) and the URL rule (Rule 13) both hold.
 *
 * Inputs, all optional, read from --bulk-dir (default data/bulk/geography):
 *   menifee-place.geojson     Census place boundary for Menifee city
 *   riverside-tracts.geojson  Census tracts for Riverside County (any set of
 *                             tracts works; the script keeps the ones whose
 *                             centroid falls inside the place boundary, or
 *                             any GEOID listed in --tracts)
 *   menifee-zctas.geojson     ZCTA polygons for the Menifee ZIP codes
 *   acs-tracts.json|csv       ACS 5-year profile variables by tract
 *   acs-zctas.json|csv        ACS 5-year profile variables by ZCTA
 *                             (Census API JSON array-of-arrays, or a
 *                             data.census.gov table CSV; both accepted)
 *
 * FEC individual contributions (optional): read from the standard bulk
 * location used by every other FEC ingest in this repo:
 *   C:\donor-map-data\bulk\Contributions by Individuals\*.zip   (David's PC)
 *   data/bulk/fec-individual-contributions-*.zip                (fallback)
 * Filtered to Menifee ZIP codes and summed per ZIP.
 *
 * Outputs:
 *   data/derived/menifee-geography.json
 *   prototype/menifee-map.html  (the JSON is inlined between the
 *                                MENIFEE-DATA markers so the prototype
 *                                server needs no extra route)
 *
 * Usage:
 *   node scripts/build-menifee-geography.cjs
 *   node scripts/build-menifee-geography.cjs --dry-run         # report inputs, write nothing
 *   node scripts/build-menifee-geography.cjs --skip-fec        # geography + ACS only
 *   node scripts/build-menifee-geography.cjs --bulk-dir X --html Y --out Z
 *   node scripts/build-menifee-geography.cjs --tracts 06065042710,06065042712
 *   node scripts/build-menifee-geography.cjs --fec-dir /path/with/indiv/zips   # override FEC zip location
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
const DRY = args.includes('--dry-run');
const SKIP_FEC = args.includes('--skip-fec');
const BULK_DIR = path.resolve(ROOT, String(flag('--bulk-dir', 'data/bulk/geography')));
const HTML_PATH = path.resolve(ROOT, String(flag('--html', 'prototype/menifee-map.html')));
const OUT_PATH = path.resolve(ROOT, String(flag('--out', 'data/derived/menifee-geography.json')));
const FEC_DIR = flag('--fec-dir', null);
const FORCE_TRACTS = String(flag('--tracts', '')).split(',').map(s => s.trim()).filter(Boolean);

// Menifee, Riverside County, California. The four ZIPs cover Menifee proper,
// Sun City, Quail Valley and Romoland, all inside the 2008 incorporation.
const PLACE_NAME = 'Menifee';
const STATE_FIPS = '06';
const COUNTY_FIPS = '065';
const MENIFEE_ZIPS = ['92584', '92585', '92586', '92587'];
// Legacy place names that still show up as CITY on FEC filings inside these ZIPs.
const MENIFEE_CITY_NAMES = ['MENIFEE', 'SUN CITY', 'QUAIL VALLEY', 'ROMOLAND'];

// ACS 5-year Data Profile variables. Codes are stable across recent vintages
// but check https://api.census.gov/data/<year>/acs/acs5/profile/variables.html
// if a column comes back missing; the script warns rather than guessing.
const ACS_VINTAGE = String(flag('--acs-vintage', '2023'));
const ACS_VARS = {
  population:           { code: 'DP05_0001E' },
  median_hh_income:     { code: 'DP03_0062E', moe: 'DP03_0062M' },
  poverty_pct:          { code: 'DP03_0128PE', moe: 'DP03_0128PM' },
  renter_pct:           { code: 'DP04_0047PE', moe: 'DP04_0047PM' },
};

const report = { found: [], missing: [], warnings: [] };
function note(kind, msg) { report[kind].push(msg); }

// ---------- file helpers ----------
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
  for (const b of bases) if (fs.existsSync(path.join(BULK_DIR, b))) return b;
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
  // area-weighted centroid of the largest outer ring; good enough for tract selection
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
// Rough fraction of a geometry's area inside the place: sample a grid of
// points over the bbox and count the ones inside both. Cheap, dependency-free,
// and the result is only shown as a rounded percentage in the panel.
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
function featureProp(f, keys) {
  const p = f.properties || {};
  for (const k of keys) if (p[k] !== undefined && p[k] !== null && p[k] !== '') return String(p[k]);
  return null;
}

// ---------- ACS parsing ----------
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
function acsNumber(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === '' || s === '-' || s === 'N' || s === '(X)' || s === '*' || s === '**' || s === '***' || s === '*****') return null;
  const n = Number(s.replace(/[,+]/g, ''));
  if (!isFinite(n)) return null;
  if (n <= -222222222) return null; // Census sentinel values for suppressed/unavailable
  return n;
}
/**
 * Returns Map<geoid, {population, median_hh_income, ...}> from either
 * a Census API JSON response ([["NAME","DP05_0001E",...,"state","county","tract"], [...rows]])
 * or a data.census.gov CSV export (GEO_ID column like 1400000US06065042710,
 * with a second human-readable header row to skip).
 */
function parseAcs(file, level) {
  const base = firstExisting([`${file}.json`, `${file}.csv`]);
  if (!base) { note('missing', `${file}.json (or .csv)`); return null; }
  const raw = readIfExists(base);
  let rows;
  if (base.endsWith('.json')) {
    try { rows = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (e) { note('warnings', `${base}: invalid JSON`); return null; }
  } else {
    rows = raw.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim()).map(parseCsvLine);
    if (rows[1] && /^Geograph/i.test(rows[1][0])) rows.splice(1, 1); // data.census.gov label row
  }
  if (!Array.isArray(rows) || rows.length < 2) { note('warnings', `${base}: no data rows`); return null; }
  const header = rows[0].map(h => String(h).trim());
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  const geoidOf = (r) => {
    if (idx.GEO_ID !== undefined) { const g = String(r[idx.GEO_ID]); return g.includes('US') ? g.split('US')[1] : g; }
    if (level === 'tract' && idx.state !== undefined && idx.county !== undefined && idx.tract !== undefined) return r[idx.state] + r[idx.county] + r[idx.tract];
    if (level === 'zcta') { const k = Object.keys(idx).find(h => /zip code tabulation area/i.test(h)); if (k) return String(r[idx[k]]); }
    return null;
  };
  for (const [key, v] of Object.entries(ACS_VARS)) {
    if (idx[v.code] === undefined) note('warnings', `${base}: column ${v.code} (${key}) missing; that statistic will be blank`);
  }
  const out = new Map();
  for (const r of rows.slice(1)) {
    const geoid = geoidOf(r);
    if (!geoid) continue;
    const rec = { acs_name: idx.NAME !== undefined ? r[idx.NAME] : null };
    for (const [key, v] of Object.entries(ACS_VARS)) {
      rec[key] = idx[v.code] !== undefined ? acsNumber(r[idx[v.code]]) : null;
      if (v.moe) rec[`${key}_moe`] = idx[v.moe] !== undefined ? acsNumber(r[idx[v.moe]]) : null;
    }
    out.set(geoid, rec);
  }
  return out;
}

// ---------- FEC individual contributions ----------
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
  // Preferred: David's standard bulk tree via the shared helper.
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
  if (!zips.length) { note('missing', 'FEC individual contribution zips (Contributions by Individuals/*.zip or data/bulk/fec-individual-contributions-*.zip)'); return { byZip: new Map(), cycles: [] }; }
  const zipSet = new Set(MENIFEE_ZIPS);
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
    console.log(`${scanned.toLocaleString()} rows, ${kept} in Menifee ZIPs`);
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
      fec_unexpected_city_rows: [...rec.cities.entries()].filter(([k]) => !MENIFEE_CITY_NAMES.includes(k)).reduce((s, [, v]) => s + v, 0),
    });
  }
  return { byZip, cycles };
}

// ---------- main ----------
async function main() {
  console.log(`Menifee geography build${DRY ? ' (dry run)' : ''}`);
  console.log(`  bulk dir: ${BULK_DIR}`);

  // Place boundary
  const placeFc = readJsonIfExists('menifee-place.geojson');
  let place = null;
  if (placeFc) {
    const feats = placeFc.type === 'FeatureCollection' ? placeFc.features : [placeFc];
    place = feats.find(f => (featureProp(f, ['NAME', 'name', 'BASENAME']) || '').toLowerCase() === PLACE_NAME.toLowerCase()) || feats[0] || null;
    if (feats.length > 1) note('warnings', `menifee-place.geojson has ${feats.length} features; using "${featureProp(place, ['NAME', 'name'])}"`);
    if (place) place = { type: 'Feature', properties: { name: featureProp(place, ['NAME', 'name']) || PLACE_NAME, geoid: featureProp(place, ['GEOID', 'geoid']) }, geometry: place.geometry };
  }

  // Tracts
  const tractFc = readJsonIfExists('riverside-tracts.geojson');
  const tracts = [];
  if (tractFc) {
    const all = tractFc.type === 'FeatureCollection' ? tractFc.features : [tractFc];
    let considered = 0;
    for (const f of all) {
      const geoid = featureProp(f, ['GEOID', 'geoid', 'GEOID20']);
      if (!geoid) continue;
      if (!geoid.startsWith(STATE_FIPS + COUNTY_FIPS)) continue;
      considered++;
      const forced = FORCE_TRACTS.includes(geoid);
      let keep = forced;
      if (!keep && place) { const c = centroid(f.geometry); keep = !!c && pointInGeom(c, place.geometry); }
      if (!keep) continue;
      const tractNo = geoid.slice(5);
      const label = `Tract ${parseInt(tractNo.slice(0, 4), 10)}${tractNo.slice(4) !== '00' ? '.' + tractNo.slice(4) : ''}`;
      tracts.push({ type: 'Feature', properties: { geoid, name: featureProp(f, ['NAMELSAD']) || label, share_in_city: shareInside(f.geometry, place && place.geometry), selected_by: forced ? 'override' : 'centroid-in-place' }, geometry: f.geometry });
    }
    if (!place && !FORCE_TRACTS.length) note('warnings', 'no place boundary and no --tracts override: cannot pick Menifee tracts out of the county file, so none kept');
    console.log(`  tracts: ${considered} Riverside County tracts read, ${tracts.length} kept for Menifee`);
  }

  // ZCTAs
  const zctaFc = readJsonIfExists('menifee-zctas.geojson');
  const zctas = [];
  if (zctaFc) {
    const all = zctaFc.type === 'FeatureCollection' ? zctaFc.features : [zctaFc];
    for (const f of all) {
      const z = featureProp(f, ['ZCTA5CE20', 'ZCTA5CE10', 'ZCTA5', 'GEOID20', 'GEOID', 'ZCTA5CE', 'BASENAME', 'zcta']);
      if (!z) continue;
      const zip5 = z.slice(-5);
      if (!MENIFEE_ZIPS.includes(zip5)) continue;
      zctas.push({ type: 'Feature', properties: { geoid: zip5, name: `ZIP ${zip5}`, share_in_city: shareInside(f.geometry, place && place.geometry) }, geometry: f.geometry });
    }
    const missingZ = MENIFEE_ZIPS.filter(z => !zctas.some(f => f.properties.geoid === z));
    if (missingZ.length) note('warnings', `ZCTA file lacks ${missingZ.join(', ')}`);
    console.log(`  zctas: ${zctas.length} of ${MENIFEE_ZIPS.length} Menifee ZIPs found`);
  }

  // ACS joins
  const acsTracts = parseAcs('acs-tracts', 'tract');
  const acsZctas = parseAcs('acs-zctas', 'zcta');
  let joinedT = 0, joinedZ = 0;
  for (const f of tracts) { const r = acsTracts && acsTracts.get(f.properties.geoid); if (r) { Object.assign(f.properties, r); joinedT++; } }
  for (const f of zctas) { const r = acsZctas && acsZctas.get(f.properties.geoid); if (r) { Object.assign(f.properties, r); joinedZ++; } }
  if (acsTracts) console.log(`  acs: ${joinedT}/${tracts.length} tracts matched`);
  if (acsZctas) console.log(`  acs: ${joinedZ}/${zctas.length} ZCTAs matched`);

  // FEC
  let fec = { byZip: new Map(), cycles: [] };
  if (!SKIP_FEC) {
    console.log('  fec: aggregating individual contributions by Menifee ZIP');
    fec = await aggregateFec();
    for (const f of zctas) {
      const r = fec.byZip.get(f.properties.geoid);
      if (!r) continue;
      Object.assign(f.properties, r);
      const pop = f.properties.population;
      f.properties.fec_per_1000 = pop ? Math.round(r.fec_total / pop * 1000) : null;
      if (r.fec_unexpected_city_rows) note('warnings', `ZIP ${f.properties.geoid}: ${r.fec_unexpected_city_rows} FEC rows list a city other than ${MENIFEE_CITY_NAMES.join('/')} (kept; ZIP is the filter)`);
    }
  } else {
    note('warnings', 'FEC step skipped (--skip-fec)');
  }

  const out = {
    status: (tracts.length || zctas.length) ? 'ok' : 'empty',
    built_at: new Date().toISOString(),
    acs_vintage: (acsTracts || acsZctas) ? ACS_VINTAGE : null,
    fec_cycles: [...new Set(fec.cycles)].sort(),
    place,
    geographies: {
      tract: { type: 'FeatureCollection', features: tracts },
      zcta: { type: 'FeatureCollection', features: zctas },
    },
    inputs: report,
    method: {
      tract_selection: 'tract kept when its area centroid falls inside the Census place boundary, or when listed in --tracts',
      share_in_city: 'grid-sample estimate of the fraction of each zone inside the city boundary; display only',
      fec_filter: 'FEC itcont rows with ZIP_CODE in Menifee ZIPs, STATE=CA, positive amount, MEMO_CD != X',
      caveats: ['ZCTAs approximate ZIP codes', 'ACS figures carry margins of error', 'FEC files hold itemized contributions only'],
    },
  };

  console.log('\nInputs found:   ' + (report.found.join(', ') || 'none'));
  console.log('Inputs missing: ' + (report.missing.join('; ') || 'none'));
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
  // JSON inside a <script> block: escape anything that could close the tag.
  const safe = JSON.stringify(out).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');
  const block = `<!-- MENIFEE-DATA:START -->\n<script id="menifee-data" type="application/json">${safe}</script>\n`;
  fs.writeFileSync(HTML_PATH, html.slice(0, start) + block + html.slice(end));
  console.log(`Inlined data block into ${path.relative(ROOT, HTML_PATH)}`);
}

main().catch(e => { console.error(e); process.exit(1); });

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONTRACT_VERSION = 1;

function validate(city) {
  const errs = [];
  if (!city.slug || !city.name) errs.push('slug/name required');
  for (const a of city.areas) {
    if (!a.id || !a.name) errs.push(`area missing id/name: ${JSON.stringify(a).slice(0, 80)}`);
    if (!Array.isArray(a.centroid) || a.centroid.length !== 2) errs.push(`area ${a.id}: centroid must be [lat, lon]`);
    if (a.stats?.placeCount == null || a.stats?.areaKm2 == null) errs.push(`area ${a.id}: stats.placeCount/areaKm2 required`);
    if (!a.geometry) errs.push(`area ${a.id}: geometry required`);
  }
  const ids = new Set(city.areas.map(a => a.id));
  for (const p of city.places) {
    if (!p.id || !p.name || p.lat == null || p.lon == null) errs.push(`place invalid: ${JSON.stringify(p).slice(0, 80)}`);
    if (p.areaId != null && !ids.has(p.areaId)) errs.push(`place ${p.id}: unknown areaId ${p.areaId}`);
  }
  if (errs.length) throw new Error('contract violation: ' + errs.slice(0, 5).join(' | '));
}

function openDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS areas (
      city TEXT, id TEXT, name TEXT, full_name TEXT,
      centroid_lat REAL, centroid_lon REAL,
      population INTEGER, area_km2 REAL, place_count INTEGER,
      density_per_km2 REAL, per_1000_residents REAL, rank INTEGER,
      PRIMARY KEY (city, id)
    );
    CREATE TABLE IF NOT EXISTS places (
      city TEXT, id TEXT, name TEXT, lat REAL, lon REAL, area_id TEXT,
      PRIMARY KEY (city, id)
    );
    CREATE TABLE IF NOT EXISTS pipeline_runs (
      id INTEGER PRIMARY KEY, city TEXT, started_at TEXT, finished_at TEXT,
      areas INTEGER, places INTEGER, status TEXT, note TEXT
    );
  `);
  return db;
}

/**
 * Writes a city dataset conforming to docs/DATA-CONTRACT.md:
 *  - validates it
 *  - derives density + rank (primary metric: stats.densityPerKm2, by placeCount/areaKm2)
 *  - stores to SQLite (data/pizza.db)
 *  - exports public/data/<slug>/{meta.json, areas.json, areas.geojson, places.json}
 */
export function writeCity({ root, city, startedAt, note = '' }) {
  validate(city);
  const { slug } = city;

  const areas = city.areas.map(a => ({
    ...a,
    stats: {
      ...a.stats,
      densityPerKm2: a.stats.areaKm2 > 0 ? Math.round((a.stats.placeCount / a.stats.areaKm2) * 100) / 100 : null,
      per1000Residents: a.stats.population > 0 ? Math.round((a.stats.placeCount / (a.stats.population / 1000)) * 100) / 100 : null
    }
  }));
  const ranked = areas.filter(a => a.stats.densityPerKm2 != null)
    .sort((x, y) => y.stats.densityPerKm2 - x.stats.densityPerKm2);
  ranked.forEach((a, i) => a.rank = i + 1);
  areas.sort((x, y) => (x.rank ?? Infinity) - (y.rank ?? Infinity));

  const outDir = join(root, 'public', 'data', slug);
  mkdirSync(outDir, { recursive: true });
  const round = n => Math.round(n * 1e5) / 1e5;

  writeFileSync(join(outDir, 'meta.json'), JSON.stringify({
    schemaVersion: CONTRACT_VERSION,
    slug, name: city.name,
    updatedAt: new Date().toISOString(),
    startedAt,
    sources: city.sources ?? [],
    primaryMetric: 'stats.densityPerKm2'
  }, null, 2));

  writeFileSync(join(outDir, 'areas.json'), JSON.stringify(areas.map(a => ({
    id: a.id, name: a.name, fullName: a.fullName ?? a.name,
    externalIds: a.externalIds ?? {},
    centroid: [round(a.centroid[0]), round(a.centroid[1])],
    stats: a.stats, rank: a.rank ?? null
  })), null, 2));

  writeFileSync(join(outDir, 'areas.geojson'), JSON.stringify({
    type: 'FeatureCollection',
    features: areas.map(a => ({
      type: 'Feature',
      properties: { id: a.id, name: a.name, rank: a.rank ?? null, densityPerKm2: a.stats.densityPerKm2 },
      geometry: a.geometry
    }))
  }));

  writeFileSync(join(outDir, 'places.json'), JSON.stringify(city.places.map(p => ({
    id: p.id, name: p.name, lat: round(p.lat), lon: round(p.lon), areaId: p.areaId ?? null
  })), null, 2));

  const db = openDb(join(root, 'data', 'pizza.db'));
  db.exec('BEGIN');
  db.prepare('DELETE FROM areas WHERE city=?').run(slug);
  db.prepare('DELETE FROM places WHERE city=?').run(slug);
  const insA = db.prepare('INSERT INTO areas VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const a of areas) insA.run(slug, a.id, a.name, a.fullName ?? a.name, a.centroid[0], a.centroid[1],
    a.stats.population ?? null, a.stats.areaKm2, a.stats.placeCount, a.stats.densityPerKm2, a.stats.per1000Residents, a.rank ?? null);
  const insP = db.prepare('INSERT INTO places VALUES (?,?,?,?,?,?)');
  for (const p of city.places) insP.run(slug, p.id, p.name, p.lat, p.lon, p.areaId ?? null);
  db.prepare('INSERT INTO pipeline_runs (city,started_at,finished_at,areas,places,status,note) VALUES (?,?,?,?,?,?,?)')
    .run(slug, startedAt, new Date().toISOString(), areas.length, city.places.length, 'ok', note);
  db.exec('COMMIT');
  db.close();

  return { areas: areas.length, places: city.places.length, top: ranked.slice(0, 5)
    .map(a => `${a.rank}. ${a.name}: ${a.stats.densityPerKm2}/km²`) };
}

export function snapshot(root, slug, data) {
  const dir = join(root, 'data', 'snapshots', slug, new Date().toISOString().slice(0, 10));
  mkdirSync(dir, { recursive: true });
  return (name, obj) => writeFileSync(join(dir, name), typeof obj === 'string' ? obj : JSON.stringify(obj));
}
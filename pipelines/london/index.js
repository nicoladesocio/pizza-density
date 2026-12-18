import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { curl } from '../_lib/http.js';
import { featureAreaKm2, featureCentroid, pointInFeature, simplifyGeometry } from '../_lib/geo.js';
import { writeCity, snapshot } from '../_lib/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const normName = n => {
  let s = (n || '')
    .replace(/^(London Borough of|Royal Borough of|Metropolitan Borough of)\s+/i, '')
    .replace(/\s*\(Local Authority\)\s*$/i, '')
    .trim().toLowerCase();
  if (s === 'city of westminster') s = 'westminster';
  return s;
};

async function nomisPopulations(gssList, log) {
  const url = 'https://www.nomisweb.co.uk/api/v01/dataset/NM_2062_1.data.csv'
    + `?date=latest&measures=20100&geography=${gssList.join(',')}&C2021_ACCTYPE_9=0`;
  const csv = await curl([url]);
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',').map(h => h.replace(/"/g, ''));
  const gi = header.indexOf('GEOGRAPHY_NAME'), vi = header.indexOf('OBS_VALUE'), ci = header.indexOf('GEOGRAPHY_CODE');
  const out = [];
  for (const line of lines.slice(1)) {
    const cols = line.match(/("([^"]*)"|[^,]*)/g).map(c => c.replace(/^"|"$/g, '')).filter((_, idx) => idx % 2 === 0);
    if (cols[gi]) out.push({ gss: cols[ci], name: cols[gi], population: parseInt(cols[vi], 10) });
  }
  log(`  ${out.length} census rows`);
  return out;
}

export default {
  slug: 'london',

  async refresh({ log }) {
    const startedAt = new Date().toISOString();
    const snap = snapshot(ROOT, 'london');

    log('- populations (Nomis 2021 census)...');
    const gss = Array.from({ length: 33 }, (_, i) => 'E09000' + String(i + 1).padStart(3, '0'));
    const pops = await nomisPopulations(gss, log);
    snap('populations.json', pops);
    if (pops.length !== 33) throw new Error(`expected 33 census rows, got ${pops.length}`);

    log('- OSM extraction (pyosmium over Geofabrik England extract)...');
    const pbf = join(ROOT, 'data', 'osm', 'england-latest.osm.pbf');
    const work = join(ROOT, 'data', 'osm', 'london-work');
    mkdirSync(work, { recursive: true });
    const namesFile = join(work, 'boroughs.json');
    writeFileSync(namesFile, JSON.stringify(pops));
    const curationFile = join(ROOT, 'pipelines', 'london', 'curation.json');
    const args = [join(ROOT, 'pipelines', '_lib', 'osmextract.py'),
      '--pbf', pbf, '--out', work, '--config', join(ROOT, 'pipelines', 'london', 'config.json'),
      '--boroughs', namesFile];
    const { existsSync } = await import('node:fs');
    if (existsSync(curationFile)) args.push('--curation', curationFile);
    const py = spawnSync('python3', args, { stdio: ['ignore', 'inherit', 'inherit'] });
    if (py.status !== 0) throw new Error(`osmextract.py failed (exit ${py.status}) — see output above`);
    const extract = JSON.parse(readFileSync(join(work, 'extract.json'), 'utf8'));
    snap('osm-extract.json', { meta: extract.meta, boroughs: extract.boroughs.map(b => ({ ...b, geometry: undefined })), pois: extract.pois });

    log('- joining + scoring...');
    const popByNorm = new Map(pops.map(p => [normName(p.name), p]));
    const areas = [];
    for (const b of extract.boroughs) {
      const pop = popByNorm.get(normName(b.name));
      if (!pop) { log(`  ! no census row for OSM borough "${b.name}"`); continue; }
      const areaKm2 = featureAreaKm2(b.geometry);
      areas.push({
        id: pop.gss,
        name: b.name.replace(/^(London Borough of|Royal Borough of|Metropolitan Borough of)\s+/i, ''),
        fullName: b.name,
        externalIds: { gss: pop.gss, osm: `R${b.osmId}` },
        centroid: featureCentroid(b.geometry),
        stats: { population: pop.population, areaKm2: Math.round(areaKm2 * 10) / 10, placeCount: 0 },
        geometry: b.geometry,
        _polygonForPip: b.geometry
      });
    }
    if (areas.length !== 33) throw new Error(`only ${areas.length}/33 boroughs matched census`);

    let places = extract.pois
      .filter(p => p.name && p.lat != null && p.lon != null)
      .map(p => ({ id: `${p.osmType}/${p.osmId}`, name: p.name, lat: p.lat, lon: p.lon, areaId: null }));

    for (const pl of places) {
      const owner = areas.find(a => pointInFeature([pl.lon, pl.lat], a._polygonForPip));
      if (owner) { owner.stats.placeCount++; pl.areaId = owner.id; }
    }
    // padded bbox caught pizzerias in surrounding counties; the Index ranks London only
    const outside = places.filter(p => !p.areaId).length;
    if (outside) log(`  ${outside} pizza places outside London, skipped`);
    places = places.filter(p => p.areaId);
    snap('places.json', places);

    const summary = writeCity({
      root: ROOT,
      startedAt,
      city: {
        slug: 'london',
        name: 'London',
        sources: [
          { name: `OpenStreetMap — Geofabrik England extract (${extract.meta.osmExtract})`, url: 'https://download.geofabrik.de/europe/united-kingdom/england/', what: 'borough boundaries + pizzerias (processed offline with pyosmium)' },
          { name: 'Nomis (ONS 2021 Census)', url: 'https://www.nomisweb.co.uk', what: 'borough populations' }
        ],
        areas: areas.map(({ _polygonForPip, geometry, ...a }) => ({ ...a, geometry: simplifyGeometry(geometry) })),
        places
      }
    });

    log(`  wrote ${summary.areas} areas, ${summary.places} places`);
    for (const line of summary.top) log('  ' + line);
  }
};

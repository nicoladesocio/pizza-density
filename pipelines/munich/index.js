import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { curl } from '../_lib/http.js';
import { featureAreaKm2, featureCentroid, pointInFeature, simplifyGeometry } from '../_lib/geo.js';
import { writeCity, snapshot } from '../_lib/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// OSM relation name -> Wikipedia table name where they differ
const WIKI_ALIAS = { 'aubing-lochhausen-langwied': 'aubing-lochhausen-langwied-freiham' };
const rawNorm = n => (n || '').toLowerCase().trim()
  .replace(/^\d{1,2}\.?\s+/, '')
  .replace(/straße/g, 'strasse')
  .replace(/-\s+/g, '-')
  .replace(/\s+/g, ' ');
const normName = n => WIKI_ALIAS[rawNorm(n)] ?? rawNorm(n);

// Population + area per Stadtbezirk from the German Wikipedia table
// ("Stadtbezirke Münchens", section "Aktuelle Stadtbezirke").
async function wikiBoroughs(log) {
  const url = 'https://de.wikipedia.org/w/api.php?action=parse&page=Stadtbezirke%20M%C3%BCnchens&prop=text&section=2&format=json';
  const html = JSON.parse(await curl([url])).parse.text['*'];
  const strip = h => h.replace(/<[^>]+>/g, ' ').replace(/&#160;|&nbsp;|\u00a0/g, ' ').replace(/\[.*?\]/g, '').replace(/\s+/g, ' ').trim();
  const deNum = s => parseFloat(s.replace(/\./g, '').replace(',', '.'));
  const out = [];
  for (const r of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map(m => strip(m[1]));
    if (cells.length >= 5 && /^\d{1,2}$/.test(cells[0]) && /^\d+[.,]?\d*$/.test(cells[2])) {
      out.push({ nr: +cells[0], name: cells[1], areaKm2: deNum(cells[2]), population: Math.round(deNum(cells[3])) });
    }
  }
  log(`  ${out.length} boroughs from Wikipedia`);
  if (out.length !== 25) throw new Error(`expected 25 Stadtbezirke, got ${out.length}`);
  return out;
}

export default {
  slug: 'munich',

  async refresh({ log }) {
    const startedAt = new Date().toISOString();
    const snap = snapshot(ROOT, 'munich');

    log('- borough census (Wikipedia "Stadtbezirke Münchens")...');
    const wiki = await wikiBoroughs(log);
    snap('borough-census.json', wiki);

    log('- OSM extraction (pyosmium over Geofabrik Bavaria extract)...');
    const pbf = join(ROOT, 'data', 'osm', 'bayern-latest.osm.pbf');
    const work = join(ROOT, 'data', 'osm', 'munich-work');
    mkdirSync(work, { recursive: true });
    const namesFile = join(work, 'boroughs.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(namesFile, JSON.stringify(wiki));
    const py = spawnSync('python3', [join(ROOT, 'pipelines', '_lib', 'osmextract.py'),
      '--pbf', pbf, '--out', work, '--config', join(ROOT, 'pipelines', 'munich', 'config.json'),
      '--boroughs', namesFile, '--curation', join(ROOT, 'pipelines', 'munich', 'curation.json')], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (py.status !== 0) throw new Error(`osmextract.py failed (exit ${py.status}) — see output above`);
    const extract = JSON.parse(readFileSync(join(work, 'extract.json'), 'utf8'));
    snap('osm-extract.json', { meta: extract.meta, boroughs: extract.boroughs.map(b => ({ ...b, geometry: undefined })) , pois: extract.pois });

    log('- joining + scoring...');
    const wikiByNorm = new Map(wiki.map(w => [normName(w.name), w]));
    const areas = [];
    for (const b of extract.boroughs) {
      const w = wikiByNorm.get(normName(b.name));
      if (!w) { log(`  ! no census row for OSM borough "${b.name}"`); continue; }
      const areaKm2 = featureAreaKm2(b.geometry);
      areas.push({
        id: `osm:R${b.osmId}`,
        name: w.name,
        fullName: `${w.nr}. ${w.name}`,
        externalIds: { osm: `R${b.osmId}`, wikipediaNr: w.nr },
        centroid: featureCentroid(b.geometry),
        stats: { population: w.population, areaKm2: Math.round(areaKm2 * 10) / 10, placeCount: 0 },
        geometry: b.geometry,
        _polygonForPip: b.geometry
      });
    }
    if (areas.length !== 25) throw new Error(`only ${areas.length}/25 boroughs matched census`);

    const places = extract.pois
      .filter(p => p.name && p.lat != null && p.lon != null)
      .map(p => ({ id: `${p.osmType}/${p.osmId}`, name: p.name, lat: p.lat, lon: p.lon, areaId: null }));

    for (const pl of places) {
      const owner = areas.find(a => pointInFeature([pl.lon, pl.lat], a._polygonForPip));
      if (owner) { owner.stats.placeCount++; pl.areaId = owner.id; }
    }
    // padded bbox caught pizzerias in surrounding towns; the Index ranks Munich only
    const outside = places.filter(p => !p.areaId).length;
    if (outside) log(`  ${outside} pizza places outside Munich city, skipped`);
    const inMunich = places.filter(p => p.areaId);
    snap('places.json', inMunich);

    const summary = writeCity({
      root: ROOT,
      startedAt,
      city: {
        slug: 'munich',
        name: 'Munich',
        sources: [
          { name: `OpenStreetMap — Geofabrik Bavaria extract (${extract.meta.osmExtract})`, url: 'https://download.geofabrik.de/europe/germany/bayern/', what: 'Stadtbezirk boundaries + pizzerias (processed offline with pyosmium)' },
          { name: 'Wikipedia DE — Stadtbezirke Münchens', url: 'https://de.wikipedia.org/wiki/Stadtbezirke_M%C3%BCnchens', what: 'borough populations + areas' }
        ],
        areas: areas.map(({ _polygonForPip, geometry, ...a }) => ({ ...a, geometry: simplifyGeometry(geometry) })),
        places: inMunich
      }
    });

    log(`  wrote ${summary.areas} areas, ${summary.places} places`);
    for (const line of summary.top) log('  ' + line);
  }
};

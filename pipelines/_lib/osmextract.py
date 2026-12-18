#!/usr/bin/env python3
"""Shared offline OSM extractor (Geofabrik .pbf → borough polygons + pizza POIs).

Two stages:
  1. bbox-extract the city area into a small .osm.pbf (cached, keyed on source
     pbf size+mtime)
  2. assemble borough boundary polygons (ring stitching) + collect pizza POIs

Everything comes from the local .pbf: no live network calls.

Usage:
  python3 osmextract.py --pbf data/osm/england-latest.osm.pbf --out data/osm/london-work \
      --config pipelines/london/config.json --boroughs <names.json> [--curation <curation.json>]

config.json (per city):
{
  "bbox":  {"south": .., "west": .., "north": .., "east": ..},   # padded city bbox
  "strip_prefixes": ["london borough of", "royal borough of"],   # from OSM relation names
  "prefer_levels": ["8", "6"],                                   # admin_level priority
  "aliases": [{"wanted": "westminster", "osm": "city of westminster"}],
  "keep_relations": [62428]                                      # always keep these rel ids
}
names.json: list of borough names (dicts with "name" or plain strings), as used by the census source.
"""
import argparse, json, os, re, sys

try:
    from osmium.osm import osm_entity_bits as ENT
except ImportError:
    from osmium import osmNodeType as ENT
from osmium.io import Reader
from osmium import SimpleHandler, SimpleWriter

N, W, R, ALL = ENT.NODE, ENT.WAY, ENT.RELATION, ENT.ALL

PIZZA_AMENITIES = {'restaurant', 'fast_food', 'cafe', 'pub', 'bar', 'biergarten', 'food_court'}
NAME_RE = re.compile(r'pizz', re.I)


def apply_reader(reader, handler):
    try:
        from osmium import apply
        return apply(reader, handler)
    except ImportError:
        return reader.apply(handler)


def tags_of(obj):
    return {t.k: t.v for t in obj.tags} if obj.tags else {}


def is_pizza(tags):
    if any(k.startswith(('disused:', 'abandoned:', 'proposed:')) for k in tags):
        return False
    amenity = tags.get('amenity', '')
    cuisine = tags.get('cuisine', '')
    if 'pizza' in cuisine and (amenity in PIZZA_AMENITIES or not amenity):
        return True
    if NAME_RE.search(tags.get('name', '')) and (amenity in PIZZA_AMENITIES or amenity == ''):
        return True
    return False


class City:
    def __init__(self, cfg):
        self.bbox = cfg['bbox']
        self.strip = [p.lower() for p in cfg.get('strip_prefixes', [])]
        self.prefer = [str(l) for l in cfg.get('prefer_levels', [])]
        self.keep_rels = set(cfg.get('keep_relations', []))
        # canonical map: every known name variant -> canonical (census) name
        self.alias = {}
        for a in cfg.get('aliases', []):
            canon = norm(a['wanted'])
            self.alias[canon] = canon
            self.alias[norm(a['osm'])] = canon

    def in_bbox(self, lat, lon):
        b = self.bbox
        return b['south'] <= lat <= b['north'] and b['west'] <= lon <= b['east']

    def wanted_key(self, census_name):
        """Canonical key for a census/borough name (the join target)."""
        return self.alias.get(norm(census_name), norm(census_name))

    def rel_key(self, name):
        """Canonical key of an OSM relation name: strip admin prefixes, then alias onto the census name."""
        k = norm(name)
        for p in self.strip:
            if k.startswith(p):
                k = k[len(p):].strip()
        return self.alias.get(k, k)


def norm(s):
    s = s.lower().strip()
    s = re.sub(r'^\d{1,2}\.?\s+', '', s)
    s = re.sub(r'\s*\(local authority\)$', '', s)  # UK census suffix on some names
    s = s.replace('straße', 'strasse')
    s = re.sub(r'-\s+', '-', s)
    return re.sub(r'\s+', ' ', s)


def _curation_sets(curation):
    def parse(entries):
        out = set()
        for e in entries or []:
            kind, _, oid = str(e.get('osm', '')).partition('/')
            if kind and oid.isdigit():
                out.add(({'node': 'n', 'way': 'w'}[kind], int(oid)))
        return out
    if not curation:
        return set(), set()
    return parse(curation.get('include')), parse(curation.get('exclude'))


# ---------------------------------------------------------------- stage 1
def extract_bbox(city, pbf_path, out_path, log):
    log('  stage 1a: nodes in bbox...')
    keep_nodes = set()
    writer = SimpleWriter(out_path, ALL)

    class NodeKeeper(SimpleHandler):
        def node(self, node):
            try:
                lat, lon = node.location.lat, node.location.lon
            except Exception:
                return
            if city.in_bbox(lat, lon):
                keep_nodes.add(node.id)
                writer.add_node(node)

    apply_reader(Reader(pbf_path, N), NodeKeeper())
    log(f'    {len(keep_nodes):,} nodes kept')

    log('  stage 1b: ways touching kept nodes...')
    keep_ways = set()

    class WayKeeper(SimpleHandler):
        def way(self, way):
            for n in way.nodes:
                if n.ref in keep_nodes:
                    writer.add_way(way)
                    keep_ways.add(way.id)
                    return

    apply_reader(Reader(pbf_path, W), WayKeeper())
    log(f'    {len(keep_ways):,} ways kept')

    log('  stage 1c: relations referencing kept members...')
    kept_r = [0]

    class RelKeeper(SimpleHandler):
        def relation(self, rel):
            hit = rel.id in city.keep_rels
            if not hit:
                for m in rel.members:
                    if (m.type == 'n' and m.ref in keep_nodes) or (m.type == 'w' and m.ref in keep_ways):
                        hit = True
                        break
            if hit:
                writer.add_relation(rel)
                kept_r[0] += 1

    apply_reader(Reader(pbf_path, R), RelKeeper())
    log(f'    {kept_r[0]:,} relations kept')
    writer.close()


# ---------------------------------------------------------------- stage 2
def process(city, small_path, borough_names, log, curation=None):
    force, drop = _curation_sets(curation)
    wanted = {city.wanted_key(n): [] for n in borough_names}
    boroughs, pois = [], []
    admin_levels = {}

    class Collect(SimpleHandler):
        def node(self, node):
            t = tags_of(node)
            if ('n', node.id) in drop:
                return
            if is_pizza(t) or ('n', node.id) in force:
                try:
                    lat, lon = node.location.lat, node.location.lon
                except Exception:
                    return
                if city.in_bbox(lat, lon):
                    pois.append(dict(osmType='node', osmId=node.id, name=t.get('name', ''),
                                     lat=lat, lon=lon))

        def way(self, way):
            t = tags_of(way)
            if ('w', way.id) in drop:
                return
            if is_pizza(t) or ('w', way.id) in force:
                pois.append(dict(osmType='way', osmId=way.id, name=t.get('name', ''),
                                 lat=None, lon=None, nodeRefs=[n.ref for n in way.nodes]))

        def relation(self, rel):
            t = tags_of(rel)
            if t.get('boundary') != 'administrative':
                return
            key = city.rel_key(t.get('name', ''))
            if key in wanted:
                lvl = t.get('admin_level', '?')
                admin_levels.setdefault(key, set()).add(lvl)
                wanted[key].append(dict(name=t['name'], osmId=rel.id, adminLevel=lvl,
                                        outerWays=[m.ref for m in rel.members
                                                   if m.type == 'w' and m.role in ('outer', '')],
                                        innerWays=[m.ref for m in rel.members
                                                   if m.type == 'w' and m.role == 'inner']))

    apply_reader(Reader(small_path, ALL), Collect())

    # prefer configured admin levels over same-named sub-boundaries (Gemarkungen, wards…)
    def rank(c):
        lvl = c['adminLevel']
        return (city.prefer.index(lvl) if lvl in city.prefer else len(city.prefer),
                int(lvl) if lvl.isdigit() else 99)
    for key, cands in wanted.items():
        cands.sort(key=rank)
        wanted[key] = cands[0] if cands else None

    missing = [k for k, v in wanted.items() if v is None]
    log(f'    boroughs matched: {len(wanted) - len(missing)}/{len(wanted)}'
        + (f'  MISSING: {missing}' if missing else ''))
    log(f'    pizza POIs (nodes+ways): {len(pois)}')

    # resolve coordinates for boundary ways + pizza way member nodes
    need_nodes = set()
    for b in wanted.values():
        if b:
            need_nodes.update(b['outerWays'] + b['innerWays'])
    way_ids = set(need_nodes)
    for p in pois:
        if p['osmType'] == 'way':
            need_nodes.update(p['nodeRefs'])
    way_nodes = {}

    class WayNodes(SimpleHandler):
        def way(self, way):
            if way.id in way_ids:
                way_nodes[way.id] = [n.ref for n in way.nodes]

    apply_reader(Reader(small_path, W), WayNodes())
    for refs in way_nodes.values():
        need_nodes.update(refs)

    node_locs = {}

    class NodeLocs(SimpleHandler):
        def node(self, node):
            if node.id not in need_nodes:
                return
            try:
                node_locs[node.id] = (node.location.lon, node.location.lat)
            except Exception:
                pass

    apply_reader(Reader(small_path, N), NodeLocs())

    for key, b in wanted.items():
        if not b:
            continue
        rings, open_segs = assemble_rings(b['outerWays'], way_nodes, node_locs)
        resolved = len([w for w in b['outerWays'] if w in way_nodes])
        log(f"    {b['name'][:38]:38} R{b['osmId']:<9} lvl={b['adminLevel']:<3} "
            f"outerWays={len(b['outerWays']):>3} resolved={resolved:>3} rings={len(rings)} open={open_segs}")
        if not rings:
            continue
        if len(rings) == 1:
            geom = dict(type='Polygon', coordinates=rings)
        else:
            geom = dict(type='MultiPolygon', coordinates=[[r] for r in rings])
        boroughs.append(dict(name=b['name'], osmId=b['osmId'], adminLevel=b['adminLevel'],
                             geometry=geom, openSegments=open_segs))

    final_pois = []
    for p in pois:
        if p['osmType'] == 'node':
            final_pois.append(dict(osmType='node', osmId=p['osmId'], name=p['name'],
                                   lat=p['lat'], lon=p['lon']))
        else:
            pts = [node_locs[n] for n in p['nodeRefs'] if n in node_locs]
            if not pts:
                continue
            final_pois.append(dict(osmType='way', osmId=p['osmId'], name=p['name'],
                                   lat=sum(y for _, y in pts) / len(pts),
                                   lon=sum(x for x, _ in pts) / len(pts)))
    return boroughs, final_pois


def assemble_rings(way_ids, way_nodes, node_locs):
    """Stitch way segments sharing endpoint nodes into closed rings."""
    segs = [list(way_nodes[w]) for w in way_ids if w in way_nodes and len(way_nodes[w]) >= 2]
    rings, unclosed = [], 0
    while segs:
        seg = segs.pop()
        while True:
            s0, s1 = seg[0], seg[-1]
            hit = None
            for i, o in enumerate(segs):
                o0, o1 = o[0], o[-1]
                if o1 == s0:
                    seg = o + seg[1:]
                elif s1 == o0:
                    seg = seg + o[1:]
                elif o0 == s0:
                    seg = o[::-1] + seg[1:]
                elif o1 == s1:
                    seg = seg + o[-2::-1]
                else:
                    continue
                hit = i
                break
            if hit is None:
                break
            segs.pop(hit)
        if seg[0] == seg[-1]:
            coords = [c for c in (node_locs.get(n) for n in seg) if c]
            if len(coords) > 3 and coords[0] == coords[-1]:
                rings.append(coords)
        else:
            unclosed += 1
    return rings, unclosed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--pbf', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--config', required=True)
    ap.add_argument('--boroughs', required=True)
    ap.add_argument('--curation')
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    log = lambda *a: print(*a, file=sys.stderr, flush=True)
    city = City(json.load(open(args.config)))

    names = json.load(open(args.boroughs))
    names = [n['name'] if isinstance(n, dict) else n for n in names]

    header = Reader(args.pbf, N).header()
    try:
        extract_date = header.with_metadata().get('osmosis_replication_timestamp', 'unknown')
    except Exception:
        extract_date = 'unknown'

    small = os.path.join(args.out, 'city.osm.pbf')
    stamp = small + '.src'
    sig = f"{os.path.getsize(args.pbf)}:{int(os.path.getmtime(args.pbf))}"
    if os.path.exists(small) and os.path.exists(stamp) and open(stamp).read() == sig:
        log(f'- using cached {small}')
    else:
        log('- stage 1: bbox-extracting city area...')
        extract_bbox(city, args.pbf, small, log)
        open(stamp, 'w').write(sig)

    log('- stage 2: boundaries + pizza POIs...')
    curation = json.load(open(args.curation)) if args.curation else None
    boroughs, pois = process(city, small, names, log, curation)

    out = os.path.join(args.out, 'extract.json')
    json.dump(dict(meta=dict(osmExtract=extract_date, bbox=city.bbox,
                             boroughs=len(boroughs), pois=len(pois)),
                   boroughs=boroughs, pois=pois), open(out, 'w'))
    log(f'- wrote {out}: {len(boroughs)} boroughs, {len(pois)} POIs')
    if len(boroughs) < len(names):
        raise SystemExit(f'FAIL: only {len(boroughs)}/{len(names)} borough polygons assembled')


if __name__ == '__main__':
    main()

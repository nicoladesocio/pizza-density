# London refresh pipeline

Produces `public/data/london/` (see `docs/DATA-CONTRACT.md`).
**Offline variant** (since Dec 2026): no Overpass, no Nominatim — the shared
`pipelines/_lib/osmextract.py` does boundaries + pizzerias from a local .pbf.

## Data sources

| # | Source | Endpoint | What is pulled | License |
|---|--------|----------|----------------|---------|
| 1 | Geofabrik England extract | `https://download.geofabrik.de/europe/united-kingdom/england/england-latest.osm.pbf` (~1.6 GB, fetched with `aria2c -x4 -c`) | 33 borough boundary relations (`admin_level=8`) + pizza POIs | ODbL |
| 2 | Nomis (ONS) | `GET https://www.nomisweb.co.uk/api/v01/dataset/NM_2062_1.data.csv?...&geography=E09000001..E09000033&C2021_ACCTYPE_9=0` | 2021 Census usual-resident population per LAD | OGL |

City config (bbox, name prefixes, aliases) lives in `config.json`;
curated place fixes in `curation.json` (see Munich README for the strategy).

## Pipeline steps

```mermaid
flowchart TD
    A[Geofabrik england-latest.osm.pbf] --> B[Stage 1: bbox-extract London → city.osm.pbf]
    B --> C[Stage 2: 33 boundary relations lvl=8 + pizza-tagged nodes/ways]
    C --> D[Assemble boundary rings by stitching way segments]
    E[Nomis: population per GSS code] --> F
    D --> F{join on normalized name + prefix strip + alias}
    C --> G[point-in-polygon: assign place to borough]
    F --> G
    G --> H[store.writeCity: validate contract, derive density + rank]
    H --> I[(SQLite data/pizza.db)]
    H --> J[public/data/london: meta / areas / areas.geojson / places]
```

## Known quirks

- Borough relations are named `London Borough of X` / `Royal Borough of X` →
  `strip_prefixes` in `config.json`; census `Westminster` vs OSM
  `City of Westminster` → alias entry (City of London is NOT aliased).
- `City of London` is `admin_level=8` like the rest, but historically special — no special handling needed.
- London wards are `admin_level=10` and some share name stems → `prefer_levels: ["8"]` wins.
- Padded bbox catches home-counties pizzerias (Essex, Surrey…) → places outside any
  borough polygon are dropped.
- Pizzerias: the shared filter matches `cuisine~pizza` OR `name~pizz` — slightly broader
  than the old Overpass query (cuisine-only), so counts moved a little after migration.
- Census (Nomis) refreshes with new census years; extract weekly → re-run monthly.
- Extract cached in `data/osm/london-work/city.osm.pbf` (invalidated by source .pbf mtime).

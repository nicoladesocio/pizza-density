# Munich refresh pipeline

Produces `public/data/munich/` (see `docs/DATA-CONTRACT.md`).
This is the **offline** pipeline variant: no Overpass/Nominatim calls at all.

## Data sources

| # | Source | Endpoint | What is pulled | License |
|---|--------|----------|----------------|---------|
| 1 | Geofabrik Bavaria extract | `https://download.geofabrik.de/europe/germany/bayern/bayern-latest.osm.pbf` (~0.8 GB, refreshed weekly by Geofabrik; fetched with `aria2c -x4 -c`) | Stadtbezirk boundary relations + ways, pizza POIs | ODbL |
| 2 | Wikipedia DE "Stadtbezirke Münchens" | `de.wikipedia.org/w/api.php?action=parse&page=Stadtbezirke_M%C3%BCnchens&section=2` | population + area for the 25 Stadtbezirke (table scrape) | CC-BY-SA |

## Pipeline steps

```mermaid
flowchart TD
    A[Geofabrik bayern-latest.osm.pbf] --> B[Stage 1: bbox-extract Munich → muenchen.osm.pbf]
    B --> C[Stage 2: collect 25 boundary relations lvl=9 + pizza-tagged nodes/ways]
    C --> D[Assemble boundary rings by stitching way segments]
    E[Wikipedia: population per borough] --> F
    D --> F{join on normalized name + alias}
    C --> G[point-in-polygon: assign place to borough]
    F --> G
    G --> H[store.writeCity: validate contract, derive density + rank]
    H --> I[(SQLite data/pizza.db)]
    H --> J[public/data/munich: meta / areas / areas.geojson / places]
```

Stage 1–2 are done by the shared `pipelines/_lib/osmextract.py` (pyosmium), configured
via `config.json` (bbox, admin levels, name aliases); `index.js` (Node) does census,
join, scoring via the shared `_lib` — identical math to the London pipeline.

## Prerequisites (one-time, Alpine)

```sh
pkg-install build-base python3-dev libosmium-dev protozero-dev boost-dev expat-dev cmake aria2
export CMAKE_POLICY_VERSION_MINIMUM=3.5   # CMake 4 vs old pyosmium CMakeLists
python3 -m pip install --no-build-isolation "osmium==3.7.0"   # 4.x needs scikit-build; 2.x too old
```

## Known quirks (verified 2026-12-17)

- Munich Stadtbezirke are **`admin_level=9`** (city itself is 6). Same-named
  Gemarkungen (`admin_level=10`) exist → pipeline prefers lvl 9 explicitly.
- OSM name `Aubing-Lochhausen-Langwied` vs Wikipedia `Aubing-Lochhausen-Langwied-Freiham`
  → alias in `config.json` + `index.js`.
- pyosmium 3.7 quirks (all handled in `_lib/osmextract.py`): no `.filter` module, no `object_ids` random access, no bitwise enum
  `|`, and `SimpleWriter` uses `add_node/add_way/add_relation` — all handled in `extract.py`.
- Boundary ways with exactly 2 nodes are legitimate straight segments: ring stitcher
  must keep `len >= 2` (excluding them breaks 21/25 boroughs).
- Wikipedia name cells can contain markup: strip may inject spaces after hyphens →
  normalizer collapses `-\s+`.
- The padded bbox (south 48.03 / west 11.28 / north 48.32 / east 11.80) catches pizzerias
  in surrounding towns (Dachau, Vaterstetten…) → places not inside any borough are dropped.
- Geofabrik throttles single connections hard; use `aria2c -c -x4` (~3 MB/s vs ~100 KB/s).
- Extract is cached at `data/osm/munich-work/muenchen.osm.pbf`, invalidated by
  (size, mtime) of the source .pbf.
- Full refresh ≈ 30 s with cache; first run ≈ 10 min (stage 1 = 3 passes over the .pbf).
- Census table refreshes ~yearly; Geofabrik weekly → re-run monthly.

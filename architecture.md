# Size Estimates & Storage Architecture

> Status: **planning document** — decisions below are agreed unless marked **OPEN**.
> Unit costs are *measured* from the London and Munich pipelines (Dec 2026), not guessed.

---

## 1. Goal

Scale Pizza Density from 2 cities to worldwide:
~15,000 cities (population ≥ 50k) + ~80 country editions, refreshed weekly,
served fast, without turning into an ops nightmare.

Coverage model:

- **City editions** → top ~15k cities, ranked districts/boroughs.
- **Country editions** → every country's sensible lowest administrative tier
  (UK LADs ~400, German Kreise ~1,100, US counties 3,143, …).
- Together these contain **every person on Earth inside some ranked area** —
  no need (and no way; see §6) to ever store the ~4M small populated places.

---

## 2. Measured unit costs (London + Munich, actual files)

| One thing | Contains | Measured size |
|---|---|---|
| 1 pizza place row | osm ref, name, lat, lon, area_id, matched_by | ~150 B (JSON), 134–136 B measured |
| 1 district row | name, centroid, population, counts, density, rank | ~400 B |
| 1 district polygon (simplified) | ~130 vertices @ ~25 B/vertex | ~3.5 KB |
| 1 city `city.osm.pbf` (derived, temp) | bbox extract of country pbf | 61 MB (Munich) / 173 MB (London) |

Measured per-city pages: **Munich 130 KB, London 324 KB** of static JSON total.
Measured per-city polygons: Munich 3,037 vertices, London 4,856.

---

## 3. Per-city storage inventory (target tier: mid-size city ≈ 30 districts, ≈ 1,000 places)

### In the database (DuckDB)

| Table | Holds | Rows/city | Size/row | Size/city |
|---|---|---|---|---|
| `admin_areas` | district attributes + stats + rank | 30 | 400 B | ~12 KB |
| `admin_geom` LOD1 | map shape, simplified | 30 | 3.5 KB | ~105 KB |
| `admin_geom` LOD2 | shape, less simplified (zoom view) | 30 | 5 KB | ~150 KB |
| `places` | pizza places | 1,000 | 150 B | ~150 KB |
| `place_history` | places per weekly run (open/close diffs) | 1,000 | 100 B | ~100 KB/yr |
| `curation` | manual place fixes with reason | ~3 | 150 B | ~0.5 KB |
| `runs` | refresh audit log | ~50/yr | 200 B | ~10 KB/yr |
| **Total** | | | | **≈ 0.4 MB/city** (Munich ~0.2, NYC-class ~2) |

### On disk / CDN as generated files (see §5 for which ones exist)

| File | Content | Size |
|---|---|---|
| `meta.json` | city, sources, dates, data version | ~2 KB |
| `areas.json` | district table | 10–15 KB |
| `areas.geojson` *(or tiles)* | district shapes | 75–120 KB |
| `places.json` | pin list | 45–200 KB |
| `city.html` | the page | ~25 KB |
| **Total** | | **≈ 160–360 KB/city** |

### Temporary during a refresh (deleted after)

| Item | Size |
|---|---|
| `city.osm.pbf` derived from country extract | 50–200 MB |
| `extract.json` intermediate | 1–5 MB |

---

## 4. Worldwide totals (15k cities + 80 country editions)

| Store | Math | Total | Notes |
|---|---|---|---|
| DuckDB | 15k × ~0.4 MB + country editions | **~10 GB** | DuckDB is comfortable at 100× this |
| Static files | 15k × ~250 KB | **~4 GB** (head cities pre-baked; tail on-demand ⇒ less) | |
| OSM country extracts | ~60 Geofabrik files, shared by all cities of a country | **~70 GB** | re-downloaded weekly (Geofabrik cadence) |
| Derived city pbfs | | **0** by design | ephemeral: derive → insert → delete |
| Vector tile store | mostly generated on-demand | **0–30 GB** | pre-generate only if traffic demands |

Pod check: 1.2 TB free disk → **10×+ headroom for the whole world.**
Weekly refresh compute: ~1–2 min/city from a cached country extract
⇒ ~250–500 CPU-hours for 15k cities → overnight batch with modest parallelism.

---

## 5. Architectural decisions

### DECIDED — DuckDB is the source of truth
Single embedded file, zero ops, real spatial/analytic SQL, cross-city aggregation.
Replaces today's small SQLite + per-city JSON as the origin of truth.

### DECIDED — Hybrid serving: statics as a *cache layer*, not the product
- **Static/generated files serve the 99% of traffic** that is "open a known
  city's page" (head cities pre-baked after each run).
- **The tail is generated on first request from DuckDB, then cached on the CDN**
  until the next data version. No storing 50k files nobody visits.
- **A JSON API over DuckDB serves every question that is not pre-baked**:
  search, world rankings, filters, the world map, future third-party API product.
- "Static" = precomputed database answers duplicated as files. Never the origin.

### DECIDED — Geometry becomes vector tiles at scale
- City pages (≤ few hundred polygons): simplified GeoJSON is fine today.
- **Country editions: static GeoJSON would ship ~4 MB per page view** (DE = 1,100
  Kreise). Vector tiles (generated from DuckDB, per data version) make the per-view
  size **~0.5 MB independent of area count**, and solve zoom-gating for free
  (polygons only appear at sensible zooms; below that, coarser LOD).
- JSON polygon downloads are retired for country-scale pages.

### DECIDED — OSM data acquisition: offline Geofabrik extracts (no live Overpass)
- One `.osm.pbf` per country (Geofabrik, weekly snapshots), fetched with
  `aria2c -x4 -c` (single connection is throttled to ~100 KB/s; 4 connections ~3 MB/s).
- An **extract registry** (`extracts.json`: region, url, sha256, snapshot date)
  makes every run reproducible and enables incremental updates: only re-derive
  regions whose extract changed.
- Shared `osmextract.py` (pyosmium) does: country pbf → city/country sub-extract
  → boundary rings + pizza POIs. Proven for Munich (Bavaria, 0.8 GB) and
  London (England, 1.6 GB).

### DECIDED — Per-capita metrics require a census adapter per country
- **Density (places/km²) works everywhere with zero census data.**
- Free small-area census APIs exist for ~35–40 countries (Nomis/ONS ✓ done,
  Eurostat members, US, JP, …). Rollout = N tiny adapters, not N pipelines.
- Countries without open census are density-only editions.

### OPEN — Refresh granularity: per country or per city?
Two candidate loop designs for the weekly scheduler:

| | Loop over COUNTRIES | Loop over CITIES |
|---|---|---|
| Flow | download extract → derive **all** its cities + country edition in one batch | per city: ensure country extract (download if missing) → derive one city |
| Download cost | one per country, obviously shared | same (extract cached on disk) — identical in practice |
| Failure isolation | one bad city fails the country batch unless wrapped | one city = one job, retries cheap |
| Incremental re-run | "England changed → rebuild all 60 UK cities" (good: they *do* share the extract) | rebuild only cities flagged stale |
| Parallelism | ~60 fat jobs (uneven: US/DE huge, Malta tiny) | ~15k small jobs (uniform, queue-friendly) |
| Simplicity | simpler bookkeeping (registry keyed by country) | needs stale-flag logic per city |

**Current lean: hybrid — schedule per country batch, run per-city jobs inside it.**
Each country batch = (1) fetch extract (2) build country edition (3) fan out city
jobs from the cached extract (4) upsert + mark data version. The city-level jobs
keep retries/observability simple; the country grouping keeps pbf caching warm.
**Decision deferred until the scheduler exists (Phase 4).**

### DECIDED — Data versioning
Every run stamps `data_version = <extract sha prefix> + <run date>`. Statics,
tiles and API responses carry it; CDN caches bust per version. Enables
"what opened/closed since last month" (content gold) from `place_history`.

---

## 6. Explicit non-goals (worldwide reality checks)

1. **~4M small populated places are out.** OSM has `place=*` nodes but no boundary
   polygons for villages; ranking needs polygons. Also statistically meaningless
   below a few places. Country editions already cover these territories.
2. **No per-user live map features requiring >10k req/s until tiles move to a
   tile server / CDN** — architecture unchanged, just relocate tile storage.
3. **Ratings/review data stays out** (paywalled everywhere; supply density is the product).

---

## 7. Phasing (unchanged from plan discussion)

1. Extract registry + `fetch` command + ephemeral derived caches
2. DuckDB schema + write/derive; pages read from API base with static fallback
3. Region mode in `osmextract.py` (all admin units at level set) + zoom-gated
   country page → Germany-wide density pilot (~1,100 Kreise, no census needed)
4. Census adapters (Regionaldatenbank DE, NRS/NISRA, …) + refresh scheduler
   (deciding the per-country vs per-city question above in practice)
5. City-per-city rollout reusing shared country extracts toward 15k cities

---

*Measured on 2026-12-17 (London 33 areas / 1,479 places; Munich 25 / 334).*

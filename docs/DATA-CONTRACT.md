# Data Contract v1

The **only** interface between refresh pipelines and the app. Pipelines write it;
the app reads it. Nothing else crosses the boundary.

Location: `public/data/<slug>/` — static files, committed to the repo, served as-is.

## Files

| File | Purpose |
|---|---|
| `meta.json` | provenance: what, when, from where |
| `areas.json` | ranked area table (boroughs, quartiers, wards…) |
| `areas.geojson` | one polygon per area, linked by `id` |
| `places.json` | points, linked to areas by `areaId` |

## Coordinate order (read this twice)

- `areas[].centroid`, `places[].lat/lon` → **`[lat, lon]`** / explicit fields (Leaflet-friendly)
- `areas.geojson` geometry coordinates → **`[lon, lat]`** (GeoJSON spec, non-negotiable)

## meta.json

```json
{
  "schemaVersion": 1,
  "slug": "london",
  "name": "London",
  "updatedAt": "ISO-8601",
  "startedAt": "ISO-8601",
  "sources": [{ "name": "OpenStreetMap — Geofabrik England extract (2026-12-16)", "url": "https://download.geofabrik.de/europe/united-kingdom/england/", "what": "pizzerias" }],
  "primaryMetric": "stats.densityPerKm2"
}
```

## areas.json — array of

```json
{
  "id": "E09000007",
  "name": "Southwark",
  "fullName": "London Borough of Southwark",
  "externalIds": { "gss": "E09000007", "osm": "R188561" },
  "centroid": [51.468, -0.076],
  "stats": {
    "population": 305402,
    "areaKm2": 35.0,
    "placeCount": 78,
    "densityPerKm2": 2.23,
    "per1000Residents": 0.26
  },
  "rank": 3
}
```

Rules:
- `id` unique per city; stable string (GSS code preferred, else `osm:R123`)
- `stats.placeCount`, `stats.areaKm2` **required**; `population` optional (metrics degrade gracefully)
- `stats.densityPerKm2`, `stats.per1000Residents`, `rank` are **derived by the store**, not by pipelines
- `rank`: 1-based on `primaryMetric`, descending; `null` if unrankable
- Array sorted by `rank` (unranked last)
- Extra `stats` fields allowed (e.g. `perPlayground1kKids`) — additive only

## areas.geojson

`FeatureCollection`, one Feature per area:

```json
{ "type": "Feature",
  "properties": { "id": "E09000007", "name": "Southwark", "rank": 3, "densityPerKm2": 2.23 },
  "geometry": { "type": "MultiPolygon", "coordinates": [] } }
```

- Simplified geometry (store requires pipelines to simplify; ≤~150 pts/ring)
- `properties.id` **must** match `areas.json` id

## places.json — array of

```json
{ "id": "node/252440275", "name": "Pizzeria Baffetto", "lat": 41.8963, "lon": 12.4618, "areaId": "E09000007" }
```

- `id` stable (OSM `type/id` preferred)
- `areaId` nullable (point outside every area)

## What pipelines must implement

`pipelines/<slug>/index.js`:

```js
export default {
  slug: 'london',
  async refresh(ctx) {
    // ctx: { log, snapshot(name, obj), ...shared libs }
    // return nothing; instead CALL store.writeCity({ root, city, startedAt })
    // with city = { slug, name, sources, areas: [{id,name,fullName,externalIds,centroid,stats:{population,areaKm2,placeCount},geometry}], places: [{id,name,lat,lon,areaId}] }
  }
};
```

The store validates, derives metrics/rank, writes DB + the 4 files above.
If `writeCity` throws, the run failed — exit non-zero.
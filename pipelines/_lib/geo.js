const KM_PER_DEG_LAT = 110.574;

export function ringAreaKm2(ring) {
  const lat0 = ring.reduce((s, c) => s + c[1], 0) / ring.length;
  const kx = KM_PER_DEG_LAT * Math.cos(lat0 * Math.PI / 180) * 111.32 / 110.574;
  let a = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    a += (ring[i + 1][0] * kx) * (ring[i][1] * KM_PER_DEG_LAT)
       - (ring[i][0] * kx) * (ring[i + 1][1] * KM_PER_DEG_LAT);
  }
  return Math.abs(a / 2);
}

function toPolygons(geometry) {
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

export function featureAreaKm2(geometry) {
  let total = 0;
  for (const poly of toPolygons(geometry)) {
    if (!poly.length) continue;
    total += ringAreaKm2(poly[0]);
    for (let i = 1; i < poly.length; i++) total -= ringAreaKm2(poly[i]);
  }
  return total;
}

export function featureCentroid(geometry) {
  const polys = toPolygons(geometry);
  let best = null, bestArea = -1;
  for (const poly of polys) {
    const a = ringAreaKm2(poly[0]);
    if (a > bestArea) { bestArea = a; best = poly[0]; }
  }
  let x = 0, y = 0;
  for (const [lon, lat] of best) { x += lon; y += lat; }
  return [y / best.length, x / best.length]; // [lat, lon]
}

export function pointInFeature(pt, geometry) {
  const [lon, lat] = pt;
  for (const poly of toPolygons(geometry)) {
    let inside = false;
    for (let r = 0; r < poly.length; r++) {
      const ring = poly[r];
      let hit = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) hit = !hit;
      }
      if (r === 0) inside = hit;
      else if (hit) { inside = false; break; }
    }
    if (inside) return true;
  }
  return false;
}

export function simplifyGeometry(geometry, maxPtsPerRing = 150) {
  const simplifyRing = ring => {
    const step = Math.max(1, Math.ceil(ring.length / maxPtsPerRing));
    const out = ring.filter((_, i) => i % step === 0);
    const f = ring[0], l = out[out.length - 1];
    if (l[0] !== f[0] || l[1] !== f[1]) out.push(f);
    return out;
  };
  return {
    type: 'MultiPolygon',
    coordinates: toPolygons(geometry).map(poly => poly.map(simplifyRing))
  };
}
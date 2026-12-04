const fs = require('fs');
const d3 = require('d3');
const topojsonClient = require('topojson-client');
const topojsonServer = require('topojson-server');
const topojsonSimplify = require('topojson-simplify');

const world = JSON.parse(fs.readFileSync('world-data-50m.json', 'utf8'));
const admin = JSON.parse(fs.readFileSync('admin-regions.json', 'utf8'));

const worldFeatures = topojsonClient.feature(world, world.objects.countries).features
  .map((f, idx) => ({ ...f, _origIndex: idx }))
  .filter(f => f.properties.name && f.properties.name !== 'Antarctica');

const adminByCountry = new Map();
for (const f of admin.features) {
  const key = f.properties.admin;
  if (!adminByCountry.has(key)) adminByCountry.set(key, []);
  adminByCountry.get(key).push(f);
}

// Known approximate capital coordinates [lon, lat] for admin-1 countries
const CAPITAL_COORDS = {
  'Russia': [37.6173, 55.7558],
  'United States of America': [-77.0369, 38.9072],
  'China': [116.4074, 39.9042],
  'India': [77.2090, 28.6139],
  'Brazil': [-47.9292, -15.7801],
  'Canada': [-75.6972, 45.4215],
  'Australia': [149.1300, -35.2809],
  'Argentina': [-58.3816, -34.6037],
  'Algeria': [3.0588, 36.7538],
  'Egypt': [31.2357, 30.0444],
  'Mongolia': [106.9057, 47.8864],
  'Libya': [13.1913, 32.8872],
  'Sudan': [32.5599, 15.5007],
  'Kazakhstan': [71.4491, 51.1605],
  'Saudi Arabia': [46.6753, 24.7136],
};

function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = ((yi > pt[1]) !== (yj > pt[1])) &&
      (pt[0] < (xj - xi) * (pt[1] - yi) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonRings(pt, rings) {
  if (!pointInRing(pt, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(pt, rings[i])) return false;
  }
  return true;
}

function pointInGeo(pt, geom) {
  if (geom.type === 'Polygon') return pointInPolygonRings(pt, geom.coordinates);
  if (geom.type === 'MultiPolygon') return geom.coordinates.some(poly => pointInPolygonRings(pt, poly));
  return false;
}

function ringBBox(ring) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of ring) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function ringArea2D(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  }
  return a / 2;
}

// Clip a single ring against half-plane: a*x + b*y <= c
function clipRingHalfPlane(ring, a, b, c) {
  if (ring.length < 3) return [];
  const out = [];
  const n = ring.length;
  const inside = p => (a * p[0] + b * p[1] - c) <= 1e-9;
  const intersect = (p1, p2) => {
    const d1 = a * p1[0] + b * p1[1] - c;
    const d2 = a * p2[0] + b * p2[1] - c;
    const denom = d1 - d2;
    if (Math.abs(denom) < 1e-12) return [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
    const t = d1 / denom;
    return [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])];
  };

  let prev = ring[n - 1];
  let prevIn = inside(prev);
  for (let i = 0; i < n; i++) {
    const curr = ring[i];
    const currIn = inside(curr);
    if (currIn) {
      if (!prevIn) out.push(intersect(prev, curr));
      out.push(curr);
    } else if (prevIn) {
      out.push(intersect(prev, curr));
    }
    prev = curr;
    prevIn = currIn;
  }
  if (out.length < 3) return [];
  // Ensure closed ring
  const first = out[0], last = out[out.length - 1];
  if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-9) {
    out.push([first[0], first[1]]);
  }
  return out;
}

// Clip a GeoJSON Polygon/MultiPolygon against a Voronoi cell (bisectors with all other sites)
function clipGeoToVoronoiCell(geom, site, allSites) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  const resultPolys = [];

  for (const poly of polys) {
    let outer = poly[0];
    if (outer.length > 1 && outer[0][0] === outer[outer.length - 1][0] && outer[0][1] === outer[outer.length - 1][1]) {
      outer = outer.slice(0, -1);
    }
    let clippedOuter = outer;
    for (const other of allSites) {
      if (other === site) continue;
      // Bisector: points closer to site than other:
      // (x - sx)^2 + (y - sy)^2 <= (x - ox)^2 + (y - oy)^2
      // 2*(ox - sx)*x + 2*(oy - sy)*y <= ox^2 + oy^2 - sx^2 - sy^2
      const a = 2 * (other[0] - site[0]);
      const b = 2 * (other[1] - site[1]);
      const c = (other[0] * other[0] + other[1] * other[1]) - (site[0] * site[0] + site[1] * site[1]);
      clippedOuter = clipRingHalfPlane(clippedOuter, a, b, c);
      if (clippedOuter.length < 4) break;
      clippedOuter = clippedOuter.slice(0, -1);
    }
    if (clippedOuter.length >= 3) {
      const closedOuter = [...clippedOuter, clippedOuter[0]];
      if (Math.abs(ringArea2D(closedOuter)) < 1e-6) continue;
      // Also clip holes if any
      const holes = [];
      for (let h = 1; h < poly.length; h++) {
        let hole = poly[h];
        if (hole.length > 1 && hole[0][0] === hole[hole.length - 1][0] && hole[0][1] === hole[hole.length - 1][1]) {
          hole = hole.slice(0, -1);
        }
        let clippedHole = hole;
        for (const other of allSites) {
          if (other === site) continue;
          const a = 2 * (other[0] - site[0]);
          const b = 2 * (other[1] - site[1]);
          const c = (other[0] * other[0] + other[1] * other[1]) - (site[0] * site[0] + site[1] * site[1]);
          clippedHole = clipRingHalfPlane(clippedHole, a, b, c);
          if (clippedHole.length < 4) break;
          clippedHole = clippedHole.slice(0, -1);
        }
        if (clippedHole.length >= 3) {
          const closedHole = [...clippedHole, clippedHole[0]];
          if (Math.abs(ringArea2D(closedHole)) >= 1e-6) holes.push(closedHole);
        }
      }
      resultPolys.push([closedOuter, ...holes]);
    }
  }

  if (resultPolys.length === 0) return null;
  if (resultPolys.length === 1) return { type: 'Polygon', coordinates: resultPolys[0] };
  return { type: 'MultiPolygon', coordinates: resultPolys };
}

function deterministicRand(seedStr) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6D2B79F5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateSeeds(feature, k) {
  const rand = deterministicRand(feature.properties.name);
  const [[minX, minY], [maxX, maxY]] = d3.geoBounds(feature);
  const candidates = [];
  const maxTries = k * 80;
  for (let i = 0; i < maxTries && candidates.length < k * 15; i++) {
    const x = minX + rand() * (maxX - minX);
    const y = minY + rand() * (maxY - minY);
    if (pointInGeo([x, y], feature.geometry)) {
      candidates.push([x, y]);
    }
  }
  if (candidates.length < k) return null;

  // Farthest-point sampling for even spread
  const seeds = [candidates[0]];
  while (seeds.length < k) {
    let best = null, bestDist = -1;
    for (const c of candidates) {
      let minD = Infinity;
      for (const s of seeds) {
        const d = (c[0] - s[0]) ** 2 + (c[1] - s[1]) ** 2;
        if (d < minD) minD = d;
      }
      if (minD > bestDist) {
        bestDist = minD;
        best = c;
      }
    }
    if (!best) break;
    seeds.push(best);
  }
  return seeds;
}

function directionLabel(pt, center) {
  const dx = pt[0] - center[0];
  const dy = pt[1] - center[1];
  const dist = Math.hypot(dx, dy);
  if (dist < 0.8) return 'Central';
  const angle = Math.atan2(dy, dx) * 180 / Math.PI;
  if (angle >= -22.5 && angle < 22.5) return 'Eastern';
  if (angle >= 22.5 && angle < 67.5) return 'Northeastern';
  if (angle >= 67.5 && angle < 112.5) return 'Northern';
  if (angle >= 112.5 && angle < 157.5) return 'Northwestern';
  if (angle >= 157.5 || angle < -157.5) return 'Western';
  if (angle >= -157.5 && angle < -112.5) return 'Southwestern';
  if (angle >= -112.5 && angle < -67.5) return 'Southern';
  return 'Southeastern';
}

function crossesAntimeridian(geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (const poly of polys) {
    const [minX, , maxX] = ringBBox(poly[0]);
    if (maxX - minX > 180) return true;
  }
  return false;
}

const territoryFeatures = [];

for (const f of worldFeatures) {
  const countryName = f.properties.name;
  const displayCountryName = countryName === 'United States of America' ? 'United States' : countryName;

  if (adminByCountry.has(countryName)) {
    const regions = adminByCountry.get(countryName);
    const capCoord = CAPITAL_COORDS[countryName];
    let bestCapIdx = 0;
    let bestCapDist = Infinity;
    regions.forEach((r, idx) => {
      if (capCoord) {
        const c = d3.geoCentroid(r);
        const d = Math.hypot(c[0] - capCoord[0], c[1] - capCoord[1]);
        if (d < bestCapDist) {
          bestCapDist = d;
          bestCapIdx = idx;
        }
      }
    });
    regions.forEach((r, idx) => {
      territoryFeatures.push({
        type: 'Feature',
        properties: {
          name: r.properties.name,
          admin: displayCountryName,
          isCapital: idx === bestCapIdx,
          countryIndex: f._origIndex,
        },
        geometry: r.geometry,
      });
    });
    continue;
  }

  const area = d3.geoArea(f);
  if (area > 0.002 && !crossesAntimeridian(f.geometry)) {
    const k = Math.min(10, Math.max(2, Math.round(Math.sqrt(area / 0.002) * 1.8)));
    const seeds = generateSeeds(f, k);
    if (seeds && seeds.length >= 2) {
      const countryCenter = d3.geoCentroid(f);
      const parts = [];
      for (const site of seeds) {
        const geom = clipGeoToVoronoiCell(f.geometry, site, seeds);
        if (geom) parts.push({ site, geom });
      }
      if (parts.length >= 2) {
        // Pick the part closest to countryCenter as capital
        let capIdx = 0, minD = Infinity;
        parts.forEach((p, idx) => {
          const c = d3.geoCentroid({ type: 'Feature', properties: {}, geometry: p.geom });
          const d = Math.hypot(c[0] - countryCenter[0], c[1] - countryCenter[1]);
          if (d < minD) { minD = d; capIdx = idx; }
        });
        const usedNames = new Map();
        parts.forEach((p, idx) => {
          const c = d3.geoCentroid({ type: 'Feature', properties: {}, geometry: p.geom });
          const dir = idx === capIdx ? 'Central' : directionLabel(c, countryCenter);
          const count = (usedNames.get(dir) || 0) + 1;
          usedNames.set(dir, count);
          const subName = count > 1 ? `${dir} ${displayCountryName} ${count}` : `${dir} ${displayCountryName}`;
          territoryFeatures.push({
            type: 'Feature',
            properties: {
              name: subName,
              admin: displayCountryName,
              isCapital: idx === capIdx,
              countryIndex: f._origIndex,
            },
            geometry: p.geom,
          });
        });
        continue;
      }
    }
  }

  // Fallback / small country: keep as 1 territory
  territoryFeatures.push({
    type: 'Feature',
    properties: {
      name: displayCountryName,
      admin: displayCountryName,
      isCapital: true,
      countryIndex: f._origIndex,
    },
    geometry: f.geometry,
  });
}

function fixPolygonWinding(geom) {
  if (!geom) return null;
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  const fixed = [];
  for (const poly of polys) {
    if (!poly.length || poly[0].length < 4) continue;
    let outer = poly[0];
    let outerArea = d3.geoArea({ type: 'Polygon', coordinates: [outer] });
    if (outerArea > Math.PI * 2) {
      outer = [...outer].reverse();
      outerArea = d3.geoArea({ type: 'Polygon', coordinates: [outer] });
    }
    if (!Number.isFinite(outerArea) || outerArea <= 0 || outerArea > Math.PI * 2) continue;
    const holes = [];
    for (let i = 1; i < poly.length; i++) {
      let hole = poly[i];
      if (hole.length < 4) continue;
      let combinedArea = d3.geoArea({ type: 'Polygon', coordinates: [outer, hole] });
      if (combinedArea > outerArea) {
        hole = [...hole].reverse();
        combinedArea = d3.geoArea({ type: 'Polygon', coordinates: [outer, hole] });
      }
      if (Number.isFinite(combinedArea) && combinedArea > 0 && combinedArea <= outerArea) {
        holes.push(hole);
      }
    }
    fixed.push([outer, ...holes]);
  }
  if (!fixed.length) return null;
  return fixed.length === 1
    ? { type: 'Polygon', coordinates: fixed[0] }
    : { type: 'MultiPolygon', coordinates: fixed };
}

console.log(`Total sub-territories generated: ${territoryFeatures.length}`);

// Fix winding before topology construction
for (const f of territoryFeatures) {
  f.geometry = fixPolygonWinding(f.geometry) || f.geometry;
}

// Build quantized + simplified TopoJSON
const fc = { type: 'FeatureCollection', features: territoryFeatures };
let topology = topojsonServer.topology({ territories: fc }, 1e4);
topology = topojsonSimplify.presimplify(topology);
topology = topojsonSimplify.simplify(topology, 3e-4);

// Re-check extracted features after simplification and fix any ring whose winding flipped
{
  const postFeatures = topojsonClient.feature(topology, topology.objects.territories).features;
  let fixedCount = 0;
  for (const f of postFeatures) {
    if (d3.geoArea(f) > 1.0) {
      f.geometry = fixPolygonWinding(f.geometry) || f.geometry;
      fixedCount++;
    }
  }
  if (fixedCount > 0) {
    console.log(`Fixed ${fixedCount} inverted geometries after simplification`);
    topology = topojsonServer.topology({ territories: { type: 'FeatureCollection', features: postFeatures } }, 1e4);
  }
}

// Compute hybrid adjacency with shared border length filtering
const geoms = topology.objects.territories.geometries;
const topoNeighbors = topojsonClient.neighbors(geoms);
const extracted = topojsonClient.feature(topology, topology.objects.territories).features;

function sampleSegments(geom, stepDeg = 0.06) {
  const pts = [];
  let perim = 0;
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (const poly of polys) {
    for (const ring of poly) {
      for (let k = 0; k < ring.length - 1; k++) {
        const a = ring[k], b = ring[k + 1];
        const midLat = ((a[1] + b[1]) * 0.5) * Math.PI / 180;
        const dx = (b[0] - a[0]) * Math.cos(midLat);
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy);
        if (len < 1e-6) continue;
        perim += len;
        const steps = Math.max(1, Math.ceil(len / stepDeg));
        const subLen = len / steps;
        for (let s = 0; s < steps; s++) {
          const t = (s + 0.5) / steps;
          pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, subLen]);
        }
      }
    }
  }
  return { pts, perim };
}

const bboxes = extracted.map(f => {
  const [[minX, minY], [maxX, maxY]] = d3.geoBounds(f);
  return [minX, minY, maxX, maxY];
});
const segData = extracted.map(f => sampleSegments(f.geometry));

const candidateSets = topoNeighbors.map(list => new Set(list));
const PAD = 0.16;
const DIST_SQ = 0.12 * 0.12;

for (let i = 0; i < extracted.length; i++) {
  const bi = bboxes[i];
  const pi = segData[i].pts;
  for (let j = i + 1; j < extracted.length; j++) {
    if (candidateSets[i].has(j)) continue;
    const bj = bboxes[j];
    if (bi[2] + PAD < bj[0] || bj[2] + PAD < bi[0] || bi[3] + PAD < bj[1] || bj[3] + PAD < bi[1]) continue;
    const pj = segData[j].pts;
    let touch = false;
    for (let a = 0; a < pi.length && !touch; a++) {
      const ax = pi[a][0], ay = pi[a][1];
      for (let b = 0; b < pj.length; b++) {
        const dx = ax - pj[b][0], dy = ay - pj[b][1];
        if (dx * dx + dy * dy <= DIST_SQ) {
          touch = true;
          break;
        }
      }
    }
    if (touch) {
      candidateSets[i].add(j);
      candidateSets[j].add(i);
    }
  }
}

// Measure shared border length for every candidate pair
const sharedMatrix = Array.from({ length: extracted.length }, () => new Map());
const BORDER_SQ = 0.10 * 0.10;

for (let i = 0; i < extracted.length; i++) {
  const pi = segData[i].pts;
  for (const j of candidateSets[i]) {
    if (j <= i) continue;
    const pj = segData[j].pts;
    let lenI = 0;
    for (let a = 0; a < pi.length; a++) {
      const ax = pi[a][0], ay = pi[a][1];
      for (let b = 0; b < pj.length; b++) {
        const dx = ax - pj[b][0], dy = ay - pj[b][1];
        if (dx * dx + dy * dy <= BORDER_SQ) {
          lenI += pi[a][2];
          break;
        }
      }
    }
    let lenJ = 0;
    for (let b = 0; b < pj.length; b++) {
      const bx = pj[b][0], by = pj[b][1];
      for (let a = 0; a < pi.length; a++) {
        const dx = bx - pi[a][0], dy = by - pi[a][1];
        if (dx * dx + dy * dy <= BORDER_SQ) {
          lenJ += pj[b][2];
          break;
        }
      }
    }
    const sharedLen = Math.min(lenI, lenJ);
    if (sharedLen > 0) {
      sharedMatrix[i].set(j, sharedLen);
      sharedMatrix[j].set(i, sharedLen);
    }
  }
}

// Filter to relatively long borders (>= 10% of the smaller territory's perimeter, or >= 1.5 deg),
// keeping each territory's single longest neighbor as fallback if none pass.
const MIN_BORDER_FRAC = 0.10;
const LONG_BORDER_ABS = 1.5;
const finalAdj = Array.from({ length: extracted.length }, () => new Map());

for (let i = 0; i < extracted.length; i++) {
  const entries = [...sharedMatrix[i].entries()].sort((a, b) => b[1] - a[1]);
  if (!entries.length) continue;
  let kept = 0;
  for (const [j, len] of entries) {
    const minPerim = Math.min(segData[i].perim, segData[j].perim) || 1;
    if (len / minPerim >= MIN_BORDER_FRAC || len >= LONG_BORDER_ABS) {
      finalAdj[i].set(j, len);
      finalAdj[j].set(i, len);
      kept++;
    }
  }
  if (kept === 0) {
    const [bestJ, bestLen] = entries[0];
    finalAdj[i].set(bestJ, bestLen);
    finalAdj[bestJ].set(i, bestLen);
  }
}

let rawPairs = 0, filteredPairs = 0;
for (let i = 0; i < extracted.length; i++) {
  rawPairs += sharedMatrix[i].size;
  filteredPairs += finalAdj[i].size;
}
console.log(`Border pairs: ${rawPairs / 2} raw -> ${filteredPairs / 2} long-border pairs`);

geoms.forEach((g, i) => {
  const entries = [...finalAdj[i].entries()];
  g.properties.neighbors = entries.map(([j]) => j);
  g.properties.neighborBorders = entries.map(([, len]) => Math.round(len * 100) / 100);
});

fs.writeFileSync('world-subdivisions-50m.json', JSON.stringify(topology));
const sizeKB = Math.round(fs.statSync('world-subdivisions-50m.json').size / 1024);
console.log(`Wrote world-subdivisions-50m.json (${sizeKB} KB)`);

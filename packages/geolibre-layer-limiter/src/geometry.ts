/**
 * Planar approximation of a ring's area (Shoelace formula on locally scaled coordinates)
 */
export function computeRingAreaHectares(coords: number[][]): number {
  if (!coords || coords.length < 3) return 0.0;
  let sum = 0.0;
  const n = coords.length;
  // Measure from the first vertex so large coordinates don't lose precision in the products
  const [originX, originY] = coords[0];

  let centerLat = 0.0;
  for (let i = 0; i < n; i++) {
    centerLat += coords[i][1];
  }
  centerLat = (centerLat / n) * (Math.PI / 180.0);

  const mPerDegLat = 111132.92 - 559.82 * Math.cos(2 * centerLat) + 1.175 * Math.cos(4 * centerLat);
  const mPerDegLng = 111412.84 * Math.cos(centerLat) - 93.5 * Math.cos(3 * centerLat);

  for (let i = 0; i < n - 1; i++) {
    const x1 = (coords[i][0] - originX) * mPerDegLng;
    const y1 = (coords[i][1] - originY) * mPerDegLat;
    const x2 = (coords[i + 1][0] - originX) * mPerDegLng;
    const y2 = (coords[i + 1][1] - originY) * mPerDegLat;
    sum += x1 * y2 - x2 * y1;
  }

  const areaSqMeters = Math.abs(sum) / 2.0;
  return areaSqMeters / 10000.0; // In hectares
}

export interface GeometryLike {
  type?: string;
  coordinates?: unknown;
  geometries?: GeometryLike[] | null;
}

export interface FeatureLike {
  type?: string;
  properties?: Record<string, unknown> | null;
  geometry?: GeometryLike | null;
}

const MAX_GEOMETRY_COLLECTION_DEPTH = 32;

/**
 * Polygon area in hectares: the exterior ring minus any hole rings
 */
function polygonAreaHectares(rings: number[][][]): number {
  let ha = computeRingAreaHectares(rings[0]);
  for (let i = 1; i < rings.length; i++) {
    ha -= computeRingAreaHectares(rings[i]);
  }
  return Math.max(0.0, ha);
}

function geometryAreaHectares(geom: GeometryLike | null | undefined, depth = 0): number {
  if (!geom || depth > MAX_GEOMETRY_COLLECTION_DEPTH) return 0.0;
  if (geom.type === "GeometryCollection" && Array.isArray(geom.geometries)) {
    let totalHa = 0.0;
    for (let i = 0; i < geom.geometries.length; i++) {
      totalHa += geometryAreaHectares(geom.geometries[i], depth + 1);
    }
    return totalHa;
  }
  if (!geom.coordinates) return 0.0;

  let totalHa = 0.0;
  if (geom.type === "Polygon" && Array.isArray(geom.coordinates)) {
    totalHa += polygonAreaHectares(geom.coordinates as number[][][]);
  } else if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
    for (let i = 0; i < geom.coordinates.length; i++) {
      const poly = geom.coordinates[i];
      if (Array.isArray(poly)) {
        totalHa += polygonAreaHectares(poly as number[][][]);
      }
    }
  }
  return Number.isFinite(totalHa) ? totalHa : 0.0;
}

/**
 * Extracts or estimates polygon surface area in hectares
 */
export function getFeatureArea(feature: FeatureLike, sortProperty: string = "area_ha"): number {
  if (!feature) return 0.0;

  if (feature.properties) {
    const propCandidates = [
      sortProperty,
      "area_ha",
      "area",
      "st_area",
      "shape_area",
      "AREA_HA",
      "Shape__Area",
    ];
    for (const prop of propCandidates) {
      if (
        prop in feature.properties &&
        feature.properties[prop] !== null &&
        feature.properties[prop] !== undefined
      ) {
        const rawVal = feature.properties[prop];
        const val = typeof rawVal === "number" ? rawVal : parseFloat(String(rawVal));
        if (Number.isFinite(val) && val > 0) {
          if (prop === "shape_area" || prop === "Shape__Area" || prop === "st_area") {
            // These properties are assumed to store square meters
            return val / 10000.0;
          }
          return val;
        }
      }
    }
  }

  return geometryAreaHectares(feature.geometry);
}

/**
 * Quick Bounding Box Intersection Test between Feature and Viewport
 */
export function isFeatureInBBox(
  feature: FeatureLike,
  bbox: [number, number, number, number] | null,
): boolean {
  if (!bbox) return true;
  const [minX, minY, maxX, maxY] = bbox;
  const geom = feature.geometry;
  if (!geom) return false;

  let fMinX = Infinity;
  let fMinY = Infinity;
  let fMaxX = -Infinity;
  let fMaxY = -Infinity;

  function expand(c: unknown): void {
    if (Array.isArray(c)) {
      if (typeof c[0] === "number" && typeof c[1] === "number") {
        if (c[0] < fMinX) fMinX = c[0];
        if (c[0] > fMaxX) fMaxX = c[0];
        if (c[1] < fMinY) fMinY = c[1];
        if (c[1] > fMaxY) fMaxY = c[1];
      } else {
        for (let i = 0; i < c.length; i++) expand(c[i]);
      }
    }
  }

  function expandGeometry(g: GeometryLike | null | undefined, depth = 0): void {
    if (!g || depth > MAX_GEOMETRY_COLLECTION_DEPTH) return;
    if (g.type === "GeometryCollection" && Array.isArray(g.geometries)) {
      for (let i = 0; i < g.geometries.length; i++) {
        expandGeometry(g.geometries[i], depth + 1);
      }
    } else if (g.coordinates) {
      expand(g.coordinates);
    }
  }

  expandGeometry(geom);
  if (fMinX === Infinity || fMaxY < minY || fMinY > maxY) return false;
  // Map viewport longitudes can run past ±180°, so also test the feature shifted by whole turns
  for (const shift of [-360, 0, 360]) {
    if (fMaxX >= minX + shift && fMinX <= maxX + shift) return true;
  }
  return false;
}

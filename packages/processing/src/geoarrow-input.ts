// Direct columnar GeoArrowBatch readers for spatial statistics and polygon
// overlay tools. Reading typed coordinate buffers and columnar attribute arrays
// directly avoids materializing large intermediate GeoJSON FeatureCollections.

import type { Feature, FeatureCollection, MultiPolygon, Polygon, Position } from "geojson";
import { isLonLat } from "@geolibre/core/geodesic";
import {
  getGeoArrowFeature,
  getGeoArrowFeatureProperties,
  getGeoArrowFieldNames,
  hasMixedCoordinateDimensions,
  isColumnValueValid,
  isGeoArrowBatch,
  resolveLayerGeoArrow,
  type GeoArrowBatch,
  type GeoArrowColumn,
  type GeoLibreLayer,
} from "@geolibre/core/worker-safe";

/** Resolved local vector data for a layer, preferring GeoArrow when available. */
export interface LayerVectorSource {
  readonly geojson?: FeatureCollection;
  readonly geoarrow?: GeoArrowBatch;
  readonly featureCount: number;
}

/**
 * Resolve a layer's vector data, preferring a validated {@link GeoArrowBatch}
 * (from `datasetId` or inline `geoarrow`) over inline `geojson`.
 */
export function resolveLayerVectorSource(
  layer: GeoLibreLayer | undefined,
): LayerVectorSource | null {
  if (!layer) return null;
  const rawBatch = resolveLayerGeoArrow(layer);
  const geoarrow =
    rawBatch &&
    isGeoArrowBatch(rawBatch) &&
    (!layer.geojson ||
      (rawBatch.featureCount === layer.geojson.features.length &&
        (rawBatch.coordDimensions === 2 || !hasMixedCoordinateDimensions(layer.geojson))))
      ? rawBatch
      : undefined;
  if (geoarrow) {
    return {
      geoarrow,
      ...(layer.geojson ? { geojson: layer.geojson } : {}),
      featureCount: geoarrow.featureCount,
    };
  }
  if (layer.geojson) {
    return {
      geojson: layer.geojson,
      featureCount: layer.geojson.features.length,
    };
  }
  return null;
}

/** Look up a named attribute column on a columnar {@link GeoArrowBatch}. */
export function findGeoArrowColumn(
  batch: GeoArrowBatch,
  field: string,
): GeoArrowColumn | undefined {
  const cols = batch.columns;
  if (!cols) return undefined;
  const index = cols.names.indexOf(field);
  return index >= 0 ? cols.columns[index] : undefined;
}

/**
 * True when any feature in `batch` carries `field` as an own property,
 * matching `features.some((f) => Object.hasOwn(f.properties ?? {}, field))`.
 */
export function geoArrowHasOwnProperty(batch: GeoArrowBatch, field: string): boolean {
  if (batch.featureCount === 0) return false;
  if (batch.columns) {
    const col = findGeoArrowColumn(batch, field);
    if (!col) return false;
    if (col.kind === "string" || col.kind === "json") {
      for (let i = 0; i < batch.featureCount; i++) {
        if (col.values[i] !== undefined) return true;
      }
      return false;
    }
    if (!col.omitNulls || !col.nulls) return true;
    for (let i = 0; i < batch.featureCount; i++) {
      if (isColumnValueValid(col.nulls, i)) return true;
    }
    return false;
  }
  if (batch.properties) {
    for (let i = 0; i < batch.featureCount; i++) {
      const props = batch.properties[i];
      if (props && Object.hasOwn(props, field)) return true;
    }
  }
  return false;
}

/**
 * True when any feature in `batch` has a defined (`!== undefined`) value for
 * `field`, matching `features.some((f) => f.properties?.[field] !== undefined)`.
 */
export function geoArrowHasDefinedProperty(batch: GeoArrowBatch, field: string): boolean {
  if (batch.featureCount === 0) return false;
  if (batch.columns) {
    // Columnar materialization omits undefined entries and keeps null entries,
    // so defined-ness matches own-property existence.
    return geoArrowHasOwnProperty(batch, field);
  }
  if (batch.properties) {
    for (let i = 0; i < batch.featureCount; i++) {
      if (batch.properties[i]?.[field] !== undefined) return true;
    }
  }
  return false;
}

/**
 * Build a fast per-row numeric reader for `field` on a {@link GeoArrowBatch}.
 * Pre-resolves the column buffer once and memoizes dictionary-string parsing so
 * inner loops avoid per-feature property-object lookups.
 */
export function createGeoArrowNumericReader(
  batch: GeoArrowBatch,
  field: string,
  parser: (value: unknown) => number | null,
): (index: number) => number | null {
  const undefinedVal = parser(undefined);
  if (batch.columns) {
    const col = findGeoArrowColumn(batch, field);
    if (!col) return () => undefinedVal;
    switch (col.kind) {
      case "int32":
      case "float64": {
        const { values, nulls, omitNulls } = col;
        if (!nulls) return (i) => parser(values[i]);
        const nullVal = omitNulls ? undefinedVal : parser(null);
        return (i) => (isColumnValueValid(nulls, i) ? parser(values[i]) : nullVal);
      }
      case "bool": {
        const { values, nulls, omitNulls } = col;
        const trueVal = parser(true);
        const falseVal = parser(false);
        if (!nulls) return (i) => (values[i] !== 0 ? trueVal : falseVal);
        const nullVal = omitNulls ? undefinedVal : parser(null);
        return (i) => {
          if (!isColumnValueValid(nulls, i)) return nullVal;
          return values[i] !== 0 ? trueVal : falseVal;
        };
      }
      case "dict-string": {
        const { dictionary, codes, nulls, omitNulls } = col;
        const parsedDict = dictionary.map((entry) => parser(entry));
        if (!nulls) return (i) => parsedDict[codes[i]] ?? undefinedVal;
        const nullVal = omitNulls ? undefinedVal : parser(null);
        return (i) =>
          isColumnValueValid(nulls, i) ? (parsedDict[codes[i]] ?? undefinedVal) : nullVal;
      }
      case "string":
      case "json": {
        const { values } = col;
        return (i) => parser(values[i]);
      }
    }
  }
  if (batch.properties) {
    const props = batch.properties;
    return (i) => parser(props[i]?.[field]);
  }
  return () => undefinedVal;
}

/** Read an entire numeric column from a {@link GeoArrowBatch} in one pass. */
export function readGeoArrowNumericColumn(
  batch: GeoArrowBatch,
  field: string,
  parser: (value: unknown) => number | null,
): (number | null)[] {
  const n = batch.featureCount;
  const reader = createGeoArrowNumericReader(batch, field, parser);
  const out = new Array<number | null>(n);
  for (let i = 0; i < n; i++) {
    out[i] = reader(i);
  }
  return out;
}

/**
 * Scan field names and detect which fields contain at least one numeric value
 * on a {@link GeoArrowBatch} without materializing GeoJSON features.
 */
export function scanGeoArrowFields(
  batch: GeoArrowBatch,
  isNumeric: (value: unknown) => boolean,
  sampleLimit = 1000,
): { all: string[]; numeric: string[] } {
  const limit = Math.min(batch.featureCount, sampleLimit);
  if (batch.columns) {
    const { names, columns } = batch.columns;
    const all = [...names];
    const numeric: string[] = [];
    for (let c = 0; c < names.length; c++) {
      const col = columns[c];
      let hasNumeric = false;
      switch (col.kind) {
        case "int32":
          for (let i = 0; i < limit; i++) {
            if (isColumnValueValid(col.nulls, i)) {
              hasNumeric = true;
              break;
            }
          }
          break;
        case "float64":
          for (let i = 0; i < limit; i++) {
            if (isColumnValueValid(col.nulls, i) && Number.isFinite(col.values[i])) {
              hasNumeric = true;
              break;
            }
          }
          break;
        case "bool":
          break;
        case "dict-string":
          for (let i = 0; i < limit; i++) {
            if (isColumnValueValid(col.nulls, i) && isNumeric(col.dictionary[col.codes[i]])) {
              hasNumeric = true;
              break;
            }
          }
          break;
        case "string":
        case "json":
          for (let i = 0; i < limit; i++) {
            if (isNumeric(col.values[i])) {
              hasNumeric = true;
              break;
            }
          }
          break;
      }
      if (hasNumeric) numeric.push(names[c]);
    }
    return { all, numeric };
  }
  const all = new Set<string>();
  const numeric = new Set<string>();
  if (batch.properties) {
    for (let i = 0; i < limit; i++) {
      const props = batch.properties[i];
      if (!props) continue;
      for (const [key, value] of Object.entries(props)) {
        all.add(key);
        if (isNumeric(value)) numeric.add(key);
      }
    }
  }
  return { all: [...all], numeric: [...numeric] };
}

/** Check whether every vertex in `[vStart, vEnd)` satisfies `isLonLat`. */
function rangeAllLonLat(
  coordinates: Float64Array,
  dim: 2 | 3,
  vStart: number,
  vEnd: number,
): boolean {
  for (let v = vStart; v < vEnd; v++) {
    const o = v * dim;
    if (!isLonLat([coordinates[o], coordinates[o + 1]])) return false;
  }
  return true;
}

/**
 * Area-weighted centroid of a Polygon or MultiPolygon feature directly from a
 * {@link GeoArrowBatch}, matching `polygonCentroid` + Turf's fallback in
 * `statistics-tools.ts` bit-for-bit without allocating GeoJSON objects.
 */
function geoArrowPolygonalCentroid(batch: GeoArrowBatch, index: number): [number, number] | null {
  const { coordinates, coordDimensions: dim, geomOffsets, ringOffsets, polygonOffsets } = batch;
  if (!geomOffsets || !ringOffsets) return null;

  const isMulti = batch.geometryType === "MultiPolygon";
  if (isMulti && !polygonOffsets) return null;

  const pStart = isMulti ? polygonOffsets![index] : index;
  const pEnd = isMulti ? polygonOffsets![index + 1] : index + 1;
  if (pEnd <= pStart) return null;

  let nonEmptyPolygons = 0;
  let hasEmptyPart = false;
  let totalArea = 0;
  let weightedX = 0;
  let weightedY = 0;

  for (let p = pStart; p < pEnd; p++) {
    const rStart = geomOffsets[p];
    const rEnd = geomOffsets[p + 1];
    if (rEnd <= rStart || ringOffsets[rStart + 1] <= ringOffsets[rStart]) {
      // Mirrors polygonCentroid throwing on an empty part or empty outer ring
      // and falling back to Turf's vertex centroid in statistics-tools.ts.
      hasEmptyPart = true;
    }
    let partRingIndex = 0;
    let originX = 0;
    let originY = 0;
    let signedArea = 0;
    let sumX = 0;
    let sumY = 0;

    for (let r = rStart; r < rEnd; r++) {
      const vStart = ringOffsets[r];
      const vEnd = ringOffsets[r + 1];
      if (vEnd <= vStart) continue;
      if (!rangeAllLonLat(coordinates, dim, vStart, vEnd)) return null;

      if (partRingIndex === 0) {
        const firstOffset = vStart * dim;
        originX = coordinates[firstOffset];
        originY = coordinates[firstOffset + 1];
      }

      if (!hasEmptyPart) {
        let twiceArea = 0;
        let x = 0;
        let y = 0;
        for (let v = vStart; v < vEnd; v++) {
          const next = v + 1 < vEnd ? v + 1 : vStart;
          const o0 = v * dim;
          const o1 = next * dim;
          const x0 = coordinates[o0] - originX;
          const y0 = coordinates[o0 + 1] - originY;
          const x1 = coordinates[o1] - originX;
          const y1 = coordinates[o1 + 1] - originY;
          const cross = x0 * y1 - x1 * y0;
          twiceArea += cross;
          x += (x0 + x1) * cross;
          y += (y0 + y1) * cross;
        }
        const weight = (partRingIndex === 0 ? 1 : -1) * Math.sign(twiceArea);
        signedArea += (weight * twiceArea) / 2;
        sumX += (weight * x) / 6;
        sumY += (weight * y) / 6;
      }
      partRingIndex++;
    }

    if (partRingIndex > 0) {
      nonEmptyPolygons++;
      if (!hasEmptyPart) {
        totalArea += signedArea;
        weightedX += originX * signedArea + sumX;
        weightedY += originY * signedArea + sumY;
      }
    }
  }

  if (nonEmptyPolygons === 0) return null;

  if (!hasEmptyPart && Math.abs(totalArea) > 0) {
    const lon = weightedX / totalArea;
    const lat = weightedY / totalArea;
    if (isLonLat([lon, lat])) return [lon, lat];
    return null;
  }

  // Zero-area fallback matching @turf/centroid (excludeWrapCoord = true: skips
  // the last vertex of each ring).
  let xSum = 0;
  let ySum = 0;
  let len = 0;
  for (let p = pStart; p < pEnd; p++) {
    const rStart = geomOffsets[p];
    const rEnd = geomOffsets[p + 1];
    for (let r = rStart; r < rEnd; r++) {
      const vStart = ringOffsets[r];
      const vEnd = ringOffsets[r + 1];
      if (vEnd <= vStart) continue;
      for (let v = vStart; v < vEnd - 1; v++) {
        const o = v * dim;
        xSum += coordinates[o];
        ySum += coordinates[o + 1];
        len++;
      }
    }
  }
  if (len === 0) return null;
  const fallback: [number, number] = [xSum / len, ySum / len];
  return isLonLat(fallback) ? fallback : null;
}

/**
 * Representative lon/lat coordinate for a single feature in a
 * {@link GeoArrowBatch}, matching `featureCoords` in `statistics-tools.ts`
 * without materializing GeoJSON geometries.
 */
export function geoArrowFeatureCoord(batch: GeoArrowBatch, index: number): [number, number] | null {
  const { geometryType, coordinates, coordDimensions: dim, geomOffsets, ringOffsets } = batch;
  switch (geometryType) {
    case "Point": {
      const o = index * dim;
      if (o + 1 >= coordinates.length) return null;
      const lon = coordinates[o];
      const lat = coordinates[o + 1];
      return isLonLat([lon, lat]) ? [lon, lat] : null;
    }
    case "MultiPoint":
    case "LineString": {
      if (!geomOffsets) return null;
      const vStart = geomOffsets[index];
      const vEnd = geomOffsets[index + 1];
      if (vEnd <= vStart) return null;
      let xSum = 0;
      let ySum = 0;
      for (let v = vStart; v < vEnd; v++) {
        const o = v * dim;
        const lon = coordinates[o];
        const lat = coordinates[o + 1];
        if (!isLonLat([lon, lat])) return null;
        xSum += lon;
        ySum += lat;
      }
      const count = vEnd - vStart;
      const point: [number, number] = [xSum / count, ySum / count];
      return isLonLat(point) ? point : null;
    }
    case "MultiLineString": {
      if (!geomOffsets || !ringOffsets) return null;
      const lStart = geomOffsets[index];
      const lEnd = geomOffsets[index + 1];
      let xSum = 0;
      let ySum = 0;
      let count = 0;
      for (let l = lStart; l < lEnd; l++) {
        const vStart = ringOffsets[l];
        const vEnd = ringOffsets[l + 1];
        if (vEnd <= vStart) continue;
        for (let v = vStart; v < vEnd; v++) {
          const o = v * dim;
          const lon = coordinates[o];
          const lat = coordinates[o + 1];
          if (!isLonLat([lon, lat])) return null;
          xSum += lon;
          ySum += lat;
          count++;
        }
      }
      if (count === 0) return null;
      const point: [number, number] = [xSum / count, ySum / count];
      return isLonLat(point) ? point : null;
    }
    case "Polygon":
    case "MultiPolygon":
      return geoArrowPolygonalCentroid(batch, index);
  }
}

/**
 * Representative lon/lat coordinates for every feature in a
 * {@link GeoArrowBatch}.
 */
export function geoArrowFeatureCoords(batch: GeoArrowBatch): ([number, number] | null)[] {
  const n = batch.featureCount;
  const out = new Array<[number, number] | null>(n);
  for (let i = 0; i < n; i++) {
    out[i] = geoArrowFeatureCoord(batch, i);
  }
  return out;
}

/**
 * Compute the 2D bounding box `[west, south, east, north]` of a subset of
 * features in a {@link GeoArrowBatch} without materializing GeoJSON objects.
 */
export function geoArrowSubsetBBox(
  batch: GeoArrowBatch,
  indices: readonly number[],
): [number, number, number, number] | null {
  const {
    geometryType,
    coordinates,
    coordDimensions: dim,
    geomOffsets,
    ringOffsets,
    polygonOffsets,
  } = batch;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includeRange = (vStart: number, vEnd: number) => {
    for (let v = vStart; v < vEnd; v++) {
      const o = v * dim;
      const x = coordinates[o];
      const y = coordinates[o + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  };

  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    switch (geometryType) {
      case "Point": {
        const o = i * dim;
        if (o + 1 < coordinates.length) {
          const x = coordinates[o];
          const y = coordinates[o + 1];
          if (Number.isFinite(x) && Number.isFinite(y)) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
        break;
      }
      case "MultiPoint":
      case "LineString":
        if (geomOffsets) includeRange(geomOffsets[i], geomOffsets[i + 1]);
        break;
      case "MultiLineString":
      case "Polygon":
        if (geomOffsets && ringOffsets) {
          const rStart = geomOffsets[i];
          const rEnd = geomOffsets[i + 1];
          if (rEnd > rStart) {
            includeRange(ringOffsets[rStart], ringOffsets[rEnd]);
          }
        }
        break;
      case "MultiPolygon":
        if (polygonOffsets && geomOffsets && ringOffsets) {
          const pStart = polygonOffsets[i];
          const pEnd = polygonOffsets[i + 1];
          if (pEnd > pStart) {
            const rStart = geomOffsets[pStart];
            const rEnd = geomOffsets[pEnd];
            if (rEnd > rStart) {
              includeRange(ringOffsets[rStart], ringOffsets[rEnd]);
            }
          }
        }
        break;
    }
  }

  return minX === Infinity ? null : [minX, minY, maxX, maxY];
}

/** Packed indices and flat 2D bounding boxes for every valid polygon feature. */
export interface GeoArrowPolygonIndex {
  readonly count: number;
  /** Feature indices in the source {@link GeoArrowBatch}. */
  readonly indices: Int32Array;
  /** Flat `[minX, minY, maxX, maxY, ...]` bounding boxes (length `count * 4`). */
  readonly bboxes: Float64Array;
}

/**
 * Scan every Polygon / MultiPolygon feature in a {@link GeoArrowBatch} in a
 * single flat typed-array pass, returning valid feature indices and packed 2D
 * bounding boxes without allocating GeoJSON features.
 */
export function geoArrowPolygonBBoxes(batch: GeoArrowBatch): GeoArrowPolygonIndex {
  if (batch.geometryType !== "Polygon" && batch.geometryType !== "MultiPolygon") {
    return { count: 0, indices: new Int32Array(0), bboxes: new Float64Array(0) };
  }
  const {
    featureCount,
    coordinates,
    coordDimensions: dim,
    geomOffsets,
    ringOffsets,
    polygonOffsets,
  } = batch;
  if (!geomOffsets || !ringOffsets || (batch.geometryType === "MultiPolygon" && !polygonOffsets)) {
    return { count: 0, indices: new Int32Array(0), bboxes: new Float64Array(0) };
  }

  const isMulti = batch.geometryType === "MultiPolygon";
  const indices = new Int32Array(featureCount);
  const bboxes = new Float64Array(featureCount * 4);
  let count = 0;

  for (let i = 0; i < featureCount; i++) {
    const pStart = isMulti ? polygonOffsets![i] : i;
    const pEnd = isMulti ? polygonOffsets![i + 1] : i + 1;
    let hasVertex = false;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (let p = pStart; p < pEnd; p++) {
      const rStart = geomOffsets[p];
      const rEnd = geomOffsets[p + 1];
      for (let r = rStart; r < rEnd; r++) {
        const vStart = ringOffsets[r];
        const vEnd = ringOffsets[r + 1];
        for (let v = vStart; v < vEnd; v++) {
          hasVertex = true;
          const o = v * dim;
          const x = coordinates[o];
          const y = coordinates[o + 1];
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (!hasVertex) continue;
    indices[count] = i;
    const base = count * 4;
    if (
      Number.isFinite(minX) &&
      Number.isFinite(minY) &&
      Number.isFinite(maxX) &&
      Number.isFinite(maxY)
    ) {
      bboxes[base] = minX;
      bboxes[base + 1] = minY;
      bboxes[base + 2] = maxX;
      bboxes[base + 3] = maxY;
    } else {
      bboxes[base] = Number.NaN;
      bboxes[base + 1] = Number.NaN;
      bboxes[base + 2] = Number.NaN;
      bboxes[base + 3] = Number.NaN;
    }
    count++;
  }

  return {
    count,
    indices: count === featureCount ? indices : indices.subarray(0, count),
    bboxes: count === featureCount ? bboxes : bboxes.subarray(0, count * 4),
  };
}

/**
 * Materialize a single Polygon or MultiPolygon GeoJSON feature from a
 * {@link GeoArrowBatch}. When `includeProperties` is false, skips attribute
 * decoding completely (useful for overlay masks and union inputs).
 */
export function getGeoArrowPolygonFeature(
  batch: GeoArrowBatch,
  index: number,
  includeProperties: boolean,
): Feature<Polygon | MultiPolygon> | null {
  if (index < 0 || index >= batch.featureCount) return null;
  if (batch.geometryType !== "Polygon" && batch.geometryType !== "MultiPolygon") return null;

  const { coordinates, coordDimensions: dim, geomOffsets, ringOffsets, polygonOffsets } = batch;
  if (!geomOffsets || !ringOffsets) return null;

  const readRing = (vStart: number, vEnd: number): Position[] => {
    const len = vEnd - vStart;
    const ring = new Array<Position>(len);
    for (let i = 0; i < len; i++) {
      const o = (vStart + i) * dim;
      ring[i] =
        dim === 3
          ? [coordinates[o], coordinates[o + 1], coordinates[o + 2]]
          : [coordinates[o], coordinates[o + 1]];
    }
    return ring;
  };

  let geometry: Polygon | MultiPolygon | null = null;
  if (batch.geometryType === "Polygon") {
    const rStart = geomOffsets[index];
    const rEnd = geomOffsets[index + 1];
    const rings: Position[][] = [];
    for (let r = rStart; r < rEnd; r++) {
      const vStart = ringOffsets[r];
      const vEnd = ringOffsets[r + 1];
      if (vEnd > vStart) rings.push(readRing(vStart, vEnd));
    }
    if (rings.length > 0) {
      geometry = { type: "Polygon", coordinates: rings };
    }
  } else if (polygonOffsets) {
    const pStart = polygonOffsets[index];
    const pEnd = polygonOffsets[index + 1];
    const polys: Position[][][] = [];
    for (let p = pStart; p < pEnd; p++) {
      const rStart = geomOffsets[p];
      const rEnd = geomOffsets[p + 1];
      const rings: Position[][] = [];
      for (let r = rStart; r < rEnd; r++) {
        const vStart = ringOffsets[r];
        const vEnd = ringOffsets[r + 1];
        if (vEnd > vStart) rings.push(readRing(vStart, vEnd));
      }
      if (rings.length > 0) polys.push(rings);
    }
    if (polys.length > 0) {
      geometry = { type: "MultiPolygon", coordinates: polys };
    }
  }

  if (!geometry) return null;
  const properties = includeProperties ? getGeoArrowFeatureProperties(batch, index) : {};
  const id = batch.featureIds ? batch.featureIds[index] : undefined;
  return id !== undefined
    ? { type: "Feature", id, properties, geometry }
    : { type: "Feature", properties, geometry };
}

/**
 * Property keys present on the indexed polygon features of a
 * {@link GeoArrowBatch}, in first-seen order. Columnar batches return their
 * schema in O(columns); legacy row-property batches scan the indexed rows.
 */
export function geoArrowPolygonPropertyKeys(batch: GeoArrowBatch, indices: Int32Array): string[] {
  if (indices.length === 0) return [];
  if (batch.columns) {
    if (indices.length === batch.featureCount) {
      return getGeoArrowFieldNames(batch);
    }
    const { names, columns } = batch.columns;
    const keys: string[] = [];
    for (let c = 0; c < names.length; c++) {
      const col = columns[c];
      let present = false;
      if (col.kind === "string" || col.kind === "json") {
        for (let k = 0; k < indices.length; k++) {
          if (col.values[indices[k]] !== undefined) {
            present = true;
            break;
          }
        }
      } else if (!col.omitNulls || !col.nulls) {
        present = true;
      } else {
        for (let k = 0; k < indices.length; k++) {
          if (isColumnValueValid(col.nulls, indices[k])) {
            present = true;
            break;
          }
        }
      }
      if (present) keys.push(names[c]);
    }
    return keys;
  }
  if (!batch.properties) return [];
  const keys = new Set<string>();
  for (let k = 0; k < indices.length; k++) {
    const props = batch.properties[indices[k]];
    if (!props) continue;
    for (const key of Object.keys(props)) keys.add(key);
  }
  return [...keys];
}

/** Normalize a materialized GeoArrow feature so absent ids omit the `id` key. */
function cleanGeoArrowFeature(batch: GeoArrowBatch, index: number): Feature {
  const feature = getGeoArrowFeature(batch, index) as Feature;
  if (feature.id === undefined) {
    return {
      type: "Feature",
      properties: feature.properties ?? {},
      geometry: feature.geometry,
    };
  }
  return feature;
}

/**
 * Materialize a subset of features from a {@link LayerVectorSource}, cloning
 * properties on GeoJSON sources and decoding only the requested indices on
 * GeoArrow sources.
 */
export function materializeSourceFeatures(
  source: LayerVectorSource,
  indices: readonly number[],
): Feature[] {
  const out = new Array<Feature>(indices.length);
  if (source.geoarrow) {
    const batch = source.geoarrow;
    for (let k = 0; k < indices.length; k++) {
      out[k] = cleanGeoArrowFeature(batch, indices[k]);
    }
    return out;
  }
  const features = source.geojson!.features;
  for (let k = 0; k < indices.length; k++) {
    const feature = features[indices[k]];
    out[k] = {
      ...feature,
      properties: { ...(feature.properties ?? {}) },
    };
  }
  return out;
}

/** Materialize a single feature from a {@link LayerVectorSource} with fresh properties. */
export function materializeSourceFeature(source: LayerVectorSource, index: number): Feature {
  if (source.geoarrow) {
    return cleanGeoArrowFeature(source.geoarrow, index);
  }
  const feature = source.geojson!.features[index];
  return {
    ...feature,
    properties: { ...(feature.properties ?? {}) },
  };
}

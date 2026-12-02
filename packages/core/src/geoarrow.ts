// Binary GeoArrow / flat columnar vector representation for GeoLibre.
//
// Above feature-count thresholds, GeoJSON serialization, deep structured cloning,
// and millions of individual JS heap objects create significant memory pressure,
// GC churn, and latency.
//
// This module defines a contiguous typed-array representation compatible with
// the Apache Arrow / GeoArrow specification:
// - Coordinates are stored in a single contiguous Float64Array ([x0, y0, (z0), ...])
// - Offsets (Int32Array) define boundaries for parts, lines, and polygon rings
// - Attributes can be stored as typed columnar buffers (Int32Array, Float64Array,
//   Uint8Array bitsets, dictionary-encoded strings) so worker transfer and MVT
//   tiling avoid per-feature JS object allocation and structured cloning.

import type {
  Feature,
  FeatureCollection,
  Geometry,
  LineString,
  MultiLineString,
  MultiPoint,
  MultiPolygon,
  Point,
  Polygon,
  Position,
} from "geojson";
import { shortestLongitudeExtent } from "./antimeridian";

/** Supported GeoArrow geometry types. */
export type GeoArrowGeometryType =
  | "Point"
  | "MultiPoint"
  | "LineString"
  | "MultiLineString"
  | "Polygon"
  | "MultiPolygon";

/**
 * Columnar attribute storage for a single field across all features in a batch.
 *
 * When `nulls` is present it is a validity bitmap (1 bit per feature, LSB-first):
 * bit `1` means the value at that index is valid; bit `0` means `null` (or
 * `undefined` when `omitNulls` is true).
 */
export type GeoArrowColumn =
  | {
      readonly kind: "int32";
      readonly values: Int32Array;
      readonly nulls?: Uint8Array;
      readonly omitNulls?: boolean;
    }
  | {
      readonly kind: "float64";
      readonly values: Float64Array;
      readonly nulls?: Uint8Array;
      readonly omitNulls?: boolean;
    }
  | {
      readonly kind: "bool";
      readonly values: Uint8Array;
      readonly nulls?: Uint8Array;
      readonly omitNulls?: boolean;
    }
  | {
      readonly kind: "dict-string";
      readonly dictionary: readonly string[];
      readonly codes: Uint32Array;
      readonly nulls?: Uint8Array;
      readonly omitNulls?: boolean;
    }
  | {
      readonly kind: "string";
      readonly values: ReadonlyArray<string | null | undefined>;
    }
  | {
      readonly kind: "json";
      readonly values: ReadonlyArray<unknown>;
    };

/** Columnar attribute table attached to a {@link GeoArrowBatch}. */
export interface GeoArrowPropertyColumns {
  readonly names: readonly string[];
  readonly columns: readonly GeoArrowColumn[];
}

/** Options for {@link featureCollectionToGeoArrow}. */
export interface GeoArrowConversionOptions {
  /**
   * When true, pack feature properties into typed columnar buffers (`columns`)
   * instead of retaining a JS row-object array (`properties`).
   */
  columnar?: boolean;
}

/**
 * A contiguous columnar vector batch compatible with GeoArrow layout.
 */
export interface GeoArrowBatch {
  /** The primary geometry type of the features in this batch. */
  readonly geometryType: GeoArrowGeometryType;
  /**
   * Contiguous coordinates array: [x0, y0, (z0), x1, y1, (z1), ...].
   * Length is coordinateCount * coordDimensions.
   */
  readonly coordinates: Float64Array;
  /** Coordinate dimensions: 2 for XY (default), 3 for XYZ. */
  readonly coordDimensions: 2 | 3;
  /**
   * For Point: omitted (each feature has 1 position).
   * For LineString / MultiPoint: offset into `coordinates` (in vertex units, not ordinate units)
   * for each feature. Length = featureCount + 1.
   * For Polygon / MultiLineString: offset into `ringOffsets` for each feature. Length = featureCount + 1.
   * For MultiPolygon: offset into `ringOffsets` for each polygon part. Length = totalPolygons + 1.
   */
  readonly geomOffsets?: Int32Array;
  /**
   * For Polygon / MultiLineString / MultiPolygon: offset into `coordinates` (in vertex units)
   * for each ring or line part. Length = totalRingsCount + 1.
   */
  readonly ringOffsets?: Int32Array;
  /**
   * For MultiPolygon: offset into `geomOffsets` (polygon parts) for each feature.
   * Length = featureCount + 1.
   */
  readonly polygonOffsets?: Int32Array;
  /** Total number of features in this batch. */
  readonly featureCount: number;
  /** Feature properties as an array of row objects (legacy / small-batch form). */
  readonly properties?: ReadonlyArray<Record<string, unknown>>;
  /** Columnar typed attribute buffers (zero-row-object form). */
  readonly columns?: GeoArrowPropertyColumns;
  /** Optional feature identifiers. */
  readonly featureIds?: ReadonlyArray<string | number | undefined>;
  /** Optional precomputed 2D bounding box [minX, minY, maxX, maxY]. */
  readonly bbox?: [number, number, number, number];
}

/** Check whether row `index` is valid (non-null) in a 1-bit-per-row validity bitmap. */
export function isColumnValueValid(nulls: Uint8Array | undefined, index: number): boolean {
  if (!nulls) return true;
  return (nulls[index >> 3] & (1 << (index & 7))) !== 0;
}

/** Read a single attribute value from a {@link GeoArrowColumn} at `index`. */
export function getGeoArrowColumnValue(column: GeoArrowColumn, index: number): unknown {
  switch (column.kind) {
    case "int32":
    case "float64":
      if (!isColumnValueValid(column.nulls, index)) return column.omitNulls ? undefined : null;
      return column.values[index];
    case "bool":
      if (!isColumnValueValid(column.nulls, index)) return column.omitNulls ? undefined : null;
      return column.values[index] !== 0;
    case "dict-string":
      if (!isColumnValueValid(column.nulls, index)) return column.omitNulls ? undefined : null;
      return column.dictionary[column.codes[index]];
    case "string":
    case "json":
      return column.values[index];
  }
}

/** Return the attribute field names carried by a {@link GeoArrowBatch}. */
export function getGeoArrowFieldNames(batch: GeoArrowBatch): string[] {
  if (batch.columns) return [...batch.columns.names];
  if (!batch.properties || batch.properties.length === 0) return [];
  const seen = new Set<string>();
  for (let i = 0; i < batch.properties.length; i++) {
    const props = batch.properties[i];
    if (!props) continue;
    for (const key of Object.keys(props)) seen.add(key);
  }
  return [...seen];
}

/** Assign an own enumerable data property safely, including for `__proto__`. */
function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/** Read an own property from a row object, normalizing bigint values losslessly. */
function readOwnNormalizedValue(
  row: Record<string, unknown> | null | undefined,
  key: string,
): unknown {
  if (!row || !Object.prototype.hasOwnProperty.call(row, key)) return undefined;
  const value = row[key];
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  return value;
}

/** Materialize the property object for a single feature `index` on demand. */
export function getGeoArrowFeatureProperties(
  batch: GeoArrowBatch,
  index: number,
): Record<string, unknown> {
  if (batch.columns) {
    const { names, columns } = batch.columns;
    const out: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      const value = getGeoArrowColumnValue(columns[c], index);
      if (value !== undefined) {
        setOwnProperty(out, names[c], value);
      }
    }
    return out;
  }
  if (batch.properties && index >= 0 && index < batch.properties.length) {
    return { ...batch.properties[index] };
  }
  return {};
}

function packSinglePropertyColumn(
  properties: ReadonlyArray<Record<string, unknown> | null | undefined>,
  featureCount: number,
  name: string,
  bitmapBytes: number,
): GeoArrowColumn {
  let hasNumber = false;
  let allInt32 = true;
  let hasString = false;
  let hasBool = false;
  let hasOther = false;
  let hasNull = false;
  let hasUndefined = false;

  for (let i = 0; i < featureCount; i++) {
    const v = readOwnNormalizedValue(properties[i], name);
    if (v === null) {
      hasNull = true;
    } else if (v === undefined) {
      hasUndefined = true;
    } else if (typeof v === "number") {
      hasNumber = true;
      if (allInt32 && (!Number.isFinite(v) || (v | 0) !== v || Object.is(v, -0))) {
        allInt32 = false;
      }
    } else if (typeof v === "string") {
      hasString = true;
    } else if (typeof v === "boolean") {
      hasBool = true;
    } else {
      hasOther = true;
      break;
    }
  }

  const typeKinds = (hasNumber ? 1 : 0) + (hasString ? 1 : 0) + (hasBool ? 1 : 0);
  const mixesNullAndUndefined = hasNull && hasUndefined;

  if (hasOther || typeKinds > 1 || mixesNullAndUndefined) {
    const values = new Array<unknown>(featureCount);
    for (let i = 0; i < featureCount; i++) {
      values[i] = readOwnNormalizedValue(properties[i], name);
    }
    return { kind: "json", values };
  }

  const needsNulls = hasNull || hasUndefined;
  const omitNulls = hasUndefined && !hasNull;

  if (hasNumber && allInt32) {
    const values = new Int32Array(featureCount);
    const nulls = needsNulls ? new Uint8Array(bitmapBytes) : undefined;
    for (let i = 0; i < featureCount; i++) {
      const v = readOwnNormalizedValue(properties[i], name);
      if (typeof v === "number") {
        values[i] = v;
        if (nulls) nulls[i >> 3] |= 1 << (i & 7);
      }
    }
    return {
      kind: "int32",
      values,
      ...(nulls ? { nulls } : {}),
      ...(omitNulls ? { omitNulls: true } : {}),
    };
  }
  if (hasNumber) {
    const values = new Float64Array(featureCount);
    const nulls = needsNulls ? new Uint8Array(bitmapBytes) : undefined;
    for (let i = 0; i < featureCount; i++) {
      const v = readOwnNormalizedValue(properties[i], name);
      if (typeof v === "number") {
        values[i] = v;
        if (nulls) nulls[i >> 3] |= 1 << (i & 7);
      }
    }
    return {
      kind: "float64",
      values,
      ...(nulls ? { nulls } : {}),
      ...(omitNulls ? { omitNulls: true } : {}),
    };
  }
  if (hasBool) {
    const values = new Uint8Array(featureCount);
    const nulls = needsNulls ? new Uint8Array(bitmapBytes) : undefined;
    for (let i = 0; i < featureCount; i++) {
      const v = readOwnNormalizedValue(properties[i], name);
      if (typeof v === "boolean") {
        values[i] = v ? 1 : 0;
        if (nulls) nulls[i >> 3] |= 1 << (i & 7);
      }
    }
    return {
      kind: "bool",
      values,
      ...(nulls ? { nulls } : {}),
      ...(omitNulls ? { omitNulls: true } : {}),
    };
  }
  if (hasString) {
    const dictMap = new Map<string, number>();
    const dictionary: string[] = [];
    const codes = new Uint32Array(featureCount);
    const nulls = needsNulls ? new Uint8Array(bitmapBytes) : undefined;
    const dictLimit = Math.max(64, Math.floor(featureCount * 0.5));
    let overflowed = false;

    for (let i = 0; i < featureCount; i++) {
      const v = readOwnNormalizedValue(properties[i], name);
      if (typeof v === "string") {
        let code = dictMap.get(v);
        if (code === undefined) {
          if (dictionary.length >= dictLimit) {
            overflowed = true;
            break;
          }
          code = dictionary.length;
          dictMap.set(v, code);
          dictionary.push(v);
        }
        codes[i] = code;
        if (nulls) nulls[i >> 3] |= 1 << (i & 7);
      }
    }

    if (overflowed) {
      const values = new Array<string | null | undefined>(featureCount);
      for (let i = 0; i < featureCount; i++) {
        const v = readOwnNormalizedValue(properties[i], name);
        values[i] = typeof v === "string" || v === null ? v : undefined;
      }
      return { kind: "string", values };
    }
    return {
      kind: "dict-string",
      dictionary,
      codes,
      ...(nulls ? { nulls } : {}),
      ...(omitNulls ? { omitNulls: true } : {}),
    };
  }

  // Column has only null/undefined values.
  const values = new Array<unknown>(featureCount);
  for (let i = 0; i < featureCount; i++) {
    values[i] = readOwnNormalizedValue(properties[i], name);
  }
  return { kind: "json", values };
}

/**
 * Pack row-oriented feature properties into typed columnar buffers.
 *
 * Chooses the narrowest lossless column encoding per field:
 * - `int32` for 32-bit signed integers
 * - `float64` for general numbers (preserving `Number.MAX_SAFE_INTEGER` and floats)
 * - `bool` for booleans
 * - `dict-string` for low/medium-cardinality strings (<= 50% distinct)
 * - `string` for high-cardinality strings
 * - `json` fallback for mixed-type or nested values
 *
 * Top-level JavaScript `bigint` column values within the IEEE-754 safe integer
 * range are stored as exact numbers; top-level values outside the safe range are
 * stored as exact decimal strings so they do not lose precision. Nested objects
 * or arrays stored in `json` fallback columns are kept as-is, so callers that
 * pass nested `bigint` values must normalize them before calling `JSON.stringify`
 * directly.
 */
export function packPropertiesToColumns(
  properties: ReadonlyArray<Record<string, unknown> | null | undefined>,
  featureCount: number = properties.length,
): GeoArrowPropertyColumns {
  if (featureCount === 0) {
    return { names: [], columns: [] };
  }

  const keyIndex = new Map<string, number>();
  const names: string[] = [];
  for (let i = 0; i < featureCount; i++) {
    const row = properties[i];
    if (!row) continue;
    for (const key in row) {
      if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
      if (!keyIndex.has(key)) {
        keyIndex.set(key, names.length);
        names.push(key);
      }
    }
  }

  const columns: GeoArrowColumn[] = new Array(names.length);
  const bitmapBytes = (featureCount + 7) >> 3;

  for (let c = 0; c < names.length; c++) {
    columns[c] = packSinglePropertyColumn(properties, featureCount, names[c], bitmapBytes);
  }

  return { names, columns };
}

/**
 * Async yielding variant of {@link packPropertiesToColumns} that yields to the
 * event loop whenever key discovery or column packing exceeds `sliceBudgetMs`.
 */
export async function packPropertiesToColumnsAsync(
  properties: ReadonlyArray<Record<string, unknown> | null | undefined>,
  featureCount: number,
  options: {
    sliceBudgetMs: number;
    now: () => number;
    yieldFn: () => Promise<void>;
  },
): Promise<GeoArrowPropertyColumns> {
  if (featureCount === 0) {
    return { names: [], columns: [] };
  }
  const { sliceBudgetMs, now, yieldFn } = options;
  let sliceStart = now();

  const keyIndex = new Map<string, number>();
  const names: string[] = [];
  for (let i = 0; i < featureCount; i++) {
    const row = properties[i];
    if (row) {
      for (const key in row) {
        if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
        if (!keyIndex.has(key)) {
          keyIndex.set(key, names.length);
          names.push(key);
        }
      }
    }
    if ((i & 0xff) === 0xff && now() - sliceStart > sliceBudgetMs) {
      await yieldFn();
      sliceStart = now();
    }
  }

  const columns: GeoArrowColumn[] = new Array(names.length);
  const bitmapBytes = (featureCount + 7) >> 3;
  for (let c = 0; c < names.length; c++) {
    if (now() - sliceStart > sliceBudgetMs) {
      await yieldFn();
      sliceStart = now();
    }
    columns[c] = packSinglePropertyColumn(properties, featureCount, names[c], bitmapBytes);
  }

  return { names, columns };
}

/**
 * Return a copy of `batch` whose attributes are stored in columnar typed buffers
 * rather than row-oriented JS objects. Already-columnar batches are returned as-is.
 */
export function packGeoArrowBatchColumns(batch: GeoArrowBatch): GeoArrowBatch {
  if (batch.columns && !batch.properties) return batch;
  if (!batch.properties) return batch;
  const columns = batch.columns ?? packPropertiesToColumns(batch.properties, batch.featureCount);
  const { properties: _rowProps, ...rest } = batch;
  return { ...rest, columns };
}

/** Estimate the binary buffer footprint (in bytes) of a {@link GeoArrowBatch}. */
export function estimateGeoArrowByteLength(batch: GeoArrowBatch): number {
  let bytes = batch.coordinates.byteLength;
  if (batch.geomOffsets) bytes += batch.geomOffsets.byteLength;
  if (batch.ringOffsets) bytes += batch.ringOffsets.byteLength;
  if (batch.polygonOffsets) bytes += batch.polygonOffsets.byteLength;
  if (batch.columns) {
    for (const col of batch.columns.columns) {
      switch (col.kind) {
        case "int32":
        case "float64":
        case "bool":
          bytes += col.values.byteLength + (col.nulls?.byteLength ?? 0);
          break;
        case "dict-string":
          bytes += col.codes.byteLength + (col.nulls?.byteLength ?? 0);
          for (const entry of col.dictionary) bytes += entry.length * 2 + 16;
          break;
        case "string":
          bytes += col.values.length * 8;
          for (const entry of col.values) {
            if (typeof entry === "string") bytes += entry.length * 2 + 16;
          }
          break;
        case "json":
          bytes += col.values.length * 32;
          break;
      }
    }
  } else if (batch.properties) {
    // Rough JS object overhead per feature row.
    bytes += batch.properties.length * 128;
  }
  return bytes;
}

function isValidGeoArrowColumns(
  columns: unknown,
  featureCount: number,
): columns is GeoArrowPropertyColumns {
  if (!columns || typeof columns !== "object") return false;
  const candidate = columns as Partial<GeoArrowPropertyColumns>;
  if (!Array.isArray(candidate.names) || !Array.isArray(candidate.columns)) return false;
  if (candidate.names.length !== candidate.columns.length) return false;
  const minNullBytes = (featureCount + 7) >> 3;
  for (let i = 0; i < candidate.columns.length; i++) {
    if (typeof candidate.names[i] !== "string") return false;
    const col = candidate.columns[i] as Partial<GeoArrowColumn> | undefined;
    if (!col || typeof col !== "object") return false;
    switch (col.kind) {
      case "int32":
        if (!(col.values instanceof Int32Array) || col.values.length !== featureCount) return false;
        if (
          col.nulls !== undefined &&
          (!(col.nulls instanceof Uint8Array) || col.nulls.length < minNullBytes)
        ) {
          return false;
        }
        break;
      case "float64":
        if (!(col.values instanceof Float64Array) || col.values.length !== featureCount)
          return false;
        if (
          col.nulls !== undefined &&
          (!(col.nulls instanceof Uint8Array) || col.nulls.length < minNullBytes)
        ) {
          return false;
        }
        break;
      case "bool":
        if (!(col.values instanceof Uint8Array) || col.values.length !== featureCount) return false;
        if (
          col.nulls !== undefined &&
          (!(col.nulls instanceof Uint8Array) || col.nulls.length < minNullBytes)
        ) {
          return false;
        }
        break;
      case "dict-string":
        if (!Array.isArray(col.dictionary)) return false;
        if (!(col.codes instanceof Uint32Array) || col.codes.length !== featureCount) return false;
        if (
          col.nulls !== undefined &&
          (!(col.nulls instanceof Uint8Array) || col.nulls.length < minNullBytes)
        ) {
          return false;
        }
        break;
      case "string":
      case "json":
        if (!Array.isArray(col.values) || col.values.length !== featureCount) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/**
 * Type guard for {@link GeoArrowBatch}.
 * Validates structure and basic buffer invariants without deep scanning.
 */
export function isGeoArrowBatch(value: unknown): value is GeoArrowBatch {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<GeoArrowBatch>;
  if (
    !["Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon"].includes(
      candidate.geometryType ?? "",
    )
  )
    return false;
  if (!(candidate.coordinates instanceof Float64Array)) return false;
  if (candidate.coordDimensions !== 2 && candidate.coordDimensions !== 3) return false;
  if (!Number.isSafeInteger(candidate.featureCount) || candidate.featureCount! < 0) return false;
  if (candidate.coordinates.length % candidate.coordDimensions !== 0) return false;

  if (candidate.geomOffsets !== undefined && !(candidate.geomOffsets instanceof Int32Array)) {
    return false;
  }
  if (candidate.ringOffsets !== undefined && !(candidate.ringOffsets instanceof Int32Array)) {
    return false;
  }
  if (candidate.polygonOffsets !== undefined && !(candidate.polygonOffsets instanceof Int32Array)) {
    return false;
  }

  const vertexCount = candidate.coordinates.length / candidate.coordDimensions;
  const validOffsets = (offsets: Int32Array | undefined, length: number, end: number) => {
    if (!offsets || offsets.length !== length || offsets[0] !== 0) return false;
    for (let i = 1; i < offsets.length; i++) {
      if (offsets[i] < offsets[i - 1] || offsets[i] > end) return false;
    }
    return offsets[offsets.length - 1] === end;
  };
  const count = candidate.featureCount!;
  if (candidate.geometryType === "Point") {
    if (vertexCount !== count) return false;
  } else if (candidate.geometryType === "LineString" || candidate.geometryType === "MultiPoint") {
    if (!validOffsets(candidate.geomOffsets, count + 1, vertexCount)) return false;
  } else {
    const rings = (candidate.ringOffsets?.length ?? 0) - 1;
    if (!validOffsets(candidate.ringOffsets, rings + 1, vertexCount)) return false;
    if (candidate.geometryType === "MultiPolygon") {
      const polygons = (candidate.geomOffsets?.length ?? 0) - 1;
      if (!validOffsets(candidate.geomOffsets, polygons + 1, rings)) return false;
      if (!validOffsets(candidate.polygonOffsets, count + 1, polygons)) return false;
    } else if (!validOffsets(candidate.geomOffsets, count + 1, rings)) return false;
  }
  if (
    candidate.properties !== undefined &&
    (!Array.isArray(candidate.properties) || candidate.properties.length !== count)
  )
    return false;
  if (candidate.columns !== undefined && !isValidGeoArrowColumns(candidate.columns, count)) {
    return false;
  }
  if (
    candidate.featureIds !== undefined &&
    (!Array.isArray(candidate.featureIds) || candidate.featureIds.length !== count)
  )
    return false;

  return true;
}

/**
 * Computes a 2D bounding box [minX, minY, maxX, maxY] for a {@link GeoArrowBatch}
 * in a single fast, vectorized pass over the flat coordinates buffer.
 * Returns null if the batch contains no finite coordinates.
 */
export function computeGeoArrowBBox(batch: GeoArrowBatch): [number, number, number, number] | null {
  if (batch.bbox) return [...batch.bbox];
  const { coordinates, coordDimensions } = batch;
  if (coordinates.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const step = coordDimensions;
  for (let i = 0; i < coordinates.length; i += step) {
    const x = coordinates[i];
    const y = coordinates[i + 1];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  return minX === Infinity ? null : [minX, minY, maxX, maxY];
}

/**
 * Antimeridian-aware extent `[west, south, east, north]` of a {@link GeoArrowBatch},
 * matching {@link antimeridianAwareBbox} by taking the short way round 180 degrees
 * across per-part longitude intervals (with `east > 180` when wrapped).
 */
export function antimeridianAwareGeoArrowBbox(
  batch: GeoArrowBatch,
): [number, number, number, number] | null {
  const plain = computeGeoArrowBBox(batch);
  if (!plain) return null;
  const [plainWest, south, plainEast, north] = plain;
  if (plainWest >= -180 && plainEast <= 180 && plainEast - plainWest <= 180) {
    return plain;
  }

  const {
    geometryType,
    coordinates,
    coordDimensions: dim,
    geomOffsets,
    ringOffsets,
    polygonOffsets,
    featureCount,
  } = batch;
  const intervals: [number, number][] = [];

  const pushVertexRange = (vStart: number, vEnd: number) => {
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (let v = vStart; v < vEnd; v++) {
      const o = v * dim;
      const lon = coordinates[o];
      const lat = coordinates[o + 1];
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }
    if (minLon !== Infinity) intervals.push([minLon, maxLon]);
  };

  if (geometryType === "Point" || geometryType === "MultiPoint") {
    const vertexCount = Math.floor(coordinates.length / dim);
    for (let v = 0; v < vertexCount; v++) {
      const o = v * dim;
      const lon = coordinates[o];
      const lat = coordinates[o + 1];
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        intervals.push([lon, lon]);
      }
    }
  } else if (geometryType === "LineString" && geomOffsets) {
    for (let i = 0; i < featureCount; i++) {
      pushVertexRange(geomOffsets[i], geomOffsets[i + 1]);
    }
  } else if (geometryType === "MultiLineString" && geomOffsets && ringOffsets) {
    for (let i = 0; i < featureCount; i++) {
      const lStart = geomOffsets[i];
      const lEnd = geomOffsets[i + 1];
      for (let l = lStart; l < lEnd; l++) {
        pushVertexRange(ringOffsets[l], ringOffsets[l + 1]);
      }
    }
  } else if (geometryType === "Polygon" && geomOffsets && ringOffsets) {
    for (let i = 0; i < featureCount; i++) {
      const rStart = geomOffsets[i];
      const rEnd = geomOffsets[i + 1];
      if (rEnd > rStart) {
        // Outer ring bounds the polygon's holes.
        pushVertexRange(ringOffsets[rStart], ringOffsets[rStart + 1]);
      }
    }
  } else if (geometryType === "MultiPolygon" && polygonOffsets && geomOffsets && ringOffsets) {
    for (let i = 0; i < featureCount; i++) {
      const pStart = polygonOffsets[i];
      const pEnd = polygonOffsets[i + 1];
      for (let p = pStart; p < pEnd; p++) {
        const rStart = geomOffsets[p];
        const rEnd = geomOffsets[p + 1];
        if (rEnd > rStart) {
          pushVertexRange(ringOffsets[rStart], ringOffsets[rStart + 1]);
        }
      }
    }
  }

  const lon = shortestLongitudeExtent(intervals);
  return lon ? [lon[0], south, lon[1], north] : plain;
}

/**
 * Read a single GeoJSON {@link Feature} at `index` from a {@link GeoArrowBatch}
 * without materializing the entire collection.
 */
export function getGeoArrowFeature(
  batch: GeoArrowBatch,
  index: number,
): Feature<Geometry | null> | null {
  if (index < 0 || index >= batch.featureCount) return null;
  const {
    geometryType,
    coordinates,
    coordDimensions: dim,
    geomOffsets,
    ringOffsets,
    polygonOffsets,
    properties,
    featureIds,
  } = batch;

  const readPosition = (vertexIdx: number): Position => {
    const o = vertexIdx * dim;
    return dim === 3
      ? [coordinates[o], coordinates[o + 1], coordinates[o + 2]]
      : [coordinates[o], coordinates[o + 1]];
  };

  const readLine = (startVertex: number, endVertex: number): Position[] => {
    const count = endVertex - startVertex;
    const line: Position[] = new Array(count);
    for (let i = 0; i < count; i++) {
      line[i] = readPosition(startVertex + i);
    }
    return line;
  };

  const props = batch.columns
    ? getGeoArrowFeatureProperties(batch, index)
    : properties
      ? { ...properties[index] }
      : {};
  const id = featureIds ? featureIds[index] : undefined;

  let geometry: Geometry | null = null;
  switch (geometryType) {
    case "Point": {
      const o = index * dim;
      if (
        o + 1 < coordinates.length &&
        Number.isFinite(coordinates[o]) &&
        Number.isFinite(coordinates[o + 1])
      ) {
        geometry = {
          type: "Point",
          coordinates: readPosition(index),
        } as Point;
      }
      break;
    }
    case "MultiPoint": {
      if (geomOffsets) {
        const start = geomOffsets[index];
        const end = geomOffsets[index + 1];
        if (end > start) {
          geometry = {
            type: "MultiPoint",
            coordinates: readLine(start, end),
          } as MultiPoint;
        }
      }
      break;
    }
    case "LineString": {
      if (geomOffsets) {
        const start = geomOffsets[index];
        const end = geomOffsets[index + 1];
        if (end > start) {
          geometry = {
            type: "LineString",
            coordinates: readLine(start, end),
          } as LineString;
        }
      }
      break;
    }
    case "MultiLineString": {
      if (geomOffsets && ringOffsets) {
        const startLine = geomOffsets[index];
        const endLine = geomOffsets[index + 1];
        const lines: Position[][] = [];
        for (let l = startLine; l < endLine; l++) {
          const vStart = ringOffsets[l];
          const vEnd = ringOffsets[l + 1];
          if (vEnd > vStart) {
            lines.push(readLine(vStart, vEnd));
          }
        }
        if (lines.length > 0) {
          geometry = {
            type: "MultiLineString",
            coordinates: lines,
          } as MultiLineString;
        }
      }
      break;
    }
    case "Polygon": {
      if (geomOffsets && ringOffsets) {
        const startRing = geomOffsets[index];
        const endRing = geomOffsets[index + 1];
        const rings: Position[][] = [];
        for (let r = startRing; r < endRing; r++) {
          const vStart = ringOffsets[r];
          const vEnd = ringOffsets[r + 1];
          if (vEnd > vStart) {
            rings.push(readLine(vStart, vEnd));
          }
        }
        if (rings.length > 0) {
          geometry = {
            type: "Polygon",
            coordinates: rings,
          } as Polygon;
        }
      }
      break;
    }
    case "MultiPolygon": {
      if (polygonOffsets && geomOffsets && ringOffsets) {
        const startPoly = polygonOffsets[index];
        const endPoly = polygonOffsets[index + 1];
        const polys: Position[][][] = [];
        for (let p = startPoly; p < endPoly; p++) {
          const startRing = geomOffsets[p];
          const endRing = geomOffsets[p + 1];
          const rings: Position[][] = [];
          for (let r = startRing; r < endRing; r++) {
            const vStart = ringOffsets[r];
            const vEnd = ringOffsets[r + 1];
            if (vEnd > vStart) {
              rings.push(readLine(vStart, vEnd));
            }
          }
          if (rings.length > 0) polys.push(rings);
        }
        if (polys.length > 0) {
          geometry = {
            type: "MultiPolygon",
            coordinates: polys,
          } as MultiPolygon;
        }
      }
      break;
    }
  }

  return {
    type: "Feature",
    id,
    properties: props,
    geometry,
  };
}

/**
 * Materialize at most `maxCount` leading features from a {@link GeoArrowBatch}
 * into a {@link FeatureCollection}. Used by sampling consumers (style
 * suggestions, quick-filter profiling) without materializing 100k+ features.
 */
export function sampleGeoArrowFeatures(
  batch: GeoArrowBatch,
  maxCount: number,
): FeatureCollection<Geometry | null> {
  if (!Number.isFinite(maxCount) || maxCount <= 0) {
    return { type: "FeatureCollection", features: [] };
  }
  const count = Math.min(batch.featureCount, Math.floor(maxCount));
  const features: Feature<Geometry | null>[] = new Array(count);
  for (let i = 0; i < count; i++) {
    features[i] = getGeoArrowFeature(batch, i)!;
  }
  return {
    type: "FeatureCollection",
    features,
  };
}

const geoArrowHasZCache = new WeakMap<GeoArrowBatch, boolean>();
const geoArrowHasFiniteZCache = new WeakMap<GeoArrowBatch, boolean>();

/**
 * Returns true when any coordinate in a {@link GeoArrowBatch} carries a finite,
 * non-zero Z value (or any finite Z when `includeZero` is true). Cached per
 * immutable batch.
 */
export function geoArrowHasZCoordinates(
  batch: GeoArrowBatch | null | undefined,
  includeZero = false,
): boolean {
  if (!batch || batch.coordDimensions < 3) return false;
  const cache = includeZero ? geoArrowHasFiniteZCache : geoArrowHasZCache;
  const cached = cache.get(batch);
  if (cached !== undefined) return cached;
  const stride = batch.coordDimensions;
  const coordinates = batch.coordinates;
  let result = false;
  for (let i = 2; i < coordinates.length; i += stride) {
    const z = coordinates[i];
    if (Number.isFinite(z) && (includeZero || z !== 0)) {
      result = true;
      break;
    }
  }
  cache.set(batch, result);
  return result;
}

/**
 * Estimate the UTF-8 byte length of a JSON-serialized string literal (including
 * surrounding quotes, multi-byte UTF-8 sequences, and JSON escape sequences).
 */
function estimateJsonStringUtf8Bytes(value: string): number {
  let bytes = 2; // opening and closing quotes
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d)) {
      // \", \\, \b, \t, \n, \f, \r
      bytes += 2;
    } else if (code < 0x20) {
      // \u00XX
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Estimate the serialized UTF-8 GeoJSON byte length of a {@link GeoArrowBatch}
 * without materializing or stringifying the collection. Unlike
 * {@link estimateGeoArrowByteLength} (which measures resident typed-array bytes
 * and counts dictionary strings once), this accounts for multi-byte UTF-8
 * encoding, JSON string escaping, repeated dictionary string occurrences, and
 * per-feature JSON framing so save-time embed warnings reflect actual
 * serialized file size.
 */
export function estimateGeoArrowSerializedGeoJsonBytes(batch: GeoArrowBatch): number {
  const { featureCount, coordinates, coordDimensions, columns, properties } = batch;
  if (featureCount === 0) return 44; // {"type":"FeatureCollection","features":[]}

  // Per-feature GeoJSON wrapper (~75 bytes) + ~12 UTF-8 bytes per ordinate.
  let bytes = 44 + featureCount * 75 + coordinates.length * 12;
  if (coordDimensions === 3) bytes += featureCount * 4;

  if (columns) {
    const sampleStep = Math.max(1, Math.floor(featureCount / 2000));
    const sampledCount = Math.ceil(featureCount / sampleStep);
    const scale = featureCount / sampledCount;
    const encoder = new TextEncoder();

    for (let c = 0; c < columns.names.length; c++) {
      // "key": + comma separator
      const keyOverhead = estimateJsonStringUtf8Bytes(columns.names[c]) + 2;
      const col = columns.columns[c];
      let sampleValueBytes = 0;
      switch (col.kind) {
        case "int32":
          sampleValueBytes = sampledCount * 7;
          break;
        case "float64":
          sampleValueBytes = sampledCount * 12;
          break;
        case "bool":
          sampleValueBytes = sampledCount * 5;
          break;
        case "dict-string": {
          const dict = col.dictionary;
          const dictByteLengths = new Uint32Array(dict.length);
          for (let d = 0; d < dict.length; d++) {
            const entry = dict[d];
            dictByteLengths[d] = entry !== undefined ? estimateJsonStringUtf8Bytes(entry) : 4;
          }
          const codes = col.codes;
          for (let i = 0; i < featureCount; i += sampleStep) {
            const code = codes[i];
            sampleValueBytes += code < dictByteLengths.length ? dictByteLengths[code] : 4;
          }
          break;
        }
        case "string": {
          for (let i = 0; i < featureCount; i += sampleStep) {
            const s = col.values[i];
            sampleValueBytes += typeof s === "string" ? estimateJsonStringUtf8Bytes(s) : 4;
          }
          break;
        }
        case "json": {
          for (let i = 0; i < featureCount; i += sampleStep) {
            const v = col.values[i];
            if (typeof v === "string") {
              sampleValueBytes += estimateJsonStringUtf8Bytes(v);
            } else if (v == null) {
              sampleValueBytes += 4;
            } else {
              try {
                sampleValueBytes += encoder.encode(JSON.stringify(v)).byteLength;
              } catch {
                sampleValueBytes += 24;
              }
            }
          }
          break;
        }
      }
      bytes += Math.round(featureCount * keyOverhead + sampleValueBytes * scale);
    }
  } else if (properties && properties.length > 0) {
    const encoder = new TextEncoder();
    const sampleStep = Math.max(1, Math.floor(properties.length / 500));
    let sampled = 0;
    let propBytes = 0;
    for (let i = 0; i < properties.length; i += sampleStep) {
      sampled++;
      try {
        propBytes += encoder.encode(JSON.stringify(properties[i])).byteLength;
      } catch {
        propBytes += 32;
      }
    }
    if (sampled > 0) {
      bytes += Math.round((propBytes / sampled) * featureCount);
    }
  }

  return bytes;
}

/**
 * True when a GeoJSON FeatureCollection mixes 2D (`[x, y]`) and 3D (`[x, y, z]`)
 * positions across features/vertices. Because {@link GeoArrowBatch} uses a single
 * `coordDimensions` per batch and zero-fills missing Z ordinates, deferring
 * GeoJSON on mixed-dimension inputs would alter round-tripped coordinates.
 */
export function hasMixedCoordinateDimensions(fc: FeatureCollection): boolean {
  let seen2d = false;
  let seen3d = false;
  const checkPosition = (pos: unknown): boolean => {
    if (!Array.isArray(pos) || pos.length < 2) return false;
    if (pos.length >= 3 && typeof pos[2] === "number" && Number.isFinite(pos[2])) {
      seen3d = true;
    } else {
      seen2d = true;
    }
    return seen2d && seen3d;
  };
  const walkCoords = (coords: unknown): boolean => {
    if (!Array.isArray(coords) || coords.length === 0) return false;
    if (typeof coords[0] === "number") return checkPosition(coords);
    for (let i = 0; i < coords.length; i++) {
      if (walkCoords(coords[i])) return true;
    }
    return false;
  };
  for (const feature of fc.features) {
    const g = feature?.geometry;
    if (!g || g.type === "GeometryCollection") continue;
    if (walkCoords(g.coordinates)) return true;
  }
  return false;
}

/**
 * Return the attribute field names of a {@link GeoArrowBatch} in O(columns)
 * when columnar attributes are present, or by scanning a sample of row objects.
 */
export function getGeoArrowColumnNames(batch: GeoArrowBatch): string[] {
  if (batch.columns) {
    return [...batch.columns.names];
  }
  if (!batch.properties || batch.properties.length === 0) return [];
  const names = new Set<string>();
  const sampleLimit = Math.min(batch.properties.length, 500);
  for (let i = 0; i < sampleLimit; i++) {
    const props = batch.properties[i];
    if (!props) continue;
    for (const key of Object.keys(props)) names.add(key);
  }
  return [...names];
}

/**
 * Convert a {@link GeoArrowBatch} to a standard GeoJSON {@link FeatureCollection}.
 * Lossless round-trip converter for renderers or components (Cesium, Attribute Table, Turf)
 * that expect standard GeoJSON objects.
 */
export function geoArrowToFeatureCollection(
  batch: GeoArrowBatch,
): FeatureCollection<Geometry | null> {
  const features: Feature<Geometry | null>[] = new Array(batch.featureCount);
  for (let i = 0; i < batch.featureCount; i++) {
    features[i] = getGeoArrowFeature(batch, i)!;
  }
  return {
    type: "FeatureCollection",
    features,
  };
}

function extractVerticesForLineOrMultiPoint(
  geometry: Geometry | null | undefined,
  primaryType: "LineString" | "MultiPoint",
): ReadonlyArray<Position> | null {
  if (!geometry) return null;
  if (primaryType === "LineString") {
    if (geometry.type === "LineString" && Array.isArray(geometry.coordinates)) {
      return geometry.coordinates;
    }
    return null;
  }
  if (primaryType === "MultiPoint") {
    if (geometry.type === "MultiPoint" && Array.isArray(geometry.coordinates)) {
      return geometry.coordinates;
    }
    if (geometry.type === "Point" && Array.isArray(geometry.coordinates)) {
      // Point promoted to MultiPoint: exactly one vertex
      return [geometry.coordinates];
    }
    return null;
  }
  return null;
}

function extractLinesForMultiLineString(
  geometry: Geometry | null | undefined,
): ReadonlyArray<ReadonlyArray<Position>> | null {
  if (!geometry) return null;
  if (geometry.type === "MultiLineString" && Array.isArray(geometry.coordinates)) {
    return geometry.coordinates;
  }
  if (geometry.type === "LineString" && Array.isArray(geometry.coordinates)) {
    return [geometry.coordinates];
  }
  return null;
}

function extractPolygonsForMultiPolygon(
  geometry: Geometry | null | undefined,
): ReadonlyArray<ReadonlyArray<ReadonlyArray<Position>>> | null {
  if (!geometry) return null;
  if (geometry.type === "MultiPolygon" && Array.isArray(geometry.coordinates)) {
    return geometry.coordinates;
  }
  if (geometry.type === "Polygon" && Array.isArray(geometry.coordinates)) {
    return [geometry.coordinates];
  }
  return null;
}

/**
 * Flatten supported Point, MultiPoint, LineString, MultiLineString, Polygon,
 * and MultiPolygon collections into contiguous GeoArrow buffers.
 *
 * Mixed single/multi variants of the same family are automatically promoted
 * (`Point -> MultiPoint`, `LineString -> MultiLineString`, `Polygon -> MultiPolygon`).
 * Empty collections produce an empty Point batch; unsupported geometries
 * (`GeometryCollection` or incompatible mixes) return null.
 */
export function featureCollectionToGeoArrow(
  collection: FeatureCollection<Geometry | null>,
  options: GeoArrowConversionOptions = {},
): GeoArrowBatch | null {
  const { features } = collection;
  if (!features || features.length === 0) {
    return {
      geometryType: "Point",
      coordinates: new Float64Array(0),
      coordDimensions: 2,
      featureCount: 0,
      ...(options.columnar ? { columns: { names: [], columns: [] } } : { properties: [] }),
    };
  }

  // Detect dominant geometry type
  let primaryType: GeoArrowGeometryType | null = null;
  let hasZ = false;

  const positionHasZ = (position: Position) => position.length > 2 && Number.isFinite(position[2]);

  for (const f of features) {
    const g = f.geometry;
    if (!g) continue;
    if (primaryType === null) {
      if (
        g.type === "Point" ||
        g.type === "MultiPoint" ||
        g.type === "LineString" ||
        g.type === "MultiLineString" ||
        g.type === "Polygon" ||
        g.type === "MultiPolygon"
      ) {
        primaryType = g.type;
      } else {
        return null; // GeometryCollection or unsupported
      }
    } else if (g.type !== primaryType) {
      // Promote compatible single/multi pairs within the same geometry family
      if (
        (primaryType === "Point" && g.type === "MultiPoint") ||
        (primaryType === "MultiPoint" && g.type === "Point")
      ) {
        primaryType = "MultiPoint";
      } else if (
        (primaryType === "LineString" && g.type === "MultiLineString") ||
        (primaryType === "MultiLineString" && g.type === "LineString")
      ) {
        primaryType = "MultiLineString";
      } else if (
        (primaryType === "Polygon" && g.type === "MultiPolygon") ||
        (primaryType === "MultiPolygon" && g.type === "Polygon")
      ) {
        primaryType = "MultiPolygon";
      } else {
        return null; // Incompatible mixed types
      }
    }

    // Inspect every vertex: Z may first appear later in a line or ring.
    if (!hasZ) {
      if (g.type === "Point") hasZ = positionHasZ(g.coordinates);
      else if (g.type === "LineString" || g.type === "MultiPoint") {
        hasZ = g.coordinates.some(positionHasZ);
      } else if (g.type === "Polygon" || g.type === "MultiLineString") {
        hasZ = g.coordinates.some((ring) => ring.some(positionHasZ));
      } else if (g.type === "MultiPolygon") {
        hasZ = g.coordinates.some((poly) => poly.some((ring) => ring.some(positionHasZ)));
      }
    }
  }

  if (!primaryType) primaryType = "Point";
  const dim: 2 | 3 = hasZ ? 3 : 2;

  // Extract feature IDs and properties (either columnar buffers or row objects)
  const featureCount = features.length;
  let hasAnyId = false;
  for (let i = 0; i < featureCount; i++) {
    if (features[i].id !== undefined) {
      hasAnyId = true;
      break;
    }
  }
  const featureIds = hasAnyId
    ? Array.from({ length: featureCount }, (_, i) => features[i].id)
    : undefined;

  let properties: Record<string, unknown>[] | undefined;
  let columns: GeoArrowPropertyColumns | undefined;
  if (options.columnar) {
    const rawProps = new Array<Record<string, unknown> | null | undefined>(featureCount);
    for (let i = 0; i < featureCount; i++) rawProps[i] = features[i].properties;
    columns = packPropertiesToColumns(rawProps, featureCount);
  } else {
    properties = new Array<Record<string, unknown>>(featureCount);
    for (let i = 0; i < featureCount; i++) {
      properties[i] = features[i].properties ?? {};
    }
  }

  const attrPart = {
    ...(columns ? { columns } : {}),
    ...(properties ? { properties } : {}),
    ...(featureIds ? { featureIds } : {}),
  };

  // Handle Point specialization (no offsets needed)
  if (primaryType === "Point") {
    const coordinates = new Float64Array(featureCount * dim);
    for (let i = 0; i < featureCount; i++) {
      const g = features[i].geometry;
      const o = i * dim;
      if (g && g.type === "Point" && Array.isArray(g.coordinates)) {
        coordinates[o] = Number(g.coordinates[0] ?? NaN);
        coordinates[o + 1] = Number(g.coordinates[1] ?? NaN);
        if (dim === 3) coordinates[o + 2] = Number(g.coordinates[2] ?? 0);
      } else {
        coordinates[o] = NaN;
        coordinates[o + 1] = NaN;
        if (dim === 3) coordinates[o + 2] = NaN;
      }
    }
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates,
      coordDimensions: dim,
      featureCount,
      ...attrPart,
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  // Handle LineString / MultiPoint (1 level of offsets)
  if (primaryType === "LineString" || primaryType === "MultiPoint") {
    const geomOffsets = new Int32Array(featureCount + 1);
    let totalVertices = 0;

    for (let i = 0; i < featureCount; i++) {
      geomOffsets[i] = totalVertices;
      const vertices = extractVerticesForLineOrMultiPoint(features[i].geometry, primaryType);
      if (vertices) {
        totalVertices += vertices.length;
      }
    }
    geomOffsets[featureCount] = totalVertices;

    const coordinates = new Float64Array(totalVertices * dim);
    let vIdx = 0;

    for (let i = 0; i < featureCount; i++) {
      const vertices = extractVerticesForLineOrMultiPoint(features[i].geometry, primaryType);
      if (vertices) {
        for (const coord of vertices) {
          const o = vIdx * dim;
          coordinates[o] = Number(coord[0] ?? NaN);
          coordinates[o + 1] = Number(coord[1] ?? NaN);
          if (dim === 3) coordinates[o + 2] = Number(coord[2] ?? 0);
          vIdx++;
        }
      }
    }

    const batch: GeoArrowBatch = {
      geometryType: primaryType,
      coordinates,
      coordDimensions: dim,
      geomOffsets,
      featureCount,
      ...attrPart,
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  // Handle MultiLineString (2 levels of offsets: geomOffsets -> ringOffsets -> coordinates)
  if (primaryType === "MultiLineString") {
    const geomOffsets = new Int32Array(featureCount + 1);
    let totalLines = 0;
    let totalVertices = 0;

    for (let i = 0; i < featureCount; i++) {
      geomOffsets[i] = totalLines;
      const lines = extractLinesForMultiLineString(features[i].geometry);
      if (lines) {
        totalLines += lines.length;
        for (const line of lines) {
          totalVertices += line.length;
        }
      }
    }
    geomOffsets[featureCount] = totalLines;

    const ringOffsets = new Int32Array(totalLines + 1);
    const coordinates = new Float64Array(totalVertices * dim);
    let lIdx = 0;
    let vIdx = 0;

    for (let i = 0; i < featureCount; i++) {
      const lines = extractLinesForMultiLineString(features[i].geometry);
      if (lines) {
        for (const line of lines) {
          ringOffsets[lIdx++] = vIdx;
          for (const coord of line) {
            const o = vIdx * dim;
            coordinates[o] = Number(coord[0] ?? NaN);
            coordinates[o + 1] = Number(coord[1] ?? NaN);
            if (dim === 3) coordinates[o + 2] = Number(coord[2] ?? 0);
            vIdx++;
          }
        }
      }
    }
    ringOffsets[totalLines] = vIdx;

    const batch: GeoArrowBatch = {
      geometryType: "MultiLineString",
      coordinates,
      coordDimensions: dim,
      geomOffsets,
      ringOffsets,
      featureCount,
      ...attrPart,
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  // Handle Polygon (2 levels of offsets: geomOffsets -> ringOffsets -> coordinates)
  if (primaryType === "Polygon") {
    const geomOffsets = new Int32Array(featureCount + 1);
    let totalRings = 0;
    let totalVertices = 0;

    for (let i = 0; i < featureCount; i++) {
      geomOffsets[i] = totalRings;
      const g = features[i].geometry;
      if (g && g.type === "Polygon" && Array.isArray(g.coordinates)) {
        totalRings += g.coordinates.length;
        for (const ring of g.coordinates) {
          totalVertices += ring.length;
        }
      }
    }
    geomOffsets[featureCount] = totalRings;

    const ringOffsets = new Int32Array(totalRings + 1);
    const coordinates = new Float64Array(totalVertices * dim);
    let rIdx = 0;
    let vIdx = 0;

    for (let i = 0; i < featureCount; i++) {
      const g = features[i].geometry;
      if (g && g.type === "Polygon" && Array.isArray(g.coordinates)) {
        for (const ring of g.coordinates) {
          ringOffsets[rIdx++] = vIdx;
          for (const coord of ring) {
            const o = vIdx * dim;
            coordinates[o] = Number(coord[0] ?? NaN);
            coordinates[o + 1] = Number(coord[1] ?? NaN);
            if (dim === 3) coordinates[o + 2] = Number(coord[2] ?? 0);
            vIdx++;
          }
        }
      }
    }
    ringOffsets[totalRings] = vIdx;

    const batch: GeoArrowBatch = {
      geometryType: "Polygon",
      coordinates,
      coordDimensions: dim,
      geomOffsets,
      ringOffsets,
      featureCount,
      ...attrPart,
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  // Handle MultiPolygon (3 levels: polygonOffsets -> geomOffsets -> ringOffsets -> coordinates)
  if (primaryType === "MultiPolygon") {
    const polygonOffsets = new Int32Array(featureCount + 1);
    let totalPolygons = 0;
    let totalRings = 0;
    let totalVertices = 0;

    for (let i = 0; i < featureCount; i++) {
      polygonOffsets[i] = totalPolygons;
      const polys = extractPolygonsForMultiPolygon(features[i].geometry);
      if (polys) {
        totalPolygons += polys.length;
        for (const poly of polys) {
          totalRings += poly.length;
          for (const ring of poly) {
            totalVertices += ring.length;
          }
        }
      }
    }
    polygonOffsets[featureCount] = totalPolygons;

    const geomOffsets = new Int32Array(totalPolygons + 1);
    const ringOffsets = new Int32Array(totalRings + 1);
    const coordinates = new Float64Array(totalVertices * dim);
    let pIdx = 0;
    let rIdx = 0;
    let vIdx = 0;

    for (let i = 0; i < featureCount; i++) {
      const polys = extractPolygonsForMultiPolygon(features[i].geometry);
      if (polys) {
        for (const poly of polys) {
          geomOffsets[pIdx++] = rIdx;
          for (const ring of poly) {
            ringOffsets[rIdx++] = vIdx;
            for (const coord of ring) {
              const o = vIdx * dim;
              coordinates[o] = Number(coord[0] ?? NaN);
              coordinates[o + 1] = Number(coord[1] ?? NaN);
              if (dim === 3) coordinates[o + 2] = Number(coord[2] ?? 0);
              vIdx++;
            }
          }
        }
      }
    }
    geomOffsets[totalPolygons] = rIdx;
    ringOffsets[totalRings] = vIdx;

    const batch: GeoArrowBatch = {
      geometryType: "MultiPolygon",
      coordinates,
      coordDimensions: dim,
      polygonOffsets,
      geomOffsets,
      ringOffsets,
      featureCount,
      ...attrPart,
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  return null;
}

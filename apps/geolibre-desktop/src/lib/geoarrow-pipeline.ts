// High-performance GeoArrow binary vector pipeline for GeoLibre.
//
// Decodes WKB binary geometries and DuckDB Arrow record batches straight into
// contiguous GeoArrow typed-array buffers (`Float64Array` coordinates,
// `Int32Array` offsets, and typed columnar attributes) without `ST_AsGeoJSON`
// text serialization or `JSON.parse`.

import {
  computeGeoArrowBBox,
  featureCollectionToGeoArrow,
  geoArrowToFeatureCollection,
  packPropertiesToColumns,
  packPropertiesToColumnsAsync,
  type GeoArrowBatch,
  type GeoArrowGeometryType,
} from "@geolibre/core";
import { rowsFromResult, type ArrowSchemaField } from "./arrow-decimal";
import { FEATURE_SLICE_BUDGET_MS, yieldToEventLoop } from "./duckdb-feature-batches";
import { normalizePropertyValue } from "./duckdb-geometry";
import { decodeWkb } from "./geometry-wkb";
import type { Feature, FeatureCollection, Geometry } from "geojson";

function wkbCellToBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value.length > 0 ? value : null;
  if (typeof value === "string" && value.length > 0) {
    try {
      return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
    } catch {
      return null;
    }
  }
  return null;
}

interface DecodedWkbInfo {
  code: number;
  hasZ: boolean;
  hasSrid: boolean;
  little: boolean;
  dim: 2 | 3;
}

function inspectWkbHeader(bytes: Uint8Array): DecodedWkbInfo | null {
  if (bytes.length < 5) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getUint8(0) === 1;
  const rawType = view.getUint32(1, little);

  const hasEwkbZ = (rawType & 0x80000000) !== 0;
  const hasSrid = (rawType & 0x20000000) !== 0;
  const baseType = rawType & 0xffff;
  const isoGroup = Math.floor((baseType % 4000) / 1000);
  const code = baseType % 1000;
  const hasZ = hasEwkbZ || isoGroup === 1 || isoGroup === 3;

  return { code, hasZ, hasSrid, little, dim: hasZ ? 3 : 2 };
}

export interface WkbGeoArrowOptions {
  /**
   * When true, pack attributes into typed columnar buffers (`batch.columns`)
   * instead of retaining a row-oriented `batch.properties` JS object array.
   */
  columnar?: boolean;
}

/**
 * Decode rows containing raw WKB geometry buffers into a contiguous {@link GeoArrowBatch}.
 *
 * Scans WKB headers to determine geometry type, then decodes coordinates directly
 * into contiguous typed arrays (`Float64Array` + `Int32Array` offsets).
 *
 * @param rows Query result rows (e.g. from DuckDB `ST_Read` with `keep_wkb=true`, or `ST_AsWKB`).
 * @param wkbColumn Name of the column carrying WKB bytes.
 * @param preferredType Optional hint if the geometry column type is already known.
 * @param outFeatures Optional out-param receiving decoded features when non-Point fallback runs.
 * @param options Optional columnar attribute packing options.
 * @returns The optimized GeoArrowBatch, or `null` for unsupported mixed geometries.
 */
export function wkbRowsToGeoArrowBatch(
  rows: ReadonlyArray<Record<string, unknown>>,
  wkbColumn: string,
  preferredType?: GeoArrowGeometryType,
  outFeatures?: { features?: Feature<Geometry | null>[] },
  options?: WkbGeoArrowOptions,
): GeoArrowBatch | null {
  const featureCount = rows.length;
  if (featureCount === 0) {
    return {
      geometryType: preferredType ?? "Point",
      coordinates: new Float64Array(0),
      coordDimensions: 2,
      featureCount: 0,
      ...(options?.columnar ? { columns: { names: [], columns: [] } } : { properties: [] }),
    };
  }

  // First pass: extract properties and inspect WKB headers once per row.
  const properties: Record<string, unknown>[] = new Array(featureCount);
  const wkbBytesList: (Uint8Array | null)[] = new Array(featureCount);
  const wkbHeaders: (DecodedWkbInfo | null)[] = new Array(featureCount);

  let hasValidGeom = false;
  let isAllPoints = true;
  let hasZ = false;

  for (let i = 0; i < featureCount; i++) {
    const row = rows[i];
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === wkbColumn || value instanceof Uint8Array) continue;
      props[key] = normalizePropertyValue(value);
    }
    properties[i] = props;

    const bytes = wkbCellToBytes(row[wkbColumn]);
    wkbBytesList[i] = bytes;

    if (bytes) {
      const header = inspectWkbHeader(bytes);
      wkbHeaders[i] = header;
      if (header) {
        hasValidGeom = true;
        if (header.code !== 1) {
          isAllPoints = false;
        }
        if (header.hasZ) hasZ = true;
      }
    } else {
      wkbHeaders[i] = null;
    }
  }

  const dim: 2 | 3 = hasZ ? 3 : 2;

  // Handle Point geometries directly from WKB bytes without creating GeoJSON objects.
  if (hasValidGeom && isAllPoints) {
    const coordinates = new Float64Array(featureCount * dim);
    for (let i = 0; i < featureCount; i++) {
      const bytes = wkbBytesList[i];
      const header = wkbHeaders[i];
      const o = i * dim;
      if (bytes && header && bytes.length >= 21) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const coordOffset = header.hasSrid ? 9 : 5;

        if (coordOffset + 16 <= bytes.length) {
          coordinates[o] = view.getFloat64(coordOffset, header.little);
          coordinates[o + 1] = view.getFloat64(coordOffset + 8, header.little);
          if (dim === 3) {
            coordinates[o + 2] =
              header.hasZ && coordOffset + 24 <= bytes.length
                ? view.getFloat64(coordOffset + 16, header.little)
                : 0;
          }
        } else {
          coordinates[o] = NaN;
          coordinates[o + 1] = NaN;
          if (dim === 3) coordinates[o + 2] = NaN;
        }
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
      ...(options?.columnar
        ? { columns: packPropertiesToColumns(properties, featureCount) }
        : { properties }),
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  // For LineString, MultiLineString, Polygon, MultiPolygon, or MultiPoint,
  // decode WKB once and flatten into contiguous GeoArrow buffers.
  const features = decodeWkbRowsToFeatures(rows, wkbColumn);
  if (outFeatures) {
    outFeatures.features = features;
  }

  const fc = { type: "FeatureCollection" as const, features };
  return featureCollectionToGeoArrow(fc as FeatureCollection<Geometry | null>, {
    columnar: options?.columnar,
  });
}

/** One Apache Arrow record batch from DuckDB `connection.send()`. */
export interface ArrowWkbBatch {
  numRows?: number;
  toArray: () => { toJSON?: () => Record<string, unknown>; [key: string]: unknown }[];
  schema?: { fields?: ReadonlyArray<ArrowSchemaField> };
  getChildAt?: (index: number) => { get: (rowIndex: number) => unknown } | null | undefined;
}

export interface ArrowWkbBatchOptions {
  /** Column holding `ST_AsWKB(...)` bytes. */
  wkbColumn: string;
  /** Original geometry column name to omit from attributes. */
  geometryColumn?: string;
  /** Per-slice main-thread budget in ms before yielding. */
  sliceBudgetMs?: number;
  now?: () => number;
  yieldFn?: () => Promise<void>;
}

/**
 * Stream DuckDB Arrow record batches carrying binary `ST_AsWKB` geometry into a
 * columnar {@link GeoArrowBatch} without `ST_AsGeoJSON` serialization or `JSON.parse`.
 *
 * Rows are buffered across Arrow batches so geometry promotion and attribute
 * column widths can be inferred in one pass before packing into typed arrays.
 * Yields to the event loop across row collection, header/property scanning,
 * WKB decoding, point coordinate extraction, and between attribute columns
 * whenever a slice exceeds `sliceBudgetMs` (geometry buffer flattening and
 * single-column packing run synchronously per pass). Returns `null` if the
 * dataset contains mixed incompatible geometry families (e.g. Points mixed
 * with Polygons).
 */
export async function wkbArrowBatchesToGeoArrowBatch(
  batches: AsyncIterable<ArrowWkbBatch> | Iterable<ArrowWkbBatch>,
  options: ArrowWkbBatchOptions,
): Promise<GeoArrowBatch | null> {
  const { wkbColumn, geometryColumn } = options;
  const budget = options.sliceBudgetMs ?? FEATURE_SLICE_BUDGET_MS;
  const now = options.now ?? (() => performance.now());
  const yieldFn = options.yieldFn ?? yieldToEventLoop;

  const collectedRows: Record<string, unknown>[] = [];
  let sliceStart = now();

  const maybeYield = async () => {
    if (now() - sliceStart > budget) {
      await yieldFn();
      sliceStart = now();
    }
  };

  for await (const batch of batches) {
    sliceStart = now();
    const rows = rowsFromResult(batch);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (geometryColumn && geometryColumn !== wkbColumn && geometryColumn in row) {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          if (k === geometryColumn) continue;
          if (k === "__proto__") {
            Object.defineProperty(cleaned, k, {
              value: v,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          } else {
            cleaned[k] = v;
          }
        }
        collectedRows.push(cleaned);
      } else {
        collectedRows.push(row);
      }
      if ((collectedRows.length & 0xff) === 0) {
        await maybeYield();
      }
    }
  }

  const featureCount = collectedRows.length;
  if (featureCount === 0) {
    return {
      geometryType: "Point",
      coordinates: new Float64Array(0),
      coordDimensions: 2,
      featureCount: 0,
      columns: { names: [], columns: [] },
    };
  }

  // Pass 1: extract normalized properties and inspect WKB headers with yields.
  const properties: Record<string, unknown>[] = new Array(featureCount);
  const wkbBytesList: (Uint8Array | null)[] = new Array(featureCount);
  const wkbHeaders: (DecodedWkbInfo | null)[] = new Array(featureCount);

  let hasValidGeom = false;
  let isAllPoints = true;
  let hasZ = false;

  for (let i = 0; i < featureCount; i++) {
    const row = collectedRows[i];
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === wkbColumn || value instanceof Uint8Array) continue;
      const normalized = normalizePropertyValue(value);
      if (key === "__proto__") {
        Object.defineProperty(props, key, {
          value: normalized,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        props[key] = normalized;
      }
    }
    properties[i] = props;

    const bytes = wkbCellToBytes(row[wkbColumn]);
    wkbBytesList[i] = bytes;
    if (bytes) {
      const header = inspectWkbHeader(bytes);
      wkbHeaders[i] = header;
      if (header) {
        hasValidGeom = true;
        if (header.code !== 1) isAllPoints = false;
        if (header.hasZ) hasZ = true;
      }
    } else {
      wkbHeaders[i] = null;
    }

    if ((i & 0xff) === 0xff) {
      await maybeYield();
    }
  }

  const dim: 2 | 3 = hasZ ? 3 : 2;

  if (hasValidGeom && isAllPoints) {
    const coordinates = new Float64Array(featureCount * dim);
    for (let i = 0; i < featureCount; i++) {
      const bytes = wkbBytesList[i];
      const header = wkbHeaders[i];
      const o = i * dim;
      if (bytes && header && bytes.length >= 21) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const coordOffset = header.hasSrid ? 9 : 5;
        if (coordOffset + 16 <= bytes.length) {
          coordinates[o] = view.getFloat64(coordOffset, header.little);
          coordinates[o + 1] = view.getFloat64(coordOffset + 8, header.little);
          if (dim === 3) {
            coordinates[o + 2] =
              header.hasZ && coordOffset + 24 <= bytes.length
                ? view.getFloat64(coordOffset + 16, header.little)
                : 0;
          }
        } else {
          coordinates[o] = NaN;
          coordinates[o + 1] = NaN;
          if (dim === 3) coordinates[o + 2] = NaN;
        }
      } else {
        coordinates[o] = NaN;
        coordinates[o + 1] = NaN;
        if (dim === 3) coordinates[o + 2] = NaN;
      }
      if ((i & 0xff) === 0xff) {
        await maybeYield();
      }
    }

    const columns = await packPropertiesToColumnsAsync(properties, featureCount, {
      sliceBudgetMs: budget,
      now,
      yieldFn,
    });
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates,
      coordDimensions: dim,
      featureCount,
      columns,
    };
    const bbox = computeGeoArrowBBox(batch);
    return bbox ? { ...batch, bbox } : batch;
  }

  // Non-Point geometries: decode WKB in bounded yielding slices, flatten
  // geometry buffers, and pack attribute columns asynchronously.
  const features: Feature<Geometry | null>[] = new Array(featureCount);
  for (let i = 0; i < featureCount; i++) {
    const bytes = wkbBytesList[i];
    let geometry: Geometry | null = null;
    if (bytes) {
      try {
        geometry = decodeWkb(bytes);
      } catch (err) {
        console.warn("[GeoLibre] Skipped an undecodable WKB geometry in GeoArrow pipeline", err);
      }
    }
    features[i] = {
      type: "Feature",
      geometry,
      properties: properties[i],
    };
    if ((i & 0xff) === 0xff) {
      await maybeYield();
    }
  }

  await maybeYield();
  const fc = { type: "FeatureCollection" as const, features };
  const geoBatch = featureCollectionToGeoArrow(fc as FeatureCollection<Geometry | null>, {
    columnar: false,
  });
  if (!geoBatch) return null;

  await maybeYield();
  const columns = await packPropertiesToColumnsAsync(properties, featureCount, {
    sliceBudgetMs: budget,
    now,
    yieldFn,
  });
  const { properties: _rowProps, ...rest } = geoBatch;
  return { ...rest, columns };
}

/**
 * Decode an array of SQL/DuckDB row records into standard GeoJSON features.
 * Shared between the GeoArrow conversion pipeline and the GeoJSON fallback.
 */
export function decodeWkbRowsToFeatures(
  rows: ReadonlyArray<Record<string, unknown>>,
  wkbColumn: string,
): Feature<Geometry | null>[] {
  const featureCount = rows.length;
  const features: Feature<Geometry | null>[] = new Array(featureCount);
  for (let i = 0; i < featureCount; i++) {
    const row = rows[i];
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === wkbColumn || value instanceof Uint8Array) continue;
      props[key] = normalizePropertyValue(value);
    }
    const bytes = wkbCellToBytes(row[wkbColumn]);
    let geometry: Geometry | null = null;
    if (bytes) {
      try {
        geometry = decodeWkb(bytes);
      } catch (err) {
        console.warn("[GeoLibre] Skipped an undecodable WKB geometry in GeoArrow pipeline", err);
      }
    }
    features[i] = {
      type: "Feature",
      geometry,
      properties: props,
    };
  }
  return features;
}

/**
 * Build a hybrid layer result that holds both a compact binary {@link GeoArrowBatch}
 * and a standard GeoJSON {@link FeatureCollection}.
 */
export function createOptimizedVectorLayerData(
  rows: ReadonlyArray<Record<string, unknown>>,
  wkbColumn: string,
  options?: WkbGeoArrowOptions,
): { geoarrow?: GeoArrowBatch; geojson: FeatureCollection<Geometry | null> } {
  const cached: { features?: Feature<Geometry | null>[] } = {};
  const geoarrow = wkbRowsToGeoArrowBatch(rows, wkbColumn, undefined, cached, options);
  if (geoarrow) {
    const geojson: FeatureCollection<Geometry | null> = cached.features
      ? { type: "FeatureCollection", features: cached.features }
      : geoArrowToFeatureCollection(geoarrow);
    return { geoarrow, geojson };
  }

  // If GeoArrow conversion returned null (e.g. unsupported geometry or failure),
  // retain already-decoded features from the non-Point attempt or decode rows once.
  const features = cached.features ?? decodeWkbRowsToFeatures(rows, wkbColumn);
  return { geojson: { type: "FeatureCollection", features } };
}

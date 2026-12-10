/**
 * Pluggable Cloud Data Warehouse Spatial Pushdown (Pillar 4.1).
 *
 * Provides dialect-aware SQL pushdown query builders, spatial binning (H3 / A5),
 * dynamic MVT & GeoArrow tile generation helpers, and a pluggable connector
 * registry supporting BigQuery, Snowflake, Databricks, MotherDuck, and ClickHouse.
 */

import type { Feature, FeatureCollection, Geometry } from "geojson";
import { featureCollectionToGeoArrow, type GeoArrowBatch } from "./geoarrow";

export const WAREHOUSE_DIALECTS = [
  "bigquery",
  "snowflake",
  "databricks",
  "motherduck",
  "clickhouse",
] as const;

export type WarehouseDialect = (typeof WAREHOUSE_DIALECTS)[number];

export type SpatialBinIndexKind = "h3" | "a5";
export type WarehouseAggregationOp = "count" | "sum" | "avg" | "min" | "max";
export type WarehouseTileFormat = "mvt" | "geoarrow";

export interface WarehouseConnectionConfig {
  readonly dialect: WarehouseDialect;
  /** Table or view reference (e.g. `"my_project.geo.buildings"` or `"nyc_taxi"`). */
  readonly table: string;
  /** Geometry column name (or longitude column for ClickHouse point tables). */
  readonly geometryColumn: string;
  /** Optional latitude column for non-WKT/point-pair tables (notably ClickHouse). */
  readonly latitudeColumn?: string;
  /** Optional coordinate SRID (defaults to 4326). */
  readonly srid?: number;
  /** Optional warehouse endpoint / proxy URL used by HTTP transports. */
  readonly endpointUrl?: string;
  /** Optional catalog / database / warehouse context metadata. */
  readonly database?: string;
  readonly schema?: string;
  readonly warehouse?: string;
  /** Optional BigQuery H3 routine qualifier (defaults to `` `carto-os`.carto ``, e.g. `"carto-os-eu.carto"` for EU datasets). */
  readonly h3RoutinePrefix?: string;
}

export interface ViewportBBox {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}

export interface WarehousePushdownRequest {
  readonly bbox: ViewportBBox;
  readonly zoom: number;
  readonly mode: "features" | "h3" | "a5";
  readonly columns?: readonly string[];
  readonly limit?: number;
  /** Spatial bin resolution override; derived from `zoom` when omitted. */
  readonly resolution?: number;
  /** Metric column for `sum`/`avg`/`min`/`max` spatial binning. */
  readonly metricColumn?: string;
  readonly aggregation?: WarehouseAggregationOp;
}

export interface CompiledWarehouseQuery {
  readonly dialect: WarehouseDialect;
  readonly sql: string;
  readonly mode: "features" | "h3" | "a5";
  readonly resolution?: number;
  readonly bbox: ViewportBBox;
  readonly limit: number;
}

export interface WarehouseTileRequest {
  readonly z: number;
  readonly x: number;
  readonly y: number;
  /** Target wire format for the caller's downstream tile encoder (`buildWarehouseTilePushdownQuery` returns SQL). */
  readonly format: WarehouseTileFormat;
  readonly columns?: readonly string[];
  readonly limit?: number;
  readonly binIndex?: SpatialBinIndexKind;
  readonly metricColumn?: string;
  readonly aggregation?: WarehouseAggregationOp;
}

export interface WarehousePushdownRow {
  readonly geometry?: Geometry | string | null;
  readonly lon?: number;
  readonly lat?: number;
  readonly cell_id?: string;
  readonly [key: string]: unknown;
}

export interface WarehousePushdownResult {
  readonly dialect: WarehouseDialect;
  readonly sql: string;
  readonly geojson: FeatureCollection;
  readonly geoarrow: GeoArrowBatch | null;
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export type WarehouseQueryTransport = (
  query: CompiledWarehouseQuery,
  config: WarehouseConnectionConfig,
) => Promise<readonly WarehousePushdownRow[]>;

export interface WarehouseConnectorAdapter {
  readonly dialect: WarehouseDialect;
  readonly displayName: string;
  readonly supportsNativeH3: boolean;
  readonly supportsNativeA5: boolean;
  readonly supportsNativeMvt: boolean;
  quoteIdentifier(name: string): string;
  quoteTableReference(table: string): string;
  buildFeaturesQuery(
    config: WarehouseConnectionConfig,
    request: WarehousePushdownRequest,
  ): CompiledWarehouseQuery;
  buildSpatialBinQuery(
    config: WarehouseConnectionConfig,
    request: WarehousePushdownRequest,
    indexKind: SpatialBinIndexKind,
  ): CompiledWarehouseQuery;
}

const SAFE_IDENT_PART = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
const SAFE_BQ_PROJECT_PART = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const SAFE_BQ_DATASET_PART = /^[A-Za-z0-9_]{1,128}$/;

/** Validate and quote an identifier segment to prevent SQL injection. */
function validateIdentSegment(segment: string): string {
  const trimmed = segment.trim();
  if (!SAFE_IDENT_PART.test(trimmed)) {
    throw new Error(`Unsafe SQL identifier segment: "${segment}"`);
  }
  return trimmed;
}

/**
 * Validate and quote a BigQuery routine prefix (`dataset` or `project.dataset`).
 * BigQuery dataset names may begin with a digit (e.g. `my-project.2026`).
 */
function quoteBigQueryRoutinePrefix(prefix: string): string {
  const parts = prefix
    .trim()
    .split(".")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 1) {
    if (!SAFE_BQ_DATASET_PART.test(parts[0]!)) {
      throw new Error(`Unsafe BigQuery dataset identifier: "${prefix}"`);
    }
    return `\`${parts[0]}\``;
  }
  if (parts.length === 2) {
    const [project, dataset] = parts;
    if (!SAFE_BQ_PROJECT_PART.test(project!) || !SAFE_BQ_DATASET_PART.test(dataset!)) {
      throw new Error(`Unsafe BigQuery routine prefix: "${prefix}"`);
    }
    return `\`${project}\`.\`${dataset}\``;
  }
  throw new Error(`Invalid BigQuery routine prefix: "${prefix}"`);
}

function quoteBacktickIdent(name: string): string {
  return `\`${validateIdentSegment(name)}\``;
}

function quoteDoubleIdent(name: string): string {
  return `"${validateIdentSegment(name)}"`;
}

function quoteQualifiedTable(table: string, quoteSegment: (s: string) => string): string {
  const parts = table
    .trim()
    .split(".")
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > 4) {
    throw new Error(`Invalid qualified table reference: "${table}"`);
  }
  return parts.map(quoteSegment).join(".");
}

function sanitizeBBox(bbox: ViewportBBox): ViewportBBox {
  const { west, south, east, north } = bbox;
  if (
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north)
  ) {
    throw new Error("Viewport BBOX coordinates must be finite numbers.");
  }
  if (west > east || south > north) {
    throw new Error("Viewport BBOX must satisfy west <= east and south <= north.");
  }
  return {
    west: Math.max(-180, Math.min(180, west)),
    east: Math.max(-180, Math.min(180, east)),
    south: Math.max(-85.05112878, Math.min(85.05112878, south)),
    north: Math.max(-85.05112878, Math.min(85.05112878, north)),
  };
}

function bboxPolygonWkt(bbox: ViewportBBox): string {
  const { west, south, east, north } = sanitizeBBox(bbox);
  return `POLYGON((${west} ${south}, ${east} ${south}, ${east} ${north}, ${west} ${north}, ${west} ${south}))`;
}

function clampLimit(limit?: number): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return 10_000;
  return Math.max(1, Math.min(250_000, Math.floor(limit)));
}

function sanitizeSrid(srid?: number): number {
  if (srid === undefined) return 4326;
  if (typeof srid !== "number" || !Number.isInteger(srid) || srid <= 0 || srid > 999_999) {
    throw new Error(`Invalid SRID: ${String(srid)}`);
  }
  return srid;
}

function sanitizeResolution(
  resolution: number | undefined,
  zoom: number,
  indexKind: SpatialBinIndexKind,
): number {
  if (resolution === undefined) {
    return zoomToSpatialBinResolution(zoom, indexKind);
  }
  const maxRes = indexKind === "h3" ? 15 : 29;
  if (
    typeof resolution !== "number" ||
    !Number.isInteger(resolution) ||
    resolution < 0 ||
    resolution > maxRes
  ) {
    throw new Error(
      `Invalid ${indexKind.toUpperCase()} resolution: ${String(resolution)} (expected integer 0..${maxRes}).`,
    );
  }
  return resolution;
}

/** Map a Web Mercator map zoom level to a sensible H3 or A5 spatial bin resolution. */
export function zoomToSpatialBinResolution(zoom: number, indexKind: SpatialBinIndexKind): number {
  const z = Number.isFinite(zoom) ? Math.max(0, Math.min(22, zoom)) : 4;
  if (indexKind === "h3") {
    // H3 resolutions 0..15
    return Math.max(0, Math.min(12, Math.floor(z * 0.65)));
  }
  // A5 pentagonal DGGS resolutions 0..29 (practical map binning 1..18)
  return Math.max(1, Math.min(18, Math.floor(z * 0.85) + 1));
}

/** Convert XYZ Web Mercator tile coordinates into a buffered WGS84 BBOX. */
export function warehouseTileToBBox(
  z: number,
  x: number,
  y: number,
  bufferRatio = 0.03,
): ViewportBBox {
  const n = 2 ** Math.max(0, Math.floor(z));
  const buf = Math.max(0, Math.min(0.25, bufferRatio));
  const x0 = Math.max(0, x - buf);
  const x1 = Math.min(n, x + 1 + buf);
  const y0 = Math.max(0, y - buf);
  const y1 = Math.min(n, y + 1 + buf);
  const west = (x0 / n) * 360 - 180;
  const east = (x1 / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y0) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y1) / n))) * 180) / Math.PI;
  return { west, south, east, north };
}

function buildAggregationExpr(
  op: WarehouseAggregationOp | undefined,
  metricColQuoted: string | null,
): string {
  const agg = op ?? "count";
  if (agg === "count" || !metricColQuoted) return "COUNT(*) AS metric_value";
  switch (agg) {
    case "sum":
      return `SUM(${metricColQuoted}) AS metric_value`;
    case "avg":
      return `AVG(${metricColQuoted}) AS metric_value`;
    case "min":
      return `MIN(${metricColQuoted}) AS metric_value`;
    case "max":
      return `MAX(${metricColQuoted}) AS metric_value`;
    default:
      throw new Error(`Unsupported warehouse aggregation op: ${String(agg)}`);
  }
}

function selectPropColumns(
  columns: readonly string[] | undefined,
  quote: (s: string) => string,
): string[] {
  return (columns ?? []).map((c) => quote(c));
}

const bigQueryConnector: WarehouseConnectorAdapter = {
  dialect: "bigquery",
  displayName: "Google BigQuery",
  supportsNativeH3: true,
  supportsNativeA5: false,
  supportsNativeMvt: false,
  quoteIdentifier: quoteBacktickIdent,
  quoteTableReference: (table) => {
    const parts = table
      .trim()
      .split(".")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length === 0 || parts.length > 3) {
      throw new Error(`Invalid BigQuery table reference: "${table}"`);
    }
    if (parts.length === 1) {
      return quoteBacktickIdent(parts[0]!);
    }
    if (parts.length === 2) {
      const [dataset, tbl] = parts;
      if (!SAFE_BQ_DATASET_PART.test(dataset!)) {
        throw new Error(`Unsafe BigQuery dataset identifier: "${dataset}"`);
      }
      return `\`${dataset}\`.${quoteBacktickIdent(tbl!)}`;
    }
    const [project, dataset, tbl] = parts;
    if (!SAFE_BQ_PROJECT_PART.test(project!) || !SAFE_BQ_DATASET_PART.test(dataset!)) {
      throw new Error(`Unsafe BigQuery table reference: "${table}"`);
    }
    return `\`${project}\`.\`${dataset}\`.${quoteBacktickIdent(tbl!)}`;
  },
  buildFeaturesQuery(config, request) {
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const cols = [
      ...selectPropColumns(request.columns, quoteBacktickIdent),
      `ST_ASGEOJSON(${geom}) AS geometry`,
    ];
    const sql = `SELECT ${cols.join(", ")} FROM ${tbl} WHERE ST_INTERSECTSBOX(${geom}, ${bbox.west}, ${bbox.south}, ${bbox.east}, ${bbox.north}) LIMIT ${limit}`;
    return { dialect: "bigquery", sql, mode: "features", bbox, limit };
  },
  buildSpatialBinQuery(config, request, indexKind) {
    if (indexKind === "a5") {
      throw new Error(
        'Dialect "bigquery" does not support native A5 DGGS pushdown; use "h3" or MotherDuck.',
      );
    }
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const res = sanitizeResolution(request.resolution, request.zoom, indexKind);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const metricCol = request.metricColumn ? this.quoteIdentifier(request.metricColumn) : null;
    const metricExpr = buildAggregationExpr(request.aggregation, metricCol);
    const h3Prefix = config.h3RoutinePrefix
      ? quoteBigQueryRoutinePrefix(config.h3RoutinePrefix)
      : "`carto-os`.carto";
    const cellExpr = `${h3Prefix}.H3_FROMGEOGPOINT(ST_CENTROID(${geom}), ${res})`;
    const sql = `SELECT ${cellExpr} AS cell_id, AVG(ST_X(ST_CENTROID(${geom}))) AS lon, AVG(ST_Y(ST_CENTROID(${geom}))) AS lat, COUNT(*) AS feature_count, ${metricExpr} FROM ${tbl} WHERE ST_INTERSECTSBOX(${geom}, ${bbox.west}, ${bbox.south}, ${bbox.east}, ${bbox.north}) GROUP BY cell_id LIMIT ${limit}`;
    return { dialect: "bigquery", sql, mode: indexKind, resolution: res, bbox, limit };
  },
};

const snowflakeConnector: WarehouseConnectorAdapter = {
  dialect: "snowflake",
  displayName: "Snowflake",
  supportsNativeH3: true,
  supportsNativeA5: false,
  supportsNativeMvt: false,
  quoteIdentifier: quoteDoubleIdent,
  quoteTableReference: (table) => quoteQualifiedTable(table, quoteDoubleIdent),
  buildFeaturesQuery(config, request) {
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const cols = [
      ...selectPropColumns(request.columns, quoteDoubleIdent),
      `ST_ASGEOJSON(${geom}) AS "geometry"`,
    ];
    const wkt = bboxPolygonWkt(bbox);
    const sql = `SELECT ${cols.join(", ")} FROM ${tbl} WHERE ST_INTERSECTS(${geom}, TO_GEOGRAPHY('${wkt}')) LIMIT ${limit}`;
    return { dialect: "snowflake", sql, mode: "features", bbox, limit };
  },
  buildSpatialBinQuery(config, request, indexKind) {
    if (indexKind === "a5") {
      throw new Error(
        'Dialect "snowflake" does not support native A5 DGGS pushdown; use "h3" or MotherDuck.',
      );
    }
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const res = sanitizeResolution(request.resolution, request.zoom, indexKind);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const wkt = bboxPolygonWkt(bbox);
    const metricCol = request.metricColumn ? this.quoteIdentifier(request.metricColumn) : null;
    const metricExpr = buildAggregationExpr(request.aggregation, metricCol);
    const cellExpr = `H3_POINT_TO_CELL_STRING(ST_CENTROID(${geom}), ${res})`;
    const sql = `SELECT ${cellExpr} AS "cell_id", AVG(ST_X(ST_CENTROID(${geom}))) AS "lon", AVG(ST_Y(ST_CENTROID(${geom}))) AS "lat", COUNT(*) AS "feature_count", ${metricExpr} FROM ${tbl} WHERE ST_INTERSECTS(${geom}, TO_GEOGRAPHY('${wkt}')) GROUP BY ${cellExpr} LIMIT ${limit}`;
    return { dialect: "snowflake", sql, mode: indexKind, resolution: res, bbox, limit };
  },
};

const databricksConnector: WarehouseConnectorAdapter = {
  dialect: "databricks",
  displayName: "Databricks SQL",
  supportsNativeH3: true,
  supportsNativeA5: false,
  supportsNativeMvt: false,
  quoteIdentifier: quoteBacktickIdent,
  quoteTableReference: (table) => quoteQualifiedTable(table, quoteBacktickIdent),
  buildFeaturesQuery(config, request) {
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const srid = sanitizeSrid(config.srid);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const cols = [
      ...selectPropColumns(request.columns, quoteBacktickIdent),
      `ST_AsGeoJSON(${geom}) AS geometry`,
    ];
    const wkt = bboxPolygonWkt(bbox);
    const sql = `SELECT ${cols.join(", ")} FROM ${tbl} WHERE ST_Intersects(${geom}, ST_GeomFromText('${wkt}', ${srid})) LIMIT ${limit}`;
    return { dialect: "databricks", sql, mode: "features", bbox, limit };
  },
  buildSpatialBinQuery(config, request, indexKind) {
    if (indexKind === "a5") {
      throw new Error(
        'Dialect "databricks" does not support native A5 DGGS pushdown; use "h3" or MotherDuck.',
      );
    }
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const srid = sanitizeSrid(config.srid);
    const res = sanitizeResolution(request.resolution, request.zoom, indexKind);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const wkt = bboxPolygonWkt(bbox);
    const metricCol = request.metricColumn ? this.quoteIdentifier(request.metricColumn) : null;
    const metricExpr = buildAggregationExpr(request.aggregation, metricCol);
    const cellExpr = `h3_longlatash3string(ST_X(ST_Centroid(${geom})), ST_Y(ST_Centroid(${geom})), ${res})`;
    const sql = `SELECT ${cellExpr} AS cell_id, AVG(ST_X(ST_Centroid(${geom}))) AS lon, AVG(ST_Y(ST_Centroid(${geom}))) AS lat, COUNT(*) AS feature_count, ${metricExpr} FROM ${tbl} WHERE ST_Intersects(${geom}, ST_GeomFromText('${wkt}', ${srid})) GROUP BY cell_id LIMIT ${limit}`;
    return { dialect: "databricks", sql, mode: indexKind, resolution: res, bbox, limit };
  },
};

const motherDuckConnector: WarehouseConnectorAdapter = {
  dialect: "motherduck",
  displayName: "MotherDuck / DuckDB Cloud",
  supportsNativeH3: true,
  supportsNativeA5: true,
  supportsNativeMvt: true,
  quoteIdentifier: quoteDoubleIdent,
  quoteTableReference: (table) => quoteQualifiedTable(table, quoteDoubleIdent),
  buildFeaturesQuery(config, request) {
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const cols = [
      ...selectPropColumns(request.columns, quoteDoubleIdent),
      `ST_AsGeoJSON(${geom}) AS geometry`,
    ];
    const sql = `SELECT ${cols.join(", ")} FROM ${tbl} WHERE ST_Intersects(${geom}, ST_MakeEnvelope(${bbox.west}, ${bbox.south}, ${bbox.east}, ${bbox.north})) LIMIT ${limit}`;
    return { dialect: "motherduck", sql, mode: "features", bbox, limit };
  },
  buildSpatialBinQuery(config, request, indexKind) {
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const res = sanitizeResolution(request.resolution, request.zoom, indexKind);
    const tbl = this.quoteTableReference(config.table);
    const geom = this.quoteIdentifier(config.geometryColumn);
    const metricCol = request.metricColumn ? this.quoteIdentifier(request.metricColumn) : null;
    const metricExpr = buildAggregationExpr(request.aggregation, metricCol);
    const cellExpr =
      indexKind === "h3"
        ? `h3_latlng_to_cell_string(ST_Y(ST_Centroid(${geom})), ST_X(ST_Centroid(${geom})), ${res})`
        : `a5_lonlat_to_cell(ST_X(ST_Centroid(${geom})), ST_Y(ST_Centroid(${geom})), ${res})`;
    const sql = `SELECT ${cellExpr} AS cell_id, AVG(ST_X(ST_Centroid(${geom}))) AS lon, AVG(ST_Y(ST_Centroid(${geom}))) AS lat, COUNT(*) AS feature_count, ${metricExpr} FROM ${tbl} WHERE ST_Intersects(${geom}, ST_MakeEnvelope(${bbox.west}, ${bbox.south}, ${bbox.east}, ${bbox.north})) GROUP BY cell_id LIMIT ${limit}`;
    return { dialect: "motherduck", sql, mode: indexKind, resolution: res, bbox, limit };
  },
};

/**
 * ClickHouse spatial pushdown connector.
 * Targets ClickHouse 25.5+ where `geoToH3(lat, lon, resolution)` accepts
 * latitude first by default.
 */
const clickHouseConnector: WarehouseConnectorAdapter = {
  dialect: "clickhouse",
  displayName: "ClickHouse",
  supportsNativeH3: true,
  supportsNativeA5: false,
  supportsNativeMvt: false,
  quoteIdentifier: quoteBacktickIdent,
  quoteTableReference: (table) => quoteQualifiedTable(table, quoteBacktickIdent),
  buildFeaturesQuery(config, request) {
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const tbl = this.quoteTableReference(config.table);
    const lonCol = this.quoteIdentifier(config.geometryColumn);
    const latCol = config.latitudeColumn ? this.quoteIdentifier(config.latitudeColumn) : null;
    const props = selectPropColumns(request.columns, quoteBacktickIdent);
    if (latCol) {
      const cols = [...props, `${lonCol} AS lon`, `${latCol} AS lat`];
      const sql = `SELECT ${cols.join(", ")} FROM ${tbl} WHERE ${lonCol} BETWEEN ${bbox.west} AND ${bbox.east} AND ${latCol} BETWEEN ${bbox.south} AND ${bbox.north} LIMIT ${limit}`;
      return { dialect: "clickhouse", sql, mode: "features", bbox, limit };
    }
    const cols = [
      ...props,
      `tupleElement(${lonCol}, 1) AS lon`,
      `tupleElement(${lonCol}, 2) AS lat`,
    ];
    const sql = `SELECT ${cols.join(", ")} FROM ${tbl} WHERE tupleElement(${lonCol}, 1) BETWEEN ${bbox.west} AND ${bbox.east} AND tupleElement(${lonCol}, 2) BETWEEN ${bbox.south} AND ${bbox.north} LIMIT ${limit}`;
    return { dialect: "clickhouse", sql, mode: "features", bbox, limit };
  },
  buildSpatialBinQuery(config, request, indexKind) {
    if (indexKind === "a5") {
      throw new Error(
        'Dialect "clickhouse" does not support native A5 DGGS pushdown; use "h3" or MotherDuck.',
      );
    }
    const bbox = sanitizeBBox(request.bbox);
    const limit = clampLimit(request.limit);
    const res = sanitizeResolution(request.resolution, request.zoom, indexKind);
    const tbl = this.quoteTableReference(config.table);
    const lonCol = this.quoteIdentifier(config.geometryColumn);
    const latCol = config.latitudeColumn ? this.quoteIdentifier(config.latitudeColumn) : null;
    const lonExpr = latCol ? lonCol : `tupleElement(${lonCol}, 1)`;
    const latExpr = latCol ?? `tupleElement(${lonCol}, 2)`;
    const metricCol = request.metricColumn ? this.quoteIdentifier(request.metricColumn) : null;
    const metricExpr = buildAggregationExpr(request.aggregation, metricCol ? "__src_metric" : null);
    const innerCols = [
      `${lonExpr} AS __src_lon`,
      `${latExpr} AS __src_lat`,
      ...(metricCol ? [`${metricCol} AS __src_metric`] : []),
    ];
    const cellExpr = `h3ToString(geoToH3(__src_lat, __src_lon, ${res}))`;
    const sql = `SELECT ${cellExpr} AS cell_id, avg(__src_lon) AS lon, avg(__src_lat) AS lat, count() AS feature_count, ${metricExpr} FROM (SELECT ${innerCols.join(", ")} FROM ${tbl} WHERE ${lonExpr} BETWEEN ${bbox.west} AND ${bbox.east} AND ${latExpr} BETWEEN ${bbox.south} AND ${bbox.north}) GROUP BY cell_id LIMIT ${limit}`;
    return { dialect: "clickhouse", sql, mode: indexKind, resolution: res, bbox, limit };
  },
};

const connectorRegistry = new Map<WarehouseDialect, WarehouseConnectorAdapter>([
  ["bigquery", bigQueryConnector],
  ["snowflake", snowflakeConnector],
  ["databricks", databricksConnector],
  ["motherduck", motherDuckConnector],
  ["clickhouse", clickHouseConnector],
]);

/** Register or override a warehouse connector adapter by dialect. */
export function registerWarehouseConnector(adapter: WarehouseConnectorAdapter): void {
  connectorRegistry.set(adapter.dialect, adapter);
}

/** Retrieve a registered connector adapter for a cloud data warehouse dialect. */
export function getWarehouseConnector(dialect: WarehouseDialect): WarehouseConnectorAdapter {
  const found = connectorRegistry.get(dialect);
  if (!found) {
    throw new Error(`Unsupported warehouse dialect: "${dialect}"`);
  }
  return found;
}

/** List all registered cloud data warehouse connectors. */
export function listWarehouseConnectors(): WarehouseConnectorAdapter[] {
  return [...connectorRegistry.values()];
}

/**
 * Compile a viewport spatial pushdown SQL query (raw features, H3 bins, or A5
 * bins) for any registered cloud data warehouse dialect.
 */
export function buildViewportPushdownQuery(
  config: WarehouseConnectionConfig,
  request: WarehousePushdownRequest,
): CompiledWarehouseQuery {
  const connector = getWarehouseConnector(config.dialect);
  if (request.mode === "h3" || request.mode === "a5") {
    return connector.buildSpatialBinQuery(config, request, request.mode);
  }
  return connector.buildFeaturesQuery(config, request);
}

/**
 * Compile a dynamic tile pushdown query (for MVT or GeoArrow tile pipelines)
 * from XYZ coordinates.
 */
export function buildWarehouseTilePushdownQuery(
  config: WarehouseConnectionConfig,
  tile: WarehouseTileRequest,
): CompiledWarehouseQuery {
  const bbox = warehouseTileToBBox(tile.z, tile.x, tile.y);
  return buildViewportPushdownQuery(config, {
    bbox,
    zoom: tile.z,
    mode: tile.binIndex ?? "features",
    columns: tile.columns,
    limit: tile.limit,
    metricColumn: tile.metricColumn,
    aggregation: tile.aggregation,
  });
}

function isFinitePosition(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1])
  );
}

function isValidCoordinateArray(value: unknown, depth: number): boolean {
  if (depth === 0) return isFinitePosition(value);
  return Array.isArray(value) && value.every((entry) => isValidCoordinateArray(entry, depth - 1));
}

function isValidGeoJsonGeometry(value: unknown): value is Geometry {
  if (!value || typeof value !== "object") return false;
  const geom = value as { type?: unknown; coordinates?: unknown; geometries?: unknown };
  switch (geom.type) {
    case "Point":
      return isValidCoordinateArray(geom.coordinates, 0);
    case "MultiPoint":
    case "LineString":
      return isValidCoordinateArray(geom.coordinates, 1);
    case "MultiLineString":
    case "Polygon":
      return isValidCoordinateArray(geom.coordinates, 2);
    case "MultiPolygon":
      return isValidCoordinateArray(geom.coordinates, 3);
    case "GeometryCollection":
      return Array.isArray(geom.geometries) && geom.geometries.every(isValidGeoJsonGeometry);
    default:
      return false;
  }
}

function parseRowGeometry(row: WarehousePushdownRow): Geometry | null {
  if (isValidGeoJsonGeometry(row.geometry)) {
    return row.geometry;
  }
  if (typeof row.geometry === "string" && row.geometry.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(row.geometry);
      if (isValidGeoJsonGeometry(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  if (
    typeof row.lon === "number" &&
    typeof row.lat === "number" &&
    Number.isFinite(row.lon) &&
    Number.isFinite(row.lat) &&
    Math.abs(row.lon) <= 180 &&
    Math.abs(row.lat) <= 90
  ) {
    return { type: "Point", coordinates: [row.lon, row.lat] };
  }
  return null;
}

/** Convert warehouse result rows into a GeoJSON FeatureCollection and optional GeoArrowBatch. */
export function warehouseRowsToFeatureCollection(
  rows: readonly WarehousePushdownRow[],
): FeatureCollection {
  const features: Feature[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const geometry = parseRowGeometry(row);
    if (!geometry) continue;
    const properties: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (k === "geometry") continue;
      Object.defineProperty(properties, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    features.push({
      type: "Feature",
      id: typeof row.cell_id === "string" ? row.cell_id : i,
      geometry,
      properties,
    });
  }
  return { type: "FeatureCollection", features };
}

/**
 * Execute a compiled viewport pushdown query through any pluggable transport
 * (REST API, Arrow Flight proxy, desktop sidecar, or custom fetch adapter) and
 * return both GeoJSON and a binary {@link GeoArrowBatch} for zero-copy rendering.
 */
export async function executeWarehousePushdown(
  config: WarehouseConnectionConfig,
  request: WarehousePushdownRequest,
  transport: WarehouseQueryTransport,
): Promise<WarehousePushdownResult> {
  const compiled = buildViewportPushdownQuery(config, request);
  const start = Date.now();
  const rows = await transport(compiled, config);
  const elapsedMs = Math.max(0, Date.now() - start);
  const geojson = warehouseRowsToFeatureCollection(rows);
  const geoarrow =
    geojson.features.length > 0 ? featureCollectionToGeoArrow(geojson, { columnar: true }) : null;
  return {
    dialect: compiled.dialect,
    sql: compiled.sql,
    geojson,
    geoarrow,
    rowCount: rows.length,
    truncated: rows.length >= compiled.limit,
    elapsedMs,
  };
}

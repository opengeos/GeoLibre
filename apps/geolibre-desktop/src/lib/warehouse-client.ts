/**
 * Cloud Data Warehouse Spatial Pushdown client runtime for GeoLibre Desktop/Web.
 *
 * Bridges `@geolibre/core`'s dialect-aware SQL pushdown builders (`bigquery`,
 * `snowflake`, `databricks`, `motherduck`, `clickhouse`) to HTTP JSON SQL
 * endpoints and viewport-reactive map layers. Credentials/tokens live strictly
 * in memory per layer id and are never written into `.geolibre` project files.
 */

import {
  buildViewportPushdownQuery,
  executeWarehousePushdown,
  WAREHOUSE_DIALECTS,
  type CompiledWarehouseQuery,
  type ViewportBBox,
  type WarehouseAggregationOp,
  type WarehouseConnectionConfig,
  type WarehouseDialect,
  type WarehousePushdownRequest,
  type WarehousePushdownResult,
  type WarehousePushdownRow,
  type WarehouseQueryTransport,
} from "@geolibre/core";
import type { MapExtent } from "@geolibre/map";
import type { Feature, FeatureCollection } from "geojson";

export type WarehouseQueryMode = "features" | "h3" | "a5";

export const WAREHOUSE_QUERY_MODES = ["features", "h3", "a5"] as const;
export const WAREHOUSE_AGGREGATION_OPS: readonly WarehouseAggregationOp[] = [
  "count",
  "sum",
  "avg",
  "min",
  "max",
];
export const DEFAULT_WAREHOUSE_ROW_LIMIT = 5000;
export const MAX_WAREHOUSE_ROW_LIMIT = 100_000;

/**
 * Project-persisted metadata attached at `layer.metadata.warehousePushdown`.
 * Secret tokens are deliberately excluded; they live only in the module-local
 * session map below.
 */
export interface WarehouseLayerMetadata {
  readonly config: WarehouseConnectionConfig;
  readonly mode: WarehouseQueryMode;
  readonly metricColumn?: string;
  readonly aggregation?: WarehouseAggregationOp;
  readonly limit: number;
  readonly autoViewportRefresh: boolean;
  readonly lastSql?: string;
  readonly lastElapsedMs?: number;
  readonly lastRowCount?: number;
  readonly truncated?: boolean;
}

interface SessionTokenRecord {
  readonly token: string;
  readonly endpointOrigin: string;
}

const sessionTokens = new Map<string, SessionTokenRecord>();

function normalizeEndpointOrigin(endpointUrl: string | undefined): string {
  if (!endpointUrl) return "";
  try {
    return new URL(endpointUrl.trim()).origin;
  } catch {
    return "";
  }
}

/**
 * Store an in-memory bearer token bound to a specific layer and gateway origin
 * (never persisted). Binding to origin ensures that modifying a layer's
 * `endpointUrl` cannot forward the token to an unauthorized host.
 */
export function setWarehouseSessionToken(
  layerId: string,
  token: string | null | undefined,
  endpointUrl?: string,
): void {
  const trimmed = token?.trim();
  if (!trimmed) {
    sessionTokens.delete(layerId);
    return;
  }
  sessionTokens.set(layerId, {
    token: trimmed,
    endpointOrigin: normalizeEndpointOrigin(endpointUrl),
  });
}

/**
 * Retrieve the in-memory bearer token for a warehouse layer when the target
 * `endpointUrl` matches the origin the token was entered for.
 */
export function getWarehouseSessionToken(
  layerId: string,
  endpointUrl?: string,
): string | undefined {
  const entry = sessionTokens.get(layerId);
  if (!entry) return undefined;
  if (entry.endpointOrigin && endpointUrl !== undefined) {
    if (normalizeEndpointOrigin(endpointUrl) !== entry.endpointOrigin) {
      return undefined;
    }
  }
  return entry.token;
}

/** Remove any in-memory bearer token for a layer (e.g. on project reset). */
export function clearWarehouseSessionToken(layerId: string): void {
  sessionTokens.delete(layerId);
}

/** Remove session tokens for any layer ids no longer present in `activeLayerIds`. */
export function pruneWarehouseSessionTokens(activeLayerIds: ReadonlySet<string>): void {
  for (const layerId of [...sessionTokens.keys()]) {
    if (!activeLayerIds.has(layerId)) {
      sessionTokens.delete(layerId);
    }
  }
}

/** Clear all in-memory warehouse tokens (e.g. on project reset or test cleanup). */
export function clearAllWarehouseSessionTokens(): void {
  sessionTokens.clear();
}

const approvedRefreshFingerprints = new Map<string, string>();

/**
 * Compute a stable fingerprint of the warehouse connection and query settings
 * that a user explicitly approved for automatic viewport refresh.
 */
export function warehouseAutoRefreshFingerprint(
  meta: Pick<
    WarehouseLayerMetadata,
    "config" | "mode" | "metricColumn" | "aggregation" | "limit"
  >,
): string {
  return JSON.stringify({
    dialect: meta.config.dialect,
    endpointOrigin: normalizeEndpointOrigin(meta.config.endpointUrl),
    endpointUrl: meta.config.endpointUrl?.trim() ?? "",
    database: meta.config.database ?? "",
    schema: meta.config.schema ?? "",
    table: meta.config.table,
    geometryColumn: meta.config.geometryColumn,
    latitudeColumn: meta.config.latitudeColumn ?? "",
    srid: meta.config.srid ?? 4326,
    warehouse: meta.config.warehouse ?? "",
    h3RoutinePrefix: meta.config.h3RoutinePrefix ?? "",
    mode: meta.mode,
    metricColumn: meta.metricColumn ?? "",
    aggregation: meta.aggregation ?? "",
    limit: meta.limit,
  });
}

/**
 * Mark a warehouse layer as user-approved in this session for automatic
 * viewport refresh, bound to the exact approved query/endpoint fingerprint so
 * modifying `endpointUrl`, `table`, `geometryColumn`, or `mode` (e.g. via an
 * untrusted project file) cannot trigger unsolicited SQL POSTs.
 */
export function approveWarehouseAutoRefresh(
  layerId: string,
  meta: Pick<
    WarehouseLayerMetadata,
    "config" | "mode" | "metricColumn" | "aggregation" | "limit"
  >,
): void {
  approvedRefreshFingerprints.set(layerId, warehouseAutoRefreshFingerprint(meta));
}

/** True if `layerId` was explicitly approved in this session for the exact `meta` query settings. */
export function isWarehouseAutoRefreshApproved(
  layerId: string,
  meta: Pick<
    WarehouseLayerMetadata,
    "config" | "mode" | "metricColumn" | "aggregation" | "limit"
  >,
): boolean {
  const approved = approvedRefreshFingerprints.get(layerId);
  if (approved === undefined) return false;
  return approved === warehouseAutoRefreshFingerprint(meta);
}

/** Remove auto-refresh approvals for any layer ids no longer present in `activeLayerIds`. */
export function pruneWarehouseAutoRefreshApprovals(activeLayerIds: ReadonlySet<string>): void {
  for (const layerId of [...approvedRefreshFingerprints.keys()]) {
    if (!activeLayerIds.has(layerId)) {
      approvedRefreshFingerprints.delete(layerId);
    }
  }
}

/** Clear session auto-refresh approvals (e.g. on project switch or test cleanup). */
export function clearWarehouseAutoRefreshApprovals(): void {
  approvedRefreshFingerprints.clear();
}

/** True when `url` is safe for sending bearer tokens (`https:` or loopback `http:`). */
export function isSecureWarehouseTokenEndpoint(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Validate a warehouse SQL proxy endpoint URL (requires https:// or loopback http://). */
export function isValidWarehouseEndpointUrl(raw: string): boolean {
  return isSecureWarehouseTokenEndpoint(raw);
}

/** Clamp a user-supplied warehouse row limit to `[1, MAX_WAREHOUSE_ROW_LIMIT]`. */
export function clampWarehouseRowLimit(raw: string | number | undefined): number {
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(numeric)) return DEFAULT_WAREHOUSE_ROW_LIMIT;
  return Math.min(MAX_WAREHOUSE_ROW_LIMIT, Math.max(1, Math.round(numeric)));
}

/** Convert a map view extent into a valid WGS84 {@link ViewportBBox}. */
export function viewportBoundsToWarehouseBBox(bounds: MapExtent | null | undefined): ViewportBBox {
  if (!bounds) {
    return { west: -180, south: -85, east: 180, north: 85 };
  }
  const [rawWest, rawSouth, rawEast, rawNorth] = bounds;
  const clampLon = (v: number) => Math.max(-180, Math.min(180, v));
  const clampLat = (v: number) => Math.max(-85.0511, Math.min(85.0511, v));
  const south = clampLat(Math.min(rawSouth, rawNorth));
  const north = clampLat(Math.max(rawSouth, rawNorth));
  // Detect antimeridian crossings or unwrapped extents (> 360 deg or beyond ±180)
  // before clamping so neither side of the dateline is silently truncated.
  if (rawWest < -180 || rawEast > 180 || rawWest >= rawEast) {
    return { west: -180, south, east: 180, north };
  }
  return { west: clampLon(rawWest), south, east: clampLon(rawEast), north };
}

function isRowRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function featureCollectionToRows(fc: FeatureCollection): WarehousePushdownRow[] {
  const rows: WarehousePushdownRow[] = [];
  for (const feature of fc.features) {
    const f = feature as Feature;
    if (!f || !f.geometry) continue;
    const props = isRowRecord(f.properties) ? f.properties : {};
    rows.push({
      ...props,
      geometry: f.geometry,
      ...(f.id !== undefined && props.cell_id === undefined && props.id === undefined
        ? { id: f.id }
        : {}),
    });
  }
  return rows;
}

/**
 * Normalize a JSON HTTP response from a warehouse SQL gateway into
 * {@link WarehousePushdownRow} records. Supports:
 * - plain arrays of row objects (`[{ geometry, ... }]`)
 * - wrapped envelopes (`{ rows }`, `{ data }`, `{ results }`)
 * - GeoJSON `FeatureCollection` responses
 */
export function parseWarehouseResponseRows(payload: unknown): WarehousePushdownRow[] {
  if (Array.isArray(payload)) {
    return payload.filter(isRowRecord) as WarehousePushdownRow[];
  }
  if (!isRowRecord(payload)) return [];
  if (payload.type === "FeatureCollection" && Array.isArray(payload.features)) {
    return featureCollectionToRows(payload as unknown as FeatureCollection);
  }
  for (const key of ["rows", "data", "results"] as const) {
    const candidate = payload[key];
    if (Array.isArray(candidate)) {
      return candidate.filter(isRowRecord) as WarehousePushdownRow[];
    }
  }
  return [];
}

export interface HttpWarehouseTransportOptions {
  readonly bearerToken?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Create a {@link WarehouseQueryTransport} that POSTs compiled viewport SQL to
 * a warehouse HTTP SQL gateway / proxy endpoint.
 */
export function createHttpWarehouseTransport(
  options: HttpWarehouseTransportOptions = {},
): WarehouseQueryTransport {
  const fetchFn = options.fetchImpl ?? fetch;
  return async (
    query: CompiledWarehouseQuery,
    config: WarehouseConnectionConfig,
  ): Promise<readonly WarehousePushdownRow[]> => {
    const endpointUrl = config.endpointUrl?.trim() ?? "";
    if (!isValidWarehouseEndpointUrl(endpointUrl)) {
      throw new Error("A valid http(s) warehouse endpoint URL is required to execute queries.");
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    const token = options.bearerToken?.trim();
    if (token) {
      if (!isSecureWarehouseTokenEndpoint(endpointUrl)) {
        throw new Error(
          "Refusing to send a bearer token over cleartext HTTP. Use https:// (or localhost/127.0.0.1 for local development).",
        );
      }
      headers.Authorization = token.includes(" ") ? token : `Bearer ${token}`;
    }
    const response = await fetchFn(endpointUrl, {
      method: "POST",
      headers,
      signal: options.signal,
      body: JSON.stringify({
        dialect: query.dialect,
        sql: query.sql,
        mode: query.mode,
        resolution: query.resolution,
        bbox: query.bbox,
        limit: query.limit,
        database: config.database,
        schema: config.schema,
        warehouse: config.warehouse,
      }),
    });
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 240).trim();
      } catch {
        detail = "";
      }
      throw new Error(
        detail
          ? `Warehouse query failed (HTTP ${response.status}): ${detail}`
          : `Warehouse query failed (HTTP ${response.status}).`,
      );
    }
    const payload: unknown = await response.json();
    return parseWarehouseResponseRows(payload);
  };
}

/**
 * Compile a preview SQL statement for the Add Data dialog without executing it.
 * Returns `{ sql }` on success or `{ error }` when inputs are incomplete or invalid.
 */
export function compileWarehousePreviewSql(
  config: WarehouseConnectionConfig,
  request: WarehousePushdownRequest,
): { sql: string; resolution?: number; error?: undefined } | { sql?: undefined; error: string } {
  try {
    const compiled = buildViewportPushdownQuery(config, request);
    return { sql: compiled.sql, resolution: compiled.resolution };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Execute a warehouse pushdown query over HTTP and return normalized GeoJSON + GeoArrow. */
export async function runHttpWarehousePushdown(
  config: WarehouseConnectionConfig,
  request: WarehousePushdownRequest,
  options: HttpWarehouseTransportOptions = {},
): Promise<WarehousePushdownResult> {
  const transport = createHttpWarehouseTransport(options);
  return executeWarehousePushdown(config, request, transport);
}

/** Safely parse persisted `layer.metadata.warehousePushdown` from an untrusted layer record. */
export function parseWarehouseMetadata(
  metadata: Record<string, unknown> | undefined,
): WarehouseLayerMetadata | null {
  const raw = metadata?.warehousePushdown;
  if (!isRowRecord(raw)) return null;
  const rawConfig = raw.config;
  if (!isRowRecord(rawConfig)) return null;
  const dialect = rawConfig.dialect;
  if (typeof dialect !== "string" || !WAREHOUSE_DIALECTS.includes(dialect as WarehouseDialect)) {
    return null;
  }
  const table = typeof rawConfig.table === "string" ? rawConfig.table.trim() : "";
  const geometryColumn =
    typeof rawConfig.geometryColumn === "string" ? rawConfig.geometryColumn.trim() : "";
  if (!table || !geometryColumn) return null;

  const mode: WarehouseQueryMode =
    raw.mode === "h3" || raw.mode === "a5" || raw.mode === "features" ? raw.mode : "features";
  const aggregation: WarehouseAggregationOp | undefined =
    typeof raw.aggregation === "string" &&
    WAREHOUSE_AGGREGATION_OPS.includes(raw.aggregation as WarehouseAggregationOp)
      ? (raw.aggregation as WarehouseAggregationOp)
      : undefined;

  const config: WarehouseConnectionConfig = {
    dialect: dialect as WarehouseDialect,
    table,
    geometryColumn,
    ...(typeof rawConfig.latitudeColumn === "string" && rawConfig.latitudeColumn.trim()
      ? { latitudeColumn: rawConfig.latitudeColumn.trim() }
      : {}),
    ...(typeof rawConfig.srid === "number" && Number.isFinite(rawConfig.srid)
      ? { srid: rawConfig.srid }
      : {}),
    ...(typeof rawConfig.endpointUrl === "string" && rawConfig.endpointUrl.trim()
      ? { endpointUrl: rawConfig.endpointUrl.trim() }
      : {}),
    ...(typeof rawConfig.database === "string" && rawConfig.database.trim()
      ? { database: rawConfig.database.trim() }
      : {}),
    ...(typeof rawConfig.schema === "string" && rawConfig.schema.trim()
      ? { schema: rawConfig.schema.trim() }
      : {}),
    ...(typeof rawConfig.warehouse === "string" && rawConfig.warehouse.trim()
      ? { warehouse: rawConfig.warehouse.trim() }
      : {}),
    ...(typeof rawConfig.h3RoutinePrefix === "string" && rawConfig.h3RoutinePrefix.trim()
      ? { h3RoutinePrefix: rawConfig.h3RoutinePrefix.trim() }
      : {}),
  };

  return {
    config,
    mode,
    ...(typeof raw.metricColumn === "string" && raw.metricColumn.trim()
      ? { metricColumn: raw.metricColumn.trim() }
      : {}),
    ...(aggregation ? { aggregation } : {}),
    limit: clampWarehouseRowLimit(
      typeof raw.limit === "number" || typeof raw.limit === "string" ? raw.limit : undefined,
    ),
    autoViewportRefresh: raw.autoViewportRefresh === true,
    ...(typeof raw.lastSql === "string" ? { lastSql: raw.lastSql } : {}),
    ...(typeof raw.lastElapsedMs === "number" && Number.isFinite(raw.lastElapsedMs)
      ? { lastElapsedMs: raw.lastElapsedMs }
      : {}),
    ...(typeof raw.lastRowCount === "number" && Number.isFinite(raw.lastRowCount)
      ? { lastRowCount: raw.lastRowCount }
      : {}),
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
  };
}

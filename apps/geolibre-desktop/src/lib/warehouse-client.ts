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
  type GeoLibreLayer,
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
export const DEFAULT_WAREHOUSE_REQUEST_TIMEOUT_MS = 120_000;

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
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
}

/** Reactive lifecycle state of a warehouse pushdown layer in the current session. */
export interface WarehouseLayerLifecycleState {
  readonly metadata: WarehouseLayerMetadata;
  readonly hasSessionToken: boolean;
  readonly autoRefreshPendingApproval: boolean;
  readonly autoRefreshApproved: boolean;
  readonly endpointValid: boolean;
  readonly tokenEndpointSecure: boolean;
}

interface SessionTokenRecord {
  readonly token: string;
  readonly endpointOrigin: string;
}

interface InflightRequestRecord {
  readonly controller: AbortController;
  timedOut: boolean;
}

const sessionTokens = new Map<string, SessionTokenRecord>();
const inflightLayerRequests = new Map<string, InflightRequestRecord>();
const sessionStateListeners = new Set<() => void>();
let sessionStateVersion = 0;

function notifyWarehouseSessionState(): void {
  sessionStateVersion += 1;
  for (const listener of sessionStateListeners) {
    listener();
  }
}

/**
 * Claim exclusive in-flight refresh ownership for `layerId`, aborting any
 * earlier manual or automatic viewport query for that layer and arming a
 * deadline timer so hung gateways always settle with an explicit timeout error.
 */
export function beginWarehouseLayerRequest(
  layerId: string,
  timeoutMs: number = DEFAULT_WAREHOUSE_REQUEST_TIMEOUT_MS,
): {
  readonly controller: AbortController;
  readonly isTimedOut: () => boolean;
  readonly release: () => void;
} {
  inflightLayerRequests.get(layerId)?.controller.abort();
  const controller = new AbortController();
  const record: InflightRequestRecord = { controller, timedOut: false };
  inflightLayerRequests.set(layerId, record);
  notifyWarehouseSessionState();
  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          record.timedOut = true;
          controller.abort(new Error("Warehouse query timed out."));
        }, timeoutMs)
      : null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (timer !== null) clearTimeout(timer);
    if (inflightLayerRequests.get(layerId) === record) {
      inflightLayerRequests.delete(layerId);
      notifyWarehouseSessionState();
    }
  };
  return { controller, isTimedOut: () => record.timedOut, release };
}

/**
 * True while `controller` is still the active request for `layerId` (including
 * when aborted by its own deadline timeout rather than superseded/cancelled).
 */
export function isCurrentWarehouseLayerRequest(
  layerId: string,
  controller: AbortController,
): boolean {
  const active = inflightLayerRequests.get(layerId);
  if (!active || active.controller !== controller) return false;
  return !controller.signal.aborted || active.timedOut;
}

/** True when any refresh request (manual or automatic) is currently in flight for `layerId`. */
export function hasInflightWarehouseLayerRequest(layerId: string): boolean {
  return inflightLayerRequests.has(layerId);
}

/** Snapshot of all layer ids currently running a manual or automatic warehouse refresh. */
export function getInflightWarehouseLayerIds(): ReadonlySet<string> {
  return new Set(inflightLayerRequests.keys());
}

/** Abort and clear any in-flight request for one layer. */
export function abortWarehouseLayerRequest(layerId: string): void {
  const record = inflightLayerRequests.get(layerId);
  if (!record) return;
  inflightLayerRequests.delete(layerId);
  record.controller.abort();
  notifyWarehouseSessionState();
}

/**
 * Abort and clear the in-flight request for `layerId` only when `controller`
 * still owns it, preventing automatic cleanup from cancelling a newer manual
 * refresh.
 */
export function abortWarehouseLayerRequestIfOwned(
  layerId: string,
  controller: AbortController,
): void {
  const record = inflightLayerRequests.get(layerId);
  if (!record || record.controller !== controller) return;
  inflightLayerRequests.delete(layerId);
  record.controller.abort();
  notifyWarehouseSessionState();
}

/** Abort all in-flight warehouse requests (optionally keeping IDs in `retainLayerIds`). */
export function abortAllWarehouseLayerRequests(retainLayerIds?: ReadonlySet<string>): void {
  let changed = false;
  for (const [layerId, record] of [...inflightLayerRequests.entries()]) {
    if (retainLayerIds && retainLayerIds.has(layerId)) continue;
    inflightLayerRequests.delete(layerId);
    record.controller.abort();
    changed = true;
  }
  if (changed) notifyWarehouseSessionState();
}

/** Subscribe to session-local warehouse token and auto-refresh approval updates. */
export function subscribeWarehouseSessionState(listener: () => void): () => void {
  sessionStateListeners.add(listener);
  return () => {
    sessionStateListeners.delete(listener);
  };
}

/** Monotonic version counter for `useSyncExternalStore` subscribers. */
export function getWarehouseSessionStateVersion(): number {
  return sessionStateVersion;
}

export function normalizeWarehouseEndpointOrigin(endpointUrl: string | undefined): string {
  if (!endpointUrl) return "";
  try {
    return new URL(endpointUrl.trim()).origin;
  } catch {
    return "";
  }
}

const normalizeEndpointOrigin = normalizeWarehouseEndpointOrigin;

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
    if (sessionTokens.delete(layerId)) notifyWarehouseSessionState();
    return;
  }
  sessionTokens.set(layerId, {
    token: trimmed,
    endpointOrigin: normalizeEndpointOrigin(endpointUrl),
  });
  notifyWarehouseSessionState();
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
  if (sessionTokens.delete(layerId)) notifyWarehouseSessionState();
}

/** Alias for {@link setWarehouseSessionToken} (session-only bearer token). */
export const setWarehouseBearerToken = setWarehouseSessionToken;
/** Alias for {@link getWarehouseSessionToken} (session-only bearer token). */
export const getWarehouseBearerToken = getWarehouseSessionToken;
/** Alias for {@link clearWarehouseSessionToken} (session-only bearer token). */
export const clearWarehouseBearerToken = clearWarehouseSessionToken;

/** Remove session tokens for any layer ids no longer present in `activeLayerIds`. */
export function pruneWarehouseSessionTokens(activeLayerIds: ReadonlySet<string>): void {
  let changed = false;
  for (const layerId of [...sessionTokens.keys()]) {
    if (!activeLayerIds.has(layerId)) {
      sessionTokens.delete(layerId);
      changed = true;
    }
  }
  if (changed) notifyWarehouseSessionState();
}

/** Clear all in-memory warehouse tokens (e.g. on project reset or test cleanup). */
export function clearAllWarehouseSessionTokens(): void {
  if (sessionTokens.size > 0) {
    sessionTokens.clear();
    notifyWarehouseSessionState();
  }
}

const approvedRefreshFingerprints = new Map<string, string>();

/**
 * Compute a stable fingerprint of the warehouse connection and query settings
 * that a user explicitly approved for automatic viewport refresh.
 */
export function warehouseAutoRefreshFingerprint(
  meta: Pick<WarehouseLayerMetadata, "config" | "mode" | "metricColumn" | "aggregation" | "limit">,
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
  meta: Pick<WarehouseLayerMetadata, "config" | "mode" | "metricColumn" | "aggregation" | "limit">,
): void {
  approvedRefreshFingerprints.set(layerId, warehouseAutoRefreshFingerprint(meta));
  notifyWarehouseSessionState();
}

/** Revoke session auto-refresh approval for one warehouse layer. */
export function revokeWarehouseAutoRefresh(layerId: string): void {
  if (approvedRefreshFingerprints.delete(layerId)) {
    notifyWarehouseSessionState();
  }
}

/** True if `layerId` was explicitly approved in this session for the exact `meta` query settings. */
export function isWarehouseAutoRefreshApproved(
  layerId: string,
  meta: Pick<WarehouseLayerMetadata, "config" | "mode" | "metricColumn" | "aggregation" | "limit">,
): boolean {
  const approved = approvedRefreshFingerprints.get(layerId);
  if (approved === undefined) return false;
  return approved === warehouseAutoRefreshFingerprint(meta);
}

/** Remove auto-refresh approvals for any layer ids no longer present in `activeLayerIds`. */
export function pruneWarehouseAutoRefreshApprovals(activeLayerIds: ReadonlySet<string>): void {
  let changed = false;
  for (const layerId of [...approvedRefreshFingerprints.keys()]) {
    if (!activeLayerIds.has(layerId)) {
      approvedRefreshFingerprints.delete(layerId);
      changed = true;
    }
  }
  if (changed) notifyWarehouseSessionState();
}

/** Clear session auto-refresh approvals (e.g. on project switch or test cleanup). */
export function clearWarehouseAutoRefreshApprovals(): void {
  if (approvedRefreshFingerprints.size > 0) {
    approvedRefreshFingerprints.clear();
    notifyWarehouseSessionState();
  }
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
      headers.Authorization = authorizationValueFor(token);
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
        const rawBody = await response.text();
        detail = formatSanitizedHttpErrorDetail(
          rawBody,
          response.headers.get("content-type"),
          token,
        );
      } catch {
        detail = "";
      }
      throw new Error(
        detail
          ? `Warehouse query failed (HTTP ${response.status}): ${detail}`
          : `Warehouse query failed (HTTP ${response.status}).`,
      );
    }
    // A gateway can answer 200 with a page that is not JSON and echo the
    // credential in it. JSON.parse quotes part of the body in its error, so
    // that error is replaced with one that quotes nothing.
    // The body is read outside the try, so a network error or an abort while
    // reading it keeps its own error (and name, for AbortError checks).
    const body = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("Warehouse query failed: the gateway's response is not valid JSON.");
    }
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
    ...(typeof raw.lastError === "string" && raw.lastError.trim()
      ? { lastError: raw.lastError }
      : {}),
    ...(typeof raw.lastSyncedAt === "string" && raw.lastSyncedAt.trim()
      ? { lastSyncedAt: raw.lastSyncedAt }
      : {}),
  };
}

/** Derive session-aware lifecycle status for a warehouse pushdown layer. */
export function getWarehouseLayerLifecycleState(layer: {
  readonly id: string;
  readonly metadata?: Record<string, unknown>;
}): WarehouseLayerLifecycleState | null {
  const metadata = parseWarehouseMetadata(layer.metadata);
  if (!metadata) return null;
  const endpointUrl = metadata.config.endpointUrl ?? "";
  const endpointValid = Boolean(endpointUrl) && isValidWarehouseEndpointUrl(endpointUrl);
  const tokenEndpointSecure = Boolean(endpointUrl) && isSecureWarehouseTokenEndpoint(endpointUrl);
  const hasSessionToken = Boolean(getWarehouseSessionToken(layer.id, metadata.config.endpointUrl));
  const autoRefreshApproved =
    metadata.autoViewportRefresh && isWarehouseAutoRefreshApproved(layer.id, metadata);
  const autoRefreshPendingApproval = metadata.autoViewportRefresh && !autoRefreshApproved;
  return {
    metadata,
    hasSessionToken,
    autoRefreshPendingApproval,
    autoRefreshApproved,
    endpointValid,
    tokenEndpointSecure,
  };
}

/** Produce updated warehouse layer metadata after a successful pushdown refresh. */
export function buildWarehouseSuccessMetadata(
  currentMeta: WarehouseLayerMetadata,
  result: Pick<WarehousePushdownResult, "sql" | "elapsedMs" | "rowCount" | "truncated">,
  syncedAt: string = new Date().toISOString(),
): WarehouseLayerMetadata {
  const { lastError: _clearedError, ...rest } = currentMeta;
  return {
    ...rest,
    lastSql: result.sql,
    lastElapsedMs: result.elapsedMs,
    lastRowCount: result.rowCount,
    truncated: result.truncated,
    lastSyncedAt: syncedAt,
  };
}

const SENSITIVE_JSON_KEY_RE =
  /^(?:access_?token|refresh_?token|id_?token|token|api_?key|apikey|x-?api-?key|password|passwd|secret|client_?secret|private_?key|authorization|auth|cookie|set-cookie|signature|x-amz-signature)$/i;

function redactSensitiveJsonValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "[redacted]";
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveJsonValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_JSON_KEY_RE.test(key)
      ? "[redacted]"
      : redactSensitiveJsonValue(entry, depth + 1);
  }
  return out;
}

/**
 * Authorization schemes that a sanitized error may keep in view. Any other
 * first word of a header value could be part of the credential.
 */
const KNOWN_AUTH_SCHEME_RE = /^(?:Basic|Bearer|Digest|DPoP|Negotiate|NTLM|Token|ApiKey)$/i;

/**
 * The Authorization header value the transport sends for a token: as typed
 * when it contains a space (it carries its own scheme, "Token …"), otherwise
 * after "Bearer". The redaction uses the same rule to tell the scheme apart.
 */
function authorizationValueFor(token: string): string {
  return token.includes(" ") ? token : `Bearer ${token}`;
}

/**
 * Every form of the credential a request sent that an error body may echo. A
 * gateway can echo it anywhere, under any JSON key or with no header name or
 * scheme in front of it, so the patterns in sanitizeWarehouseErrorMessage
 * cannot be relied on to find it. A token typed with a space in it is sent as
 * typed. After a known scheme ("Token …", "ApiKey …") only the rest is secret;
 * any other first word may be part of the secret, so the whole token is a
 * secret as well. Each secret is searched for as written, the way JSON writes
 * it (quotes, backslashes and control characters escaped; JSON bodies are
 * re-serialized before they are searched), and with one level of percent
 * encoding in any form: a character may appear as itself or as `%HH` escapes
 * of its UTF-8 bytes, hex digits in either case, and a space also as `+`.
 *
 * Out of scope: an echo the gateway re-cases, HTML-escapes, percent-encodes
 * twice (`%252F`), or writes with `\uXXXX` escapes in a body that is not
 * JSON. Those are not the credential as sent, and matching them loosely would
 * redact unrelated text.
 *
 * There is no minimum length: a one-character test token is replaced wherever
 * that character appears, which garbles the message but cannot leak the token.
 */
function sentCredentialForms(token: string | undefined): CredentialForms {
  const sent = token?.trim();
  if (!sent) return NO_CREDENTIAL_FORMS;
  // Only a token sent as typed can carry its own scheme as the first word.
  const typed = authorizationValueFor(sent) === sent;
  const credential = typed ? sent.replace(/^\S+\s+(?=\S)/, "") : sent;
  const firstWord = typed ? sent.slice(0, sent.length - credential.length).trim() : "";
  const secrets =
    firstWord && !KNOWN_AUTH_SCHEME_RE.test(firstWord) ? [sent, credential] : [credential];
  const literals = new Set<string>();
  for (const secret of secrets) {
    literals.add(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    literals.add(jsonEscaped);
    // JSON may also escape `/` (`\/`), as JSON in an HTML page often does.
    literals.add(jsonEscaped.replaceAll("/", "\\/"));
  }
  const encoder = new TextEncoder();
  return {
    // By UTF-16 code unit: iterating the string itself would go by code point
    // and cut a form with an astral character (an emoji) short.
    literals: [...literals].map((form) =>
      Array.from({ length: form.length }, (_, i) => form.charCodeAt(i)),
    ),
    secretBytes: secrets.map((secret) => [...encoder.encode(secret)]),
  };
}

/**
 * The credential forms to search for: literal forms as UTF-16 code units, and
 * each secret's UTF-8 bytes, matched against the body with percent escapes
 * decoded.
 */
interface CredentialForms {
  readonly literals: readonly (readonly number[])[];
  readonly secretBytes: readonly (readonly number[])[];
}

const NO_CREDENTIAL_FORMS: CredentialForms = { literals: [], secretBytes: [] };

/**
 * A Knuth-Morris-Pratt matcher for `needle`, fed one unit at a time. `feed`
 * returns true when the units fed so far end with an occurrence, overlapping
 * ones included. The work is linear in the input whatever it holds; a
 * backtracking search could take seconds on a long token against a body of
 * near-copies.
 */
function kmpMatcher(needle: readonly number[]): (unit: number) => boolean {
  const failure = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i += 1) {
    while (k > 0 && needle[i] !== needle[k]) k = failure[k - 1];
    if (needle[i] === needle[k]) k += 1;
    failure[i] = k;
  }
  let k = 0;
  return (unit) => {
    while (k > 0 && unit !== needle[k]) k = failure[k - 1];
    if (unit === needle[k]) k += 1;
    if (k < needle.length) return false;
    k = failure[k - 1];
    return true;
  };
}

/** The value of a hex digit's character code, or -1. */
function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  const lower = code | 0x20;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

/**
 * Call `onByte` for each byte of the body with percent escapes decoded, with
 * the range of the body it came from: a `%HH` escape is one byte from three
 * characters, any other character its UTF-8 bytes (a lone surrogate as
 * U+FFFD, as TextEncoder writes it). With `plusIsSpace`, `+` decodes to a
 * space, as in a form body. Streamed, so no array the size of the body.
 */
function forEachDecodedByte(
  text: string,
  plusIsSpace: boolean,
  onByte: (byte: number, start: number, end: number) => void,
): void {
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 37 && i + 2 < text.length) {
      const high = hexValue(text.charCodeAt(i + 1));
      const low = hexValue(text.charCodeAt(i + 2));
      if (high >= 0 && low >= 0) {
        onByte(high * 16 + low, i, i + 3);
        i += 3;
        continue;
      }
    }
    if (code < 0x80) {
      onByte(plusIsSpace && code === 43 ? 32 : code, i, i + 1);
      i += 1;
      continue;
    }
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    let point = pair ? 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00) : code;
    if (!pair && code >= 0xd800 && code <= 0xdfff) point = 0xfffd;
    const end = i + (pair ? 2 : 1);
    if (point < 0x800) {
      onByte(0xc0 | (point >> 6), i, end);
    } else if (point < 0x10000) {
      onByte(0xe0 | (point >> 12), i, end);
      onByte(0x80 | ((point >> 6) & 0x3f), i, end);
    } else {
      onByte(0xf0 | (point >> 18), i, end);
      onByte(0x80 | ((point >> 12) & 0x3f), i, end);
      onByte(0x80 | ((point >> 6) & 0x3f), i, end);
    }
    onByte(0x80 | (point & 0x3f), i, end);
    i = end;
  }
}

/**
 * Mark every character of `text` that belongs to an occurrence of one of the
 * credential forms, and count the occurrences. Every search is linear and
 * each occurrence is marked in constant time, so the cost is bounded by the
 * lengths whatever the body holds.
 */
function credentialMask(
  text: string,
  forms: CredentialForms,
): { mask: Uint8Array; matches: number } {
  // Occurrences are recorded in a difference array and summed once, so
  // overlapping ones ("a" repeated, in a run of "a") cost O(1) each rather
  // than their length.
  const delta = new Int32Array(forms.literals.length ? text.length + 1 : 0);
  let matches = 0;
  const mark = (start: number, end: number) => {
    matches += 1;
    delta[start] += 1;
    delta[end] -= 1;
  };
  for (const literal of forms.literals) {
    if (!literal.length) continue;
    const feed = kmpMatcher(literal);
    for (let i = 0; i < text.length; i += 1) {
      if (feed(text.charCodeAt(i))) mark(i + 1 - literal.length, i + 1);
    }
  }
  // A body with no `%` or `+` decodes to its own bytes, which the literal
  // search has already covered.
  if (forms.secretBytes.length && /[%+]/.test(text)) {
    for (const plusIsSpace of [false, true]) {
      const searches = forms.secretBytes
        .filter((secret) => secret.length)
        .map((secret) => ({
          length: secret.length,
          feed: kmpMatcher(secret),
          // Where each of the last `length` bytes started, to find a match's start.
          starts: new Int32Array(secret.length),
        }));
      let count = 0;
      forEachDecodedByte(text, plusIsSpace, (byte, start, end) => {
        for (const search of searches) {
          search.starts[count % search.length] = start;
          if (search.feed(byte)) {
            mark(search.starts[(count + 1) % search.length], end);
          }
        }
        count += 1;
      });
    }
  }
  const mask = new Uint8Array(forms.literals.length ? text.length : 0);
  for (let i = 0, depth = 0; i < mask.length; i += 1) {
    depth += delta[i];
    mask[i] = depth > 0 ? 1 : 0;
  }
  return { mask, matches };
}

/**
 * Text after redaction, with the index in the original text of each of its
 * characters, or -1 for a character the redaction wrote (a marker).
 *
 * Invariants the redaction relies on:
 * - `origin.length === text.length` at every step.
 * - Each rule in SANITIZE_RULES replaces a match with a kept start, at most
 *   one marker (`[redacted]` or `[redacted-jwt]`), and a kept end; the kept
 *   parts are copied unchanged from the match, so their origins carry over.
 *   A new rule must keep that shape, or replaceTracked marks its output as
 *   written (-1), which is safe but may leave a stray piece of a credential
 *   unmarked as such.
 * - Characters of the body as received keep their original index, so a
 *   character is part of the sent credential exactly when its origin is in
 *   the credential mask, however many rules cut around it.
 */
interface TrackedText {
  readonly text: string;
  /** Null when no caller needs the origins: the rules then only rewrite text. */
  readonly origin: readonly number[] | null;
}

/**
 * Apply one redaction rule to tracked text. A replacement keeps the start and
 * the end it shares with the match (the header name in front of a marker, the
 * quote after one), and those keep their place in the original text; what the
 * rule wrote in between is marked as written.
 */
function replaceTracked(
  tracked: TrackedText,
  re: RegExp,
  replacer: (match: string, ...groups: string[]) => string,
): TrackedText {
  if (!tracked.origin) {
    return {
      text: tracked.text.replace(re, (matched: string, ...groups: string[]) =>
        replacer(matched, ...groups),
      ),
      origin: null,
    };
  }
  const source = tracked.origin;
  let text = "";
  const origin: number[] = [];
  let last = 0;
  for (const match of tracked.text.matchAll(re)) {
    const start = match.index ?? 0;
    const matched = match[0];
    const end = start + matched.length;
    const replacement = replacer(matched, ...(match.slice(1) as string[]));
    // The shared start and end stop at the marker, so it is always written.
    const markerStart = replacement.indexOf("[redacted");
    const markerEnd = markerStart < 0 ? -1 : replacement.indexOf("]", markerStart) + 1;
    const maxPrefix = markerStart < 0 ? replacement.length : markerStart;
    const maxSuffix = markerStart < 0 ? replacement.length : replacement.length - markerEnd;
    let prefix = 0;
    while (
      prefix < matched.length &&
      prefix < maxPrefix &&
      matched[prefix] === replacement[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < matched.length - prefix &&
      suffix < Math.min(maxSuffix, replacement.length - prefix) &&
      matched[matched.length - 1 - suffix] === replacement[replacement.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    text += tracked.text.slice(last, start) + replacement;
    // Pushed one by one: spreading a long slice into push() can exceed the
    // engine's argument limit on a large error page.
    for (let k = last; k < start + prefix; k += 1) origin.push(source[k]);
    for (let k = prefix + suffix; k < replacement.length; k += 1) origin.push(-1);
    for (let k = end - suffix; k < end; k += 1) origin.push(source[k]);
    last = end;
  }
  if (last === 0 && !text) return tracked;
  text += tracked.text.slice(last);
  for (let k = last; k < source.length; k += 1) origin.push(source[k]);
  return { text, origin };
}

/**
 * Redact an error body: what sanitizeWarehouseErrorMessage finds, then every
 * character that belongs to a copy of the credential the request sent.
 *
 * The copies are found in the body as received, and the patterns run on it
 * too, so neither can hide anything from the other: a one-word token "Key"
 * inside "X-Api-Key:" does not stop the header rule, and a pattern that stops
 * inside a spaced credential, or several that cut it into pieces, leave no
 * piece of it behind. The redaction keeps track of where each character came
 * from, so only characters of a real copy go, and the markers stay whole.
 * A piece of the credential next to a marker is dropped; a copy with no marker
 * next to it becomes one. `json` says the body is JSON text, as
 * sanitizeTrackedText reads it.
 */
function redactErrorBody(text: string, forms: CredentialForms, json: boolean): string {
  const found = credentialMask(text, forms);
  // No copy of the credential (or no token at all): the rules alone, untracked.
  if (!found.matches) return sanitizeTrackedText({ text, origin: null }, json).text;
  const { mask } = found;
  // Cost: a few arrays the length of the body, built once per failed request
  // that echoes the credential (about 1.3 s for a 4.8 MB body with 20,000
  // echoes). The body is not cut first: a cut can split a credential, and
  // redaction shortens text, which could bring a cut piece into the window.
  const tracked = sanitizeTrackedText(
    { text, origin: Array.from({ length: text.length }, (_, i) => i) },
    json,
  );
  const sanitized = tracked.text;
  // Tracked input gives tracked output; the fallback only satisfies the type.
  const origin = tracked.origin ?? [];
  const isCredential = (i: number) => origin[i] >= 0 && mask[origin[i]] === 1;
  let out = "";
  let afterMarker = false;
  let droppedSinceMarker = false;
  let i = 0;
  while (i < sanitized.length) {
    if (isCredential(i)) {
      let end = i;
      while (end < sanitized.length && isCredential(end)) end += 1;
      const beforeMarker = end < sanitized.length && origin[end] < 0;
      if (afterMarker || beforeMarker) {
        droppedSinceMarker = afterMarker;
      } else {
        out += "[redacted]";
        afterMarker = true;
        droppedSinceMarker = false;
      }
      i = end;
      continue;
    }
    if (origin[i] < 0) {
      let end = i;
      while (end < sanitized.length && origin[end] < 0) end += 1;
      const written = sanitized.slice(i, end);
      // Two markers with only the credential between them read as one.
      if (!(droppedSinceMarker && REDACTION_MARKER_RE.test(written))) out += written;
      afterMarker = true;
      droppedSinceMarker = false;
      i = end;
      continue;
    }
    out += sanitized[i];
    afterMarker = false;
    droppedSinceMarker = false;
    i += 1;
  }
  return out;
}

/**
 * The largest error body searched for the sent credential (about 2 million
 * characters, roughly 0.6 s to search and track); a larger one loses its
 * detail.
 */
const MAX_CREDENTIAL_SEARCH_CHARS = 1 << 21;

/** A marker the redaction writes, and nothing else. */
const REDACTION_MARKER_RE = /^\[redacted(?:-jwt)?\]$/;

/**
 * Sanitize an HTTP error response body before truncating to 240 characters.
 * Complete JSON payloads are parsed and redacted recursively; unparseable JSON
 * bodies are omitted entirely so clipped secrets cannot leak. The credential
 * the request sent is removed before truncation, so no clipped prefix of it
 * survives either.
 */
function formatSanitizedHttpErrorDetail(
  rawBody: string,
  contentType: string | null,
  sentToken?: string,
): string {
  const trimmed = rawBody.trim();
  if (!trimmed) return "";
  const forms = sentCredentialForms(sentToken);
  // Searching and tracking a huge page for the credential costs several
  // arrays its size; omitting the detail is always safe.
  if (forms.literals.length && trimmed.length > MAX_CREDENTIAL_SEARCH_CHARS) return "";
  const looksJson =
    Boolean(contentType?.toLowerCase().includes("json")) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");
  if (looksJson) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      // Re-serializing undoes JSON escapes such as \/ and \u005f, so the
      // credential is matched after it rather than in the raw body. Parsing
      // can also lose a copy (a long all-digit token echoed as a number is
      // rounded, a duplicate key is dropped); then the detail is omitted.
      if (forms.literals.length) {
        const raw = credentialMask(trimmed, forms);
        const reparsed = credentialMask(JSON.stringify(parsed), forms);
        if (reparsed.matches < raw.matches) return "";
      }
      const redactedJson = JSON.stringify(redactSensitiveJsonValue(parsed));
      return redactErrorBody(redactedJson, forms, true).slice(0, 240).trim();
    } catch {
      return "";
    }
  }
  return redactErrorBody(trimmed, forms, false).slice(0, 240).trim();
}

/**
 * The value after an `Authorization:` header name or a `Bearer` scheme, in
 * plain text: up to whitespace, with a backslash keeping the character after
 * it. A quote is part of the value, so `ab"}suffix` goes whole, though `"}`
 * would close a JSON string.
 */
const PLAIN_CREDENTIAL_VALUE = String.raw`(?:\\.|[^\s\\])+`;
/**
 * The same value in JSON text, where it also ends at the quote that closes
 * its string. JSON escapes a quote inside a string (`\"`), so an unescaped one
 * is always the end, and a header echoed in a JSON field keeps the fields
 * after it. Re-serialized JSON has no space between fields, so the plain value
 * would run on through `","detail":"…"`.
 */
const JSON_CREDENTIAL_VALUE = String.raw`(?:\\.|[^\s"\\])+`;
/**
 * A marker the redaction wrote, standing as the whole value. The header rules
 * leave it alone, so a second pass over redacted text (lastError, over the
 * transport's message) does not take the JSON fields after it for the value.
 */
const REDACTED_VALUE = String.raw`\[redacted(?:-jwt)?\](?=["\s]|$)`;
/** An HTTP token (RFC 9110 tchar), the grammar of an auth scheme name. */
const HTTP_TOKEN = String.raw`[!#$%&'*+.^_\`|~0-9A-Za-z-]+`;
/**
 * What follows a Bearer or Basic scheme: spaces or tabs, or line breaks when
 * the next line does not start with a header name (`Name:`), which its own
 * rule must see.
 */
const SCHEME_SEPARATOR =
  String.raw`(?:[ \t]+|[ \t]*(?:\r?\n[ \t]*)+(?!` + HTTP_TOKEN + String.raw`[ \t]*:))`;
/**
 * An Authorization value: an optional scheme, the first value, then any
 * further `name=value` auth-params after a comma (Digest, and schemes like
 * `Token token=…, nonce=…`), so a parameter list is redacted whole.
 */
function authorizationHeaderRe(value: string): RegExp {
  return new RegExp(
    String.raw`\b(Authorization[ \t]*:[ \t]*)(?!(?:` +
      HTTP_TOKEN +
      String.raw`[ \t]+)?` +
      REDACTED_VALUE +
      ")(" +
      HTTP_TOKEN +
      String.raw`[ \t]+(?=\S))?` +
      value +
      String.raw`(?:(?<=,)[ \t]+` +
      HTTP_TOKEN +
      "=" +
      value +
      ")*",
    "gi",
  );
}
// The header rules' separators are spaces or tabs, so a match cannot cross a
// line break and swallow the next header's name before that header's own rule
// sees it. A bare "Bearer" at the end of a line still takes the first word of
// the next line, unless that word is a header name (`Name:`).
function bearerCredentialRe(value: string): RegExp {
  return new RegExp(
    String.raw`\b(Bearer` + SCHEME_SEPARATOR + String.raw`)(?!` + REDACTED_VALUE + ")" + value,
    "gi",
  );
}

/**
 * Redact authorization headers under any scheme, API key/cookie headers,
 * bearer/basic credentials, JWT-like tokens, JSON credential fields, and inline
 * token query parameters from gateway error text before storing in layer
 * metadata. A message that parses as JSON is read as JSON text; any other
 * message, including one that quotes JSON after other text, as plain text.
 */
export function sanitizeWarehouseErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // The same rule path redactErrorBody uses, without the origin bookkeeping.
  return sanitizeTrackedText({ text: raw, origin: null }, isJson(raw)).text;
}

/** Whether `text` is a JSON document. */
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The redaction rules of sanitizeWarehouseErrorMessage, in order, applied to
 * tracked text so redactErrorBody can tell which characters came from where.
 * `json` says the text is JSON, so a header value ends with its string.
 */
function sanitizeTrackedText(input: TrackedText, json: boolean): TrackedText {
  let tracked = input;
  for (const [plain, replacer, inJson] of SANITIZE_RULES) {
    tracked = replaceTracked(tracked, (json && inJson) || plain, replacer);
  }
  return tracked;
}

/** Keep group 1, then write a marker. */
const keepFirstGroup = (_match: string, kept: string) => `${kept}[redacted]`;

/** A redaction rule, and the regex it uses in JSON text when that differs. */
type SanitizeRule = readonly [
  plain: RegExp,
  replacer: (match: string, ...groups: string[]) => string,
  json?: RegExp,
];

/** Every rule must be global (`g`): replaceTracked iterates with matchAll. */
const SANITIZE_RULES: readonly SanitizeRule[] = [
  // The transport sends a token that contains a space as typed, so an echoed
  // Authorization header can carry any scheme ("Token", "ApiKey"), or none. A
  // known scheme stays and the word after it is redacted. Any other first word
  // made of letters could be the credential itself, or an unknown scheme with
  // the credential after it, so it is redacted together with the next word.
  [
    authorizationHeaderRe(PLAIN_CREDENTIAL_VALUE),
    (_match, header: string, scheme?: string) =>
      scheme && KNOWN_AUTH_SCHEME_RE.test(scheme.trim())
        ? `${header}${scheme}[redacted]`
        : `${header}[redacted]`,
    authorizationHeaderRe(JSON_CREDENTIAL_VALUE),
  ],
  [
    // A value that is already a marker filling the rest of its line or JSON
    // string, as this rule leaves it, is left alone, so lastError, a second
    // pass over the transport's message, keeps the JSON fields after it. Text
    // after a marker on the same line is still redacted. The value starts at a
    // non-space, so the check cannot be passed by matching fewer spaces.
    new RegExp(
      String.raw`\b((?:X-Api-Key|Api-Key|X-Auth-Token|Cookie|Set-Cookie)\s*:\s*)` +
        String.raw`(?!\[redacted\](?=["\r\n]|$))\S[^\r\n]*`,
      "gi",
    ),
    keepFirstGroup,
    // In JSON text the value ends with its string, so later fields stay.
    /\b((?:X-Api-Key|Api-Key|X-Auth-Token|Cookie|Set-Cookie)\s*:\s*)(?:\\.|[^\r\n"\\])+/gi,
  ],
  [
    bearerCredentialRe(PLAIN_CREDENTIAL_VALUE),
    keepFirstGroup,
    bearerCredentialRe(JSON_CREDENTIAL_VALUE),
  ],
  [
    // Like Bearer: a bare Basic at the end of a line takes the next line's
    // credential, unless that line starts with a header name.
    new RegExp(
      String.raw`\b([Bb][Aa][Ss][Ii][Cc]` +
        SCHEME_SEPARATOR +
        String.raw`)(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/=]+`,
      "g",
    ),
    keepFirstGroup,
  ],
  [
    /("(?:access_?token|refresh_?token|id_?token|token|api_?key|apikey|x-?api-?key|password|passwd|secret|client_?secret|private_?key|authorization)"\s*:\s*")(?:\\.|[^"\\])*(?:"|$)/gi,
    (_match, kept: string) => `${kept}[redacted]"`,
  ],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, () => "[redacted-jwt]"],
  [
    /([?&](?:access_token|token|api_key|apikey|auth|authorization|password|secret|key|x-amz-signature|sig)=)[^&\s]+/gi,
    keepFirstGroup,
  ],
];

/** Produce updated warehouse layer metadata after a failed pushdown refresh. */
export function buildWarehouseErrorMetadata(
  currentMeta: WarehouseLayerMetadata,
  error: unknown,
): WarehouseLayerMetadata {
  return {
    ...currentMeta,
    lastError: sanitizeWarehouseErrorMessage(error),
  };
}

export type WarehouseRefreshCompletion =
  | {
      readonly ok: true;
      readonly result: WarehousePushdownResult;
      readonly syncedAt?: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

/**
 * Validate and apply a completed manual or automatic warehouse refresh to the
 * live app store, discarding stale, superseded, or query-mismatched results in
 * one consistent order across callers. Returns the layer name and sanitized
 * error message when a failure was applied (for toast notifications), or `null`
 * when succeeded or discarded.
 */
export function applyWarehouseRefreshCompletion(args: {
  readonly layerId: string;
  readonly controller: AbortController;
  readonly requestProjectGen: number;
  readonly requestQueryFingerprint: string;
  readonly completion: WarehouseRefreshCompletion;
  readonly getStoreState: () => {
    readonly projectGeneration: number;
    readonly layers: readonly GeoLibreLayer[];
    readonly updateLayer: (id: string, patch: Partial<GeoLibreLayer>) => void;
  };
  readonly runWithoutHistory: (fn: () => void) => void;
}): { readonly layerName: string; readonly errorMessage: string } | null {
  const {
    layerId,
    controller,
    requestProjectGen,
    requestQueryFingerprint,
    completion,
    getStoreState,
    runWithoutHistory,
  } = args;
  if (!isCurrentWarehouseLayerRequest(layerId, controller)) return null;
  const latestState = getStoreState();
  if (latestState.projectGeneration !== requestProjectGen) return null;
  const latest = latestState.layers.find((candidate) => candidate.id === layerId);
  if (!latest) return null;
  const latestMeta = parseWarehouseMetadata(latest.metadata);
  if (!latestMeta || warehouseAutoRefreshFingerprint(latestMeta) !== requestQueryFingerprint) {
    return null;
  }
  if (completion.ok) {
    runWithoutHistory(() => {
      getStoreState().updateLayer(layerId, {
        geojson: completion.result.geojson,
        geoarrow: completion.result.geoarrow ?? undefined,
        source: { ...latest.source, type: "geojson", data: completion.result.geojson },
        metadata: {
          ...latest.metadata,
          warehousePushdown: buildWarehouseSuccessMetadata(
            latestMeta,
            completion.result,
            completion.syncedAt,
          ),
        },
      });
    });
    return null;
  }
  const nextMeta = buildWarehouseErrorMetadata(latestMeta, completion.error);
  runWithoutHistory(() => {
    getStoreState().updateLayer(layerId, {
      metadata: {
        ...latest.metadata,
        warehousePushdown: nextMeta,
      },
    });
  });
  return {
    layerName: latest.name,
    errorMessage: nextMeta.lastError ?? completion.error,
  };
}

/** Execute a manual viewport refresh for one warehouse layer using its session token. */
export async function executeManualWarehouseRefresh(args: {
  readonly layerId: string;
  readonly metadata: WarehouseLayerMetadata;
  readonly bounds: MapExtent | null | undefined;
  readonly zoom: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
}): Promise<
  | {
      readonly ok: true;
      readonly result: WarehousePushdownResult;
      readonly nextMetadata: WarehouseLayerMetadata;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly errorCode?: "invalid_endpoint";
      readonly nextMetadata: WarehouseLayerMetadata;
    }
> {
  const { layerId, metadata, bounds, zoom, signal, fetchImpl, now } = args;
  const endpointUrl = metadata.config.endpointUrl?.trim() ?? "";
  if (!endpointUrl || !isValidWarehouseEndpointUrl(endpointUrl)) {
    const error = "A valid https:// (or localhost) warehouse endpoint URL is required.";
    return {
      ok: false,
      error,
      errorCode: "invalid_endpoint",
      nextMetadata: buildWarehouseErrorMetadata(metadata, error),
    };
  }
  const bbox = viewportBoundsToWarehouseBBox(bounds);
  try {
    const result = await runHttpWarehousePushdown(
      metadata.config,
      {
        bbox,
        zoom,
        mode: metadata.mode,
        limit: metadata.limit,
        ...(metadata.metricColumn ? { metricColumn: metadata.metricColumn } : {}),
        ...(metadata.aggregation ? { aggregation: metadata.aggregation } : {}),
      },
      {
        bearerToken: getWarehouseSessionToken(layerId, endpointUrl),
        signal,
        fetchImpl,
      },
    );
    return {
      ok: true,
      result,
      nextMetadata: buildWarehouseSuccessMetadata(
        metadata,
        result,
        now ? now() : new Date().toISOString(),
      ),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: message,
      nextMetadata: buildWarehouseErrorMetadata(metadata, message),
    };
  }
}

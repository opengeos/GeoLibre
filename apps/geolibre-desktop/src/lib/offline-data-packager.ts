/**
 * Offline Data Package builder (issue #4173).
 *
 * Fetches, filters, bundles, and sanitizes selected supported project data
 * layers for a user-defined geographic area, persisting the result into
 * managed local IndexedDB storage without storing credentials.
 */

import { EMBEDDED_RASTER_KEY } from "@geolibre/plugins/raster-layer-sync";
import {
  asTileScheme,
  describeWmsTileFailure,
  isPermanentWmsException,
  looksLikeImageBytes,
  materializeLayerGeoJson,
  redactProjectCredentials,
  redactUrlCredentials,
  remoteGeoJsonUrl,
  serializeProject,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
} from "@geolibre/core";
import { tileRequestHeadersFor } from "@geolibre/map/tile-request-headers";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { v4 as uuidv4 } from "uuid";
import { looksLikeGmlFeatureCollection } from "./gml";
import { parseGmlWithReprojection } from "./gml-projection";
import { decodeBody, proxyWfsRequestUrl } from "./layer-refresh";
import { fetchUrlResponse } from "./native-http";
import { isTauri } from "./is-tauri";
import { nextItemsPageUrl } from "./ogc-api-features";
import {
  classifyProjectLayers,
  computeBboxAreaKm2,
  expandOfflineTileUrl,
  filterFeatureCollectionToBbox,
  isRemoteTileJsonTemplate,
  isValidOrderedBbox,
  MAX_OFFLINE_PACKAGE_BYTES,
  MAX_OFFLINE_PACKAGE_TILES,
  normalizeSourceZoomBounds,
  utf8ByteLength,
  type OfflinePackageSourceKind,
  type SupportedOfflineLayer,
} from "./offline-data-package-planner";
import {
  getOfflineDataPackageTile,
  OFFLINE_DATA_PACKAGE_PROTOCOL,
  offlineDataPackageTileUrl,
  offlinePackageTileKey,
  parseOfflineDataPackageTileUrl,
  saveOfflineDataPackage,
  type OfflineDataPackageStorageBackend,
  type OfflineDataPackageSummary,
  type OfflinePackageFailedLayerSummary,
  type OfflinePackageLayerRecord,
  type OfflinePackageSkippedLayer,
  type OfflinePackageTileEntry,
} from "./offline-data-package-store";
import type {
  OfflinePackageCoverageMetadata,
  OfflinePackageTruncatedLayerInfo,
} from "./offline-package-coverage";
import { formatBytes } from "./offline-regions";
import {
  clampZoomRange,
  countTiles,
  enumerateTiles,
  type Bbox,
  type TileCoord,
} from "./offline-tiles";

const DEFAULT_CONCURRENCY = 6;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_FEATURE_SERVICE_PAGES = 10;
const DEFAULT_FEATURE_PAGE_SIZE = 1000;

const VALID_GEOMETRY_TYPES = new Set([
  "Point",
  "MultiPoint",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "GeometryCollection",
]);

export interface OfflinePackageProgress {
  phase: "preparing" | "packaging" | "saving";
  currentLayerName: string;
  completedLayers: number;
  totalLayers: number;
  completedTiles: number;
  totalTiles: number;
  failedTiles: number;
}

export type OfflinePackageErrorCode =
  | "noLayersSelected"
  | "invalidBbox"
  | "noTileTemplate"
  | "zoomRangeNoOverlap"
  | "invalidSourceZoomRange"
  | "exceedsTileCap"
  | "exceedsByteCap"
  | "featuresNotLoaded"
  | "missingRemoteGeoJsonUrl"
  | "featureServiceUnavailable"
  | "invalidGeoJson"
  | "invalidFeatureCollection"
  | "arcgisQueryFailed"
  | "someTilesFailed"
  | "tileMissingInSourcePackage"
  | "invalidWmsTile"
  | "invalidImageOverlay"
  | "invalidTileTemplate"
  | "invalidZoomRange"
  | "layerPackageFailed"
  | "noLayersPackaged";

/**
 * Structured error thrown by the offline packager so UI callers can translate
 * every user-visible message through i18next while headless callers still get
 * a descriptive fallback `message`.
 */
export class OfflinePackageError extends Error {
  readonly code: OfflinePackageErrorCode;
  readonly params?: Record<string, string | number>;
  readonly failedLayers?: readonly OfflinePackageLayerFailure[];

  constructor(
    code: OfflinePackageErrorCode,
    fallbackMessage: string,
    params?: Record<string, string | number>,
    failedLayers?: readonly OfflinePackageLayerFailure[],
  ) {
    super(fallbackMessage);
    this.name = "OfflinePackageError";
    this.code = code;
    this.params = params;
    if (failedLayers && failedLayers.length > 0) {
      this.failedLayers = [...failedLayers];
    }
  }
}

export interface OfflinePackageLayerFailure {
  layerId: string;
  layerName: string;
  message: string;
  code?: OfflinePackageErrorCode;
  failedTileCount?: number;
  totalTileCount?: number;
}

export interface CreateOfflineDataPackageOptions {
  project: GeoLibreProject;
  packageName: string;
  /** Localized fallback package name when `packageName` is blank. */
  defaultPackageName?: string;
  /** Localized fallback project name when `project.name` is empty. */
  defaultProjectName?: string;
  selectedLayerIds: readonly string[];
  bbox: Bbox;
  minZoom: number;
  maxZoom: number;
  /** Maximum cumulative tile/payload bytes allowed before aborting (default 250 MiB). */
  maxBytes?: number;
  signal?: AbortSignal;
  onProgress?: (progress: OfflinePackageProgress) => void;
  fetchImpl?: typeof fetch;
  requestProtocolTileImpl?: (
    url: string,
    signal: AbortSignal,
  ) => Promise<ArrayBuffer | Uint8Array | null>;
  storage?: OfflineDataPackageStorageBackend;
  concurrency?: number;
  timeoutMs?: number;
  now?: () => Date;
}

export interface CreateOfflineDataPackageResult {
  summary: OfflineDataPackageSummary;
  project: GeoLibreProject;
  skippedLayers: OfflinePackageSkippedLayer[];
  failures: OfflinePackageLayerFailure[];
  truncatedLayers: OfflinePackageTruncatedLayerInfo[];
  credentialsRedactedCount: number;
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Offline packaging cancelled.", "AbortError");
  }
  const error = new Error("Offline packaging cancelled.");
  error.name = "AbortError";
  return error;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

/**
 * Combine an optional parent cancellation signal with a per-request timeout.
 * Always chains the parent signal into a fallback `AbortController` when
 * `AbortSignal.any` is absent so user cancellation aborts in-flight requests
 * immediately on older engines too. Callers must invoke `cleanup()` in `finally`.
 */
export function createRequestSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  useNativeAny = true,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (timeoutMs <= 0) {
    return { signal, cleanup: () => {} };
  }
  if (!signal) {
    if (typeof AbortSignal.timeout === "function") {
      return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(
        typeof DOMException !== "undefined"
          ? new DOMException("Request timed out.", "TimeoutError")
          : new Error("Request timed out."),
      );
    }, timeoutMs);
    return {
      signal: controller.signal,
      cleanup: () => clearTimeout(timer),
    };
  }
  if (
    useNativeAny &&
    typeof AbortSignal.any === "function" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      cleanup: () => {},
    };
  }
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onParentAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(
      typeof DOMException !== "undefined"
        ? new DOMException("Request timed out.", "TimeoutError")
        : new Error("Request timed out."),
    );
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onParentAbort);
    },
  };
}

function stripExcludedFields(
  collection: FeatureCollection,
  fieldVisibility: GeoLibreLayer["fieldVisibility"],
): FeatureCollection {
  if (!fieldVisibility) return collection;
  const excluded = new Set(
    Object.entries(fieldVisibility)
      .filter(([, visibility]) => visibility === "excluded")
      .map(([field]) => field),
  );
  if (excluded.size === 0) return collection;
  return {
    type: "FeatureCollection",
    features: collection.features.map((feature): Feature => {
      if (!feature.properties) return feature;
      const nextProps: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(feature.properties)) {
        if (!excluded.has(key)) nextProps[key] = value;
      }
      return { ...feature, properties: nextProps };
    }),
  };
}

function isValidPosition(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    typeof value[1] === "number" &&
    Number.isFinite(value[1])
  );
}

function isValidPositionList(value: unknown): boolean {
  return Array.isArray(value) && value.every((pos) => isValidPosition(pos));
}

function isValidRingList(value: unknown): boolean {
  return Array.isArray(value) && value.every((ring) => isValidPositionList(ring));
}

function isValidPolygonList(value: unknown): boolean {
  return Array.isArray(value) && value.every((polygon) => isValidRingList(polygon));
}

function isValidGeometryObject(value: unknown): value is Geometry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const geom = value as Record<string, unknown>;
  if (typeof geom.type !== "string" || !VALID_GEOMETRY_TYPES.has(geom.type)) return false;
  switch (geom.type) {
    case "GeometryCollection":
      return (
        Array.isArray(geom.geometries) &&
        geom.geometries.every((child) => isValidGeometryObject(child))
      );
    case "Point":
      return isValidPosition(geom.coordinates);
    case "MultiPoint":
    case "LineString":
      return isValidPositionList(geom.coordinates);
    case "MultiLineString":
    case "Polygon":
      return isValidRingList(geom.coordinates);
    case "MultiPolygon":
      return isValidPolygonList(geom.coordinates);
    default:
      return false;
  }
}

/**
 * Validate a GeoJSON Feature object. Accepts valid geometry-less attribute rows
 * whose `geometry` property is explicitly `null`, while rejecting malformed
 * objects (such as `{}`) that omit `type` or `geometry`.
 */
function isValidGeoJsonFeature(value: unknown): value is Feature {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const feature = value as Record<string, unknown>;
  if (feature.type !== "Feature") return false;
  if (!Object.hasOwn(feature, "geometry")) return false;
  if (feature.geometry !== null && !isValidGeometryObject(feature.geometry)) return false;
  if (
    feature.properties !== undefined &&
    feature.properties !== null &&
    (typeof feature.properties !== "object" || Array.isArray(feature.properties))
  ) {
    return false;
  }
  return true;
}

function parseGeoJsonPayload(raw: unknown): FeatureCollection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OfflinePackageError("invalidGeoJson", "Response was not valid GeoJSON.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
    const validFeatures: Feature[] = [];
    for (const item of obj.features) {
      if (!isValidGeoJsonFeature(item)) {
        throw new OfflinePackageError(
          "invalidFeatureCollection",
          "Response was not a GeoJSON FeatureCollection.",
        );
      }
      validFeatures.push(item);
    }
    return {
      type: "FeatureCollection",
      features: validFeatures,
    };
  }
  if (isValidGeoJsonFeature(obj)) {
    return {
      type: "FeatureCollection",
      features: [obj],
    };
  }
  throw new OfflinePackageError(
    "invalidFeatureCollection",
    "Response was not a GeoJSON FeatureCollection.",
  );
}

interface ByteBudget {
  readonly maxBytes: number;
  remaining(): number;
  reserve(bytes: number): void;
  release(bytes: number): void;
}

function createByteBudget(maxBytes: number): ByteBudget {
  let used = 0;
  return {
    maxBytes,
    remaining() {
      return maxBytes > 0 ? Math.max(0, maxBytes - used) : Number.POSITIVE_INFINITY;
    },
    reserve(bytes: number) {
      if (bytes <= 0) return;
      used += bytes;
      if (maxBytes > 0 && used > maxBytes) {
        used -= bytes;
        throw new OfflinePackageError(
          "exceedsByteCap",
          `Offline package exceeds the ${formatBytes(maxBytes)} size limit. Reduce the area, zoom range, or selected layers.`,
          { max: formatBytes(maxBytes) },
        );
      }
    },
    release(bytes: number) {
      if (bytes <= 0) return;
      used = Math.max(0, used - bytes);
    },
  };
}

function cancelResponseBodySafe(response: Response): void {
  try {
    const promise = response.body?.cancel();
    if (promise && typeof promise.catch === "function") {
      void promise.catch(() => {});
    }
  } catch {
    // Ignore synchronous cancel errors.
  }
}

function assertResponseContentLengthWithinBudget(
  response: Response,
  budget: ByteBudget | undefined,
): void {
  if (!budget || budget.maxBytes <= 0) return;
  const header = response.headers.get("content-length");
  if (!header) return;
  const declared = Number(header.trim());
  if (!Number.isFinite(declared) || declared <= 0) return;
  if (declared > budget.remaining()) {
    cancelResponseBodySafe(response);
    throw new OfflinePackageError(
      "exceedsByteCap",
      `Offline package exceeds the ${formatBytes(budget.maxBytes)} size limit. Reduce the area, zoom range, or selected layers.`,
      { max: formatBytes(budget.maxBytes) },
    );
  }
}

/**
 * Read a Response body incrementally while enforcing `budget`. Reserves bytes
 * as chunks arrive so concurrent readers and responses lacking Content-Length
 * cannot buffer unbounded payloads before failing.
 */
async function readResponseBytesBounded(
  response: Response,
  budget: ByteBudget | undefined,
): Promise<{ bytes: Uint8Array; reserved: number }> {
  assertResponseContentLengthWithinBudget(response, budget);
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        budget?.reserve(value.byteLength);
        total += value.byteLength;
        chunks.push(value);
      }
    } catch (err) {
      budget?.release(total);
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // Ignore synchronous cancel errors.
      }
      throw err;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes: merged, reserved: total };
  }
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  budget?.reserve(bytes.byteLength);
  return { bytes, reserved: bytes.byteLength };
}

const utf8Decoder = new TextDecoder();

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  budget?: ByteBudget,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<unknown> {
  const req = createRequestSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: req.signal,
      cache: "no-cache",
      ...(extraHeaders ? { headers: extraHeaders } : {}),
    });
    if (!response.ok) {
      cancelResponseBodySafe(response);
      throw new Error(`HTTP ${response.status} ${response.statusText || "error"}`);
    }
    assertResponseContentLengthWithinBudget(response, budget);
    if (
      typeof response.arrayBuffer === "function" ||
      (response.body && typeof response.body.getReader === "function")
    ) {
      const { bytes, reserved } = await readResponseBytesBounded(response, budget);
      try {
        return JSON.parse(utf8Decoder.decode(bytes));
      } finally {
        budget?.release(reserved);
      }
    }
    return await response.json();
  } finally {
    req.cleanup();
  }
}

function buildArcGisBboxQueryUrl(
  queryUrl: string,
  bbox: Bbox,
  offset: number,
  pageSize: number,
): string {
  const parsed = new URL(queryUrl);
  parsed.searchParams.set("f", "geojson");
  if (!parsed.searchParams.has("where")) parsed.searchParams.set("where", "1=1");
  if (!parsed.searchParams.has("outFields")) parsed.searchParams.set("outFields", "*");
  parsed.searchParams.set("outSR", "4326");
  parsed.searchParams.set("geometry", bbox.join(","));
  parsed.searchParams.set("geometryType", "esriGeometryEnvelope");
  parsed.searchParams.set("inSR", "4326");
  parsed.searchParams.set("spatialRel", "esriSpatialRelIntersects");
  parsed.searchParams.set("resultRecordCount", String(pageSize));
  parsed.searchParams.set("resultOffset", String(offset));
  return parsed.toString();
}

async function fetchArcGisFeaturesForBbox(
  layer: GeoLibreLayer,
  bbox: Bbox,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  budget?: ByteBudget,
): Promise<{ collection: FeatureCollection; truncated: boolean; reservedBytes: number }> {
  const queryUrl = String(layer.source.arcgisQueryUrl);
  const pageSize =
    typeof layer.source.pageSize === "number" && layer.source.pageSize > 0
      ? Math.min(layer.source.pageSize, 2000)
      : DEFAULT_FEATURE_PAGE_SIZE;
  const maxFeatures =
    typeof layer.source.maxFeatures === "number" && layer.source.maxFeatures > 0
      ? layer.source.maxFeatures
      : MAX_FEATURE_SERVICE_PAGES * pageSize;

  const features: Feature[] = [];
  let offset = 0;
  let truncated = false;
  let reservedBytes = 0;
  try {
    for (let page = 0; page < MAX_FEATURE_SERVICE_PAGES; page += 1) {
      checkAborted(signal);
      const url = buildArcGisBboxQueryUrl(queryUrl, bbox, offset, pageSize);
      const payload = (await fetchJson(url, fetchImpl, signal, timeoutMs, budget)) as Record<
        string,
        unknown
      >;
      if (payload && typeof payload === "object" && "error" in payload && payload.error) {
        const errObj = payload.error as { message?: string };
        if (errObj.message) throw new Error(errObj.message);
        throw new OfflinePackageError(
          "arcgisQueryFailed",
          "ArcGIS feature query returned an error.",
        );
      }
      const collection = parseGeoJsonPayload(payload);
      const filteredPage = stripExcludedFields(
        filterFeatureCollectionToBbox(collection, bbox),
        layer.fieldVisibility,
      );
      const remainingSlots = Math.max(0, maxFeatures - features.length);
      const pageOverflowed = filteredPage.features.length > remainingSlots;
      const toRetain = pageOverflowed
        ? filteredPage.features.slice(0, remainingSlots)
        : filteredPage.features;
      if (toRetain.length > 0) {
        const pageBytes = utf8ByteLength(JSON.stringify(toRetain));
        budget?.reserve(pageBytes);
        reservedBytes += pageBytes;
        features.push(...toRetain);
      }
      const exceeded =
        payload.exceededTransferLimit === true ||
        (typeof payload.properties === "object" &&
          payload.properties !== null &&
          (payload.properties as Record<string, unknown>).exceededTransferLimit === true);

      if (pageOverflowed) {
        truncated = true;
        break;
      }
      if (!exceeded) {
        // Service confirmed final page was reached.
        break;
      }
      if (
        collection.features.length === 0 ||
        features.length >= maxFeatures ||
        page === MAX_FEATURE_SERVICE_PAGES - 1
      ) {
        truncated = true;
        break;
      }
      offset += collection.features.length;
    }
  } catch (err) {
    budget?.release(reservedBytes);
    throw err;
  }
  return {
    collection: {
      type: "FeatureCollection",
      features,
    },
    truncated,
    reservedBytes,
  };
}

function buildOgcFeaturesBboxUrl(layer: GeoLibreLayer, bbox: Bbox): string {
  const source = layer.source;
  const rawUrl =
    typeof source.url === "string" && /^https?:\/\//i.test(source.url)
      ? source.url
      : `${String(source.baseUrl).replace(/\/+$/, "")}/collections/${encodeURIComponent(String(source.collectionId ?? ""))}/items`;
  const parsed = new URL(rawUrl);
  parsed.searchParams.set("bbox", bbox.join(","));
  if (!parsed.searchParams.has("f")) parsed.searchParams.set("f", "json");
  if (!parsed.searchParams.has("limit")) {
    const limit =
      typeof source.maxFeatures === "number" && source.maxFeatures > 0
        ? Math.min(source.maxFeatures, 1000)
        : DEFAULT_FEATURE_PAGE_SIZE;
    parsed.searchParams.set("limit", String(limit));
  }
  return parsed.toString();
}

function hasRawOgcJsonNextLink(doc: unknown): boolean {
  const links = (doc as { links?: unknown } | null)?.links;
  if (!Array.isArray(links)) return false;
  for (const entry of links) {
    if (!entry || typeof entry !== "object") continue;
    const link = entry as { rel?: unknown; href?: unknown; type?: unknown };
    if (link.rel !== "next" || typeof link.href !== "string" || !link.href.trim()) continue;
    if (typeof link.type === "string" && link.type && !/\bjson\b/i.test(link.type)) continue;
    return true;
  }
  return false;
}

async function fetchOgcFeaturesForBbox(
  layer: GeoLibreLayer,
  bbox: Bbox,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  budget?: ByteBudget,
): Promise<{ collection: FeatureCollection; truncated: boolean; reservedBytes: number }> {
  const maxFeatures =
    typeof layer.source.maxFeatures === "number" && layer.source.maxFeatures > 0
      ? layer.source.maxFeatures
      : MAX_FEATURE_SERVICE_PAGES * DEFAULT_FEATURE_PAGE_SIZE;
  const features: Feature[] = [];
  let nextUrl: string | null = buildOgcFeaturesBboxUrl(layer, bbox);
  let truncated = false;
  let reservedBytes = 0;
  let rawDownloadedCount = 0;
  let reportedNumberMatched: number | undefined;
  try {
    for (let page = 0; page < MAX_FEATURE_SERVICE_PAGES && nextUrl; page += 1) {
      checkAborted(signal);
      const currentUrl = nextUrl;
      const payload = (await fetchJson(currentUrl, fetchImpl, signal, timeoutMs, budget)) as Record<
        string,
        unknown
      >;
      if (
        typeof payload.numberMatched === "number" &&
        Number.isFinite(payload.numberMatched) &&
        payload.numberMatched >= 0
      ) {
        reportedNumberMatched = payload.numberMatched;
      }
      const collection = parseGeoJsonPayload(payload);
      rawDownloadedCount += collection.features.length;
      const filteredPage = stripExcludedFields(
        filterFeatureCollectionToBbox(collection, bbox),
        layer.fieldVisibility,
      );
      const remainingSlots = Math.max(0, maxFeatures - features.length);
      const pageOverflowed = filteredPage.features.length > remainingSlots;
      const toRetain = pageOverflowed
        ? filteredPage.features.slice(0, remainingSlots)
        : filteredPage.features;
      if (toRetain.length > 0) {
        const pageBytes = utf8ByteLength(JSON.stringify(toRetain));
        budget?.reserve(pageBytes);
        reservedBytes += pageBytes;
        features.push(...toRetain);
      }
      const resolvedNext = nextItemsPageUrl(payload, currentUrl);
      if (pageOverflowed) {
        truncated = true;
        break;
      }
      if (!resolvedNext) {
        // Distinguish a genuinely final page from a rejected rel="next" link or
        // a server-capped response where numberMatched exceeds downloaded count.
        if (
          hasRawOgcJsonNextLink(payload) ||
          (reportedNumberMatched !== undefined && reportedNumberMatched > rawDownloadedCount)
        ) {
          truncated = true;
        }
        break;
      }
      if (features.length >= maxFeatures || page === MAX_FEATURE_SERVICE_PAGES - 1) {
        truncated = true;
        break;
      }
      nextUrl = resolvedNext;
    }
  } catch (err) {
    budget?.release(reservedBytes);
    throw err;
  }
  return {
    collection: {
      type: "FeatureCollection",
      features,
    },
    truncated,
    reservedBytes,
  };
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason ?? createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(signal.reason ?? createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function fetchWfsFeatures(
  url: string,
  fetchImpl: typeof fetch,
  usingCustomFetch: boolean,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  budget?: ByteBudget,
): Promise<FeatureCollection> {
  const req = createRequestSignal(signal, timeoutMs);
  try {
    let text: string;
    let ok = true;
    let status = 200;
    let statusText = "OK";

    if (!usingCustomFetch && isTauri() && /^https?:\/\//i.test(url)) {
      const remaining = budget?.remaining();
      const maxNativeBytes =
        remaining !== undefined && Number.isFinite(remaining) ? Math.floor(remaining) : undefined;
      const nativeResponse = await raceWithAbortSignal(
        fetchUrlResponse(url, {
          context: "WFS GetFeature",
          timeoutSecs: Math.max(8, Math.ceil(timeoutMs / 1000)),
          ...(maxNativeBytes !== undefined ? { maxBytes: maxNativeBytes } : {}),
        }),
        req.signal,
      );
      ok = nativeResponse.status >= 200 && nativeResponse.status < 300;
      status = nativeResponse.status;
      statusText = "error";
      budget?.reserve(nativeResponse.body.byteLength);
      try {
        text = decodeBody(nativeResponse.body, nativeResponse.contentType);
      } finally {
        budget?.release(nativeResponse.body.byteLength);
      }
    } else {
      const requestUrl = usingCustomFetch ? url : proxyWfsRequestUrl(url);
      const response = await fetchImpl(requestUrl, { signal: req.signal, cache: "no-cache" });
      ok = response.ok;
      status = response.status;
      statusText = response.statusText || "error";
      const contentType = response.headers.get("content-type");
      const { bytes, reserved } = await readResponseBytesBounded(response, budget);
      try {
        text = decodeBody(bytes, contentType);
      } finally {
        budget?.release(reserved);
      }
    }

    if (!ok && !looksLikeGmlFeatureCollection(text)) {
      throw new Error(`HTTP ${status} ${statusText}`);
    }
    if (/^\s*</.test(text)) {
      if (looksLikeGmlFeatureCollection(text)) {
        const srsName = new URL(url).searchParams.get("srsName") ?? undefined;
        return (await parseGmlWithReprojection(text, {
          defaultSrsName: srsName,
        })) as FeatureCollection;
      }
      throw new OfflinePackageError(
        "invalidFeatureCollection",
        "Response was not a GeoJSON FeatureCollection.",
      );
    }
    return parseGeoJsonPayload(JSON.parse(text));
  } finally {
    req.cleanup();
  }
}

function sanitizePackagedMetadata(
  metadata: Record<string, unknown>,
  packageId: string,
  originalLayerType: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...metadata };
  delete next.viewportLoading;
  delete next.dynamicalArrows;
  delete next.arcgisEditBaseline;
  delete next.arcgisEditInfo;
  delete next.localFileReloadable;
  delete next.embeddedGeoJSON;
  delete next[EMBEDDED_RASTER_KEY];
  delete next.service;
  delete next.originalUrl;
  delete next.resolvedUrl;
  delete next.tilejsonUrl;
  delete next.requestHeaders;
  delete next.headers;
  delete next.token;
  delete next.apiKey;
  delete next.offlinePackageBbox;
  delete next.offlinePackageNoOverlap;
  delete next.offlinePackageTruncated;
  return {
    ...next,
    ...extra,
    sourceKind: "offline-package",
    offlinePackageId: packageId,
    originalLayerType,
  };
}

function buildPackagedVectorLayer(
  layer: GeoLibreLayer,
  filtered: FeatureCollection,
  packageId: string,
  truncated: boolean,
  coverageBbox: Bbox | null,
): GeoLibreLayer {
  const attribution =
    typeof layer.source?.attribution === "string" && layer.source.attribution.trim().length > 0
      ? layer.source.attribution.trim()
      : undefined;
  const {
    datasetId: _datasetId,
    geoarrow: _geoarrow,
    sourcePath: _sourcePath,
    connection: _connection,
    timeFilter: _timeFilter,
    embedFilter: _embedFilter,
    ...rest
  } = layer;
  return {
    ...rest,
    type: "geojson",
    source: {
      type: "geojson",
      ...(attribution ? { attribution } : {}),
    },
    geojson: filtered,
    metadata: sanitizePackagedMetadata(layer.metadata ?? {}, packageId, layer.type, {
      featureCount: filtered.features.length,
      ...(coverageBbox
        ? { offlinePackageBbox: [...coverageBbox] }
        : { offlinePackageNoOverlap: true }),
      ...(truncated ? { offlinePackageTruncated: true } : {}),
    }),
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const WEB_WMS_PROXY_PREFIX = "/__geolibre_wms_proxy?";

function unwrapWebWmsUrl(url: string): string {
  if (!url.startsWith("geolibre-web-wms://")) return url;
  try {
    const inner = new URL(url).searchParams.get("url");
    if (inner && (/^https?:\/\//i.test(inner) || inner.startsWith(WEB_WMS_PROXY_PREFIX))) {
      return inner;
    }
  } catch {
    // Fall through to protocol handler.
  }
  return url;
}

async function verifyDecodableImageBytes(
  data: ArrayBuffer | Uint8Array,
  contentType: string | null,
  errorCode: OfflinePackageErrorCode,
): Promise<void> {
  if (typeof createImageBitmap !== "function" || typeof Blob === "undefined") return;
  const mime = contentType?.split(";")[0]?.trim() || "image/png";
  const view =
    data instanceof Uint8Array
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(new Blob([copy], { type: mime }));
  } catch (err) {
    const detail =
      err instanceof Error && err.message ? err.message : "Image response could not be decoded.";
    throw new OfflinePackageError(errorCode, detail);
  } finally {
    bitmap?.close();
  }
}

async function imageBitmapToPngBuffer(bitmap: ImageBitmap): Promise<ArrayBuffer> {
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new OfflinePackageError("invalidWmsTile", "Canvas 2D context unavailable.");
      ctx.drawImage(bitmap, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      return await blob.arrayBuffer();
    }
    throw new OfflinePackageError("invalidWmsTile", "Cannot encode ImageBitmap tile offline.");
  } finally {
    bitmap.close();
  }
}

function safeTileRequestHeadersFor(url: string): Record<string, string> | undefined {
  // Never attach credential-bearing registered headers to remote plaintext HTTP
  // requests (CWE-319); permit HTTPS, same-origin relative proxy URLs, and loopback.
  if (url.startsWith("/")) return tileRequestHeadersFor(url);
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "127.0.0.1" &&
      parsed.hostname !== "[::1]"
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return tileRequestHeadersFor(url);
}

async function fetchSingleTileBytes(
  expandedUrl: string,
  options: {
    isWms: boolean;
    fetchImpl: typeof fetch;
    requestProtocolTileImpl: CreateOfflineDataPackageOptions["requestProtocolTileImpl"];
    storage?: OfflineDataPackageStorageBackend;
    signal: AbortSignal | undefined;
    timeoutMs: number;
    budget?: ByteBudget;
  },
): Promise<{ data: ArrayBuffer; contentType?: string; reserved: number } | null> {
  const { isWms, fetchImpl, requestProtocolTileImpl, storage, signal, timeoutMs, budget } = options;

  // Repackaging an existing offline-package tile layer reads typed storage
  // directly so absent tiles remain distinct from confirmed-empty tiles.
  if (expandedUrl.startsWith(`${OFFLINE_DATA_PACKAGE_PROTOCOL}://`)) {
    checkAborted(signal);
    const parsed = parseOfflineDataPackageTileUrl(expandedUrl);
    if (!parsed) {
      throw new OfflinePackageError(
        "tileMissingInSourcePackage",
        "Tile was missing from the source offline package.",
      );
    }
    const stored = storage
      ? await storage.getTile(parsed.packageId, parsed.layerId, parsed.z, parsed.x, parsed.y)
      : await getOfflineDataPackageTile(
          parsed.packageId,
          parsed.layerId,
          parsed.z,
          parsed.x,
          parsed.y,
        );
    checkAborted(signal);
    if (!stored) {
      throw new OfflinePackageError(
        "tileMissingInSourcePackage",
        "Tile was missing from the source offline package.",
      );
    }
    if (stored.empty || stored.data.byteLength === 0) return null;
    budget?.reserve(stored.data.byteLength);
    return { data: stored.data, contentType: stored.contentType, reserved: stored.data.byteLength };
  }

  const effectiveUrl = unwrapWebWmsUrl(expandedUrl);
  const validateWmsImage = isWms || expandedUrl.startsWith("geolibre-web-wms://");

  if (/^https?:\/\//i.test(effectiveUrl) || effectiveUrl.startsWith(WEB_WMS_PROXY_PREFIX)) {
    const requestHeaders = safeTileRequestHeadersFor(effectiveUrl);
    const cacheModes: readonly RequestCache[] = validateWmsImage
      ? ["no-cache", "reload"]
      : ["no-cache"];
    for (let attempt = 0; attempt < cacheModes.length; attempt += 1) {
      const req = createRequestSignal(signal, timeoutMs);
      try {
        const response = await fetchImpl(effectiveUrl, {
          signal: req.signal,
          cache: cacheModes[attempt],
          ...(requestHeaders ? { headers: requestHeaders } : {}),
        });
        if (response.status === 204) {
          cancelResponseBodySafe(response);
          return null;
        }
        if (!response.ok) {
          cancelResponseBodySafe(response);
          throw new Error(`HTTP ${response.status}`);
        }
        const { bytes, reserved } = await readResponseBytesBounded(response, budget);
        const data = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
        // HTTP 204 is confirmed empty; for non-WMS HTTP 200 empty tiles keep
        // confirmed-empty semantics, while empty HTTP 200 WMS responses enter
        // the invalid-image retry and failure path.
        if (data.byteLength === 0 && !validateWmsImage) {
          budget?.release(reserved);
          return null;
        }
        if (validateWmsImage) {
          let wmsError: OfflinePackageError | null = null;
          if (!looksLikeImageBytes(data)) {
            const detail = describeWmsTileFailure(data);
            wmsError = new OfflinePackageError(
              "invalidWmsTile",
              detail || "WMS response was not a valid image.",
            );
          } else {
            try {
              await verifyDecodableImageBytes(
                data,
                response.headers.get("content-type"),
                "invalidWmsTile",
              );
            } catch (err) {
              wmsError =
                err instanceof OfflinePackageError
                  ? err
                  : new OfflinePackageError("invalidWmsTile", "WMS response could not be decoded.");
            }
          }
          if (wmsError) {
            budget?.release(reserved);
            const canRetry = attempt === 0 && !isPermanentWmsException(data);
            if (canRetry) continue;
            throw wmsError;
          }
        }
        return {
          data,
          contentType: response.headers.get("content-type") ?? undefined,
          reserved,
        };
      } finally {
        req.cleanup();
      }
    }
  }

  const req = createRequestSignal(signal, timeoutMs);
  const reqSignal = req.signal ?? new AbortController().signal;
  try {
    if (reqSignal.aborted) throw createAbortError();
    if (requestProtocolTileImpl) {
      const result = await requestProtocolTileImpl(effectiveUrl, reqSignal);
      if (!result || result.byteLength === 0) return null;
      const buffer =
        result instanceof ArrayBuffer
          ? result
          : (result.buffer.slice(
              result.byteOffset,
              result.byteOffset + result.byteLength,
            ) as ArrayBuffer);
      budget?.reserve(buffer.byteLength);
      return { data: buffer, reserved: buffer.byteLength };
    }
    const { config } = await import("maplibre-gl");
    if (reqSignal.aborted) throw createAbortError();
    const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(effectiveUrl);
    const scheme = match?.[1]?.toLowerCase();
    const protocols =
      (
        config as {
          REGISTERED_PROTOCOLS?: Record<
            string,
            (
              params: { url: string; type?: string },
              abortController: AbortController,
            ) => Promise<{ data?: unknown }>
          >;
        }
      ).REGISTERED_PROTOCOLS ?? {};
    const handler = scheme ? protocols[scheme] : undefined;
    if (!handler) {
      throw new Error(`No MapLibre protocol handler registered for "${scheme ?? effectiveUrl}".`);
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(reqSignal.reason);
    if (reqSignal.aborted) {
      controller.abort(reqSignal.reason);
      throw createAbortError();
    }
    reqSignal.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await handler({ url: effectiveUrl, type: "image" }, controller);
      const rawResult = response?.data;
      if (!rawResult) return null;
      if (typeof ImageBitmap !== "undefined" && rawResult instanceof ImageBitmap) {
        const data = await imageBitmapToPngBuffer(rawResult);
        budget?.reserve(data.byteLength);
        return { data, contentType: "image/png", reserved: data.byteLength };
      }
      if (rawResult instanceof ArrayBuffer) {
        if (rawResult.byteLength === 0) return null;
        budget?.reserve(rawResult.byteLength);
        return { data: rawResult, reserved: rawResult.byteLength };
      }
      if (ArrayBuffer.isView(rawResult)) {
        if (rawResult.byteLength === 0) return null;
        const buffer = rawResult.buffer.slice(
          rawResult.byteOffset,
          rawResult.byteOffset + rawResult.byteLength,
        ) as ArrayBuffer;
        budget?.reserve(buffer.byteLength);
        return { data: buffer, reserved: buffer.byteLength };
      }
      throw new OfflinePackageError(
        "invalidWmsTile",
        "Protocol returned an unsupported tile payload.",
      );
    } finally {
      reqSignal.removeEventListener("abort", onAbort);
    }
  } finally {
    req.cleanup();
  }
}

function preserveReferencedGroups(
  allGroups: readonly LayerGroup[] | undefined,
  packagedLayers: readonly GeoLibreLayer[],
): LayerGroup[] {
  if (!allGroups || allGroups.length === 0) return [];
  const byId = new Map(allGroups.map((group) => [group.id, group]));
  const keptIds = new Set<string>();
  for (const layer of packagedLayers) {
    let current = layer.groupId;
    while (current && !keptIds.has(current)) {
      const group = byId.get(current);
      if (!group) break;
      keptIds.add(group.id);
      current = group.parentId;
    }
  }
  return allGroups.filter((group) => keptIds.has(group.id));
}

function estimateBboxFrameZoom(bbox: Bbox, minZoomBound?: number, maxZoomBound?: number): number {
  const [west, south, east, north] = bbox;
  const lngSpan = Math.max(1e-6, east - west);
  const latToMerc = (lat: number) => {
    const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
    const rad = (clamped * Math.PI) / 180;
    return Math.log(Math.tan(Math.PI / 4 + rad / 2)) / Math.PI;
  };
  const mercSpan = Math.max(1e-6, Math.abs(latToMerc(north) - latToMerc(south)));
  const zoomLng = Math.log2(360 / lngSpan);
  const zoomLat = Math.log2(2 / mercSpan);
  let zoom = Math.min(zoomLng, zoomLat);
  if (!Number.isFinite(zoom)) zoom = 2;
  zoom = Math.max(0, Math.min(20, Math.floor(zoom * 10) / 10));
  if (minZoomBound !== undefined && zoom < minZoomBound) zoom = minZoomBound;
  if (maxZoomBound !== undefined && zoom > maxZoomBound) zoom = maxZoomBound;
  return zoom;
}

function fitMapViewToBbox(
  bbox: Bbox,
  minZoomBound?: number,
  maxZoomBound?: number,
): GeoLibreProject["mapView"] {
  const [west, south, east, north] = bbox;
  const centerLng = (west + east) / 2;
  const centerLat = (south + north) / 2;
  return {
    center: [centerLng, centerLat],
    zoom: estimateBboxFrameZoom(bbox, minZoomBound, maxZoomBound),
    bearing: 0,
    pitch: 0,
  };
}

/**
 * Create an offline data package from selected supported project layers and an
 * ordered bounding box, storing the sanitized project and cached tiles in
 * managed local storage.
 */
export async function createOfflineDataPackage(
  options: CreateOfflineDataPackageOptions,
): Promise<CreateOfflineDataPackageResult> {
  const {
    project,
    packageName,
    defaultPackageName,
    defaultProjectName = "Untitled Project",
    selectedLayerIds,
    bbox,
    minZoom,
    maxZoom,
    maxBytes = MAX_OFFLINE_PACKAGE_BYTES,
    signal,
    onProgress,
    fetchImpl,
    requestProtocolTileImpl,
    storage,
    concurrency = DEFAULT_CONCURRENCY,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    now = () => new Date(),
  } = options;

  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const usingCustomFetch = fetchImpl !== undefined;

  checkAborted(signal);
  if (!isValidOrderedBbox(bbox)) {
    throw new OfflinePackageError(
      "invalidBbox",
      "Invalid coverage bounding box. Enter ordered coordinates with West < East and South < North.",
    );
  }

  const selectedSet = new Set(selectedLayerIds);
  const { supported, unsupported } = classifyProjectLayers(project.layers);
  const targets = supported.filter((entry) => selectedSet.has(entry.layer.id));
  if (targets.length === 0) {
    throw new OfflinePackageError(
      "noLayersSelected",
      "Select at least one supported layer to package.",
    );
  }

  const hasTileTargets = targets.some(
    (entry) => entry.kind === "raster-tiles" || entry.kind === "vector-tiles",
  );
  if (
    hasTileTargets &&
    (!Number.isInteger(minZoom) ||
      !Number.isInteger(maxZoom) ||
      minZoom < 0 ||
      maxZoom > 24 ||
      minZoom > maxZoom)
  ) {
    throw new OfflinePackageError(
      "invalidZoomRange",
      "Invalid tile zoom range. Enter integer zoom levels between 0 and 24 with Min <= Max.",
    );
  }

  const skippedLayers: OfflinePackageSkippedLayer[] = unsupported.map((entry) => ({
    id: entry.layer.id,
    name: entry.layer.name,
    type: entry.layer.type,
    reason: entry.reason,
  }));

  const packageId = `odpkg-${uuidv4()}`;
  const createdAt = now().toISOString();
  const effectiveProjectName = project.name || defaultProjectName;
  const trimmedName =
    (packageName ?? "").trim() || defaultPackageName?.trim() || `${effectiveProjectName} (Offline)`;

  interface PreparedTilePlan {
    entry: SupportedOfflineLayer;
    template: string;
    subdomains?: string[];
    scheme: ReturnType<typeof asTileScheme>;
    clampedRange: { minZoom: number; maxZoom: number };
    tiles: TileCoord[];
    vectorSourceLayers?: string[];
  }

  const tilePlans = new Map<string, PreparedTilePlan>();
  const failures: OfflinePackageLayerFailure[] = [];
  let plannedTileTotal = 0;

  onProgress?.({
    phase: "preparing",
    currentLayerName: targets[0]?.layer.name ?? "",
    completedLayers: 0,
    totalLayers: targets.length,
    completedTiles: 0,
    totalTiles: 0,
    failedTiles: 0,
  });

  const budget = createByteBudget(maxBytes);

  for (const entry of targets) {
    checkAborted(signal);
    if (entry.kind !== "raster-tiles" && entry.kind !== "vector-tiles") continue;

    let templates = entry.tileTemplates ?? [];
    let srcMin = entry.minzoom;
    let srcMax = entry.maxzoom;
    // Keep explicit source scheme ahead of TileJSON, matching MapLibre and
    // offline-tiles.ts: only fall back to TileJSON when source.scheme was omitted.
    let scheme = entry.scheme;
    let vectorSourceLayers: string[] | undefined;
    let zoomBoundsValid = true;

    if (entry.kind === "vector-tiles" && entry.tileJsonUrl) {
      try {
        const tilejson = (await fetchJson(
          entry.tileJsonUrl,
          effectiveFetch,
          signal,
          timeoutMs,
          budget,
          safeTileRequestHeadersFor(entry.tileJsonUrl),
        )) as {
          tiles?: string[];
          minzoom?: unknown;
          maxzoom?: unknown;
          scheme?: string;
          vector_layers?: Array<{ id?: string }>;
        };
        if (templates.length === 0 && Array.isArray(tilejson.tiles)) {
          templates = tilejson.tiles
            .filter((t): t is string => isRemoteTileJsonTemplate(t))
            .map((t) => t.trim());
        }
        const tjBounds = normalizeSourceZoomBounds(tilejson.minzoom, tilejson.maxzoom);
        if (!tjBounds.valid) {
          zoomBoundsValid = false;
        } else {
          if (srcMin === undefined) srcMin = tjBounds.minzoom;
          if (srcMax === undefined) srcMax = tjBounds.maxzoom;
          if (srcMin !== undefined && srcMax !== undefined && srcMin > srcMax) {
            zoomBoundsValid = false;
          }
        }
        if (scheme === undefined && (tilejson.scheme === "tms" || tilejson.scheme === "xyz")) {
          scheme = asTileScheme(tilejson.scheme);
        }
        if (Array.isArray(tilejson.vector_layers)) {
          const ids = tilejson.vector_layers
            .map((vl) => vl?.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
          if (ids.length > 0) vectorSourceLayers = ids;
        }
      } catch (error) {
        if (signal?.aborted) throw createAbortError();
        if (error instanceof OfflinePackageError && error.code === "exceedsByteCap") {
          throw error;
        }
        if (templates.length === 0) {
          failures.push({
            layerId: entry.layer.id,
            layerName: entry.layer.name,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }
    }

    if (!zoomBoundsValid) {
      failures.push({
        layerId: entry.layer.id,
        layerName: entry.layer.name,
        code: "invalidSourceZoomRange",
        message: "Layer declares invalid or inverted zoom bounds.",
      });
      continue;
    }

    if (templates.length === 0) {
      failures.push({
        layerId: entry.layer.id,
        layerName: entry.layer.name,
        code: "noTileTemplate",
        message: "No tile URL template was available for this layer.",
      });
      continue;
    }

    const resolvedScheme = scheme ?? "xyz";
    let templateValid = true;
    try {
      expandOfflineTileUrl(templates[0], { z: 0, x: 0, y: 0 }, entry.subdomains, resolvedScheme);
    } catch {
      templateValid = false;
    }
    if (!templateValid) {
      failures.push({
        layerId: entry.layer.id,
        layerName: entry.layer.name,
        code: "invalidTileTemplate",
        message: "Tile URL template mixes incompatible row placeholders.",
      });
      continue;
    }

    const clampedRange = clampZoomRange(minZoom, maxZoom, srcMin, srcMax);
    if (!clampedRange) {
      failures.push({
        layerId: entry.layer.id,
        layerName: entry.layer.name,
        code: "zoomRangeNoOverlap",
        message: "Selected zoom range does not overlap this layer's available zoom levels.",
      });
      continue;
    }

    const layerTileCount = countTiles(bbox, clampedRange.minZoom, clampedRange.maxZoom);
    if (plannedTileTotal + layerTileCount > MAX_OFFLINE_PACKAGE_TILES) {
      throw new OfflinePackageError(
        "exceedsTileCap",
        `Offline package exceeds the ${MAX_OFFLINE_PACKAGE_TILES.toLocaleString()} tile limit. Reduce the area or maximum zoom level.`,
        { max: MAX_OFFLINE_PACKAGE_TILES.toLocaleString() },
      );
    }
    const tiles = [...enumerateTiles(bbox, clampedRange.minZoom, clampedRange.maxZoom)];
    plannedTileTotal += tiles.length;

    tilePlans.set(entry.layer.id, {
      entry,
      template: templates[0],
      subdomains: entry.subdomains,
      scheme: resolvedScheme,
      clampedRange,
      tiles,
      vectorSourceLayers,
    });
  }

  const packagedLayers: GeoLibreLayer[] = [];
  const layerRecords: OfflinePackageLayerRecord[] = [];
  const truncatedLayers: OfflinePackageTruncatedLayerInfo[] = [];
  const storedTiles: OfflinePackageTileEntry[] = [];
  let completedLayers = 0;
  let completedTiles = 0;
  let totalFailedTiles = 0;
  let minPackagedTileZoom: number | undefined;
  let maxPackagedTileZoom: number | undefined;

  const assertWithinByteBudget = (additionalBytes: number) => {
    budget.reserve(additionalBytes);
  };

  for (const entry of targets) {
    checkAborted(signal);
    const { layer, kind } = entry;
    onProgress?.({
      phase: "packaging",
      currentLayerName: layer.name,
      completedLayers,
      totalLayers: targets.length,
      completedTiles,
      totalTiles: plannedTileTotal,
      failedTiles: totalFailedTiles,
    });

    if (kind === "inline-vector" || kind === "remote-geojson" || kind === "feature-service") {
      let preReservedBytes = 0;
      try {
        let collection: FeatureCollection;
        let alreadyFilteredAndStripped = false;
        // Preserve prior truncation markers when repackaging a layer that came
        // from an earlier truncated offline package.
        let layerTruncated = layer.metadata?.offlinePackageTruncated === true;
        const loaded = materializeLayerGeoJson(layer, { cache: true });
        if (kind === "inline-vector") {
          if (!loaded) {
            throw new OfflinePackageError(
              "featuresNotLoaded",
              "Layer features are not loaded in memory.",
            );
          }
          collection = loaded;
        } else if (kind === "remote-geojson") {
          const url = remoteGeoJsonUrl(layer, null);
          if (!url) {
            throw new OfflinePackageError("missingRemoteGeoJsonUrl", "Missing remote GeoJSON URL.");
          }
          const payload = await fetchJson(url, effectiveFetch, signal, timeoutMs, budget);
          collection = parseGeoJsonPayload(payload);
        } else {
          // feature-service
          if (
            entry.featureServiceKind === "arcgis" &&
            (layer.metadata?.viewportLoading === true || !loaded)
          ) {
            const res = await fetchArcGisFeaturesForBbox(
              layer,
              bbox,
              effectiveFetch,
              signal,
              timeoutMs,
              budget,
            );
            collection = res.collection;
            layerTruncated = res.truncated;
            preReservedBytes = res.reservedBytes;
            alreadyFilteredAndStripped = true;
          } else if (
            entry.featureServiceKind === "ogc-features" &&
            (layer.metadata?.truncated === true || !loaded)
          ) {
            const res = await fetchOgcFeaturesForBbox(
              layer,
              bbox,
              effectiveFetch,
              signal,
              timeoutMs,
              budget,
            );
            collection = res.collection;
            layerTruncated = res.truncated;
            preReservedBytes = res.reservedBytes;
            alreadyFilteredAndStripped = true;
          } else if (entry.featureServiceKind === "wfs" && !loaded) {
            const url = String(layer.source.url);
            collection = await fetchWfsFeatures(
              url,
              effectiveFetch,
              usingCustomFetch,
              signal,
              timeoutMs,
              budget,
            );
          } else if (loaded) {
            collection = loaded;
          } else {
            throw new OfflinePackageError(
              "featureServiceUnavailable",
              "Feature service source could not be fetched.",
            );
          }
        }

        // If repackaging an already-packaged vector layer with a larger bbox
        // than its previously acquired footprint, explicitly mark truncation
        // and preserve the real acquired footprint (or null when disjoint)
        // rather than claiming an unacquired area was downloaded.
        let effectiveLayerBbox: Bbox | null = [...bbox] as Bbox;
        if (kind === "inline-vector" && isValidOrderedBbox(layer.metadata?.offlinePackageBbox)) {
          const sourceBbox = layer.metadata.offlinePackageBbox;
          const expandedBeyondSource =
            bbox[0] < sourceBbox[0] ||
            bbox[1] < sourceBbox[1] ||
            bbox[2] > sourceBbox[2] ||
            bbox[3] > sourceBbox[3];
          if (expandedBeyondSource) {
            layerTruncated = true;
            const iw = Math.max(bbox[0], sourceBbox[0]);
            const is_ = Math.max(bbox[1], sourceBbox[1]);
            const ie = Math.min(bbox[2], sourceBbox[2]);
            const in_ = Math.min(bbox[3], sourceBbox[3]);
            effectiveLayerBbox = iw < ie && is_ < in_ ? [iw, is_, ie, in_] : null;
          }
        }

        const filtered = alreadyFilteredAndStripped
          ? collection
          : stripExcludedFields(
              filterFeatureCollectionToBbox(collection, bbox),
              layer.fieldVisibility,
            );
        const bytes = utf8ByteLength(JSON.stringify(filtered));
        // Transfer any page-level budget reservation into the finished layer
        // without double-charging.
        const deltaBytes = bytes - preReservedBytes;
        if (deltaBytes > 0) {
          assertWithinByteBudget(deltaBytes);
        } else if (deltaBytes < 0) {
          budget.release(-deltaBytes);
        }
        preReservedBytes = 0;
        const packaged = buildPackagedVectorLayer(
          layer,
          filtered,
          packageId,
          layerTruncated,
          effectiveLayerBbox,
        );
        packagedLayers.push(packaged);
        if (layerTruncated) {
          truncatedLayers.push({
            id: layer.id,
            name: layer.name,
            featureCount: filtered.features.length,
          });
        }
        layerRecords.push({
          id: layer.id,
          name: layer.name,
          type: layer.type,
          kind,
          tileCount: 0,
          failedTileCount: 0,
          featureCount: filtered.features.length,
          bytes,
          ...(layerTruncated ? { truncated: true } : {}),
        });
      } catch (error) {
        if (preReservedBytes > 0) {
          budget.release(preReservedBytes);
        }
        if (signal?.aborted) throw createAbortError();
        if (error instanceof OfflinePackageError && error.code === "exceedsByteCap") {
          throw error;
        }
        failures.push({
          layerId: layer.id,
          layerName: layer.name,
          ...(error instanceof OfflinePackageError ? { code: error.code } : {}),
          message: error instanceof Error ? error.message : String(error),
        });
      }
      completedLayers += 1;
      continue;
    }

    if (kind === "image-overlay") {
      try {
        const rawUrl = typeof layer.source?.url === "string" ? layer.source.url.trim() : "";
        let dataUrl = rawUrl;
        if (!rawUrl.startsWith("data:")) {
          const req = createRequestSignal(signal, timeoutMs);
          try {
            const response = await effectiveFetch(rawUrl, {
              signal: req.signal,
              cache: "no-cache",
            });
            if (!response.ok) {
              cancelResponseBodySafe(response);
              throw new Error(`HTTP ${response.status} ${response.statusText || "error"}`);
            }
            const { bytes, reserved } = await readResponseBytesBounded(response, budget);
            try {
              const contentType = response.headers.get("content-type");
              const mime = contentType?.split(";")[0]?.trim() || "image/png";
              if (!looksLikeImageBytes(bytes)) {
                throw new OfflinePackageError(
                  "invalidImageOverlay",
                  "Remote image overlay response was not a valid image.",
                );
              }
              await verifyDecodableImageBytes(bytes, contentType, "invalidImageOverlay");
              dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
            } finally {
              budget.release(reserved);
            }
          } finally {
            req.cleanup();
          }
        }
        const imageBytes = utf8ByteLength(dataUrl);
        assertWithinByteBudget(imageBytes);
        const { sourcePath: _sp, connection: _conn, ...rest } = layer;
        const packaged: GeoLibreLayer = {
          ...rest,
          type: "image",
          source: {
            type: "image",
            url: dataUrl,
            coordinates: layer.source.coordinates,
          },
          metadata: sanitizePackagedMetadata(layer.metadata ?? {}, packageId, layer.type),
        };
        packagedLayers.push(packaged);
        layerRecords.push({
          id: layer.id,
          name: layer.name,
          type: layer.type,
          kind,
          tileCount: 0,
          failedTileCount: 0,
          featureCount: null,
          bytes: imageBytes,
        });
      } catch (error) {
        if (signal?.aborted) throw createAbortError();
        if (error instanceof OfflinePackageError && error.code === "exceedsByteCap") {
          throw error;
        }
        failures.push({
          layerId: layer.id,
          layerName: layer.name,
          ...(error instanceof OfflinePackageError ? { code: error.code } : {}),
          message: error instanceof Error ? error.message : String(error),
        });
      }
      completedLayers += 1;
      continue;
    }

    // raster-tiles or vector-tiles
    const tilePlan = tilePlans.get(layer.id);
    if (!tilePlan) {
      completedLayers += 1;
      continue;
    }

    let cursor = 0;
    let layerTileBytes = 0;
    let layerSucceededTiles = 0;
    let layerFailedTiles = 0;
    let firstLayerTileError: string | null = null;
    let firstLayerTileErrorCode: OfflinePackageErrorCode | undefined;
    let budgetError: OfflinePackageError | null = null;
    const layerStoredTiles: OfflinePackageTileEntry[] = [];
    const isWmsLayer = layer.type === "wms";

    const worker = async (): Promise<void> => {
      while (cursor < tilePlan.tiles.length) {
        if (signal?.aborted || budgetError) return;
        const tile = tilePlan.tiles[cursor++];
        const expandedUrl = expandOfflineTileUrl(
          tilePlan.template,
          tile,
          tilePlan.subdomains,
          tilePlan.scheme,
        );
        try {
          const fetched = await fetchSingleTileBytes(expandedUrl, {
            isWms: isWmsLayer,
            fetchImpl: effectiveFetch,
            requestProtocolTileImpl,
            storage,
            signal,
            timeoutMs,
            budget,
          });
          if (signal?.aborted || budgetError) {
            if (fetched) budget.release(fetched.reserved);
            return;
          }
          if (fetched) {
            layerSucceededTiles += 1;
            layerTileBytes += fetched.data.byteLength;
            layerStoredTiles.push({
              key: offlinePackageTileKey(packageId, layer.id, tile.z, tile.x, tile.y),
              packageId,
              layerId: layer.id,
              z: tile.z,
              x: tile.x,
              y: tile.y,
              data: fetched.data,
              contentType: fetched.contentType,
              bytes: fetched.data.byteLength,
            });
          } else {
            // HTTP 204 or confirmed empty tile inside coverage: store a zero-byte
            // marker so the offline protocol distinguishes it from an unstored
            // out-of-coverage tile.
            layerSucceededTiles += 1;
            layerStoredTiles.push({
              key: offlinePackageTileKey(packageId, layer.id, tile.z, tile.x, tile.y),
              packageId,
              layerId: layer.id,
              z: tile.z,
              x: tile.x,
              y: tile.y,
              data: new ArrayBuffer(0),
              bytes: 0,
              empty: true,
            });
          }
        } catch (error) {
          if (signal?.aborted || budgetError) return;
          if (error instanceof OfflinePackageError && error.code === "exceedsByteCap") {
            budgetError = error;
            return;
          }
          layerFailedTiles += 1;
          totalFailedTiles += 1;
          if (!firstLayerTileError) {
            firstLayerTileError = error instanceof Error ? error.message : String(error);
            if (error instanceof OfflinePackageError) {
              firstLayerTileErrorCode = error.code;
            }
          }
        } finally {
          if (!signal?.aborted && !budgetError) {
            completedTiles += 1;
            onProgress?.({
              phase: "packaging",
              currentLayerName: layer.name,
              completedLayers,
              totalLayers: targets.length,
              completedTiles,
              totalTiles: plannedTileTotal,
              failedTiles: totalFailedTiles,
            });
          }
        }
      }
    };

    const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), tilePlan.tiles.length);
    await Promise.all(Array.from({ length: workerCount }, worker));
    checkAborted(signal);
    if (budgetError) throw budgetError;

    if (layerFailedTiles > 0) {
      failures.push({
        layerId: layer.id,
        layerName: layer.name,
        ...(firstLayerTileErrorCode
          ? { code: firstLayerTileErrorCode }
          : firstLayerTileError
            ? {}
            : { code: "someTilesFailed" }),
        message: firstLayerTileError ?? "Some tiles failed to download.",
        failedTileCount: layerFailedTiles,
        totalTileCount: tilePlan.tiles.length,
      });
    }

    if (layerSucceededTiles === 0 && tilePlan.tiles.length > 0) {
      completedLayers += 1;
      continue;
    }

    storedTiles.push(...layerStoredTiles);
    minPackagedTileZoom =
      minPackagedTileZoom === undefined
        ? tilePlan.clampedRange.minZoom
        : Math.min(minPackagedTileZoom, tilePlan.clampedRange.minZoom);
    maxPackagedTileZoom =
      maxPackagedTileZoom === undefined
        ? tilePlan.clampedRange.maxZoom
        : Math.max(maxPackagedTileZoom, tilePlan.clampedRange.maxZoom);

    const attribution =
      typeof layer.source?.attribution === "string" && layer.source.attribution.trim().length > 0
        ? layer.source.attribution.trim()
        : undefined;
    const tileUrlTemplate = offlineDataPackageTileUrl(packageId, layer.id);
    const { sourcePath: _sp, connection: _conn, ...rest } = layer;

    if (kind === "raster-tiles") {
      const tileSize =
        typeof layer.source?.tileSize === "number" && layer.source.tileSize > 0
          ? layer.source.tileSize
          : 256;
      packagedLayers.push({
        ...rest,
        type: "raster",
        source: {
          type: "raster",
          tiles: [tileUrlTemplate],
          tileSize,
          bounds: [...bbox],
          minzoom: tilePlan.clampedRange.minZoom,
          maxzoom: tilePlan.clampedRange.maxZoom,
          ...(attribution ? { attribution } : {}),
        },
        metadata: sanitizePackagedMetadata(layer.metadata ?? {}, packageId, layer.type, {
          packagedTileCount: layerStoredTiles.length,
        }),
      });
    } else {
      const existingVectorLayers = Array.isArray(layer.metadata?.vectorTileLayers)
        ? layer.metadata.vectorTileLayers
        : tilePlan.vectorSourceLayers;
      packagedLayers.push({
        ...rest,
        type: "vector-tiles",
        source: {
          type: "vector",
          tiles: [tileUrlTemplate],
          bounds: [...bbox],
          minzoom: tilePlan.clampedRange.minZoom,
          maxzoom: tilePlan.clampedRange.maxZoom,
          ...(attribution ? { attribution } : {}),
        },
        metadata: sanitizePackagedMetadata(layer.metadata ?? {}, packageId, layer.type, {
          packagedTileCount: layerStoredTiles.length,
          ...(existingVectorLayers ? { vectorTileLayers: existingVectorLayers } : {}),
        }),
      });
    }

    layerRecords.push({
      id: layer.id,
      name: layer.name,
      type: layer.type,
      kind: kind as OfflinePackageSourceKind,
      tileCount: layerStoredTiles.length,
      failedTileCount: layerFailedTiles,
      featureCount: null,
      bytes: layerTileBytes,
      clampedZoomRange: tilePlan.clampedRange,
    });
    completedLayers += 1;
  }

  checkAborted(signal);

  if (packagedLayers.length === 0) {
    const firstFailure = failures[0];
    if (firstFailure?.code) {
      throw new OfflinePackageError(firstFailure.code, firstFailure.message, undefined, failures);
    }
    const firstReason = firstFailure?.message ?? "No layers could be packaged.";
    throw new OfflinePackageError(
      "noLayersPackaged",
      `Could not create offline package: ${firstReason}`,
      { reason: firstReason },
      failures,
    );
  }

  const packagedLayerIds = new Set(packagedLayers.map((layer) => layer.id));
  // Persist only application-owned error codes (never raw provider diagnostic
  // text or URLs) in durable package summary and coverage metadata.
  const failedLayers: OfflinePackageFailedLayerSummary[] = failures
    .filter((failure) => !packagedLayerIds.has(failure.layerId))
    .map((failure) => ({
      id: failure.layerId,
      name: failure.layerName,
      code: failure.code ?? "layerPackageFailed",
    }));

  const coverageMetadata: OfflinePackageCoverageMetadata = {
    packageId,
    name: trimmedName,
    bbox: [...bbox] as Bbox,
    createdAt,
    ...(minPackagedTileZoom !== undefined ? { minZoom: minPackagedTileZoom } : {}),
    ...(maxPackagedTileZoom !== undefined ? { maxZoom: maxPackagedTileZoom } : {}),
    layerIds: packagedLayers.map((layer) => layer.id),
    ...(truncatedLayers.length > 0 ? { truncatedLayers } : {}),
    ...(failedLayers.length > 0 ? { failedLayers } : {}),
  };

  const keptGroups = preserveReferencedGroups(project.layerGroups, packagedLayers);
  const hasPackagedProtocolTiles = packagedLayers.some(
    (layer) => layer.type === "raster" || layer.type === "vector-tiles",
  );
  // Redact any URL credentials in overviewMap.basemapStyleUrl as well so
  // saved packages never retain overview basemap tokens.
  let overviewCredentialRedacted = 0;
  let sanitizedOverviewMap = project.overviewMap;
  if (
    sanitizedOverviewMap &&
    typeof sanitizedOverviewMap.basemapStyleUrl === "string" &&
    sanitizedOverviewMap.basemapStyleUrl
  ) {
    const redactedOverviewUrl = redactUrlCredentials(sanitizedOverviewMap.basemapStyleUrl);
    if (redactedOverviewUrl !== sanitizedOverviewMap.basemapStyleUrl) {
      overviewCredentialRedacted = 1;
      sanitizedOverviewMap = {
        ...sanitizedOverviewMap,
        basemapStyleUrl: redactedOverviewUrl,
      };
    }
  }
  const assembledProject: GeoLibreProject = {
    ...project,
    name: trimmedName,
    // Managed `geolibre-offline-pkg://` tiles require MapLibre's custom protocol
    // handler; route packaged tile projects to MapLibre so reopening works even
    // when created from a Mapbox workspace.
    ...(hasPackagedProtocolTiles ? { primaryRenderer: "maplibre" as const } : {}),
    ...(sanitizedOverviewMap !== undefined ? { overviewMap: sanitizedOverviewMap } : {}),
    mapView: fitMapViewToBbox(bbox, minPackagedTileZoom, maxPackagedTileZoom),
    layers: packagedLayers,
    layerGroups: keptGroups,
    selectedLayerId:
      project.selectedLayerId && packagedLayers.some((l) => l.id === project.selectedLayerId)
        ? project.selectedLayerId
        : (packagedLayers[0]?.id ?? null),
    metadata: {
      ...(project.metadata ?? {}),
      offlinePackage: coverageMetadata,
    },
  };

  // Strip every credential, API key, token, password, and auth header across
  // the entire project snapshot before saving to local storage. Also count any
  // credentials removed when rewriting selected layer sources for offline use.
  const sourceRedaction = redactProjectCredentials({
    ...project,
    layers: targets.map((target) => target.layer),
  });
  const redaction = redactProjectCredentials(assembledProject);
  const sanitizedProject = redaction.project;
  const totalCredentialsRedacted =
    Math.max(redaction.redactedCount, sourceRedaction.redactedCount) + overviewCredentialRedacted;
  const projectJson = serializeProject(sanitizedProject);
  const projectBytes = utf8ByteLength(projectJson);
  const tileBytes = storedTiles.reduce((sum, tile) => sum + tile.bytes, 0);
  if (maxBytes > 0 && projectBytes + tileBytes > maxBytes) {
    throw new OfflinePackageError(
      "exceedsByteCap",
      `Offline package exceeds the ${formatBytes(maxBytes)} size limit. Reduce the area, zoom range, or selected layers.`,
      { max: formatBytes(maxBytes) },
    );
  }

  const summary: OfflineDataPackageSummary = {
    id: packageId,
    name: trimmedName,
    projectName: effectiveProjectName,
    createdAt,
    bbox: [...bbox] as Bbox,
    areaKm2: computeBboxAreaKm2(bbox),
    ...(minPackagedTileZoom !== undefined ? { minZoom: minPackagedTileZoom } : {}),
    ...(maxPackagedTileZoom !== undefined ? { maxZoom: maxPackagedTileZoom } : {}),
    layerCount: packagedLayers.length,
    layers: layerRecords,
    skippedLayers,
    ...(failedLayers.length > 0 ? { failedLayers } : {}),
    totalBytes: projectBytes + tileBytes,
    totalTiles: storedTiles.length,
    failedTileCount: totalFailedTiles,
    ...(truncatedLayers.length > 0 ? { truncatedLayerCount: truncatedLayers.length } : {}),
    credentialsRedactedCount: totalCredentialsRedacted,
  };

  onProgress?.({
    phase: "saving",
    currentLayerName: trimmedName,
    completedLayers: targets.length,
    totalLayers: targets.length,
    completedTiles,
    totalTiles: plannedTileTotal,
    failedTiles: totalFailedTiles,
  });
  checkAborted(signal);

  if (storage) {
    await storage.savePackage(summary, projectJson, storedTiles, signal);
  } else {
    await saveOfflineDataPackage(summary, projectJson, storedTiles, signal);
  }

  return {
    summary,
    project: sanitizedProject,
    skippedLayers,
    failures,
    truncatedLayers,
    credentialsRedactedCount: totalCredentialsRedacted,
  };
}

/**
 * Offline Data Package builder (issue #4173).
 *
 * Fetches, filters, bundles, and sanitizes selected supported project data
 * layers for a user-defined geographic area, persisting the result into
 * managed local IndexedDB storage without storing credentials.
 */

import {
  asTileScheme,
  materializeLayerGeoJson,
  redactProjectCredentials,
  remoteGeoJsonUrl,
  serializeProject,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
} from "@geolibre/core";
import type { Feature, FeatureCollection } from "geojson";
import { v4 as uuidv4 } from "uuid";
import {
  classifyProjectLayers,
  computeBboxAreaKm2,
  expandOfflineTileUrl,
  filterFeatureCollectionToBbox,
  MAX_OFFLINE_PACKAGE_TILES,
  utf8ByteLength,
  type OfflinePackageSourceKind,
  type SupportedOfflineLayer,
} from "./offline-data-package-planner";
import {
  offlineDataPackageTileUrl,
  offlinePackageTileKey,
  saveOfflineDataPackage,
  type OfflineDataPackageStorageBackend,
  type OfflineDataPackageSummary,
  type OfflinePackageLayerRecord,
  type OfflinePackageSkippedLayer,
  type OfflinePackageTileEntry,
} from "./offline-data-package-store";
import type { OfflinePackageCoverageMetadata } from "./offline-package-coverage";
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
  | "noTileTemplate"
  | "zoomRangeNoOverlap"
  | "exceedsTileCap"
  | "featuresNotLoaded"
  | "missingRemoteGeoJsonUrl"
  | "featureServiceUnavailable"
  | "invalidGeoJson"
  | "invalidFeatureCollection"
  | "arcgisQueryFailed"
  | "someTilesFailed"
  | "noLayersPackaged";

/**
 * Structured error thrown by the offline packager so UI callers can translate
 * every user-visible message through i18next while headless callers still get
 * a descriptive fallback `message`.
 */
export class OfflinePackageError extends Error {
  readonly code: OfflinePackageErrorCode;
  readonly params?: Record<string, string | number>;

  constructor(
    code: OfflinePackageErrorCode,
    fallbackMessage: string,
    params?: Record<string, string | number>,
  ) {
    super(fallbackMessage);
    this.name = "OfflinePackageError";
    this.code = code;
    this.params = params;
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
  /** Localized fallback project name when `project.name` is empty. */
  defaultProjectName?: string;
  selectedLayerIds: readonly string[];
  bbox: Bbox;
  minZoom: number;
  maxZoom: number;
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

function parseGeoJsonPayload(raw: unknown): FeatureCollection {
  if (!raw || typeof raw !== "object") {
    throw new OfflinePackageError("invalidGeoJson", "Response was not valid GeoJSON.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
    return {
      type: "FeatureCollection",
      features: obj.features as Feature[],
    };
  }
  if (obj.type === "Feature" && "geometry" in obj) {
    return {
      type: "FeatureCollection",
      features: [obj as unknown as Feature],
    };
  }
  throw new OfflinePackageError(
    "invalidFeatureCollection",
    "Response was not a GeoJSON FeatureCollection.",
  );
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const req = createRequestSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: req.signal,
      cache: "no-cache",
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText || "error"}`);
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
  if (offset > 0) parsed.searchParams.set("resultOffset", String(offset));
  return parsed.toString();
}

async function fetchArcGisFeaturesForBbox(
  layer: GeoLibreLayer,
  bbox: Bbox,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<FeatureCollection> {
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
  for (let page = 0; page < MAX_FEATURE_SERVICE_PAGES; page += 1) {
    checkAborted(signal);
    const url = buildArcGisBboxQueryUrl(queryUrl, bbox, offset, pageSize);
    const payload = (await fetchJson(url, fetchImpl, signal, timeoutMs)) as Record<string, unknown>;
    if (payload && typeof payload === "object" && "error" in payload && payload.error) {
      const errObj = payload.error as { message?: string };
      if (errObj.message) throw new Error(errObj.message);
      throw new OfflinePackageError("arcgisQueryFailed", "ArcGIS feature query returned an error.");
    }
    const collection = parseGeoJsonPayload(payload);
    features.push(...collection.features);
    const exceeded =
      payload.exceededTransferLimit === true ||
      (typeof payload.properties === "object" &&
        payload.properties !== null &&
        (payload.properties as Record<string, unknown>).exceededTransferLimit === true);
    if (!exceeded || collection.features.length === 0 || features.length >= maxFeatures) {
      break;
    }
    offset += collection.features.length;
  }
  return {
    type: "FeatureCollection",
    features: features.slice(0, maxFeatures),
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

async function fetchOgcFeaturesForBbox(
  layer: GeoLibreLayer,
  bbox: Bbox,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<FeatureCollection> {
  const maxFeatures =
    typeof layer.source.maxFeatures === "number" && layer.source.maxFeatures > 0
      ? layer.source.maxFeatures
      : MAX_FEATURE_SERVICE_PAGES * DEFAULT_FEATURE_PAGE_SIZE;
  const features: Feature[] = [];
  let nextUrl: string | null = buildOgcFeaturesBboxUrl(layer, bbox);
  for (let page = 0; page < MAX_FEATURE_SERVICE_PAGES && nextUrl; page += 1) {
    checkAborted(signal);
    const payload = (await fetchJson(nextUrl, fetchImpl, signal, timeoutMs)) as Record<
      string,
      unknown
    >;
    const collection = parseGeoJsonPayload(payload);
    features.push(...collection.features);
    if (features.length >= maxFeatures) break;
    nextUrl = null;
    if (Array.isArray(payload.links)) {
      const nextLink = payload.links.find(
        (link): link is { rel?: string; href?: string } =>
          typeof link === "object" &&
          link !== null &&
          (link as { rel?: unknown }).rel === "next" &&
          typeof (link as { href?: unknown }).href === "string",
      );
      if (nextLink?.href) nextUrl = nextLink.href;
    }
  }
  return {
    type: "FeatureCollection",
    features: features.slice(0, maxFeatures),
  };
}

function sanitizePackagedMetadata(
  metadata: Record<string, unknown>,
  packageId: string,
  originalLayerType: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...metadata };
  delete next.viewportLoading;
  delete next.arcgisEditBaseline;
  delete next.arcgisEditInfo;
  delete next.localFileReloadable;
  delete next.service;
  delete next.originalUrl;
  delete next.resolvedUrl;
  delete next.tilejsonUrl;
  delete next.requestHeaders;
  delete next.headers;
  delete next.token;
  delete next.apiKey;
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

function unwrapWebWmsUrl(url: string): string {
  if (!url.startsWith("geolibre-web-wms://")) return url;
  try {
    const inner = new URL(url).searchParams.get("url");
    if (inner && /^https?:\/\//i.test(inner)) return inner;
  } catch {
    // Fall through to protocol handler.
  }
  return url;
}

async function fetchSingleTileBytes(
  expandedUrl: string,
  fetchImpl: typeof fetch,
  requestProtocolTileImpl: CreateOfflineDataPackageOptions["requestProtocolTileImpl"],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ data: ArrayBuffer; contentType?: string } | null> {
  const effectiveUrl = unwrapWebWmsUrl(expandedUrl);
  if (/^https?:\/\//i.test(effectiveUrl)) {
    const req = createRequestSignal(signal, timeoutMs);
    try {
      const response = await fetchImpl(effectiveUrl, {
        signal: req.signal,
        cache: "no-cache",
      });
      if (response.status === 204) return null;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.arrayBuffer();
      if (data.byteLength === 0) return null;
      return {
        data,
        contentType: response.headers.get("content-type") ?? undefined,
      };
    } finally {
      req.cleanup();
    }
  }

  const req = createRequestSignal(signal, timeoutMs);
  const reqSignal = req.signal ?? new AbortController().signal;
  try {
    if (requestProtocolTileImpl) {
      const result = await requestProtocolTileImpl(effectiveUrl, reqSignal);
      if (!result || result.byteLength === 0) return null;
      const buffer =
        result instanceof ArrayBuffer
          ? result
          : result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength);
      return { data: buffer as ArrayBuffer };
    }
    const { config } = await import("maplibre-gl");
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
    const onAbort = () => controller.abort();
    reqSignal.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await handler({ url: effectiveUrl, type: "image" }, controller);
      const result = response?.data as ArrayBuffer | Uint8Array | null | undefined;
      if (!result || result.byteLength === 0) return null;
      const buffer =
        result instanceof ArrayBuffer
          ? result
          : result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength);
      return { data: buffer as ArrayBuffer };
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

function fitMapViewToBbox(bbox: Bbox, baseZoom: number): GeoLibreProject["mapView"] {
  const [west, south, east, north] = bbox;
  const centerLng = west <= east ? (west + east) / 2 : west;
  const centerLat = (south + north) / 2;
  return {
    center: [centerLng, centerLat],
    zoom: baseZoom,
    bearing: 0,
    pitch: 0,
  };
}

/**
 * Create an offline data package from selected supported project layers and a
 * bounding box, storing the sanitized project and cached tiles in managed
 * local storage.
 */
export async function createOfflineDataPackage(
  options: CreateOfflineDataPackageOptions,
): Promise<CreateOfflineDataPackageResult> {
  const {
    project,
    packageName,
    defaultProjectName = "Untitled Project",
    selectedLayerIds,
    bbox,
    minZoom,
    maxZoom,
    signal,
    onProgress,
    fetchImpl = globalThis.fetch,
    requestProtocolTileImpl,
    storage,
    concurrency = DEFAULT_CONCURRENCY,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    now = () => new Date(),
  } = options;

  checkAborted(signal);
  const selectedSet = new Set(selectedLayerIds);
  const { supported, unsupported } = classifyProjectLayers(project.layers);
  const targets = supported.filter((entry) => selectedSet.has(entry.layer.id));
  if (targets.length === 0) {
    throw new OfflinePackageError(
      "noLayersSelected",
      "Select at least one supported layer to package.",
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
  const trimmedName = packageName.trim() || `${effectiveProjectName} (Offline)`;

  // Resolve TileJSON metadata up front for vector-tile layers so the total tile
  // progress count is accurate before downloading begins.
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

  for (const entry of targets) {
    checkAborted(signal);
    if (entry.kind !== "raster-tiles" && entry.kind !== "vector-tiles") continue;

    let templates = entry.tileTemplates ?? [];
    let srcMin = entry.minzoom;
    let srcMax = entry.maxzoom;
    let scheme = entry.scheme ?? "xyz";
    let vectorSourceLayers: string[] | undefined;

    if (entry.kind === "vector-tiles" && entry.tileJsonUrl) {
      try {
        const tilejson = (await fetchJson(entry.tileJsonUrl, fetchImpl, signal, timeoutMs)) as {
          tiles?: string[];
          minzoom?: number;
          maxzoom?: number;
          scheme?: string;
          vector_layers?: Array<{ id?: string }>;
        };
        if (templates.length === 0 && Array.isArray(tilejson.tiles)) {
          templates = tilejson.tiles.filter(
            (t): t is string => typeof t === "string" && t.length > 0,
          );
        }
        if (srcMin === undefined && typeof tilejson.minzoom === "number") srcMin = tilejson.minzoom;
        if (srcMax === undefined && typeof tilejson.maxzoom === "number") srcMax = tilejson.maxzoom;
        if (tilejson.scheme === "tms" || tilejson.scheme === "xyz") {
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

    if (templates.length === 0) {
      failures.push({
        layerId: entry.layer.id,
        layerName: entry.layer.name,
        code: "noTileTemplate",
        message: "No tile URL template was available for this layer.",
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
      scheme,
      clampedRange,
      tiles,
      vectorSourceLayers,
    });
  }

  const packagedLayers: GeoLibreLayer[] = [];
  const layerRecords: OfflinePackageLayerRecord[] = [];
  const storedTiles: OfflinePackageTileEntry[] = [];
  let completedLayers = 0;
  let completedTiles = 0;
  let totalFailedTiles = 0;
  let minPackagedTileZoom: number | undefined;
  let maxPackagedTileZoom: number | undefined;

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
      try {
        let collection: FeatureCollection;
        const loaded = materializeLayerGeoJson(layer);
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
          const payload = await fetchJson(url, fetchImpl, signal, timeoutMs);
          collection = parseGeoJsonPayload(payload);
        } else {
          // feature-service
          if (
            entry.featureServiceKind === "arcgis" &&
            (layer.metadata?.viewportLoading === true || !loaded)
          ) {
            collection = await fetchArcGisFeaturesForBbox(
              layer,
              bbox,
              fetchImpl,
              signal,
              timeoutMs,
            );
          } else if (
            entry.featureServiceKind === "ogc-features" &&
            (layer.metadata?.truncated === true || !loaded)
          ) {
            collection = await fetchOgcFeaturesForBbox(layer, bbox, fetchImpl, signal, timeoutMs);
          } else if (entry.featureServiceKind === "wfs" && !loaded) {
            const url = String(layer.source.url);
            const payload = await fetchJson(url, fetchImpl, signal, timeoutMs);
            collection = parseGeoJsonPayload(payload);
          } else if (loaded) {
            collection = loaded;
          } else {
            throw new OfflinePackageError(
              "featureServiceUnavailable",
              "Feature service source could not be fetched.",
            );
          }
        }

        const filtered = stripExcludedFields(
          filterFeatureCollectionToBbox(collection, bbox),
          layer.fieldVisibility,
        );
        const packaged = buildPackagedVectorLayer(layer, filtered, packageId);
        const bytes = utf8ByteLength(JSON.stringify(filtered));
        packagedLayers.push(packaged);
        layerRecords.push({
          id: layer.id,
          name: layer.name,
          type: layer.type,
          kind,
          tileCount: 0,
          failedTileCount: 0,
          featureCount: filtered.features.length,
          bytes,
        });
      } catch (error) {
        if (signal?.aborted) throw createAbortError();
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
            const response = await fetchImpl(rawUrl, {
              signal: req.signal,
              cache: "no-cache",
            });
            if (!response.ok) {
              throw new Error(`HTTP ${response.status} ${response.statusText || "error"}`);
            }
            const mime = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
            const bytes = new Uint8Array(await response.arrayBuffer());
            dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
          } finally {
            req.cleanup();
          }
        }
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
          bytes: utf8ByteLength(dataUrl),
        });
      } catch (error) {
        if (signal?.aborted) throw createAbortError();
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
    const layerStoredTiles: OfflinePackageTileEntry[] = [];

    const worker = async (): Promise<void> => {
      while (cursor < tilePlan.tiles.length) {
        if (signal?.aborted) return;
        const tile = tilePlan.tiles[cursor++];
        const expandedUrl = expandOfflineTileUrl(
          tilePlan.template,
          tile,
          tilePlan.subdomains,
          tilePlan.scheme,
        );
        try {
          const fetched = await fetchSingleTileBytes(
            expandedUrl,
            fetchImpl,
            requestProtocolTileImpl,
            signal,
            timeoutMs,
          );
          if (signal?.aborted) return;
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
            // HTTP 204 or empty tile is a valid empty response inside coverage;
            // store a zero-byte marker so the offline protocol distinguishes it
            // from an unstored out-of-coverage tile.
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
          if (signal?.aborted) return;
          layerFailedTiles += 1;
          totalFailedTiles += 1;
          if (!firstLayerTileError) {
            firstLayerTileError = error instanceof Error ? error.message : String(error);
          }
        } finally {
          if (!signal?.aborted) {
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

    if (layerFailedTiles > 0) {
      failures.push({
        layerId: layer.id,
        layerName: layer.name,
        ...(firstLayerTileError ? {} : { code: "someTilesFailed" }),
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
      throw new OfflinePackageError(firstFailure.code, firstFailure.message);
    }
    const firstReason = firstFailure?.message ?? "No layers could be packaged.";
    throw new OfflinePackageError(
      "noLayersPackaged",
      `Could not create offline package: ${firstReason}`,
      { reason: firstReason },
    );
  }

  const coverageMetadata: OfflinePackageCoverageMetadata = {
    packageId,
    name: trimmedName,
    bbox: [...bbox] as Bbox,
    createdAt,
    ...(minPackagedTileZoom !== undefined ? { minZoom: minPackagedTileZoom } : {}),
    ...(maxPackagedTileZoom !== undefined ? { maxZoom: maxPackagedTileZoom } : {}),
    layerIds: packagedLayers.map((layer) => layer.id),
  };

  const keptGroups = preserveReferencedGroups(project.layerGroups, packagedLayers);
  const assembledProject: GeoLibreProject = {
    ...project,
    name: trimmedName,
    mapView: fitMapViewToBbox(
      bbox,
      minPackagedTileZoom ?? Math.max(0, Math.round(project.mapView?.zoom ?? 10)),
    ),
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
  const totalCredentialsRedacted = Math.max(redaction.redactedCount, sourceRedaction.redactedCount);
  const projectJson = serializeProject(sanitizedProject);
  const projectBytes = utf8ByteLength(projectJson);
  const tileBytes = storedTiles.reduce((sum, tile) => sum + tile.bytes, 0);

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
    totalBytes: projectBytes + tileBytes,
    totalTiles: storedTiles.length,
    failedTileCount: totalFailedTiles,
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

  if (storage) {
    await storage.savePackage(summary, projectJson, storedTiles);
  } else {
    await saveOfflineDataPackage(summary, projectJson, storedTiles);
  }

  return {
    summary,
    project: sanitizedProject,
    skippedLayers,
    failures,
    credentialsRedactedCount: totalCredentialsRedacted,
  };
}

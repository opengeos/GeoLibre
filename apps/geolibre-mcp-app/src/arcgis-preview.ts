import { geojsonHasZCoordinates, type GeoLibreLayer } from "@geolibre/core";
import type { LayerSpecification, SourceSpecification } from "maplibre-gl";
import type { BoundsTuple } from "./layer-inspector";
import type { NetworkConsent } from "./network-consent";
import { previewI18n } from "./preview-i18n";
import {
  isPublicNonCredentialedUrl,
  normalizeGeoJsonPayload,
  parseHttpUrl,
  publicHttpUrl,
} from "./remote-geojson-preview";

const tContent = previewI18n.getFixedT(null, "translation", "mcpPreview.content");
const tArcGIS = previewI18n.getFixedT(null, "translation", "mcpPreview.arcgis");
const tRemote = previewI18n.getFixedT(null, "translation", "mcpPreview.remoteGeoJson");

export type ArcGISPreviewKind = "arcgis-raster" | "arcgis-vector-tile" | "arcgis-feature";

export const DEFAULT_ARCGIS_MAX_FEATURES = 1000;
export const MAX_ARCGIS_PREVIEW_FEATURES = 2000;

const ARCGIS_EXPORT_TILE_SIZE = 256;
const MAX_STYLE_SOURCES = 32;
const MAX_STYLE_LAYERS = 5000;
const DRAWABLE_LAYER_TYPES = new Set([
  "fill",
  "line",
  "circle",
  "symbol",
  "fill-extrusion",
  "heatmap",
]);
const WEB_MERCATOR_WKIDS = new Set([102100, 102113, 3857]);
const EXTRA_GEOGRAPHIC_WKIDS = new Set([6668, 7844, 6318, 6322, 6325]);

function isDesktopLocalString(value: unknown): boolean {
  return (
    typeof value === "string" && /^(?:file:|mbtiles:|tauri:|\/|[A-Za-z]:[\\/])/i.test(value.trim())
  );
}

function parseTemplateUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null;
  // Reject template placeholders inside the scheme/authority/host segment.
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd === -1) return null;
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes("{") || authority.includes("}")) return null;
  return parseHttpUrl(trimmed.replace(/\{[^{}]*\}/g, "0"));
}

function isPublicTemplateUrl(value: unknown): boolean {
  const url = parseTemplateUrl(value);
  return url !== null && isPublicNonCredentialedUrl(url);
}

function hasCredentialedTemplateUrl(value: unknown): boolean {
  const url = parseTemplateUrl(value);
  return url !== null && !isPublicNonCredentialedUrl(url);
}

function stripQueryAndSlash(url: string): string {
  return url.trim().split("?", 1)[0].split("#", 1)[0].replace(/\/+$/, "");
}

function inferServiceKindFromUrl(url: string): string | null {
  const parsed = parseTemplateUrl(url);
  if (!parsed) return null;
  const path = parsed.pathname;
  if (/\/FeatureServer\/\d+(?:\/query)?\/?$/i.test(path)) return "feature";
  if (/\/FeatureServer\/?$/i.test(path)) return "feature-root";
  if (/\/MapServer\/\d+(?:\/query)?\/?$/i.test(path)) return "feature";
  if (/\/VectorTileServer(?:\/|$)/i.test(path)) return "vector-tile";
  if (/\/ImageServer(?:\/|$)/i.test(path)) return "image-service";
  if (/\/MapServer(?:\/|$)/i.test(path)) return "map-service";
  return null;
}

/** Whether a layer represents an ArcGIS REST service (in any GeoLibre layer shape). */
export function isArcGISLayer(layer: GeoLibreLayer): boolean {
  if (layer.type === "arcgis") return true;
  const source = layer.source as Record<string, unknown> | undefined;
  if (typeof source?.arcgisQueryUrl === "string" && source.arcgisQueryUrl.trim().length > 0) {
    return true;
  }
  // A populated inline GeoJSON snapshot with ArcGIS provenance metadata but no
  // live query URL renders natively from its saved features.
  if (layer.type === "geojson" && layer.geojson && layer.geojson.features.length > 0) {
    return false;
  }
  if (typeof layer.metadata?.arcgisLayerType === "string") return true;
  if (typeof layer.metadata?.sourceKind === "string") {
    return layer.metadata.sourceKind.startsWith("arcgis-");
  }
  return false;
}

/**
 * Validate that an `arcgis` vector tile layer carries a complete, safe,
 * public-HTTP(S) resolved style matching `@geolibre/map`'s `arcgisVectorStyle`.
 */
export function hasValidPublicArcGISVectorStyle(layer: GeoLibreLayer): boolean {
  if (layer.type !== "arcgis") return false;
  const source = layer.source as Record<string, unknown> | undefined;
  const sources = source?.arcgisSources;
  const layers = source?.arcgisLayers;
  const nativeIds = layer.metadata?.nativeLayerIds;
  if (!Array.isArray(nativeIds) || !Array.isArray(layers) || layers.length === 0) return false;
  if (!sources || typeof sources !== "object" || Array.isArray(sources)) return false;
  const entries = Object.entries(sources as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_STYLE_SOURCES) return false;
  if (layers.length > MAX_STYLE_LAYERS) return false;
  for (const [, rawSource] of entries) {
    if (!rawSource || typeof rawSource !== "object" || Array.isArray(rawSource)) return false;
    const spec = rawSource as Record<string, unknown>;
    if (spec.type !== "vector") return false;
    const hasUrl = typeof spec.url === "string" && spec.url.trim().length > 0;
    const tiles = Array.isArray(spec.tiles) ? spec.tiles : [];
    const hasTiles = tiles.length > 0;
    if (!hasUrl && !hasTiles) return false;
    if (hasUrl && !isPublicTemplateUrl(spec.url)) return false;
    if (tiles.some((tile) => !isPublicTemplateUrl(tile))) return false;
  }
  for (const rawLayer of layers) {
    if (!rawLayer || typeof rawLayer !== "object" || Array.isArray(rawLayer)) return false;
    const spec = rawLayer as Record<string, unknown>;
    if (typeof spec.id !== "string" || !nativeIds.includes(spec.id)) return false;
    if (spec.type === "background") continue;
    if (
      typeof spec.type !== "string" ||
      !DRAWABLE_LAYER_TYPES.has(spec.type) ||
      typeof spec.source !== "string" ||
      !Object.hasOwn(sources, spec.source) ||
      typeof spec["source-layer"] !== "string" ||
      spec["source-layer"].length === 0
    ) {
      return false;
    }
  }
  return true;
}

function collectCandidateUrls(layer: GeoLibreLayer): unknown[] {
  const source = layer.source as Record<string, unknown> | undefined;
  const urls: unknown[] = [source?.arcgisQueryUrl, source?.url, layer.sourcePath];
  if (Array.isArray(source?.tiles)) urls.push(...source.tiles);
  if (source?.arcgisSources && typeof source.arcgisSources === "object") {
    for (const raw of Object.values(source.arcgisSources as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const spec = raw as Record<string, unknown>;
      urls.push(spec.url);
      if (Array.isArray(spec.tiles)) urls.push(...spec.tiles);
    }
  }
  return urls;
}

/**
 * Classify an ArcGIS layer for MCP preview rendering.
 * Returns `null` when `layer` is not an ArcGIS layer or should flow through
 * the normal native render path (e.g. a public saved raster MapServer or an
 * inline FeatureServer snapshot with features).
 */
export function classifyArcGISPreviewLayer(
  layer: GeoLibreLayer,
): { kind: ArcGISPreviewKind | null; unsupportedReason?: string } | null {
  if (!isArcGISLayer(layer)) return null;

  const source = layer.source as Record<string, unknown> | undefined;
  const candidateUrls = collectCandidateUrls(layer);

  if (layer.metadata?.hasAccessToken === true) {
    return { kind: null, unsupportedReason: tContent("arcgisAuthRequired") };
  }
  if (layer.metadata?.arcgisRawTiles === true) {
    return { kind: null, unsupportedReason: tContent("arcgisRawTilesUnsupported") };
  }
  if (
    layer.metadata?.arcgisSourceType === "portal-item" ||
    (typeof source?.itemId === "string" &&
      source.itemId.trim().length > 0 &&
      !publicHttpUrl(source.url) &&
      !publicHttpUrl(source.arcgisQueryUrl))
  ) {
    return { kind: null, unsupportedReason: tContent("arcgisPortalUnsupported") };
  }
  if (candidateUrls.some(isDesktopLocalString)) {
    return { kind: null, unsupportedReason: tContent("desktopLocalSource") };
  }
  if (candidateUrls.some(hasCredentialedTemplateUrl)) {
    return { kind: null, unsupportedReason: tContent("arcgisAuthRequired") };
  }

  // Saved public raster MapServer / ImageServer layers with tiles flow natively.
  if (layer.type === "raster") {
    const tiles = Array.isArray(source?.tiles) ? source.tiles : [];
    if (tiles.length > 0 && tiles.every(isPublicTemplateUrl)) return null;
    const rawUrl = publicHttpUrl(source?.url) ?? publicHttpUrl(layer.sourcePath);
    if (rawUrl) return { kind: "arcgis-raster" };
    return { kind: null, unsupportedReason: tContent("missingTileSourceUrl") };
  }

  // Saved FeatureServer GeoJSON layers: render inline features natively if populated,
  // otherwise query the public FeatureServer endpoint asynchronously.
  if (layer.type === "geojson" && typeof source?.arcgisQueryUrl === "string") {
    if (layer.geojson && layer.geojson.features.length > 0) return null;
    const queryUrl = publicHttpUrl(source.arcgisQueryUrl);
    if (!queryUrl) return { kind: null, unsupportedReason: tArcGIS("noPublicUrl") };
    if (inferServiceKindFromUrl(queryUrl) === "feature-root") {
      return { kind: null, unsupportedReason: tContent("arcgisFeatureLayerIdRequired") };
    }
    return { kind: "arcgis-feature" };
  }

  // `type === "arcgis"` layers: detect service type from metadata, source, or URL.
  const rawUrl =
    publicHttpUrl(source?.arcgisQueryUrl) ??
    publicHttpUrl(source?.url) ??
    publicHttpUrl(layer.sourcePath);
  const declaredType =
    (typeof layer.metadata?.arcgisLayerType === "string" && layer.metadata.arcgisLayerType) ||
    (typeof source?.layerType === "string" && source.layerType) ||
    null;
  const inferred = rawUrl ? inferServiceKindFromUrl(rawUrl) : null;
  const serviceType = declaredType ?? inferred;

  if (serviceType === "vector-tile" || source?.arcgisSources || source?.arcgisLayers) {
    if (source?.arcgisSources || source?.arcgisLayers) {
      return hasValidPublicArcGISVectorStyle(layer)
        ? { kind: "arcgis-vector-tile" }
        : { kind: null, unsupportedReason: tContent("arcgisInvalidStyle") };
    }
    if (rawUrl && /\/VectorTileServer(?:\/|$)/i.test(new URL(rawUrl).pathname)) {
      return { kind: "arcgis-vector-tile" };
    }
    return { kind: null, unsupportedReason: tContent("arcgisUnsupportedService") };
  }

  if (serviceType === "map-service" || serviceType === "image-service") {
    const tiles = Array.isArray(source?.tiles) ? source.tiles : [];
    if (tiles.length > 0 && tiles.every(isPublicTemplateUrl)) {
      return { kind: "arcgis-raster" };
    }
    if (rawUrl) return { kind: "arcgis-raster" };
    return { kind: null, unsupportedReason: tArcGIS("noPublicUrl") };
  }

  if (serviceType === "feature" || inferred === "feature-root") {
    if (!rawUrl) return { kind: null, unsupportedReason: tArcGIS("noPublicUrl") };
    if (inferred === "feature-root") {
      return { kind: null, unsupportedReason: tContent("arcgisFeatureLayerIdRequired") };
    }
    if (
      !/\/(?:FeatureServer|MapServer)\/\d+(?:\/query)?\/?$/i.test(new URL(rawUrl).pathname) &&
      typeof source?.arcgisQueryUrl !== "string"
    ) {
      return { kind: null, unsupportedReason: tContent("arcgisFeatureLayerIdRequired") };
    }
    return { kind: "arcgis-feature" };
  }

  return { kind: null, unsupportedReason: tContent("arcgisUnsupportedService") };
}

/** Collect every distinct public HTTP(S) origin referenced by an ArcGIS layer. */
export function arcgisLayerOrigins(layer: GeoLibreLayer): string[] {
  const origins = new Set<string>();
  for (const candidate of collectCandidateUrls(layer)) {
    const url = parseTemplateUrl(candidate);
    if (url && isPublicNonCredentialedUrl(url)) origins.add(url.origin);
  }
  return [...origins];
}

/** Build a MapServer `/export` or ImageServer `/exportImage` raster tile template. */
export function buildArcGISExportTileUrl(
  serviceUrl: string,
  options: { image: boolean; sublayers?: string; renderingRule?: string },
): string {
  const base = stripQueryAndSlash(serviceUrl);
  let exportBase = base;
  let effectiveSublayers = options.sublayers;
  if (!options.image) {
    const layerMatch = /^(.*\/MapServer)\/(\d+)$/i.exec(base);
    if (layerMatch) {
      exportBase = layerMatch[1];
      if (!effectiveSublayers) effectiveSublayers = layerMatch[2];
    }
  }
  const params: Array<[string, string]> = [
    ["bbox", "{bbox-epsg-3857}"],
    ["bboxSR", "3857"],
    ["imageSR", "3857"],
    ["size", `${ARCGIS_EXPORT_TILE_SIZE},${ARCGIS_EXPORT_TILE_SIZE}`],
    ["format", "png32"],
    ["transparent", "true"],
  ];
  if (!options.image) {
    params.push(["dpi", "96"]);
    if (effectiveSublayers) params.push(["layers", `show:${effectiveSublayers}`]);
  } else if (options.renderingRule) {
    params.push(["renderingRule", options.renderingRule]);
  }
  params.push(["f", "image"]);
  const query = params
    .map(
      ([key, value]) =>
        `${key}=${value === "{bbox-epsg-3857}" ? value : encodeURIComponent(value)}`,
    )
    .join("&");
  return `${exportBase}/${options.image ? "exportImage" : "export"}?${query}`;
}

/** Normalize an ArcGIS MapServer / ImageServer layer into a raster tile layer for layer sync. */
export function normalizeArcGISRasterLayer(layer: GeoLibreLayer): GeoLibreLayer {
  const source = layer.source as Record<string, unknown> | undefined;
  const existingTiles = Array.isArray(source?.tiles)
    ? source.tiles.filter((tile): tile is string => isPublicTemplateUrl(tile))
    : [];
  const rawUrl = publicHttpUrl(source?.url) ?? publicHttpUrl(layer.sourcePath);
  const isImage =
    layer.metadata?.arcgisLayerType === "image-service" ||
    source?.layerType === "image-service" ||
    (rawUrl !== null && inferServiceKindFromUrl(rawUrl) === "image-service");
  const sublayers =
    typeof layer.metadata?.arcgisSublayers === "string" && layer.metadata.arcgisSublayers.trim()
      ? layer.metadata.arcgisSublayers.trim()
      : undefined;
  const renderingRule =
    typeof layer.metadata?.arcgisRenderingRule === "string" &&
    layer.metadata.arcgisRenderingRule.trim()
      ? layer.metadata.arcgisRenderingRule.trim()
      : undefined;
  const tiles =
    existingTiles.length > 0
      ? existingTiles
      : rawUrl
        ? [buildArcGISExportTileUrl(rawUrl, { image: isImage, sublayers, renderingRule })]
        : [];
  const nextMetadata: Record<string, unknown> = { ...layer.metadata };
  delete nextMetadata.externalNativeLayer;
  delete nextMetadata.nativeLayerIds;

  return {
    ...layer,
    type: "raster",
    source: {
      type: "raster",
      tiles,
      tileSize:
        typeof source?.tileSize === "number" && Number.isFinite(source.tileSize)
          ? source.tileSize
          : ARCGIS_EXPORT_TILE_SIZE,
      ...(Array.isArray(source?.bounds) ? { bounds: source.bounds } : {}),
      ...(typeof source?.attribution === "string" ? { attribution: source.attribution } : {}),
      ...(typeof source?.minzoom === "number" ? { minzoom: source.minzoom } : {}),
      ...(typeof source?.maxzoom === "number" ? { maxzoom: source.maxzoom } : {}),
    },
    metadata: nextMetadata,
  };
}

/** Whether a public ArcGIS VectorTileServer layer needs async style discovery. */
export function needsArcGISVectorTileDiscovery(layer: GeoLibreLayer): boolean {
  return !hasValidPublicArcGISVectorStyle(layer);
}

/** Build a bounded public GeoJSON query URL for an ArcGIS FeatureServer layer. */
export function buildArcGISFeatureQueryUrl(
  layer: GeoLibreLayer,
): { url: string; maxFeatures: number } | null {
  const source = layer.source as Record<string, unknown> | undefined;
  const raw =
    publicHttpUrl(source?.arcgisQueryUrl) ??
    publicHttpUrl(source?.url) ??
    publicHttpUrl(layer.sourcePath);
  if (!raw) return null;
  const base = stripQueryAndSlash(raw);
  const queryBase = /\/query$/i.test(base) ? base : `${base}/query`;
  const rawMax = typeof source?.maxFeatures === "number" ? source.maxFeatures : undefined;
  const maxFeatures =
    rawMax !== undefined && Number.isFinite(rawMax) && rawMax >= 1
      ? Math.min(Math.floor(rawMax), MAX_ARCGIS_PREVIEW_FEATURES)
      : DEFAULT_ARCGIS_MAX_FEATURES;
  const url = new URL(queryBase);
  url.searchParams.set("f", "geojson");
  url.searchParams.set("where", "1=1");
  url.searchParams.set("outFields", "*");
  url.searchParams.set("returnGeometry", "true");
  url.searchParams.set("outSR", "4326");
  // Request one extra feature so exact-limit layers are not misreported as truncated.
  url.searchParams.set("resultRecordCount", String(maxFeatures + 1));
  return { url: url.href, maxFeatures };
}

function checkArcGISErrorEnvelope(payload: unknown): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const err = (payload as Record<string, unknown>).error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return;
  const record = err as Record<string, unknown>;
  const code = typeof record.code === "number" ? record.code : undefined;
  if (code === 498 || code === 499 || code === 401 || code === 403) {
    throw new Error(tArcGIS("authError"));
  }
  const message =
    typeof record.message === "string" && record.message.trim()
      ? record.message.trim().slice(0, 200)
      : String(code ?? "unknown");
  throw new Error(tArcGIS("serviceError", { message }));
}

/**
 * Query a public ArcGIS FeatureServer layer through preview network consent
 * and return a resolved GeoJSON layer for `@geolibre/map/headless` sync.
 */
export async function loadArcGISFeatureLayer(
  layer: GeoLibreLayer,
  fetchJson: NetworkConsent["fetchJson"],
  signal: AbortSignal,
): Promise<{ layer: GeoLibreLayer; truncated: boolean; featureCount: number }> {
  signal.throwIfAborted();
  const query = buildArcGISFeatureQueryUrl(layer);
  if (!query) throw new Error(tArcGIS("noPublicUrl"));
  const payload = await fetchJson(query.url, signal);
  signal.throwIfAborted();
  checkArcGISErrorEnvelope(payload);
  const geojson = normalizeGeoJsonPayload(payload);
  if (layer.style.elevation3dEnabled === true && geojsonHasZCoordinates(geojson)) {
    throw new Error(tRemote("elevationUnsupported"));
  }
  const rawRecord = payload as Record<string, unknown>;
  const properties = rawRecord.properties as Record<string, unknown> | undefined;
  const overLimit = geojson.features.length > query.maxFeatures;
  const features = overLimit ? geojson.features.slice(0, query.maxFeatures) : geojson.features;
  const truncated =
    overLimit ||
    rawRecord.exceededTransferLimit === true ||
    properties?.exceededTransferLimit === true;
  const nextMetadata: Record<string, unknown> = { ...layer.metadata };
  delete nextMetadata.externalNativeLayer;
  delete nextMetadata.nativeLayerIds;
  return {
    layer: {
      ...layer,
      type: "geojson",
      geojson: { type: "FeatureCollection", features },
      metadata: nextMetadata,
    },
    truncated,
    featureCount: features.length,
  };
}

function sanitizeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "id";
}

function isGeographicWkid(wkid: number): boolean {
  return (
    (wkid >= 4000 && wkid <= 4999) ||
    (wkid >= 37001 && wkid <= 37299) ||
    (wkid >= 104000 && wkid <= 104999) ||
    EXTRA_GEOGRAPHIC_WKIDS.has(wkid)
  );
}

function extentToBounds(extent: unknown): BoundsTuple | undefined {
  if (!extent || typeof extent !== "object" || Array.isArray(extent)) return undefined;
  const rec = extent as Record<string, unknown>;
  const xmin = Number(rec.xmin);
  const ymin = Number(rec.ymin);
  const xmax = Number(rec.xmax);
  const ymax = Number(rec.ymax);
  if (![xmin, ymin, xmax, ymax].every(Number.isFinite)) return undefined;
  const sr = rec.spatialReference as Record<string, unknown> | undefined;
  const rawWkid = sr?.latestWkid ?? sr?.wkid;
  const wkid = typeof rawWkid === "number" && Number.isFinite(rawWkid) ? rawWkid : null;
  if (wkid !== null && WEB_MERCATOR_WKIDS.has(wkid)) {
    const limit = 20037508.342789244 * 1.0001;
    if ([xmin, ymin, xmax, ymax].some((value) => Math.abs(value) > limit)) return undefined;
    const mercLat = (y: number): number =>
      (180 / Math.PI) * (2 * Math.atan(Math.exp((y / 20037508.34) * Math.PI)) - Math.PI / 2);
    const bounds: BoundsTuple = [
      Math.max(-180, (xmin / 20037508.34) * 180),
      mercLat(ymin),
      Math.min(180, (xmax / 20037508.34) * 180),
      mercLat(ymax),
    ];
    return bounds[0] < bounds[2] && bounds[1] < bounds[3] ? bounds : undefined;
  }
  if (wkid !== null && (!Number.isInteger(wkid) || !isGeographicWkid(wkid))) return undefined;
  if (xmin >= -180 && xmax <= 180 && ymin >= -90 && ymax <= 90 && xmin < xmax && ymin < ymax) {
    return [xmin, ymin, xmax, ymax];
  }
  return undefined;
}

function safeResolveUrl(target: string, base: string): string {
  try {
    return new URL(target, base).href;
  } catch {
    throw new Error(tArcGIS("invalidStyle"));
  }
}

function safeResolveTileTemplate(target: string, base: string): string {
  const resolved = safeResolveUrl(target, base);
  // WHATWG URL percent-encodes `{` and `}` in path/query segments; restore
  // MapLibre tile placeholders so `{z}/{y}/{x}` remain literal templates.
  return resolved.replace(/%7B(z|x|y|ratio|quadkey|bbox-epsg-3857)%7D/gi, "{$1}");
}

function resolveStyleEndpoint(info: Record<string, unknown>): string {
  const raw =
    typeof info.defaultStyles === "string" && info.defaultStyles.trim()
      ? info.defaultStyles.trim()
      : "resources/styles";
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(raw) ||
    raw.startsWith("/") ||
    /[?#\\]/.test(raw) ||
    raw.split("/").includes("..")
  ) {
    throw new Error(tArcGIS("invalidMetadata"));
  }
  return raw.endsWith("/") ? raw : `${raw}/`;
}

/**
 * Discover a public ArcGIS VectorTileServer's default style via consent-gated
 * JSON fetches and return a resolved layer compatible with `arcgisVectorStyle`.
 */
export async function discoverArcGISVectorTileLayer(
  layer: GeoLibreLayer,
  fetchJson: NetworkConsent["fetchJson"],
  signal: AbortSignal,
): Promise<GeoLibreLayer> {
  signal.throwIfAborted();
  const source = layer.source as Record<string, unknown> | undefined;
  const raw = publicHttpUrl(source?.url) ?? publicHttpUrl(layer.sourcePath);
  if (!raw) throw new Error(tArcGIS("noPublicUrl"));
  const serviceUrl = stripQueryAndSlash(raw);

  const infoRaw = await fetchJson(`${serviceUrl}?f=json`, signal);
  signal.throwIfAborted();
  checkArcGISErrorEnvelope(infoRaw);
  if (!infoRaw || typeof infoRaw !== "object" || Array.isArray(infoRaw)) {
    throw new Error(tArcGIS("invalidMetadata"));
  }
  const info = infoRaw as Record<string, unknown>;
  const endpoint = resolveStyleEndpoint(info);
  const styleBaseUrl = `${serviceUrl}/${endpoint}`;

  const styleRaw = await fetchJson(`${styleBaseUrl}?f=json`, signal);
  signal.throwIfAborted();
  checkArcGISErrorEnvelope(styleRaw);
  if (!styleRaw || typeof styleRaw !== "object" || Array.isArray(styleRaw)) {
    throw new Error(tArcGIS("invalidStyle"));
  }
  const style = styleRaw as Record<string, unknown>;
  const rawSources = style.sources;
  const rawLayers = style.layers;
  if (
    !rawSources ||
    typeof rawSources !== "object" ||
    Array.isArray(rawSources) ||
    !Array.isArray(rawLayers) ||
    rawLayers.length === 0
  ) {
    throw new Error(tArcGIS("invalidStyle"));
  }
  const sourceEntries = Object.entries(rawSources as Record<string, unknown>);
  if (sourceEntries.length === 0 || sourceEntries.length > MAX_STYLE_SOURCES) {
    throw new Error(tArcGIS("invalidStyle"));
  }
  if (rawLayers.length > MAX_STYLE_LAYERS) throw new Error(tArcGIS("invalidStyle"));

  const serviceTiles = Array.isArray(info.tiles) ? info.tiles : [];
  const defaultTileTemplate =
    typeof serviceTiles[0] === "string" && serviceTiles[0].trim()
      ? serviceTiles[0].trim()
      : "tile/{z}/{y}/{x}.pbf";
  const attribution =
    typeof info.copyrightText === "string" && info.copyrightText.trim()
      ? info.copyrightText.trim()
      : undefined;

  const sources: Record<string, SourceSpecification> = {};
  const renamed = new Map<string, string>();
  for (let index = 0; index < sourceEntries.length; index += 1) {
    const [originalId, rawSpec] = sourceEntries[index];
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(tArcGIS("invalidStyle"));
    }
    const spec = rawSpec as Record<string, unknown>;
    if (spec.type !== "vector") throw new Error(tArcGIS("invalidStyle"));
    const resolvedSourceUrl =
      typeof spec.url === "string" && spec.url.trim()
        ? safeResolveUrl(spec.url.trim(), styleBaseUrl).replace(/\/?$/, "/")
        : undefined;
    const rawTiles = Array.isArray(spec.tiles)
      ? spec.tiles
      : [safeResolveTileTemplate(defaultTileTemplate, resolvedSourceUrl ?? `${serviceUrl}/`)];
    if (rawTiles.length === 0 || rawTiles.some((item) => typeof item !== "string")) {
      throw new Error(tArcGIS("invalidStyle"));
    }
    const tiles = (rawTiles as string[]).map((tile) =>
      safeResolveTileTemplate(tile, resolvedSourceUrl ?? styleBaseUrl),
    );
    if (
      tiles.some(
        (tile) =>
          !isPublicTemplateUrl(tile) ||
          !tile.includes("{z}") ||
          !tile.includes("{x}") ||
          !tile.includes("{y}"),
      )
    ) {
      throw new Error(tArcGIS("invalidStyle"));
    }
    const scopedId = `${layer.id}-source-${index}-${sanitizeIdPart(originalId)}`;
    renamed.set(originalId, scopedId);
    const nextSource: Record<string, unknown> = {
      type: "vector",
      tiles,
      ...(typeof spec.minzoom === "number" ? { minzoom: spec.minzoom } : {}),
      ...(typeof spec.maxzoom === "number" ? { maxzoom: spec.maxzoom } : {}),
      ...(Array.isArray(spec.bounds) ? { bounds: spec.bounds } : {}),
      ...(attribution
        ? { attribution }
        : typeof spec.attribution === "string"
          ? { attribution: spec.attribution }
          : {}),
    };
    sources[scopedId] = nextSource as SourceSpecification;
  }

  const layers: LayerSpecification[] = [];
  for (let index = 0; index < rawLayers.length; index += 1) {
    const rawSpec = rawLayers[index];
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(tArcGIS("invalidStyle"));
    }
    const spec = { ...(rawSpec as Record<string, unknown>) };
    if (typeof spec.id !== "string" || !spec.id) throw new Error(tArcGIS("invalidStyle"));
    if (spec.type !== "background") {
      if (
        typeof spec.type !== "string" ||
        !DRAWABLE_LAYER_TYPES.has(spec.type) ||
        typeof spec.source !== "string" ||
        !renamed.has(spec.source) ||
        typeof spec["source-layer"] !== "string" ||
        !spec["source-layer"]
      ) {
        throw new Error(tArcGIS("invalidStyle"));
      }
      spec.source = renamed.get(spec.source);
    }
    spec.id = `${layer.id}-layer-${index}-${sanitizeIdPart(spec.id)}`;
    layers.push(spec as LayerSpecification);
  }

  const bounds =
    extentToBounds(info.fullExtent ?? info.initialExtent ?? info.extent) ??
    (Array.isArray(layer.metadata?.bounds) ? (layer.metadata.bounds as BoundsTuple) : undefined);
  const sourceIds = Object.keys(sources);
  const nativeLayerIds = layers.map((item) => item.id);

  return {
    ...layer,
    type: "arcgis",
    source: {
      ...layer.source,
      type: "vector",
      layerType: "vector-tile",
      url: serviceUrl,
      sourceId: sourceIds[0],
      sourceIds,
      arcgisSources: sources,
      arcgisLayers: layers,
      ...(bounds ? { bounds } : {}),
    },
    metadata: {
      ...layer.metadata,
      arcgisLayerType: "vector-tile",
      arcgisSourceType: "url",
      externalNativeLayer: true,
      hasAccessToken: false,
      nativeLayerIds,
      sourceId: sourceIds[0],
      sourceIds,
      ...(bounds ? { bounds } : {}),
    },
  };
}

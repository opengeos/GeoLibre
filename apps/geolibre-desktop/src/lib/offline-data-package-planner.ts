/**
 * Pure planning, layer classification, spatial bbox filtering, and size
 * estimation for Offline Data Packages (issue #4173).
 *
 * Keeps all classification and math free of React, IndexedDB, and MapLibre
 * runtime dependencies so it is fast, deterministic, and straightforward to
 * unit-test under Node.
 */

import {
  isWmtsLayerConfig,
  materializeLayerGeoJson,
  remoteGeoJsonUrl,
  resolveTileAddress,
  standardWebMercatorTileUrl,
  type GeoLibreLayer,
  type LayerType,
  type TileScheme,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import {
  clampZoomRange,
  countTiles,
  expandTileUrl,
  type Bbox,
  type TileCoord,
} from "./offline-tiles";

export type OfflinePackageSourceKind =
  | "inline-vector"
  | "remote-geojson"
  | "feature-service"
  | "raster-tiles"
  | "vector-tiles"
  | "image-overlay";

export type OfflinePackageUnsupportedReason =
  | "exportRestricted"
  | "basemapLayer"
  | "liveStream"
  | "threeDOrPointCloud"
  | "cloudRaster"
  | "archiveLayer"
  | "cloudVector"
  | "dynamicOverlay"
  | "videoOverlay"
  | "pluginManaged"
  | "unsupportedSource";

export interface SupportedOfflineLayer {
  supported: true;
  layer: GeoLibreLayer;
  kind: OfflinePackageSourceKind;
  tileTemplates?: string[];
  tileJsonUrl?: string;
  minzoom?: number;
  maxzoom?: number;
  subdomains?: string[];
  scheme?: TileScheme;
  hasLoadedFeatures?: boolean;
  featureServiceKind?: "arcgis" | "ogc-features" | "wfs";
}

export interface UnsupportedOfflineLayer {
  supported: false;
  layer: GeoLibreLayer;
  reason: OfflinePackageUnsupportedReason;
}

export type ClassifiedOfflineLayer = SupportedOfflineLayer | UnsupportedOfflineLayer;

export interface OfflinePackageLayerEstimate {
  layerId: string;
  name: string;
  type: LayerType;
  kind: OfflinePackageSourceKind;
  tileCount: number;
  featureCount: number | null;
  totalFeatureCount: number | null;
  estimatedBytes: number;
  clampedZoomRange: { minZoom: number; maxZoom: number } | null;
  isEstimateApproximate: boolean;
}

export type OfflinePackagePlanWarning =
  | "tooManyTiles"
  | "largePackage"
  | "exceedsTileCap"
  | "provisionalTileCap";

export interface OfflinePackagePlan {
  bbox: Bbox;
  areaKm2: number;
  minZoom: number;
  maxZoom: number;
  hasTileLayers: boolean;
  selectedLayers: OfflinePackageLayerEstimate[];
  unsupportedLayers: Array<{
    layerId: string;
    name: string;
    type: LayerType;
    reason: OfflinePackageUnsupportedReason;
  }>;
  totalTileCount: number;
  totalVectorBytes: number;
  totalTileBytes: number;
  totalEstimatedBytes: number;
  warnings: OfflinePackagePlanWarning[];
}

/** Hard ceiling on tiles per offline data package to protect browser storage. */
export const MAX_OFFLINE_PACKAGE_TILES = 10_000;
/** Hard ceiling on total package payload bytes (250 MiB) to protect WebView memory. */
export const MAX_OFFLINE_PACKAGE_BYTES = 250 * 1024 * 1024;
/** Highest valid integer zoom bound accepted from inline or TileJSON metadata. */
export const MAX_SOURCE_ZOOM = 30;
/** Warning threshold for tile count shown in the pre-download summary. */
export const WARN_OFFLINE_PACKAGE_TILES = 2_500;
/** Warning threshold for estimated package size in bytes (50 MB). */
export const WARN_OFFLINE_PACKAGE_BYTES = 50 * 1024 * 1024;
/** Average raster tile byte heuristic used before fetching tiles. */
export const ESTIMATED_RASTER_TILE_BYTES = 24 * 1024;
/** Average vector tile byte heuristic used before fetching tiles. */
export const ESTIMATED_VECTOR_TILE_BYTES = 18 * 1024;
/** Fallback estimate when a remote vector/feature service has not been loaded yet. */
export const ESTIMATED_REMOTE_VECTOR_BYTES = 256 * 1024;
/** Fallback estimate for a remote georeferenced image overlay. */
export const ESTIMATED_REMOTE_IMAGE_BYTES = 512 * 1024;

const EARTH_RADIUS_KM = 6371.0088;
const WEB_MERCATOR_ORIGIN_SHIFT = 20037508.342789244;

const textEncoder = new TextEncoder();

/** Compute exact UTF-8 byte length of a string. */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return /^https?:\/\//i.test(value.trim());
}

/** Whether a layer-configured tile template uses a scheme the packager can fetch. */
export function isPackageableTileTemplate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith("geolibre-web-wms://") ||
    trimmed.startsWith("geolibre-wmts://") ||
    trimmed.startsWith("geolibre-offline-pkg://")
  );
}

/**
 * Whether a tile template advertised by a remote TileJSON document is safe to
 * fetch. Remote TileJSON must only supply HTTP(S) URLs, never internal
 * MapLibre protocol schemes such as `geolibre-offline-pkg://`.
 */
export function isRemoteTileJsonTemplate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed);
}

/**
 * Validate optional `minzoom`/`maxzoom` bounds from inline layer sources or
 * TileJSON documents: require bounded, non-negative integers and reject
 * inverted ranges (`minzoom > maxzoom`).
 */
export function normalizeSourceZoomBounds(
  rawMin: unknown,
  rawMax: unknown,
): { valid: true; minzoom?: number; maxzoom?: number } | { valid: false } {
  const parseBound = (raw: unknown): { ok: true; value?: number } | { ok: false } => {
    if (raw === undefined || raw === null) return { ok: true, value: undefined };
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_SOURCE_ZOOM) {
      return { ok: false };
    }
    return { ok: true, value: raw };
  };
  const min = parseBound(rawMin);
  const max = parseBound(rawMax);
  if (!min.ok || !max.ok) return { valid: false };
  if (min.value !== undefined && max.value !== undefined && min.value > max.value) {
    return { valid: false };
  }
  return { valid: true, minzoom: min.value, maxzoom: max.value };
}

/**
 * Validate four `[lng, lat]` image overlay corners, matching the map
 * renderer's `isCornerCoordinates` contract.
 */
export function isValidImageCorners(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    !value.every(
      (corner) =>
        Array.isArray(corner) &&
        corner.length === 2 &&
        typeof corner[0] === "number" &&
        typeof corner[1] === "number" &&
        Number.isFinite(corner[0]) &&
        Number.isFinite(corner[1]) &&
        corner[0] >= -360 &&
        corner[0] <= 360 &&
        corner[1] >= -90 &&
        corner[1] <= 90,
    )
  ) {
    return false;
  }
  const lngs = (value as [number, number][]).map((corner) => corner[0]);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const centre = (minLng + maxLng) / 2;
  return centre >= -180 && centre <= 180 && maxLng - minLng <= 360;
}

/**
 * Validate an ordered WGS84 bounding box `[west, south, east, north]` matching
 * the coverage reader's contract (rejects wrapped antimeridian or inverted boxes).
 */
export function isValidOrderedBbox(value: unknown): value is Bbox {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    value[0] < value[2] &&
    value[1] < value[3] &&
    value[0] >= -180 &&
    value[2] <= 180 &&
    value[1] >= -90 &&
    value[3] <= 90
  );
}

/** Locale-aware square-kilometer display shared by the package panel and saved list. */
export function formatAreaKm2(areaKm2: number, locale?: string): string {
  if (!Number.isFinite(areaKm2) || areaKm2 <= 0) {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(0);
  }
  if (areaKm2 < 1) {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(areaKm2);
  }
  if (areaKm2 < 100) {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(areaKm2);
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(areaKm2));
}

function readOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  return strings.length > 0 ? strings : undefined;
}

function parseExplicitTileScheme(value: unknown): TileScheme | undefined {
  return value === "xyz" || value === "tms" ? value : undefined;
}

/**
 * Classify a project layer as supported (with its packaging strategy) or
 * unsupported (with a concrete reason code for UI reporting).
 */
export function classifyLayerForOfflinePackage(layer: GeoLibreLayer): ClassifiedOfflineLayer {
  const metadata = layer.metadata ?? {};
  const source = layer.source ?? {};

  if (layer.capabilities?.export === false) {
    return { supported: false, layer, reason: "exportRestricted" };
  }

  if (metadata.sourceKind === "maplibre-basemap-control") {
    return { supported: false, layer, reason: "basemapLayer" };
  }

  if (metadata.externalNativeLayer === true || metadata.externalDeckLayer === true) {
    return { supported: false, layer, reason: "pluginManaged" };
  }

  switch (layer.type) {
    case "streaming":
      return { supported: false, layer, reason: "liveStream" };
    case "3d-tiles":
    case "lidar":
    case "gaussian-splat":
      return { supported: false, layer, reason: "threeDOrPointCloud" };
    case "cog":
    case "zarr":
      return { supported: false, layer, reason: "cloudRaster" };
    case "pmtiles":
    case "mbtiles":
      return { supported: false, layer, reason: "archiveLayer" };
    case "duckdb-query":
    case "deckgl-viz":
      return { supported: false, layer, reason: "dynamicOverlay" };
    case "video":
      return { supported: false, layer, reason: "videoOverlay" };
    case "flatgeobuf":
    case "geoparquet": {
      const loaded = materializeLayerGeoJson(layer, { cache: true });
      if (loaded) {
        return {
          supported: true,
          layer,
          kind: "inline-vector",
          hasLoadedFeatures: true,
        };
      }
      return { supported: false, layer, reason: "cloudVector" };
    }
    case "arcgis": {
      const loaded = materializeLayerGeoJson(layer, { cache: true });
      if (loaded) {
        return {
          supported: true,
          layer,
          kind: "inline-vector",
          hasLoadedFeatures: true,
        };
      }
      return { supported: false, layer, reason: "unsupportedSource" };
    }
    case "geojson": {
      const loaded = materializeLayerGeoJson(layer, { cache: true });
      if (isHttpUrl(source.arcgisQueryUrl)) {
        return {
          supported: true,
          layer,
          kind: "feature-service",
          featureServiceKind: "arcgis",
          hasLoadedFeatures: Boolean(loaded),
        };
      }
      if (
        source.service === "ogc-features" &&
        (isHttpUrl(source.baseUrl) || isHttpUrl(source.url))
      ) {
        return {
          supported: true,
          layer,
          kind: "feature-service",
          featureServiceKind: "ogc-features",
          hasLoadedFeatures: Boolean(loaded),
        };
      }
      if (source.service === "wfs" && isHttpUrl(source.url)) {
        return {
          supported: true,
          layer,
          kind: "feature-service",
          featureServiceKind: "wfs",
          hasLoadedFeatures: Boolean(loaded),
        };
      }
      if (loaded) {
        return {
          supported: true,
          layer,
          kind: "inline-vector",
          hasLoadedFeatures: true,
        };
      }
      const remoteUrl = remoteGeoJsonUrl(layer, null);
      if (remoteUrl) {
        return {
          supported: true,
          layer,
          kind: "remote-geojson",
          hasLoadedFeatures: false,
        };
      }
      return { supported: false, layer, reason: "unsupportedSource" };
    }
    case "xyz":
    case "wms":
    case "wmts":
    case "raster": {
      const templates: string[] = [];
      if (Array.isArray(source.tiles)) {
        for (const candidate of source.tiles) {
          if (isPackageableTileTemplate(candidate)) templates.push(candidate.trim());
        }
      }
      if (templates.length === 0 && layer.type === "wmts" && isWmtsLayerConfig(source.wmts)) {
        const standard = standardWebMercatorTileUrl(source.wmts);
        if (standard && isPackageableTileTemplate(standard)) {
          templates.push(standard);
        }
      }
      if (templates.length === 0) {
        return { supported: false, layer, reason: "unsupportedSource" };
      }
      try {
        resolveTileAddress(templates);
      } catch {
        return { supported: false, layer, reason: "unsupportedSource" };
      }
      const zoomBounds = normalizeSourceZoomBounds(source.minzoom, source.maxzoom);
      if (!zoomBounds.valid) {
        return { supported: false, layer, reason: "unsupportedSource" };
      }
      return {
        supported: true,
        layer,
        kind: "raster-tiles",
        tileTemplates: templates,
        minzoom: zoomBounds.minzoom,
        maxzoom: zoomBounds.maxzoom,
        subdomains: readOptionalStringArray(source.subdomains),
        scheme: parseExplicitTileScheme(source.scheme),
      };
    }
    case "vector-tiles": {
      const templates: string[] = [];
      if (Array.isArray(source.tiles)) {
        for (const candidate of source.tiles) {
          if (isPackageableTileTemplate(candidate)) templates.push(candidate.trim());
        }
      }
      const tileJsonUrl = isHttpUrl(source.url) ? source.url.trim() : undefined;
      if (templates.length === 0 && !tileJsonUrl) {
        return { supported: false, layer, reason: "unsupportedSource" };
      }
      if (templates.length > 0) {
        try {
          resolveTileAddress(templates);
        } catch {
          return { supported: false, layer, reason: "unsupportedSource" };
        }
      }
      const zoomBounds = normalizeSourceZoomBounds(source.minzoom, source.maxzoom);
      if (!zoomBounds.valid) {
        return { supported: false, layer, reason: "unsupportedSource" };
      }
      return {
        supported: true,
        layer,
        kind: "vector-tiles",
        tileTemplates: templates.length > 0 ? templates : undefined,
        tileJsonUrl,
        minzoom: zoomBounds.minzoom,
        maxzoom: zoomBounds.maxzoom,
        subdomains: readOptionalStringArray(source.subdomains),
        scheme: parseExplicitTileScheme(source.scheme),
      };
    }
    case "image": {
      const url = typeof source.url === "string" ? source.url.trim() : "";
      if (isValidImageCorners(source.coordinates) && (url.startsWith("data:") || isHttpUrl(url))) {
        return {
          supported: true,
          layer,
          kind: "image-overlay",
        };
      }
      return { supported: false, layer, reason: "unsupportedSource" };
    }
    default:
      return { supported: false, layer, reason: "unsupportedSource" };
  }
}

/** Partition all project layers into supported and unsupported lists in original order. */
export function classifyProjectLayers(layers: readonly GeoLibreLayer[]): {
  supported: SupportedOfflineLayer[];
  unsupported: UnsupportedOfflineLayer[];
} {
  const supported: SupportedOfflineLayer[] = [];
  const unsupported: UnsupportedOfflineLayer[] = [];
  for (const layer of layers) {
    const result = classifyLayerForOfflinePackage(layer);
    if (result.supported) supported.push(result);
    else unsupported.push(result);
  }
  return { supported, unsupported };
}

/** Approximate geographic area of a WGS84 bounding box in square kilometers. */
export function computeBboxAreaKm2(bbox: Bbox): number {
  const [west, south, east, north] = bbox;
  const clampedSouth = Math.max(-90, Math.min(90, south));
  const clampedNorth = Math.max(-90, Math.min(90, north));
  if (clampedNorth <= clampedSouth) return 0;
  const lngSpanDeg = west <= east ? east - west : 180 - west + (east - -180);
  if (lngSpanDeg <= 0) return 0;
  const latFactor = Math.abs(
    Math.sin((clampedNorth * Math.PI) / 180) - Math.sin((clampedSouth * Math.PI) / 180),
  );
  const lngRad = (Math.min(360, lngSpanDeg) * Math.PI) / 180;
  return EARTH_RADIUS_KM * EARTH_RADIUS_KM * latFactor * lngRad;
}

/** Web Mercator (EPSG:3857) bounding box string `minX,minY,maxX,maxY` for an XYZ tile. */
export function mercatorBboxForTile(z: number, x: number, y: number): string {
  const n = 2 ** z;
  const tileSpan = (2 * WEB_MERCATOR_ORIGIN_SHIFT) / n;
  const minX = -WEB_MERCATOR_ORIGIN_SHIFT + x * tileSpan;
  const maxX = minX + tileSpan;
  const maxY = WEB_MERCATOR_ORIGIN_SHIFT - y * tileSpan;
  const minY = maxY - tileSpan;
  return `${minX},${minY},${maxX},${maxY}`;
}

/**
 * Expand a tile URL template for a Web Mercator tile, supporting `{z}`, `{x}`,
 * `{y}`, `{-y}`, `{quadkey}`, `{s}`, `{bbox-epsg-3857}`, and `{ratio}`.
 */
export function expandOfflineTileUrl(
  template: string,
  tile: TileCoord,
  subdomains?: string[],
  scheme: TileScheme = "xyz",
): string {
  return expandTileUrl(template, tile, subdomains, scheme)
    .replace(/\{bbox-epsg-3857\}/g, () => mercatorBboxForTile(tile.z, tile.x, tile.y))
    .replace(/\{ratio\}/g, "");
}

function updateBoundsFromPosition(pos: Position, bounds: [number, number, number, number]): void {
  const lng = pos[0];
  const lat = pos[1];
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
  if (lng < bounds[0]) bounds[0] = lng;
  if (lat < bounds[1]) bounds[1] = lat;
  if (lng > bounds[2]) bounds[2] = lng;
  if (lat > bounds[3]) bounds[3] = lat;
}

function visitGeometryPositions(
  geometry: Geometry | null | undefined,
  visit: (pos: Position) => void,
): void {
  if (!geometry) return;
  switch (geometry.type) {
    case "Point":
      visit(geometry.coordinates);
      break;
    case "MultiPoint":
    case "LineString":
      for (const pos of geometry.coordinates) visit(pos);
      break;
    case "MultiLineString":
    case "Polygon":
      for (const ring of geometry.coordinates) {
        for (const pos of ring) visit(pos);
      }
      break;
    case "MultiPolygon":
      for (const polygon of geometry.coordinates) {
        for (const ring of polygon) {
          for (const pos of ring) visit(pos);
        }
      }
      break;
    case "GeometryCollection":
      for (const child of geometry.geometries) {
        visitGeometryPositions(child, visit);
      }
      break;
  }
}

function geometryBbox(geometry: Geometry | null | undefined): Bbox | null {
  if (!geometry) return null;
  const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  visitGeometryPositions(geometry, (pos) => updateBoundsFromPosition(pos, bounds));
  if (!Number.isFinite(bounds[0])) return null;
  return bounds;
}

function bboxesOverlap(a: Bbox, b: Bbox): boolean {
  const [aw, as, ae, an] = a;
  const [bw, bs, be, bn] = b;
  if (an < bs || as > bn) return false;
  if (bw <= be) {
    return ae >= bw && aw <= be;
  }
  // Antimeridian-crossing bbox `b`: [bw, 180] U [-180, be].
  return (ae >= bw && aw <= 180) || (ae >= -180 && aw <= be);
}

/** Whether a GeoJSON geometry's bounding box intersects `bbox`. */
export function geometryIntersectsBbox(geometry: Geometry | null | undefined, bbox: Bbox): boolean {
  const gBbox = geometryBbox(geometry);
  if (!gBbox) return false;
  return bboxesOverlap(gBbox, bbox);
}

/**
 * Filter a GeoJSON FeatureCollection to features intersecting `bbox`.
 * Geometry-less features (attribute tables used by joins) are retained intact.
 */
export function filterFeatureCollectionToBbox(
  collection: FeatureCollection,
  bbox: Bbox,
): FeatureCollection {
  const features: Feature[] = [];
  for (const feature of collection.features) {
    if (!feature.geometry) {
      features.push(feature);
      continue;
    }
    if (geometryIntersectsBbox(feature.geometry, bbox)) {
      features.push(feature);
    }
  }
  return {
    type: "FeatureCollection",
    features,
  };
}

/** Compute the geographic extent of a single layer, if available. */
export function computeLayerExtent(layer: GeoLibreLayer): Bbox | null {
  if (isValidOrderedBbox(layer.source?.bounds)) {
    return [...layer.source.bounds] as Bbox;
  }
  if (isValidOrderedBbox(layer.metadata?.bounds)) {
    return [...layer.metadata.bounds] as Bbox;
  }
  if (layer.type === "image" && Array.isArray(layer.source?.coordinates)) {
    const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const corner of layer.source.coordinates) {
      if (Array.isArray(corner) && corner.length >= 2) {
        updateBoundsFromPosition(corner as Position, bounds);
      }
    }
    // Reject antimeridian-crossing image quads rather than silently cropping
    // their extent to [-180, 180], since offline packages require ordered bounds.
    if (
      Number.isFinite(bounds[0]) &&
      bounds[0] >= -180 &&
      bounds[2] <= 180 &&
      bounds[0] < bounds[2] &&
      bounds[1] < bounds[3]
    ) {
      return [bounds[0], Math.max(-90, bounds[1]), bounds[2], Math.min(90, bounds[3])];
    }
  }
  const collection = materializeLayerGeoJson(layer, { cache: true });
  if (collection && collection.features.length > 0) {
    const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const feature of collection.features) {
      visitGeometryPositions(feature.geometry, (pos) => updateBoundsFromPosition(pos, bounds));
    }
    if (Number.isFinite(bounds[0])) {
      // Pad point-only extents slightly so west < east and south < north.
      const pad = 0.005;
      const west = Math.max(-180, bounds[0] === bounds[2] ? bounds[0] - pad : bounds[0]);
      const south = Math.max(-90, bounds[1] === bounds[3] ? bounds[1] - pad : bounds[1]);
      const east = Math.min(180, bounds[0] === bounds[2] ? bounds[2] + pad : bounds[2]);
      const north = Math.min(90, bounds[1] === bounds[3] ? bounds[3] + pad : bounds[3]);
      if (west < east && south < north) {
        return [west, south, east, north];
      }
    }
  }
  return null;
}

/** Combine extents across a list of layers. */
export function computeLayersExtent(layers: readonly GeoLibreLayer[]): Bbox | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const layer of layers) {
    const extent = computeLayerExtent(layer);
    if (!extent) continue;
    if (extent[0] < west) west = extent[0];
    if (extent[1] < south) south = extent[1];
    if (extent[2] > east) east = extent[2];
    if (extent[3] > north) north = extent[3];
  }
  if (!Number.isFinite(west) || west >= east || south >= north) return null;
  return [west, south, east, north];
}

/**
 * Whether any layer in `layers` is an image overlay whose corner longitudes
 * extend outside `[-180, 180]` (crossing the antimeridian), so its extent
 * cannot be represented as a single ordered package bbox.
 */
export function hasAntimeridianImageExtent(layers: readonly GeoLibreLayer[]): boolean {
  for (const layer of layers) {
    if (layer.type !== "image" || !Array.isArray(layer.source?.coordinates)) continue;
    const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const corner of layer.source.coordinates) {
      if (Array.isArray(corner) && corner.length >= 2) {
        updateBoundsFromPosition(corner as Position, bounds);
      }
    }
    if (Number.isFinite(bounds[0]) && (bounds[0] < -180 || bounds[2] > 180)) {
      return true;
    }
  }
  return false;
}

interface CachedVectorEstimate {
  bboxKey: string;
  featureCount: number;
  bytes: number;
}

const vectorEstimateCache = new WeakMap<FeatureCollection, CachedVectorEstimate>();

function estimateFilteredVectorStats(
  collection: FeatureCollection,
  bbox: Bbox,
): { featureCount: number; bytes: number } {
  const bboxKey = `${bbox[0]},${bbox[1]},${bbox[2]},${bbox[3]}`;
  const cached = vectorEstimateCache.get(collection);
  if (cached && cached.bboxKey === bboxKey) {
    return { featureCount: cached.featureCount, bytes: cached.bytes };
  }
  const filtered = filterFeatureCollectionToBbox(collection, bbox);
  const bytes = utf8ByteLength(JSON.stringify(filtered));
  const featureCount = filtered.features.length;
  vectorEstimateCache.set(collection, { bboxKey, featureCount, bytes });
  return { featureCount, bytes };
}

/**
 * Build a pre-download summary plan: per-layer counts, estimated sizes,
 * coverage area, unsupported layer reports, and safety warnings.
 */
export function estimateOfflinePackagePlan(params: {
  layers: readonly GeoLibreLayer[];
  selectedLayerIds: ReadonlySet<string>;
  bbox: Bbox;
  minZoom: number;
  maxZoom: number;
  /** Optional pre-classified layers so UI memos avoid re-classifying unselected layers. */
  classified?: {
    supported: readonly SupportedOfflineLayer[];
    unsupported: readonly UnsupportedOfflineLayer[];
  };
}): OfflinePackagePlan {
  const { layers, selectedLayerIds, bbox, minZoom, maxZoom } = params;
  const { supported, unsupported } = params.classified ?? classifyProjectLayers(layers);

  const selectedLayers: OfflinePackageLayerEstimate[] = [];
  let totalTileCount = 0;
  let definiteTileCount = 0;
  let hasProvisionalTileJsonLayer = false;
  let totalVectorBytes = 0;
  let totalTileBytes = 0;
  let hasTileLayers = false;

  for (const entry of supported) {
    if (!selectedLayerIds.has(entry.layer.id)) continue;
    const { layer, kind } = entry;

    if (kind === "inline-vector" || kind === "remote-geojson" || kind === "feature-service") {
      const loaded = materializeLayerGeoJson(layer, { cache: true });
      const isViewportOrTruncated =
        layer.metadata?.viewportLoading === true || layer.metadata?.truncated === true;
      if (loaded && !isViewportOrTruncated) {
        const stats = estimateFilteredVectorStats(loaded, bbox);
        totalVectorBytes += stats.bytes;
        selectedLayers.push({
          layerId: layer.id,
          name: layer.name,
          type: layer.type,
          kind,
          tileCount: 0,
          featureCount: stats.featureCount,
          totalFeatureCount: loaded.features.length,
          estimatedBytes: stats.bytes,
          clampedZoomRange: null,
          isEstimateApproximate: false,
        });
      } else {
        const stats = loaded ? estimateFilteredVectorStats(loaded, bbox) : null;
        const fallbackBytes = stats
          ? Math.max(ESTIMATED_REMOTE_VECTOR_BYTES, stats.bytes)
          : ESTIMATED_REMOTE_VECTOR_BYTES;
        totalVectorBytes += fallbackBytes;
        selectedLayers.push({
          layerId: layer.id,
          name: layer.name,
          type: layer.type,
          kind,
          tileCount: 0,
          featureCount: stats ? stats.featureCount : null,
          totalFeatureCount: loaded ? loaded.features.length : null,
          estimatedBytes: fallbackBytes,
          clampedZoomRange: null,
          isEstimateApproximate: true,
        });
      }
      continue;
    }

    if (kind === "raster-tiles" || kind === "vector-tiles") {
      hasTileLayers = true;
      const clamped = clampZoomRange(minZoom, maxZoom, entry.minzoom, entry.maxzoom);
      const tileCount = clamped ? countTiles(bbox, clamped.minZoom, clamped.maxZoom) : 0;
      const bytesPerTile =
        kind === "raster-tiles" ? ESTIMATED_RASTER_TILE_BYTES : ESTIMATED_VECTOR_TILE_BYTES;
      const estimatedBytes = tileCount * bytesPerTile;
      totalTileCount += tileCount;
      const isProvisionalTileJson =
        kind === "vector-tiles" &&
        Boolean(entry.tileJsonUrl) &&
        (entry.minzoom === undefined || entry.maxzoom === undefined);
      if (isProvisionalTileJson) {
        hasProvisionalTileJsonLayer = true;
      } else {
        definiteTileCount += tileCount;
      }
      totalTileBytes += estimatedBytes;
      selectedLayers.push({
        layerId: layer.id,
        name: layer.name,
        type: layer.type,
        kind,
        tileCount,
        featureCount: null,
        totalFeatureCount: null,
        estimatedBytes,
        clampedZoomRange: clamped,
        isEstimateApproximate: true,
      });
      continue;
    }

    if (kind === "image-overlay") {
      const url = typeof layer.source?.url === "string" ? layer.source.url : "";
      const isDataUrl = url.startsWith("data:");
      const estimatedBytes = isDataUrl ? utf8ByteLength(url) : ESTIMATED_REMOTE_IMAGE_BYTES;
      totalVectorBytes += estimatedBytes;
      selectedLayers.push({
        layerId: layer.id,
        name: layer.name,
        type: layer.type,
        kind,
        tileCount: 0,
        featureCount: null,
        totalFeatureCount: null,
        estimatedBytes,
        clampedZoomRange: null,
        isEstimateApproximate: !isDataUrl,
      });
    }
  }

  const totalEstimatedBytes = totalVectorBytes + totalTileBytes;
  const warnings: OfflinePackagePlanWarning[] = [];
  if (definiteTileCount > MAX_OFFLINE_PACKAGE_TILES) {
    warnings.push("exceedsTileCap");
  } else if (totalTileCount > MAX_OFFLINE_PACKAGE_TILES && hasProvisionalTileJsonLayer) {
    warnings.push("provisionalTileCap");
  } else if (totalTileCount > WARN_OFFLINE_PACKAGE_TILES) {
    warnings.push("tooManyTiles");
  }
  if (totalEstimatedBytes > WARN_OFFLINE_PACKAGE_BYTES) {
    warnings.push("largePackage");
  }

  return {
    bbox,
    areaKm2: computeBboxAreaKm2(bbox),
    minZoom,
    maxZoom,
    hasTileLayers,
    selectedLayers,
    unsupportedLayers: unsupported.map((entry) => ({
      layerId: entry.layer.id,
      name: entry.layer.name,
      type: entry.layer.type,
      reason: entry.reason,
    })),
    totalTileCount,
    totalVectorBytes,
    totalTileBytes,
    totalEstimatedBytes,
    warnings,
  };
}

/**
 * Native Rust local data engine client for GeoLibre Desktop.
 *
 * Bridges local GeoParquet, GeoPackage, COG, and LiDAR files to Tauri's pooled
 * custom URI schemes (`local-vector://`, `local-cog://`, `local-lidar://`) so
 * multi-GB desktop datasets stream directly from Rust without WebView JSON
 * serialization or the Python sidecar.
 */

import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import { invoke } from "@tauri-apps/api/core";
import { v4 as uuidv4 } from "uuid";
import { isTauri } from "./is-tauri";
import {
  classifyNativeLocalStreamKind,
  nativeLocalCogProtocolUrl,
  nativeLocalLidarProtocolUrl,
  nativeLocalPmtilesProtocolUrl,
  nativeLocalVectorMetadataUrl,
  nativeLocalVectorTileUrl,
  nativeMbtilesProtocolUrl,
  type NativeLocalStreamKind,
  type NativeLocalVectorUrlOptions,
  type NativeMediaPlatform,
} from "./local-media-url";

/** Metadata payload served by `local-vector://localhost/metadata`. */
export interface NativeLocalVectorMetadata {
  layerName: string;
  bounds: [number, number, number, number] | null;
  featureCount: number;
  geometryType: string | null;
  fields: string[];
  minzoom: number;
  maxzoom: number;
  backend: string;
  /** Optional CRS override bound to this metadata response (propagated to tile URLs). */
  requestedCrs?: string;
}

/** Options controlling native Rust local stream resolution. */
export interface ResolveNativeLocalStreamOptions extends NativeLocalVectorUrlOptions {
  /**
   * Whether the desktop binary was built with the `native-duckdb` Cargo feature.
   * When `false` (default builds), only `.gpkg` files are resolved as
   * `local-vector://` streams; GeoParquet/FlatGeobuf/Shapefile return `null` so
   * callers fall back to another loader instead of hitting a 500 route.
   */
  nativeDuckDbAvailable?: boolean;
}

/** Descriptor for streaming any supported local geospatial file over Rust protocols. */
export interface NativeLocalStreamDescriptor {
  kind: NativeLocalStreamKind;
  url: string;
  metadataUrl?: string;
}

/**
 * Resolve the native Rust custom-protocol streaming URL(s) for a local desktop
 * geospatial file (GeoParquet, GeoPackage, FlatGeobuf, COG, LiDAR, PMTiles, MBTiles).
 */
export function resolveNativeLocalStream(
  path: string,
  options?: ResolveNativeLocalStreamOptions,
): NativeLocalStreamDescriptor | null {
  const kind = classifyNativeLocalStreamKind(path);
  if (!kind) return null;
  const platform: NativeMediaPlatform | undefined = options?.platform;
  switch (kind) {
    case "vector": {
      const isGpkg = path.trim().toLowerCase().endsWith(".gpkg");
      if (!isGpkg && !options?.nativeDuckDbAvailable) {
        return null;
      }
      return {
        kind,
        url: nativeLocalVectorTileUrl(path, options),
        metadataUrl: nativeLocalVectorMetadataUrl(path, options),
      };
    }
    case "cog":
      return { kind, url: nativeLocalCogProtocolUrl(path, platform) };
    case "lidar":
      return { kind, url: nativeLocalLidarProtocolUrl(path, platform) };
    case "pmtiles":
      return { kind, url: nativeLocalPmtilesProtocolUrl(path, platform) };
    case "mbtiles":
      return { kind, url: nativeMbtilesProtocolUrl(path, platform) };
  }
}

/**
 * Fetch TileJSON metadata from the Rust `local-vector://` protocol endpoint.
 */
export async function fetchNativeLocalVectorMetadata(
  path: string,
  options?: NativeLocalVectorUrlOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<NativeLocalVectorMetadata> {
  const capturedCrs = options?.crs?.trim() || undefined;
  const capturedLayer = options?.layer && options.layer.trim() ? options.layer : undefined;
  const capturedOptions: NativeLocalVectorUrlOptions | undefined = options
    ? {
        platform: options.platform,
        ...(capturedLayer ? { layer: capturedLayer } : {}),
        ...(capturedCrs ? { crs: capturedCrs } : {}),
      }
    : undefined;
  const url = nativeLocalVectorMetadataUrl(path, capturedOptions);
  const response = await fetchImpl(url);
  if (!response.ok) {
    const detail = await response.text().catch(() => response.statusText);
    throw new Error(`Native local vector metadata failed (${response.status}): ${detail}`);
  }
  const raw = (await response.json()) as Partial<NativeLocalVectorMetadata>;
  return {
    layerName: typeof raw.layerName === "string" && raw.layerName ? raw.layerName : "layer",
    bounds:
      Array.isArray(raw.bounds) &&
      raw.bounds.length === 4 &&
      raw.bounds.every((n) => typeof n === "number" && Number.isFinite(n))
        ? (raw.bounds as [number, number, number, number])
        : null,
    featureCount:
      typeof raw.featureCount === "number" && Number.isFinite(raw.featureCount)
        ? Math.max(0, Math.floor(raw.featureCount))
        : 0,
    geometryType: typeof raw.geometryType === "string" ? raw.geometryType : null,
    fields: Array.isArray(raw.fields)
      ? raw.fields.filter((f): f is string => typeof f === "string")
      : [],
    minzoom: typeof raw.minzoom === "number" && Number.isFinite(raw.minzoom) ? raw.minzoom : 0,
    maxzoom: typeof raw.maxzoom === "number" && Number.isFinite(raw.maxzoom) ? raw.maxzoom : 16,
    backend: typeof raw.backend === "string" ? raw.backend : "rust-local-vector",
    ...(capturedCrs ? { requestedCrs: capturedCrs } : {}),
  };
}

function normalizeGeometryFamily(raw: string | null): "point" | "line" | "polygon" | undefined {
  if (!raw) return undefined;
  const upper = raw.toUpperCase();
  if (upper.includes("POLYGON")) return "polygon";
  if (upper.includes("LINE")) return "line";
  if (upper.includes("POINT")) return "point";
  return undefined;
}

/**
 * Construct a `vector-tiles` {@link GeoLibreLayer} backed directly by Rust's
 * `local-vector://` MVT v2 tile streamer so multi-GB local GeoParquet and
 * GeoPackage files render in MapLibre with zero WebView feature serialization.
 */
export function buildNativeLocalVectorTileLayer(
  name: string,
  path: string,
  metadata: NativeLocalVectorMetadata,
  options?: NativeLocalVectorUrlOptions,
): GeoLibreLayer {
  const effectiveOptions: NativeLocalVectorUrlOptions = {
    ...options,
    layer: options?.layer && options.layer.trim() ? options.layer : metadata.layerName,
    crs: options?.crs?.trim() || metadata.requestedCrs,
  };
  const tileUrl = nativeLocalVectorTileUrl(path, effectiveOptions);
  const geometryFamily = normalizeGeometryFamily(metadata.geometryType);
  return {
    id: uuidv4(),
    name,
    type: "vector-tiles",
    source: {
      type: "vector",
      tiles: [tileUrl],
      sourceLayer: metadata.layerName,
      minzoom: metadata.minzoom,
      maxzoom: metadata.maxzoom,
      ...(metadata.bounds ? { bounds: metadata.bounds } : {}),
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    sourcePath: path,
    metadata: {
      sourceKind: "native-local-vector",
      sourceLayer: metadata.layerName,
      sourceLayers: [metadata.layerName],
      backend: metadata.backend,
      featureCount: metadata.featureCount,
      fields: metadata.fields,
      ...(metadata.bounds ? { bounds: metadata.bounds } : {}),
      ...(geometryFamily ? { geometryType: geometryFamily } : {}),
    },
  };
}

/**
 * Whether any layer in the active workspace streams tiles from Rust's
 * `local-vector://` protocol.
 */
export function hasNativeLocalVectorLayers(layers: readonly GeoLibreLayer[]): boolean {
  return layers.some((layer) => {
    if (layer.metadata?.sourceKind === "native-local-vector") return true;
    const tiles =
      layer.source && "tiles" in layer.source && Array.isArray(layer.source.tiles)
        ? layer.source.tiles
        : undefined;
    return (
      tiles?.some(
        (url) =>
          typeof url === "string" &&
          (url.startsWith("local-vector://") || url.startsWith("http://local-vector.localhost/")),
      ) ?? false
    );
  });
}

/**
 * Advance the Rust `local-vector://` viewport generation and actively interrupt
 * any stale in-flight SQLite or DuckDB tile queries from earlier generations.
 */
export async function cancelLocalVectorTiles(generation?: number): Promise<number> {
  if (generation !== undefined) {
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new RangeError(`Invalid local-vector viewport generation: ${String(generation)}`);
    }
  }
  if (!isTauri()) return 0;
  return invoke<number>(
    "cancel_local_vector_tiles",
    generation !== undefined ? { generation } : {},
  );
}

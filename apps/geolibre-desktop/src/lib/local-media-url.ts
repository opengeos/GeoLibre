/**
 * Foundational platform-aware URL builders for Tauri's pooled custom URI scheme
 * handlers (`mbtiles`, `local-pmtiles`, and `local-cog`) that serve local tiles
 * and HTTP byte-range media directly from Rust without JSON IPC serialization
 * overhead. These helpers expose the protocol URL contract for layer loaders
 * adopting native protocol streaming.
 *
 * Tauri v2 serves custom URI schemes over `http://<scheme>.localhost` on
 * Windows (WebView2) and Android, and `<scheme>://localhost` on macOS, Linux,
 * and iOS.
 */

export type NativeMediaPlatform = "windows" | "android" | "macos" | "linux" | "ios";

/** Whether the active webview dispatches custom Tauri protocols over `http://<scheme>.localhost`. */
export function usesLocalhostCustomSchemeOrigin(platform?: NativeMediaPlatform): boolean {
  if (platform) return platform === "windows" || platform === "android";
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent ?? "";
  const navPlatform = navigator.platform ?? "";
  // navigator.platform is "Win32" or "Win64" on Windows. Unanchored, the
  // pattern also matched the "Darwin" that happy-dom reports on a macOS host.
  return /Android/i.test(ua) || /^Win/i.test(navPlatform) || /Windows/i.test(ua);
}

function nativeProtocolOrigin(scheme: string, platform?: NativeMediaPlatform): string {
  return usesLocalhostCustomSchemeOrigin(platform)
    ? `http://${scheme}.localhost`
    : `${scheme}://localhost`;
}

/**
 * Build a custom-protocol tile URL template for a local `.mbtiles` archive
 * served by the pooled Tauri `mbtiles` handler, preserving `{z}/{x}/{y}`
 * coordinate placeholders.
 */
export function nativeMbtilesProtocolUrl(path: string, platform?: NativeMediaPlatform): string {
  return `${nativeProtocolOrigin("mbtiles", platform)}/tile/{z}/{x}/{y}?path=${encodeURIComponent(path)}`;
}

/**
 * Build a custom-protocol URL for a local `.pmtiles` archive served with HTTP
 * `Range` (`206 Partial Content`) support by the pooled Tauri `local-pmtiles`
 * handler (distinct from MapLibre's `pmtiles://` protocol).
 */
export function nativeLocalPmtilesProtocolUrl(
  path: string,
  platform?: NativeMediaPlatform,
): string {
  return `${nativeProtocolOrigin("local-pmtiles", platform)}/file?path=${encodeURIComponent(path)}`;
}

/**
 * Build a custom-protocol URL for a local Cloud-Optimized GeoTIFF served with
 * HTTP `Range` (`206 Partial Content`) support by the pooled Tauri `local-cog`
 * handler.
 */
export function nativeLocalCogProtocolUrl(path: string, platform?: NativeMediaPlatform): string {
  return `${nativeProtocolOrigin("local-cog", platform)}/file?path=${encodeURIComponent(path)}`;
}

/**
 * Build a custom-protocol URL for a local LiDAR / point-cloud file (`.copc.laz`,
 * `.laz`, `.las`, `.ply`, `.ept.json`) served with HTTP `Range` (`206 Partial Content`)
 * support by the pooled Tauri `local-lidar` handler.
 */
export function nativeLocalLidarProtocolUrl(path: string, platform?: NativeMediaPlatform): string {
  return `${nativeProtocolOrigin("local-lidar", platform)}/file?path=${encodeURIComponent(path)}`;
}

export interface NativeLocalVectorUrlOptions {
  /** Optional named feature layer inside a multi-layer container (e.g. GeoPackage). */
  layer?: string;
  /** Optional source CRS override (e.g. `"EPSG:3857"`). */
  crs?: string;
  /** Optional viewport generation counter used to cancel superseded tile queries. */
  gen?: number;
  platform?: NativeMediaPlatform;
}

function appendVectorQueryParams(path: string, options?: NativeLocalVectorUrlOptions): string {
  const params = new URLSearchParams();
  params.set("path", path);
  if (options?.layer && options.layer.trim()) params.set("layer", options.layer);
  if (options?.crs && options.crs.trim()) params.set("crs", options.crs.trim());
  if (
    typeof options?.gen === "number" &&
    Number.isInteger(options.gen) &&
    options.gen >= 0 &&
    Number.isSafeInteger(options.gen)
  ) {
    params.set("gen", String(options.gen));
  }
  return params.toString();
}

/**
 * Build a custom-protocol MVT v2 PBF tile URL template for a local GeoParquet,
 * GeoPackage, FlatGeobuf, or Shapefile dataset served directly from Rust over
 * `local-vector://`, preserving `{z}/{x}/{y}` placeholders.
 */
export function nativeLocalVectorTileUrl(
  path: string,
  options?: NativeLocalVectorUrlOptions,
): string {
  const origin = nativeProtocolOrigin("local-vector", options?.platform);
  return `${origin}/tile/{z}/{x}/{y}.pbf?${appendVectorQueryParams(path, options)}`;
}

/**
 * Build a custom-protocol metadata URL (`local-vector://localhost/metadata`)
 * returning TileJSON bounds, feature count, geometry type, and field names.
 */
export function nativeLocalVectorMetadataUrl(
  path: string,
  options?: NativeLocalVectorUrlOptions,
): string {
  const origin = nativeProtocolOrigin("local-vector", options?.platform);
  return `${origin}/metadata?${appendVectorQueryParams(path, options)}`;
}

/**
 * Build a custom-protocol URL for a short-lived temporary export file served
 * with HTTP `Range` (`206 Partial Content`) support over `local-media://`
 * (e.g. large DuckDB FlatGeobuf exports).
 */
export function nativeLocalMediaExportUrl(
  token: string,
  filename?: string,
  platform?: NativeMediaPlatform,
): string {
  const origin = nativeProtocolOrigin("local-media", platform);
  const encodedToken = encodeURIComponent(token);
  const cleanName = filename?.trim();
  if (cleanName) {
    return `${origin}/export/${encodedToken}/${encodeURIComponent(cleanName)}`;
  }
  return `${origin}/export/${encodedToken}`;
}

export type NativeLocalStreamKind = "vector" | "cog" | "lidar" | "pmtiles" | "mbtiles";

/**
 * Classify a local file path into its native Rust streaming protocol kind, or
 * `null` when the extension is not served by a pooled custom URI scheme.
 */
export function classifyNativeLocalStreamKind(path: string): NativeLocalStreamKind | null {
  const lower = path.trim().toLowerCase();
  const basename = lower.split(/[\\/]/).pop() ?? "";
  if (
    lower.endsWith(".parquet") ||
    lower.endsWith(".geoparquet") ||
    lower.endsWith(".gpkg") ||
    lower.endsWith(".fgb") ||
    lower.endsWith(".shp")
  ) {
    return "vector";
  }
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) return "cog";
  if (
    lower.endsWith(".copc.laz") ||
    lower.endsWith(".laz") ||
    lower.endsWith(".las") ||
    lower.endsWith(".ply") ||
    lower.endsWith(".ept.json") ||
    basename === "ept.json"
  ) {
    return "lidar";
  }
  if (lower.endsWith(".pmtiles")) return "pmtiles";
  if (lower.endsWith(".mbtiles")) return "mbtiles";
  return null;
}

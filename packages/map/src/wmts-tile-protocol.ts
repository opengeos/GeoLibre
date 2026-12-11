/**
 * Custom MapLibre protocol (`geolibre-wmts://`) that composites OGC WMTS tiles
 * from an advertised {@link WmtsLayerConfig} onto MapLibre's active tile grid
 * (either default Web Mercator or a custom projected CRS such as EPSG:2056).
 *
 * Respects the advertised TileMatrix identifiers, scale denominators /
 * resolutions, origins, tile sizes, matrix dimensions, and `TileMatrixLimits`.
 * Requested tiles outside the advertised matrix bounds return an empty buffer
 * so out-of-range HTTP 400 errors are never sent.
 */

import {
  WEB_MERCATOR_TILE_MATRIX_SET,
  isWmtsLayerConfig,
  mapTileCrsBounds,
  standardWebMercatorTileUrl,
  wmtsTilesCoveringBbox,
  type GeoLibreLayer,
  type MapCrsTileMatrixSet,
  type WmtsLayerConfig,
} from "@geolibre/core";
import { addProtocol, type RequestParameters } from "maplibre-gl";
import { getActiveMapCrs } from "./active-map-crs";
import { hasRegisteredProtocol } from "./protocol-tiles";
import type * as maplibregl from "maplibre-gl";

export const WMTS_TILE_PROTOCOL = "geolibre-wmts";

/** Dev-server proxy path for WMTS tiles and GetCapabilities on the web build. */
export const WMTS_PROXY_PATH = "/__geolibre_wmts_proxy";

export interface RegisteredWmtsSource {
  config: WmtsLayerConfig;
  targetMatrixSet: MapCrsTileMatrixSet;
  tileSize: number;
}

const wmtsRegistry = new Map<string, RegisteredWmtsSource>();

export type WmtsTileFetcher = (url: string, signal: AbortSignal) => Promise<ArrayBuffer | null>;

let customTileFetcher: WmtsTileFetcher | null = null;

/**
 * Override how `geolibre-wmts://` fetches upstream tile bytes (e.g. Tauri's
 * CORS-exempt native HTTP client on desktop, or a test stub).
 */
export function setWmtsTileFetcher(fetcher: WmtsTileFetcher | null): void {
  customTileFetcher = fetcher;
}

function encodeKey(layerId: string, crsCode: string, config: WmtsLayerConfig): string {
  // Include style/format/matrixSet/CRS so changing any of them yields a new
  // MapLibre tile URL and invalidates stale cached tiles.
  const dimPart = config.dimensions
    ? Object.entries(config.dimensions)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(",")
    : "";
  return `${layerId}|${crsCode}|${config.layer}|${config.style}|${config.format}|${config.tileMatrixSetId}|${dimPart}`;
}

/** Register a WMTS TileMatrixSet config for MapLibre's `geolibre-wmts://` protocol. */
export function registerWmtsTileSource(
  layerId: string,
  crsCode: string,
  config: WmtsLayerConfig,
  targetMatrixSet: MapCrsTileMatrixSet,
  tileSize = 256,
): string {
  const key = encodeKey(layerId, crsCode, config);
  wmtsRegistry.set(key, { config, targetMatrixSet, tileSize });
  ensureWmtsTileProtocol();
  return `${WMTS_TILE_PROTOCOL}://tile/${encodeURIComponent(key)}/{z}/{x}/{y}`;
}

/** Parse a `geolibre-wmts://tile/<encodedKey>/<z>/<x>/<y>` request URL. */
export function parseWmtsProtocolUrl(
  requestUrl: string,
): { key: string; z: number; x: number; y: number } | null {
  const prefix = `${WMTS_TILE_PROTOCOL}://tile/`;
  if (!requestUrl.startsWith(prefix)) return null;
  const rest = requestUrl.slice(prefix.length).split("?")[0];
  const parts = rest.split("/");
  if (parts.length !== 4) return null;
  let key: string;
  try {
    key = decodeURIComponent(parts[0]);
  } catch {
    return null;
  }
  const z = Number.parseInt(parts[1], 10);
  const x = Number.parseInt(parts[2], 10);
  const y = Number.parseInt(parts[3], 10);
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) return null;
  if (z < 0 || x < 0 || y < 0) return null;
  return { key, z, x, y };
}

const WMTS_DEV_PROXY_PATH = "/__geolibre_wmts_proxy";

function isViteDevOrigin(): boolean {
  try {
    const meta = import.meta as unknown as { env?: { DEV?: boolean } };
    if (meta.env?.DEV) return true;
  } catch {
    // Non-Vite runtime (Node tests).
  }
  return false;
}

function proxiedDevWmtsUrl(url: string): string {
  if (isViteDevOrigin() && /^https?:\/\//i.test(url)) {
    return `${WMTS_DEV_PROXY_PATH}?url=${encodeURIComponent(url)}`;
  }
  return url;
}

async function defaultFetchTileBytes(
  url: string,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  const response = await fetch(proxiedDevWmtsUrl(url), { signal });
  if (response.status === 204 || response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`WMTS tile request failed with HTTP ${response.status}`);
  }
  return response.arrayBuffer();
}

/**
 * Fetch a single WMTS tile using the configured desktop transport (when
 * installed), the Vite dev proxy (in dev server), or direct browser `fetch`.
 * Shared by MapLibre's `geolibre-wmts://` protocol and the ArcGIS WMTS adapter.
 */
export function fetchWmtsTileBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
  return (customTileFetcher ?? defaultFetchTileBytes)(url, signal);
}

async function decodeTileImage(bytes: ArrayBuffer): Promise<ImageBitmap | null> {
  if (bytes.byteLength === 0) return null;
  if (typeof createImageBitmap !== "function") return null;
  try {
    return await createImageBitmap(new Blob([bytes]));
  } catch {
    return null;
  }
}

async function compositeTilesToBuffer(
  targetBbox: [number, number, number, number],
  tileSize: number,
  tiles: Array<{ bbox: [number, number, number, number]; bitmap: ImageBitmap }>,
): Promise<ArrayBuffer> {
  const targetWidth = targetBbox[2] - targetBbox[0];
  const targetHeight = targetBbox[3] - targetBbox[1];
  if (!(targetWidth > 0) || !(targetHeight > 0)) return new ArrayBuffer(0);

  const drawOnto = (ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) => {
    ctx.clearRect(0, 0, tileSize, tileSize);
    for (const tile of tiles) {
      const dx = ((tile.bbox[0] - targetBbox[0]) / targetWidth) * tileSize;
      const dy = ((targetBbox[3] - tile.bbox[3]) / targetHeight) * tileSize;
      const dw = ((tile.bbox[2] - tile.bbox[0]) / targetWidth) * tileSize;
      const dh = ((tile.bbox[3] - tile.bbox[1]) / targetHeight) * tileSize;
      ctx.drawImage(tile.bitmap, dx, dy, dw, dh);
    }
  };

  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(tileSize, tileSize);
    const ctx = canvas.getContext("2d");
    if (!ctx) return new ArrayBuffer(0);
    drawOnto(ctx);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return blob.arrayBuffer();
  }

  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = tileSize;
    canvas.height = tileSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) return new ArrayBuffer(0);
    drawOnto(ctx);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? blob.arrayBuffer() : new ArrayBuffer(0);
  }

  return new ArrayBuffer(0);
}

/**
 * Protocol handler for `geolibre-wmts://` tile requests. Exported for unit
 * testing with mock fetchers.
 */
export async function wmtsProtocolHandler(
  params: RequestParameters,
  abortController: AbortController,
  fetcherOverride?: WmtsTileFetcher,
): Promise<{ data: ArrayBuffer }> {
  const parsed = parseWmtsProtocolUrl(params.url);
  if (!parsed) return { data: new ArrayBuffer(0) };

  const entry = wmtsRegistry.get(parsed.key);
  if (!entry) return { data: new ArrayBuffer(0) };

  const { bbox, resolution } = mapTileCrsBounds(
    entry.targetMatrixSet,
    parsed.z,
    parsed.x,
    parsed.y,
    entry.tileSize,
  );
  const plan = wmtsTilesCoveringBbox(entry.config, bbox, resolution);
  if (!plan || plan.tiles.length === 0) {
    return { data: new ArrayBuffer(0) };
  }

  const fetchTile = fetcherOverride ?? customTileFetcher ?? defaultFetchTileBytes;

  // Fast path: 1-to-1 exact tile alignment returns the raw image bytes with zero canvas overhead.
  if (plan.tiles.length === 1) {
    const single = plan.tiles[0];
    const tolX = (bbox[2] - bbox[0]) * 1e-4;
    const tolY = (bbox[3] - bbox[1]) * 1e-4;
    if (
      Math.abs(single.bbox[0] - bbox[0]) <= tolX &&
      Math.abs(single.bbox[1] - bbox[1]) <= tolY &&
      Math.abs(single.bbox[2] - bbox[2]) <= tolX &&
      Math.abs(single.bbox[3] - bbox[3]) <= tolY
    ) {
      const bytes = await fetchTile(single.url, abortController.signal);
      return { data: bytes ?? new ArrayBuffer(0) };
    }
  }

  const settled = await Promise.allSettled(
    plan.tiles.map(async (tile) => {
      // `defaultFetchTileBytes` already maps HTTP 204/404 to `null`. Let
      // transient network/5xx errors reject so MapLibre retries instead of
      // caching a permanent blank composite tile.
      const bytes = await fetchTile(tile.url, abortController.signal);
      if (!bytes || bytes.byteLength === 0) return null;
      const bitmap = await decodeTileImage(bytes);
      return bitmap ? { bbox: tile.bbox, bitmap } : null;
    }),
  );

  const valid: Array<{ bbox: [number, number, number, number]; bitmap: ImageBitmap }> = [];
  let firstError: unknown = null;
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      if (outcome.value) valid.push(outcome.value);
    } else if (firstError === null) {
      firstError = outcome.reason;
    }
  }

  if (firstError !== null || abortController.signal.aborted) {
    for (const item of valid) item.bitmap.close?.();
    throw firstError ?? abortController.signal.reason;
  }

  if (valid.length === 0) return { data: new ArrayBuffer(0) };

  try {
    const data = await compositeTilesToBuffer(bbox, entry.tileSize, valid);
    return { data };
  } finally {
    for (const item of valid) item.bitmap.close?.();
  }
}

/** Register the `geolibre-wmts://` protocol with MapLibre once per page. */
export function ensureWmtsTileProtocol(): void {
  if (hasRegisteredProtocol(WMTS_TILE_PROTOCOL)) return;
  addProtocol(WMTS_TILE_PROTOCOL, (params, abortController) =>
    wmtsProtocolHandler(params, abortController),
  );
}

/**
 * Resolve the tile URLs MapLibre should request for a WMTS layer carrying a
 * parsed {@link WmtsLayerConfig}.
 *
 * Returns `null` for legacy template-only WMTS layers (no `source.wmts`) so
 * they keep their existing template behavior. Returns `[]` when the layer's
 * TileMatrixSet CRS does not match the map's active CRS (preventing mismatched
 * tile indices and HTTP 400 responses).
 */
export function wmtsRenderableTilesForMap(
  map: maplibregl.Map,
  layer: GeoLibreLayer,
): string[] | null {
  if (layer.type !== "wmts" || !isWmtsLayerConfig(layer.source.wmts)) return null;
  const config = layer.source.wmts;
  const activeCrs = getActiveMapCrs(map);
  const activeCode = activeCrs ? activeCrs.code.toUpperCase() : "EPSG:3857";
  const layerCode = config.epsgCode?.toUpperCase() ?? null;

  if (!layerCode || layerCode !== activeCode) {
    return [];
  }

  // Standard Web Mercator TileMatrixSet on a Web Mercator map without a custom
  // desktop or dev-proxy tile transport: use direct {z}/{x}/{y} tiles without
  // protocol overhead. When a custom fetcher (Tauri native HTTP) or Vite dev
  // proxy is active, keep aligned tiles on `geolibre-wmts://` (its 1-to-1 fast
  // path returns raw bytes without canvas compositing) so CORS-less services render.
  if (!activeCrs && !customTileFetcher && !isViteDevOrigin()) {
    const directUrl = standardWebMercatorTileUrl(config);
    if (directUrl) return [directUrl];
  }

  const targetMatrixSet = activeCrs?.tileMatrixSet ?? WEB_MERCATOR_TILE_MATRIX_SET;
  const tileSize =
    typeof layer.source.tileSize === "number" && layer.source.tileSize > 0
      ? layer.source.tileSize
      : config.tileWidth || 256;
  return [registerWmtsTileSource(layer.id, activeCode, config, targetMatrixSet, tileSize)];
}

/** Clear registered WMTS sources (intended for unit tests). */
export function resetWmtsTileRegistry(): void {
  wmtsRegistry.clear();
}

/**
 * Configurable elevation tile sources for Quick Analysis (issue #4166).
 *
 * Viewshed (`terrain-viewshed.ts`) and Line of Sight (`line-of-sight.ts`) both
 * sample elevation on a Web Mercator slippy-map tile grid. This module provides
 * a single {@link TerrainElevationProvider} abstraction so both tools can read
 * from:
 *
 *  - Terrarium RGB PNG tiles (default AWS Terrain Tiles or custom XYZ/WMTS)
 *  - Mapbox Terrain-RGB PNG/WebP tiles
 *  - Numerical GeoTIFF elevation tiles (float/int)
 *  - OGC WMTS services carrying numerical elevation tiles (RESTful or KVP,
 *    including custom TileMatrixSet identifiers and limits)
 *  - Any custom tile producer such as a local/remote COG DEM reader or the
 *    active 3D terrain source
 */

import {
  mapTileCrsBounds,
  standardWebMercatorTileUrl,
  WEB_MERCATOR_TILE_MATRIX_SET,
  wmtsTilesCoveringBbox,
  type WmtsLayerConfig,
} from "@geolibre/core";

/** Supported pixel encodings for tiled numerical elevation services. */
export type TerrainTileEncoding = "terrarium" | "mapbox" | "geotiff";

/** Provenance recorded on analysis results (such as Viewshed layers, #4182). */
export interface TerrainElevationSourceMetadata {
  /** Short identifier (e.g. "terrarium", "mapbox", "geotiff", "cog", "wmts", "terrain3d"). */
  identifier: string;
  /** Source URL, URL template, layer label, or local file name (redacted when persisted). */
  urlTemplate: string;
}

/** A decoded single-band elevation tile in metres. */
export interface DecodedElevationTile {
  width: number;
  height: number;
  /** Row-major elevation values in metres (`NaN` for nodata or outside coverage). */
  values: Float32Array;
}

/** Machine-readable codes for fatal {@link TerrainSourceError} failures. */
export type TerrainSourceErrorCode =
  | "unsupported-wmts-crs"
  | "wmts-crs-unresolved"
  | "wmts-crs-transform-failed"
  | "tile-auth-rejected";

/** Interpolation metadata carried by {@link TerrainSourceError}. */
export interface TerrainSourceErrorParams {
  crs?: string;
  status?: number;
}

/**
 * Fatal error in a configured terrain elevation source (such as an unsupported
 * WMTS CRS or HTTP 401/403 rejection) that must surface to the caller rather
 * than degrading as a missing tile.
 */
export class TerrainSourceError extends Error {
  readonly code: TerrainSourceErrorCode;
  readonly params?: TerrainSourceErrorParams;

  constructor(code: TerrainSourceErrorCode, message: string, params?: TerrainSourceErrorParams) {
    super(message);
    this.name = "TerrainSourceError";
    this.code = code;
    this.params = params;
  }
}

/** A unified elevation tile provider consumed by Quick Analysis tools. */
export interface TerrainElevationProvider {
  /** Pixel width/height of each fetched tile. Defaults to 256. */
  tileSize?: number;
  /** Maximum Web Mercator slippy-map zoom to request. Defaults to 15. */
  maxZoom?: number;
  /**
   * Value used for tiles that fail to load during viewshed DEM assembly:
   * `"zero"` preserves legacy default Terrarium graceful degradation, while
   * `"nan"` (the default for custom providers) keeps missing/out-of-footprint
   * tiles as `NaN` so partial DEMs never invent sea-level ground.
   */
  missingTileValue?: "zero" | "nan";
  /** Provenance recorded on outputs such as Viewshed layers. */
  metadata: TerrainElevationSourceMetadata;
  /**
   * Fetch or render one Web Mercator tile `(z, x, y)` as row-major elevations
   * in metres (`Float32Array`), using `NaN` for nodata/outside pixels.
   */
  fetchTile: (
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal,
  ) => Promise<DecodedElevationTile | null>;
  /** Optional cleanup hook when the caller owns a temporary provider. */
  dispose?: () => void;
}

/** Custom byte fetcher for tile HTTP requests (e.g. Tauri CORS-exempt client or test stub). */
export type TerrainTileBytesFetcher = (
  url: string,
  signal: AbortSignal,
) => Promise<ArrayBuffer | null>;

/** Default per-tile network timeout, matching `TILE_FETCH_TIMEOUT_MS`. */
export const DEFAULT_TERRAIN_TILE_TIMEOUT_MS = 15_000;

/**
 * Decode a Terrarium RGB triple to elevation in metres:
 * `(R * 256 + G + B / 256) - 32768`.
 */
export function decodeTerrariumElevation(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/**
 * Decode a Mapbox Terrain-RGB triple to elevation in metres:
 * `-10000 + ((R * 256 * 256 + G * 256 + B) * 0.1)`.
 */
export function decodeMapboxTerrainElevation(r: number, g: number, b: number): number {
  return -10000 + (r * 65536 + g * 256 + b) * 0.1;
}

/**
 * Decode RGBA image bytes into elevations in metres for a colour-encoded DEM tile.
 * Fully transparent pixels (`alpha === 0`) decode as `NaN` so nodata masks in
 * PNG/WebP tiles are preserved instead of turning into deep pits.
 */
export function decodeElevationRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  encoding: "terrarium" | "mapbox",
): Float32Array {
  const elevations = new Float32Array(width * height);
  const decode = encoding === "mapbox" ? decodeMapboxTerrainElevation : decodeTerrariumElevation;
  for (let i = 0; i < elevations.length; i += 1) {
    const offset = i * 4;
    if (data[offset + 3] === 0) {
      elevations[i] = Number.NaN;
      continue;
    }
    elevations[i] = decode(data[offset], data[offset + 1], data[offset + 2]);
  }
  return elevations;
}

/** Decode a Terrarium RGBA tile into elevations (back-compatible wrapper). */
export function decodeTerrariumRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Float32Array {
  const elevations = new Float32Array(width * height);
  for (let i = 0; i < elevations.length; i += 1) {
    const offset = i * 4;
    elevations[i] = decodeTerrariumElevation(data[offset], data[offset + 1], data[offset + 2]);
  }
  return elevations;
}

/** Decode a Mapbox Terrain-RGB RGBA tile into elevations. */
export function decodeMapboxTerrainRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Float32Array {
  return decodeElevationRgba(data, width, height, "mapbox");
}

function isGeoTiffNodata(value: number, nodata: number | null): boolean {
  if (!Number.isFinite(value)) return true;
  if (nodata === null) return false;
  return value === nodata || Math.fround(value) === Math.fround(nodata);
}

/**
 * Decode a single-band numerical GeoTIFF tile buffer into elevations in metres,
 * normalizing declared nodata pixels to `NaN`.
 */
export async function decodeGeoTiffTileBytes(
  buffer: ArrayBuffer,
): Promise<DecodedElevationTile | null> {
  if (buffer.byteLength === 0) return null;
  try {
    const { readRasterData } = await import("./raster-client");
    const raster = await readRasterData(buffer, { samples: [0] });
    const band = raster.bands[0];
    if (!band || raster.width <= 0 || raster.height <= 0) return null;
    const values = new Float32Array(raster.width * raster.height);
    const nodata = raster.nodata;
    for (let i = 0; i < values.length; i += 1) {
      const value = band[i];
      values[i] = isGeoTiffNodata(value, nodata) ? Number.NaN : value;
    }
    return { width: raster.width, height: raster.height, values };
  } catch {
    return null;
  }
}

/** Decode raw tile bytes (PNG/WebP RGB or numerical GeoTIFF) into elevations. */
export async function decodeElevationTileBytes(
  bytes: ArrayBuffer,
  encoding: TerrainTileEncoding,
): Promise<DecodedElevationTile | null> {
  if (bytes.byteLength === 0) return null;
  if (encoding === "geotiff") {
    return decodeGeoTiffTileBytes(bytes);
  }
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
    return null;
  }
  try {
    const bitmap = await createImageBitmap(new Blob([bytes]));
    try {
      const width = bitmap.width;
      const height = bitmap.height;
      if (width <= 0 || height <= 0) return null;
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, width, height);
      const values =
        encoding === "terrarium"
          ? decodeElevationRgba(data, width, height, "terrarium")
          : decodeElevationRgba(data, width, height, "mapbox");
      return { width, height, values };
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}

/**
 * Expand XYZ (`{z}`, `{x}`, `{y}`, `{-y}`) and OGC WMTS (`{TileMatrix}`,
 * `{TileCol}`, `{TileRow}`) placeholders in a tile URL template.
 */
export function formatTerrainTileUrl(template: string, z: number, x: number, y: number): string {
  const tmsY = Math.pow(2, z) - 1 - y;
  return template
    .replace(/\{z\}/gi, String(z))
    .replace(/\{x\}/gi, String(x))
    .replace(/\{-y\}/gi, String(tmsY))
    .replace(/\{y\}/gi, String(y))
    .replace(/\{tilematrix\}/gi, String(z))
    .replace(/\{tilecol\}/gi, String(x))
    .replace(/\{tilerow\}/gi, String(y));
}

/** Fetch raw tile bytes with a per-request timeout composed with the caller's signal. */
export async function fetchTileBytesWithTimeout(
  url: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_TERRAIN_TILE_TIMEOUT_MS,
  fetchBytes?: TerrainTileBytesFetcher,
): Promise<ArrayBuffer | null> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  let composed: AbortSignal = timeout.signal;
  let onCallerAbort: (() => void) | null = null;
  if (signal) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
      composed = AbortSignal.any([signal, timeout.signal]);
    } else if (signal.aborted) {
      timeout.abort();
    } else {
      onCallerAbort = () => timeout.abort();
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  try {
    if (fetchBytes) {
      return await fetchBytes(url, composed);
    }
    const response = await fetch(url, { signal: composed });
    if (response.status === 401 || response.status === 403) {
      throw new TerrainSourceError(
        "tile-auth-rejected",
        `Elevation tile service rejected the request (HTTP ${response.status}).`,
        { status: response.status },
      );
    }
    if (!response.ok) return null;
    return await response.arrayBuffer();
  } catch (error) {
    if (error instanceof TerrainSourceError) throw error;
    if (error instanceof Error) {
      const authMatch = /\bHTTP (401|403)\b/.exec(error.message);
      if (authMatch) {
        throw new TerrainSourceError("tile-auth-rejected", error.message, {
          status: Number(authMatch[1]),
        });
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
    if (onCallerAbort && signal) signal.removeEventListener("abort", onCallerAbort);
  }
}

export interface TileTerrainProviderOptions {
  /** Tile URL template containing XYZ or WMTS placeholders. */
  tileUrl: string;
  /** Pixel encoding of the returned tiles. Defaults to `"terrarium"`. */
  encoding?: TerrainTileEncoding;
  /** Expected tile width/height in pixels. Defaults to 256. */
  tileSize?: number;
  /** Maximum zoom level offered by the service. Defaults to 15. */
  maxZoom?: number;
  /** How failed tiles are filled during viewshed assembly (`"nan"` by default). */
  missingTileValue?: "zero" | "nan";
  /** Provenance identifier recorded on outputs. Defaults to `encoding`. */
  identifier?: string;
  /** Optional custom tile byte fetcher (e.g. Tauri CORS-exempt WMTS fetcher). */
  fetchBytes?: TerrainTileBytesFetcher;
  /** Per-tile request timeout in milliseconds. */
  timeoutMs?: number;
}

/**
 * Build a {@link TerrainElevationProvider} backed by an XYZ or WMTS tile URL
 * template carrying Terrarium, Mapbox Terrain-RGB, or GeoTIFF elevations.
 */
export function createTileTerrainProvider(
  options: TileTerrainProviderOptions,
): TerrainElevationProvider {
  const encoding = options.encoding ?? "terrarium";
  const tileSize = options.tileSize ?? 256;
  const maxZoom = options.maxZoom ?? 15;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TERRAIN_TILE_TIMEOUT_MS;
  return {
    tileSize,
    maxZoom,
    ...(options.missingTileValue ? { missingTileValue: options.missingTileValue } : {}),
    metadata: {
      identifier: options.identifier ?? encoding,
      urlTemplate: options.tileUrl,
    },
    fetchTile: async (z, x, y, signal) => {
      const url = formatTerrainTileUrl(options.tileUrl, z, x, y);
      const bytes = await fetchTileBytesWithTimeout(url, signal, timeoutMs, options.fetchBytes);
      if (!bytes) return null;
      return decodeElevationTileBytes(bytes, encoding);
    },
  };
}

export interface WmtsLayerTerrainProviderOptions {
  /** Parsed OGC WMTS configuration from a project WMTS layer. */
  config: WmtsLayerConfig;
  /** Elevation encoding of the WMTS layer's tiles. */
  encoding: TerrainTileEncoding;
  /** Optional custom tile byte fetcher (e.g. Tauri CORS-exempt client). */
  fetchBytes?: TerrainTileBytesFetcher;
  /** Provenance identifier recorded on outputs. Defaults to `"wmts"`. */
  identifier?: string;
  /** Display URL or label recorded in provenance. Defaults to `config.tileUrlTemplate`. */
  urlTemplate?: string;
  /** Per-tile request timeout in milliseconds. */
  timeoutMs?: number;
}

const EARTH_RADIUS_MERCATOR = 6_378_137;
const WEB_MERCATOR_HALF_WORLD = Math.PI * EARTH_RADIUS_MERCATOR;
/** Standardized OGC WMTS scale denominator for Web Mercator zoom 0 at 256 px tiles. */
const WEB_MERCATOR_ZOOM0_SCALE_DENOM = (WEB_MERCATOR_HALF_WORLD * 2) / (256 * 0.00028);

function mercatorToLngLat(mx: number, my: number): [number, number] {
  const lng = (mx / WEB_MERCATOR_HALF_WORLD) * 180;
  const lat = (Math.atan(Math.sinh(my / EARTH_RADIUS_MERCATOR)) * 180) / Math.PI;
  return [lng, lat];
}

/**
 * Derive the effective Web Mercator max zoom from a WMTS layer's advertised
 * TileMatrix resolutions rather than counting `tileMatrices.length` (so a
 * partial zoom pyramid such as matrices 10..15 yields maxZoom 15, not 5).
 */
export function wmtsEffectiveMaxZoom(
  config: Pick<WmtsLayerConfig, "tileMatrices" | "epsgCode">,
  tileSize = 256,
): number {
  if (config.tileMatrices.length === 0) return 15;
  const code = config.epsgCode?.trim().toUpperCase() ?? null;
  const isMercator =
    code === null || code === "EPSG:3857" || code === "EPSG:900913" || code === "EPSG:102100";
  const zoom0Scale = WEB_MERCATOR_ZOOM0_SCALE_DENOM * (256 / tileSize);
  const zoom0Res = (WEB_MERCATOR_HALF_WORLD * 2) / tileSize;
  let finestZoom = -Infinity;
  for (const matrix of config.tileMatrices) {
    let z = Number.NaN;
    if (Number.isFinite(matrix.scaleDenominator) && matrix.scaleDenominator > 0) {
      z = Math.round(Math.log2(zoom0Scale / matrix.scaleDenominator));
    } else if (isMercator && Number.isFinite(matrix.resolution) && matrix.resolution > 0) {
      z = Math.round(Math.log2(zoom0Res / matrix.resolution));
    }
    if (Number.isFinite(z) && z > finestZoom) {
      finestZoom = z;
    }
  }
  if (!Number.isFinite(finestZoom)) return 15;
  return Math.min(22, Math.max(0, finestZoom));
}

/**
 * Whether a standard Web Mercator WMTS pyramid covers every zoom from 0 up to
 * its finest zoom so direct `{z}/{x}/{y}` requests cannot miss coarser levels.
 */
function coversWebMercatorFromZoomZero(config: Pick<WmtsLayerConfig, "tileMatrices">): boolean {
  return config.tileMatrices.some((matrix) => matrix.identifier === "0");
}

/**
 * Resample decoded WMTS elevation tiles in float space onto a target grid
 * using nearest-neighbor sampling so nodata sentinels never bleed across edges.
 */
export function compositeWmtsElevationTiles(
  targetBbox: readonly [number, number, number, number],
  tileSize: number,
  tiles: ReadonlyArray<{
    bbox: readonly [number, number, number, number];
    tile: DecodedElevationTile;
  }>,
  projectTargetPoint?: (x: number, y: number) => [number, number] | null,
): Float32Array {
  const out = new Float32Array(tileSize * tileSize).fill(Number.NaN);
  const [minX, minY, maxX, maxY] = targetBbox;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (!(spanX > 0) || !(spanY > 0) || tiles.length === 0) return out;

  for (let row = 0; row < tileSize; row += 1) {
    const ty = maxY - ((row + 0.5) / tileSize) * spanY;
    for (let col = 0; col < tileSize; col += 1) {
      const tx = minX + ((col + 0.5) / tileSize) * spanX;
      const mapped = projectTargetPoint ? projectTargetPoint(tx, ty) : ([tx, ty] as const);
      if (!mapped) continue;
      const [sx, sy] = mapped;
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
      for (const entry of tiles) {
        const [bMinX, bMinY, bMaxX, bMaxY] = entry.bbox;
        if (sx < bMinX || sx > bMaxX || sy < bMinY || sy > bMaxY) continue;
        const u = ((sx - bMinX) / (bMaxX - bMinX)) * entry.tile.width;
        const v = ((bMaxY - sy) / (bMaxY - bMinY)) * entry.tile.height;
        const srcCol = Math.min(entry.tile.width - 1, Math.max(0, Math.floor(u)));
        const srcRow = Math.min(entry.tile.height - 1, Math.max(0, Math.floor(v)));
        const value = entry.tile.values[srcRow * entry.tile.width + srcCol];
        if (Number.isFinite(value)) {
          out[row * tileSize + col] = value;
          break;
        }
      }
    }
  }
  return out;
}

/**
 * Build a {@link TerrainElevationProvider} backed by a parsed OGC WMTS layer
 * configuration, respecting advertised TileMatrix identifiers, resolutions,
 * limits, and CRS (Web Mercator, WGS84, or bundled projected EPSG grids).
 */
export function createWmtsLayerTerrainProvider(
  options: WmtsLayerTerrainProviderOptions,
): TerrainElevationProvider {
  const { config, encoding, fetchBytes } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TERRAIN_TILE_TIMEOUT_MS;
  const tileSize = config.tileWidth === 512 && config.tileHeight === 512 ? 512 : 256;
  const maxZoom = wmtsEffectiveMaxZoom(config, tileSize);
  const directMercatorTemplate = coversWebMercatorFromZoomZero(config)
    ? standardWebMercatorTileUrl(config)
    : null;
  const metadata: TerrainElevationSourceMetadata = {
    identifier: options.identifier ?? "wmts",
    urlTemplate: options.urlTemplate ?? config.tileUrlTemplate,
  };

  if (directMercatorTemplate) {
    return createTileTerrainProvider({
      tileUrl: directMercatorTemplate,
      encoding,
      tileSize,
      maxZoom,
      identifier: metadata.identifier,
      fetchBytes,
      timeoutMs,
    });
  }

  let cachedTransform: ((mx: number, my: number) => [number, number] | null) | null | undefined =
    undefined;

  const resolveMercatorToWmts = async (): Promise<
    ((mx: number, my: number) => [number, number] | null) | null
  > => {
    if (cachedTransform !== undefined) return cachedTransform;
    const rawCode = config.epsgCode?.trim().toUpperCase() ?? null;
    if (rawCode === null) {
      const rawCrs = config.crs?.trim() ?? "";
      if (rawCrs && !/(?:3857|900913|102100)(?:\D|$)/i.test(rawCrs)) {
        throw new TerrainSourceError(
          "unsupported-wmts-crs",
          `Unsupported WMTS elevation CRS: ${rawCrs}.`,
          { crs: rawCrs },
        );
      }
      cachedTransform = null;
      return null;
    }
    if (rawCode === "EPSG:3857" || rawCode === "EPSG:900913" || rawCode === "EPSG:102100") {
      cachedTransform = null;
      return null;
    }
    if (rawCode === "EPSG:4326" || rawCode === "CRS:84") {
      cachedTransform = (mx, my) => mercatorToLngLat(mx, my);
      return cachedTransform;
    }
    const match = /^EPSG:(\d+)$/.exec(rawCode);
    if (!match) {
      throw new TerrainSourceError(
        "unsupported-wmts-crs",
        `Unsupported WMTS elevation CRS: ${rawCode}.`,
        { crs: rawCode },
      );
    }
    const { resolveEpsgProjection } = await import("@geolibre/map/epsg-proj4");
    const resolved = await resolveEpsgProjection(Number(match[1]));
    if (!resolved) {
      throw new TerrainSourceError(
        "wmts-crs-unresolved",
        `WMTS elevation CRS ${rawCode} could not be resolved via bundled projections.`,
        { crs: rawCode },
      );
    }
    try {
      const conv = resolved.proj4("EPSG:3857", resolved.definition);
      const { x: xFactor, y: yFactor } = resolved.conversionFactors;
      cachedTransform = (mx, my) => {
        try {
          const [px, py] = conv.forward([mx, my]);
          if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
          return [px / xFactor, py / yFactor];
        } catch {
          return null;
        }
      };
      return cachedTransform;
    } catch {
      throw new TerrainSourceError(
        "wmts-crs-transform-failed",
        `Could not build a coordinate transform for WMTS elevation CRS ${rawCode}.`,
        { crs: rawCode },
      );
    }
  };

  return {
    tileSize,
    maxZoom,
    metadata,
    fetchTile: async (z, x, y, signal) => {
      const { bbox: mercBbox, resolution: mercResolution } = mapTileCrsBounds(
        WEB_MERCATOR_TILE_MATRIX_SET,
        z,
        x,
        y,
        tileSize,
      );
      const transform = await resolveMercatorToWmts();
      let queryBbox: [number, number, number, number] = mercBbox;
      let queryResolution = mercResolution;
      if (transform) {
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        for (let iy = 0; iy <= 4; iy += 1) {
          const my = mercBbox[1] + ((mercBbox[3] - mercBbox[1]) * iy) / 4;
          for (let ix = 0; ix <= 4; ix += 1) {
            const mx = mercBbox[0] + ((mercBbox[2] - mercBbox[0]) * ix) / 4;
            const pt = transform(mx, my);
            if (!pt) continue;
            if (pt[0] < minX) minX = pt[0];
            if (pt[1] < minY) minY = pt[1];
            if (pt[0] > maxX) maxX = pt[0];
            if (pt[1] > maxY) maxY = pt[1];
          }
        }
        if (!Number.isFinite(minX) || !(maxX > minX) || !(maxY > minY)) return null;
        queryBbox = [minX, minY, maxX, maxY];
        queryResolution = Math.max((maxX - minX) / tileSize, (maxY - minY) / tileSize);
      }

      const plan = wmtsTilesCoveringBbox(config, queryBbox, queryResolution);
      if (!plan || plan.tiles.length === 0) return null;

      // 1-to-1 aligned fast path (same CRS, tile bounds, and decoded pixel size).
      if (!transform && plan.tiles.length === 1) {
        const single = plan.tiles[0];
        const tolX = (mercBbox[2] - mercBbox[0]) * 1e-4;
        const tolY = (mercBbox[3] - mercBbox[1]) * 1e-4;
        if (
          Math.abs(single.bbox[0] - mercBbox[0]) <= tolX &&
          Math.abs(single.bbox[1] - mercBbox[1]) <= tolY &&
          Math.abs(single.bbox[2] - mercBbox[2]) <= tolX &&
          Math.abs(single.bbox[3] - mercBbox[3]) <= tolY
        ) {
          const bytes = await fetchTileBytesWithTimeout(single.url, signal, timeoutMs, fetchBytes);
          if (!bytes) return null;
          const decoded = await decodeElevationTileBytes(bytes, encoding);
          if (!decoded) return null;
          if (decoded.width === tileSize && decoded.height === tileSize) {
            return decoded;
          }
          const values = compositeWmtsElevationTiles(mercBbox, tileSize, [
            { bbox: single.bbox, tile: decoded },
          ]);
          return { width: tileSize, height: tileSize, values };
        }
      }

      const decodedTiles: Array<{
        bbox: readonly [number, number, number, number];
        tile: DecodedElevationTile;
      }> = [];
      await Promise.all(
        plan.tiles.map(async (entry) => {
          const bytes = await fetchTileBytesWithTimeout(entry.url, signal, timeoutMs, fetchBytes);
          if (!bytes) return;
          const tile = await decodeElevationTileBytes(bytes, encoding);
          if (tile) decodedTiles.push({ bbox: entry.bbox, tile });
        }),
      );
      if (decodedTiles.length === 0) return null;
      const values = compositeWmtsElevationTiles(
        mercBbox,
        tileSize,
        decodedTiles,
        transform ?? undefined,
      );
      return { width: tileSize, height: tileSize, values };
    },
  };
}

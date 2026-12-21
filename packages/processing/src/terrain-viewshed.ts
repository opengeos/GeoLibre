/**
 * Interactive viewshed from a clicked map point (issue #1815).
 *
 * GeoLibre already ships a Whitebox `viewshed`, but it consumes a DEM raster
 * file *and* a station-point vector file and emits a raster file. From a point
 * the user just clicked, that is three format round-trips before any analysis
 * happens, and it requires the user to have found and loaded a DEM first —
 * which is the data-prep step the issue is about removing.
 *
 * So this module answers the same question directly against the terrain the map
 * is already rendering:
 *
 *  1. {@link assembleTerrainDem} fetches the Terrarium RGB tiles the terrain
 *     control uses and decodes them into one elevation grid over a radius.
 *  2. {@link computeViewshed} walks a line of sight from the observer to every
 *     cell and marks it visible or hidden.
 *
 * The Whitebox tool stays untouched and remains the right choice for rigorous
 * work against a DEM the user has in hand; this is the exploratory path.
 *
 * The computation is deliberately separated from the tile fetching so the
 * geometry can be tested without a network.
 */

import { curvatureDrop, resolveCurvature, type CurvatureOptions } from "./earth-curvature";
import type { RasterData } from "./raster-client";
import { geoKeysForEpsg } from "./raster-geo";
import {
  createTileTerrainProvider,
  decodeTerrariumElevation,
  decodeTerrariumRgba,
  TerrainSourceError,
  type DecodedElevationTile,
  type TerrainElevationProvider,
  type TerrainElevationSourceMetadata,
} from "./terrain-source";
import type { ViewshedWorkerRequest, ViewshedWorkerResponse } from "./terrain-viewshed.worker";

export { decodeTerrariumElevation, decodeTerrariumRgba };

/** The Terrarium terrain tiles the map's terrain control already uses. */
export const TERRARIUM_TILE_URL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

/** Terrarium tiles are 256px and published up to zoom 15. */
export const TERRARIUM_TILE_SIZE = 256;
export const TERRARIUM_MAX_ZOOM = 15;

/** An elevation grid in EPSG:4326, row 0 at the north edge. */
export interface TerrainDem {
  width: number;
  height: number;
  /** Row-major elevations in metres, `width * height` long. */
  values: Float32Array;
  /** Geographic bounds as [west, south, east, north]. */
  bbox: [number, number, number, number];
  /** Terrain encoding and source template/identifier used to assemble this grid. */
  elevationSource?: TerrainElevationSourceMetadata;
  /** Slippy-map zoom used to fetch the terrain tiles. */
  terrainZoom?: number;
  /**
   * Tile coverage used to assemble this grid. A tile counts as loaded only
   * when it decoded at the expected size, was written into the mosaic, and
   * contains at least one finite elevation value.
   */
  terrainTiles?: {
    loaded: number;
    requested: number;
  };
  /**
   * Nominal grid spacing the analysis assumes (`2R / (n - 1)`), in metres per cell.
   * Crop edges snap to the nearest source pixel, so true ground spacing can differ by
   * up to about one source pixel at each edge.
   */
  samplingResolutionMeters?: {
    x: number;
    y: number;
  };
}

/** Metres per degree of latitude, near enough for a local viewshed. */
const METERS_PER_DEGREE_LAT = 111320;

/** Longitude degrees spanning `meters` at a latitude. */
export function metersToLonDegrees(meters: number, lat: number): number {
  const scale = Math.cos((lat * Math.PI) / 180);
  return meters / (METERS_PER_DEGREE_LAT * Math.max(scale, 1e-6));
}

/** Latitude degrees spanning `meters`. */
export function metersToLatDegrees(meters: number): number {
  return meters / METERS_PER_DEGREE_LAT;
}

/**
 * The tile zoom whose ground resolution best fits a radius, capped so a large
 * radius cannot ask for thousands of tiles.
 *
 * Aims for roughly {@link TARGET_GRID_SPAN} pixels across the analysed square:
 * enough detail for a ridge to block a line of sight, small enough that both
 * the tile fetch and the O(n²) perimeter ray cast stay interactive.
 */
export const TARGET_GRID_SPAN = 512;

export function zoomForRadius(
  radiusMeters: number,
  lat: number,
  maxZoom = TERRARIUM_MAX_ZOOM,
  tileSize = TERRARIUM_TILE_SIZE,
): number {
  // Ground resolution of one tile pixel at zoom z and latitude lat.
  const resolutionAtZoom = (z: number) =>
    (156543.03392 * (TERRARIUM_TILE_SIZE / tileSize) * Math.cos((lat * Math.PI) / 180)) /
    Math.pow(2, z);
  const wanted = (radiusMeters * 2) / TARGET_GRID_SPAN;
  const clampedMax = Math.max(0, Math.min(22, Math.floor(maxZoom)));
  for (let z = clampedMax; z >= 0; z -= 1) {
    if (resolutionAtZoom(z) >= wanted) return z;
  }
  return 0;
}

/** Slippy-map tile x/y for a coordinate at a zoom. */
export function tileForLngLat(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const n = Math.pow(2, zoom);
  const x = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { x, y };
}

/** Abort a terrain tile request that has not responded within this window. */
export const TILE_FETCH_TIMEOUT_MS = 15000;

/** Bounds a viewshed request is clamped to, so one click cannot fetch a continent. */
export const MAX_VIEWSHED_RADIUS_METERS = 50_000;
export const MIN_VIEWSHED_RADIUS_METERS = 100;

export interface ViewshedObserver {
  lng: number;
  lat: number;
  /** Height of the observer above the ground, in metres. */
  heightMeters: number;
}

export interface ViewshedResult {
  width: number;
  height: number;
  /** 1 where visible, 0 where hidden, row-major. */
  visible: Uint8Array;
  bbox: [number, number, number, number];
  /** Ground elevation under the observer, in metres. */
  observerGroundMeters: number;
  /** Count of visible cells, for reporting coverage. */
  visibleCells: number;
}

/**
 * Compute which cells of a DEM are visible from an observer.
 *
 * Uses an O(n²) R2-style perimeter ray-casting horizon algorithm: casts a ray
 * from the observer to every cell along all four outer edges of the DEM and
 * maintains a running maximum horizon slope along each ray. A cell along a ray
 * is marked visible when its slope from the observer strictly exceeds the
 * running maximum slope seen so far on that ray (so a cell exactly grazing the
 * horizon line is hidden). Because interior cells are evaluated along their
 * enclosing perimeter ray rather than an independent O(n³) per-target ray,
 * diagonal grazing edges can differ slightly from an R3 per-target march while
 * keeping full interior grid coverage in O(n²) time.
 *
 * The grid is treated as uniform in latitude, while its rows come from tiles
 * uniform in Web Mercator Y. The crop compensates when locating the window
 * (see `rowOf`), but the cell height used here is still a single constant for
 * the whole grid, so a tall square at high latitude carries a small north-south
 * stretch. At the radii this is capped to it stays well under a cell.
 *
 * Earth curvature and atmospheric refraction are modelled by default (issue
 * #3530): every elevation is lowered by `d²(1 - k) / 2R` before its slope is
 * taken, exactly as the line of sight does (`earth-curvature.ts`). At the
 * 50 km radius cap the drop reaches ~170 m, enough to hide a whole valley
 * floor a flat-Earth walk would call visible. Pass `{ curvature: false }` for
 * the flat-Earth answer.
 *
 * @param dem - The elevation grid to analyse.
 * @param observer - Position and height above ground.
 * @param radiusMeters - Ignore cells beyond this distance, or 0 for no limit.
 * @param options - The curvature model: on/off, refraction coefficient and
 *   Earth radius.
 */
export function computeViewshed(
  dem: TerrainDem,
  observer: ViewshedObserver,
  radiusMeters = 0,
  options: CurvatureOptions = {},
): ViewshedResult {
  const { curvature, refractionCoefficient, earthRadiusMeters } = resolveCurvature(options);
  const drop = (distance: number): number =>
    curvature ? curvatureDrop(distance, refractionCoefficient, earthRadiusMeters) : 0;
  const { width, height, values, bbox } = dem;
  const [west, south, east, north] = bbox;
  const visible = new Uint8Array(width * height);

  // Observer position in grid space.
  const col = Math.round(((observer.lng - west) / (east - west)) * (width - 1));
  const row = Math.round(((north - observer.lat) / (north - south)) * (height - 1));
  const clampedCol = Math.min(width - 1, Math.max(0, col));
  const clampedRow = Math.min(height - 1, Math.max(0, row));
  const groundMeters = values[clampedRow * width + clampedCol] ?? NaN;
  if (!Number.isFinite(groundMeters)) {
    return {
      width,
      height,
      visible,
      bbox,
      observerGroundMeters: NaN,
      visibleCells: 0,
    };
  }
  const eyeMeters = groundMeters + observer.heightMeters;

  // Cell size in metres, so slopes compare like with like on both axes.
  const cellLatMeters = ((north - south) / Math.max(height - 1, 1)) * METERS_PER_DEGREE_LAT;
  const midLat = (north + south) / 2;
  const cellLonMeters =
    ((east - west) / Math.max(width - 1, 1)) *
    METERS_PER_DEGREE_LAT *
    Math.cos((midLat * Math.PI) / 180);

  let visibleCells = 0;
  const markVisible = (index: number): void => {
    if (visible[index] === 0) {
      visible[index] = 1;
      visibleCells += 1;
    }
  };
  markVisible(clampedRow * width + clampedCol);

  const castRay = (endCol: number, endRow: number): void => {
    const dCol = endCol - clampedCol;
    const dRow = endRow - clampedRow;
    const steps = Math.max(Math.abs(dCol), Math.abs(dRow));
    if (steps === 0) return;

    let maxSlope = -Infinity;
    for (let step = 1; step <= steps; step += 1) {
      const t = step / steps;
      const sampleCol = Math.round(clampedCol + dCol * t);
      const sampleRow = Math.round(clampedRow + dRow * t);
      const distance = Math.hypot(
        (sampleCol - clampedCol) * cellLonMeters,
        (sampleRow - clampedRow) * cellLatMeters,
      );
      if (radiusMeters > 0 && distance > radiusMeters) break;
      if (distance <= 0) continue;

      const idx = sampleRow * width + sampleCol;
      const elevation = values[idx];
      if (elevation === undefined || !Number.isFinite(elevation)) continue;

      const slope = (elevation - drop(distance) - eyeMeters) / distance;
      // Strictly greater: a cell exactly on the horizon line is grazed, not seen.
      if (slope > maxSlope) {
        maxSlope = slope;
        markVisible(idx);
      }
    }
  };

  // Cast rays to all four perimeter edges so every interior cell is visited in O(n^2) total steps.
  for (let targetCol = 0; targetCol < width; targetCol += 1) {
    castRay(targetCol, 0);
    if (height > 1) castRay(targetCol, height - 1);
  }
  for (let targetRow = 1; targetRow < height - 1; targetRow += 1) {
    castRay(0, targetRow);
    if (width > 1) castRay(width - 1, targetRow);
  }

  return {
    width,
    height,
    visible,
    bbox,
    observerGroundMeters: groundMeters,
    visibleCells,
  };
}

/**
 * Render a viewshed to RGBA bytes: a translucent wash over visible ground,
 * fully transparent elsewhere, so the imagery underneath stays readable.
 */
export function viewshedToRgba(
  result: ViewshedResult,
  color: [number, number, number] = [56, 189, 108],
  alpha = 110,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(result.width * result.height * 4);
  for (let i = 0; i < result.visible.length; i += 1) {
    if (result.visible[i] !== 1) continue;
    const offset = i * 4;
    rgba[offset] = color[0];
    rgba[offset + 1] = color[1];
    rgba[offset + 2] = color[2];
    rgba[offset + 3] = alpha;
  }
  return rgba;
}

/**
 * Convert a viewshed result into a single-band Float32 {@link RasterData} in
 * EPSG:4326 so it can be encoded as a georeferenced GeoTIFF/COG for downstream
 * analysis (issue #4236).
 *
 * Valid DEM cells are written as `1` (visible) or `0` (not visible); cells
 * where the source DEM carried no finite elevation are written as `NaN`
 * (nodata).
 */
export function viewshedToRasterData(
  result: ViewshedResult,
  dem?: Pick<TerrainDem, "values">,
): RasterData {
  const { width, height, visible, bbox } = result;
  const [west, south, east, north] = bbox;
  const length = width * height;
  const band = new Float32Array(length);
  const demValues = dem?.values;
  const hasMatchingDem = demValues !== undefined && demValues.length === length;
  for (let i = 0; i < length; i += 1) {
    if (hasMatchingDem && !Number.isFinite(demValues[i])) {
      band[i] = Number.NaN;
    } else {
      band[i] = visible[i] === 1 ? 1 : 0;
    }
  }
  return {
    width,
    height,
    bands: [band],
    originX: west,
    originY: north,
    resX: (east - west) / width,
    resY: (north - south) / height,
    nodata: Number.NaN,
    geoKeys: geoKeysForEpsg(4326, true),
    flipX: false,
    flipY: false,
    rotated: false,
  };
}

/**
 * Encode a viewshed result as a georeferenced single-band Float32 Cloud
 * Optimized GeoTIFF (`EPSG:4326`) with `1` = visible, `0` = not visible, and
 * `NaN` = nodata outside valid DEM coverage (issue #4236).
 */
export async function viewshedToCogBytes(
  result: ViewshedResult,
  dem?: Pick<TerrainDem, "values">,
): Promise<Uint8Array> {
  const { convertRasterDataToCog } = await import("./cog-convert");
  return convertRasterDataToCog(viewshedToRasterData(result, dem), { nanNodata: true });
}

// --- Tile assembly (browser) -----------------------------------------------

/** A decoded elevation tile. */
export type DecodedTile = DecodedElevationTile;

/**
 * Fetch one Terrarium PNG tile and decode it to elevations via an offscreen
 * canvas. Shared with the line-of-sight sampler (`line-of-sight.ts`).
 *
 * @param url - The tile URL.
 * @param signal - Aborts the request.
 * @param timeoutMs - Gives up on a tile that has not responded by then.
 * @returns The decoded tile, or null when it could not be fetched or decoded.
 */
export async function decodeTile(
  url: string,
  signal?: AbortSignal,
  timeoutMs = TILE_FETCH_TIMEOUT_MS,
): Promise<DecodedTile | null> {
  // A hung tile request would otherwise stall the whole assembly behind
  // Promise.all with no recovery, since fetch has no default timeout.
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
    const response = await fetch(url, { signal: composed });
    if (!response.ok) return null;
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      // Dimensions are read before close(), which zeroes them. Passing them into
      // decodeTerrariumRgba rather than reading bitmap.width again afterwards is
      // what keeps that ordering hazard from returning -- a 0x0 tile decodes
      // without error and is then silently discarded by the assembly loop as the
      // wrong size, which is how it broke the first time.
      const width = bitmap.width;
      const height = bitmap.height;
      const { data } = context.getImageData(0, 0, width, height);
      return { width, height, values: decodeTerrariumRgba(data, width, height) };
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (onCallerAbort && signal) signal.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * Web Mercator Y for a latitude, normalised so 0 is the north edge of the world
 * and 1 the south — the space tile rows are uniformly spaced in.
 */
export function mercatorY(lat: number): number {
  const clamped = Math.max(-85.051129, Math.min(85.051129, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

/** Longitude/latitude of a tile's north-west corner. */
function tileNorthWest(x: number, y: number, zoom: number): [number, number] {
  const n = Math.pow(2, zoom);
  const lng = (x / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  return [lng, (latRad * 180) / Math.PI];
}

export interface AssembleTerrainDemOptions {
  lng: number;
  lat: number;
  radiusMeters: number;
  signal?: AbortSignal;
  /** Override the tile template (tests, or a self-hosted terrain source). */
  tileUrl?: string;
  /**
   * Configurable elevation provider (3D terrain COG, project layer, local/remote
   * COG, custom XYZ Terrain-RGB/Terrarium, or WMTS). Takes precedence over
   * `tileUrl` when provided.
   */
  terrainSource?: TerrainElevationProvider;
}

/**
 * Fetch and stitch terrain tiles into one elevation grid covering a radius
 * around a point.
 *
 * When a custom {@link TerrainElevationProvider} is supplied, missing tiles
 * leave `NaN` cells so partial DEMs (such as local COGs) never invent sea-level
 * ground outside their footprint. With the default Terrarium path, failed tiles
 * leave 0 so transient network errors degrade gracefully. The returned grid is
 * cropped to the requested square, so the result is not padded out to tile
 * boundaries.
 *
 * @returns The DEM, or null when no finite terrain could be loaded at all.
 */
export async function assembleTerrainDem(
  options: AssembleTerrainDemOptions,
): Promise<TerrainDem | null> {
  const { lng, lat, signal, tileUrl = TERRARIUM_TILE_URL } = options;
  if (signal?.aborted) return null;
  const customProvider = options.terrainSource;
  const provider =
    customProvider ??
    createTileTerrainProvider({
      tileUrl,
      encoding: "terrarium",
      tileSize: TERRARIUM_TILE_SIZE,
      maxZoom: TERRARIUM_MAX_ZOOM,
      missingTileValue: "zero",
      identifier: "terrarium",
    });
  const tileSize = provider.tileSize ?? TERRARIUM_TILE_SIZE;
  const maxZoom = provider.maxZoom ?? TERRARIUM_MAX_ZOOM;
  const missingTileValue = customProvider ? (customProvider.missingTileValue ?? "nan") : "zero";
  const radiusMeters = Math.min(
    MAX_VIEWSHED_RADIUS_METERS,
    Math.max(MIN_VIEWSHED_RADIUS_METERS, options.radiusMeters),
  );
  const zoom = zoomForRadius(radiusMeters, lat, maxZoom, tileSize);

  const dLat = metersToLatDegrees(radiusMeters);
  const dLon = metersToLonDegrees(radiusMeters, lat);
  const west = lng - dLon;
  const east = lng + dLon;
  const south = lat - dLat;
  const north = lat + dLat;

  // Web Mercator (and therefore the tile grid) is undefined beyond ~85 degrees,
  // and a square straddling the antimeridian would produce a negative tile x.
  // Both are rejected up front rather than left to fail as 404s partway through.
  if (!Number.isFinite(lat) || north > 85 || south < -85) return null;
  if (west < -180 || east > 180) return null;

  const topLeft = tileForLngLat(west, north, zoom);
  const bottomRight = tileForLngLat(east, south, zoom);
  const tileCount = Math.pow(2, zoom);
  if (topLeft.x < 0 || topLeft.y < 0 || bottomRight.x >= tileCount || bottomRight.y >= tileCount) {
    return null;
  }
  const tilesWide = bottomRight.x - topLeft.x + 1;
  const tilesTall = bottomRight.y - topLeft.y + 1;
  if (tilesWide <= 0 || tilesTall <= 0) return null;
  const requested = tilesWide * tilesTall;

  const mosaicWidth = tilesWide * tileSize;
  const mosaicHeight = tilesTall * tileSize;
  const mosaic = new Float32Array(mosaicWidth * mosaicHeight);
  if (missingTileValue === "nan") {
    mosaic.fill(Number.NaN);
  }

  const requests: Promise<void>[] = [];
  // Preserve the existing all-missing behaviour independently from the
  // stricter finite-data count exposed in metadata.
  let decodedTiles = 0;
  let loadedWithFiniteElevation = 0;
  for (let ty = 0; ty < tilesTall; ty += 1) {
    for (let tx = 0; tx < tilesWide; tx += 1) {
      const tileX = topLeft.x + tx;
      const tileY = topLeft.y + ty;
      requests.push(
        (customProvider
          ? customProvider.fetchTile(zoom, tileX, tileY, signal).catch((error: unknown) => {
              if (error instanceof TerrainSourceError) throw error;
              return null;
            })
          : decodeTile(
              tileUrl
                .replace("{z}", String(zoom))
                .replace("{x}", String(tileX))
                .replace("{y}", String(tileY)),
              signal,
            )
        ).then((tile) => {
          if (!tile) return;
          // A tile served at a size other than the mosaic assumes would be
          // copied at the wrong stride, shearing the elevations. Skipping it
          // degrades that patch instead.
          if (tile.width !== tileSize || tile.height !== tileSize) return;
          decodedTiles += 1;
          let hasFiniteElevation = false;
          for (let row = 0; row < tileSize; row += 1) {
            const target = (ty * tileSize + row) * mosaicWidth + tx * tileSize;
            const sourceStart = row * tileSize;
            mosaic.set(tile.values.subarray(sourceStart, sourceStart + tileSize), target);
            for (let col = 0; col < tileSize && !hasFiniteElevation; col += 1) {
              if (Number.isFinite(tile.values[sourceStart + col])) hasFiniteElevation = true;
            }
          }
          if (hasFiniteElevation) loadedWithFiniteElevation += 1;
        }),
      );
    }
  }
  await Promise.all(requests);
  if (signal?.aborted || decodedTiles === 0) return null;

  // Crop the tile mosaic down to the requested square.
  const [mosaicWest, mosaicNorth] = tileNorthWest(topLeft.x, topLeft.y, zoom);
  const [mosaicEast, mosaicSouth] = tileNorthWest(bottomRight.x + 1, bottomRight.y + 1, zoom);
  const colOf = (x: number) =>
    Math.round(((x - mosaicWest) / (mosaicEast - mosaicWest)) * (mosaicWidth - 1));
  // Tile rows are uniformly spaced in Web Mercator Y, not in latitude, so the
  // row lookup interpolates in mercator space. Interpolating in latitude
  // instead skews the crop north-south, and the error grows with latitude.
  const rowOf = (y: number) => {
    const top = mercatorY(mosaicNorth);
    const bottom = mercatorY(mosaicSouth);
    return Math.round(((mercatorY(y) - top) / (bottom - top)) * (mosaicHeight - 1));
  };

  const cropLeft = Math.max(0, colOf(west));
  const cropRight = Math.min(mosaicWidth - 1, colOf(east));
  const cropTop = Math.max(0, rowOf(north));
  const cropBottom = Math.min(mosaicHeight - 1, rowOf(south));
  const width = cropRight - cropLeft + 1;
  const height = cropBottom - cropTop + 1;
  if (width <= 1 || height <= 1) return null;

  const values = new Float32Array(width * height);
  let hasFinite = false;
  for (let row = 0; row < height; row += 1) {
    const source = (cropTop + row) * mosaicWidth + cropLeft;
    const slice = mosaic.subarray(source, source + width);
    values.set(slice, row * width);
    if (!hasFinite) {
      for (let col = 0; col < width; col += 1) {
        if (Number.isFinite(slice[col])) {
          hasFinite = true;
          break;
        }
      }
    }
  }
  if (!hasFinite) return null;

  // Report the nominal grid spacing the analysis assumes. computeViewshed uses
  // the same 2R / (n - 1); crop edges snap to the nearest source pixel, so true
  // ground spacing can differ by up to about one source pixel at each edge.
  const samplingResolutionMeters = {
    x: (radiusMeters * 2) / (width - 1),
    y: (radiusMeters * 2) / (height - 1),
  };

  return {
    width,
    height,
    values,
    bbox: [west, south, east, north],
    elevationSource: { ...provider.metadata },
    terrainZoom: zoom,
    terrainTiles: { loaded: loadedWithFiniteElevation, requested },
    samplingResolutionMeters,
  };
}

// --- Off-main-thread execution ---------------------------------------------

/**
 * Compute a viewshed on a Web Worker, falling back to this thread where Workers
 * are unavailable (SSR, a test runner, a locked-down webview).
 *
 * The perimeter ray cast is O(n²) in the grid's side length with no yield
 * points, so running it off the main thread keeps the UI responsive on large
 * DEMs. The DEM and the visibility grid are both plain typed arrays, so the
 * round trip costs one structured clone in and one transfer out.
 *
 * Mirrors `runToolOnWorker` in `wasm-convert.ts`: one job per worker,
 * terminated on the terminal message, and no timeout — how long this takes is
 * bounded by the grid, not the clock, and cutting off work that would have
 * finished is worse than waiting.
 */
function viewshedAbortError(): Error {
  const err = new Error("Viewshed computation was cancelled.");
  err.name = "AbortError";
  return err;
}

export function computeViewshedAsync(
  dem: TerrainDem,
  observer: ViewshedObserver,
  radiusMeters = 0,
  signal?: AbortSignal,
  options: CurvatureOptions = {},
): Promise<ViewshedResult> {
  if (signal?.aborted) {
    return Promise.reject(viewshedAbortError());
  }
  if (typeof Worker === "undefined") {
    return Promise.resolve(computeViewshed(dem, observer, radiusMeters, options));
  }
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./terrain-viewshed.worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      // A bundler or runtime that cannot construct the worker should still
      // produce a viewshed rather than an error.
      if (signal?.aborted) {
        reject(viewshedAbortError());
        return;
      }
      resolve(computeViewshed(dem, observer, radiusMeters, options));
      return;
    }
    let settled = false;
    const onAbort = () => {
      settle(() => reject(viewshedAbortError()));
    };
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      fn();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.addEventListener("message", (event: MessageEvent<ViewshedWorkerResponse>) => {
      const data = event.data;
      settle(() => {
        if (!data.ok) {
          reject(new Error(data.error || "The viewshed worker failed."));
          return;
        }
        const { ok: _ok, ...result } = data;
        resolve(result);
      });
    });
    worker.addEventListener("error", (event) => {
      settle(() => reject(new Error(event.message || "The viewshed worker failed.")));
    });
    // `error` does not fire when a posted message cannot be deserialized, which
    // would otherwise leave this promise pending forever.
    worker.addEventListener("messageerror", () => {
      settle(() => reject(new Error("The viewshed worker posted an undeserializable message.")));
    });
    try {
      // The DEM is cloned rather than transferred: the caller still owns it (it
      // is reused for the result's bbox), and a neutered input would be a trap.
      worker.postMessage({ dem, observer, radiusMeters, options } satisfies ViewshedWorkerRequest);
    } catch (error) {
      settle(() => reject(error instanceof Error ? error : new Error(String(error))));
    }
  });
}

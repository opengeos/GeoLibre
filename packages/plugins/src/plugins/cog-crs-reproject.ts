import type { ActiveMapCrsInfo } from "@geolibre/core";
import type proj4Type from "proj4";

const TILE_SIZE = 256;
const GRID_STEPS = 8;
const MAX_SOURCE_TILES = 16;
const MAX_WEB_MERCATOR_LAT = 85.0511287798066;
const EARTH_CIRCUMFERENCE_M = 40_075_016.68557849;

export interface ReprojectableCogSource {
  boundsLonLat?: number[];
  renderTilePNG?: (z: number, x: number, y: number, options?: unknown) => Promise<Uint8Array>;
  renderTileRGBA?: (z: number, x: number, y: number, options?: unknown) => Promise<Uint8Array>;
}

export interface ReprojectableCogModule {
  rgbaToPng?: (
    rgba: Uint8ClampedArray | Uint8Array,
    width?: number,
    height?: number,
  ) => Promise<Uint8Array> | Uint8Array;
}

interface Proj4Converter {
  forward(coord: [number, number]): [number, number];
}

let proj4Promise: Promise<typeof proj4Type> | null = null;
const converterCache = new Map<string, Proj4Converter>();
const MAX_CACHED_SOURCE_TILES = MAX_SOURCE_TILES;
const sourceTileCacheBySource = new WeakMap<
  ReprojectableCogSource,
  Map<string, Promise<Uint8Array | null>>
>();

function fetchCachedSourceTile(
  source: ReprojectableCogSource,
  srcZ: number,
  tx: number,
  ty: number,
  renderOptions: unknown,
): Promise<Uint8Array | null> {
  let cache = sourceTileCacheBySource.get(source);
  if (!cache) {
    cache = new Map();
    sourceTileCacheBySource.set(source, cache);
  }
  // Scope the cache key by renderOptions serialization when present so colormap
  // or rescale edits never serve stale RGBA buffers.
  let optKey = "";
  if (renderOptions && typeof renderOptions === "object") {
    try {
      optKey = JSON.stringify(renderOptions);
    } catch {
      return source.renderTileRGBA!(srcZ, tx, ty, renderOptions).then((buf) => buf ?? null);
    }
  }
  const key = `${srcZ}/${tx}/${ty}|${optKey}`;
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  const pending = source.renderTileRGBA!(srcZ, tx, ty, renderOptions)
    .then((buf) => buf ?? null)
    .catch((error: unknown) => {
      cache.delete(key);
      throw error;
    });
  cache.set(key, pending);
  if (cache.size > MAX_CACHED_SOURCE_TILES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  return pending;
}

async function getCrsToWgs84Converter(definition: string): Promise<Proj4Converter | null> {
  const cached = converterCache.get(definition);
  if (cached) return cached;
  try {
    proj4Promise ??= import("proj4")
      .then((mod) => mod.default)
      .catch((error: unknown) => {
        proj4Promise = null;
        throw error;
      });
    const proj4 = await proj4Promise;
    const converter = proj4(definition, "EPSG:4326") as unknown as Proj4Converter;
    converterCache.set(definition, converter);
    return converter;
  } catch {
    return null;
  }
}

/** Normalized Web Mercator coordinates `[0..1, 0..1]` for WGS84 `(lon, lat)` within the Web Mercator latitude domain. */
export function lonLatToNormalizedMercator(lon: number, lat: number): [number, number] | null {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (Math.abs(lat) > MAX_WEB_MERCATOR_LAT) return null;
  const x = (lon + 180) / 360;
  const rad = (lat * Math.PI) / 180;
  const y = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

/**
 * Tile bounding box `[minX, minY, maxX, maxY]` in the custom CRS's native units
 * for MapLibre's `(z, x, y)` tile index over `tileMatrixSet`.
 */
export function customCrsTileBounds(
  crs: ActiveMapCrsInfo,
  z: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const { origin, extentAtZoom0 } = crs.tileMatrixSet;
  const tileSpan = extentAtZoom0 / 2 ** z;
  const minX = origin[0] + x * tileSpan;
  const maxX = minX + tileSpan;
  const maxY = origin[1] - y * tileSpan;
  const minY = maxY - tileSpan;
  return [minX, minY, maxX, maxY];
}

function chooseMercatorSourceZoom(
  minMx: number,
  maxMx: number,
  minMy: number,
  maxMy: number,
  targetGroundSpanMeters: number,
  wrapsLongitude = false,
): number {
  let srcZ = Math.round(Math.log2(EARTH_CIRCUMFERENCE_M / Math.max(targetGroundSpanMeters, 1)));
  srcZ = Math.max(0, Math.min(22, srcZ));
  while (srcZ > 0) {
    const scale = 2 ** srcZ;
    const cols = wrapsLongitude
      ? Math.min(scale, Math.floor(maxMx * scale) - Math.floor(minMx * scale) + 1)
      : Math.min(scale - 1, Math.floor(maxMx * scale)) - Math.max(0, Math.floor(minMx * scale)) + 1;
    const ty0 = Math.max(0, Math.floor(minMy * scale));
    const ty1 = Math.min(scale - 1, Math.floor(maxMy * scale));
    const count = Math.max(0, cols) * Math.max(0, ty1 - ty0 + 1);
    if (count <= MAX_SOURCE_TILES) break;
    srcZ--;
  }
  return srcZ;
}

/**
 * Render one custom-CRS tile `(z, x, y)` by sampling Web Mercator RGBA tiles
 * from a `cog-tiler-wasm` source and warping them via a 9x9 bilinear grid.
 */
export async function reprojectCogTileForCrs(
  source: ReprojectableCogSource,
  module: ReprojectableCogModule,
  crs: ActiveMapCrsInfo,
  z: number,
  x: number,
  y: number,
  renderOptions: unknown,
): Promise<Uint8Array | null> {
  if (typeof source.renderTileRGBA !== "function" || typeof module.rgbaToPng !== "function") {
    return null;
  }
  const converter = await getCrsToWgs84Converter(crs.definition);
  if (!converter) return null;

  const [minX, minY, maxX, maxY] = customCrsTileBounds(crs, z, x, y);
  const gridSize = GRID_STEPS + 1;
  const gridMx = new Float64Array(gridSize * gridSize);
  const gridMy = new Float64Array(gridSize * gridSize);
  const gridValid = new Uint8Array(gridSize * gridSize);

  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minMx = Infinity;
  let maxMx = -Infinity;
  let minMy = Infinity;
  let maxMy = -Infinity;
  let validCount = 0;
  let clippedNorth = false;
  let clippedSouth = false;

  for (let gy = 0; gy < gridSize; gy++) {
    const cy = maxY - (gy / GRID_STEPS) * (maxY - minY);
    for (let gx = 0; gx < gridSize; gx++) {
      const cx = minX + (gx / GRID_STEPS) * (maxX - minX);
      const idx = gy * gridSize + gx;
      try {
        const [lon, lat] = converter.forward([cx, cy]);
        if (
          !Number.isFinite(lon) ||
          !Number.isFinite(lat) ||
          lon < -180 ||
          lon > 180 ||
          lat < -90 ||
          lat > 90
        ) {
          continue;
        }
        // Track geographic footprint independently of Mercator latitude clipping
        // so high-latitude tiles still pass the COG overlap test.
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lat > MAX_WEB_MERCATOR_LAT) {
          clippedNorth = true;
          continue;
        }
        if (lat < -MAX_WEB_MERCATOR_LAT) {
          clippedSouth = true;
          continue;
        }
        const merc = lonLatToNormalizedMercator(lon, lat);
        if (!merc) continue;
        gridMx[idx] = merc[0];
        gridMy[idx] = merc[1];
        gridValid[idx] = 1;
        validCount++;
        if (merc[0] < minMx) minMx = merc[0];
        if (merc[0] > maxMx) maxMx = merc[0];
        if (merc[1] < minMy) minMy = merc[1];
        if (merc[1] > maxMy) maxMy = merc[1];
      } catch {
        // Point lies outside the projection's valid domain.
      }
    }
  }

  if (validCount === 0) return null;
  // When boundary cells straddle the +/-85.051 deg Mercator limit, include the
  // polar-edge Mercator tile rows so direct-projection boundary pixels have
  // source tiles fetched for them.
  if (clippedNorth) minMy = 0;
  if (clippedSouth) maxMy = 1;

  // Quick reject when the target tile's geographic footprint misses the COG.
  const bounds = source.boundsLonLat;
  const hasBounds = Boolean(bounds && bounds.length === 4 && bounds.every(Number.isFinite));
  if (hasBounds) {
    const [bWest, bSouth, bEast, bNorth] = bounds!;
    if (maxLon < bWest || minLon > bEast || maxLat < bSouth || minLat > bNorth) {
      return null;
    }
  }

  const wrapsLongitude = maxMx - minMx > 0.5;
  let lookupMinMx = minMx;
  let lookupMaxMx = maxMx;
  let lookupMinMy = minMy;
  let lookupMaxMy = maxMy;

  if (wrapsLongitude) {
    // Handle antimeridian crossings and polar tiles (e.g. earth-arctic) where
    // sampled longitudes span across +/-180 deg. First test whether shifting
    // eastern-edge samples (`mx < 0.5`) by +1 produces a compact wrapped arc;
    // otherwise, when the tile covers a full polar cap and COG bounds are
    // known, narrow the source lookup to the COG's Mercator window.
    let shiftedMin = Infinity;
    let shiftedMax = -Infinity;
    for (let i = 0; i < gridValid.length; i++) {
      if (!gridValid[i]) continue;
      const sx = gridMx[i] < 0.5 ? gridMx[i] + 1 : gridMx[i];
      if (sx < shiftedMin) shiftedMin = sx;
      if (sx > shiftedMax) shiftedMax = sx;
    }
    if (shiftedMax - shiftedMin <= 0.5) {
      lookupMinMx = shiftedMin;
      lookupMaxMx = shiftedMax;
    } else if (hasBounds) {
      const [bWest, bSouth, bEast, bNorth] = bounds!;
      const clampedNorth = Math.min(MAX_WEB_MERCATOR_LAT, Math.max(-MAX_WEB_MERCATOR_LAT, bNorth));
      const clampedSouth = Math.min(MAX_WEB_MERCATOR_LAT, Math.max(-MAX_WEB_MERCATOR_LAT, bSouth));
      const nw = lonLatToNormalizedMercator(bWest, clampedNorth);
      const se = lonLatToNormalizedMercator(bEast, clampedSouth);
      if (!nw || !se) return null;
      lookupMinMx = Math.min(nw[0], se[0]);
      lookupMaxMx = Math.max(nw[0], se[0]);
      lookupMinMy = Math.max(minMy, Math.min(nw[1], se[1]));
      lookupMaxMy = Math.min(maxMy, Math.max(nw[1], se[1]));
      if (lookupMaxMy < lookupMinMy) return null;
    } else {
      return null;
    }
  }

  const mercSpanMeters =
    Math.max(lookupMaxMx - lookupMinMx, lookupMaxMy - lookupMinMy) * EARTH_CIRCUMFERENCE_M;
  const srcZ = chooseMercatorSourceZoom(
    lookupMinMx,
    lookupMaxMx,
    lookupMinMy,
    lookupMaxMy,
    mercSpanMeters,
    wrapsLongitude,
  );
  const scale = 2 ** srcZ;
  const rawTx0 = Math.floor(lookupMinMx * scale);
  const rawTx1 = Math.floor(lookupMaxMx * scale);
  const ty0 = Math.max(0, Math.floor(lookupMinMy * scale));
  const ty1 = Math.min(scale - 1, Math.floor(lookupMaxMy * scale));

  const uniqueCoords: Array<{ tx: number; ty: number; idx: number }> = [];
  const seenIndices = new Set<number>();
  const startTx = wrapsLongitude ? rawTx0 : Math.max(0, rawTx0);
  const endTx = wrapsLongitude ? rawTx1 : Math.min(scale - 1, rawTx1);
  let minTx = Infinity;
  let maxTx = -Infinity;
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let rawTx = startTx; rawTx <= endTx; rawTx++) {
      const tx = ((rawTx % scale) + scale) % scale;
      const idx = ty * scale + tx;
      if (seenIndices.has(idx)) continue;
      seenIndices.add(idx);
      if (tx < minTx) minTx = tx;
      if (tx > maxTx) maxTx = tx;
      uniqueCoords.push({ tx, ty, idx });
    }
  }
  if (uniqueCoords.length === 0 || uniqueCoords.length > MAX_SOURCE_TILES) return null;

  // Fetch source tiles in small bounded batches to cap concurrent COG decodes,
  // and let genuine read/decode rejections propagate instead of turning them
  // into silent transparent gaps.
  const fetchedByIndex = new Map<number, Uint8Array | null>();
  const CONCURRENCY = 4;
  for (let start = 0; start < uniqueCoords.length; start += CONCURRENCY) {
    const end = Math.min(uniqueCoords.length, start + CONCURRENCY);
    const slice = uniqueCoords.slice(start, end);
    const batch = await Promise.all(
      slice.map(({ tx, ty }) => fetchCachedSourceTile(source, srcZ, tx, ty, renderOptions)),
    );
    for (let offset = 0; offset < batch.length; offset++) {
      fetchedByIndex.set(slice[offset].idx, batch[offset] ?? null);
    }
  }

  let srcTileSize = 0;
  for (const tile of fetchedByIndex.values()) {
    if (!tile || tile.length === 0 || tile.length % 4 !== 0) continue;
    const side = Math.round(Math.sqrt(tile.length / 4));
    if (side > 0 && side * side * 4 === tile.length) {
      srcTileSize = side;
      break;
    }
  }
  if (srcTileSize === 0) return null;
  const expectedTileBytes = srcTileSize * srcTileSize * 4;

  // Resolve tiles into a flat array for contiguous spans so per-pixel lookups
  // avoid both string allocations and hash lookups; fall back to the numeric
  // index map only when longitude wrapping produces a sparse `tx` span.
  const tileCols = maxTx - minTx + 1;
  const tileRows = ty1 - ty0 + 1;
  const denseTileGrid: Array<Uint8Array | null> | null =
    tileCols > 0 && tileCols <= MAX_SOURCE_TILES
      ? new Array<Uint8Array | null>(tileCols * tileRows).fill(null)
      : null;
  if (denseTileGrid) {
    for (const { tx, ty, idx } of uniqueCoords) {
      denseTileGrid[(ty - ty0) * tileCols + (tx - minTx)] = fetchedByIndex.get(idx) ?? null;
    }
  }

  const dst = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  let hasOpaquePixel = false;
  const stepPixels = TILE_SIZE / GRID_STEPS;

  const paintSample = (py: number, px: number, mxRaw: number, my: number) => {
    const mx = wrapsLongitude ? ((mxRaw % 1) + 1) % 1 : mxRaw;
    const tileXFloat = mx * scale;
    const tileYFloat = my * scale;
    const tx = Math.floor(tileXFloat);
    const ty = Math.floor(tileYFloat);
    if (tx < 0 || tx >= scale || ty < ty0 || ty > ty1) return;
    const tile =
      denseTileGrid !== null
        ? tx >= minTx && tx <= maxTx
          ? denseTileGrid[(ty - ty0) * tileCols + (tx - minTx)]
          : null
        : (fetchedByIndex.get(ty * scale + tx) ?? null);
    if (!tile || tile.length !== expectedTileBytes) return;

    const sx = Math.min(srcTileSize - 1, Math.max(0, Math.floor((tileXFloat - tx) * srcTileSize)));
    const sy = Math.min(srcTileSize - 1, Math.max(0, Math.floor((tileYFloat - ty) * srcTileSize)));
    const sOff = (sy * srcTileSize + sx) * 4;
    const alpha = tile[sOff + 3];
    if (alpha === 0) return;

    const dOff = (py * TILE_SIZE + px) * 4;
    dst[dOff] = tile[sOff];
    dst[dOff + 1] = tile[sOff + 1];
    dst[dOff + 2] = tile[sOff + 2];
    dst[dOff + 3] = alpha;
    hasOpaquePixel = true;
  };

  for (let gy = 0; gy < GRID_STEPS; gy++) {
    for (let gx = 0; gx < GRID_STEPS; gx++) {
      const i00 = gy * gridSize + gx;
      const i10 = i00 + 1;
      const i01 = i00 + gridSize;
      const i11 = i01 + 1;
      const validCorners = gridValid[i00] + gridValid[i10] + gridValid[i01] + gridValid[i11];
      if (validCorners === 0) continue;

      const yStart = gy * stepPixels;
      const xStart = gx * stepPixels;

      if (validCorners < 4) {
        // Boundary cell straddling the Web Mercator latitude limit or projection
        // edge: project each pixel directly so pixels outside +/-85.051 deg are
        // clipped rather than painted from a clamped corner.
        for (let ly = 0; ly < stepPixels; ly++) {
          const py = yStart + ly;
          const cy = maxY - ((py + 0.5) / TILE_SIZE) * (maxY - minY);
          for (let lx = 0; lx < stepPixels; lx++) {
            const px = xStart + lx;
            const cx = minX + ((px + 0.5) / TILE_SIZE) * (maxX - minX);
            try {
              const [lon, lat] = converter.forward([cx, cy]);
              const merc = lonLatToNormalizedMercator(lon, lat);
              if (!merc) continue;
              paintSample(py, px, merc[0], merc[1]);
            } catch {
              // Pixel outside projection domain.
            }
          }
        }
        continue;
      }

      const mx00 = gridMx[i00];
      let mx10 = gridMx[i10];
      let mx01 = gridMx[i01];
      let mx11 = gridMx[i11];
      if (wrapsLongitude) {
        if (mx10 - mx00 > 0.5) mx10 -= 1;
        else if (mx10 - mx00 < -0.5) mx10 += 1;
        if (mx01 - mx00 > 0.5) mx01 -= 1;
        else if (mx01 - mx00 < -0.5) mx01 += 1;
        if (mx11 - mx00 > 0.5) mx11 -= 1;
        else if (mx11 - mx00 < -0.5) mx11 += 1;
      }
      const my00 = gridMy[i00];
      const my10 = gridMy[i10];
      const my01 = gridMy[i01];
      const my11 = gridMy[i11];

      for (let ly = 0; ly < stepPixels; ly++) {
        const tyFrac = (ly + 0.5) / stepPixels;
        const invTy = 1 - tyFrac;
        const py = yStart + ly;
        for (let lx = 0; lx < stepPixels; lx++) {
          const txFrac = (lx + 0.5) / stepPixels;
          const invTx = 1 - txFrac;
          const mx =
            (mx00 * invTx + mx10 * txFrac) * invTy + (mx01 * invTx + mx11 * txFrac) * tyFrac;
          const my =
            (my00 * invTx + my10 * txFrac) * invTy + (my01 * invTx + my11 * txFrac) * tyFrac;
          paintSample(py, xStart + lx, mx, my);
        }
      }
    }
  }

  if (!hasOpaquePixel) return null;
  return await module.rgbaToPng(dst, TILE_SIZE, TILE_SIZE);
}

/**
 * Patch an opened `cog-tiler-wasm` source so `renderTilePNG(z, x, y, render)`
 * reprojects tiles when the host MapLibre map is using a custom CRS (such as
 * `EPSG:2056`), while staying a zero-overhead pass-through on Web Mercator/Globe.
 */
export function patchCogSourceForCustomCrs<T extends ReprojectableCogSource>(
  source: T,
  module: ReprojectableCogModule,
  getActiveCrs: () => ActiveMapCrsInfo | undefined,
): T {
  const originalRenderTilePNG = source.renderTilePNG;
  if (typeof originalRenderTilePNG !== "function" || typeof source.renderTileRGBA !== "function") {
    return source;
  }
  const boundRenderTilePNG = originalRenderTilePNG.bind(source);
  let emptyPngPromise: Promise<Uint8Array> | null = null;
  const getEmptyPng = (): Promise<Uint8Array> => {
    emptyPngPromise ??= module.rgbaToPng
      ? Promise.resolve(
          module.rgbaToPng(new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4), TILE_SIZE, TILE_SIZE),
        ).catch((error: unknown) => {
          emptyPngPromise = null;
          throw error;
        })
      : Promise.resolve(new Uint8Array(0));
    return emptyPngPromise;
  };

  source.renderTilePNG = async (z: number, x: number, y: number, options?: unknown) => {
    const activeCrs = getActiveCrs();
    if (!activeCrs) {
      return boundRenderTilePNG(z, x, y, options);
    }
    const reprojected = await reprojectCogTileForCrs(source, module, activeCrs, z, x, y, options);
    return reprojected ?? (await getEmptyPng());
  };
  return source;
}

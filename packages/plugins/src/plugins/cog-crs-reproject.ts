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
  rgbaToPng?: (rgba: Uint8ClampedArray | Uint8Array) => Uint8Array;
}

interface Proj4Converter {
  forward(coord: [number, number]): [number, number];
}

let proj4Promise: Promise<typeof proj4Type> | null = null;
const converterCache = new Map<string, Proj4Converter>();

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

/** Normalized Web Mercator coordinates `[0..1, 0..1]` for WGS84 `(lon, lat)`. */
export function lonLatToNormalizedMercator(lon: number, lat: number): [number, number] | null {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const clampedLat = Math.max(-MAX_WEB_MERCATOR_LAT, Math.min(MAX_WEB_MERCATOR_LAT, lat));
  const x = (lon + 180) / 360;
  const rad = (clampedLat * Math.PI) / 180;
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
): number {
  let srcZ = Math.round(Math.log2(EARTH_CIRCUMFERENCE_M / Math.max(targetGroundSpanMeters, 1)));
  srcZ = Math.max(0, Math.min(22, srcZ));
  while (srcZ > 0) {
    const scale = 2 ** srcZ;
    const tx0 = Math.max(0, Math.floor(minMx * scale));
    const tx1 = Math.min(scale - 1, Math.floor(maxMx * scale));
    const ty0 = Math.max(0, Math.floor(minMy * scale));
    const ty1 = Math.min(scale - 1, Math.floor(maxMy * scale));
    const count = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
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
        const merc = lonLatToNormalizedMercator(lon, lat);
        if (!merc) continue;
        gridMx[idx] = merc[0];
        gridMy[idx] = merc[1];
        gridValid[idx] = 1;
        validCount++;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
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

  // Quick reject when the target tile's geographic footprint misses the COG.
  const bounds = source.boundsLonLat;
  if (bounds && bounds.length === 4 && bounds.every(Number.isFinite)) {
    const [bWest, bSouth, bEast, bNorth] = bounds;
    if (maxLon < bWest || minLon > bEast || maxLat < bSouth || minLat > bNorth) {
      return null;
    }
  }

  // Avoid antimeridian wrap distortion for single-tile lookup.
  if (maxMx - minMx > 0.5) return null;

  const mercSpanMeters = Math.max(maxMx - minMx, maxMy - minMy) * EARTH_CIRCUMFERENCE_M;
  const srcZ = chooseMercatorSourceZoom(minMx, maxMx, minMy, maxMy, mercSpanMeters);
  const scale = 2 ** srcZ;
  const tx0 = Math.max(0, Math.floor(minMx * scale));
  const tx1 = Math.min(scale - 1, Math.floor(maxMx * scale));
  const ty0 = Math.max(0, Math.floor(minMy * scale));
  const ty1 = Math.min(scale - 1, Math.floor(maxMy * scale));

  const cols = tx1 - tx0 + 1;
  const rows = ty1 - ty0 + 1;
  if (cols <= 0 || rows <= 0 || cols * rows > MAX_SOURCE_TILES) return null;

  // Fetch source tiles in small bounded batches to cap concurrent COG decodes,
  // and let genuine read/decode rejections propagate instead of turning them
  // into silent transparent gaps.
  const totalTiles = cols * rows;
  const fetched: Array<Uint8Array | null> = new Array(totalTiles).fill(null);
  const CONCURRENCY = 4;
  for (let start = 0; start < totalTiles; start += CONCURRENCY) {
    const end = Math.min(totalTiles, start + CONCURRENCY);
    const batch = await Promise.all(
      Array.from({ length: end - start }, (_, offset) => {
        const idx = start + offset;
        const tx = tx0 + (idx % cols);
        const ty = ty0 + Math.floor(idx / cols);
        return source.renderTileRGBA!(srcZ, tx, ty, renderOptions);
      }),
    );
    for (let offset = 0; offset < batch.length; offset++) {
      fetched[start + offset] = batch[offset] ?? null;
    }
  }

  let srcTileSize = 0;
  for (const tile of fetched) {
    if (!tile || tile.length === 0 || tile.length % 4 !== 0) continue;
    const side = Math.round(Math.sqrt(tile.length / 4));
    if (side > 0 && side * side * 4 === tile.length) {
      srcTileSize = side;
      break;
    }
  }
  if (srcTileSize === 0) return null;
  const expectedTileBytes = srcTileSize * srcTileSize * 4;

  const dst = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  let hasOpaquePixel = false;
  const stepPixels = TILE_SIZE / GRID_STEPS;

  for (let gy = 0; gy < GRID_STEPS; gy++) {
    for (let gx = 0; gx < GRID_STEPS; gx++) {
      const i00 = gy * gridSize + gx;
      const i10 = i00 + 1;
      const i01 = i00 + gridSize;
      const i11 = i01 + 1;
      if (!gridValid[i00] || !gridValid[i10] || !gridValid[i01] || !gridValid[i11]) continue;

      const mx00 = gridMx[i00];
      const mx10 = gridMx[i10];
      const mx01 = gridMx[i01];
      const mx11 = gridMx[i11];
      const my00 = gridMy[i00];
      const my10 = gridMy[i10];
      const my01 = gridMy[i01];
      const my11 = gridMy[i11];

      const yStart = gy * stepPixels;
      const xStart = gx * stepPixels;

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

          const tileXFloat = mx * scale;
          const tileYFloat = my * scale;
          const tx = Math.floor(tileXFloat);
          const ty = Math.floor(tileYFloat);
          if (tx < tx0 || tx > tx1 || ty < ty0 || ty > ty1) continue;
          const tile = fetched[(ty - ty0) * cols + (tx - tx0)];
          if (!tile || tile.length !== expectedTileBytes) continue;

          const sx = Math.min(
            srcTileSize - 1,
            Math.max(0, Math.floor((tileXFloat - tx) * srcTileSize)),
          );
          const sy = Math.min(
            srcTileSize - 1,
            Math.max(0, Math.floor((tileYFloat - ty) * srcTileSize)),
          );
          const sOff = (sy * srcTileSize + sx) * 4;
          const alpha = tile[sOff + 3];
          if (alpha === 0) continue;

          const dOff = (py * TILE_SIZE + (xStart + lx)) * 4;
          dst[dOff] = tile[sOff];
          dst[dOff + 1] = tile[sOff + 1];
          dst[dOff + 2] = tile[sOff + 2];
          dst[dOff + 3] = alpha;
          hasOpaquePixel = true;
        }
      }
    }
  }

  if (!hasOpaquePixel) return null;
  return module.rgbaToPng(dst);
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
  const emptyPng = module.rgbaToPng
    ? module.rgbaToPng(new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4))
    : new Uint8Array(0);

  source.renderTilePNG = async (z: number, x: number, y: number, options?: unknown) => {
    const activeCrs = getActiveCrs();
    if (!activeCrs) {
      return boundRenderTilePNG(z, x, y, options);
    }
    const reprojected = await reprojectCogTileForCrs(source, module, activeCrs, z, x, y, options);
    return reprojected ?? emptyPng;
  };
  return source;
}

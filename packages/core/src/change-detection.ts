/**
 * Analytical Change Detection for Swipe and Timelapse views ("Analyze Change in Box").
 *
 * Computes:
 *   1. Before/after continuous spectral delta statistics & binary change mask
 *   2. Discrete land-cover class transition matrices
 *   3. Connected-component change polygons (GeoJSON `FeatureCollection<Polygon>`)
 */

import type { Feature, FeatureCollection, Polygon } from "geojson";

/** Summary statistics from comparing two co-registered single-band raster arrays. */
export interface SpectralChangeStats {
  readonly validPixels: number;
  readonly changedPixels: number;
  readonly gainPixels: number;
  readonly lossPixels: number;
  readonly stablePixels: number;
  readonly percentChanged: number;
  readonly meanDelta: number;
  readonly stdDelta: number;
  readonly minDelta: number;
  readonly maxDelta: number;
  readonly changedAreaSqm: number;
  readonly gainAreaSqm: number;
  readonly lossAreaSqm: number;
  /** Per-pixel change delta (`after - before`), or `NaN` for masked/NoData pixels. */
  readonly delta: Float32Array;
  /** Per-pixel change mask (`0` = stable/masked, `1` = gain >= threshold, `-1` = loss <= -threshold). */
  readonly mask: Int8Array;
}

const NODATA_TOL = 1e-4;

function isMasked(v: number, hasNodata: boolean, nodata: number, isFloat32: boolean): boolean {
  if (!Number.isFinite(v)) return true;
  if (!hasNodata) return false;
  if (isFloat32) {
    return Math.fround(v) === Math.fround(nodata);
  }
  const tol = Math.max(NODATA_TOL, Math.abs(nodata) * 1e-6);
  return Math.abs(v - nodata) <= tol;
}

/**
 * Compute continuous before/after spectral change statistics and change masks.
 */
export function computeSpectralChangeStats(
  before: Float32Array | readonly number[],
  after: Float32Array | readonly number[],
  options?: { threshold?: number; nodata?: number; cellAreaSqm?: number },
): SpectralChangeStats {
  if (before.length !== after.length) {
    throw new Error(`Raster length mismatch: ${before.length} vs ${after.length}`);
  }
  const n = before.length;
  const threshold = Math.max(0, options?.threshold ?? 0.15);
  const hasNodata = typeof options?.nodata === "number" && Number.isFinite(options.nodata);
  const nodata = hasNodata ? (options!.nodata as number) : NaN;
  const cellArea = Math.max(0, options?.cellAreaSqm ?? 100);

  const delta = new Float32Array(n);
  const mask = new Int8Array(n);

  let validPixels = 0;
  let gainPixels = 0;
  let lossPixels = 0;
  let sum = 0;
  let sumSq = 0;
  let minDelta = Infinity;
  let maxDelta = -Infinity;

  const isFloat32Before = before instanceof Float32Array;
  const isFloat32After = after instanceof Float32Array;
  for (let i = 0; i < n; i++) {
    const b = before[i];
    const a = after[i];
    if (
      isMasked(b, hasNodata, nodata, isFloat32Before) ||
      isMasked(a, hasNodata, nodata, isFloat32After)
    ) {
      delta[i] = NaN;
      mask[i] = 0;
      continue;
    }
    const d = a - b;
    delta[i] = d;
    validPixels += 1;
    sum += d;
    sumSq += d * d;
    if (d < minDelta) minDelta = d;
    if (d > maxDelta) maxDelta = d;
    if (d >= threshold && threshold > 0) {
      mask[i] = 1;
      gainPixels += 1;
    } else if (d <= -threshold && threshold > 0) {
      mask[i] = -1;
      lossPixels += 1;
    } else if (threshold === 0 && d !== 0) {
      mask[i] = d > 0 ? 1 : -1;
      if (d > 0) gainPixels += 1;
      else lossPixels += 1;
    }
  }

  const changedPixels = gainPixels + lossPixels;
  const stablePixels = validPixels - changedPixels;
  const meanDelta = validPixels > 0 ? sum / validPixels : 0;
  const variance = validPixels > 0 ? Math.max(0, sumSq / validPixels - meanDelta * meanDelta) : 0;

  return {
    validPixels,
    changedPixels,
    gainPixels,
    lossPixels,
    stablePixels,
    percentChanged: validPixels > 0 ? (changedPixels / validPixels) * 100 : 0,
    meanDelta,
    stdDelta: Math.sqrt(variance),
    minDelta: validPixels > 0 ? minDelta : 0,
    maxDelta: validPixels > 0 ? maxDelta : 0,
    changedAreaSqm: changedPixels * cellArea,
    gainAreaSqm: gainPixels * cellArea,
    lossAreaSqm: lossPixels * cellArea,
    delta,
    mask,
  };
}

/** One entry in a discrete land-cover transition matrix. */
export interface ClassTransitionEntry {
  readonly fromClass: number;
  readonly toClass: number;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly pixels: number;
  readonly areaSqm: number;
  readonly shareOfValid: number;
}

/** Full class-to-class transition matrix summary. */
export interface ClassTransitionMatrix {
  readonly validPixels: number;
  readonly changedPixels: number;
  readonly percentChanged: number;
  readonly classes: readonly number[];
  readonly transitions: readonly ClassTransitionEntry[];
}

/**
 * Build a land-cover class transition matrix comparing discrete `before` and
 * `after` classification rasters.
 */
export function computeClassTransitionMatrix(
  before: Int32Array | Uint16Array | Uint8Array | readonly number[],
  after: Int32Array | Uint16Array | Uint8Array | readonly number[],
  options?: {
    nodata?: number;
    cellAreaSqm?: number;
    classLabels?: Readonly<Record<number, string>>;
  },
): ClassTransitionMatrix {
  if (before.length !== after.length) {
    throw new Error(`Classification raster length mismatch: ${before.length} vs ${after.length}`);
  }
  const hasNodata = typeof options?.nodata === "number" && Number.isFinite(options.nodata);
  const nodata = hasNodata ? (options!.nodata as number) : NaN;
  const cellArea = Math.max(0, options?.cellAreaSqm ?? 100);
  const labels = options?.classLabels ?? {};

  const counts = new Map<string, { from: number; to: number; count: number }>();
  const classSet = new Set<number>();
  let validPixels = 0;
  let changedPixels = 0;

  for (let i = 0; i < before.length; i++) {
    const f = before[i];
    const t = after[i];
    if (!Number.isFinite(f) || !Number.isFinite(t)) continue;
    if (hasNodata && (f === nodata || t === nodata)) continue;
    validPixels += 1;
    if (f !== t) changedPixels += 1;
    classSet.add(f);
    classSet.add(t);
    const key = `${f}->${t}`;
    const slot = counts.get(key);
    if (slot) {
      slot.count += 1;
    } else {
      counts.set(key, { from: f, to: t, count: 1 });
    }
  }

  const transitions: ClassTransitionEntry[] = [...counts.values()]
    .map((entry) => ({
      fromClass: entry.from,
      toClass: entry.to,
      fromLabel: labels[entry.from] ?? String(entry.from),
      toLabel: labels[entry.to] ?? String(entry.to),
      pixels: entry.count,
      areaSqm: entry.count * cellArea,
      shareOfValid: validPixels > 0 ? entry.count / validPixels : 0,
    }))
    .sort((a, b) => b.pixels - a.pixels);

  return {
    validPixels,
    changedPixels,
    percentChanged: validPixels > 0 ? (changedPixels / validPixels) * 100 : 0,
    classes: [...classSet].sort((a, b) => a - b),
    transitions,
  };
}

/**
 * Cluster 4-connected changed pixels (`mask[i] !== 0`, separating gains `+1`
 * and losses `-1`) into GeoJSON bounding polygons inside `bounds`
 * (`[west, south, east, north]`), ready to add directly as a GeoLibre vector layer.
 */
export function extractChangePolygons(
  mask: Int8Array,
  delta: Float32Array,
  width: number,
  height: number,
  bounds: readonly [west: number, south: number, east: number, north: number],
  options?: { minClusterPixels?: number; cellAreaSqm?: number },
): FeatureCollection<Polygon> {
  if (width <= 0 || height <= 0 || mask.length !== width * height) {
    return { type: "FeatureCollection", features: [] };
  }
  const minPixels = Math.max(1, Math.round(options?.minClusterPixels ?? 2));
  const cellArea = Math.max(0, options?.cellAreaSqm ?? 100);
  const [west, south, east, north] = bounds;
  const dx = (east - west) / width;
  const dy = (north - south) / height;

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  const features: Feature<Polygon>[] = [];
  let clusterId = 0;

  for (let startIdx = 0; startIdx < mask.length; startIdx++) {
    const sign = mask[startIdx];
    if (sign === 0 || visited[startIdx]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    visited[startIdx] = 1;

    let minCol = width;
    let maxCol = -1;
    let minRow = height;
    let maxRow = -1;
    let count = 0;
    let deltaSum = 0;

    while (head < tail) {
      const idx = queue[head++];
      const row = Math.floor(idx / width);
      const col = idx - row * width;
      if (col < minCol) minCol = col;
      if (col > maxCol) maxCol = col;
      if (row < minRow) minRow = row;
      if (row > maxRow) maxRow = row;
      count += 1;
      const d = delta[idx];
      if (Number.isFinite(d)) deltaSum += d;

      // 4-connected neighbors of the same change polarity
      if (col > 0) {
        const nIdx = idx - 1;
        if (!visited[nIdx] && mask[nIdx] === sign) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (col + 1 < width) {
        const nIdx = idx + 1;
        if (!visited[nIdx] && mask[nIdx] === sign) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (row > 0) {
        const nIdx = idx - width;
        if (!visited[nIdx] && mask[nIdx] === sign) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (row + 1 < height) {
        const nIdx = idx + width;
        if (!visited[nIdx] && mask[nIdx] === sign) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
    }

    if (count < minPixels) continue;

    const x0 = west + minCol * dx;
    const x1 = west + (maxCol + 1) * dx;
    // Row 0 sits at the north edge of the raster grid
    const yTop = north - minRow * dy;
    const yBottom = north - (maxRow + 1) * dy;

    features.push({
      type: "Feature",
      id: `change-${clusterId++}`,
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [x0, yBottom],
            [x1, yBottom],
            [x1, yTop],
            [x0, yTop],
            [x0, yBottom],
          ],
        ],
      },
      properties: {
        direction: sign > 0 ? "gain" : "loss",
        pixels: count,
        areaSqm: count * cellArea,
        meanDelta: deltaSum / count,
      },
    });
  }

  return { type: "FeatureCollection", features };
}

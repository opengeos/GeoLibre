import { interpolateRampColors, type VectorStyleStop } from "@geolibre/core";

export interface HistogramBin {
  /** Inclusive lower bound of this bin. */
  min: number;
  /** Upper bound of this bin (inclusive on the final bin). */
  max: number;
  /** Number of features falling into this bin. */
  count: number;
  /** Bin midpoint used to map onto the graduated stop ramp. */
  midpoint: number;
  /** Resolved fill color from the graduated stops. */
  color: string;
}

export interface GraduatedHistogramData {
  bins: HistogramBin[];
  min: number;
  max: number;
  maxCount: number;
  totalCount: number;
  /** Normalized `[0, 1]` horizontal positions for each numeric stop threshold. */
  breakPositions: Array<{ stopIndex: number; value: number; position: number; color: string }>;
}

/** Round a dragged histogram break value to sensible precision for the data span. */
export function roundHistogramBreakValue(value: number, span: number): number {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(span) || span <= 0) return value;
  const magnitude = Math.floor(Math.log10(span));
  if (magnitude < -4) {
    return Number(value.toPrecision(4));
  }
  const decimals = Math.max(0, Math.min(10, 3 - magnitude));
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Clamp a dragged stop break value within `[min, max]` and strictly between
 * its immediate lower and upper numeric neighbor stops so class breaks never
 * invert or collide while dragging. Uses a neighbor-aware gap so tightly
 * clustered breaks can still move freely.
 */
export function clampDraggedBreakValue(
  stops: readonly VectorStyleStop[],
  stopIndex: number,
  rawValue: number,
  min: number,
  max: number,
): number {
  const span = max - min;
  if (!Number.isFinite(rawValue) || !Number.isFinite(span) || span <= 0) {
    return Number(stops[stopIndex]?.value ?? min);
  }
  const indexed = stops
    .map((stop, idx) => ({ idx, value: Number(stop.value) }))
    .filter((item) => Number.isFinite(item.value))
    .sort((a, b) => a.value - b.value || a.idx - b.idx);
  const pos = indexed.findIndex((item) => item.idx === stopIndex);
  const rawLower = pos > 0 ? Math.max(min, indexed[pos - 1].value) : min;
  const rawUpper =
    pos >= 0 && pos < indexed.length - 1 ? Math.min(max, indexed[pos + 1].value) : max;
  const localSpan = rawUpper - rawLower;
  if (localSpan <= 0) {
    return Number(stops[stopIndex]?.value ?? min);
  }
  const epsilon = Math.min(span * 0.002, localSpan * 0.05);
  const lower = pos > 0 ? rawLower + epsilon : min;
  const upper = pos >= 0 && pos < indexed.length - 1 ? rawUpper - epsilon : max;
  if (lower > upper) {
    return Number(stops[stopIndex]?.value ?? min);
  }
  const clamped = Math.max(lower, Math.min(upper, rawValue));
  const rounded = roundHistogramBreakValue(clamped, Math.min(span, localSpan));
  return Math.max(lower, Math.min(upper, rounded));
}

/**
 * Resolve the graduated color for a numeric value against sorted stops using
 * step-interval semantics (matching the style panel's graduated ramp).
 */
export function colorForGraduatedValue(
  value: number,
  stops: readonly VectorStyleStop[],
  fallbackColor = "#2563eb",
): string {
  const numericStops = stops
    .map((stop) => ({ value: Number(stop.value), color: stop.color }))
    .filter((stop) => Number.isFinite(stop.value))
    .sort((a, b) => a.value - b.value)
    .filter((stop, index, sorted) => index === 0 || stop.value > sorted[index - 1].value);
  if (numericStops.length === 0) return fallbackColor;
  let chosen = numericStops[0].color;
  for (const stop of numericStops) {
    if (value >= stop.value) chosen = stop.color;
    else break;
  }
  return chosen;
}

/**
 * Bin finite numeric attribute values into `binCount` equal-width histogram
 * buckets colored by the graduated symbology stops, plus normalized stop break
 * positions in `[0, 1]`. Returns `null` when no finite numeric values exist.
 */
export function computeGraduatedHistogram(
  values: readonly unknown[] | undefined,
  stops: readonly VectorStyleStop[],
  binCount = 20,
): GraduatedHistogramData | null {
  if (!values || values.length === 0) return null;
  const numeric: number[] = [];
  for (const raw of values) {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      numeric.push(raw);
    } else if (typeof raw === "string" && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) numeric.push(parsed);
    }
  }
  if (numeric.length === 0) return null;

  let min = numeric[0];
  let max = numeric[0];
  for (let i = 1; i < numeric.length; i += 1) {
    if (numeric[i] < min) min = numeric[i];
    if (numeric[i] > max) max = numeric[i];
  }

  const clampedBins = Math.max(1, Math.min(60, Math.floor(binCount)));
  if (min === max) {
    const color = colorForGraduatedValue(min, stops);
    const breakPositions = stops
      .map((s, stopIndex) => ({ stopIndex, value: Number(s.value), color: s.color }))
      .filter((s) => Number.isFinite(s.value) && s.value === min)
      .map((s) => ({ stopIndex: s.stopIndex, value: s.value, position: 0.5, color: s.color }));
    return {
      bins: [{ min, max, count: numeric.length, midpoint: min, color }],
      min,
      max,
      maxCount: numeric.length,
      totalCount: numeric.length,
      breakPositions,
    };
  }

  const span = max - min;
  const width = span / clampedBins;
  const counts = new Uint32Array(clampedBins);
  for (const value of numeric) {
    const idx = Math.min(clampedBins - 1, Math.max(0, Math.floor((value - min) / width)));
    counts[idx] += 1;
  }

  let maxCount = 0;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < clampedBins; i += 1) {
    const count = counts[i];
    if (count > maxCount) maxCount = count;
    const binMin = min + i * width;
    const binMax = i === clampedBins - 1 ? max : min + (i + 1) * width;
    const midpoint = (binMin + binMax) / 2;
    bins.push({
      min: binMin,
      max: binMax,
      count,
      midpoint,
      color: colorForGraduatedValue(midpoint, stops),
    });
  }

  const breakPositions = stops
    .map((s, stopIndex) => ({ stopIndex, value: Number(s.value), color: s.color }))
    .filter((s) => Number.isFinite(s.value) && s.value >= min && s.value <= max)
    .sort((a, b) => a.value - b.value || a.stopIndex - b.stopIndex)
    .map((s) => ({
      stopIndex: s.stopIndex,
      value: s.value,
      position: (s.value - min) / span,
      color: s.color,
    }));

  return {
    bins,
    min,
    max,
    maxCount,
    totalCount: numeric.length,
    breakPositions,
  };
}

/**
 * Map an existing list of `stops` onto colors interpolated by `@geolibre/core`'s
 * `interpolateRampColors` so live hover-to-preview matches committed ramp
 * selection identically.
 */
export function recolorStopsWithRamp(
  stops: readonly VectorStyleStop[],
  colorRamp: string,
): VectorStyleStop[] {
  if (stops.length === 0) return [];
  const colors = interpolateRampColors(colorRamp, stops.length);
  return stops.map((stop, idx) => ({
    ...stop,
    color: colors[idx] ?? stop.color,
  }));
}

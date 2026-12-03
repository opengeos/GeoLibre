import {
  parseTimeValue,
  type TimeBinding,
  type TimeGranularity,
  type TimePropertyRecord,
} from "../time-slider-binding";

/** Minimum number of histogram buckets chosen automatically. */
export const HISTOGRAM_MIN_BINS = 32;
/** Maximum number of histogram buckets chosen automatically. */
export const HISTOGRAM_MAX_BINS = 64;
/** Default number of histogram buckets when track width is unknown. */
export const HISTOGRAM_DEFAULT_BINS = 48;
/** Minimum fraction of the timeline span a brushed window may occupy. */
export const MIN_WINDOW_FRACTION = 0.02;
/** Default fraction of the timeline span used when activating window mode. */
export const DEFAULT_WINDOW_FRACTION = 0.25;

const DAY_MS = 86_400_000;
const TARGET_BIN_WIDTH_PX = 8;

/** One temporal bucket rendered as a bar behind the Time Slider axis. */
export interface HistogramBin {
  /** Zero-based bucket index from left to right. */
  index: number;
  /** Inclusive lower bound of the bucket in epoch milliseconds. */
  startMs: number;
  /** Upper bound of the bucket in epoch milliseconds (inclusive on the final bin). */
  endMs: number;
  /** Normalized start position on the axis in `[0, 1]`. */
  startFraction: number;
  /** Normalized end position on the axis in `[0, 1]`. */
  endFraction: number;
  /** Aggregated feature/frame count falling in this bucket. */
  count: number;
}

/** Normalized KML frame entry retained on a histogram for exact window counting. */
export interface HistogramSpanEntry {
  begin: number;
  end: number | null;
  weight: number;
}

/** Aggregated feature-count histogram across the Time Slider's range. */
export interface TimeHistogram {
  minMs: number;
  maxMs: number;
  bins: HistogramBin[];
  maxCount: number;
  totalCount: number;
  /** Sorted in-range point timestamps retained for exact O(log n) window counts. */
  instantTimestamps?: readonly number[];
  /** Matching KML time-span entries retained so multi-bin spans count once in window badges. */
  spanEntries?: readonly HistogramSpanEntry[];
  /** True when counts include viewport-sampled vector tiles rather than a full dataset scan. */
  sampled?: boolean;
}

/** A bound vector layer's time configuration paired with its property records. */
export interface BoundLayerRecords {
  binding: TimeBinding;
  records: readonly TimePropertyRecord[];
}

/** A KML `<TimeSpan>` or `<TimeStamp>` frame contributing to the histogram. */
export interface TimeSpanSample {
  begin: number;
  end: number | null;
  /** Feature count carried by this frame (defaults to 1 for ground overlays). */
  weight?: number;
}

/** Inclusive `[startMs, endMs]` epoch-millisecond window selected on the histogram. */
export interface TimeWindowRange {
  startMs: number;
  endMs: number;
}

/** Which edge handle of a {@link TimeWindowRange} is being resized. */
export type TimeWindowEdge = "start" | "end";

/** Options for {@link collectTemporalHistogram}. */
export interface CollectTemporalHistogramOptions {
  minMs: number;
  maxMs: number;
  /** Optional raw epoch-millisecond timestamps to include directly. */
  timestamps?: readonly number[];
  /** Optional pre-parsed timestamp arrays (e.g. cached per layer) to aggregate without flattening. */
  timestampGroups?: readonly (readonly number[])[];
  /** Currently time-bound vector layers and their sampled/GeoJSON property records. */
  boundLayers?: readonly BoundLayerRecords[];
  /** Currently loaded KML `<TimeSpan>` / `<TimeStamp>` frames. */
  timeSpans?: readonly TimeSpanSample[];
  /** Explicit bucket count override (clamped to `[1, 256]`). */
  binCount?: number;
  /** Rendered axis width in pixels, used to pick an optimal 32-64 bucket count. */
  trackWidthPx?: number;
}

/**
 * Pick a clean histogram bucket count in `[32, 64]` from the rendered track
 * width or timeline span.
 *
 * @param spanMs - Total timeline span in milliseconds.
 * @param trackWidthPx - Optional axis track width in CSS pixels.
 * @returns Bucket count between {@link HISTOGRAM_MIN_BINS} and {@link HISTOGRAM_MAX_BINS}.
 */
export function chooseHistogramBinCount(spanMs: number, trackWidthPx?: number): number {
  if (typeof trackWidthPx === "number" && Number.isFinite(trackWidthPx) && trackWidthPx > 0) {
    const byWidth = Math.round(trackWidthPx / TARGET_BIN_WIDTH_PX);
    return Math.min(HISTOGRAM_MAX_BINS, Math.max(HISTOGRAM_MIN_BINS, byWidth));
  }
  if (!Number.isFinite(spanMs) || spanMs <= 0) return HISTOGRAM_DEFAULT_BINS;
  if (spanMs <= 2 * DAY_MS) return 36;
  if (spanMs <= 180 * DAY_MS) return HISTOGRAM_DEFAULT_BINS;
  return 60;
}

/**
 * Extract finite epoch-millisecond timestamps for one property from a list of
 * feature property bags.
 *
 * @param records - Feature property records (GeoJSON or tile-sampled).
 * @param property - Feature property name holding the timestamp.
 * @returns Parsed finite epoch-millisecond timestamps.
 */
export function extractBoundTimestamps(
  records: readonly TimePropertyRecord[],
  property: string,
): number[] {
  const result: number[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const raw = records[i]?.[property];
    if (raw === null || raw === undefined || raw === "") continue;
    const ms = parseTimeValue(raw);
    if (ms !== null && Number.isFinite(ms)) {
      result.push(ms);
    }
  }
  return result;
}

/**
 * Aggregate timestamps from all currently bound vector layers and KML time
 * frames across `[minMs, maxMs]` into uniform buckets.
 *
 * Out-of-range and non-finite values are skipped cleanly. A timestamp equal to
 * `maxMs` lands in the final bucket so boundary features are never dropped.
 * KML `<TimeSpan>` intervals increment every bucket they overlap while counting
 * once toward `totalCount`.
 *
 * @param options - Timeline bounds, temporal data sources, and optional bin sizing.
 * @returns The computed {@link TimeHistogram}.
 */
export function collectTemporalHistogram(options: CollectTemporalHistogramOptions): TimeHistogram {
  const {
    minMs,
    maxMs,
    timestamps,
    timestampGroups,
    boundLayers,
    timeSpans,
    binCount,
    trackWidthPx,
  } = options;
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
    return {
      minMs: 0,
      maxMs: 0,
      bins: [],
      maxCount: 0,
      totalCount: 0,
      instantTimestamps: [],
      spanEntries: [],
    };
  }

  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const span = hi - lo;

  const resolvedBinCount =
    span === 0
      ? 1
      : typeof binCount === "number" && Number.isFinite(binCount) && binCount >= 1
        ? Math.min(256, Math.max(1, Math.floor(binCount)))
        : chooseHistogramBinCount(span, trackWidthPx);

  const bins: HistogramBin[] = Array.from({ length: resolvedBinCount }, (_, index) => {
    const startFraction = index / resolvedBinCount;
    const endFraction = (index + 1) / resolvedBinCount;
    return {
      index,
      startMs: lo + span * startFraction,
      endMs: index === resolvedBinCount - 1 ? hi : lo + span * endFraction,
      startFraction,
      endFraction,
      count: 0,
    };
  });

  let totalCount = 0;
  const instantTimestamps: number[] = [];
  const spanEntries: HistogramSpanEntry[] = [];

  const addInstant = (ts: number, weight: number, trackAsPoint: boolean): boolean => {
    if (!Number.isFinite(ts) || !Number.isFinite(weight) || weight <= 0) return false;
    if (ts < lo || ts > hi) return false;
    if (span === 0) {
      bins[0].count += weight;
    } else {
      const rawIndex = Math.floor(((ts - lo) / span) * resolvedBinCount);
      const index = Math.min(resolvedBinCount - 1, Math.max(0, rawIndex));
      bins[index].count += weight;
    }
    totalCount += weight;
    if (trackAsPoint) instantTimestamps.push(ts);
    return true;
  };

  if (timestamps) {
    for (let i = 0; i < timestamps.length; i += 1) {
      addInstant(timestamps[i], 1, true);
    }
  }

  if (timestampGroups) {
    for (let g = 0; g < timestampGroups.length; g += 1) {
      const group = timestampGroups[g];
      for (let i = 0; i < group.length; i += 1) {
        addInstant(group[i], 1, true);
      }
    }
  }

  if (boundLayers) {
    for (let i = 0; i < boundLayers.length; i += 1) {
      const { binding, records } = boundLayers[i];
      const parsed = extractBoundTimestamps(records, binding.property);
      for (let j = 0; j < parsed.length; j += 1) {
        addInstant(parsed[j], 1, true);
      }
    }
  }

  if (timeSpans) {
    const fullRange: TimeWindowRange = { startMs: lo, endMs: hi };
    for (let i = 0; i < timeSpans.length; i += 1) {
      const frame = timeSpans[i];
      if (!Number.isFinite(frame.begin)) continue;
      const weight =
        typeof frame.weight === "number" && Number.isFinite(frame.weight) && frame.weight > 0
          ? frame.weight
          : 1;
      const normalizedEnd = frame.end === null || !Number.isFinite(frame.end) ? null : frame.end;
      const visibleInRange = isTimeSpanVisibleInWindow(
        { begin: frame.begin, end: normalizedEnd },
        fullRange,
      );
      if (visibleInRange) {
        spanEntries.push({ begin: frame.begin, end: normalizedEnd, weight });
      }
      if (normalizedEnd === null || normalizedEnd <= frame.begin) {
        addInstant(frame.begin, weight, false);
        continue;
      }
      let matched = false;
      for (let b = 0; b < bins.length; b += 1) {
        const bin = bins[b];
        const overlaps =
          span === 0
            ? frame.begin <= lo && normalizedEnd > lo
            : frame.begin < bin.endMs && normalizedEnd > bin.startMs;
        if (overlaps) {
          bin.count += weight;
          matched = true;
        }
      }
      if (matched) {
        totalCount += weight;
      }
    }
  }

  if (instantTimestamps.length > 1) {
    instantTimestamps.sort((a, b) => a - b);
  }

  let maxCount = 0;
  for (let i = 0; i < bins.length; i += 1) {
    if (bins[i].count > maxCount) maxCount = bins[i].count;
  }

  return {
    minMs: lo,
    maxMs: hi,
    bins,
    maxCount,
    totalCount,
    instantTimestamps,
    spanEntries,
  };
}

/** Whether a histogram contains at least one temporal feature/frame count to render. */
export function hasHistogramData(histogram: TimeHistogram | null | undefined): boolean {
  return Boolean(histogram && histogram.bins.length > 0 && histogram.maxCount > 0);
}

/**
 * Whether a histogram bin overlaps an inclusive time window `[startMs, endMs]`.
 */
export function isBinInWindow(
  bin: HistogramBin,
  window: TimeWindowRange,
  totalBins: number,
): boolean {
  if (!Number.isFinite(window.startMs) || !Number.isFinite(window.endMs)) return false;
  const startMs = Math.min(window.startMs, window.endMs);
  const endMs = Math.max(window.startMs, window.endMs);
  if (bin.startMs === bin.endMs) {
    return bin.startMs >= startMs && bin.startMs <= endMs;
  }
  if (startMs === endMs) {
    const isLast = bin.index === totalBins - 1;
    return startMs >= bin.startMs && (isLast ? startMs <= bin.endMs : startMs < bin.endMs);
  }
  return bin.endMs > startMs && bin.startMs < endMs;
}

function lowerBound(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Count the exact features and distinct KML frames matching `window`.
 *
 * Uses sorted point timestamps (O(log n)) and distinct span weights when
 * available so the badge count matches the map filter and multi-bin KML spans
 * are never double-counted. Falls back to bucket sums for synthetic histograms
 * built without raw sample arrays.
 */
export function countFeaturesInWindow(histogram: TimeHistogram, window: TimeWindowRange): number {
  if (!Number.isFinite(window.startMs) || !Number.isFinite(window.endMs)) return 0;
  const startMs = Math.min(window.startMs, window.endMs);
  const endMs = Math.max(window.startMs, window.endMs);

  if (histogram.instantTimestamps !== undefined || histogram.spanEntries !== undefined) {
    let count = 0;
    const instants = histogram.instantTimestamps;
    if (instants && instants.length > 0) {
      count += upperBound(instants, endMs) - lowerBound(instants, startMs);
    }
    const spans = histogram.spanEntries;
    if (spans && spans.length > 0) {
      const normalizedWindow = { startMs, endMs };
      for (let i = 0; i < spans.length; i += 1) {
        const entry = spans[i];
        if (isTimeSpanVisibleInWindow(entry, normalizedWindow)) {
          count += entry.weight;
        }
      }
    }
    return count;
  }

  let count = 0;
  const totalBins = histogram.bins.length;
  for (let i = 0; i < totalBins; i += 1) {
    const bin = histogram.bins[i];
    if (isBinInWindow(bin, window, totalBins)) {
      count += bin.count;
    }
  }
  return count;
}

function resolveMinWidthMs(minMs: number, maxMs: number, minWidthMs?: number): number {
  const span = Math.max(0, maxMs - minMs);
  if (span === 0) return 0;
  if (typeof minWidthMs === "number" && Number.isFinite(minWidthMs)) {
    return Math.min(span, Math.max(0, minWidthMs));
  }
  return span * MIN_WINDOW_FRACTION;
}

/**
 * Clamp and order a time window inside `[minMs, maxMs]`, enforcing a minimum
 * width so the handles remain separable.
 */
export function clampTimeWindow(
  window: TimeWindowRange,
  minMs: number,
  maxMs: number,
  minWidthMs?: number,
): TimeWindowRange | null {
  if (
    !Number.isFinite(minMs) ||
    !Number.isFinite(maxMs) ||
    !Number.isFinite(window.startMs) ||
    !Number.isFinite(window.endMs)
  ) {
    return null;
  }
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const span = hi - lo;
  if (span <= 0) return { startMs: lo, endMs: hi };

  const minWidth = resolveMinWidthMs(lo, hi, minWidthMs);
  let startMs = Math.min(hi, Math.max(lo, Math.min(window.startMs, window.endMs)));
  let endMs = Math.min(hi, Math.max(lo, Math.max(window.startMs, window.endMs)));

  if (endMs - startMs < minWidth) {
    endMs = Math.min(hi, startMs + minWidth);
    if (endMs - startMs < minWidth) {
      startMs = Math.max(lo, endMs - minWidth);
    }
  }

  return { startMs, endMs };
}

/**
 * Build an initial brushed window around `anchorMs` (or the start of the
 * timeline) occupying `fraction` of the total span.
 */
export function createDefaultTimeWindow(
  minMs: number,
  maxMs: number,
  anchorMs?: number,
  fraction = DEFAULT_WINDOW_FRACTION,
): TimeWindowRange | null {
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return null;
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const span = hi - lo;
  if (span <= 0) return { startMs: lo, endMs: hi };

  const clampedFraction = Number.isFinite(fraction)
    ? Math.min(1, Math.max(MIN_WINDOW_FRACTION, fraction))
    : DEFAULT_WINDOW_FRACTION;
  const width = span * clampedFraction;
  const anchor =
    typeof anchorMs === "number" && Number.isFinite(anchorMs)
      ? Math.min(hi, Math.max(lo, anchorMs))
      : lo;

  let startMs = anchor;
  let endMs = startMs + width;
  if (endMs > hi) {
    endMs = hi;
    startMs = Math.max(lo, hi - width);
  }
  return { startMs, endMs };
}

/**
 * Translate a time window by `deltaMs` while preserving its duration and
 * keeping both endpoints inside `[minMs, maxMs]`.
 */
export function translateTimeWindow(
  window: TimeWindowRange,
  deltaMs: number,
  minMs: number,
  maxMs: number,
): TimeWindowRange {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const span = hi - lo;
  const orderedStart = Math.min(window.startMs, window.endMs);
  const orderedEnd = Math.max(window.startMs, window.endMs);
  const duration = Math.min(span, Math.max(0, orderedEnd - orderedStart));

  if (duration >= span || !Number.isFinite(deltaMs)) {
    return duration >= span
      ? { startMs: lo, endMs: hi }
      : {
          startMs: Math.min(hi - duration, Math.max(lo, orderedStart)),
          endMs: Math.min(hi, Math.max(lo + duration, orderedEnd)),
        };
  }

  let nextStart = orderedStart + deltaMs;
  if (nextStart < lo) nextStart = lo;
  if (nextStart + duration > hi) nextStart = hi - duration;
  return { startMs: nextStart, endMs: nextStart + duration };
}

/**
 * Resize one edge (`"start"` or `"end"`) of a time window toward `targetMs`,
 * clamping to `[minMs, maxMs]` and preserving the minimum window width.
 */
export function resizeTimeWindow(
  window: TimeWindowRange,
  edge: TimeWindowEdge,
  targetMs: number,
  minMs: number,
  maxMs: number,
  minWidthMs?: number,
): TimeWindowRange {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const startMs = Math.min(hi, Math.max(lo, Math.min(window.startMs, window.endMs)));
  const endMs = Math.min(hi, Math.max(lo, Math.max(window.startMs, window.endMs)));
  if (!Number.isFinite(targetMs)) return { startMs, endMs };

  const minWidth = resolveMinWidthMs(lo, hi, minWidthMs);
  if (edge === "start") {
    const maxStart = Math.max(lo, endMs - minWidth);
    const nextStart = Math.min(maxStart, Math.max(lo, targetMs));
    return { startMs: nextStart, endMs };
  }
  const minEnd = Math.min(hi, startMs + minWidth);
  const nextEnd = Math.min(hi, Math.max(minEnd, targetMs));
  return { startMs, endMs: nextEnd };
}

/**
 * Create a window from a drag gesture between `anchorMs` and `currentMs` in
 * either direction, clamped to `[minMs, maxMs]`.
 */
export function createWindowFromDrag(
  anchorMs: number,
  currentMs: number,
  minMs: number,
  maxMs: number,
  minWidthMs?: number,
): TimeWindowRange {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const a = Number.isFinite(anchorMs) ? Math.min(hi, Math.max(lo, anchorMs)) : lo;
  const b = Number.isFinite(currentMs) ? Math.min(hi, Math.max(lo, currentMs)) : a;
  const clamped = clampTimeWindow(
    { startMs: Math.min(a, b), endMs: Math.max(a, b) },
    lo,
    hi,
    minWidthMs,
  );
  return clamped ?? { startMs: lo, endMs: hi };
}

/** Convert a time window into `[0, 1]` axis fractions. */
export function windowToFractions(
  window: TimeWindowRange,
  minMs: number,
  maxMs: number,
): { startFraction: number; endFraction: number } {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const span = hi - lo;
  if (!Number.isFinite(span) || span <= 0) {
    return { startFraction: 0, endFraction: 1 };
  }
  const s = Math.min(window.startMs, window.endMs);
  const e = Math.max(window.startMs, window.endMs);
  return {
    startFraction: Math.min(1, Math.max(0, (s - lo) / span)),
    endFraction: Math.min(1, Math.max(0, (e - lo) / span)),
  };
}

/** Map a normalized `[0, 1]` track fraction to an epoch-millisecond timestamp. */
export function fractionToEpochMs(fraction: number, minMs: number, maxMs: number): number {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return lo + (hi - lo) * clamped;
}

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const MAX_CACHED_FORMATTERS = 32;

function getWindowDateFormatter(
  granularity: TimeGranularity,
  locale?: string,
): Intl.DateTimeFormat {
  const key = `${locale || ""}|${granularity}`;
  const cached = dateFormatterCache.get(key);
  if (cached) return cached;
  const options: Intl.DateTimeFormatOptions =
    granularity === "year"
      ? { year: "numeric", timeZone: "UTC" }
      : granularity === "month"
        ? { year: "numeric", month: "short", timeZone: "UTC" }
        : granularity === "hour" || granularity === "minute" || granularity === "second"
          ? {
              year: "numeric",
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              ...(granularity === "second" ? { second: "2-digit" as const } : {}),
              timeZone: "UTC",
            }
          : { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" };
  const formatter = new Intl.DateTimeFormat(locale || undefined, options);
  if (dateFormatterCache.size >= MAX_CACHED_FORMATTERS) {
    const oldest = dateFormatterCache.keys().next().value;
    if (oldest !== undefined) dateFormatterCache.delete(oldest);
  }
  dateFormatterCache.set(key, formatter);
  return formatter;
}

/**
 * Format an epoch-millisecond timestamp for the window range readout using the
 * active locale and timeline granularity.
 */
export function formatWindowDateLabel(
  ms: number,
  granularity: TimeGranularity,
  locale?: string,
): string {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  try {
    return getWindowDateFormatter(granularity, locale).format(date);
  } catch {
    return date
      .toISOString()
      .slice(
        0,
        granularity === "second"
          ? 19
          : granularity === "hour" || granularity === "minute"
            ? 16
            : 10,
      );
  }
}

/**
 * Build a MapLibre filter expression keeping features whose timestamp falls
 * inside the inclusive brushed window `[window.startMs, window.endMs]`.
 *
 * Matches every {@link TimeBinding.valueKind} representation without rewriting
 * feature properties and keeps undated features hidden.
 *
 * @param binding - The bound layer's time binding.
 * @param window - The brushed epoch-millisecond range.
 * @returns A MapLibre filter expression assignable to `GeoLibreLayer.timeFilter`.
 */
export function buildTimeRangeFilter(binding: TimeBinding, window: TimeWindowRange): unknown[] {
  const { property, valueKind } = binding;
  const startMs = Math.min(window.startMs, window.endMs);
  const endMs = Math.max(window.startMs, window.endMs);

  if (valueKind === "epochMs" || valueKind === "epochS") {
    const scale = valueKind === "epochS" ? 0.001 : 1;
    const value = ["to-number", ["get", property]];
    return ["all", [">=", value, startMs * scale], ["<=", value, endMs * scale]];
  }

  if (valueKind === "year") {
    const startDate = new Date(startMs);
    const startYear = startDate.getUTCFullYear();
    const minYear = Date.UTC(startYear, 0, 1) >= startMs ? startYear : startYear + 1;
    const maxYear = new Date(endMs).getUTCFullYear();
    const value = ["to-number", ["get", property]];
    return ["all", ["==", value, ["floor", value]], [">=", value, minYear], ["<=", value, maxYear]];
  }

  // Align string bounds to the stored timestamp resolution so the MapLibre
  // filter agrees with exact timestamp containment (`[startMs, endMs]`):
  // date-only strings are anchored at UTC midnight (round start up to the next
  // day, end down to the current day), and 19-char ISO datetimes compare at
  // whole-second resolution (round start up to the next second, end down).
  const unitMs = valueKind === "isoDate" ? DAY_MS : 1000;
  const boundLength = valueKind === "isoDate" ? 10 : 19;
  const lowerAligned = Math.ceil(startMs / unitMs) * unitMs;
  const upperAligned = Math.floor(endMs / unitMs) * unitMs;
  const toBound = (ms: number): string => new Date(ms).toISOString().slice(0, boundLength);
  const value = ["slice", ["to-string", ["get", property]], 0, boundLength];
  return ["all", [">=", value, toBound(lowerAligned)], ["<=", value, toBound(upperAligned)]];
}

/**
 * Point-in-time visibility predicate for a KML `<TimeSpan>` / `<TimeStamp>`
 * frame (half-open `[begin, end)`, or open-ended `[begin, +Infinity)`).
 */
export function isTimeSpanVisibleAtInstant(
  frame: { begin: number; end: number | null },
  nowMs: number,
): boolean {
  if (!Number.isFinite(frame.begin) || !Number.isFinite(nowMs)) return false;
  return nowMs >= frame.begin && (frame.end === null || nowMs < frame.end);
}

/**
 * Range-window visibility predicate for a KML `<TimeSpan>` / `<TimeStamp>`
 * frame against an inclusive brushed window `[startMs, endMs]`.
 *
 * - Open-ended frames (`end === null`) stay visible whenever `begin <= endMs`.
 * - Instantaneous `<TimeStamp>` frames (`end <= begin`) are visible whenever
 *   `begin` falls in `[startMs, endMs]`.
 * - Bounded `<TimeSpan>` intervals `[begin, end)` are visible whenever they
 *   overlap `[startMs, endMs]`, i.e. `begin <= endMs && end > startMs`.
 */
export function isTimeSpanVisibleInWindow(
  frame: { begin: number; end: number | null },
  window: TimeWindowRange,
): boolean {
  if (
    !Number.isFinite(frame.begin) ||
    !Number.isFinite(window.startMs) ||
    !Number.isFinite(window.endMs)
  ) {
    return false;
  }
  const startMs = Math.min(window.startMs, window.endMs);
  const endMs = Math.max(window.startMs, window.endMs);
  if (frame.end === null || !Number.isFinite(frame.end)) {
    return frame.begin <= endMs;
  }
  if (frame.end <= frame.begin) {
    return frame.begin >= startMs && frame.begin <= endMs;
  }
  return frame.begin <= endMs && frame.end > startMs;
}

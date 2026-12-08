/**
 * Pure data helpers for the attribute Charts panel: numeric-column detection,
 * histogram binning, and scatter extraction. Kept free of any rendering or React
 * so they can be unit-tested in isolation; the SVG drawing lives in the dialog
 * component. Operates on the same `{ properties }` rows the attribute table
 * already builds for both GeoJSON and DuckDB query layers.
 */

import type { IndicatorAggregation } from "@geolibre/core";
import { typicalRange } from "./typical-range";

export type ChartType = "histogram" | "scatter" | "bar" | "line" | "box" | "pie";

/** A row as seen by the chart helpers — only its property bag matters. */
export interface ChartRow {
  properties: Record<string, unknown>;
}

export const MIN_HISTOGRAM_BINS = 1;
export const MAX_HISTOGRAM_BINS = 50;
export const DEFAULT_HISTOGRAM_BINS = 10;
/** A field is offered as a bar category only if it has at most this many
 * distinct values (so high-cardinality id/text columns are excluded). */
export const MAX_CATEGORY_CARDINALITY = 50;
/** The bar chart renders at most this many categories (top-N by value). */
export const MAX_BAR_CATEGORIES = 20;
/** The pie chart renders at most this many slices; the rest fold into "(other)". */
export const MAX_PIE_SLICES = 8;

/**
 * Parse a value into a finite number, or null when it cannot be one. Numeric
 * strings (`"42"`, `" 3.5 "`) are accepted; empty/blank, boolean, null, NaN and
 * Infinity are rejected so they never enter a chart.
 */
export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const next = Number(trimmed);
    return Number.isFinite(next) ? next : null;
  }
  return null;
}

/**
 * Test whether a stored field value contributes to numeric type inference.
 * Only explicit numeric values qualify. Callers handling string-only data
 * sources adapt their analysis rows with {@link coerceNumericStringRows} first.
 */
export function isNumericFieldValue(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True when a string encodes an integer with meaningful leading zeroes. */
function hasLeadingZeroes(value: string): boolean {
  return /^[+-]?0\d+$/.test(value.trim());
}

/** True for common delimited-text headers that conventionally hold identifiers. */
function isIdentifierFieldName(key: string): boolean {
  const normalized = key.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase();
  if (/(^|[\s_-])(id|fid|code|fips|zip|zipcode|postal)([\s_-]|$)/.test(normalized)) {
    return true;
  }
  const compact = normalized.replace(/[\s_-]/g, "");
  return (
    /^(geo|object|feature|row)id\d*$/.test(compact) ||
    /^(state|county|place)fp\d*$/.test(compact) ||
    /^(tract|block)ce\d*$/.test(compact)
  );
}

/**
 * Convert numeric-looking strings in analysis rows without changing the source
 * data. String-oriented sources use this adapter because measurements may be
 * stored as text even though summaries should treat them as numeric. Since the
 * values carry no declared field types, common identifier headers and integer
 * strings with leading zeroes remain text.
 *
 * The decision is per column, not per value: a column is converted only when its
 * numeric-looking values would carry it past the same threshold the summaries
 * apply (at least two of them, and at least half of the populated rows). A
 * mostly-free-text column holding a stray `"3.0"` therefore keeps that cell
 * verbatim, so its distinct-value counts and top-value labels stay faithful to
 * what the file says.
 */
export function coerceNumericStringRows(rows: ChartRow[]): ChartRow[] {
  const textKeys = new Set<string>();
  const populatedCounts = new Map<string, number>();
  const numericCounts = new Map<string, number>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row.properties)) {
      if (value == null || value === "") continue;
      populatedCounts.set(key, (populatedCounts.get(key) ?? 0) + 1);
      if (typeof value === "string" && (isIdentifierFieldName(key) || hasLeadingZeroes(value))) {
        textKeys.add(key);
        continue;
      }
      // Values already stored as numbers count toward the threshold too, since
      // they are what the summaries will see after this pass.
      const countsAsNumeric =
        isNumericFieldValue(value) || (typeof value === "string" && toFiniteNumber(value) !== null);
      if (countsAsNumeric) numericCounts.set(key, (numericCounts.get(key) ?? 0) + 1);
    }
  }

  const numericKeys = new Set<string>();
  for (const [key, numeric] of numericCounts) {
    if (textKeys.has(key)) continue;
    if (numeric >= 2 && numeric >= (populatedCounts.get(key) ?? 0) / 2) numericKeys.add(key);
  }
  if (numericKeys.size === 0) return rows;

  return rows.map((row) => {
    let properties: Record<string, unknown> | null = null;
    for (const [key, value] of Object.entries(row.properties)) {
      if (!numericKeys.has(key) || typeof value !== "string") continue;
      const numeric = toFiniteNumber(value);
      if (numeric === null) continue;
      properties ??= { ...row.properties };
      properties[key] = numeric;
    }
    return properties ? { ...row, properties } : row;
  });
}

/**
 * Narrow whole-layer analysis rows to the features named by `featureIds`.
 *
 * The analysis rows come from {@link coerceNumericStringRows} over the entire
 * layer, so they line up index for index with the source rows they were built
 * from. Picking out of that array — rather than re-coercing the subset — is what
 * keeps a field's numeric/text inference identical no matter which statistics
 * scope (all / filtered / selected) is showing: the threshold is always measured
 * against the full layer.
 *
 * @param analysisRows The coerced rows for the whole layer.
 * @param sourceRows The rows those were built from, same length and order.
 * @param featureIds The features to keep.
 * @returns The coerced rows for those features, in layer order.
 */
export function pickAnalysisRows(
  analysisRows: ChartRow[],
  sourceRows: { featureId: string }[],
  featureIds: ReadonlySet<string>,
): ChartRow[] {
  return analysisRows.filter((_, index) => featureIds.has(sourceRows[index].featureId));
}

/**
 * The distinct non-empty values of a category field, sorted for display. Used
 * by the selector widget to build its list of value chips.
 *
 * @param rows The rows to read, each carrying its own property bag.
 * @param key The category field to collect values from.
 * @returns The sorted distinct values, with blank, whitespace-only, and nullish
 *   entries dropped.
 */
export function distinctCategoryValues(rows: ChartRow[], key: string): string[] {
  const values = new Set<string>();
  for (const row of rows) {
    // Keep the original spelling as the chip label, but treat an all-whitespace
    // value as blank so it cannot render as an empty, unlabelled chip.
    const value = String(row.properties[key] ?? "");
    if (value.trim() !== "") values.add(value);
  }
  return Array.from(values).sort((a, b) => a.localeCompare(b));
}

/** One selector widget's active choice: a category field and the values picked
 * from it. An empty `values` list means the selector is not filtering. */
export interface CategorySelection {
  field: string;
  values: string[];
}

/**
 * Narrow rows to those matching every active selection. Values within one
 * selection are OR-ed (a multi-select picking Africa and Asia keeps both), and
 * separate selections are AND-ed (a continent selector and an income selector
 * together keep only rows satisfying both). Selections with no values are
 * ignored, so an untouched selector never hides anything.
 *
 * @param rows The rows to narrow.
 * @param selections The active selections to apply.
 * @returns The matching rows, or the original array when nothing is selected.
 */
export function filterRowsBySelections(
  rows: ChartRow[],
  selections: CategorySelection[],
): ChartRow[] {
  const active = selections.filter((selection) => selection.values.length > 0);
  if (active.length === 0) return rows;
  // Compare against the same string form distinctCategoryValues produces, so a
  // numeric or boolean category matches the chip the user actually clicked.
  const matchers = active.map((selection) => ({
    field: selection.field,
    values: new Set(selection.values),
  }));
  return rows.filter((row) =>
    matchers.every((matcher) => matcher.values.has(String(row.properties[matcher.field] ?? ""))),
  );
}

// One collator for every text comparison: a bare localeCompare re-resolves the
// locale on each call, and a sort makes O(n log n) of them.
const textCollator = new Intl.Collator();

/**
 * Order rows by one property for the dashboard list widget. Two finite-number
 * values (numeric strings included) compare numerically, anything else as
 * locale-aware text, and in a column mixing the two every number sorts before
 * every text value. Rows with no value for the field (null, undefined or a
 * blank string) always sort last, whichever the direction, so a descending
 * "top N" never leads with empty cells.
 *
 * @param rows The rows to order; the array itself is not mutated.
 * @param field The property to sort by; empty leaves the order unchanged.
 * @param direction "asc" for smallest first, "desc" for largest first.
 * @returns A sorted copy, or the original array when no field is given.
 */
export function sortRowsByField(
  rows: ChartRow[],
  field: string | undefined,
  direction: "asc" | "desc",
): ChartRow[] {
  if (!field) return rows;
  const sign = direction === "asc" ? 1 : -1;
  const isMissing = (value: unknown) =>
    value === null || value === undefined || (typeof value === "string" && value.trim() === "");
  return [...rows].sort((a, b) => {
    const av = a.properties[field];
    const bv = b.properties[field];
    const aMissing = isMissing(av);
    const bMissing = isMissing(bv);
    if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
    const an = toFiniteNumber(av);
    const bn = toFiniteNumber(bv);
    if (an !== null && bn !== null) return sign * (an - bn);
    // In a mixed column numbers come before text either way; comparing a
    // number against text as strings would make the order non-transitive.
    if (an !== null || bn !== null) return an !== null ? -1 : 1;
    return sign * textCollator.compare(String(av), String(bv));
  });
}

/**
 * The columns a dashboard list widget offers, numeric fields first and then the
 * rest, each listed once. `categoryColumnOptions` falls back to every column
 * (numeric ones included), so concatenating the two lists naively shows the
 * numeric fields twice.
 *
 * @param numeric The layer's numeric columns.
 * @param category The layer's category column options.
 * @returns The de-duplicated column list, order preserved.
 */
export function listColumnOptions(numeric: string[], category: string[]): string[] {
  return [...new Set([...numeric, ...category])];
}

/**
 * Columns suitable for charting: a key counts as numeric when it has at least
 * two finite-number values and those make up at least half of its non-null
 * values (so an id-like column of mostly strings with a stray number is
 * excluded). Returned in the order the columns were given.
 */
export function numericColumns(rows: ChartRow[], columns: string[]): string[] {
  return columns.filter((key) => {
    let numeric = 0;
    let nonNull = 0;
    for (const row of rows) {
      const raw = row.properties[key];
      if (raw == null || raw === "") continue;
      nonNull += 1;
      if (isNumericFieldValue(raw)) numeric += 1;
    }
    return numeric >= 2 && numeric >= nonNull / 2;
  });
}

/** Pull the finite numeric values of one column out of the rows. */
export function numericValues(rows: ChartRow[], key: string): number[] {
  const values: number[] = [];
  for (const row of rows) {
    const value = row.properties[key];
    if (isNumericFieldValue(value)) values.push(value);
  }
  return values;
}

/** Compute the indicator value from layer data and an aggregation. Returns
 * null when there is no numeric data to aggregate. Count works on any layer. */
export function computeIndicator(
  rows: ChartRow[],
  field: string | undefined,
  aggregation: IndicatorAggregation,
): number | null {
  if (aggregation === "count") {
    return rows.length;
  }
  if (!field) return null;
  // Reuse the shared coercion so numeric strings count, as they do in the charts.
  const values = numericValues(rows, field);
  if (values.length === 0) return null;
  switch (aggregation) {
    case "sum":
      return values.reduce((a, b) => a + b, 0);
    case "mean":
      return values.reduce((a, b) => a + b, 0) / values.length;
    case "min":
      return values.reduce((a, b) => Math.min(a, b), Infinity);
    case "max":
      return values.reduce((a, b) => Math.max(a, b), -Infinity);
    case "median": {
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }
    default:
      return null;
  }
}

export interface HistogramBin {
  /** Inclusive lower edge. */
  x0: number;
  /** Exclusive upper edge (inclusive for the final bin). */
  x1: number;
  count: number;
}

export interface HistogramResult {
  bins: HistogramBin[];
  /** The span the equal-width bins cover (the 1st–99th percentile when clipped). */
  min: number;
  max: number;
  /** How many values were binned, overflow bins included. */
  total: number;
  /** The tallest bin's count (overflow bins included), for scaling the y axis. */
  maxCount: number;
  /**
   * Values below `min`, from the field's true minimum. Present only when
   * outliers clipped the bins to the typical range (see
   * {@link HistogramOptions.clipOutliers}) and some value lies below it.
   */
  underflow?: HistogramBin;
  /** Values above `max`, up to the field's true maximum. As {@link underflow}. */
  overflow?: HistogramBin;
}

export interface HistogramOptions {
  /**
   * Span the bins over the 1st–99th percentile when a few outliers would
   * otherwise crowd every typical value into one bar (#3455), gathering the
   * values beyond it into {@link HistogramResult.underflow} and
   * {@link HistogramResult.overflow}. Values without outliers bin over their
   * exact extent either way.
   */
  clipOutliers?: boolean;
}

/**
 * Bin a set of values into `binCount` equal-width buckets. Returns null when
 * there are no values. When every value is identical (min === max) a single
 * bin holding them all is returned, avoiding a zero-width divide.
 *
 * With `clipOutliers`, the buckets span the values' typical range instead of
 * their extent when outliers stretch it (see `typicalRange`), and the values
 * beyond it are counted in an underflow and an overflow bin, so the counts
 * still add up to `total`.
 */
export function computeHistogram(
  values: number[],
  binCount: number,
  options: HistogramOptions = {},
): HistogramResult | null {
  if (values.length === 0) return null;

  let min = values[0];
  let max = values[0];
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }

  if (min === max) {
    return {
      bins: [{ x0: min, x1: max, count: values.length }],
      min,
      max,
      total: values.length,
      maxCount: values.length,
    };
  }

  const range = options.clipOutliers ? typicalRange(values) : null;
  const extentMin = min;
  const extentMax = max;
  if (range?.clipped) {
    min = range.low;
    max = range.high;
  }

  const requested = Math.trunc(binCount);
  // Clamp a finite request into range (so 0 → 1, not the default); fall back to
  // the default only for a non-finite request (NaN/Infinity).
  const count = Number.isFinite(requested)
    ? Math.max(MIN_HISTOGRAM_BINS, Math.min(MAX_HISTOGRAM_BINS, requested))
    : DEFAULT_HISTOGRAM_BINS;
  const width = (max - min) / count;
  const bins: HistogramBin[] = Array.from({ length: count }, (_, i) => ({
    x0: min + i * width,
    x1: i === count - 1 ? max : min + (i + 1) * width,
    count: 0,
  }));
  let below = 0;
  let above = 0;

  for (const value of values) {
    if (value < min) {
      below += 1;
    } else if (value > max) {
      above += 1;
    } else {
      // Clamp so the maximum value lands in the last bin rather than index `count`.
      const index = Math.min(count - 1, Math.floor((value - min) / width));
      bins[index].count += 1;
    }
  }

  let maxCount = Math.max(below, above);
  for (const bin of bins) {
    if (bin.count > maxCount) maxCount = bin.count;
  }

  const result: HistogramResult = { bins, min, max, total: values.length, maxCount };
  if (below > 0) result.underflow = { x0: extentMin, x1: min, count: below };
  if (above > 0) result.overflow = { x0: max, x1: extentMax, count: above };
  return result;
}

export interface ScatterPoint {
  x: number;
  y: number;
}

/** Cap on scatter points actually rendered, to bound SVG node count. */
export const MAX_SCATTER_POINTS = 2000;

export interface ScatterResult {
  /** Points to render — a leading sample capped at `MAX_SCATTER_POINTS`. */
  points: ScatterPoint[];
  /** All valid (x, y) pairs; `points` is a sample of these when capped. */
  total: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

/**
 * Extract the (x, y) pairs where both columns hold a finite number. Returns null
 * when no row has both. Extents span every valid pair. When there are more than
 * `maxPoints`, `points` is an **evenly strided** subset (not the leading rows)
 * so a huge — and often spatially-ordered — layer renders a representative
 * sample rather than just its first features; `total` reports the full count.
 */
export function computeScatter(
  rows: ChartRow[],
  xKey: string,
  yKey: string,
  maxPoints: number = MAX_SCATTER_POINTS,
): ScatterResult | null {
  const all: ScatterPoint[] = [];
  let xMin = 0;
  let xMax = 0;
  let yMin = 0;
  let yMax = 0;
  for (const row of rows) {
    const x = row.properties[xKey];
    const y = row.properties[yKey];
    if (!isNumericFieldValue(x) || !isNumericFieldValue(y)) continue;
    if (all.length === 0) {
      xMin = xMax = x;
      yMin = yMax = y;
    } else {
      if (x < xMin) xMin = x;
      if (x > xMax) xMax = x;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }
    all.push({ x, y });
  }
  if (all.length === 0) return null;

  let points = all;
  if (all.length > maxPoints) {
    const stride = Math.ceil(all.length / maxPoints);
    points = all.filter((_, index) => index % stride === 0);
  }
  return { points, total: all.length, xMin, xMax, yMin, yMax };
}

/**
 * Format a numeric axis label compactly: integers as-is, otherwise up to 3
 * significant-ish decimals with trailing zeros trimmed. Large/small magnitudes
 * fall back to exponential so labels stay short.
 */
export function formatAxisValue(value: number): string {
  if (!Number.isFinite(value)) return "";
  const abs = Math.abs(value);
  // Exponential for extreme magnitudes — checked before the integer path so a
  // huge integer (e.g. 9e15) doesn't print 16 digits and overflow the label.
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e7)) {
    return value.toExponential(1);
  }
  if (Number.isInteger(value)) return String(value);
  return parseFloat(value.toFixed(3)).toString();
}

// A column also counts as categorical only when its distinct values are few:
// at most this many in absolute terms, OR at most this fraction of its non-null
// rows. This rejects mostly-unique id/text columns and continuous numeric fields
// (which have ~one distinct value per row) while still accepting genuine
// enumerations even in small datasets.
const CATEGORY_ABSOLUTE_LIMIT = 15;
const CATEGORY_RATIO = 0.5;

/**
 * Columns suitable as a bar-chart category: a field whose non-null values have
 * between one and `MAX_CATEGORY_CARDINALITY` distinct entries AND are repetitive
 * enough to be a category rather than an id (see the limits above). Low-
 * cardinality numeric codes (e.g. a year or class id) qualify; a continuous
 * numeric field or a unique-per-row text column does not.
 */
export function categoricalColumns(
  rows: ChartRow[],
  columns: string[],
  maxCardinality: number = MAX_CATEGORY_CARDINALITY,
): string[] {
  return columns.filter((key) => {
    const distinct = new Set<string>();
    let nonNull = 0;
    for (const row of rows) {
      const raw = row.properties[key];
      if (raw == null || raw === "") continue;
      nonNull += 1;
      distinct.add(String(raw));
      if (distinct.size > maxCardinality) return false;
    }
    if (distinct.size < 1) return false;
    // A field where every populated row is unique is an id, not a category —
    // reject it even in a small sample where the limit below would let it pass.
    if (nonNull > 1 && distinct.size === nonNull) return false;
    const limit = Math.max(CATEGORY_ABSOLUTE_LIMIT, nonNull * CATEGORY_RATIO);
    return distinct.size <= limit;
  });
}

/**
 * Every field that can label a chart category, with detected low-cardinality
 * fields first so the automatic selection remains useful. Unique labels such
 * as names and IDs must stay available for explicitly configured charts.
 */
export function categoryColumnOptions(rows: ChartRow[], columns: string[]): string[] {
  const preferred = categoricalColumns(rows, columns);
  if (preferred.length === 0) return columns;
  const preferredSet = new Set(preferred);
  return [...preferred, ...columns.filter((column) => !preferredSet.has(column))];
}

export type BarAggregation = "count" | "sum" | "mean";

export interface BarDatum {
  label: string;
  /** The aggregated value the bar's length encodes. */
  value: number;
  /** How many rows fell into this category (independent of aggregation). */
  count: number;
}

export interface BarResult {
  bars: BarDatum[];
  /** Largest bar value, for scaling (>= 0). */
  maxValue: number;
  /** Smallest bar value; negative when sum/mean produce negatives. */
  minValue: number;
  /** Categories dropped past the top-N cap. */
  truncated: number;
}

/**
 * Group rows by a category field and aggregate. `count` tallies rows per
 * category; `sum`/`mean` reduce the finite values of `valueKey`. Bars are sorted
 * by value descending and capped at `maxBars` (the remainder is reported in
 * `truncated`). Null/blank category values are bucketed as "(blank)". Returns
 * null when there are no rows, or — for `sum`/`mean` — when no category has any
 * numeric value to aggregate (those categories are dropped rather than shown as
 * misleading zero bars).
 */
export function computeBar(
  rows: ChartRow[],
  categoryKey: string,
  aggregation: BarAggregation,
  valueKey: string | null,
  maxBars: number = MAX_BAR_CATEGORIES,
): BarResult | null {
  const groups = new Map<string, { count: number; sum: number; numericCount: number }>();
  for (const row of rows) {
    const raw = row.properties[categoryKey];
    const label = raw == null || raw === "" ? "(blank)" : String(raw);
    const group = groups.get(label) ?? { count: 0, sum: 0, numericCount: 0 };
    group.count += 1;
    if (aggregation !== "count" && valueKey) {
      const value = row.properties[valueKey];
      if (isNumericFieldValue(value)) {
        group.sum += value;
        group.numericCount += 1;
      }
    }
    groups.set(label, group);
  }
  if (groups.size === 0) return null;

  const all: BarDatum[] = [...groups.entries()]
    // For sum/mean, drop categories with no numeric samples rather than show a
    // misleading zero bar that could also displace a real category from top-N.
    .filter(([, group]) => aggregation === "count" || group.numericCount > 0)
    .map(([label, group]) => {
      let value = group.count;
      if (aggregation === "sum") value = group.sum;
      else if (aggregation === "mean") value = group.sum / group.numericCount;
      return { label, value, count: group.count };
    });
  if (all.length === 0) return null;
  all.sort((a, b) => b.value - a.value);

  const bars = all.slice(0, Math.max(1, maxBars));
  let maxValue = 0;
  let minValue = 0;
  for (const bar of bars) {
    if (bar.value > maxValue) maxValue = bar.value;
    if (bar.value < minValue) minValue = bar.value;
  }
  return { bars, maxValue, minValue, truncated: Math.max(0, all.length - bars.length) };
}

export interface PieSlice {
  label: string;
  /** The slice's share of the whole (count, or summed value). */
  value: number;
  /** How many rows fell into this slice. */
  count: number;
}

export interface PieResult {
  slices: PieSlice[];
  /** Sum of every slice value (the whole the slices divide). */
  total: number;
  /** Rows folded into the trailing "(other)" slice (0 when none). */
  otherCount: number;
}

/**
 * Group rows by a category field into pie slices. `count` tallies rows per
 * category; any other aggregation sums the finite values of `valueKey`. Because
 * a pie shows parts of a whole, only positive contributions are kept (negative
 * or zero sums are dropped). Slices are sorted by value descending and capped at
 * `maxSlices`; the remainder is merged into a single "(other)" slice rather than
 * dropped. Null/blank category values bucket as "(blank)". Returns null when no
 * positive slice survives.
 */
export function computePie(
  rows: ChartRow[],
  categoryKey: string,
  aggregation: BarAggregation,
  valueKey: string | null,
  maxSlices: number = MAX_PIE_SLICES,
): PieResult | null {
  const groups = new Map<string, { count: number; sum: number }>();
  for (const row of rows) {
    const raw = row.properties[categoryKey];
    const label = raw == null || raw === "" ? "(blank)" : String(raw);
    const group = groups.get(label) ?? { count: 0, sum: 0 };
    group.count += 1;
    if (aggregation !== "count" && valueKey) {
      const value = row.properties[valueKey];
      if (isNumericFieldValue(value)) group.sum += value;
    }
    groups.set(label, group);
  }
  if (groups.size === 0) return null;

  const all = [...groups.entries()]
    .map(([label, group]) => ({
      label,
      value: aggregation === "count" ? group.count : group.sum,
      count: group.count,
    }))
    .filter((slice) => slice.value > 0);
  if (all.length === 0) return null;
  all.sort((a, b) => b.value - a.value);

  // Floor at 2 so there is always a named slice plus the overflow bucket; a
  // limit of 1 would put every row under "(other)", which is meaningless.
  const limit = Math.max(2, maxSlices);
  let slices: PieSlice[] = all;
  let otherCount = 0;
  if (all.length > limit) {
    const head = all.slice(0, limit - 1);
    const tail = all.slice(limit - 1);
    const otherValue = tail.reduce((sum, slice) => sum + slice.value, 0);
    otherCount = tail.reduce((sum, slice) => sum + slice.count, 0);
    // Avoid a duplicate label (and a React key collision) if the data already
    // has a real "(other)" category among the shown slices.
    const foldLabel = head.some((slice) => slice.label === "(other)")
      ? "(other categories)"
      : "(other)";
    slices = [...head, { label: foldLabel, value: otherValue, count: otherCount }];
  }
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  if (total <= 0) return null;
  return { slices, total, otherCount };
}

export interface LinePoint {
  /** Original row index (x position). */
  index: number;
  value: number;
}

export interface LineResult {
  points: LinePoint[];
  min: number;
  max: number;
  /** Total row count, so x can span the full feature order. */
  length: number;
}

/**
 * The finite values of a numeric field plotted against original row order.
 * Rows without a finite value are skipped (leaving a gap), keeping each point's
 * x at its true feature index. Returns null when no row has a value.
 *
 * Like the other compute helpers, this runs synchronously over every row and is
 * meant for the in-memory feature sets the attribute table already holds; it
 * does not page very large layers (the rendered marker count is capped in the
 * dialog, but the path spans all points).
 */
export function computeLine(rows: ChartRow[], key: string): LineResult | null {
  const points: LinePoint[] = [];
  let min = Infinity;
  let max = -Infinity;
  let index = 0;
  for (const row of rows) {
    const value = row.properties[key];
    if (isNumericFieldValue(value)) {
      points.push({ index, value });
      if (value < min) min = value;
      if (value > max) max = value;
    }
    index += 1;
  }
  if (points.length === 0) return null;
  return { points, min, max, length: rows.length };
}

export interface BoxResult {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  count: number;
}

/** Linear-interpolation quantile of an already-sorted, non-empty array. */
function quantileSorted(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1];
  return next === undefined ? sorted[base] : sorted[base] + rest * (next - sorted[base]);
}

/**
 * Five-number summary (min, Q1, median, Q3, max) of a set of values. Returns
 * null when empty. Sorts a copy of all values synchronously — intended for the
 * attribute table's in-memory feature sets, not as a pager for arbitrarily
 * large query results.
 */
export function computeBox(values: number[]): BoxResult | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    q1: quantileSorted(sorted, 0.25),
    median: quantileSorted(sorted, 0.5),
    q3: quantileSorted(sorted, 0.75),
    max: sorted[sorted.length - 1],
    count: sorted.length,
  };
}

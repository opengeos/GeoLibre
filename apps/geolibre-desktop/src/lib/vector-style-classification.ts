import {
  type GeoArrowBatch,
  type GraduatedClassificationScheme,
  type VectorStyleStop,
  VALUE_ARROW_MAX_VALUE,
  createGraduatedClassBreaks,
  getGeoArrowColumnValue,
  interpolateRampColors,
  resolveLayerGeoArrow,
} from "@geolibre/core";

/** A layer's features, in the store (`geojson`) or held out of it as a GeoArrow batch. */
export interface ClassifiableLayer {
  geojson?: {
    features?: Array<{
      properties?: Record<string, unknown> | null;
    }>;
  };
  datasetId?: string;
  geoarrow?: GeoArrowBatch;
}

const CLASSIFICATION_FALLBACK_COLORS = [
  "#2563eb",
  "#16a34a",
  "#f59e0b",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
];

/** Maximum categorized rows the manual Style panel may render at once. */
export const MAX_MANUAL_CATEGORIZED_VALUES = 256;

/** Read one property of every feature, without rebuilding an out-of-store layer's features. */
function readPropertyValues(layer: ClassifiableLayer, property: string): unknown[] {
  if (layer.geojson) {
    return (layer.geojson.features ?? []).map((feature) => feature.properties?.[property]);
  }
  const batch = resolveLayerGeoArrow(layer);
  if (!batch?.columns) return (batch?.properties ?? []).map((row) => row?.[property]);
  const column = batch.columns.columns[batch.columns.names.indexOf(property)];
  if (!column) return [];
  return Array.from({ length: batch.featureCount }, (_, index) =>
    getGeoArrowColumnValue(column, index),
  );
}

/** Return the non-null values of a layer property. */
export function getPropertyValues(layer: ClassifiableLayer, property: string): unknown[] {
  if (!property) return [];

  return readPropertyValues(layer, property).filter(
    (value) => value !== null && value !== undefined,
  );
}

/** Find numeric bounds without spreading a potentially large array. */
export function numericBounds(values: number[]): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min, max };
}

/** Clamp a requested class count to the supported range. */
export function clampClassCount(value: number, min: number, max = 12): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * The label a scalar gets as a categorized stop, or null when it cannot be one.
 * The renderer matches categories by trimmed label (see vectorColorExpression in
 * packages/core/src/vector-color.ts) and MapLibre rejects a repeated label, so
 * `"A"` and `" A"`, or `1` and `"1"`, are one category.
 */
function categorizedValueLabel(value: unknown): string | null {
  if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
    return null;
  }
  return String(value).trim() || null;
}

/**
 * Count the categories {@link createCategorizedStops} can build from the values,
 * stopping once there are more than `limit`.
 */
export function countCategorizedValues(values: unknown[], limit = Infinity): number {
  const labels = new Set<string>();
  for (const value of values) {
    const label = categorizedValueLabel(value);
    if (label !== null) labels.add(label);
    if (labels.size > limit) break;
  }
  return labels.size;
}

/** Convert a scalar numeric property value without coercing blanks or non-scalars. */
export function finitePropertyNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue : null;
}

/**
 * Create graduated color stops from GeoJSON or separately loaded property values.
 */
export function createGraduatedStops(
  layer: ClassifiableLayer,
  property: string,
  classCount: number,
  colorRamp: string,
  classificationScheme: string,
  propertyValues?: unknown[],
): VectorStyleStop[] {
  const values = (propertyValues ?? getPropertyValues(layer, property))
    .map(finitePropertyNumber)
    .filter((value): value is number => value !== null);
  const count = clampClassCount(classCount, 2);
  const colors = interpolateRampColors(colorRamp, count);
  if (values.length === 0) {
    return colors.map((color, index) => ({ value: index, color }));
  }

  const { min, max } = numericBounds(values);
  if (min === max) return [{ value: min, color: colors.at(-1) ?? "#2563eb" }];

  // The breaks are class lower bounds, so `count` classes give `count` stops
  // and the top class is open-ended above (see createGraduatedClassBreaks).
  // normalizeClassificationScheme keeps the scheme to the known values; anything
  // else (including the Style panel's "manual") classifies as equal interval.
  const breaks = createGraduatedClassBreaks(
    values,
    count,
    classificationScheme as GraduatedClassificationScheme,
  );

  // Any scheme can yield fewer breaks than the requested count when the layer
  // has few unique values (duplicate breaks collapse); align the color count so
  // none are dropped.
  const stopColors =
    breaks.length === count ? colors : interpolateRampColors(colorRamp, breaks.length);

  return breaks.map((value, index) => ({
    value,
    color: stopColors[index] ?? stopColors.at(-1) ?? "#2563eb",
  }));
}

/**
 * The first `count` items of a stable sort, without sorting them all: a column
 * can hold a distinct value for every feature.
 */
function firstInOrder<T>(items: Iterable<T>, count: number, compare: (a: T, b: T) => number): T[] {
  const first: T[] = [];
  for (const item of items) {
    if (first.length === count && compare(item, first[count - 1]) >= 0) continue;
    // Binary search for the place after every item that is not larger.
    let low = 0;
    let high = first.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(item, first[middle]) < 0) high = middle;
      else low = middle + 1;
    }
    first.splice(low, 0, item);
    if (first.length > count) first.pop();
  }
  return first;
}

/**
 * Create categorized color stops from GeoJSON or separately loaded property values.
 *
 * Automatic style suggestions intentionally recognize at most
 * {@link MAX_CATEGORICAL_VALUES} distinct values so suggested legends stay
 * compact. Manual categorized styling can request every distinct value.
 */
export function createCategorizedStops(
  layer: ClassifiableLayer,
  property: string,
  classCount: number,
  colorRamp: string,
  classificationScheme: string,
  propertyValues?: unknown[],
): VectorStyleStop[] {
  const categories = new Map<
    string,
    {
      value: string | number;
      count: number;
      firstSeen: number;
      spellings: Set<string>;
    }
  >();
  for (const value of propertyValues ?? getPropertyValues(layer, property)) {
    const label = categorizedValueLabel(value);
    if (label === null) continue;
    let category = categories.get(label);
    if (category) {
      category.count += 1;
    } else {
      category = {
        value: value as string | number,
        count: 1,
        firstSeen: categories.size,
        spellings: new Set(),
      };
      categories.set(label, category);
    }
    if (String(value) !== label) category.spellings.add(String(value));
  }

  const count = clampClassCount(classCount, 1, MAX_MANUAL_CATEGORIZED_VALUES);
  const alphabetical = classificationScheme === "alphabetical";
  const { compare } = new Intl.Collator(
    undefined,
    alphabetical ? { numeric: true, sensitivity: "base" } : {},
  );
  const sortedCategories = firstInOrder(categories.values(), count, (a, b) => {
    if (alphabetical) return compare(String(a.value), String(b.value));
    if (classificationScheme === "first-values") {
      return a.firstSeen - b.firstSeen;
    }
    return b.count - a.count || compare(String(a.value), String(b.value));
  });
  const colors = interpolateRampColors(
    colorRamp,
    Math.min(count, sortedCategories.length || count),
  );

  return sortedCategories.map((category, index) => ({
    value: category.value,
    color:
      colors[index] ??
      CLASSIFICATION_FALLBACK_COLORS[index % CLASSIFICATION_FALLBACK_COLORS.length]!,
    ...(category.spellings.size > 0 ? { spellings: [...category.spellings] } : {}),
  }));
}

/**
 * Numeric min/max for a property, used to seed proportional-symbol value
 * bounds when the user picks a size field. Returns `null` when the column has
 * no finite numbers or every value is the same (a zero-width range cannot
 * drive an interpolate).
 */
export function proportionalSizeBounds(
  layer: ClassifiableLayer,
  property: string,
  propertyValues?: unknown[],
): { min: number; max: number } | null {
  if (!property) return null;
  const values = (propertyValues ?? getPropertyValues(layer, property))
    .map(finitePropertyNumber)
    .filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  const { min, max } = numericBounds(values);
  if (!(Number.isFinite(min) && Number.isFinite(max)) || min === max) return null;
  return { min, max };
}

/** Leading digits the largest value of an arrow scale may be rounded up to. */
const ARROW_SCALE_DIGITS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/**
 * The value that gets the longest arrow when a field is first drawn as arrows:
 * its largest value, ignoring the sign, rounded up so that the legend reads 25
 * and 12.5 rather than 23.71 and 11.855.
 *
 * @returns The value, or `null` when the field holds no number but zero.
 */
export function valueArrowMaxValue(layer: ClassifiableLayer, property: string): number | null {
  let largest = 0;
  for (const raw of property ? getPropertyValues(layer, property) : []) {
    largest = Math.max(largest, Math.abs(finitePropertyNumber(raw) ?? 0));
  }
  if (largest === 0) return null;
  const power = Math.floor(Math.log10(largest));
  // Read as decimals: 1.2 * 10 ** -3 is 0.0012000000000000001.
  const rounded = ARROW_SCALE_DIGITS.map((digits) => Number(`${digits}e${power}`));
  return Math.min(
    VALUE_ARROW_MAX_VALUE,
    rounded.find((candidate) => candidate >= largest) ?? largest,
  );
}

/**
 * True when a property has at least two *distinct* finite numeric values, so a
 * graduated classification has a range to break up.
 *
 * Distinct, not merely two values: a constant column yields a single class, and
 * the Style panel then refuses to apply the renderer it was offered.
 */
export function isNumericProperty(layer: ClassifiableLayer, property: string): boolean {
  // Read values the way createGraduatedStops does, so a boolean or blank-string
  // column (which `Number()` would coerce to 0/1) is not offered as numeric and
  // then classified into placeholder stops.
  const numericValues = getPropertyValues(layer, property)
    .map(finitePropertyNumber)
    .filter((value): value is number => value !== null);
  return new Set(numericValues).size > 1;
}

/**
 * Pick the numeric property that best suits a graduated renderer: the one with
 * the most distinct values spread over the widest range, so the classes carry
 * real information rather than splitting a near-constant column.
 *
 * @returns The property name, or `""` when no column qualifies.
 */
export function chooseGraduatedProperty(layer: ClassifiableLayer, properties: string[]): string {
  let bestProperty = "";
  let bestScore = -1;

  for (const property of properties) {
    const values = getPropertyValues(layer, property)
      .map(finitePropertyNumber)
      .filter((value): value is number => value !== null);
    // Distinct values, not just value count: a constant column cannot be split
    // into the two stops a graduated renderer needs.
    const distinct = new Set(values).size;
    if (distinct < 2) continue;

    const { min, max } = numericBounds(values);
    const range = max - min;
    const score = distinct * Math.log10(Math.max(1, range) + 1);
    if (score > bestScore) {
      bestProperty = property;
      bestScore = score;
    }
  }

  return bestProperty;
}

/** Upper bound on distinct values before a column is too fine to categorize. */
export const MAX_CATEGORICAL_VALUES = 12;

/**
 * True when a property has between 2 and {@link MAX_CATEGORICAL_VALUES}
 * distinct values — enough to distinguish, few enough to read as a legend.
 */
export function isCategoricalProperty(layer: ClassifiableLayer, property: string): boolean {
  // Compare the distinct values (typed) with the labels the renderer gives them.
  // Where two values share a label (`1` and `"1"`, or `"A"` and `" A"`), the
  // stops cannot color every row, so such a column is not offered.
  const distinct = new Set<unknown>();
  for (const value of getPropertyValues(layer, property)) {
    if (categorizedValueLabel(value) === null) continue;
    distinct.add(value);
    if (distinct.size > MAX_CATEGORICAL_VALUES) return false;
  }
  if (distinct.size < 2) return false;
  return new Set(Array.from(distinct, (value) => String(value).trim())).size === distinct.size;
}

import { MAX_SMALL_MULTIPLES, type LayerQuickFilter, type SecondaryMapView } from "@geolibre/core";
import type { QuickFilterFieldProfile } from "./quick-filter-profile";
import { periodBounds } from "./quick-filter-title";

/**
 * Small multiples: a layer split into one small map per value of a field. This
 * module turns a field's profile into the maps it can be split into; the store's
 * `setSmallMultiples` lays the chosen ones out beside the main map.
 */

/** Values that can have a map of their own: the main map takes one place. */
export const MAX_SMALL_MULTIPLE_VALUES = MAX_SMALL_MULTIPLES - 1;

/** One map a field can be split into. */
export interface SmallMultiple {
  /** Identifies the map across profiles of the same field. */
  key: string;
  filter: LayerQuickFilter;
  /** Inspected features the map shows. */
  count: number;
}

/** What tells one map of a field from another, whatever the filter's id is. */
function multipleKey(filter: LayerQuickFilter): string {
  return JSON.stringify([filter.values ?? [filter.start, filter.end], !!filter.includeBlank]);
}

function multiple(filter: Omit<LayerQuickFilter, "id">, count: number): SmallMultiple {
  const withId = { id: "small-multiple", ...filter };
  return { key: multipleKey(withId), filter: withId, count };
}

/**
 * Whether a field can be split by its dates and also by its values: one with few
 * different dates, or with long numbers (survey or watershed codes, say) that
 * only look like dates.
 */
export function hasDatesAndValues({ periods, values }: QuickFilterFieldProfile): boolean {
  return !!periods?.length && values.length > 0;
}

/**
 * The maps a field can be split into, in reading order: years, months or days
 * from the oldest, numbers from the lowest, text in natural order ("Phase 2"
 * before "Phase 10"), and features without a value last.
 *
 * @param profile - The field's profile.
 * @param byValue - Split a date field by its values rather than by its dates.
 * @param current - Filters on this field that maps already show. One the profile
 *   does not list (a value outside the loaded tiles) is kept, with no count.
 * @returns The maps, or none for a field with too many values to list.
 */
export function smallMultiplesOf(
  profile: QuickFilterFieldProfile,
  byValue = false,
  current: readonly LayerQuickFilter[] = [],
): SmallMultiple[] {
  const { field, dateKind, periods = [], values, blankCount } = profile;
  const byDate = periods.length > 0 && !byValue;
  // A range control is offered for a field that holds nothing but numbers, unless
  // they read as epoch dates.
  const numeric =
    profile.availableKinds.includes("range") || dateKind === "epochS" || dateKind === "epochMs";
  const multiples = byDate
    ? periods.map(({ period, count }) =>
        multiple({ field, kind: "date", dateKind, ...periodBounds(period) }, count),
      )
    : [...values]
        .sort((a, b) =>
          numeric
            ? Number(a.value) - Number(b.value)
            : String(a.value).localeCompare(String(b.value), undefined, { numeric: true }),
        )
        .map(({ value, count }) =>
          multiple({ field, kind: "categorical", values: [value] }, count),
        );
  if (multiples.length > 0 && blankCount > 0) {
    multiples.push(
      multiple({ field, kind: "categorical", values: [], includeBlank: true }, blankCount),
    );
  }
  const listed = new Set(multiples.map(({ key }) => key));
  for (const filter of current) {
    const key = multipleKey(filter);
    const isDate = filter.kind === "date";
    // A date stays too when no feature has one now, as in tiles without the field.
    const fits = filter.includeBlank || isDate === byDate || (isDate && periods.length === 0);
    if (filter.field === field && fits && !listed.has(key)) {
      multiples.push({ key, filter, count: 0 });
    }
  }
  return multiples;
}

/**
 * The split that the maps beside the main one show now, so it can be changed
 * rather than set up again.
 *
 * @param panes - The secondary map panes.
 * @returns The layer, the field, whether its values rather than its dates are
 *   shown, and its filters with their keys, or `null`.
 */
export function shownSmallMultiples(panes: readonly SecondaryMapView[]): {
  layerId: string;
  field: string;
  byValue: boolean;
  filters: LayerQuickFilter[];
  keys: Set<string>;
} | null {
  const [layerId] = panes.flatMap((pane) => Object.keys(pane.layerFilters ?? {}));
  const filters = panes.flatMap((pane) => pane.layerFilters?.[layerId] ?? []);
  if (filters.length === 0) return null;
  return {
    layerId,
    field: filters[0].field,
    byValue: filters.some(({ values }) => values?.length),
    filters,
    keys: new Set(filters.map(multipleKey)),
  };
}

/** Whether a map shows one date period, or a whole number that reads as a year. */
function isTimeStep({ filter }: SmallMultiple): boolean {
  if (filter.kind === "date") return true;
  const year = Number(filter.values?.[0]);
  return Number.isInteger(year) && year >= 1000 && year < 3000;
}

/**
 * The maps to start with when a field has more of them than fit: the latest
 * dates or years, otherwise the values that most features have.
 *
 * @param multiples - Every map the field can be split into.
 * @returns The keys of all of them when they fit, else of the suggested ones.
 */
export function suggestedSmallMultiples(multiples: readonly SmallMultiple[]): Set<string> {
  if (multiples.length <= MAX_SMALL_MULTIPLE_VALUES) {
    return new Set(multiples.map(({ key }) => key));
  }
  const valued = multiples.filter(({ filter }) => !filter.includeBlank);
  const ranked = valued.every(isTimeStep)
    ? [...valued].reverse()
    : [...valued].sort((a, b) => b.count - a.count);
  return new Set(ranked.slice(0, MAX_SMALL_MULTIPLE_VALUES).map(({ key }) => key));
}

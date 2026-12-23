/**
 * Rank in popups: where a feature's value stands among its layer's, printed
 * under a number field in the click popup ("12th highest of 67"), the way a
 * reader asks of a county's population or a parcel's assessed value.
 *
 * Pure helpers, so the ranking can be tested without a map or a DOM. The
 * renderer (`createIdentifyPopupRows`) prints the result. Which fields rank is
 * decided where every other popup rule is, in {@link resolvePopupRows}: a row
 * carries the author's order only for a visible `"number"` field, so a field
 * the author hid is never read here either.
 */
import { getGeoArrowColumnValue } from "./geoarrow";
import { popupNumericValue, type PopupRow } from "./popup";
import type { PopupRankOrder } from "./types";
import { resolveLayerGeoArrow, type VectorDataLayerLike } from "./vector-dataset-store";

/** Where one field's value stands among the layer's features. */
export interface PopupRank {
  /** Which end is 1st. */
  order: PopupRankOrder;
  /**
   * The value's 1-based place. Features sharing a value share the best place
   * among them, and the next value takes the place after all of them
   * (1, 2, 2, 4), so a place always says how many values come before it.
   */
  rank: number;
  /** How many features hold a number in the field, this one included. */
  total: number;
  /** How many other features hold the same value. */
  tied: number;
  /**
   * The share of those features whose value is this one's or smaller, from
   * just above 0 to 1. It does not turn around with {@link order}: it is how
   * large the value is among the layer's, which the popup draws as a bar.
   */
  share: number;
}

/** The part of a layer a ranking reads: its features, and how it loads them. */
export interface PopupRankLayerLike extends VectorDataLayerLike {
  readonly metadata?: Record<string, unknown>;
}

/**
 * Whether a value can be ranked among a layer's features.
 *
 * A layer that loads by viewport (an ArcGIS feature layer on the MapLibre map)
 * holds only the features in view, and swaps them on every pan. A place among
 * them would say where the feature stands on screen, not in the layer, and
 * would change as the map moved, so such a layer ranks nothing.
 *
 * @param layer - The layer a feature belongs to.
 * @returns False for a missing layer and for one that loads by viewport.
 */
export function canRankLayerFeatures(layer: PopupRankLayerLike | null | undefined): boolean {
  return !!layer && layer.metadata?.viewportLoading !== true;
}

/** One value being ranked. */
interface RankedValue {
  /** Which of the ranked features it belongs to. */
  feature: number;
  order: PopupRankOrder;
  value: number;
  /** Its index among the field's {@link FieldCount.values}. */
  slot: number;
}

/**
 * How one ranked field's values in the layer fall around the values being
 * ranked. A layer value is counted into the slot it lands in, which is a
 * binary search among the ranked values, so a click that ranks hundreds of
 * features at once costs little more per layer value than one that ranks one.
 */
interface FieldCount {
  field: string;
  /** Sorted by value, smallest first. */
  ranked: RankedValue[];
  /** The distinct values being ranked, smallest first. */
  values: number[];
  /** How many of the layer's values equal each of {@link values}. */
  equal: number[];
  /**
   * How many fall in each gap: `between[i]` counts those below `values[i]`
   * and above the value before it, and the last entry those above them all.
   */
  between: number[];
}

/**
 * Rank several features of one layer among that layer's features, in a single
 * pass over the layer.
 *
 * The grouped Identify popup lists every feature under a click, which on a
 * stack of points can be hundreds from the same layer. Ranking them together
 * reads each of the layer's values once however many features are being
 * ranked, where a pass per feature would walk a large layer once for each.
 *
 * @param rowSets - Each feature's rows, as {@link resolvePopupRows} returned
 *   them; only the rows the author ranks are read.
 * @param layer - The layer the features belong to: see {@link rankPopupRows}.
 * @returns Each feature's standings keyed by field name, in `rowSets` order.
 */
export function rankPopupRowSets(
  rowSets: readonly (readonly PopupRow[])[],
  layer: PopupRankLayerLike | null | undefined,
): Map<string, PopupRank>[] {
  const ranks = rowSets.map(() => new Map<string, PopupRank>());
  const byField = new Map<string, RankedValue[]>();
  rowSets.forEach((rows, feature) => {
    for (const row of rows) {
      if (!row.rank) continue;
      const value = popupNumericValue(row.value);
      if (value === null) continue;
      const ranked = byField.get(row.field);
      const entry: RankedValue = { feature, order: row.rank, value, slot: 0 };
      if (ranked) ranked.push(entry);
      else byField.set(row.field, [entry]);
    }
  });
  if (byField.size === 0 || !layer || !canRankLayerFeatures(layer)) return ranks;

  const fields: FieldCount[] = Array.from(byField, ([field, ranked]) => {
    ranked.sort((a, b) => a.value - b.value);
    const values: number[] = [];
    for (const entry of ranked) {
      if (values.length === 0 || values[values.length - 1] !== entry.value) {
        values.push(entry.value);
      }
      entry.slot = values.length - 1;
    }
    return {
      field,
      ranked,
      values,
      equal: values.map(() => 0),
      between: new Array<number>(values.length + 1).fill(0),
    };
  });

  const count = (tally: FieldCount, raw: unknown) => {
    const other = popupNumericValue(raw);
    if (other === null) return;
    // Find the first ranked value that is not below this one.
    const { values } = tally;
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[middle] < other) low = middle + 1;
      else high = middle;
    }
    if (low < values.length && values[low] === other) tally.equal[low]++;
    else tally.between[low]++;
  };
  const countRow = (properties: Record<string, unknown> | null | undefined) => {
    if (!properties) return;
    for (const tally of fields) count(tally, properties[tally.field]);
  };

  if (layer.geojson) {
    for (const feature of layer.geojson.features) countRow(feature?.properties);
  } else {
    const batch = resolveLayerGeoArrow(layer);
    if (!batch) return ranks;
    if (batch.columns) {
      // Column by column, so a wide table is not rebuilt as row objects to
      // read the one or two fields that rank.
      const { names, columns } = batch.columns;
      for (const tally of fields) {
        const column = columns[names.indexOf(tally.field)];
        if (!column) continue;
        for (let index = 0; index < batch.featureCount; index++) {
          count(tally, getGeoArrowColumnValue(column, index));
        }
      }
    } else {
      for (const properties of batch.properties ?? []) countRow(properties);
    }
  }

  for (const tally of fields) {
    // Adding the slots up from the bottom gives how many of the layer's values
    // lie below each ranked value, and at the end how many were counted.
    let running = 0;
    const smallerThan = tally.values.map((_, slot) => {
      running += tally.between[slot];
      const smaller = running;
      running += tally.equal[slot];
      return smaller;
    });
    const counted = running + tally.between[tally.values.length];

    for (const entry of tally.ranked) {
      const found = tally.equal[entry.slot];
      const smaller = smallerThan[entry.slot];
      const larger = counted - smaller - found;
      // The clicked value is one of the values being ranked even when the
      // layer's data does not hold it, as for a feature read just before an
      // edit replaced it. Counting it keeps the place within the total.
      const equal = Math.max(found, 1);
      const total = smaller + larger + equal;
      if (total < 2) continue;
      ranks[entry.feature].set(tally.field, {
        order: entry.order,
        rank: (entry.order === "highest" ? larger : smaller) + 1,
        total,
        tied: equal - 1,
        share: (smaller + equal) / total,
      });
    }
  }
  return ranks;
}

/**
 * Rank a feature's popup rows among the features of its layer.
 *
 * `rows` is what {@link resolvePopupRows} returned for the feature; only the
 * rows the author ranks are read. `layer` is where the other features come
 * from: its inline GeoJSON, else its GeoArrow batch. A layer GeoLibre holds no
 * features of (vector tiles, a database query) ranks nothing, since there is
 * no whole to rank against, and neither does one that holds only the features
 * in view (see {@link canRankLayerFeatures}).
 *
 * A feature with no number in a field is left out of that field's ranking and
 * of its `total`. Fewer than two ranked values means no rank: being 1st of one
 * says nothing.
 *
 * One pass over the layer per call. Counting the layer's values above and
 * below is all a rank needs, so the layer is never sorted and nothing is kept
 * between clicks: a later edit to the layer cannot leave a stale order behind.
 *
 * @returns Each ranked field's standing, keyed by field name.
 */
export function rankPopupRows(
  rows: readonly PopupRow[],
  layer: PopupRankLayerLike | null | undefined,
): Map<string, PopupRank> {
  return rankPopupRowSets([rows], layer)[0];
}

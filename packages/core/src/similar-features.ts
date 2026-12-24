import { isIdentifierField } from "./compare";
import {
  getGeoArrowColumnValue,
  getGeoArrowFeatureProperties,
  type GeoArrowPropertyColumns,
} from "./geoarrow";
import { isInlineImageList, isInlineImageValue, isInternalPopupField } from "./popup";
import { canRankLayerFeatures } from "./popup-rank";
import { featureSelectionId } from "./selection";
import type { FieldVisibility } from "./types";
import { resolveLayerGeoArrow, type VectorDataLayerLike } from "./vector-dataset-store";

/**
 * Find similar features: the features of a layer most like one of them, going
 * by their attributes.
 *
 * The measure is Gower's. Each compared field says how far apart two features
 * are, from 0 (the same) to 1 (as different as the layer's features get), and
 * a feature's distance is the average over the fields both features hold a
 * value for. A field either of them has no value for is left out of that
 * average, so the fields that remain carry it.
 *
 * - A **number** field is compared by standing: where a value sits among the
 *   layer's values for the field, from 0 for the lowest to 1 for the highest.
 *   Two features are as far apart as their standings. Dividing the difference
 *   by the field's range, as the textbook form does, lets one extreme value
 *   set the scale: with a single city of 8,000,000 residents in a layer of
 *   towns, 900 and 45,000 come out 99% alike. Standings run from 0 to 1 on
 *   every number field, so neither its unit nor an outlier makes one field
 *   count for more than another.
 * - A **category** field (text, or true and false) matches or does not: a
 *   difference counts as much as the two ends of a number field.
 */

/** How a field's values are compared: by standing, or as match or no match. */
export type SimilarityFieldKind = "number" | "category";

/** A field features can be compared by. */
export interface SimilarityField {
  name: string;
  kind: SimilarityFieldKind;
  /**
   * Whether the name is a row identifier's (`id`, `fid`, `objectid`, …): a
   * number that says nothing about the feature, so not one to compare by
   * unless asked.
   */
  identifier: boolean;
}

/** The part of a layer a search reads: its features, and how it shows them. */
export interface SimilarFeaturesLayerLike extends VectorDataLayerLike {
  readonly metadata?: Record<string, unknown>;
  readonly fieldVisibility?: Record<string, FieldVisibility>;
}

/** How alike two features are on one field. */
export interface SimilarFieldScore {
  field: string;
  kind: SimilarityFieldKind;
  /**
   * 1 for the same value or standing; 0 for the layer's lowest number against
   * its highest, or for a category that differs.
   */
  similarity: number;
}

/** A feature found to be like the reference. */
export interface SimilarFeatureMatch {
  /** The feature's position in the layer. */
  index: number;
  /** The id the selection knows the feature by. */
  id: string;
  /** The average of {@link fields}, from 0 to 1. */
  similarity: number;
  /**
   * One score per compared field this feature holds a value for, in the order
   * the fields were asked for.
   */
  fields: SimilarFieldScore[];
  /** The feature's own attributes: to read, not to change. */
  properties: Record<string, unknown>;
}

/** What {@link findSimilarFeatures} found. */
export interface SimilarFeaturesResult {
  /** The feature the others were compared with. */
  reference: { index: number; id: string; properties: Record<string, unknown> };
  /** The asked-for fields that were compared, in the order asked for. */
  fields: SimilarityField[];
  /** The asked-for fields the reference holds no value for, so none compared. */
  skipped: string[];
  /** The other features sharing at least one compared value: the matches' pool. */
  candidates: number;
  /** The most similar features, most similar first. */
  matches: SimilarFeatureMatch[];
}

/** The number of default fields: see {@link defaultSimilarityFields}. */
const DEFAULT_FIELD_LIMIT = 12;

/** The most matches one search returns, which bounds its ordering work. */
const MATCH_LIMIT = 1000;

/**
 * How many number fields' standings are kept for a layer between searches.
 * Each is eight bytes a feature, so a wide table explored a few fields at a
 * time would otherwise hold on to every field ever ticked for as long as it
 * is searched. Past this, the fields ranked longest ago that the search at
 * hand does not use are ranked again if they are ticked again.
 */
const KEPT_FIELD_LIMIT = 24;

/**
 * Distances closer together than this are level. A feature one place above
 * the reference and one a place below are equally far from it, but the two
 * subtractions round differently in the last digit, and that digit must not
 * decide which is listed first. Half a place on one field, the smallest step
 * a feature can move by, is far larger than this. Only gaps on several fields
 * that all but cancel come this close, in a layer of hundreds of thousands of
 * features, and those features are listed as level too.
 */
const LEVEL = 1e-12;

/**
 * Whether a layer's features can be searched for similar ones.
 *
 * It needs the features themselves, inline or as a GeoArrow batch: a layer
 * drawn from vector tiles or a `duckdb-query` layer holds none. A layer marked
 * as loading by viewport holds only the features in view and swaps them on
 * every pan, the same reason it ranks nothing (see
 * {@link canRankLayerFeatures}). Any other way a layer's features follow the
 * map is the caller's to know: the desktop panel also leaves out a cloud
 * warehouse layer that queries again as the view changes.
 *
 * @param layer - The layer the reference feature belongs to.
 * @returns Whether the layer holds features to compare and is not marked as
 *   loading by viewport.
 */
export function canFindSimilarFeatures(
  layer: SimilarFeaturesLayerLike | null | undefined,
): layer is SimilarFeaturesLayerLike {
  return !!layer && canRankLayerFeatures(layer) && tableOf(layer) !== null;
}

/** A layer's attributes, however the layer stores them. */
interface LayerTable {
  /**
   * What the caches hang on: the store replaces it whenever the features
   * change, and nothing changes a feature's attributes in place.
   */
  readonly key: object;
  readonly count: number;
  /** Row storage: one feature's attributes. Absent for columnar storage. */
  readonly bag?: (index: number) => Record<string, unknown> | null | undefined;
  /** Columnar storage. Absent for row storage. */
  readonly columns?: GeoArrowPropertyColumns;
  id(index: number): string;
  properties(index: number): Record<string, unknown>;
}

function tableOf(layer: SimilarFeaturesLayerLike): LayerTable | null {
  const features = layer.geojson?.features;
  if (features) {
    return {
      key: features,
      count: features.length,
      bag: (index) => features[index]?.properties,
      id: (index) => {
        const feature = features[index];
        return feature ? featureSelectionId(feature, index) : String(index);
      },
      properties: (index) => features[index]?.properties ?? {},
    };
  }
  const batch = resolveLayerGeoArrow(layer);
  if (!batch) return null;
  const rows = batch.properties;
  return {
    key: batch,
    count: batch.featureCount,
    ...(batch.columns ? { columns: batch.columns } : { bag: (index: number) => rows?.[index] }),
    id: (index) => String(batch.featureIds ? (batch.featureIds[index] ?? index) : index),
    properties: (index) => getGeoArrowFeatureProperties(batch, index),
  };
}

/** A function reading one field's value for each feature in turn. */
function fieldReader(table: LayerTable, field: string): (index: number) => unknown {
  if (table.columns) {
    const column = table.columns.columns[table.columns.names.indexOf(field)];
    return column ? (index) => getGeoArrowColumnValue(column, index) : () => undefined;
  }
  const bag = table.bag;
  return bag ? (index) => bag(index)?.[field] : () => undefined;
}

/**
 * The value a field holds for comparison, or `undefined` when it holds none:
 * a missing or blank value, a number that is not finite, pictures stored
 * inline (megabytes of base64 that say nothing to compare), or anything that
 * is not a number, text or true/false. A 64-bit integer counts as the number
 * it is, or as text past the point where a number would lose digits, as
 * GeoArrow columns hold it.
 */
function comparable(value: unknown): number | string | boolean | undefined {
  if (typeof value === "bigint") {
    const rounded = Number(value);
    return Number.isSafeInteger(rounded) ? rounded : value.toString();
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    return value.trim() === "" || isInlineImageValue(value) || isInlineImageList(value)
      ? undefined
      : value;
  }
  return typeof value === "boolean" ? value : undefined;
}

/** What a field's values were seen to be. */
interface FieldTally {
  /** Values that are not numbers. */
  others: number;
  /** The first value seen, until a different one turns up. */
  first: number | string | boolean | undefined;
  varies: boolean;
}

function tallyValue(tally: FieldTally, value: unknown): void {
  const held = comparable(value);
  if (held === undefined) return;
  if (typeof held !== "number") tally.others++;
  if (tally.first === undefined) tally.first = held;
  else if (held !== tally.first) tally.varies = true;
}

/** What is known about a layer's attributes, worked out once per table. */
interface TableFacts {
  /** Every field features can be told apart by, in first-seen order. */
  kinds: Map<string, SimilarityFieldKind>;
  /**
   * Number fields' standings, filled in when a search first needs them:
   * `NaN` for a feature with no number in the field.
   */
  standings: Map<string, Float64Array>;
}

const tableFacts = new WeakMap<object, TableFacts>();

/**
 * The kind of every field, from one walk of the layer.
 *
 * A field is a number field when every value it holds is a number, and a
 * category field when it holds text or true/false. A field holding one value
 * throughout, or none, is left out: it cannot tell two features apart.
 */
function factsOf(table: LayerTable): TableFacts {
  const cached = tableFacts.get(table.key);
  if (cached) return cached;

  const tallies = new Map<string, FieldTally>();
  const tallyOf = (field: string): FieldTally => {
    let tally = tallies.get(field);
    if (!tally) {
      tally = { others: 0, first: undefined, varies: false };
      tallies.set(field, tally);
    }
    return tally;
  };
  if (table.columns) {
    const { names, columns } = table.columns;
    for (let c = 0; c < names.length; c++) {
      const tally = tallyOf(names[c]);
      const column = columns[c];
      for (let index = 0; index < table.count; index++) {
        tallyValue(tally, getGeoArrowColumnValue(column, index));
      }
    }
  } else if (table.bag) {
    for (let index = 0; index < table.count; index++) {
      const bag = table.bag(index);
      if (!bag) continue;
      for (const field of Object.keys(bag)) tallyValue(tallyOf(field), bag[field]);
    }
  }

  const kinds = new Map<string, SimilarityFieldKind>();
  for (const [field, tally] of tallies) {
    if (tally.varies) kinds.set(field, tally.others === 0 ? "number" : "category");
  }
  const facts: TableFacts = { kinds, standings: new Map() };
  tableFacts.set(table.key, facts);
  return facts;
}

/**
 * Let go of what searches worked out about a layer's features: its fields'
 * kinds and its number fields' standings, eight bytes a feature for each.
 *
 * They go when the features themselves do, but features outlive a search: a
 * layer keeps its current ones, and an undo step keeps an edited layer's old
 * ones. Call this when a search of the layer is over. Searching again works
 * them out again.
 *
 * @param layer - The layer that was searched.
 */
export function forgetSimilarFeatures(layer: SimilarFeaturesLayerLike | null | undefined): void {
  const table = layer ? tableOf(layer) : null;
  if (table) tableFacts.delete(table.key);
}

/** Whether this machine stores the low half of a 64-bit number first. */
const LOW_WORD_FIRST = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Working memory for ranking number fields, sized for one layer and shared by
 * every field a search ranks. It is 28 bytes a feature, so fresh arrays for
 * each field would come to over 300 MB for twelve fields of a million
 * features.
 */
interface RankingScratch {
  /** The field's numbers, packed to the front. */
  numbers: Float64Array;
  /** The feature each packed number belongs to. */
  owners: Uint32Array;
  /** The packed numbers again, as sortable bit patterns: two words each. */
  words: Uint32Array;
  /** The packed numbers' positions, being put in order. */
  order: Uint32Array;
  scattered: Uint32Array;
  /** Where each 16-bit digit's run starts in the pass at hand. */
  starts: Uint32Array;
}

function rankingScratch(count: number): RankingScratch {
  return {
    numbers: new Float64Array(count),
    owners: new Uint32Array(count),
    words: new Uint32Array(count * 2),
    order: new Uint32Array(count),
    scattered: new Uint32Array(count),
    starts: new Uint32Array(0x10000),
  };
}

/**
 * The positions of the first `count` packed numbers in ascending order of
 * value, by a radix sort over the numbers' bit patterns: four passes of 16
 * bits, each a count and a scatter. Sorting a million numbers and then
 * looking each one up in the sorted list takes several times as long.
 *
 * A 64-bit float orders like an unsigned 64-bit integer once the sign bit of
 * a positive number is flipped and every bit of a negative one is. `-0` comes
 * out just below `0`: next to it, which is all a run of equal values needs.
 *
 * @param scratch - Working memory holding the numbers, all finite.
 * @param count - How many numbers it holds.
 * @returns Every position below `count`, lowest value first, equal values in
 *   their packed order. The array is the scratch's own: read it before the
 *   next call.
 */
function orderByValue(scratch: RankingScratch, count: number): Uint32Array {
  const { words, starts } = scratch;
  new Float64Array(words.buffer).set(scratch.numbers.subarray(0, count));
  const high = LOW_WORD_FIRST ? 1 : 0;
  const low = 1 - high;
  for (let at = 0; at < count; at++) {
    const top = words[2 * at + high];
    if (top & 0x80000000) {
      words[2 * at + high] = ~top;
      words[2 * at + low] = ~words[2 * at + low];
    } else {
      words[2 * at + high] = top | 0x80000000;
    }
  }

  let { order, scattered } = scratch;
  for (let at = 0; at < count; at++) order[at] = at;
  if (count < 2) return order;
  for (let pass = 0; pass < 4; pass++) {
    const word = pass < 2 ? low : high;
    const shift = pass % 2 === 0 ? 0 : 16;
    starts.fill(0);
    for (let at = 0; at < count; at++) starts[(words[2 * at + word] >>> shift) & 0xffff]++;
    // Whole numbers leave the low bits empty: nothing to reorder by.
    if (starts[(words[word] >>> shift) & 0xffff] === count) continue;
    let before = 0;
    for (let digit = 0; digit < 0x10000; digit++) {
      const held = starts[digit];
      starts[digit] = before;
      before += held;
    }
    for (let place = 0; place < count; place++) {
      const at = order[place];
      scattered[starts[(words[2 * at + word] >>> shift) & 0xffff]++] = at;
    }
    [order, scattered] = [scattered, order];
  }
  return order;
}

/**
 * Turn a number field's values into standings, in place: 0 for the layer's
 * lowest value, 1 for its highest, and in between by how many values lie
 * below. Features sharing a value share the middle of the places they take
 * up, so a field of zeros and ones puts the two a whole 1 apart, as a
 * true/false field does.
 *
 * @param values - One value per feature, `NaN` for a feature with no number
 *   in the field, which it stays.
 * @param scratch - Working memory sized for the layer.
 */
function rankInPlace(values: Float64Array, scratch: RankingScratch): void {
  const { numbers, owners } = scratch;
  let held = 0;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (value !== value) continue;
    numbers[held] = value;
    owners[held] = index;
    held++;
  }
  if (held === 0) return;
  const order = orderByValue(scratch, held);
  /** One past the run of equal values that starts at `start` in `order`. */
  const runEnd = (start: number): number => {
    const value = numbers[order[start]];
    let end = start + 1;
    while (end < held && numbers[order[end]] === value) end++;
    return end;
  };

  // A run of equal values stands at the middle of its places. The lowest run
  // is then put at 0 and the highest at 1.
  const lowest = (runEnd(0) - 1) / 2;
  let lastStart = held - 1;
  while (lastStart > 0 && numbers[order[lastStart - 1]] === numbers[order[held - 1]]) lastStart--;
  const span = (lastStart + held - 1) / 2 - lowest;
  for (let start = 0; start < held;) {
    const end = runEnd(start);
    const standing = span > 0 ? ((start + end - 1) / 2 - lowest) / span : 0;
    for (let place = start; place < end; place++) values[owners[order[place]]] = standing;
    start = end;
  }
}

/**
 * Rank the number fields a search compares by that are not ranked yet, and
 * keep each one's standings with the layer's features (see
 * {@link forgetSimilarFeatures} and {@link KEPT_FIELD_LIMIT}).
 *
 * Features stored as one object each are read once for all the fields, not
 * once per field.
 *
 * @param fields - The names of number fields.
 */
function rankFields(table: LayerTable, facts: TableFacts, fields: readonly string[]): void {
  const unranked = fields.filter((field) => !facts.standings.has(field));
  if (unranked.length === 0) return;
  const count = table.count;
  const number = (value: unknown): number => {
    const held = comparable(value);
    return typeof held === "number" ? held : NaN;
  };
  const values = unranked.map(() => new Float64Array(count));
  if (table.bag) {
    for (let index = 0; index < count; index++) {
      const bag = table.bag(index);
      for (let f = 0; f < unranked.length; f++) values[f][index] = number(bag?.[unranked[f]]);
    }
  } else {
    unranked.forEach((field, f) => {
      const read = fieldReader(table, field);
      const column = values[f];
      for (let index = 0; index < count; index++) column[index] = number(read(index));
    });
  }
  const scratch = rankingScratch(count);
  unranked.forEach((field, f) => {
    rankInPlace(values[f], scratch);
    facts.standings.set(field, values[f]);
  });
  if (facts.standings.size > KEPT_FIELD_LIMIT) {
    const inUse = new Set(fields);
    for (const field of facts.standings.keys()) {
      if (facts.standings.size <= KEPT_FIELD_LIMIT) break;
      if (!inUse.has(field)) facts.standings.delete(field);
    }
  }
}

/**
 * The fields a layer's features can be compared by, in the order the data
 * holds them.
 *
 * Left out: a field the author hid or excluded, GeoLibre's own internal
 * columns, and a field that cannot tell two features apart because it holds
 * one value throughout, or nothing that is a number, text or true/false.
 *
 * Walks the layer once, then answers from what it learned until the layer's
 * features change or {@link forgetSimilarFeatures} lets go of it.
 *
 * @param layer - The layer to compare within.
 * @returns The fields, or none for a layer that cannot be searched.
 */
export function listSimilarityFields(
  layer: SimilarFeaturesLayerLike | null | undefined,
): SimilarityField[] {
  if (!canFindSimilarFeatures(layer)) return [];
  const table = tableOf(layer);
  if (!table) return [];
  const fields: SimilarityField[] = [];
  // A field can be called `constructor`: only the layer's own entries hide one.
  const visibility = layer.fieldVisibility;
  const hidden = (name: string): boolean =>
    !!visibility && Object.hasOwn(visibility, name) && !!visibility[name];
  for (const [name, kind] of factsOf(table).kinds) {
    if (isInternalPopupField(name) || hidden(name)) continue;
    fields.push({ name, kind, identifier: isIdentifierField(name) });
  }
  return fields;
}

/**
 * The fields compared before the user chooses: the layer's number fields that
 * are not row identifiers, up to the first twelve.
 *
 * Twelve keeps a wide table (a census layer can carry hundreds of counts)
 * from sorting every column the moment the search opens, and past a dozen
 * fields features drift towards looking equally far apart anyway.
 *
 * @param fields - The layer's fields, from {@link listSimilarityFields}.
 * @returns The names of the fields to start with.
 */
export function defaultSimilarityFields(fields: readonly SimilarityField[]): string[] {
  return fields
    .filter((field) => field.kind === "number" && !field.identifier)
    .slice(0, DEFAULT_FIELD_LIMIT)
    .map((field) => field.name);
}

/**
 * The position of the first feature the selection knows by `id`, or -1. The id
 * is not tried as a position first: an earlier feature can carry the same
 * number as its own id, and which one is picked must not depend on that.
 */
function indexOfId(table: LayerTable, id: string): number {
  for (let index = 0; index < table.count; index++) {
    if (table.id(index) === id) return index;
  }
  return -1;
}

/** A field being compared, with what the search needs to score it. */
interface ComparedField {
  field: SimilarityField;
  /** How far a feature is from the reference on this field, or `NaN` with no value. */
  distance: (index: number) => number;
}

/**
 * Find the features of a layer most like one of them.
 *
 * Every other feature is scored against the reference on the fields asked
 * for (see the module comment for the measure), and the closest are returned
 * in order. Features level on similarity are ordered by how many fields they
 * were compared on, most first, then by their place in the layer.
 *
 * The layer is walked a fixed number of times, whatever the number of
 * matches: to find the reference, to learn the fields and to rank the number
 * fields the first time each is needed (see {@link forgetSimilarFeatures} for
 * how long that is kept), and once per field to score it.
 *
 * @param layer - The layer to search.
 * @param referenceId - The selection id of the feature to compare with.
 * @param fields - The names of the fields to compare by. A name that is not
 *   one of {@link listSimilarityFields} is ignored, as is a repeat.
 * @param limit - The most matches wanted, from 1 to 1,000. Defaults to 10,
 *   which a limit that is not a number counts as too.
 * @returns The matches, or `null` when the layer cannot be searched or holds
 *   no feature with that id.
 */
export function findSimilarFeatures(
  layer: SimilarFeaturesLayerLike | null | undefined,
  referenceId: string,
  fields: readonly string[],
  limit = 10,
): SimilarFeaturesResult | null {
  if (!canFindSimilarFeatures(layer)) return null;
  const table = tableOf(layer);
  if (!table) return null;
  const reference = indexOfId(table, referenceId);
  if (reference < 0) return null;

  const offered = new Map(listSimilarityFields(layer).map((field) => [field.name, field]));
  const facts = factsOf(table);
  const count = table.count;
  // Summed distance over the fields compared, then the average.
  const distance = new Float64Array(count);
  const comparedOn = new Uint32Array(count);
  const compared: ComparedField[] = [];
  const skipped: string[] = [];
  const asked = [...new Set(fields)].flatMap((name) => offered.get(name) ?? []);
  rankFields(
    table,
    facts,
    asked.filter((field) => field.kind === "number").map((field) => field.name),
  );

  for (const field of asked) {
    const name = field.name;
    // Every number field asked for was ranked just above.
    const standings = field.kind === "number" ? facts.standings.get(name) : undefined;
    if (standings) {
      const mine = standings[reference];
      if (mine !== mine) {
        skipped.push(name);
        continue;
      }
      for (let index = 0; index < count; index++) {
        const apart = Math.abs(standings[index] - mine);
        if (apart !== apart) continue;
        distance[index] += apart;
        comparedOn[index]++;
      }
      compared.push({ field, distance: (index) => Math.abs(standings[index] - mine) });
    } else {
      const read = fieldReader(table, name);
      const mine = comparable(read(reference));
      if (mine === undefined) {
        skipped.push(name);
        continue;
      }
      for (let index = 0; index < count; index++) {
        const theirs = comparable(read(index));
        if (theirs === undefined) continue;
        if (theirs !== mine) distance[index] += 1;
        comparedOn[index]++;
      }
      compared.push({
        field,
        distance: (index) => {
          const theirs = comparable(read(index));
          if (theirs === undefined) return NaN;
          return theirs === mine ? 0 : 1;
        },
      });
    }
  }

  const wanted = Number.isNaN(limit) ? 10 : Math.min(MATCH_LIMIT, Math.max(1, Math.floor(limit)));
  // Whether feature `a` belongs before feature `b`.
  const precedes = (a: number, b: number): boolean => {
    const gap = distance[a] - distance[b];
    if (Math.abs(gap) > LEVEL) return gap < 0;
    if (comparedOn[a] !== comparedOn[b]) return comparedOn[a] > comparedOn[b];
    return a < b;
  };
  // The closest features so far, closest first.
  const closest: number[] = [];
  let candidates = 0;
  for (let index = 0; index < count; index++) {
    if (index === reference || comparedOn[index] === 0) continue;
    candidates++;
    distance[index] /= comparedOn[index];
    if (closest.length === wanted && !precedes(index, closest[wanted - 1])) continue;
    let low = 0;
    let high = closest.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (precedes(closest[middle], index)) low = middle + 1;
      else high = middle;
    }
    closest.splice(low, 0, index);
    if (closest.length > wanted) closest.pop();
  }

  const matches = closest.map((index): SimilarFeatureMatch => {
    const scores: SimilarFieldScore[] = [];
    for (const { field, distance: distanceTo } of compared) {
      const apart = distanceTo(index);
      if (apart !== apart) continue;
      scores.push({ field: field.name, kind: field.kind, similarity: 1 - apart });
    }
    return {
      index,
      id: table.id(index),
      similarity: 1 - distance[index],
      fields: scores,
      properties: table.properties(index),
    };
  });

  return {
    reference: {
      index: reference,
      id: table.id(reference),
      properties: table.properties(reference),
    },
    fields: compared.map(({ field }) => field),
    skipped,
    candidates,
    matches,
  };
}

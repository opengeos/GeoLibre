/**
 * Matches a search query against the attributes of the vector layers already
 * loaded on the map, so the Layers panel search box can find a parcel id, a
 * station code, or a well name in the data the user just added instead of only
 * geocoding place names (issue #2115).
 *
 * Kept out of the React component so the matching and its cost caps can be unit
 * tested in isolation, mirroring `coordinates.ts` and `h3-search.ts`.
 */

import {
  antimeridianAwareBbox,
  effectiveLayerRenderState,
  featureSelectionId,
  geocodeBboxesIntersect,
  getGeoArrowFeature,
  getLayerFeatureCount,
  isColumnValueValid,
  isInternalPopupField,
  normalizeSearchBounds,
  passesFuzzyPrefilter,
  PHOTO_PROPERTY,
  prepareFuzzyQuery,
  resolveLayerGeoArrow,
  scorePreparedFuzzyText,
  type GeoArrowBatch,
  type GeoArrowColumn,
  type GeocodeBbox,
  type GeoLibreLayer,
  type LayerGroup,
  type PreparedFuzzyQuery,
} from "@geolibre/core";
import type { Feature } from "geojson";
import { geometryIntersectsBounds, isValidGeometryShape } from "./search-extent";

/**
 * How a value matched the query, in ranking order: an exact (case-insensitive)
 * equality beats a prefix, which beats a match anywhere in the value, which
 * beats a fuzzy match.
 */
export type FeatureMatchKind = "exact" | "prefix" | "contains" | "fuzzy";

/** Rank order for {@link FeatureMatchKind}; lower sorts first. */
const KIND_RANK: Record<FeatureMatchKind, number> = {
  exact: 0,
  prefix: 1,
  contains: 2,
  fuzzy: 3,
};

/**
 * Minimum fuzzy score for ranked feature search results. Slightly more
 * permissive than `ATTRIBUTE_FUZZY_MIN_SCORE` (82) because matches are capped
 * to top `maxPerLayer` and ranked strictly below exact/prefix/contains hits.
 */
export const FUZZY_MIN_SCORE = 76;
export const FUZZY_MIN_QUERY_LENGTH = 3;

/** One matched feature of one layer. */
export interface FeatureSearchMatch {
  layerId: string;
  layerName: string;
  /** Selection id, the same one the attribute table and highlight overlay use. */
  featureId: string;
  /** Property whose value matched. */
  field: string;
  /** The matched value, stringified for display. */
  value: string;
  kind: FeatureMatchKind;
  /** True when the matched feature intersects the active `viewBbox`. */
  inView?: boolean;
}

/** The matches found in one layer, ready to render as a labeled group. */
export interface FeatureSearchGroup {
  layerId: string;
  layerName: string;
  matches: FeatureSearchMatch[];
  /**
   * True when the scan stopped before reading every feature (the feature
   * ceiling or the per-layer time budget ran out), so the group is labeled as
   * partial rather than passed off as the whole answer.
   */
  truncated: boolean;
}

/** Cost caps and result limits; every field has a sensible default. */
export interface FeatureSearchOptions {
  /** Rows kept per layer. Ranking matters more than completeness here. */
  maxPerLayer?: number;
  /** Layers reported. Keeps the dropdown compact when many layers match. */
  maxLayers?: number;
  /** Features read per layer before the scan is called off as truncated. */
  maxFeaturesPerLayer?: number;
  /** Wall-clock budget per layer, in milliseconds. */
  layerBudgetMs?: number;
  /**
   * Wall-clock budget for the whole call, in milliseconds. Bounds the cost of a
   * project with many large layers, where the per-layer budget alone would let
   * the total grow with the layer count.
   */
  totalBudgetMs?: number;
  /** The project's layer groups, so group visibility can be folded in. */
  groups?: LayerGroup[];
  /**
   * Optional `[west, south, east, north]` geographic extent in degrees. When
   * set, only features whose geometry intersects this extent are matched, and
   * features without geometry are skipped.
   */
  bounds?: readonly number[];
  /** Optional active viewport bounds `[west, south, east, north]` for in-view ranking/filtering. */
  viewBbox?: readonly number[];
  /** When true (and `viewBbox` is set), omit features outside `viewBbox`. */
  restrictToView?: boolean;
  /** Clock source, injectable so the budget can be exercised in tests. */
  now?: () => number;
}

/** Don't scan the data for a query shorter than this; everything matches. */
export const MIN_FEATURE_QUERY_LENGTH = 2;

const DEFAULT_MAX_PER_LAYER = 5;
const DEFAULT_MAX_LAYERS = 4;
const DEFAULT_MAX_FEATURES_PER_LAYER = 50_000;
const DEFAULT_LAYER_BUDGET_MS = 40;
const DEFAULT_TOTAL_BUDGET_MS = 250;
/**
 * Default wall-clock cap for the cross-layer fuzzy fallback pass when the
 * caller does not pass an explicit `totalBudgetMs`, keeping unmatched queries
 * responsive even on large multi-layer projects.
 */
const DEFAULT_FUZZY_TOTAL_BUDGET_MS = 60;
/**
 * Features scanned between two clock reads: `now()` is not free either. The
 * budgets are therefore best-effort to within this many features, not hard
 * ceilings — a small enough window that a layer with wide property sets cannot
 * overrun a budget by much, and still one clock read per hundred-odd features.
 */
const BUDGET_CHECK_INTERVAL = 128;

/** Allocation-free case-insensitive check for a leading `data:` scheme. */
function startsWithDataScheme(value: string): boolean {
  return (
    value.length >= 5 &&
    value.charCodeAt(4) === 0x3a &&
    (value.charCodeAt(0) | 0x20) === 0x64 &&
    (value.charCodeAt(1) | 0x20) === 0x61 &&
    (value.charCodeAt(2) | 0x20) === 0x74 &&
    (value.charCodeAt(3) | 0x20) === 0x61
  );
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * Whether `needle` (already lowercased) can appear as a substring of
 * `String(finiteNumber)` or `String(bigint)`. Lets literal scans skip numeric
 * fields in O(1) for non-numeric queries and hyphenated parcel/station codes.
 */
function canLiteralMatchNumber(needle: string): boolean {
  let seenDot = false;
  let seenExp = false;
  for (let i = 0; i < needle.length; i += 1) {
    const ch = needle.charCodeAt(i);
    if (ch >= 0x30 && ch <= 0x39) continue;
    if (ch === 0x2e) {
      if (seenDot || seenExp) return false;
      seenDot = true;
      continue;
    }
    if (ch === 0x65) {
      if (seenExp) return false;
      seenExp = true;
      continue;
    }
    if (ch === 0x2d || ch === 0x2b) {
      if (i !== 0 && needle.charCodeAt(i - 1) !== 0x65) return false;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Render a property value as the string the query is matched against.
 *
 * Strings pass through; numbers (finite only), booleans, and bigints are
 * stringified so a numeric id or a boolean flag is searchable. Everything else
 * (null, nested objects, arrays) has no useful text form here and is skipped.
 *
 * @param value A raw GeoJSON property value.
 * @returns The searchable text, or null when the value is not searchable.
 */
export function searchableText(value: unknown): string | null {
  if (typeof value === "string") {
    // A data URL is an embedded blob, not text: matching it wastes the scan on
    // megabytes of base64, and a base64 alphabet makes a two-character query
    // hit almost every one of them, which would put the whole blob in a row.
    // The scheme is case-insensitive, so `DATA:` is the same blob.
    return startsWithDataScheme(value) ? null : value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  return null;
}

/**
 * Classify how `haystack` matches an already-lowercased `needle`.
 *
 * @param haystack The candidate value, lowercased by the caller.
 * @param needle The lowercased query.
 * @returns The match kind, or null when the value does not contain the query.
 */
function classify(haystack: string, needle: string): FeatureMatchKind | null {
  const pos = haystack.indexOf(needle);
  if (pos === -1) return null;
  if (pos === 0) return haystack.length === needle.length ? "exact" : "prefix";
  return "contains";
}

interface ScoredMatch {
  kind: FeatureMatchKind;
  score: number;
}

function classifyLiteralText(text: string, needle: string): FeatureMatchKind | null {
  // ASCII strings shorter than `needle` cannot expand on `.toLowerCase()`, so
  // skip the allocation altogether.
  if (text.length < needle.length && isAscii(text)) return null;
  return classify(text.toLowerCase(), needle);
}

function classifyFuzzyText(text: string, preparedQuery: PreparedFuzzyQuery): ScoredMatch | null {
  if (!passesFuzzyPrefilter(text, preparedQuery)) return null;
  const scored = scorePreparedFuzzyText(preparedQuery, text);
  if (scored.kind === "none" || scored.score < FUZZY_MIN_SCORE) return null;
  // Preserve exact/prefix/contains classification for diacritic-folded matches
  // (e.g. "sao" matching "São Paulo" as a prefix) instead of demoting to "fuzzy".
  const kind: FeatureMatchKind =
    scored.kind === "exact" || scored.kind === "prefix" || scored.kind === "contains"
      ? scored.kind
      : "fuzzy";
  return { kind, score: scored.score };
}

/**
 * Whether a layer's attributes can be searched: it has to carry its features
 * locally. Tile-backed sources (vector tiles, PMTiles, MBTiles) hold nothing in
 * the store, so they are skipped rather than reported as empty. Hidden layers
 * are skipped too — flying to a feature the user turned off would show only the
 * highlight overlay hovering over nothing.
 *
 * Visibility is the *effective* one: `layer.visible` is a raw per-layer flag
 * that a hidden parent group never writes to, so the group chain is folded in
 * the way every renderer does it, and a layer inside a hidden group counts as
 * hidden.
 *
 * @param layer A store layer.
 * @param groups The project's layer groups, as an array or a prebuilt id → group
 *   map. Omit when the project has none.
 * @returns True when the layer's own features can be matched.
 */
export function isSearchableLayer(
  layer: GeoLibreLayer,
  groups: LayerGroup[] | ReadonlyMap<string, LayerGroup> = [],
): boolean {
  if (getLayerFeatureCount(layer) === 0) return false;
  return effectiveLayerRenderState(layer, groups).visible;
}

/**
 * Fields excluded from matching: a field the user marked "hidden" or
 * "excluded" in the attribute table should not resurface through search.
 *
 * @param layer A store layer.
 * @returns The set of property names to skip; empty when nothing is marked.
 */
function skippedFields(layer: GeoLibreLayer): Set<string> {
  const visibility = layer.fieldVisibility;
  if (!visibility) return new Set();
  return new Set(
    Object.entries(visibility)
      .filter(([, state]) => state === "hidden" || state === "excluded")
      .map(([field]) => field),
  );
}

/**
 * Whether a single inline GeoJSON or GeoArrow feature has a valid geometry that
 * intersects `bounds`. Uses the feature's bounding box as an initial fast
 * rejection check before testing the actual geometry against `bounds`.
 * Null-geometry rows and malformed inline geometries return false.
 */
function featureIntersectsBounds(
  inlineFeature: Feature | undefined,
  geoArrowBatch: GeoArrowBatch | undefined,
  index: number,
  bounds: GeocodeBbox,
): boolean {
  const feature =
    inlineFeature ?? (geoArrowBatch ? getGeoArrowFeature(geoArrowBatch, index) : null);
  if (!feature || !isValidGeometryShape(feature.geometry)) return false;
  const geometry = feature.geometry;
  const featureBox = antimeridianAwareBbox(
    feature.bbox ? { type: "Feature", bbox: feature.bbox, geometry, properties: null } : geometry,
  );
  if (featureBox === null || !geocodeBboxesIntersect(featureBox, bounds)) return false;
  return geometryIntersectsBounds(geometry, bounds);
}

/** Pre-filtered columnar attribute matcher for a columnar GeoArrow batch. */
type ActiveGeoArrowColumn =
  | {
      readonly kind: "int32";
      readonly field: string;
      readonly values: Int32Array;
      readonly nulls?: Uint8Array;
    }
  | {
      readonly kind: "float64";
      readonly field: string;
      readonly values: Float64Array;
      readonly nulls?: Uint8Array;
    }
  | {
      readonly kind: "bool";
      readonly field: string;
      readonly values: Uint8Array;
      readonly nulls?: Uint8Array;
      readonly trueMatch: ScoredMatch | null;
      readonly falseMatch: ScoredMatch | null;
    }
  | {
      readonly kind: "dict-string";
      readonly field: string;
      readonly dictionary: readonly string[];
      readonly codes: Uint32Array;
      readonly nulls?: Uint8Array;
      readonly dictArrayCache?: Array<ScoredMatch | null | undefined>;
      readonly dictMapCache?: Map<number, ScoredMatch | null>;
    }
  | {
      readonly kind: "string";
      readonly field: string;
      readonly values: ReadonlyArray<string | null | undefined>;
    }
  | {
      readonly kind: "json";
      readonly field: string;
      readonly values: ReadonlyArray<unknown>;
    };

const DICT_ARRAY_CACHE_LIMIT = 1024;

/**
 * Extract searchable text from an arbitrary property value while applying the
 * same numeric/boolean gates across both row-object and columnar `json` paths.
 */
function extractSearchableValue(
  raw: unknown,
  fuzzyPass: boolean,
  allowNumeric: boolean,
  canMatchBool: boolean,
): string | null {
  if (typeof raw === "string") return startsWithDataScheme(raw) ? null : raw;
  if (typeof raw === "number") return allowNumeric && Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === "boolean") {
    return !fuzzyPass && !canMatchBool ? null : raw ? "true" : "false";
  }
  if (typeof raw === "bigint") return allowNumeric ? String(raw) : null;
  return null;
}

/**
 * Pre-filter columns of a columnar GeoArrow batch once per pass so non-matching
 * numeric and boolean columns are eliminated before the per-feature loop runs.
 * Dictionary-encoded string entries are classified lazily and cached on first
 * referenced row so high-cardinality dictionaries stay strictly within
 * `maxFeaturesPerLayer` and `layerBudgetMs`.
 */
function prepareActiveGeoArrowColumns(
  names: readonly string[],
  columns: readonly GeoArrowColumn[],
  skip: ReadonlySet<string>,
  fuzzyPass: boolean,
  needle: string,
  canMatchNumber: boolean,
  preparedQuery: PreparedFuzzyQuery,
): ActiveGeoArrowColumn[] {
  const active: ActiveGeoArrowColumn[] = [];
  const allowNumeric = fuzzyPass ? preparedQuery.numericTokens.length > 0 : canMatchNumber;
  const scoreValue = (text: string): ScoredMatch | null => {
    if (!fuzzyPass) {
      const kind = classifyLiteralText(text, needle);
      return kind ? { kind, score: 0 } : null;
    }
    return classifyFuzzyText(text, preparedQuery);
  };

  for (let c = 0; c < names.length; c += 1) {
    const field = names[c];
    if (skip.has(field) || field === PHOTO_PROPERTY || isInternalPopupField(field)) continue;
    const col = columns[c];
    switch (col.kind) {
      case "int32":
        if (!allowNumeric) continue;
        active.push({ kind: "int32", field, values: col.values, nulls: col.nulls });
        break;
      case "float64":
        if (!allowNumeric) continue;
        active.push({ kind: "float64", field, values: col.values, nulls: col.nulls });
        break;
      case "bool": {
        const trueMatch = scoreValue("true");
        const falseMatch = scoreValue("false");
        if (!trueMatch && !falseMatch) continue;
        active.push({
          kind: "bool",
          field,
          values: col.values,
          nulls: col.nulls,
          trueMatch,
          falseMatch,
        });
        break;
      }
      case "dict-string":
        active.push({
          kind: "dict-string",
          field,
          dictionary: col.dictionary,
          codes: col.codes,
          nulls: col.nulls,
          ...(col.dictionary.length <= DICT_ARRAY_CACHE_LIMIT
            ? {
                dictArrayCache: new Array<ScoredMatch | null | undefined>(col.dictionary.length),
              }
            : { dictMapCache: new Map<number, ScoredMatch | null>() }),
        });
        break;
      case "string":
        active.push({ kind: "string", field, values: col.values });
        break;
      case "json":
        active.push({ kind: "json", field, values: col.values });
        break;
    }
  }
  return active;
}

/** Per-layer mutable state carried across the literal and fuzzy scan phases. */
interface LayerScanState {
  readonly layer: GeoLibreLayer;
  readonly inlineFeatures: readonly Feature[] | undefined;
  readonly geoArrowBatch: GeoArrowBatch | undefined;
  readonly featureCount: number;
  readonly skip: ReadonlySet<string>;
  readonly best: Map<string, FeatureSearchMatch>;
  readonly fuzzyScores: Map<string, number>;
  exactCount: number;
  inViewExactCount: number;
  truncated: boolean;
  budgetExhausted: boolean;
  hadLiteralMatch: boolean;
  hasNonFuzzyMatch: boolean;
  spentMs: number;
}

function createLayerScanState(layer: GeoLibreLayer): LayerScanState | null {
  const inlineFeatures = layer.geojson?.features;
  const geoArrowBatch = inlineFeatures ? undefined : resolveLayerGeoArrow(layer);
  const featureCount = inlineFeatures ? inlineFeatures.length : (geoArrowBatch?.featureCount ?? 0);
  if (featureCount === 0) return null;
  return {
    layer,
    inlineFeatures,
    geoArrowBatch,
    featureCount,
    skip: skippedFields(layer),
    best: new Map<string, FeatureSearchMatch>(),
    fuzzyScores: new Map<string, number>(),
    exactCount: 0,
    inViewExactCount: 0,
    truncated: false,
    budgetExhausted: false,
    hadLiteralMatch: false,
    hasNonFuzzyMatch: false,
    spentMs: 0,
  };
}

interface PassOptions {
  needle: string;
  canMatchNumber: boolean;
  canMatchBool: boolean;
  preparedQuery: PreparedFuzzyQuery;
  maxPerLayer: number;
  maxFeaturesPerLayer: number;
  layerBudgetMs: number;
  layerStarted: number;
  bounds?: GeocodeBbox;
  viewBbox?: GeocodeBbox;
  restrictToView?: boolean;
  now: () => number;
}

interface FeatureBoundsCache {
  inBounds: boolean | null;
  inView: boolean | null;
}

/**
 * Record one matched field on a feature, lazily checking `bounds` and `viewBbox`
 * on the first matching field of that feature. Returns `false` when the feature
 * is excluded by `bounds` or `restrictToView` so the caller can stop inspecting
 * the feature's remaining fields.
 */
function recordFeatureMatch(
  state: LayerScanState,
  featureId: string,
  inlineFeature: Feature | undefined,
  index: number,
  field: string,
  text: string,
  kind: FeatureMatchKind,
  fuzzyScore: number,
  boundsCache: FeatureBoundsCache,
  bounds: GeocodeBbox | undefined,
  viewBbox: GeocodeBbox | undefined,
  restrictToView: boolean | undefined,
): boolean {
  if (boundsCache.inBounds === null) {
    boundsCache.inBounds = featureIntersectsBounds(
      inlineFeature,
      state.geoArrowBatch,
      index,
      bounds!,
    );
  }
  if (!boundsCache.inBounds) return false;
  if (viewBbox && boundsCache.inView === null) {
    boundsCache.inView = featureIntersectsBounds(
      inlineFeature,
      state.geoArrowBatch,
      index,
      viewBbox,
    );
  }
  if (restrictToView && viewBbox && !boundsCache.inView) return false;

  const previous = state.best.get(featureId);
  if (previous) {
    const prevRank = KIND_RANK[previous.kind];
    const nextRank = KIND_RANK[kind];
    if (prevRank < nextRank) return true;
    if (prevRank === nextRank) {
      if (kind !== "fuzzy") return true;
      if ((state.fuzzyScores.get(featureId) ?? 0) >= fuzzyScore) return true;
    }
  }
  if (kind === "exact") {
    state.exactCount += 1;
    if (boundsCache.inView) state.inViewExactCount += 1;
  }
  if (kind === "fuzzy") {
    state.fuzzyScores.set(featureId, fuzzyScore);
  } else {
    state.fuzzyScores.delete(featureId);
    state.hasNonFuzzyMatch = true;
  }
  state.best.set(featureId, {
    layerId: state.layer.id,
    layerName: state.layer.name,
    featureId,
    field,
    value: text,
    kind,
    ...(boundsCache.inView !== null ? { inView: boundsCache.inView } : {}),
  });
  return true;
}

/**
 * Run one pass (literal or fuzzy) over a single layer's features.
 *
 * A feature is reported once, on its best-ranked field, so one row never
 * repeats because two of its columns carry the same text. The scan stops early
 * once it holds `maxPerLayer` exact matches (nothing found later could rank
 * higher), and is called off as truncated when it exhausts the feature ceiling
 * or the per-layer time budget.
 */
function runLayerPass(state: LayerScanState, fuzzyPass: boolean, options: PassOptions): void {
  const {
    needle,
    canMatchNumber,
    canMatchBool,
    preparedQuery,
    maxPerLayer,
    maxFeaturesPerLayer,
    layerBudgetMs,
    layerStarted,
    bounds,
    viewBbox,
    restrictToView,
    now,
  } = options;
  const { inlineFeatures, geoArrowBatch, featureCount, skip, best } = state;
  const allowNumeric = fuzzyPass ? preparedQuery.numericTokens.length > 0 : canMatchNumber;
  const hasSkip = skip.size > 0;
  const checkExistingBest = fuzzyPass && best.size > 0;
  const geoArrowColumns = !inlineFeatures ? geoArrowBatch?.columns : undefined;
  const activeColumns = geoArrowColumns
    ? prepareActiveGeoArrowColumns(
        geoArrowColumns.names,
        geoArrowColumns.columns,
        skip,
        fuzzyPass,
        needle,
        canMatchNumber,
        preparedQuery,
      )
    : undefined;
  if (activeColumns && activeColumns.length === 0) return;

  const geoArrowRows = !inlineFeatures && !geoArrowColumns ? geoArrowBatch?.properties : undefined;
  const geoArrowFeatureIds = geoArrowBatch?.featureIds;
  const boundsCache: FeatureBoundsCache = { inBounds: null, inView: null };

  let passScanned = 0;
  for (let index = 0; index < featureCount; index += 1) {
    if (passScanned >= maxFeaturesPerLayer) {
      state.truncated = true;
      break;
    }
    // Check after the first feature as well as every interval: a layer smaller
    // than one interval would otherwise never have its budget enforced at all,
    // however expensive its property sets are.
    if (
      passScanned > 0 &&
      (passScanned === 1 || passScanned % BUDGET_CHECK_INTERVAL === 0) &&
      now() - layerStarted > layerBudgetMs
    ) {
      state.truncated = true;
      state.budgetExhausted = true;
      break;
    }
    passScanned += 1;

    let featureId: string | undefined;
    let inlineFeature: Feature | undefined;
    let properties: Record<string, unknown> | null | undefined;
    if (inlineFeatures) {
      inlineFeature = inlineFeatures[index];
      if (!inlineFeature) continue;
      properties = inlineFeature.properties;
      if (!properties) continue;
      if (checkExistingBest) {
        featureId = featureSelectionId(inlineFeature, index);
        if (best.has(featureId)) continue;
      }
    } else if (activeColumns) {
      if (checkExistingBest) {
        const rawId = geoArrowFeatureIds ? geoArrowFeatureIds[index] : undefined;
        featureId = String(rawId ?? index);
        if (best.has(featureId)) continue;
      }
    } else if (geoArrowRows) {
      properties = geoArrowRows[index];
      if (!properties) continue;
      if (checkExistingBest) {
        const rawId = geoArrowFeatureIds ? geoArrowFeatureIds[index] : undefined;
        featureId = String(rawId ?? index);
        if (best.has(featureId)) continue;
      }
    } else {
      continue;
    }

    // Checked lazily on the first matching text field so non-matching rows pay
    // no geometry cost.
    boundsCache.inBounds = bounds ? null : true;
    boundsCache.inView = null;

    if (activeColumns) {
      for (let c = 0; c < activeColumns.length; c += 1) {
        const col = activeColumns[c];
        let text: string;
        let kind: FeatureMatchKind | null = null;
        let fuzzyScore = 0;

        switch (col.kind) {
          case "dict-string": {
            if (!isColumnValueValid(col.nulls, index)) continue;
            const code = col.codes[index];
            let hit: ScoredMatch | null | undefined = col.dictArrayCache
              ? col.dictArrayCache[code]
              : col.dictMapCache!.get(code);
            if (hit === undefined) {
              const entry = col.dictionary[code];
              if (typeof entry !== "string" || startsWithDataScheme(entry)) {
                hit = null;
              } else if (!fuzzyPass) {
                const literalKind = classifyLiteralText(entry, needle);
                hit = literalKind ? { kind: literalKind, score: 0 } : null;
              } else {
                hit = classifyFuzzyText(entry, preparedQuery);
              }
              if (col.dictArrayCache) col.dictArrayCache[code] = hit;
              else col.dictMapCache!.set(code, hit);
            }
            if (!hit) continue;
            text = col.dictionary[code];
            kind = hit.kind;
            fuzzyScore = hit.score;
            break;
          }
          case "bool": {
            if (!isColumnValueValid(col.nulls, index)) continue;
            const isTrue = col.values[index] !== 0;
            const hit = isTrue ? col.trueMatch : col.falseMatch;
            if (!hit) continue;
            text = isTrue ? "true" : "false";
            kind = hit.kind;
            fuzzyScore = hit.score;
            break;
          }
          case "int32": {
            if (!isColumnValueValid(col.nulls, index)) continue;
            text = String(col.values[index]);
            if (!fuzzyPass) {
              kind = classifyLiteralText(text, needle);
            } else {
              const hit = classifyFuzzyText(text, preparedQuery);
              if (hit) {
                kind = hit.kind;
                fuzzyScore = hit.score;
              }
            }
            break;
          }
          case "float64": {
            if (!isColumnValueValid(col.nulls, index)) continue;
            const num = col.values[index];
            if (!Number.isFinite(num)) continue;
            text = String(num);
            if (!fuzzyPass) {
              kind = classifyLiteralText(text, needle);
            } else {
              const hit = classifyFuzzyText(text, preparedQuery);
              if (hit) {
                kind = hit.kind;
                fuzzyScore = hit.score;
              }
            }
            break;
          }
          case "string": {
            const raw = col.values[index];
            if (typeof raw !== "string" || startsWithDataScheme(raw)) continue;
            text = raw;
            if (!fuzzyPass) {
              kind = classifyLiteralText(text, needle);
            } else {
              const hit = classifyFuzzyText(text, preparedQuery);
              if (hit) {
                kind = hit.kind;
                fuzzyScore = hit.score;
              }
            }
            break;
          }
          case "json": {
            const raw = col.values[index];
            const str = extractSearchableValue(raw, fuzzyPass, allowNumeric, canMatchBool);
            if (str === null) continue;
            text = str;
            if (!fuzzyPass) {
              kind = classifyLiteralText(text, needle);
            } else {
              const hit = classifyFuzzyText(text, preparedQuery);
              if (hit) {
                kind = hit.kind;
                fuzzyScore = hit.score;
              }
            }
            break;
          }
        }

        if (!kind) continue;
        if (featureId === undefined) {
          const rawId = geoArrowFeatureIds ? geoArrowFeatureIds[index] : undefined;
          featureId = String(rawId ?? index);
        }
        if (
          !recordFeatureMatch(
            state,
            featureId,
            inlineFeature,
            index,
            col.field,
            text,
            kind,
            fuzzyScore,
            boundsCache,
            bounds,
            viewBbox,
            restrictToView,
          )
        ) {
          break;
        }
      }
    } else if (properties) {
      const keys = Object.keys(properties);
      for (let k = 0; k < keys.length; k += 1) {
        const field = keys[k];
        if (hasSkip && skip.has(field)) continue;
        const text = extractSearchableValue(
          properties[field],
          fuzzyPass,
          allowNumeric,
          canMatchBool,
        );
        if (text === null) continue;

        let kind: FeatureMatchKind | null = null;
        let fuzzyScore = 0;
        if (!fuzzyPass) {
          kind = classifyLiteralText(text, needle);
        } else {
          const hit = classifyFuzzyText(text, preparedQuery);
          if (hit) {
            kind = hit.kind;
            fuzzyScore = hit.score;
          }
        }
        if (!kind) continue;
        // `isInternalPopupField` is the codebase's existing answer to "not a field
        // the user authored" (`photo_full`, `__geolibre_*`); `photo` is a real
        // field but holds a thumbnail data URL, so it is no more searchable.
        if (field === PHOTO_PROPERTY || isInternalPopupField(field)) continue;
        if (featureId === undefined) {
          featureId = inlineFeature
            ? featureSelectionId(inlineFeature, index)
            : String((geoArrowFeatureIds ? geoArrowFeatureIds[index] : undefined) ?? index);
        }
        if (
          !recordFeatureMatch(
            state,
            featureId,
            inlineFeature,
            index,
            field,
            text,
            kind,
            fuzzyScore,
            boundsCache,
            bounds,
            viewBbox,
            restrictToView,
          )
        ) {
          break;
        }
      }
    }

    // Enough exact matches to fill the group: no later feature can outrank them.
    if (viewBbox ? state.inViewExactCount >= maxPerLayer : state.exactCount >= maxPerLayer) {
      state.truncated = index < featureCount - 1;
      break;
    }
  }
}

function finalizeLayerGroup(
  state: LayerScanState,
  maxPerLayer: number,
  viewBbox: GeocodeBbox | undefined,
): FeatureSearchGroup | null {
  if (state.best.size === 0) return null;
  // Rows dropped by the row cap make the group partial just as surely as a scan
  // that ran out of budget: the layer holds matches this group does not show.
  const truncated = state.truncated || state.best.size > maxPerLayer;
  // Within a rank, higher fuzzy score wins (for fuzzy matches), then in-view
  // features when `viewBbox` is provided, then shorter value. Ties keep the
  // layer's own order: Map preserves insertion (feature) order and sort is stable.
  const matches = Array.from(state.best.values())
    .sort((a, b) => {
      const rankDiff = KIND_RANK[a.kind] - KIND_RANK[b.kind];
      if (rankDiff !== 0) return rankDiff;
      if (a.kind === "fuzzy") {
        const scoreDiff =
          (state.fuzzyScores.get(b.featureId) ?? 0) - (state.fuzzyScores.get(a.featureId) ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
      }
      if (viewBbox) {
        const inViewDiff = Number(Boolean(b.inView)) - Number(Boolean(a.inView));
        if (inViewDiff !== 0) return inViewDiff;
      }
      return a.value.length - b.value.length;
    })
    .slice(0, maxPerLayer);
  return { layerId: state.layer.id, layerName: state.layer.name, matches, truncated };
}

/** A feature a search row selected: enough to recognize it again later. */
export interface OwnedSelection {
  layerId: string;
  featureId: string;
}

/**
 * Whether the live selection is still the single feature a search row put
 * there. The selection is app-wide — the attribute table and the map's own
 * click-select write the same state — so the search box may only take back a
 * selection that is still, exactly, its own.
 *
 * @param owned The feature a search row selected, or null if none did.
 * @param selection The store's current selection state.
 * @returns True when clearing the selection would clear only that feature.
 */
export function holdsOwnedSelection(
  owned: OwnedSelection | null,
  selection: { selectedLayerId: string | null; selectedFeatureIds: readonly string[] },
): boolean {
  if (!owned) return false;
  return (
    selection.selectedLayerId === owned.layerId &&
    selection.selectedFeatureIds.length === 1 &&
    selection.selectedFeatureIds[0] === owned.featureId
  );
}

/**
 * Search every searchable layer's attributes for `query`.
 *
 * Runs entirely on data already in the store, so it is independent of the
 * geocoder's network call and its results can be shown before the geocoder
 * answers.
 *
 * Scanning runs in two cross-layer phases:
 * 1. **Literal pass** across all searchable layers in layer order (exact,
 *    prefix, contains). Because a non-matching layer only pays a cheap literal
 *    scan here, fuzzy matching on earlier layers can never exhaust
 *    `totalBudgetMs` or `maxLayers` before later layers are checked.
 * 2. **Fuzzy / diacritic-folded fallback pass** across the scanned layers while
 *    budget remains, ranking literal/diacritic-exact/prefix/contains groups
 *    ahead of fuzzy-only groups.
 *
 * @param layers The store's layers.
 * @param query The raw typed query.
 * @param options Cost caps and limits.
 * @returns One group per matching layer, non-fuzzy groups before fuzzy-only groups.
 */
export function searchLayerFeatures(
  layers: readonly GeoLibreLayer[],
  query: string,
  options: FeatureSearchOptions = {},
): FeatureSearchGroup[] {
  const rawQuery = query.trim();
  const needle = rawQuery.toLowerCase();
  if (needle.length < MIN_FEATURE_QUERY_LENGTH) return [];
  const preparedQuery = prepareFuzzyQuery(rawQuery);
  const maxPerLayer = options.maxPerLayer ?? DEFAULT_MAX_PER_LAYER;
  const maxLayers = options.maxLayers ?? DEFAULT_MAX_LAYERS;
  const maxFeaturesPerLayer = options.maxFeaturesPerLayer ?? DEFAULT_MAX_FEATURES_PER_LAYER;
  const layerBudgetMs = options.layerBudgetMs ?? DEFAULT_LAYER_BUDGET_MS;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
  const now = options.now ?? (() => performance.now());
  const canMatchNumber = canLiteralMatchNumber(needle);
  const canMatchBool = "true".includes(needle) || "false".includes(needle);
  const allowFuzzy = preparedQuery.normalized.length >= FUZZY_MIN_QUERY_LENGTH;
  // Build the group map once: folding it per layer would rebuild it per layer.
  const groupById = new Map((options.groups ?? []).map((group) => [group.id, group]));
  const normalizedBounds = options.bounds ? normalizeSearchBounds(options.bounds) : null;
  const searchBounds =
    normalizedBounds && normalizedBounds.kind !== "invalid" ? normalizedBounds.bounds : undefined;
  const normalizedViewBbox = options.viewBbox ? normalizeSearchBounds(options.viewBbox) : null;
  const viewBbox =
    normalizedViewBbox && normalizedViewBbox.kind !== "invalid"
      ? normalizedViewBbox.bounds
      : undefined;
  const started = now();

  // Phase 1: Literal exact/prefix/contains scan across all searchable layers.
  const states: LayerScanState[] = [];
  let literalMatchedLayers = 0;
  let totalBudgetExhausted = false;
  for (const layer of layers) {
    if (literalMatchedLayers >= maxLayers) break;
    const layerStarted = now();
    const remaining = totalBudgetMs - (layerStarted - started);
    if (remaining <= 0) {
      totalBudgetExhausted = true;
      break;
    }
    if (!isSearchableLayer(layer, groupById)) continue;
    const state = createLayerScanState(layer);
    if (!state) continue;
    runLayerPass(state, false, {
      needle,
      canMatchNumber,
      canMatchBool,
      preparedQuery,
      maxPerLayer,
      maxFeaturesPerLayer,
      // Never let one layer spend more than the call has left.
      layerBudgetMs: Math.min(layerBudgetMs, remaining),
      layerStarted,
      bounds: searchBounds,
      viewBbox,
      restrictToView: options.restrictToView,
      now,
    });
    if (allowFuzzy && !state.budgetExhausted) {
      state.spentMs = Math.max(0, now() - layerStarted);
    }
    if (state.best.size > 0) {
      state.hadLiteralMatch = true;
      literalMatchedLayers += 1;
    }
    states.push(state);
  }

  // Phase 2: Fuzzy / diacritic-folded fallback over scanned layers while budget
  // remains. Keep scanning non-literal layers until `maxLayers` non-fuzzy
  // groups are found (so early fuzzy-only hits cannot block a later
  // diacritic-folded exact/prefix/contains match), bounded by `fuzzyBudgetCap`.
  if (allowFuzzy && !totalBudgetExhausted && states.length > 0) {
    const fuzzyPhaseStarted = now();
    const totalRemaining = totalBudgetMs - (fuzzyPhaseStarted - started);
    const fuzzyBudgetCap =
      options.totalBudgetMs === undefined
        ? Math.min(totalRemaining, DEFAULT_FUZZY_TOTAL_BUDGET_MS)
        : totalRemaining;
    if (fuzzyBudgetCap > 0) {
      let nonFuzzyMatchedLayers = literalMatchedLayers;
      for (const state of states) {
        if (state.budgetExhausted) continue;
        const exactFull = viewBbox
          ? state.inViewExactCount >= maxPerLayer
          : state.exactCount >= maxPerLayer;
        if (exactFull) continue;
        if (!state.hadLiteralMatch && nonFuzzyMatchedLayers >= maxLayers) continue;
        const layerRemaining = layerBudgetMs - state.spentMs;
        if (layerRemaining <= 0) continue;
        const passStarted = now();
        const fuzzyRemaining = fuzzyBudgetCap - (passStarted - fuzzyPhaseStarted);
        if (fuzzyRemaining <= 0) break;
        const hadNonFuzzyBefore = state.hasNonFuzzyMatch;
        runLayerPass(state, true, {
          needle,
          canMatchNumber,
          canMatchBool,
          preparedQuery,
          maxPerLayer,
          maxFeaturesPerLayer,
          layerBudgetMs: Math.min(layerRemaining, fuzzyRemaining),
          layerStarted: passStarted,
          bounds: searchBounds,
          viewBbox,
          restrictToView: options.restrictToView,
          now,
        });
        if (!hadNonFuzzyBefore && state.hasNonFuzzyMatch) {
          nonFuzzyMatchedLayers += 1;
        }
      }
    }
  }

  const nonFuzzyGroups: FeatureSearchGroup[] = [];
  const fuzzyOnlyGroups: FeatureSearchGroup[] = [];
  for (const state of states) {
    const group = finalizeLayerGroup(state, maxPerLayer, viewBbox);
    if (!group) continue;
    if (group.matches[0]?.kind === "fuzzy") {
      fuzzyOnlyGroups.push(group);
    } else {
      nonFuzzyGroups.push(group);
    }
  }
  return [...nonFuzzyGroups, ...fuzzyOnlyGroups].slice(0, maxLayers);
}

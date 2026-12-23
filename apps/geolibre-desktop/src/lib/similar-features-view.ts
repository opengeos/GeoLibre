/**
 * How the Find similar features panel words a search: the name a feature goes
 * by, a field's label and a value's text, the share to print, which fields
 * explain a match, what to say about the layer, and where a match lies.
 * Kept free of React so each rule can be tested on its own.
 */
import {
  antimeridianAwareBbox,
  compileLayerFilters,
  formatPopupValue,
  getGeoArrowFeature,
  isInlineImageList,
  isInlineImageValue,
  isInternalPopupField,
  popupFieldLabel,
  resolveConfiguredPopupTitle,
  resolveLayerGeoArrow,
  ruleBasedVisibilityFilter,
  stringifyPopupValue,
  type GeoLibreLayer,
  type PopupFieldConfig,
  type SimilarFeaturesLayerLike,
  type SimilarFieldScore,
} from "@geolibre/core";
import { parseWarehouseMetadata } from "./warehouse-client";

/** The part of a layer that decides how its features and fields are worded. */
export type SimilarViewLayer = Pick<GeoLibreLayer, "popup" | "fieldVisibility">;

/**
 * A feature's value for a field, or `undefined` when it holds none. A field
 * can be called `constructor` or `toString`, and a feature without it must
 * not answer with what every object inherits under that name.
 *
 * @param properties - The feature's attributes.
 * @param field - The field's name.
 */
export function similarValue(properties: Record<string, unknown>, field: string): unknown {
  return Object.hasOwn(properties, field) ? properties[field] : undefined;
}

/**
 * Whether a layer holds only the features in view and swaps them as the map
 * moves: an ArcGIS feature layer that loads by viewport, or a cloud warehouse
 * layer set to query again when the view changes. There is no fixed set of
 * features to compare, and zooming to a match would replace the very features
 * that were compared.
 *
 * @param layer - The layer of the picked feature.
 */
export function followsMapView(layer: { metadata?: Record<string, unknown> }): boolean {
  return (
    layer.metadata?.viewportLoading === true ||
    parseWarehouseMetadata(layer.metadata)?.autoViewportRefresh === true
  );
}

/**
 * Whether a layer holds only part of its source: a download that stopped at
 * its feature cap, which OGC API Features, Iceberg and cloud warehouse layers
 * each record in their own way. The features never loaded cannot be compared.
 *
 * @param layer - The layer being searched.
 */
export function isPartlyLoaded(layer: { metadata?: Record<string, unknown> }): boolean {
  const metadata = layer.metadata;
  return (
    metadata?.truncated === true ||
    metadata?.icebergTruncated === true ||
    parseWarehouseMetadata(metadata)?.truncated === true
  );
}

/**
 * Whether something hides part of a layer on the map: its filter expression,
 * a Quick Filter, a floor choice, the Time Slider's window, a filter set by
 * the page that embeds the app, rule-based symbology that draws nothing for
 * features matching no rule, or annotations switched off one by one. A search compares the hidden features too,
 * so its panel says when there are some.
 *
 * @param layer - The layer being searched.
 */
export function isNarrowedOnMap(layer: GeoLibreLayer): boolean {
  const set = (filter: unknown): boolean => Array.isArray(filter) && filter.length > 0;
  return (
    compileLayerFilters(layer) !== null ||
    set(layer.timeFilter) ||
    set(layer.embedFilter) ||
    ruleBasedVisibilityFilter(layer.style) !== null ||
    (layer.metadata?.sourceKind === "annotation" &&
      layer.geojson?.features.some((feature) => feature.properties?.visible === false) === true)
  );
}

/** Field names a feature is commonly called by, tried in this order. */
const NAME_FIELDS = ["name", "title", "label"];

/** The popup's own settings for a field, when the author gave it any. */
function popupFieldConfig(layer: SimilarViewLayer, field: string): PopupFieldConfig | undefined {
  const fields = layer.popup?.fields;
  if (!Array.isArray(fields)) return undefined;
  return fields.find((config) => config?.field === field);
}

/**
 * The label a field goes by: the one the layer's popup gives it, else its name.
 *
 * @param layer - The layer the field belongs to.
 * @param field - The field's name.
 */
export function similarFieldLabel(layer: SimilarViewLayer, field: string): string {
  const config = popupFieldConfig(layer, field);
  return config ? popupFieldLabel(config) : field;
}

/**
 * A value as the layer's Identify popup prints it, so a figure reads the same
 * in the panel as in the popup beside it. Empty for a missing value, and for
 * a picture stored inline, which the popup draws and has no text to print.
 *
 * @param layer - The layer the field belongs to.
 * @param field - The field's name.
 * @param value - The feature's value for the field.
 * @param locale - BCP 47 tag for number and date formatting.
 */
export function formatSimilarValue(
  layer: SimilarViewLayer,
  field: string,
  value: unknown,
  locale?: string,
): string {
  if (isInlineImageValue(value) || isInlineImageList(value)) return "";
  return formatPopupValue(value, popupFieldConfig(layer, field), { locale }).trim();
}

/**
 * What to call a feature in the list: the title the layer's popup is set to
 * show, else the value of a field called `name`, `title` or `label` (in any
 * letter case), else nothing, and the caller falls back to the feature's id.
 * A field the author hid never names a feature.
 *
 * @param layer - The layer the feature belongs to.
 * @param properties - The feature's attributes.
 * @returns The name, or null when the feature has none.
 */
export function similarFeatureName(
  layer: SimilarViewLayer,
  properties: Record<string, unknown>,
): string | null {
  const configured = resolveConfiguredPopupTitle(properties, layer.popup, {
    fieldVisibility: layer.fieldVisibility,
  });
  if (configured) return configured;
  const keys = Object.keys(properties);
  for (const wanted of NAME_FIELDS) {
    for (const key of keys) {
      if (key.toLowerCase() !== wanted) continue;
      if (layer.fieldVisibility?.[key] || isInternalPopupField(key)) continue;
      const value = properties[key];
      if (typeof value !== "string" && typeof value !== "number") continue;
      const text = stringifyPopupValue(value).trim();
      if (text) return text;
    }
  }
  return null;
}

/**
 * The share to print for a similarity, as a fraction rounded to a whole
 * percent. 100% and 0% are kept for the exact ends: a feature that is not the
 * same on every compared field reads 99% at most, never a rounded-up 100%.
 *
 * @param similarity - A similarity from 0 to 1.
 * @returns The fraction to hand a percent formatter.
 */
export function similarityShare(similarity: number): number {
  if (!(similarity > 0)) return 0;
  if (similarity >= 1) return 1;
  return Math.min(99, Math.max(1, Math.round(similarity * 100))) / 100;
}

/** The fields that best explain a match, and the one that speaks against it. */
export interface SimilarityReasons {
  /** The fields the two features are closest on, closest first. */
  closest: SimilarFieldScore[];
  /** The field they are furthest apart on, unless they are level on every field. */
  furthest: SimilarFieldScore | null;
}

/** Two scores closer than this are level: the gap is arithmetic, not data. */
const LEVEL = 1e-9;

/**
 * Pick the fields to name under a match: the closest ones, and the one
 * furthest apart. A score is a bare number until it says which fields earned
 * it and which one cost the most.
 *
 * Fields level on similarity keep the order they were compared in. No field
 * is named as furthest apart when the features are as close on it as on the
 * closest one: a single field, an exact match throughout, or every field
 * level, where calling one of them the furthest would mislead.
 *
 * @param scores - A match's score on each compared field.
 * @param closestCount - The most fields to name as closest.
 */
export function splitSimilarityReasons(
  scores: readonly SimilarFieldScore[],
  closestCount = 2,
): SimilarityReasons {
  const ordered = scores
    .map((score, position) => ({ score, position }))
    .sort((a, b) => {
      const gap = b.score.similarity - a.score.similarity;
      return Math.abs(gap) > LEVEL ? gap : a.position - b.position;
    })
    .map(({ score }) => score);
  const first = ordered[0];
  const last = ordered.at(-1);
  const furthest = first && last && first.similarity - last.similarity > LEVEL ? last : null;
  const closest = ordered.slice(0, Math.min(closestCount, ordered.length - (furthest ? 1 : 0)));
  return { closest, furthest };
}

/**
 * The extent of one of a layer's features, for zooming the map to a match.
 *
 * @param layer - The layer, holding its features inline or as a GeoArrow batch.
 * @param index - The feature's position in the layer.
 * @returns `[west, south, east, north]`, or null for a feature with no
 *   geometry or no such feature.
 */
export function similarFeatureExtent(
  layer: SimilarFeaturesLayerLike,
  index: number,
): [number, number, number, number] | null {
  const features = layer.geojson?.features;
  const batch = features ? undefined : resolveLayerGeoArrow(layer);
  const feature = features ? features[index] : batch ? getGeoArrowFeature(batch, index) : null;
  return antimeridianAwareBbox(feature?.geometry);
}

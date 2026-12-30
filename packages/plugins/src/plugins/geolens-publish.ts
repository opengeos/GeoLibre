/**
 * Convert a GeoLibre project into a GeoLens publish manifest (issue #3106).
 *
 * The GeoLens plugin publishes the open project as a GeoLens map: each layer
 * whose data can travel becomes a GeoLens dataset, and one keyed map lists the
 * layers in stack order with the styling GeoLens can represent. This module is
 * the pure half of that: it decides, layer by layer, what is publishable, what
 * survives with losses and what cannot go at all, converts GeoLibre styles to
 * GeoLens paint / `style_config` / `label_config` / `popup_config`, and builds
 * the manifest plus the loss report saved with the map. It touches neither the
 * network nor the DOM; `runGeoLensPublish` below drives the upload and apply
 * calls through an injected transport, so the whole flow is unit testable.
 *
 * Paint is compiled by `buildMapboxStyle` (the Mapbox/MapLibre style exporter),
 * so a published layer draws with exactly the expressions GeoLibre renders.
 * `style_config` only adds the metadata GeoLens's builder reads to edit and
 * legend a style (classes, categories, render modes, folders).
 *
 * Keys: GeoLens identifies published datasets and maps by keys that are unique
 * across the server. The plugin keeps them in the project state
 * (`geolens-project-state.ts`), so publishing again updates the same datasets
 * and map instead of creating copies. Keys belong to one server; publishing to
 * another starts over with new ones.
 */

import {
  compileLayerFilters,
  effectiveVectorRules,
  ruleBasedVisibilityFilter,
  mergeCategorizedStops,
  styleValue,
  type GeoLibreLayer,
  type LayerGroup,
  type LayerStyle,
  type MapViewState,
} from "@geolibre/core";
import { buildMapboxStyle } from "@geolibre/map/style-export";
import type { Feature, FeatureCollection } from "geojson";
import {
  applyManifest,
  cancelJob,
  fetchJobStatus,
  GEOLENS_MANIFEST_VERSION,
  GeoLensHttpError,
  isInternalProperty,
  normalizeBaseUrl,
  uploadFile,
  type GeoLensClientOptions,
  type GeoLensFetch,
  type GeoLensLossItem,
  type GeoLensManifestDataset,
  type GeoLensManifestDatasetResult,
  type GeoLensManifestMap,
  type GeoLensManifestMapLayer,
  type GeoLensManifestMapResult,
  type GeoLensManifestMessage,
  type GeoLensManifestRequest,
  type GeoLensManifestResponse,
  type GeoLensManifestSource,
} from "./geolens-api";
import type { GeoLensProjectState } from "./geolens-project-state";

/** How much of a layer reaches GeoLens. */
export type GeoLensPublishStatus =
  /** Data and styling carry over. */
  | "publishable"
  /** Data carries over; some styling or behavior does not (see the losses). */
  | "lossy"
  /** Not published: GeoLens cannot hold the data. */
  | "unsupported"
  /** Not published: the layer reads a service or tiles outside the project. */
  | "external";

/**
 * What a published map loses, by kind. The kinds are stable identifiers
 * written to the GeoLens loss report; the detail text is for people.
 */
export type GeoLensLossKind =
  | "unsupported_layer"
  | "external_layer"
  | "local_raster"
  | "no_features"
  | "mixed_geometry"
  | "symbol_style"
  | "label_style"
  | "rule_style"
  | "computed_fields"
  | "nested_group"
  | "raster_style"
  | "basemap"
  | "excluded_field"
  | "server_dataset"
  | "upload_failed"
  | "publish_failed";

export interface GeoLensPublishLoss {
  kind: GeoLensLossKind;
  detail: string;
}

/** Where a published layer's data comes from. */
export type GeoLensPublishSource =
  /** The layer's in-memory features, uploaded as GeoJSON. */
  | { kind: "upload" }
  /** A COG the server imports from its http(s) URL. */
  | { kind: "url"; url: string }
  /** A dataset already on this GeoLens server (the layer came from it). */
  | { kind: "dataset"; datasetId: string };

/** The plan for one GeoLibre layer. */
export interface GeoLensPublishEntry {
  layerId: string;
  name: string;
  /** Whether the layer goes into the publish. Nothing about it is sent otherwise. */
  selected: boolean;
  /** The layer, or a group it is in, is turned off in the project. */
  hidden: boolean;
  /** An earlier publish to this server left a dataset or a map layer for it. */
  publishedBefore: boolean;
  status: GeoLensPublishStatus;
  losses: GeoLensPublishLoss[];
  source: GeoLensPublishSource | null;
  /** Key of the dataset this layer publishes, for `upload` and `url` sources. */
  datasetKey: string | null;
  /** The map layer, without its dataset reference, or null when not published. */
  mapLayer: Omit<GeoLensManifestMapLayer, "dataset_key" | "dataset_id"> | null;
}

/** Everything a publish (or its dry run) needs, derived from the project. */
export interface GeoLensPublishPlan {
  serverUrl: string;
  mapKey: string;
  /** One entry per layer, top of the stack first (GeoLens map order). */
  entries: GeoLensPublishEntry[];
  view: GeoLensManifestMap["view"];
  /** A basemap id from the server's list, or null for the server default. */
  basemapStyle: string | null;
  /** Map-level losses (the basemap). */
  mapLosses: GeoLensPublishLoss[];
  /**
   * The saved state for this server, or null when the project was last
   * published elsewhere (or never). Its keys name datasets and a map that
   * already exist, so a failed republish must not forget them.
   */
  previous: GeoLensProjectState | null;
}

export interface GeoLensPublishInput {
  /** The GeoLens server being published to. */
  serverUrl: string;
  /** Project layers in store order (bottom of the stack first). */
  layers: readonly GeoLibreLayer[];
  layerGroups: readonly LayerGroup[];
  mapView: MapViewState;
  basemapStyleUrl: string;
  basemapVisible: boolean;
  /** Basemap ids the server accepts, from its capabilities. */
  serverBasemaps: readonly { id: string }[];
  /** The plugin's saved keys for this project. */
  state: GeoLensProjectState;
  /** Key factory, injectable so tests get stable keys. */
  newKey?: (prefix: string) => string;
  /**
   * Whether a GeoJSON layer loaded from this server holds edits not yet saved
   * back to it. Such a layer is published by reference to its dataset, so the
   * edits would not show on the map.
   */
  hasPendingEdits?: (layer: GeoLibreLayer) => boolean;
  /** Layers the user checked (true) or unchecked (false) since the project was opened. */
  choices?: ReadonlyMap<string, boolean>;
}

/**
 * Whether a layer the user made no choice about is published. A hidden layer
 * is left out unless an earlier publish already sent it.
 */
export function publishesByDefault(
  layer: Pick<GeoLensPublishEntry, "hidden" | "publishedBefore">,
): boolean {
  return !layer.hidden || layer.publishedBefore;
}

// Layer types that hold data GeoLens has no dataset kind for.
const UNSUPPORTED_TYPES = new Set([
  "3d-tiles",
  "lidar",
  "zarr",
  "gaussian-splat",
  "video",
  "image",
  "deckgl-viz",
]);

// Layer types drawn from tiles or a service the project only points at.
const EXTERNAL_TYPES = new Set([
  "vector-tiles",
  "pmtiles",
  "mbtiles",
  "xyz",
  "wms",
  "wmts",
  "arcgis",
  "raster",
]);

const KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const MAX_DISPLAY_NAME = 255;
const MAX_FOLDER_ID = 120;

/** A random server-unique key such as `geolibre-3f9c...`. */
export function randomGeoLensKey(prefix: string): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex}`;
}

/**
 * A map layer key derived from the GeoLibre layer id, so a republish addresses
 * the same GeoLens map layer. Keys need only be unique within the map.
 */
export function mapLayerKey(layerId: string, taken: Set<string>): string {
  let base = layerId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 120);
  if (!base) base = "layer";
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  taken.add(key);
  return key;
}

type GeometryKind = "point" | "line" | "polygon";

function geometryKindOf(type: string | undefined): GeometryKind | null {
  switch (type) {
    case "Point":
    case "MultiPoint":
      return "point";
    case "LineString":
    case "MultiLineString":
      return "line";
    case "Polygon":
    case "MultiPolygon":
      return "polygon";
    default:
      return null;
  }
}

// Plans rerun while the publish section is open; store objects are replaced,
// not mutated, so per-object caches stay valid until the object changes.
const countsCache = new WeakMap<FeatureCollection, Record<GeometryKind, number>>();

/** Feature counts per geometry family; a GeometryCollection counts its parts. */
function geometryCounts(collection: FeatureCollection): Record<GeometryKind, number> {
  const cached = countsCache.get(collection);
  if (cached) return cached;
  const counts = countGeometries(collection);
  countsCache.set(collection, counts);
  return counts;
}

function countGeometries(collection: FeatureCollection): Record<GeometryKind, number> {
  const counts: Record<GeometryKind, number> = { point: 0, line: 0, polygon: 0 };
  for (const feature of collection.features) {
    const geometry = feature?.geometry;
    if (!geometry) continue;
    if (geometry.type === "GeometryCollection") {
      for (const part of geometry.geometries) {
        const kind = geometryKindOf(part.type);
        if (kind) counts[kind]++;
      }
      continue;
    }
    const kind = geometryKindOf(geometry.type);
    if (kind) counts[kind]++;
  }
  return counts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CREDENTIAL_PARAM_RE =
  /^(token|access_token|api_?key|key|sig|signature|x-amz-signature|x-amz-credential|x-goog-signature|se|sv|sp|password|auth)$/i;

/** Whether a URL carries a user name, password or a credential-like query parameter. */
function urlCarriesCredentials(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return true;
    for (const key of parsed.searchParams.keys()) if (CREDENTIAL_PARAM_RE.test(key)) return true;
    return false;
  } catch {
    return true;
  }
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\/\S+$/i.test(value);
}

/** Paint without the `null` resets and MapLibre-only keys GeoLens can't store. */
function cleanPaint(paint: unknown): Record<string, unknown> {
  if (!isRecord(paint)) return {};
  return Object.fromEntries(
    Object.entries(paint).filter(
      ([key, value]) => value !== null && value !== undefined && !key.endsWith("-layer-opacity"),
    ),
  );
}

function mergeStyleConfig(
  base: Record<string, unknown> | null,
  extra: Record<string, unknown>,
): Record<string, unknown> | null {
  const merged: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(extra)) {
    if (key === "builder" && isRecord(value)) {
      merged.builder = { ...(isRecord(merged.builder) ? merged.builder : {}), ...value };
    } else {
      merged[key] = value;
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/** GeoLibre's graduated stops, cleaned the way its renderer cleans them. */
function graduatedStops(style: LayerStyle): { color: string; value: number }[] {
  const sorted = styleValue(style, "vectorStyleStops")
    .map((stop) => ({
      color: stop.color,
      value: typeof stop.value === "number" ? stop.value : Number.parseFloat(String(stop.value)),
    }))
    .filter((stop) => Number.isFinite(stop.value) && /^#[0-9a-f]{6}$/i.test(stop.color))
    .sort((a, b) => a.value - b.value);
  return sorted.filter((stop, index) => index === 0 || stop.value > sorted[index - 1].value);
}

/** `["==", ["get", P], literal]` (either operand order) → `{ property, value }`. */
function equalityRule(filter: unknown[]): { property: string; value: string } | null {
  if (filter.length !== 3 || filter[0] !== "==") return null;
  const [, a, b] = filter;
  const getOf = (v: unknown) =>
    Array.isArray(v) && v.length === 2 && v[0] === "get" && typeof v[1] === "string" ? v[1] : null;
  const literal = (v: unknown) =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : null;
  const property = getOf(a) ?? getOf(b);
  const value = getOf(a) ? literal(b) : literal(a);
  return property && value !== null ? { property, value } : null;
}

/**
 * The `style_config` classification metadata GeoLens's builder reads, from the
 * GeoLibre style mode. The colors themselves travel in the paint.
 */
function classificationConfig(
  style: LayerStyle,
  losses: GeoLensPublishLoss[],
): Record<string, unknown> | null {
  const mode = styleValue(style, "vectorStyleMode");
  const property = styleValue(style, "vectorStyleProperty").trim();
  if (mode === "categorized" && property) {
    const categories = mergeCategorizedStops(
      styleValue(style, "vectorStyleStops").filter((stop) => /^#[0-9a-f]{6}$/i.test(stop.color)),
    ).map((stop) => ({
      value: String(stop.value).trim(),
      color: stop.color,
      label: stop.label?.trim() || String(stop.value).trim(),
    }));
    return categories.length
      ? { mode: "categorical", column: property, ramp: "custom", categories }
      : null;
  }
  if (mode === "graduated" && property) {
    const stops = graduatedStops(style);
    if (stops.length < 2) return null;
    return {
      mode: "graduated",
      column: property,
      method: "manual",
      ramp: "custom",
      classCount: stops.length,
      breaks: stops.slice(1).map((stop) => stop.value),
      colors: stops.map((stop) => stop.color),
    };
  }
  if (mode === "rule-based") {
    const { rules } = effectiveVectorRules(style);
    const parsed = rules.map((rule) => ({ rule, eq: equalityRule(rule.filter) }));
    const property0 = parsed[0]?.eq?.property;
    const simple =
      parsed.length > 0 &&
      parsed.every(
        ({ rule, eq }) =>
          eq !== null &&
          eq.property === property0 &&
          rule.minZoom === undefined &&
          rule.maxZoom === undefined &&
          rule.strokeColor === undefined &&
          rule.strokeWidth === undefined &&
          rule.fillOpacity === undefined &&
          rule.circleRadius === undefined,
      );
    if (simple && property0) {
      return {
        mode: "categorical",
        column: property0,
        ramp: "custom",
        categories: parsed.map(({ rule, eq }) => ({
          value: eq!.value,
          color: rule.color,
          label: rule.label || eq!.value,
        })),
      };
    }
    if (rules.length > 0) {
      losses.push({
        kind: "rule_style",
        detail:
          "rules are published as a color expression; GeoLens shows them as a custom " +
          "style, without per-rule zoom ranges or symbol overrides",
      });
    }
  }
  return null;
}

/** GeoLibre label settings → GeoLens `label_config`. */
function labelConfig(
  style: LayerStyle,
  kind: GeometryKind,
  losses: GeoLensPublishLoss[],
): Record<string, unknown> | null {
  const labels = styleValue(style, "labels");
  if (!labels?.enabled) return null;
  const field = labels.field?.trim();
  if (!field) {
    if (labels.expression?.trim()) {
      losses.push({
        kind: "label_style",
        detail: "labels built from an expression are not published (GeoLens labels name a field)",
      });
    }
    return null;
  }
  const config: Record<string, unknown> = {
    column: field,
    fontSize: labels.size,
    textColor: labels.color,
    haloColor: labels.haloColor,
    haloWidth: labels.haloWidth,
    allowOverlap: labels.allowOverlap,
  };
  if (labels.minZoom > 0) config.minZoom = labels.minZoom;
  if (labels.maxZoom < 24) config.maxZoom = labels.maxZoom;
  if (labels.placement === "line" && kind !== "point") {
    config.placement = "line";
  } else {
    if (labels.anchor && labels.anchor !== "center") config.textAnchor = labels.anchor;
    if (labels.offsetX || labels.offsetY) config.textOffset = [labels.offsetX, labels.offsetY];
  }
  const dropped: string[] = [];
  if (labels.expression?.trim()) dropped.push("text expression (the field is used)");
  if (labels.rotation) dropped.push("rotation");
  if (labels.transform && labels.transform !== "none") dropped.push("letter case");
  if (labels.numberFormatEnabled) dropped.push("number format");
  if (labels.dedupe && labels.dedupe !== "off") dropped.push("duplicate handling");
  if (labels.lineGap) dropped.push("line gap");
  for (const [key, name] of [
    ["sizeExpression", "data-defined size"],
    ["colorExpression", "data-defined color"],
    ["opacityExpression", "data-defined opacity"],
    ["visibilityExpression", "data-defined visibility"],
    ["priorityExpression", "priority"],
  ] as const) {
    if (labels[key]?.trim()) dropped.push(name);
  }
  if (dropped.length) losses.push({ kind: "label_style", detail: `label ${dropped.join(", ")}` });
  return config;
}

/** GeoLibre popup settings → GeoLens `popup_config`, or undefined for its default. */
function popupConfig(layer: GeoLibreLayer): Record<string, unknown> | undefined {
  const popup = layer.popup;
  if (!popup) return undefined;
  const hidden = (field: string) => layer.fieldVisibility?.[field] !== undefined;
  const visible = (popup.fields ?? []).map((f) => f.field).filter((f) => f && !hidden(f));
  const title = popup.titleField?.trim();
  return {
    enabled: popup.click !== false,
    expression: title && !hidden(title) ? `{${title}}` : null,
    visible_fields: visible.length ? visible : null,
  };
}

/** Style properties GeoLens has no counterpart for, as one loss line. */
function symbolLosses(style: LayerStyle, kind: GeometryKind, losses: GeoLensPublishLoss[]): void {
  const dropped: string[] = [];
  if (kind === "polygon") {
    if (style.fillPattern && style.fillPattern !== "none") dropped.push("fill pattern");
    if (style.extrusionEnabled) dropped.push("3D extrusion");
    if (style.invertedFillEnabled) dropped.push("inverted fill");
  }
  if (kind === "point") {
    if (style.markerEnabled) dropped.push("marker symbol (drawn as a circle)");
  }
  if (
    kind === "line" &&
    style.lineDecoration &&
    !["none", "arrow"].includes(style.lineDecoration)
  ) {
    dropped.push(`${style.lineDecoration} line decoration`);
  }
  if (style.diagramType && style.diagramType !== "none") dropped.push("diagrams");
  if (style.geometryGenerator && style.geometryGenerator !== "none") {
    dropped.push("geometry generator");
  }
  if (style.elevation3dEnabled) dropped.push("3D elevation");
  if (style.blendMode && style.blendMode !== "normal") dropped.push("blend mode");
  if (dropped.length) losses.push({ kind: "symbol_style", detail: dropped.join(", ") });
}

/** The layer's fields marked excluded: they never leave the project. */
export function excludedFields(layer: GeoLibreLayer): Set<string> {
  const excluded = new Set(
    Object.entries(layer.fieldVisibility ?? {})
      .filter(([, visibility]) => visibility === "excluded")
      .map(([field]) => field),
  );
  // A virtual field computed from an excluded one (a banded salary, say) is
  // stored as a plain property, so it would carry the excluded data out
  // under another name. Drop it too; repeat for virtual fields built on those.
  const virtual = (layer.virtualFields ?? []).filter((f) => f.enabled !== false);
  for (let changed = excluded.size > 0; changed;) {
    changed = false;
    for (const field of virtual) {
      const name = field.addedField ?? field.name;
      if (!name || excluded.has(name)) continue;
      if ([...excluded].some((source) => mentionsField(field.expression, source))) {
        excluded.add(name);
        changed = true;
      }
    }
  }
  return excluded;
}

/** Whether an expression's text names a field (as a whole word or quoted). */
function mentionsField(expression: string, field: string): boolean {
  if (!expression || !field) return false;
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(expression);
}

/** Field names an expression reads through `get` or `has`. */
function expressionFields(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (!Array.isArray(value)) return out;
  if ((value[0] === "get" || value[0] === "has") && typeof value[1] === "string") {
    out.add(value[1]);
  }
  for (const item of value) expressionFields(item, out);
  return out;
}

function referencesAny(value: unknown, fields: ReadonlySet<string>): boolean {
  for (const field of expressionFields(value)) if (fields.has(field)) return true;
  return false;
}

/**
 * The layer with every style setting and filter that reads an excluded field
 * turned off, so neither the field's name in a class nor its values (category
 * values, class breaks, filter literals) reach GeoLens. Each change is a loss.
 */
function withoutExcludedFields(
  layer: GeoLibreLayer,
  excluded: ReadonlySet<string>,
  losses: GeoLensPublishLoss[],
): GeoLibreLayer {
  if (excluded.size === 0) return layer;
  const style: LayerStyle = { ...layer.style };
  const dropped: string[] = [];
  const mode = styleValue(style, "vectorStyleMode");
  const classified =
    ((mode === "categorized" || mode === "graduated") &&
      excluded.has(styleValue(style, "vectorStyleProperty").trim())) ||
    (mode === "rule-based" &&
      effectiveVectorRules(style).rules.some((rule) => referencesAny(rule.filter, excluded))) ||
    (mode === "expression" &&
      referencesAny(parseJsonExpressionSafe(styleValue(style, "vectorStyleExpression")), excluded));
  if (classified) {
    style.vectorStyleMode = "single";
    dropped.push("color classes");
  }
  if (
    styleValue(style, "proportionalSizeEnabled") &&
    excluded.has(styleValue(style, "proportionalSizeProperty").trim())
  ) {
    style.proportionalSizeEnabled = false;
    dropped.push("proportional size");
  }
  if (excluded.has(styleValue(style, "heatmapWeightProperty").trim())) {
    style.heatmapWeightProperty = "";
    dropped.push("heatmap weight");
  }
  const labels = styleValue(style, "labels");
  if (labels?.enabled && excluded.has(labels.field?.trim())) {
    style.labels = { ...labels, enabled: false };
    dropped.push("labels");
  }
  let next: GeoLibreLayer = { ...layer, style };
  if (referencesAny(compileLayerFilters(layer), excluded)) {
    next = {
      ...next,
      filterExpression: undefined,
      quickFilters: undefined,
      levelFilter: undefined,
    };
    dropped.push("filter");
  }
  if (dropped.length) {
    losses.push({
      kind: "excluded_field",
      detail: `${dropped.join(", ")} read an excluded field, so ${dropped.length === 1 ? "it is" : "they are"} left out`,
    });
  }
  return next;
}

function parseJsonExpressionSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

interface ConvertedStyle {
  mapLayer: Omit<GeoLensManifestMapLayer, "dataset_key" | "dataset_id" | "key">;
  losses: GeoLensPublishLoss[];
}

/**
 * Convert a vector layer's style into GeoLens map-layer fields.
 *
 * @param layer - The GeoLibre layer.
 * @param kind - The geometry family GeoLens will draw.
 * @param collection - The layer's features, when it has them (heatmap weights
 *   are scaled by the field maximum, as GeoLibre draws them).
 */
export function convertVectorStyle(
  original: GeoLibreLayer,
  kind: GeometryKind,
  collection: FeatureCollection | null,
  options: { mixed?: boolean } = {},
): ConvertedStyle {
  // Compiling a style walks the layer's features, and the open publish
  // section replans on every layer change; a layer object is replaced, never
  // mutated, when it changes, so its conversion can be reused until then.
  const cacheKey = `${kind}|${options.mixed === true}|${collection === null ? "none" : collection === original.geojson ? "own" : "other"}`;
  let perLayer = conversionCache.get(original);
  const cached = perLayer?.get(cacheKey);
  if (cached && cached.collection === collection) return cached.result;
  const result = convertVectorStyleUncached(original, kind, collection, options);
  if (!perLayer) conversionCache.set(original, (perLayer = new Map()));
  perLayer.set(cacheKey, { collection, result });
  return result;
}

const conversionCache = new WeakMap<
  GeoLibreLayer,
  Map<string, { collection: FeatureCollection | null; result: ConvertedStyle }>
>();

function convertVectorStyleUncached(
  original: GeoLibreLayer,
  kind: GeometryKind,
  collection: FeatureCollection | null,
  options: { mixed?: boolean },
): ConvertedStyle {
  const losses: GeoLensPublishLoss[] = [];
  const excluded = excludedFields(original);
  // Everything below reads the layer with excluded-field styling turned off.
  const layer = withoutExcludedFields(original, excluded, losses);
  const style = layer.style;
  // Opacity and visibility travel as GeoLens's own layer fields, and GeoLens
  // has no extrusion here, so compile the flat 2D paint at full opacity.
  const compiled = buildMapboxStyle(
    {
      ...layer,
      opacity: 1,
      visible: true,
      style: { ...style, extrusionEnabled: false },
    },
    collection,
  ).style.layers as { type: string; paint?: unknown }[];
  const paintOf = (type: string) => cleanPaint(compiled.find((l) => l.type === type)?.paint);

  // GeoLibre draws heatmaps and clusters only for point-only layers, and so
  // does the compiled style; a mixed layer falls back to plain circles.
  // Without features to inspect (a tile layer) the compiler can't know the
  // layer is point-only either, so it emits circles.
  const pointOnly = kind === "point" && !options.mixed && collection !== null;
  const chosenRenderer = styleValue(style, "pointRenderer");
  const renderer = pointOnly ? chosenRenderer : "single";
  if (kind === "point" && !pointOnly && chosenRenderer !== "single") {
    losses.push({
      kind: "symbol_style",
      detail: `${chosenRenderer} rendering needs a point-only layer with its features loaded; points are drawn as circles`,
    });
  }
  let paint: Record<string, unknown>;
  let config = classificationConfig(style, losses);

  if (kind === "point" && renderer === "heatmap") {
    paint = paintOf("heatmap");
    const weight = styleValue(style, "heatmapWeightProperty").trim();
    config = mergeStyleConfig(null, {
      render_mode: "heatmap",
      ...(weight ? { builder: { heatmap_weight_column: weight } } : {}),
    });
  } else if (kind === "point") {
    paint = paintOf("circle");
    if (renderer === "cluster") {
      config = mergeStyleConfig(config, {
        render_mode: "cluster",
        builder: {
          cluster_radius: styleValue(style, "clusterRadius"),
          cluster_max_zoom: styleValue(style, "clusterMaxZoom"),
          cluster_color: styleValue(style, "fillColor"),
        },
      });
    }
  } else if (kind === "line") {
    paint = paintOf("line");
    if (style.lineDecoration === "arrow") {
      config = mergeStyleConfig(config, {
        render_mode: "arrow",
        builder: {
          arrow_color: styleValue(style, "lineDecorationColor"),
          arrow_size: styleValue(style, "lineDecorationSize"),
          arrow_spacing: styleValue(style, "lineDecorationSpacing"),
        },
      });
    }
  } else {
    paint = paintOf("fill");
    // GeoLens draws a polygon's outline from its builder settings.
    const outline = paintOf("line");
    const color = outline["line-color"];
    const width = outline["line-width"];
    if (typeof width !== "number") {
      losses.push({
        kind: "symbol_style",
        detail:
          styleValue(style, "strokeWidthUnit") === "meters"
            ? "the outline width in meters is published as a fixed pixel width"
            : "a data-driven outline width is published as a fixed width",
      });
    }
    config = mergeStyleConfig(config, {
      builder: {
        outline_color: typeof color === "string" ? color : styleValue(style, "strokeColor"),
        outline_width: typeof width === "number" ? width : styleValue(style, "strokeWidth"),
      },
    });
  }
  symbolLosses(style, kind, losses);

  if (styleValue(style, "proportionalSizeEnabled") && kind === "point") {
    const property = styleValue(style, "proportionalSizeProperty").trim();
    if (property) config = mergeStyleConfig(config, { sizeLabel: property });
  }

  const filters = [compileLayerFilters(layer), ruleBasedVisibilityFilter(style)].filter(
    (f): f is unknown[] => f !== null,
  );
  const minZoom = styleValue(style, "minZoom");
  const maxZoom = styleValue(style, "maxZoom");
  const labels = labelConfig(style, kind, losses);
  const popup = popupConfig(layer);
  if (excluded.size > 0) {
    // Anything the sanitizing above could not rewrite (a simplestyle or
    // extrusion expression, say) is dropped rather than sent: a field marked
    // excluded never leaves the project, not even as a style's class values.
    const dropped = Object.keys(paint).filter((key) => referencesAny(paint[key], excluded));
    for (const key of dropped) delete paint[key];
    if (dropped.length) {
      losses.push({
        kind: "excluded_field",
        detail: `styling that reads an excluded field is left out (${dropped.join(", ")})`,
      });
    }
  }

  return {
    mapLayer: {
      display_name: layer.name.slice(0, MAX_DISPLAY_NAME),
      visible: layer.visible,
      opacity: clamp01(layer.opacity),
      ...(minZoom > 0 ? { min_zoom: Math.min(24, minZoom) } : {}),
      ...(maxZoom < 24 ? { max_zoom: Math.max(0, maxZoom) } : {}),
      paint,
      ...(filters.length
        ? { filter: filters.length === 1 ? filters[0] : ["all", ...filters] }
        : {}),
      ...(config ? { style_config: config } : {}),
      ...(labels ? { label_config: labels } : {}),
      ...(popup ? { popup_config: popup } : {}),
      show_in_legend: true,
    },
    losses,
  };
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
}

/** A COG's GeoLibre render state → GeoLens raster builder settings. */
function rasterStyle(layer: GeoLibreLayer): ConvertedStyle {
  const losses: GeoLensPublishLoss[] = [];
  const state = isRecord(layer.metadata.rasterState) ? layer.metadata.rasterState : {};
  const builder: Record<string, unknown> = {};
  const dropped: string[] = [];
  if (state.mode === "single" || state.mode === undefined) {
    const colormap = state.colormap;
    if (typeof colormap === "string" && colormap && colormap !== "palette") {
      builder.colormap = colormap.toLowerCase();
    }
    const bands = Array.isArray(state.bands) ? state.bands : [1];
    if (bands.length && bands[0] !== 1) dropped.push(`band ${String(bands[0])}`);
  } else if (state.mode === "rgb") {
    const bands = Array.isArray(state.bands) ? state.bands.join(",") : "1,2,3";
    if (bands !== "1,2,3") dropped.push(`band combination ${bands}`);
  }
  for (const key of ["rescale", "min", "max", "vmin", "vmax"]) {
    if (state[key] !== undefined && state[key] !== null) {
      dropped.push("value range");
      break;
    }
  }
  if (dropped.length) losses.push({ kind: "raster_style", detail: dropped.join(", ") });
  return {
    mapLayer: {
      display_name: layer.name.slice(0, MAX_DISPLAY_NAME),
      visible: layer.visible,
      opacity: clamp01(layer.opacity),
      ...(Object.keys(builder).length ? { style_config: { builder } } : {}),
      show_in_legend: true,
    },
    losses,
  };
}

/** Group chain of a layer, outermost first (cycles cut). */
function groupChain(
  groupId: string | undefined,
  groups: ReadonlyMap<string, LayerGroup>,
): LayerGroup[] {
  const chain: LayerGroup[] = [];
  const seen = new Set<string>();
  let id = groupId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const group = groups.get(id);
    if (!group) break;
    chain.unshift(group);
    id = group.parentId;
  }
  return chain;
}

/**
 * Apply a layer's groups: GeoLens has one level of folders, so the outermost
 * group becomes the folder and deeper groups fold into it. Group visibility
 * and opacity multiply into the layer, as GeoLibre draws it.
 */
function applyGroups(
  mapLayer: Omit<GeoLensManifestMapLayer, "dataset_key" | "dataset_id">,
  chain: LayerGroup[],
  losses: GeoLensPublishLoss[],
): void {
  if (chain.length === 0) return;
  const folder = chain[0];
  mapLayer.visible = mapLayer.visible && chain.every((g) => g.visible);
  mapLayer.opacity =
    Math.round(chain.reduce((acc, g) => acc * clamp01(g.opacity), mapLayer.opacity) * 1000) / 1000;
  mapLayer.style_config = mergeStyleConfig(mapLayer.style_config ?? null, {
    builder: {
      folder_group_id: folder.id.slice(0, MAX_FOLDER_ID),
      folder_group_name: folder.name.slice(0, MAX_DISPLAY_NAME) || "Group",
    },
  })!;
  if (chain.length > 1) {
    losses.push({
      kind: "nested_group",
      detail: `group "${chain[chain.length - 1].name}" is folded into folder "${folder.name}"`,
    });
  }
}

/** The server basemap id closest to the project's basemap, or null. */
export function matchBasemap(
  basemapStyleUrl: string,
  basemapVisible: boolean,
  serverBasemaps: readonly { id: string }[],
): { id: string | null; loss: GeoLensPublishLoss | null } {
  if (!basemapStyleUrl) return { id: null, loss: null };
  if (!basemapVisible) {
    // GeoLens maps always draw a basemap; a manifest can't turn it off.
    return {
      id: null,
      loss: {
        kind: "basemap",
        detail:
          "the project's basemap is hidden, but GeoLens maps always show one; the map uses the server's default",
      },
    };
  }
  const ids = new Set(serverBasemaps.map((b) => b.id));
  // Only exact counterparts, judged on the parsed host and path: a basemap
  // that merely sounds similar (another provider's dark style), or a URL that
  // only mentions OpenFreeMap in its query, is reported, not swapped.
  let host = "";
  let path = "";
  try {
    const parsed = new URL(basemapStyleUrl);
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname.toLowerCase();
  } catch {
    // Not a URL: nothing matches.
  }
  const openFreeMap =
    host === "tiles.openfreemap.org" ? /^\/styles\/([a-z0-9-]+)\/?$/.exec(path)?.[1] : undefined;
  const candidates = [
    ...(openFreeMap ? [`openfreemap-${openFreeMap}`] : []),
    ...(/(^|\.)openstreetmap\.(org|fr)$/.test(host) ? ["openstreetmap"] : []),
  ];
  const id = candidates.find((candidate) => ids.has(candidate)) ?? null;
  return {
    id,
    loss: id
      ? null
      : {
          kind: "basemap",
          detail: "the project's basemap isn't offered by this server; the map uses its default",
        },
  };
}

/**
 * The project's features as an upload, without the fields marked excluded
 * (they never leave the project) and GeoLibre's internal properties.
 */
export function geoJsonForUpload(layer: GeoLibreLayer): FeatureCollection {
  const collection = layer.geojson!;
  const excluded = excludedFields(layer);
  return {
    type: "FeatureCollection",
    features: collection.features
      .filter((feature) => feature?.geometry)
      .map((feature): Feature => {
        const properties: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(feature.properties ?? {})) {
          if (excluded.has(key) || isInternalProperty(key)) continue;
          properties[key] = value;
        }
        return { type: "Feature", geometry: feature.geometry, properties };
      }),
  };
}

function hasFeatures(layer: GeoLibreLayer): boolean {
  return !!layer.geojson?.features?.some((feature) => feature?.geometry);
}

function dominantKind(counts: Record<GeometryKind, number>): GeometryKind | null {
  const kinds = (Object.keys(counts) as GeometryKind[]).filter((k) => counts[k] > 0);
  if (kinds.length === 0) return null;
  return kinds.sort((a, b) => counts[b] - counts[a])[0];
}

const KIND_NAMES: Record<GeometryKind, string> = {
  point: "point",
  line: "line",
  polygon: "polygon",
};

/**
 * Plan a publish: classify every layer, convert what can be converted and
 * assign keys. Pure; the result also feeds the dialog's layer list.
 */
export function planGeoLensPublish(input: GeoLensPublishInput): GeoLensPublishPlan {
  const newKey = input.newKey ?? randomGeoLensKey;
  const serverUrl = normalizeBaseUrl(input.serverUrl);
  // Keys belong to the server that issued them.
  const sameServer = input.state.serverUrl === serverUrl;
  const savedLayerKeys = sameServer ? input.state.layerKeys : {};
  const mapKey = (sameServer && input.state.mapKey) || newKey("geolibre-map");
  const groups = new Map(input.layerGroups.map((g) => [g.id, g]));
  const takenLayerKeys = new Set<string>();
  // A layer left out once stays out, whichever server comes next.
  const unchecked = new Set(input.state.uncheckedLayers);
  const usedDatasetKeys = new Set<string>();

  const entries: GeoLensPublishEntry[] = [];
  // GeoLens lists a map's layers top first; the store holds them bottom first.
  for (const layer of [...input.layers].reverse()) {
    const losses: GeoLensPublishLoss[] = [];
    const base = { layerId: layer.id, name: layer.name };
    const chosen = input.choices?.get(layer.id) ?? (unchecked.has(layer.id) ? false : undefined);
    const chain = groupChain(layer.groupId, groups);
    const hidden = !layer.visible || chain.some((group) => !group.visible);
    const datasetKeyFor = (): string => {
      const saved = savedLayerKeys[layer.id];
      const key =
        saved && KEY_RE.test(saved) && !usedDatasetKeys.has(saved) ? saved : newKey("geolibre");
      usedDatasetKeys.add(key);
      return key;
    };
    const finish = (
      source: GeoLensPublishSource,
      converted: ConvertedStyle,
      datasetKey: string | null,
    ): void => {
      const mapLayer = { key: mapLayerKey(layer.id, takenLayerKeys), ...converted.mapLayer };
      losses.push(...converted.losses);
      applyGroups(mapLayer, chain, losses);
      // The saved keys cover uploads only. A layer that references a dataset on
      // this server has none, so any earlier map may already show it.
      const publishedBefore =
        source.kind === "dataset"
          ? sameServer && input.state.mapKey !== null
          : Object.hasOwn(savedLayerKeys, layer.id);
      entries.push({
        ...base,
        selected: chosen ?? publishesByDefault({ hidden, publishedBefore }),
        hidden,
        publishedBefore,
        status: losses.length ? "lossy" : "publishable",
        losses,
        source,
        datasetKey,
        mapLayer,
      });
    };
    const skip = (status: "unsupported" | "external", loss: GeoLensPublishLoss): void => {
      entries.push({
        ...base,
        selected: chosen ?? true,
        hidden,
        publishedBefore: false,
        status,
        losses: [loss],
        source: null,
        datasetKey: null,
        mapLayer: null,
      });
    };

    // One pass over the features per layer and plan.
    const counts = hasFeatures(layer) ? geometryCounts(layer.geojson!) : null;

    // A layer that came from this server references its dataset, no upload.
    const originServer = layer.metadata.geolensBaseUrl;
    const originDataset = layer.metadata.geolensDatasetId;
    if (
      typeof originServer === "string" &&
      normalizeBaseUrl(originServer) === serverUrl &&
      typeof originDataset === "string" &&
      originDataset
    ) {
      const isRaster = layer.metadata.sourceKind === "geolens-raster-tiles";
      const declared = layer.metadata.geometryType;
      const kind: GeometryKind | null = counts
        ? dominantKind(counts)
        : declared === "point" || declared === "line" || declared === "polygon"
          ? declared
          : null;
      const mixed = counts ? Object.values(counts).filter((n) => n > 0).length > 1 : false;
      let converted = isRaster
        ? rasterStyle(layer)
        : convertVectorStyle(layer, kind ?? "polygon", layer.geojson ?? null, { mixed });
      if (!isRaster && kind === null) {
        // Without features or a declared geometry type, any paint would be a
        // guess (fill paint draws nothing on points); GeoLens styles it itself.
        const {
          paint: _paint,
          style_config: _config,
          label_config: _labels,
          ...rest
        } = converted.mapLayer;
        converted = {
          mapLayer: rest,
          losses: [
            {
              kind: "symbol_style",
              detail: "the layer's geometry type is unknown, so GeoLens applies its default style",
            },
          ],
        };
      }
      // A GeoJSON copy of the dataset may be a subset (one view) or carry
      // unsaved edits; the map shows the dataset as it is on the server.
      if (layer.metadata.geolensBbox) {
        losses.push({
          kind: "server_dataset",
          detail:
            "only the features in one view were loaded; the map shows the whole GeoLens dataset",
        });
      }
      if (excludedFields(layer).size > 0) {
        losses.push({
          kind: "excluded_field",
          detail:
            "fields marked excluded are still in the GeoLens dataset; nothing is uploaded, so they aren't removed from it",
        });
      }
      if (input.hasPendingEdits?.(layer)) {
        losses.push({
          kind: "server_dataset",
          detail: "unsaved edits are not published; save them to GeoLens first",
        });
      }
      finish({ kind: "dataset", datasetId: originDataset }, converted, null);
      continue;
    }

    const kind = counts ? dominantKind(counts) : null;
    if (counts && kind) {
      const collection = layer.geojson!;
      const present = (Object.keys(counts) as GeometryKind[]).filter((k) => counts[k] > 0);
      if (present.length > 1) {
        losses.push({
          kind: "mixed_geometry",
          detail: `mixed ${present.map((k) => KIND_NAMES[k]).join("/")} features; only the ${KIND_NAMES[kind]} styling is published`,
        });
      }
      const computed: string[] = [];
      if (layer.joins?.some((j) => j.enabled !== false)) computed.push("joined fields");
      if (layer.virtualFields?.some((f) => f.enabled !== false)) computed.push("virtual fields");
      if (computed.length) {
        losses.push({
          kind: "computed_fields",
          detail: `${computed.join(" and ")} are uploaded as their current values`,
        });
      }
      finish(
        { kind: "upload" },
        convertVectorStyle(layer, kind, collection, { mixed: present.length > 1 }),
        datasetKeyFor(),
      );
      continue;
    }

    if (layer.type === "cog") {
      const url = isRecord(layer.source) ? layer.source.url : undefined;
      if (isHttpUrl(url) && layer.metadata.rasterSource !== "file" && urlCarriesCredentials(url)) {
        // GeoLens stores the URL as the dataset's source, readable by anyone
        // who can see the dataset.
        skip("unsupported", {
          kind: "unsupported_layer",
          detail:
            "the COG URL carries credentials (a user name, token or signature), which GeoLens would store and show",
        });
      } else if (isHttpUrl(url) && layer.metadata.rasterSource !== "file") {
        finish({ kind: "url", url }, rasterStyle(layer), datasetKeyFor());
      } else {
        skip("unsupported", {
          kind: "local_raster",
          detail: "a local raster can't be fetched by the server; add it from an http(s) URL",
        });
      }
      continue;
    }

    if (EXTERNAL_TYPES.has(layer.type)) {
      skip("external", {
        kind: "external_layer",
        detail: `${layer.type} layers read tiles or a service GeoLens doesn't host`,
      });
      continue;
    }
    if (UNSUPPORTED_TYPES.has(layer.type)) {
      skip("unsupported", {
        kind: "unsupported_layer",
        detail: `GeoLens maps can't show ${layer.type} layers`,
      });
      continue;
    }
    skip("unsupported", {
      kind: "no_features",
      detail: "the layer has no features loaded in the project to upload",
    });
  }

  const basemap = matchBasemap(input.basemapStyleUrl, input.basemapVisible, input.serverBasemaps);
  const view = input.mapView;
  const center: [number, number] = [
    Math.min(180, Math.max(-180, view.center[0])),
    Math.min(90, Math.max(-90, view.center[1])),
  ];
  return {
    serverUrl,
    mapKey,
    entries,
    view: {
      center,
      zoom: Math.min(24, Math.max(0, view.zoom)),
      bearing: (((((view.bearing ?? 0) + 180) % 360) + 360) % 360) - 180,
      pitch: Math.min(85, Math.max(0, view.pitch ?? 0)),
    },
    basemapStyle: basemap.id,
    mapLosses: basemap.loss ? [basemap.loss] : [],
    previous: sameServer ? input.state : null,
  };
}

/** Entries that publish a layer. */
export function publishedEntries(plan: GeoLensPublishPlan): GeoLensPublishEntry[] {
  return plan.entries.filter((entry) => entry.selected && entry.mapLayer !== null);
}

/** Layers left out of the publish by choice or by default, as saved in the project. */
function uncheckedLayers(plan: GeoLensPublishPlan): Pick<GeoLensProjectState, "uncheckedLayers"> {
  const ids = plan.entries.filter((entry) => !entry.selected).map((entry) => entry.layerId);
  return ids.length ? { uncheckedLayers: ids } : {};
}

const SKIPPED_REASONS: Partial<Record<GeoLensLossKind, string>> = {
  external_layer: "drawn from tiles or a service GeoLens doesn't host",
  unsupported_layer: "a type or an address GeoLens can't use",
  local_raster: "a raster file on this computer",
  no_features: "no features loaded in the project",
};

/**
 * The loss report written at the top of the map's notes. Layers GeoLens can't
 * hold are counted by reason, without their names. Layers the user left out
 * aren't mentioned.
 */
export function lossReport(
  plan: GeoLensPublishPlan,
  extra: GeoLensLossItem[] = [],
): { items: GeoLensLossItem[]; summary: Record<string, number> } {
  const skipped = new Map<GeoLensLossKind, number>();
  for (const entry of plan.entries) {
    if (!entry.selected || entry.mapLayer) continue;
    for (const { kind } of entry.losses) skipped.set(kind, (skipped.get(kind) ?? 0) + 1);
  }
  const items: GeoLensLossItem[] = [
    ...plan.mapLosses.map((loss) => ({ path: "map", kind: loss.kind, detail: loss.detail })),
    ...[...skipped].map(([kind, count]) => ({
      path: "layers",
      kind,
      detail: `${count} not published: ${SKIPPED_REASONS[kind] ?? "not supported"}`,
    })),
    ...publishedEntries(plan).flatMap((entry) =>
      entry.losses.map((loss) => ({
        path: `layers/${entry.name}`,
        kind: loss.kind,
        detail: loss.detail,
      })),
    ),
    ...extra,
  ];
  const summary: Record<string, number> = {};
  for (const item of items) summary[item.kind] = (summary[item.kind] ?? 0) + 1;
  for (const [kind, count] of skipped) summary[kind] += count - 1;
  return { items, summary };
}

/** A visibility level GeoLens accepts on a published dataset or map. */
export type GeoLensPublishVisibility = "private" | "internal" | "public";

export interface GeoLensManifestOptions {
  mapName: string;
  /**
   * Visibility for the datasets and the map. Omitted, GeoLens keeps the
   * current level of what exists and creates new ones private.
   */
  visibility?: GeoLensPublishVisibility;
  /**
   * Ids of the only groups to share the datasets and the map with. Omitted,
   * GeoLens keeps the current groups of what exists and gives new items none.
   */
  groups?: readonly string[];
  /** The map's description. Omitted, GeoLens keeps the one the map has. */
  description?: string;
  /** Tags to add to each dataset sent with its data. GeoLens removes none. */
  tags?: readonly string[];
  /** Publication intent, from the server's `status_order`. */
  intent: string;
  dryRun: boolean;
  /** Source per dataset key. */
  sources: Record<string, GeoLensManifestSource>;
  /** Only these layers go in the map (all published entries when omitted). */
  layerIds?: ReadonlySet<string>;
  /** Extra loss-report lines (layers that failed to upload). */
  extraLosses?: GeoLensLossItem[];
  /** Leave the datasets out (the second send, once their jobs finish). */
  mapOnly?: boolean;
  /**
   * Dataset keys that already exist on the server: their layers go in the map
   * by key even without a source in this request (an unchanged or failed
   * re-upload must not drop the layer from the map).
   */
  referenceKeys?: ReadonlySet<string>;
  clientVersion: string;
}

const MAX_DATASET_TITLE = 500;

/** The title a layer's dataset is sent with, which GeoLens quotes in its messages. */
export function geoLensDatasetTitle(layerName: string): string {
  return layerName.slice(0, MAX_DATASET_TITLE) || "Layer";
}

/** Assemble the manifest request for a plan. */
export function buildGeoLensManifest(
  plan: GeoLensPublishPlan,
  options: GeoLensManifestOptions,
): GeoLensManifestRequest {
  const included = publishedEntries(plan).filter(
    (entry) =>
      (!options.layerIds || options.layerIds.has(entry.layerId)) &&
      (entry.source?.kind === "dataset" ||
        (entry.datasetKey !== null &&
          (options.sources[entry.datasetKey] !== undefined ||
            options.referenceKeys?.has(entry.datasetKey) === true))),
  );
  const datasets: GeoLensManifestDataset[] = options.mapOnly
    ? []
    : included.flatMap((entry) =>
        entry.datasetKey &&
        entry.source?.kind !== "dataset" &&
        options.sources[entry.datasetKey] !== undefined
          ? [
              {
                key: entry.datasetKey,
                title: geoLensDatasetTitle(entry.name),
                sources: [options.sources[entry.datasetKey]] as [GeoLensManifestSource],
                publication: { intent: options.intent },
                ...(options.visibility ? { visibility: options.visibility } : {}),
                ...(options.groups ? { groups: [...options.groups] } : {}),
                ...(options.tags?.length ? { metadata: { tags: [...options.tags] } } : {}),
              },
            ]
          : [],
      );
  const layers: GeoLensManifestMapLayer[] = included.map((entry) => ({
    ...entry.mapLayer!,
    ...(entry.source?.kind === "dataset"
      ? { dataset_id: entry.source.datasetId }
      : { dataset_key: entry.datasetKey! }),
  }));
  const name = options.mapName.trim().slice(0, 255) || "GeoLibre map";
  return {
    manifest_version: GEOLENS_MANIFEST_VERSION,
    dry_run: options.dryRun,
    client: { id: "geolibre", version: options.clientVersion, app: "GeoLibre" },
    catalog: { title: name.slice(0, 500) },
    datasets,
    // Where the server limits public visibility, share with the organization
    // (warning A020) rather than failing the publish.
    ...(options.visibility === "public" ? { public_fallback: "internal" as const } : {}),
    // A map needs at least one layer; with none there is only datasets to send.
    ...(layers.length
      ? {
          maps: [
            {
              key: plan.mapKey,
              name,
              ...(options.description ? { description: options.description } : {}),
              view: plan.view,
              ...(plan.basemapStyle ? { basemap_style: plan.basemapStyle } : {}),
              ...(options.visibility ? { visibility: options.visibility } : {}),
              ...(options.groups ? { groups: [...options.groups] } : {}),
              loss_report: lossReport(plan, options.extraLosses),
              layers,
            },
          ],
        }
      : {}),
  };
}

/** The intent to publish with: the last workflow status, or draft when metadata is required. */
export function publicationIntent(
  statusOrder: readonly string[],
  requireMetadata: boolean,
): string {
  if (statusOrder.length === 0) return "published";
  return requireMetadata ? statusOrder[0] : statusOrder[statusOrder.length - 1];
}

// ---------------------------------------------------------------------------
// Running a publish.
// ---------------------------------------------------------------------------

/** Progress the publish reports while it runs. */
export type GeoLensPublishProgress =
  | { phase: "upload"; done: number; total: number }
  | { phase: "apply" }
  | { phase: "process"; done: number; total: number }
  | { phase: "map" };

/** A warning the server gave about one layer, or about the map (`layerId` null). */
export interface GeoLensPublishWarning {
  code: string;
  layerId: string | null;
  /** The layer's name, or null for the map. */
  name: string | null;
  message: string;
  fix: string | null;
}

/**
 * Identifies a warning when it is accepted. The text is part of it because one
 * code covers several cases, such as which people can't see a layer. Publish
 * keys are left out: a project that was never published gets new ones on every
 * attempt.
 */
export function publishWarningId(
  warning: Pick<GeoLensPublishWarning, "code" | "layerId" | "message">,
): string {
  return JSON.stringify([warning.code, warning.layerId, warning.message]);
}

export interface GeoLensPublishResult {
  dryRun: boolean;
  /**
   * Where a publish stopped for warnings nobody accepted: before anything was
   * published, or after the datasets but before the map. Null when it ran on.
   */
  stopped: "before-publish" | "before-map" | null;
  /** The warnings that stopped a publish, or a dry run's unless it refused everything. */
  warnings: GeoLensPublishWarning[];
  datasets: GeoLensManifestDatasetResult[];
  map: GeoLensManifestMapResult | null;
  /** Layers that failed to upload or ingest, by layer id, with the reason. */
  failed: { layerId: string; name: string; reason: string }[];
  /** Layers whose ingest was still running when the wait ended. */
  pending: { layerId: string; name: string }[];
  /**
   * What stopped the run after the server accepted the manifest (a network
   * error, a cancel), or null. The result is then partial, but its state still
   * holds every key the server already knows, so the caller must keep it.
   */
  error: string | null;
  cancelled: boolean;
  /** The state to keep: the server, the map key and each published layer's dataset key. */
  state: GeoLensProjectState;
}

export interface GeoLensPublishRunOptions {
  mapName: string;
  /** Omitted to keep the current level on the server (new items start private). */
  visibility?: GeoLensPublishVisibility;
  /** Omitted to keep the current groups on the server (new items get none). */
  groups?: readonly string[];
  /** Omitted to keep the description the map has. */
  description?: string;
  /** Tags to add to the datasets this publish uploads. */
  tags?: readonly string[];
  intent: string;
  dryRun: boolean;
  clientVersion: string;
  /** Upload size cap from the server's capabilities. */
  maxFileSizeBytes?: number | null;
  fetchImpl?: GeoLensFetch;
  signal?: AbortSignal;
  onProgress?: (progress: GeoLensPublishProgress) => void;
  /** Delay between job polls; injectable for tests. */
  pollMs?: number;
  /** Give up waiting on ingest jobs after this long. */
  timeoutMs?: number;
  /** Longest a single job-status request may take. */
  requestTimeoutMs?: number;
  /**
   * Warnings the user accepted for this publish, as `publishWarningId` values.
   * Any other warning stops it.
   */
  acceptedWarnings?: ReadonlySet<string>;
  /** Set on the one automatic retry after a reused dataset turned out deleted. */
  retriedMissing?: boolean;
  /** Layer features by id, for the uploads (the planned layers' current data). */
  layers: ReadonlyMap<string, GeoLibreLayer>;
}

/**
 * Hex SHA-256 of some bytes. Web Crypto's `subtle` exists only in secure
 * contexts, so a web build served over plain HTTP on a LAN host falls back to
 * the portable implementation below.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", bytes as BufferSource);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256HexPortable(bytes);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** FIPS 180-4 SHA-256 in plain JavaScript (exported for tests). */
export function sha256HexPortable(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 =
        (hh +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          SHA256_K[i] +
          w[i]) >>>
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

/**
 * What each dataset was last published from in this session, by server and
 * key: the upload's checksum plus the entry fields that change its
 * fingerprint. A layer that still matches is not uploaded again; the map
 * references its dataset by key. GeoLens needs the bytes to verify a checksum,
 * so without this every republish would upload every layer only for the
 * server to answer `skip`.
 */
const publishedFingerprints = new Map<string, string>();

/** Forget the session's publish fingerprints (tests, or after a server change). */
export function resetGeoLensPublishCache(): void {
  publishedFingerprints.clear();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    // Remove the listener once the timer fires, so a long ingest wait doesn't
    // pile one listener per poll onto the caller's signal.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A signal that aborts when `parent` does or after `ms`, telling the two
 * apart: a timeout is not the user cancelling.
 */
function timeoutSignal(
  parent: AbortSignal | undefined,
  ms: number,
): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let fired = false;
  const timer = setTimeout(
    () => {
      fired = true;
      controller.abort();
    },
    Math.max(0, ms),
  );
  const onAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => fired && !parent?.aborted,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

/** Consecutive failed status requests after which a job is left as pending. */
const MAX_POLL_FAILURES = 5;

function onlyWaitingOnJobs(messages: readonly GeoLensManifestMessage[]): boolean {
  const errors = messages.filter((m) => m.severity === "error");
  return errors.length > 0 && errors.every((m) => m.code === "A052");
}

/** The warnings in an apply answer, without repeats. */
function publishWarnings(
  plan: GeoLensPublishPlan,
  answer: Pick<GeoLensManifestResponse, "datasets" | "maps">,
): GeoLensPublishWarning[] {
  const found = new Map<string, GeoLensPublishWarning>();
  const add = (message: GeoLensManifestMessage, entry: GeoLensPublishEntry | undefined): void => {
    if (message.severity !== "warning") return;
    const warning: GeoLensPublishWarning = {
      code: message.code,
      layerId: entry?.layerId ?? null,
      name: entry?.name ?? null,
      message: message.message,
      fix: message.fix ?? null,
    };
    found.set(publishWarningId(warning), warning);
  };
  for (const dataset of answer.datasets) {
    const entry = plan.entries.find((e) => e.datasetKey === dataset.datasetKey);
    for (const message of dataset.messages) add(message, entry);
  }
  for (const map of answer.maps) {
    for (const message of map.messages) {
      add(
        message,
        message.layer ? plan.entries.find((e) => e.mapLayer?.key === message.layer) : undefined,
      );
    }
  }
  return [...found.values()];
}

function applyOutcomeUnknown(error: unknown): boolean {
  // A server or gateway can fail after the transaction has committed.
  return !(error instanceof GeoLensHttpError) || error.status >= 500;
}

/** The first apply may have committed. Retry with these same publish keys. */
export class GeoLensPublishUnknownOutcomeError extends Error {
  override readonly name = "GeoLensPublishUnknownOutcomeError";
  constructor(
    message: string,
    readonly state: GeoLensProjectState,
    /** The user cancelled while the request was out. */
    readonly cancelled = false,
  ) {
    super(message);
  }
}

/**
 * Publish a plan: upload each vector layer, apply the manifest, wait for the
 * ingest jobs and send the map again once its datasets exist. A dry run uploads
 * each changed layer for validation, sends the manifest with `upload:` sources,
 * then cancels those uploads; nothing is claimed or published.
 *
 * A publish asks for a dry run before each apply. It stops when the answer
 * holds a warning that `acceptedWarnings` doesn't name, and returns with
 * `stopped` set. A check that refuses everything is returned as the publish's
 * answer instead. The second check judges the map only. Warnings about datasets
 * that come with the apply itself are returned in `datasets`.
 *
 * Throws on an upload-phase cancellation, a refused first apply or an
 * uncertain first apply. Once the manifest is accepted, later failures
 * return a partial result with `error` set and the keys to use for a retry.
 */
export async function runGeoLensPublish(
  client: GeoLensClientOptions,
  plan: GeoLensPublishPlan,
  options: GeoLensPublishRunOptions,
): Promise<GeoLensPublishResult> {
  const { fetchImpl, signal, onProgress } = options;
  const entries = publishedEntries(plan);
  const failed: GeoLensPublishResult["failed"] = [];
  const pending: GeoLensPublishResult["pending"] = [];
  const sources: Record<string, GeoLensManifestSource> = {};
  const uploadJobs = new Map<string, string>(); // dataset key → our upload job
  const fingerprints = new Map<string, string>(); // dataset key → this run's fingerprint
  const reused = new Set<string>(); // dataset keys unchanged since this session's last publish
  const previousKeys = plan.previous?.layerKeys ?? {};
  // Datasets that already exist on the server, so the map may name them by key
  // even when this request carries no entry for them.
  const existingKeys = new Set(
    entries
      .filter((e) => e.datasetKey && previousKeys[e.layerId] === e.datasetKey)
      .map((e) => e.datasetKey!),
  );
  const cacheKey = (datasetKey: string) => `${plan.serverUrl}|${datasetKey}`;
  // Datasets whose layer has excluded fields: the copy already on the server
  // may predate the exclusion, so it is referenced only once this run's
  // redacted upload has replaced it (or the server confirmed it unchanged).
  const redacted = new Set(
    entries
      .filter((e) => {
        const layer = options.layers.get(e.layerId);
        return e.datasetKey && layer && excludedFields(layer).size > 0;
      })
      .map((e) => e.datasetKey!),
  );

  const uploads = entries.filter((e) => e.source?.kind === "upload" && e.datasetKey);
  let done = 0;
  for (const entry of entries) {
    if (!entry.datasetKey) continue;
    if (entry.source?.kind === "url") {
      sources[entry.datasetKey] = { type: "raster_cog", uri: entry.source.url };
      continue;
    }
    if (entry.source?.kind !== "upload") continue;
    // A dry run uploads too: GeoLens reads a bare relative path as a local
    // staging path, which only admins may use, while `upload:<job>` works for
    // every caller. The dry run doesn't claim the upload, so it is cancelled
    // once the server has answered.
    onProgress?.({ phase: "upload", done, total: uploads.length });
    const layer = options.layers.get(entry.layerId);
    try {
      if (!layer?.geojson) throw new Error("the layer's features are no longer loaded");
      const bytes = new TextEncoder().encode(JSON.stringify(geoJsonForUpload(layer)));
      if (options.maxFileSizeBytes && bytes.byteLength > options.maxFileSizeBytes) {
        throw new Error(
          `the layer is ${(bytes.byteLength / 1e6).toFixed(1)} MB, over the server's ` +
            `${(options.maxFileSizeBytes / 1e6).toFixed(0)} MB upload limit`,
        );
      }
      const checksum = `sha256:${await sha256Hex(bytes)}`;
      // New tags reach a dataset only with an upload, so they count as a change.
      const fingerprint = JSON.stringify([
        checksum,
        entry.name,
        options.visibility ?? "",
        options.intent,
        ...(options.tags ?? []),
      ]);
      fingerprints.set(entry.datasetKey, fingerprint);
      // Only a dataset sent with its upload can change groups.
      if (
        !options.groups &&
        existingKeys.has(entry.datasetKey) &&
        publishedFingerprints.get(cacheKey(entry.datasetKey)) === fingerprint
      ) {
        reused.add(entry.datasetKey);
        done++;
        continue;
      }
      const jobId = await uploadFile(
        client,
        new Blob([bytes as BlobPart], { type: "application/geo+json" }),
        `${entry.datasetKey}.geojson`,
        fetchImpl,
        signal,
      );
      uploadJobs.set(entry.datasetKey, jobId);
      sources[entry.datasetKey] = {
        type: "vector",
        uri: `upload:${jobId}`,
        format: "geojson",
        checksum,
      };
    } catch (error) {
      if (signal?.aborted) {
        for (const jobId of uploadJobs.values()) void cancelJob(client, jobId, fetchImpl);
        throw error;
      }
      failed.push({ layerId: entry.layerId, name: entry.name, reason: messageOf(error) });
    }
    done++;
  }
  if (uploads.length) onProgress?.({ phase: "upload", done, total: uploads.length });

  // A redacted layer whose upload failed must not fall back to the older copy.
  for (const failure of failed) {
    const key = entries.find((e) => e.layerId === failure.layerId)?.datasetKey;
    if (key && redacted.has(key)) existingKeys.delete(key);
  }

  const failedLosses = (): GeoLensLossItem[] =>
    failed.map((f) => ({ path: `layers/${f.name}`, kind: "upload_failed", detail: f.reason }));
  const base = {
    mapName: options.mapName,
    visibility: options.visibility,
    groups: options.groups,
    description: options.description,
    tags: options.tags,
    intent: options.intent,
    clientVersion: options.clientVersion,
    sources,
  };

  /**
   * The warnings to ask about: none when all were accepted, otherwise all of
   * them. An acceptance names every warning it covers, so leaving out the ones
   * accepted earlier would have the next run ask for those again.
   */
  const unaccepted = (warnings: GeoLensPublishWarning[]): GeoLensPublishWarning[] =>
    warnings.every((warning) => options.acceptedWarnings?.has(publishWarningId(warning)))
      ? []
      : warnings;

  onProgress?.({ phase: "apply" });
  let first: GeoLensManifestResponse | undefined;
  let manifest: GeoLensManifestRequest | undefined;
  // Until then a failure can't have changed anything on the server.
  let applying = false;
  try {
    manifest = buildGeoLensManifest(plan, {
      ...base,
      dryRun: options.dryRun,
      referenceKeys: existingKeys,
      extraLosses: failedLosses(),
    });
    if (!options.dryRun && (manifest.maps?.length || manifest.datasets.length)) {
      const check = await applyManifest(client, { ...manifest, dry_run: true }, fetchImpl, signal);
      const warnings = unaccepted(publishWarnings(plan, check));
      if (warnings.length > 0 && !check.accepted) {
        // Every item was refused, so accepting the warnings would change nothing.
        first = check;
      } else if (warnings.length > 0) {
        for (const jobId of uploadJobs.values()) void cancelJob(client, jobId, fetchImpl);
        return {
          dryRun: false,
          stopped: "before-publish",
          warnings,
          datasets: check.datasets,
          map: check.maps[0] ?? null,
          failed,
          pending,
          error: null,
          cancelled: false,
          state: plan.previous ?? emptyState(plan.serverUrl),
        };
      }
    }
    if (!first) {
      applying = !options.dryRun;
      first = await applyManifest(client, manifest, fetchImpl, signal);
    }
  } catch (error) {
    if (
      manifest &&
      applying &&
      (manifest.maps?.length || manifest.datasets.length) &&
      applyOutcomeUnknown(error)
    ) {
      // Failed uploads may have left the manifest empty. Only the keys sent
      // to the server can identify new items on a retry.
      const sent = new Set(manifest.datasets.map((dataset) => dataset.key));
      const layerKeys = { ...previousKeys };
      for (const entry of entries) {
        if (entry.datasetKey && sent.has(entry.datasetKey)) {
          layerKeys[entry.layerId] = entry.datasetKey;
        }
      }
      // The server's copy may now hold this data and visibility, so it no
      // longer matches what an earlier publish cached: send it again next time.
      for (const key of sent) publishedFingerprints.delete(cacheKey(key));
      const mapKey = manifest.maps?.[0]?.key ?? plan.previous?.mapKey ?? null;
      throw new GeoLensPublishUnknownOutcomeError(
        messageOf(error),
        { serverUrl: plan.serverUrl, mapKey, layerKeys, ...uncheckedLayers(plan) },
        signal?.aborted === true,
      );
    }
    // Refused: nothing claimed the staged uploads; let the server drop them now.
    for (const jobId of uploadJobs.values()) void cancelJob(client, jobId, fetchImpl);
    throw error;
  }
  // A dry run claims nothing: drop the uploads it staged for validation. Best
  // effort and not awaited (a cancel request has no timeout, and the server
  // expires unclaimed uploads anyway), like the publish path's cleanup.
  if (options.dryRun) {
    for (const jobId of uploadJobs.values()) void cancelJob(client, jobId, fetchImpl);
  }
  const datasets = [...first.datasets];
  for (const key of reused) {
    datasets.push({
      datasetKey: key,
      action: "skip",
      jobId: null,
      datasetId: null,
      message: "unchanged since the last publish, so it was not uploaded again",
      errors: [],
      messages: [],
      pageUrl: null,
    });
  }
  let map: GeoLensManifestMapResult | null = first.maps[0] ?? null;
  let uncertainMapKey: string | undefined;
  let runError: string | null = null;
  let cancelled = false;
  let stopped: GeoLensPublishResult["stopped"] = null;
  let warnings = options.dryRun && first.accepted ? publishWarnings(plan, first) : [];

  const byKey = new Map(entries.filter((e) => e.datasetKey).map((e) => [e.datasetKey!, e]));
  // A skip also answers for a job an earlier publish queued. Its data isn't
  // there yet, and may never be: the map then waits for that dataset, or a
  // warning says that the job will be refused.
  const notReady = new Set(
    (map?.messages ?? []).filter((m) => m.code === "A052" && m.layer).map((m) => m.layer!),
  );
  const onEarlierJob = (result: GeoLensManifestDatasetResult): boolean =>
    result.action === "skip" &&
    result.jobId !== null &&
    (notReady.has(byKey.get(result.datasetKey)?.mapLayer?.key ?? "") ||
      result.messages.some((m) => m.severity === "warning"));
  const markFailed = (key: string, reason: string): void => {
    const entry = byKey.get(key);
    if (entry && !failed.some((f) => f.layerId === entry.layerId)) {
      failed.push({ layerId: entry.layerId, name: entry.name, reason });
    }
  };
  // Dataset keys the map may reference after this run: those that already
  // existed (minus unconfirmed redacted ones) plus those this run confirmed.
  const settled = new Set<string>([...existingKeys].filter((key) => !redacted.has(key)));
  // Keys whose current data this run confirmed: skipped as unchanged, reused,
  // or replaced by a completed job. Only these are cached as published.
  const confirmed = new Set<string>(reused);
  for (const key of reused) settled.add(key);

  if (!options.dryRun) {
    // Free uploads the server didn't need (an unchanged dataset, a refused entry).
    // An upload no result claims (a refused or unaccepted manifest) is
    // dropped too.
    const answered = new Set(datasets.map((r) => r.datasetKey));
    for (const [key, jobId] of uploadJobs) {
      if (!answered.has(key)) void cancelJob(client, jobId, fetchImpl);
    }
    for (const result of datasets) {
      const ours = uploadJobs.get(result.datasetKey);
      if (ours && result.jobId !== ours) void cancelJob(client, ours, fetchImpl);
      if (result.action === "error" || result.action === "blocked") {
        markFailed(
          result.datasetKey,
          result.errors[0] ??
            result.messages.find((m) => m.severity === "error")?.message ??
            result.message,
        );
      } else if (onEarlierJob(result)) {
        // Settled by its job below.
      } else if (result.action === "skip") {
        settled.add(result.datasetKey);
        confirmed.add(result.datasetKey);
      } else if (!result.jobId) {
        // GeoLens queues an ingest job for every create and update; without
        // one there is nothing to wait for and no proof the data landed. A
        // dataset id means it exists, so the map may still name it.
        if (result.datasetId) settled.add(result.datasetKey);
        else markFailed(result.datasetKey, "the server queued no ingest job for it");
      }
    }

    try {
      // Wait for the datasets the apply created or replaced, or found in a job.
      const waiting = datasets.filter(
        (r) => ((r.action === "create" || r.action === "update") && r.jobId) || onEarlierJob(r),
      );
      const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
      let finished = 0;
      const open = new Map(waiting.map((r) => [r.jobId!, r]));
      const pollFailures = new Map<string, number>();
      while (open.size > 0) {
        onProgress?.({ phase: "process", done: finished, total: waiting.length });
        for (const [jobId, result] of [...open]) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          const bounded = timeoutSignal(
            signal,
            Math.min(remaining, options.requestTimeoutMs ?? 30_000),
          );
          let job;
          try {
            job = await fetchJobStatus(client, jobId, fetchImpl, bounded.signal);
          } catch (error) {
            if (signal?.aborted) throw error;
            // A stalled or failed status request is retried on the next round,
            // until the deadline; a job that keeps failing to answer is given up
            // as pending (its key is kept) instead of stopping the other jobs.
            const failures = (pollFailures.get(jobId) ?? 0) + 1;
            pollFailures.set(jobId, failures);
            if (!bounded.timedOut() && failures >= MAX_POLL_FAILURES) {
              open.delete(jobId);
              const entry = byKey.get(result.datasetKey);
              if (entry) pending.push({ layerId: entry.layerId, name: entry.name });
            }
            continue;
          } finally {
            bounded.dispose();
          }
          pollFailures.delete(jobId); // the count is of consecutive failures
          if (job.status === "complete") {
            result.datasetId = job.datasetId ?? result.datasetId;
            settled.add(result.datasetKey);
            confirmed.add(result.datasetKey);
            open.delete(jobId);
            finished++;
          } else if (job.status === "failed" || job.status === "cancelled") {
            markFailed(result.datasetKey, job.errorMessage ?? `the ingest job ${job.status}`);
            open.delete(jobId);
            finished++;
          } else if (job.status === "fanned_out") {
            // Terminal: the server split the file into several datasets, so
            // none of them is this key's. A one-layer GeoJSON shouldn't do this.
            markFailed(result.datasetKey, "the server split the upload into several datasets");
            open.delete(jobId);
            finished++;
          }
        }
        if (open.size === 0) break;
        if (Date.now() >= deadline) {
          // The server may still finish these; their keys stay so a later
          // publish updates the same datasets.
          for (const result of open.values()) {
            const entry = byKey.get(result.datasetKey);
            if (entry) pending.push({ layerId: entry.layerId, name: entry.name });
          }
          break;
        }
        await sleep(options.pollMs ?? 2000, signal);
      }
      if (waiting.length) onProgress?.({ phase: "process", done: finished, total: waiting.length });

      // The first send wrote no map while its datasets were still ingesting.
      // With a job still running the map can't be written yet (and leaving its
      // layer out would remove it from an existing map), so wait for the next
      // publish instead. A check that refused everything queued no jobs.
      if (
        !first.dryRun &&
        map &&
        map.action === "error" &&
        onlyWaitingOnJobs(map.messages) &&
        pending.length === 0
      ) {
        const layerIds = new Set(
          entries
            .filter(
              (e) =>
                e.source?.kind === "dataset" ||
                (e.datasetKey !== null && settled.has(e.datasetKey)),
            )
            .map((e) => e.layerId),
        );
        if (layerIds.size > 0) {
          onProgress?.({ phase: "map" });
          const mapOnly = buildGeoLensManifest(plan, {
            ...base,
            dryRun: false,
            mapOnly: true,
            layerIds,
            referenceKeys: settled,
            extraLosses: failedLosses(),
          });
          // The first check couldn't judge the map while its datasets were missing,
          // and the datasets may have changed since it ran. What the apply said
          // about the datasets is already decided, so it doesn't stop the map.
          const check = await applyManifest(
            client,
            { ...mapOnly, dry_run: true },
            fetchImpl,
            signal,
          );
          warnings = unaccepted(publishWarnings(plan, { datasets: [], maps: check.maps }));
          if (warnings.length > 0 && !check.accepted) {
            // The map was refused, so accepting the warnings wouldn't save it.
            warnings = [];
            map = check.maps[0] ?? map;
          } else if (warnings.length > 0) {
            stopped = "before-map";
            map = null;
          } else {
            const second = await applyManifest(client, mapOnly, fetchImpl, signal).catch(
              (error: unknown) => {
                // The earlier wait message no longer describes the map's outcome.
                if (applyOutcomeUnknown(error)) {
                  uncertainMapKey = mapOnly.maps?.[0]?.key;
                  map = null;
                }
                throw error;
              },
            );
            map = second.maps[0] ?? map;
          }
        }
      }
    } catch (error) {
      cancelled = signal?.aborted === true;
      runError = cancelled ? "cancelled" : messageOf(error);
    }

    // Remember what each settled dataset was published from, and forget a
    // reused one the map could not find (deleted on the server), so the next
    // publish uploads it again.
    // Any map error naming a reused layer counts, whatever its code: the
    // server's copy can't be trusted to match, so the next send uploads it.
    const missing = new Set(
      (map?.action === "error" ? map.messages : [])
        .filter((m) => m.severity === "error" && m.layer)
        .map((m) => m.layer!),
    );
    const lost: string[] = [];
    for (const entry of entries) {
      const key = entry.datasetKey;
      if (!key) continue;
      const fingerprint = fingerprints.get(key);
      if (reused.has(key) && entry.mapLayer && missing.has(entry.mapLayer.key)) {
        lost.push(key);
        publishedFingerprints.delete(cacheKey(key));
      } else if (
        fingerprint &&
        confirmed.has(key) &&
        !failed.some((f) => f.layerId === entry.layerId)
      ) {
        publishedFingerprints.set(cacheKey(key), fingerprint);
      } else {
        // A replacement that is still running, failed or was never sent: the
        // server's copy is not known to match, so upload next time.
        publishedFingerprints.delete(cacheKey(key));
      }
    }
    // A dataset this session skipped as unchanged is gone from the server
    // (deleted since): its cache entry is cleared above, so publish once more
    // now, uploading it again, rather than leaving the map broken.
    if (lost.length > 0 && !runError && pending.length === 0 && !options.retriedMissing) {
      // Start from what this pass already got the server to accept, so a
      // dataset it created keeps its key even if the retry's upload fails.
      const accepted = nextState(plan, datasets, map, failed);
      let retry: GeoLensPublishResult | null = null;
      try {
        retry = await runGeoLensPublish(
          client,
          {
            ...plan,
            previous: { ...accepted, mapKey: accepted.mapKey ?? plan.previous?.mapKey ?? null },
          },
          { ...options, retriedMissing: true },
        );
      } catch (error) {
        if (error instanceof GeoLensPublishUnknownOutcomeError) throw error;
        // The retry published nothing, but this pass may have: return its keys.
        cancelled = signal?.aborted === true;
        runError = cancelled ? "cancelled" : messageOf(error);
      }
      const publishedSome = datasets.some(
        (r) =>
          r.action !== "skip" &&
          !failed.some((f) => f.layerId === byKey.get(r.datasetKey)?.layerId),
      );
      if (retry && !(retry.stopped === "before-publish" && publishedSome)) {
        // The retry doesn't send a dataset again that this pass published, so
        // carry over what the server said about it.
        for (const earlier of first.datasets) {
          const messages = earlier.messages.filter((m) => m.severity === "warning");
          const result = retry.datasets.find((d) => d.datasetKey === earlier.datasetKey);
          if (result) {
            const said = new Set(result.messages.map((m) => m.message));
            result.messages.push(...messages.filter((m) => !said.has(m.message)));
            // Unchanged since this pass, which did change it.
            if (
              result.action === "skip" &&
              (earlier.action === "create" || earlier.action === "update")
            ) {
              result.action = earlier.action;
            }
          } else if (messages.length > 0) {
            retry.datasets.push({ ...earlier, messages });
          }
        }
        return retry;
      }
      if (retry) {
        // Stopped before the retry published anything, but after this pass did.
        stopped = "before-map";
        warnings = retry.warnings;
        map = null;
      }
      for (const key of lost) {
        markFailed(key, "the server's copy can't be used, so it has to be uploaded again");
      }
    }
  }

  const state = options.dryRun
    ? (plan.previous ?? emptyState(plan.serverUrl))
    : nextState(plan, datasets, map, failed);
  if (uncertainMapKey) state.mapKey = uncertainMapKey;
  return {
    dryRun: options.dryRun,
    stopped,
    warnings,
    datasets,
    map,
    failed,
    pending,
    error: runError,
    cancelled,
    state,
  };
}

function emptyState(serverUrl: string): GeoLensProjectState {
  return { serverUrl, mapKey: null, layerKeys: {} };
}

/**
 * The state after a publish. A key is kept once its dataset exists on the
 * server (or is still being written by an accepted job): this publish created
 * or kept it, or an earlier one did. A layer this run could not publish at all
 * (no features loaded right now) keeps its earlier key too. A layer whose
 * first publish failed has no dataset yet and gets a new key next time.
 */
function nextState(
  plan: GeoLensPublishPlan,
  datasets: readonly GeoLensManifestDatasetResult[],
  map: GeoLensManifestMapResult | null,
  failed: GeoLensPublishResult["failed"],
): GeoLensProjectState {
  const okKeys = new Set(
    datasets.filter((r) => r.action !== "error" && r.action !== "blocked").map((r) => r.datasetKey),
  );
  const failedIds = new Set(failed.map((f) => f.layerId));
  const previousKeys = plan.previous?.layerKeys ?? {};
  const layerKeys: Record<string, string> = {};
  for (const entry of plan.entries) {
    const key = entry.datasetKey;
    if (!key) {
      const earlier = previousKeys[entry.layerId];
      if (earlier && entry.source?.kind !== "dataset") layerKeys[entry.layerId] = earlier;
      continue;
    }
    const existed = previousKeys[entry.layerId] === key;
    if (existed || (okKeys.has(key) && !failedIds.has(entry.layerId))) {
      layerKeys[entry.layerId] = key;
    }
  }
  const mapWritten = map !== null && map.action !== "error" && map.mapId !== null;
  return {
    serverUrl: plan.serverUrl,
    mapKey: mapWritten || plan.previous?.mapKey === plan.mapKey ? plan.mapKey : null,
    layerKeys,
    ...uncheckedLayers(plan),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

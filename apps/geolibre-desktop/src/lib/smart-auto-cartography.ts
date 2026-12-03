/**
 * Smart Auto-Cartography on Drop (Pillar 5.2).
 *
 * When a user drops a vector dataset or URL onto the canvas, inspects the
 * layer's attribute distribution, geometry family, feature count, and active
 * basemap tone to automatically choose:
 * - A distribution-aware color ramp & classification method (diverging vs
 *   sequential; quantile for skewed data, Jenks natural breaks for clustered
 *   data, equal-interval for near-uniform data, or categorical / heatmap).
 * - A basemap-contrasting stroke & halo color meeting WCAG legibility targets.
 * - A sensible label field and density-aware minimum zoom.
 * - Concise drop summary metadata plus direct-on-canvas adjustment helpers.
 */

import {
  DEFAULT_LAYER_STYLE,
  geoArrowToFeatureCollection,
  getGeoArrowFeatureProperties,
  getVectorColorRamp,
  initialLayerStyle,
  normalizeHexColor,
  resolveLayerGeoArrow,
  type GeoArrowBatch,
  type GeoArrowGeometryType,
  type GeoLibreLayer,
  type GraduatedClassificationScheme,
  type LayerStyle,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { buildStyleSuggestions, mappableProperties } from "./style-suggestions";
import {
  createCategorizedStops,
  createGraduatedStops,
  finitePropertyNumber,
  getPropertyValues,
  isCategoricalProperty,
  isNumericProperty,
} from "./vector-style-classification";

export type BasemapTone = "dark" | "light" | "neutral";

export interface NumericDistributionSummary {
  count: number;
  min: number;
  max: number;
  mean: number;
  median: number;
  stdDev: number;
  skewness: number;
  isDiverging: boolean;
  recommendedScheme: GraduatedClassificationScheme;
  recommendedRamp: string;
}

export interface SmartLabelDecision {
  enabled: boolean;
  property: string;
  minZoom: number;
  textColor: string;
  haloColor: string;
  haloWidth: number;
}

export type SmartCartographyMode = "single" | "categorized" | "graduated" | "heatmap";
export type GeometryFamily = "point" | "line" | "polygon" | "mixed";

export interface SmartCartographySummary {
  layerId: string;
  layerName: string;
  featureCount: number;
  geometryFamily: GeometryFamily;
  fieldCount: number;
  chosenMode: SmartCartographyMode;
  chosenProperty: string | null;
  /**
   * Numeric column the summary card's Graduated handle classifies by, or null
   * when the layer has none. Independent of `chosenMode`, so a layer drawn
   * categorized can still switch to graduated on the right field.
   */
  graduatedProperty: string | null;
  /**
   * Low-cardinality column the summary card's Categorized handle classifies
   * by, or null when the layer has none. Independent of `chosenMode`.
   */
  categorizedProperty: string | null;
  colorRampId: string | null;
  classificationScheme: GraduatedClassificationScheme | null;
  labelField: string | null;
  basemapTone: BasemapTone;
}

export interface SmartCartographyPlan {
  stylePatch: Partial<LayerStyle>;
  summary: SmartCartographySummary;
  distribution: NumericDistributionSummary | null;
  labelDecision: SmartLabelDecision | null;
}

const DARK_BASEMAP_RE =
  /(dark|night|satellite|imagery|aerial|world_imagery|hybrid|black|midnight)/i;
const LIGHT_BASEMAP_RE =
  /(light|positron|voyager|bright|streets|osm|openstreet|topo|gray|grey|white|blank)/i;

/** Infer whether the active basemap style URL is visually dark, light, or neutral. */
export function inferBasemapTone(basemapStyleUrl?: string | null): BasemapTone {
  if (!basemapStyleUrl) return "neutral";
  if (DARK_BASEMAP_RE.test(basemapStyleUrl)) return "dark";
  if (LIGHT_BASEMAP_RE.test(basemapStyleUrl)) return "light";
  return "neutral";
}

function hexLuminance(hex: string): number {
  const norm = normalizeHexColor(hex);
  if (!norm) return 0.5;
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 2.1 contrast ratio between two `#rrggbb` hex colors (1 to 21). */
export function hexContrastRatio(hexA: string, hexB: string): number {
  const l1 = hexLuminance(hexA);
  const l2 = hexLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Pick a crisp stroke color that contrasts with both the feature fill color
 * and the active basemap tone so dropped data stays legible immediately.
 */
export function chooseBasemapContrastingStroke(
  fillColor: string,
  basemapTone: BasemapTone,
): string {
  const candidates =
    basemapTone === "dark"
      ? ["#f8fafc", "#e2e8f0", "#facc15"]
      : basemapTone === "light"
        ? ["#0f172a", "#1e293b", "#334155"]
        : ["#ffffff", "#0f172a"];

  const basemapRef = basemapTone === "dark" ? "#0f172a" : "#f8fafc";
  let best = candidates[0];
  let bestScore = -1;
  for (const candidate of candidates) {
    const vsFill = hexContrastRatio(candidate, fillColor);
    const vsBase = hexContrastRatio(candidate, basemapRef);
    const score = Math.min(vsFill, 8) * 0.65 + Math.min(vsBase, 8) * 0.35;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

/**
 * Analyze a numeric attribute distribution to pick an appropriate
 * classification scheme (quantile / Jenks / equal-interval) and built-in color
 * ramp from {@link VECTOR_COLOR_RAMPS}.
 */
export function analyzeNumericDistribution(
  rawValues: readonly number[],
  basemapTone: BasemapTone = "light",
): NumericDistributionSummary | null {
  const finite = rawValues.filter((v) => Number.isFinite(v));
  if (finite.length < 2) return null;

  const sorted = [...finite].sort((a, b) => a - b);
  const n = sorted.length;
  const min = sorted[0];
  const max = sorted[n - 1];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / n;
  const mid = Math.floor(n / 2);
  const median = n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];

  let m2 = 0;
  let m3 = 0;
  for (const v of sorted) {
    const d = v - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
  }
  const variance = m2 / n;
  const stdDev = Math.sqrt(variance);
  const skewness = stdDev > 1e-12 ? m3 / n / (stdDev * stdDev * stdDev) : 0;

  // Diverging when values cross zero meaningfully on both sides.
  const isDiverging =
    min < 0 && max > 0 && Math.abs(min) > (max - min) * 0.08 && max > (max - min) * 0.08;

  let recommendedScheme: GraduatedClassificationScheme;
  if (Math.abs(skewness) > 1.0) {
    recommendedScheme = "quantile";
  } else if (Math.abs(skewness) > 0.35 && n >= 12) {
    recommendedScheme = "natural-breaks";
  } else {
    recommendedScheme = "equal-interval";
  }

  let recommendedRamp: string;
  if (isDiverging) {
    recommendedRamp = basemapTone === "dark" ? "coolwarm" : "rdbu";
  } else if (basemapTone === "dark") {
    recommendedRamp = "plasma";
  } else {
    recommendedRamp = "viridis";
  }

  // Ensure the ramp exists in VECTOR_COLOR_RAMPS.
  const resolvedRamp = getVectorColorRamp(recommendedRamp).value;

  return {
    count: n,
    min,
    max,
    mean,
    median,
    stdDev,
    skewness,
    isDiverging,
    recommendedScheme,
    recommendedRamp: resolvedRamp,
  };
}

const PREFERRED_LABEL_PATTERNS: readonly RegExp[] = [
  /^(name|title|label)$/i,
  /(^|[_\s-])(name|title|label)$/i,
  /^(city|town|county|state|country|region|neighborhood|park|station|site|place)$/i,
  /^(code|abbr|iso|symbol|category|class|type)$/i,
];
const DISALLOWED_LABEL_RE =
  /(^|[_\s-])(id|fid|gid|oid|objectid|uid|uuid|guid|hash|url|uri|href|photo|image|geom|wkt|time|timestamp|created|updated)$/i;

/**
 * Choose a sensible human-readable label field and density-appropriate zoom
 * threshold for a newly dropped vector layer.
 */
export function chooseSensibleLabelConfig(
  features: readonly Feature[],
  basemapTone: BasemapTone,
): SmartLabelDecision | null {
  if (features.length === 0) return null;
  const sampleLimit = Math.min(features.length, 80);
  const candidateCounts = new Map<
    string,
    { nonEmpty: number; totalLen: number; urlLike: number }
  >();

  for (let i = 0; i < sampleLimit; i++) {
    const props = features[i]?.properties;
    if (!props || typeof props !== "object") continue;
    for (const [key, val] of Object.entries(props)) {
      if (key.startsWith("__") || DISALLOWED_LABEL_RE.test(key)) continue;
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      const stats = candidateCounts.get(key) ?? { nonEmpty: 0, totalLen: 0, urlLike: 0 };
      stats.nonEmpty += 1;
      stats.totalLen += trimmed.length;
      if (/^https?:\/\//i.test(trimmed)) stats.urlLike += 1;
      candidateCounts.set(key, stats);
    }
  }

  let bestField: string | null = null;
  let bestScore = -1;
  for (const [field, stats] of candidateCounts.entries()) {
    const coverage = stats.nonEmpty / sampleLimit;
    if (coverage < 0.5) continue;
    if (stats.urlLike / stats.nonEmpty > 0.25) continue;
    const avgLen = stats.totalLen / stats.nonEmpty;
    if (avgLen > 48) continue; // skip prose paragraphs

    let patternBoost = 0;
    for (let p = 0; p < PREFERRED_LABEL_PATTERNS.length; p++) {
      if (PREFERRED_LABEL_PATTERNS[p].test(field)) {
        patternBoost = 10 - p * 2;
        break;
      }
    }
    if (patternBoost === 0) continue; // only auto-label clearly descriptive columns
    const score = patternBoost + coverage * 2 - avgLen * 0.02;
    if (score > bestScore) {
      bestScore = score;
      bestField = field;
    }
  }

  if (!bestField) return null;

  const featureCount = features.length;
  const minZoom = featureCount <= 30 ? 0 : featureCount <= 200 ? 6 : featureCount <= 1500 ? 10 : 13;
  const textColor = basemapTone === "dark" ? "#f8fafc" : "#0f172a";
  const haloColor = basemapTone === "dark" ? "#0f172a" : "#ffffff";

  return {
    enabled: featureCount <= 250,
    property: bestField,
    minZoom,
    textColor,
    haloColor,
    haloWidth: 1.5,
  };
}

function detectGeometryFamily(
  features: readonly Feature[],
): "point" | "line" | "polygon" | "mixed" {
  let hasPoint = false;
  let hasLine = false;
  let hasPoly = false;
  const limit = Math.min(features.length, 500);
  for (let i = 0; i < limit; i++) {
    const type = features[i]?.geometry?.type;
    if (type === "Point" || type === "MultiPoint") hasPoint = true;
    else if (type === "LineString" || type === "MultiLineString") hasLine = true;
    else if (type === "Polygon" || type === "MultiPolygon") hasPoly = true;
  }
  const count = Number(hasPoint) + Number(hasLine) + Number(hasPoly);
  if (count > 1) return "mixed";
  if (hasPoly) return "polygon";
  if (hasLine) return "line";
  return "point";
}

function discoverFieldNames(features: readonly Feature[]): string[] {
  const keys = new Set<string>();
  const limit = Math.min(features.length, 100);
  for (let i = 0; i < limit; i++) {
    const props = features[i]?.properties;
    if (!props || typeof props !== "object") continue;
    for (const key of Object.keys(props)) {
      if (!key.startsWith("__")) keys.add(key);
    }
  }
  return [...keys];
}

const MAX_AUTO_CARTOGRAPHY_SAMPLE = 5000;

function geometryFamilyFromGeoArrowType(geometryType: GeoArrowGeometryType): GeometryFamily {
  if (geometryType === "Point" || geometryType === "MultiPoint") return "point";
  if (geometryType === "LineString" || geometryType === "MultiLineString") return "line";
  return "polygon";
}

function placeholderGeometryForGeoArrowType(geometryType: GeoArrowGeometryType): Geometry {
  switch (geometryType) {
    case "Point":
    case "MultiPoint":
      return { type: "Point", coordinates: [0, 0] };
    case "LineString":
    case "MultiLineString":
      return {
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      };
    case "Polygon":
    case "MultiPolygon":
      return {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      };
  }
}

function sampleGeoArrowBatchForCartography(
  batch: GeoArrowBatch,
  maxSamples: number,
): FeatureCollection {
  if (batch.featureCount <= maxSamples) {
    return geoArrowToFeatureCollection(batch) as FeatureCollection;
  }
  const stride = batch.featureCount / maxSamples;
  const geometry = placeholderGeometryForGeoArrowType(batch.geometryType);
  const features: Feature[] = [];
  for (let i = 0; i < maxSamples; i++) {
    const idx = Math.min(batch.featureCount - 1, Math.floor(i * stride));
    features.push({
      type: "Feature",
      geometry,
      properties: getGeoArrowFeatureProperties(batch, idx),
    });
  }
  return { type: "FeatureCollection", features };
}

function resolveSampledFeatureCollection(layer: GeoLibreLayer): {
  fc: FeatureCollection | null;
  totalFeatureCount: number;
} {
  if (layer.geojson) {
    const all = layer.geojson.features;
    if (all.length <= MAX_AUTO_CARTOGRAPHY_SAMPLE) {
      return { fc: layer.geojson, totalFeatureCount: all.length };
    }
    const stride = all.length / MAX_AUTO_CARTOGRAPHY_SAMPLE;
    const sampled: Feature[] = [];
    for (let i = 0; i < MAX_AUTO_CARTOGRAPHY_SAMPLE; i++) {
      sampled.push(all[Math.floor(i * stride)]);
    }
    return {
      fc: { type: "FeatureCollection", features: sampled },
      totalFeatureCount: all.length,
    };
  }
  const batch = resolveLayerGeoArrow(layer);
  if (!batch) return { fc: null, totalFeatureCount: 0 };
  return {
    fc: sampleGeoArrowBatchForCartography(batch, MAX_AUTO_CARTOGRAPHY_SAMPLE),
    totalFeatureCount: batch.featureCount,
  };
}

function resolveFeatureCollection(layer: GeoLibreLayer): FeatureCollection | null {
  return resolveSampledFeatureCollection(layer).fc;
}

/**
 * Compute a complete smart auto-cartography plan for a dropped vector layer.
 */
export function computeSmartAutoCartography(
  layer: GeoLibreLayer,
  options: {
    basemapStyleUrl?: string | null;
    existingLayers?: readonly GeoLibreLayer[];
  } = {},
): SmartCartographyPlan {
  const basemapTone = inferBasemapTone(options.basemapStyleUrl);
  const { fc, totalFeatureCount: featureCount } = resolveSampledFeatureCollection(layer);
  const features = fc?.features ?? [];
  const geometryFamily = detectGeometryFamily(features);
  const fields = discoverFieldNames(features);

  const baseStyle = initialLayerStyle({
    geojson: fc ?? undefined,
    layers: options.existingLayers ?? [],
  });
  const baseFill =
    typeof baseStyle.fillColor === "string" ? baseStyle.fillColor : DEFAULT_LAYER_STYLE.fillColor;
  const strokeColor = chooseBasemapContrastingStroke(baseFill, basemapTone);

  const labelDecision = chooseSensibleLabelConfig(features, basemapTone);
  const labelsPatch = labelDecision
    ? {
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: labelDecision.enabled,
          field: labelDecision.property,
          minZoom: labelDecision.minZoom,
          color: labelDecision.textColor,
          haloColor: labelDecision.haloColor,
          haloWidth: labelDecision.haloWidth,
        },
      }
    : {};

  const suggestions = fc
    ? buildStyleSuggestions({ geojson: fc }, fields, {
        supportsPointRenderer: geometryFamily === "point",
      })
    : [];

  let chosenMode: SmartCartographyMode = "single";
  let chosenProperty: string | null = null;
  let colorRampId: string | null = null;
  let classificationScheme: GraduatedClassificationScheme | null = null;
  let distribution: NumericDistributionSummary | null = null;

  const stylePatch: Partial<LayerStyle> = {
    ...baseStyle,
    strokeColor,
    strokeWidth: geometryFamily === "line" ? 2.5 : geometryFamily === "polygon" ? 1.25 : 1.5,
    fillOpacity: geometryFamily === "polygon" ? 0.65 : 0.85,
    ...labelsPatch,
  };

  // Prefer graduated thematic mapping when a meaningful numeric column exists,
  // categorized when a clean categorical column exists, and heatmap for dense
  // point clouds lacking thematic columns.
  const gradSuggestion = suggestions.find((s) => s.kind === "graduated" && s.property);
  const catSuggestion = suggestions.find((s) => s.kind === "categorized" && s.property);
  const heatSuggestion = suggestions.find((s) => s.kind === "heatmap");
  const graduatedProperty =
    gradSuggestion?.property && propertySuitsMode(fc, gradSuggestion.property, "graduated")
      ? gradSuggestion.property
      : null;
  // The suggestion is chosen from a smaller sample (the first 500 features)
  // than `fc` (up to 5,000 sampled features, the same collection the card's
  // handles classify), so a column with a handful of values early on can carry
  // too many in `fc`. Fall back to the next recommendable column that does fit,
  // checked on `fc`.
  const categorizedProperty = fc
    ? ([catSuggestion?.property, ...mappableProperties({ geojson: fc }, fields)].find(
        (property): property is string => propertySuitsMode(fc, property, "categorized"),
      ) ?? null)
    : null;

  let thematicApplied = false;
  if (fc && gradSuggestion?.property) {
    const rawNumbers = getPropertyValues({ geojson: fc }, gradSuggestion.property)
      .map(finitePropertyNumber)
      .filter((v): v is number => v !== null);
    distribution = analyzeNumericDistribution(rawNumbers, basemapTone);
    if (distribution && distribution.min < distribution.max) {
      const classCount = Math.min(
        7,
        Math.max(4, Math.round(Math.sqrt(Math.min(featureCount, 49)))),
      );
      const stops = createGraduatedStops(
        { geojson: fc },
        gradSuggestion.property,
        classCount,
        distribution.recommendedRamp,
        distribution.recommendedScheme,
      );
      chosenMode = "graduated";
      chosenProperty = gradSuggestion.property;
      colorRampId = distribution.recommendedRamp;
      classificationScheme = distribution.recommendedScheme;
      stylePatch.vectorStyleMode = "graduated";
      stylePatch.vectorStyleProperty = gradSuggestion.property;
      stylePatch.vectorStyleClassCount = classCount;
      stylePatch.vectorStyleColorRamp = distribution.recommendedRamp;
      stylePatch.vectorStyleClassificationScheme = distribution.recommendedScheme;
      stylePatch.vectorStyleStops = stops;
      thematicApplied = true;
    }
  }
  if (!thematicApplied && fc && categorizedProperty) {
    const catRamp = basemapTone === "dark" ? "plasma" : "spectral";
    const stops = createCategorizedStops(
      { geojson: fc },
      categorizedProperty,
      8,
      catRamp,
      "equal-interval",
    );
    if (stops.length >= 2) {
      chosenMode = "categorized";
      chosenProperty = categorizedProperty;
      colorRampId = catRamp;
      stylePatch.vectorStyleMode = "categorized";
      stylePatch.vectorStyleProperty = categorizedProperty;
      stylePatch.vectorStyleClassCount = stops.length;
      stylePatch.vectorStyleColorRamp = catRamp;
      stylePatch.vectorStyleStops = stops;
      thematicApplied = true;
    }
  }
  if (!thematicApplied && heatSuggestion && geometryFamily === "point" && featureCount >= 200) {
    chosenMode = "heatmap";
    colorRampId = basemapTone === "dark" ? "plasma" : "viridis";
    stylePatch.pointRenderer = "heatmap";
    stylePatch.heatmapColorRamp = colorRampId;
  }

  return {
    stylePatch,
    summary: {
      layerId: layer.id,
      layerName: layer.name,
      featureCount,
      geometryFamily,
      fieldCount: fields.length,
      chosenMode,
      chosenProperty,
      graduatedProperty,
      categorizedProperty,
      colorRampId,
      classificationScheme,
      labelField: labelDecision?.property ?? null,
      basemapTone,
    },
    distribution,
    labelDecision,
  };
}

/**
 * True when `property` can drive the given thematic mode on `fc`: at least two
 * distinct numbers for Graduated, or 2 to MAX_CATEGORICAL_VALUES categories
 * for Categorized, counted the way the stop builders read the values.
 *
 * @param fc - The (sampled) features to check against; null fails every column.
 * @param property - The column to test; empty or missing fails.
 * @param mode - The thematic renderer the column would drive.
 * @returns Whether switching to `mode` on `property` yields usable stops.
 */
function propertySuitsMode(
  fc: FeatureCollection | null,
  property: string | null | undefined,
  mode: "graduated" | "categorized",
): property is string {
  if (!fc || !property) return false;
  return mode === "graduated"
    ? isNumericProperty({ geojson: fc }, property)
    : isCategoricalProperty({ geojson: fc }, property);
}

export interface SmartDropModeOption {
  mode: SmartCartographyMode;
  /** Column the mode classifies by; null for Single and Heatmap. */
  property: string | null;
  /** True when the layer has no column that suits the mode. */
  disabled: boolean;
}

/**
 * The renderer modes the drop summary card offers, each with the column it
 * classifies by: a numeric column for Graduated and a low-cardinality one for
 * Categorized, whichever mode the drop chose. Heatmap only draws points, so it
 * is offered for point layers alone, where it is also the mode a dense drop
 * starts in.
 *
 * A layer the user has since styled on its own field keeps a mode enabled when
 * that field suits it, matching {@link buildDirectCanvasStylePatch}, which
 * prefers the layer's current field over the suggested one.
 *
 * @param summary - The drop-time summary holding the suggested columns.
 * @param layer - The layer as it is now; its current style field is checked too.
 * @returns The mode buttons in display order.
 */
export function smartDropModeOptions(
  summary: SmartCartographySummary,
  layer?: GeoLibreLayer,
): SmartDropModeOption[] {
  const currentProperty = layer?.style?.vectorStyleProperty;
  // The card re-renders on every handle change, so resolve the features only
  // when a mode has no suggestion and the layer's own field must be checked.
  let fc: FeatureCollection | null | undefined;
  const currentFeatures = () =>
    (fc ??= layer && currentProperty ? resolveFeatureCollection(layer) : null);
  const thematic = (
    mode: "graduated" | "categorized",
    suggested: string | null,
  ): SmartDropModeOption => ({
    mode,
    property: suggested,
    disabled: suggested === null && !propertySuitsMode(currentFeatures(), currentProperty, mode),
  });
  const options: SmartDropModeOption[] = [
    { mode: "single", property: null, disabled: false },
    thematic("categorized", summary.categorizedProperty),
    thematic("graduated", summary.graduatedProperty),
  ];
  if (summary.geometryFamily === "point") {
    options.push({ mode: "heatmap", property: null, disabled: false });
  }
  return options;
}

export type DirectCanvasStyleHandleUpdate =
  | { kind: "opacity"; opacity: number }
  | { kind: "size"; value: number; geometryFamily?: GeometryFamily }
  | { kind: "labels"; enabled: boolean }
  | { kind: "colorRamp"; ramp: string }
  | { kind: "mode"; mode: SmartCartographyMode; property?: string | null };

/**
 * Translate a direct-on-canvas styling handle interaction from the drop
 * summary card into a concrete `updateLayer` patch.
 */
export function buildDirectCanvasStylePatch(
  layer: GeoLibreLayer,
  update: DirectCanvasStyleHandleUpdate,
): Partial<GeoLibreLayer> {
  const style = { ...DEFAULT_LAYER_STYLE, ...layer.style };
  switch (update.kind) {
    case "opacity":
      return { opacity: Math.min(1, Math.max(0.05, update.opacity)) };
    case "size": {
      const clamped = Math.min(24, Math.max(0.5, update.value));
      let family = update.geometryFamily;
      if (!family) {
        const batch = resolveLayerGeoArrow(layer);
        if (batch && !layer.geojson) {
          family = geometryFamilyFromGeoArrowType(batch.geometryType);
        } else {
          const fc = resolveFeatureCollection(layer);
          family = detectGeometryFamily(fc?.features ?? []);
        }
      }
      return {
        style:
          family === "point"
            ? { ...style, circleRadius: clamped }
            : { ...style, strokeWidth: clamped },
      };
    }
    case "labels":
      return {
        style: {
          ...style,
          labels: {
            ...DEFAULT_LAYER_STYLE.labels,
            ...(style.labels ?? {}),
            enabled: update.enabled,
          },
        },
      };
    case "colorRamp": {
      const ramp = getVectorColorRamp(update.ramp).value;
      if (style.pointRenderer === "heatmap") {
        return { style: { ...style, heatmapColorRamp: ramp } };
      }
      const fc = resolveFeatureCollection(layer);
      if (style.vectorStyleMode === "graduated" && style.vectorStyleProperty && fc) {
        const count = Math.max(2, style.vectorStyleStops?.length ?? 5);
        const stops = createGraduatedStops(
          { geojson: fc },
          style.vectorStyleProperty,
          count,
          ramp,
          style.vectorStyleClassificationScheme ?? "quantile",
        );
        return {
          style: {
            ...style,
            vectorStyleColorRamp: ramp,
            vectorStyleStops: stops,
          },
        };
      }
      if (style.vectorStyleMode === "categorized" && style.vectorStyleProperty && fc) {
        const count = Math.max(2, style.vectorStyleStops?.length ?? 8);
        const stops = createCategorizedStops(
          { geojson: fc },
          style.vectorStyleProperty,
          count,
          ramp,
          style.vectorStyleClassificationScheme ?? "equal-interval",
        );
        return {
          style: {
            ...style,
            vectorStyleColorRamp: ramp,
            vectorStyleStops: stops,
          },
        };
      }
      return { style: { ...style, vectorStyleColorRamp: ramp } };
    }
    case "mode": {
      if (update.mode === "single") {
        return {
          style: {
            ...style,
            vectorStyleMode: "single",
            pointRenderer: "single",
          },
        };
      }
      if (update.mode === "heatmap") {
        return {
          style: {
            ...style,
            vectorStyleMode: "single",
            pointRenderer: "heatmap",
            heatmapColorRamp: style.heatmapColorRamp || style.vectorStyleColorRamp || "viridis",
          },
        };
      }
      const fc = resolveFeatureCollection(layer);
      // Keep the layer's current field only when it suits the target mode, so
      // switching a graduated `area` layer to categorized classifies by the
      // suggested categorical column rather than splitting `area` into one
      // class per value, and a categorized text column never becomes a
      // graduated ramp (createGraduatedStops returns placeholder stops for a
      // column with no numbers, which draws every feature in one color).
      const mode = update.mode;
      const targetProp = [style.vectorStyleProperty, update.property].find(
        (property): property is string => propertySuitsMode(fc, property, mode),
      );
      if (fc && targetProp) {
        const ramp = style.vectorStyleColorRamp || "viridis";
        const scheme = style.vectorStyleClassificationScheme || "quantile";
        if (update.mode === "graduated") {
          const stops = createGraduatedStops({ geojson: fc }, targetProp, 5, ramp, scheme);
          if (stops.length < 2) return {};
          return {
            style: {
              ...style,
              pointRenderer: "single",
              vectorStyleMode: "graduated",
              vectorStyleProperty: targetProp,
              vectorStyleColorRamp: ramp,
              vectorStyleStops: stops,
            },
          };
        }
        const stops = createCategorizedStops({ geojson: fc }, targetProp, 8, ramp, scheme);
        if (stops.length < 2) return {};
        return {
          style: {
            ...style,
            pointRenderer: "single",
            vectorStyleMode: "categorized",
            vectorStyleProperty: targetProp,
            vectorStyleColorRamp: ramp,
            vectorStyleStops: stops,
          },
        };
      }
      // Do not switch into graduated/categorized without a compatible property.
      return {};
    }
  }
}

/**
 * Proactive Spatial AI Copilot helpers:
 *   1. "Explain This Area" spatial briefing synthesizer collecting nearby vector
 *      features (inline GeoJSON or direct zero-materialization GeoArrow buffer
 *      scans), numeric summaries (min/max/mean/sum/count), and visible layer
 *      inventory around a clicked point (including antimeridian).
 *   2. Inline visual preview card descriptors (`kpi-row`, `feature-table`, `sparkline`)
 *      rendered inside AI chat responses.
 *   3. One-click conversion of an AI assistant tool-call history into a reactive
 *      `AppParameter[]` + `ProcessingModel` workflow draft with explicit bindings.
 */

import {
  bodyLengthToEarth,
  earthLengthToBody,
  getGeoArrowFeatureProperties,
  isColumnValueValid,
  resolveLayerGeoArrow,
  type AppParameter,
  type GeoArrowBatch,
  type GeoLibreLayer,
  type ProcessingModel,
} from "@geolibre/core";
import type { TFunction } from "i18next";
import type { MapExtent } from "@geolibre/map";
import { bboxIntersectsExtent, computeGeometryBBox } from "./dashboard-brush";

/** Numeric column statistics for features intersecting the briefing area. */
export interface AreaNumericSummary {
  readonly field: string;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly sum: number;
  readonly count: number;
}

/** One layer's spatial summary inside an "Explain This Area" briefing. */
export interface AreaLayerSummary {
  readonly layerId: string;
  readonly layerName: string;
  readonly layerType: string;
  /** True when the layer's features were spatially tested against the query box. */
  readonly spatiallyTested: boolean;
  readonly intersectingCount: number;
  readonly totalCount: number;
  readonly sampleProperties: ReadonlyArray<Record<string, unknown>>;
  readonly numericSummaries: readonly AreaNumericSummary[];
}

/** Inline visual preview card spec rendered inside the AI Assistant chat stream. */
export type AssistantPreviewCard =
  | {
      readonly kind: "kpi-row";
      readonly title: string;
      readonly items: ReadonlyArray<{ readonly label: string; readonly value: string }>;
    }
  | {
      readonly kind: "feature-table";
      readonly title: string;
      readonly columns: readonly string[];
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
    }
  | {
      readonly kind: "sparkline";
      readonly title: string;
      readonly values: readonly number[];
      readonly unit?: string;
    };

/** Localized labels for user-visible {@link AssistantPreviewCard} titles and columns. */
export interface AreaBriefingPreviewLabels {
  readonly areaOverview: string;
  readonly location: string;
  readonly searchRadius: string;
  readonly visibleLayers: string;
  readonly matchedFeatures: string;
  readonly nearbySampleTitle: (layerName: string) => string;
  readonly numericSummaries: string;
  readonly columnLayer: string;
  readonly columnField: string;
  readonly columnCount: string;
  readonly columnMin: string;
  readonly columnMean: string;
  readonly columnMax: string;
  readonly columnSum: string;
}

const DEFAULT_PREVIEW_LABELS: AreaBriefingPreviewLabels = {
  areaOverview: "Area Overview",
  location: "Location",
  searchRadius: "Search Radius",
  visibleLayers: "Visible Layers",
  matchedFeatures: "Matched Features",
  nearbySampleTitle: (layerName) => `${layerName} (nearby sample)`,
  numericSummaries: "Numeric Summaries",
  columnLayer: "Layer",
  columnField: "Field",
  columnCount: "Count",
  columnMin: "Min",
  columnMean: "Mean",
  columnMax: "Max",
  columnSum: "Sum",
};

/** Structured result of "Explain This Area". */
export interface AreaBriefing {
  readonly center: readonly [lng: number, lat: number];
  readonly radiusMeters: number;
  readonly queryBounds: readonly [west: number, south: number, east: number, north: number];
  readonly visibleLayerCount: number;
  readonly totalIntersectingFeatures: number;
  readonly layers: readonly AreaLayerSummary[];
  readonly previewCards: readonly AssistantPreviewCard[];
  readonly promptMarkdown: string;
}

/** On Earth; lengths are converted for the active body. */
const METERS_PER_DEGREE_LAT = 111_320;
const DEFAULT_BRIEFING_RADIUS_METERS = 1500;
const MIN_BRIEFING_RADIUS_METERS = 250;
const MAX_BRIEFING_RADIUS_METERS = 50_000;
const MAX_SAMPLE_FEATURES = 5;
const MAX_NUMERIC_SUMMARIES_PER_LAYER = 4;

/**
 * Derive a practical search radius in meters from the current map viewport
 * extent (or zoom level fallback) for "Explain This Area".
 */
export function briefingRadiusForViewport(
  bounds: MapExtent | null | undefined,
  zoom?: number,
): number {
  if (bounds) {
    const [west, south, east, north] = bounds;
    const latSpan = Math.abs(north - south);
    const midLat = Math.max(-85, Math.min(85, (south + north) / 2));
    const lonSpan = east >= west ? east - west : east + 360 - west;
    const cosLat = Math.max(0.05, Math.cos((midLat * Math.PI) / 180));
    const heightM = latSpan * METERS_PER_DEGREE_LAT;
    const widthM = lonSpan * METERS_PER_DEGREE_LAT * cosLat;
    const span = earthLengthToBody(Math.min(widthM, heightM));
    if (Number.isFinite(span) && span > 0) {
      return Math.round(
        Math.max(MIN_BRIEFING_RADIUS_METERS, Math.min(MAX_BRIEFING_RADIUS_METERS, span * 0.15)),
      );
    }
  }
  if (typeof zoom === "number" && Number.isFinite(zoom)) {
    const estimated = earthLengthToBody(40_000_000 / Math.pow(2, zoom + 3));
    return Math.round(
      Math.max(MIN_BRIEFING_RADIUS_METERS, Math.min(MAX_BRIEFING_RADIUS_METERS, estimated)),
    );
  }
  return DEFAULT_BRIEFING_RADIUS_METERS;
}

/**
 * Convert a center `[lng, lat]` and radius in meters into an unwrapped WGS84
 * bounding box `[west, south, east, north]`, preserving antimeridian crossings
 * (`east > 180` or `west < -180`) for {@link bboxIntersectsExtent}.
 */
export function radiusToBounds(
  center: readonly [number, number],
  radiusMeters: number,
): readonly [number, number, number, number] {
  const [lng, lat] = center;
  const clampedLat = Math.max(-90, Math.min(90, lat));
  const r = bodyLengthToEarth(Math.max(10, radiusMeters));
  const dLat = r / METERS_PER_DEGREE_LAT;
  const cosLat = Math.max(0.05, Math.cos((clampedLat * Math.PI) / 180));
  const dLng = Math.min(180, r / (METERS_PER_DEGREE_LAT * cosLat));
  const south = Math.max(-90, clampedLat - dLat);
  const north = Math.min(90, clampedLat + dLat);
  return [lng - dLng, south, lng + dLng, north];
}

interface NumericAccumulator {
  min: number;
  max: number;
  sum: number;
  count: number;
}

function trimMantissaZeros(formatted: string): string {
  const expIndex = formatted.search(/[eE]/);
  const mantissa = expIndex >= 0 ? formatted.slice(0, expIndex) : formatted;
  const exponent = expIndex >= 0 ? formatted.slice(expIndex) : "";
  const trimmed = mantissa.includes(".") ? mantissa.replace(/\.?0+$/, "") : mantissa;
  return `${trimmed}${exponent}`;
}

function formatBriefingNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Number.isInteger(value)) return String(value);
  const abs = Math.abs(value);
  if (abs >= 1000) return trimMantissaZeros(value.toFixed(1));
  if (abs >= 1) return trimMantissaZeros(value.toFixed(2));
  return trimMantissaZeros(value.toPrecision(3));
}

/** Identifier-like numeric fields whose sums/means are not meaningful measures. */
const IDENTIFIER_NUMERIC_FIELD_RE =
  /^(?:id|fid|gid|oid|ogc_fid|objectid|globalid|feature_?id)$|_id$/i;

function isIdentifierNumericField(field: string): boolean {
  return IDENTIFIER_NUMERIC_FIELD_RE.test(field.trim());
}

function summarizeNumericFields(
  propsList: ReadonlyArray<Record<string, unknown>>,
): readonly AreaNumericSummary[] {
  const buckets = new Map<string, NumericAccumulator>();
  for (const props of propsList) {
    for (const [key, value] of Object.entries(props)) {
      if (isIdentifierNumericField(key)) continue;
      if (typeof value === "number" && Number.isFinite(value)) {
        const acc = buckets.get(key);
        if (acc) {
          if (value < acc.min) acc.min = value;
          if (value > acc.max) acc.max = value;
          acc.sum += value;
          acc.count += 1;
        } else {
          buckets.set(key, { min: value, max: value, sum: value, count: 1 });
        }
      }
    }
  }
  const summaries: AreaNumericSummary[] = [];
  for (const [field, acc] of buckets.entries()) {
    if (acc.count === 0) continue;
    summaries.push({
      field,
      min: acc.min,
      max: acc.max,
      mean: acc.sum / acc.count,
      sum: acc.sum,
      count: acc.count,
    });
    if (summaries.length >= MAX_NUMERIC_SUMMARIES_PER_LAYER) break;
  }
  return summaries;
}

/**
 * Compute `[minX, minY, maxX, maxY]` for a single feature `index` directly from
 * a {@link GeoArrowBatch}'s contiguous typed-array coordinate buffer without
 * materializing any GeoJSON geometries.
 */
function computeGeoArrowFeatureBBox(
  batch: GeoArrowBatch,
  index: number,
  out: [number, number, number, number],
): boolean {
  const coords = batch.coordinates;
  const dim = batch.coordDimensions;

  if (batch.geometryType === "Point") {
    const off = index * dim;
    if (off + 1 >= coords.length) return false;
    const x = coords[off];
    const y = coords[off + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    out[0] = x;
    out[1] = y;
    out[2] = x;
    out[3] = y;
    return true;
  }

  let vStart = 0;
  let vEnd = 0;

  if (batch.geometryType === "MultiPoint" || batch.geometryType === "LineString") {
    const geomOffsets = batch.geomOffsets;
    if (!geomOffsets || index + 1 >= geomOffsets.length) return false;
    vStart = geomOffsets[index];
    vEnd = geomOffsets[index + 1];
  } else if (batch.geometryType === "Polygon" || batch.geometryType === "MultiLineString") {
    const geomOffsets = batch.geomOffsets;
    const ringOffsets = batch.ringOffsets;
    if (!geomOffsets || !ringOffsets || index + 1 >= geomOffsets.length) return false;
    const rStart = geomOffsets[index];
    const rEnd = geomOffsets[index + 1];
    if (rStart >= rEnd || rEnd >= ringOffsets.length) return false;
    vStart = ringOffsets[rStart];
    vEnd = ringOffsets[rEnd];
  } else if (batch.geometryType === "MultiPolygon") {
    const polyOffsets = batch.polygonOffsets;
    const geomOffsets = batch.geomOffsets;
    const ringOffsets = batch.ringOffsets;
    if (!polyOffsets || !geomOffsets || !ringOffsets || index + 1 >= polyOffsets.length) {
      return false;
    }
    const pStart = polyOffsets[index];
    const pEnd = polyOffsets[index + 1];
    if (pStart >= pEnd || pEnd >= geomOffsets.length) return false;
    const rStart = geomOffsets[pStart];
    const rEnd = geomOffsets[pEnd];
    if (rStart >= rEnd || rEnd >= ringOffsets.length) return false;
    vStart = ringOffsets[rStart];
    vEnd = ringOffsets[rEnd];
  }

  if (vStart >= vEnd) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const maxVertex = Math.floor(coords.length / dim);
  const clampedEnd = Math.min(vEnd, maxVertex);
  for (let v = Math.max(0, vStart); v < clampedEnd; v++) {
    const off = v * dim;
    const x = coords[off];
    const y = coords[off + 1];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (minX > maxX || minY > maxY) return false;
  out[0] = minX;
  out[1] = minY;
  out[2] = maxX;
  out[3] = maxY;
  return true;
}

/**
 * Compute numeric field summaries directly from a {@link GeoArrowBatch} for the
 * given matching feature indices, reading columnar typed arrays in-place when
 * present instead of allocating per-feature JS property objects.
 */
function summarizeGeoArrowNumericFields(
  batch: GeoArrowBatch,
  hitIndices: readonly number[],
): readonly AreaNumericSummary[] {
  if (hitIndices.length === 0) return [];

  if (batch.columns) {
    const { names, columns } = batch.columns;
    const summaries: AreaNumericSummary[] = [];
    for (let c = 0; c < columns.length && summaries.length < MAX_NUMERIC_SUMMARIES_PER_LAYER; c++) {
      if (isIdentifierNumericField(names[c])) continue;
      const col = columns[c];
      if (col.kind === "int32" || col.kind === "float64") {
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        let count = 0;
        for (let h = 0; h < hitIndices.length; h++) {
          const idx = hitIndices[h];
          if (!isColumnValueValid(col.nulls, idx)) continue;
          const v = col.values[idx];
          if (Number.isFinite(v)) {
            if (v < min) min = v;
            if (v > max) max = v;
            sum += v;
            count += 1;
          }
        }
        if (count > 0) {
          summaries.push({ field: names[c], min, max, mean: sum / count, sum, count });
        }
      } else if (col.kind === "json") {
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        let count = 0;
        for (let h = 0; h < hitIndices.length; h++) {
          const v = col.values[hitIndices[h]];
          if (typeof v === "number" && Number.isFinite(v)) {
            if (v < min) min = v;
            if (v > max) max = v;
            sum += v;
            count += 1;
          }
        }
        if (count > 0) {
          summaries.push({ field: names[c], min, max, mean: sum / count, sum, count });
        }
      }
    }
    return summaries;
  }

  if (batch.properties) {
    const hitProps: Record<string, unknown>[] = [];
    for (let h = 0; h < hitIndices.length; h++) {
      const props = batch.properties[hitIndices[h]];
      if (props) hitProps.push(props);
    }
    return summarizeNumericFields(hitProps);
  }

  return [];
}

/**
 * Scan a {@link GeoArrowBatch} directly against `extentTuple` without
 * materializing a GeoJSON `FeatureCollection`.
 */
function scanGeoArrowLayer(
  layer: GeoLibreLayer,
  batch: GeoArrowBatch,
  extentTuple: MapExtent,
): AreaLayerSummary | null {
  if (batch.featureCount === 0) return null;
  if (batch.bbox) {
    // Bypass aggregate rejection when the batch bbox touches +/-180 so
    // per-feature seam matching (e.g. a feature at +180 matching a query whose
    // west edge is -180) is never dropped prematurely.
    const touchesAntimeridian = batch.bbox[0] <= -180 || batch.bbox[2] >= 180;
    if (!touchesAntimeridian && !bboxIntersectsExtent(batch.bbox, extentTuple)) {
      return null;
    }
  }

  const hitIndices: number[] = [];
  const featureBBox: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < batch.featureCount; i++) {
    if (!computeGeoArrowFeatureBBox(batch, i, featureBBox)) continue;
    if (bboxIntersectsExtent(featureBBox, extentTuple)) {
      hitIndices.push(i);
    }
  }
  if (hitIndices.length === 0) return null;

  const sampleCount = Math.min(MAX_SAMPLE_FEATURES, hitIndices.length);
  const sampleProperties: Record<string, unknown>[] = [];
  for (let s = 0; s < sampleCount; s++) {
    sampleProperties.push(getGeoArrowFeatureProperties(batch, hitIndices[s]));
  }

  return {
    layerId: layer.id,
    layerName: layer.name,
    layerType: layer.type,
    spatiallyTested: true,
    intersectingCount: hitIndices.length,
    totalCount: batch.featureCount,
    sampleProperties,
    numericSummaries: summarizeGeoArrowNumericFields(batch, hitIndices),
  };
}

/** Build localized {@link AreaBriefingPreviewLabels} from an i18next `t` function. */
export function buildSpatialBriefingLabels(t: TFunction): AreaBriefingPreviewLabels {
  return {
    areaOverview: t("assistant.briefing.preview.areaOverview"),
    location: t("assistant.briefing.preview.location"),
    searchRadius: t("assistant.briefing.preview.searchRadius"),
    visibleLayers: t("assistant.briefing.preview.visibleLayers"),
    matchedFeatures: t("assistant.briefing.preview.matchedFeatures"),
    nearbySampleTitle: (layerName) =>
      t("assistant.briefing.preview.nearbySampleTitle", { layer: layerName }),
    numericSummaries: t("assistant.briefing.preview.numericSummaries"),
    columnLayer: t("assistant.briefing.preview.columnLayer"),
    columnField: t("assistant.briefing.preview.columnField"),
    columnCount: t("assistant.briefing.preview.columnCount"),
    columnMin: t("assistant.briefing.preview.columnMin"),
    columnMean: t("assistant.briefing.preview.columnMean"),
    columnMax: t("assistant.briefing.preview.columnMax"),
    columnSum: t("assistant.briefing.preview.columnSum"),
  };
}

/**
 * Synthesize an "Explain This Area" spatial briefing around `center` from all
 * visible project layers, including structured inline preview cards (with
 * numeric column summaries) and a concise Markdown prompt ready to send to the
 * AI Assistant.
 */
export function buildAreaBriefing(
  center: readonly [number, number],
  radiusMeters: number,
  layers: readonly GeoLibreLayer[],
  options?: { readonly labels?: Partial<AreaBriefingPreviewLabels> },
): AreaBriefing {
  const labels: AreaBriefingPreviewLabels = {
    ...DEFAULT_PREVIEW_LABELS,
    ...options?.labels,
  };
  const queryBounds = radiusToBounds(center, radiusMeters);
  const extentTuple: MapExtent = [queryBounds[0], queryBounds[1], queryBounds[2], queryBounds[3]];
  const summaries: AreaLayerSummary[] = [];
  let visibleLayerCount = 0;
  let totalIntersectingFeatures = 0;

  for (const layer of layers) {
    if (!layer.visible) continue;
    visibleLayerCount += 1;

    // Prefer direct GeoArrow buffer scanning to avoid materializing GeoJSON
    // FeatureCollections for large columnar/dataset-backed vector layers.
    const geoArrowBatch = resolveLayerGeoArrow(layer);
    if (geoArrowBatch) {
      const geoArrowSummary = scanGeoArrowLayer(layer, geoArrowBatch, extentTuple);
      if (geoArrowSummary) {
        totalIntersectingFeatures += geoArrowSummary.intersectingCount;
        summaries.push(geoArrowSummary);
      }
      continue;
    }

    if (layer.geojson) {
      const allFeatures = layer.geojson.features;
      const hits: Record<string, unknown>[] = [];
      for (const f of allFeatures) {
        const bbox = computeGeometryBBox(f.geometry);
        if (!bbox) continue;
        if (bboxIntersectsExtent(bbox, extentTuple)) {
          hits.push((f.properties ?? {}) as Record<string, unknown>);
        }
      }
      totalIntersectingFeatures += hits.length;
      if (hits.length > 0) {
        summaries.push({
          layerId: layer.id,
          layerName: layer.name,
          layerType: layer.type,
          spatiallyTested: true,
          intersectingCount: hits.length,
          totalCount: allFeatures.length,
          sampleProperties: hits.slice(0, MAX_SAMPLE_FEATURES),
          numericSummaries: summarizeNumericFields(hits),
        });
      }
      continue;
    }

    summaries.push({
      layerId: layer.id,
      layerName: layer.name,
      layerType: layer.type,
      spatiallyTested: false,
      intersectingCount: 0,
      totalCount: 0,
      sampleProperties: [],
      numericSummaries: [],
    });
  }

  const matchedVectorLayers = summaries.filter((s) => s.spatiallyTested);
  const contextOnlyLayers = summaries.filter((s) => !s.spatiallyTested);

  const previewCards: AssistantPreviewCard[] = [
    {
      kind: "kpi-row",
      title: labels.areaOverview,
      items: [
        { label: labels.location, value: `${center[1].toFixed(4)}, ${center[0].toFixed(4)}` },
        {
          label: labels.searchRadius,
          value:
            radiusMeters >= 1000
              ? `${(radiusMeters / 1000).toFixed(1)} km`
              : `${Math.round(radiusMeters)} m`,
        },
        { label: labels.visibleLayers, value: String(visibleLayerCount) },
        { label: labels.matchedFeatures, value: String(totalIntersectingFeatures) },
      ],
    },
  ];

  const firstVector = matchedVectorLayers.find((s) => s.sampleProperties.length > 0);
  if (firstVector) {
    const cols = Object.keys(firstVector.sampleProperties[0]).slice(0, 4);
    if (cols.length > 0) {
      previewCards.push({
        kind: "feature-table",
        title: labels.nearbySampleTitle(firstVector.layerName),
        columns: cols,
        rows: firstVector.sampleProperties.map((row) =>
          cols.map((c) => {
            const v = row[c];
            return v === null || v === undefined ? "" : String(v);
          }),
        ),
      });
    }
  }

  const numericRows: ReadonlyArray<string>[] = [];
  for (const layerSummary of matchedVectorLayers) {
    for (const stat of layerSummary.numericSummaries) {
      numericRows.push([
        layerSummary.layerName,
        stat.field,
        String(stat.count),
        formatBriefingNumber(stat.min),
        formatBriefingNumber(stat.mean),
        formatBriefingNumber(stat.max),
        formatBriefingNumber(stat.sum),
      ]);
    }
  }
  if (numericRows.length > 0) {
    previewCards.push({
      kind: "feature-table",
      title: labels.numericSummaries,
      columns: [
        labels.columnLayer,
        labels.columnField,
        labels.columnCount,
        labels.columnMin,
        labels.columnMean,
        labels.columnMax,
        labels.columnSum,
      ],
      rows: numericRows,
    });
  }

  const layerPromptLines: string[] = [];
  for (const s of matchedVectorLayers) {
    layerPromptLines.push(
      `- ${s.layerName} (${s.layerType}): ${s.intersectingCount} of ${s.totalCount} features nearby`,
    );
    for (const stat of s.numericSummaries) {
      layerPromptLines.push(
        `  - ${stat.field}: count=${stat.count}, min=${formatBriefingNumber(stat.min)}, mean=${formatBriefingNumber(stat.mean)}, max=${formatBriefingNumber(stat.max)}, sum=${formatBriefingNumber(stat.sum)}`,
      );
    }
  }

  const lines = [
    `Explain the area around (${center[1].toFixed(4)}, ${center[0].toFixed(4)}) within ${Math.round(radiusMeters)} m.`,
    `Matched vector layers (${matchedVectorLayers.length} of ${visibleLayerCount} visible):`,
    ...layerPromptLines,
    ...(contextOnlyLayers.length > 0
      ? [
          `Other visible non-vector layers (not spatially filtered):`,
          ...contextOnlyLayers.map((s) => `- ${s.layerName} (${s.layerType})`),
        ]
      : []),
  ];

  return {
    center,
    radiusMeters,
    queryBounds,
    visibleLayerCount,
    totalIntersectingFeatures,
    layers: summaries,
    previewCards,
    promptMarkdown: lines.join("\n"),
  };
}

/** Recorded AI assistant tool invocation for thread-to-workflow conversion. */
export interface AssistantToolInvocation {
  readonly id?: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** Parameter binding connecting a model step input to a reactive {@link AppParameter}. */
export interface AssistantStepParameterBinding {
  readonly stepId: string;
  readonly inputKey: string;
  readonly parameterId: string;
}

/** Draft reactive app + Model Builder workflow distilled from an AI chat thread. */
export interface AssistantWorkflowDraft {
  readonly model: ProcessingModel;
  readonly parameters: readonly AppParameter[];
  /** Explicit step-to-parameter links for binding reactive `AppParameter` sliders. */
  readonly parameterBindings: readonly AssistantStepParameterBinding[];
}

function numericSliderStep(absValue: number): number {
  if (absValue >= 100) return 10;
  if (absValue >= 1) return 1;
  return 0.01;
}

/**
 * Convert a sequence of executed AI Assistant tool calls into a reusable
 * Model Builder {@link ProcessingModel}, candidate reactive {@link AppParameter}
 * controls, and explicit `parameterBindings` (preserving unique parameter IDs
 * across repeated invocations of the same tool).
 */
export function extractWorkflowDraftFromAssistantTools(
  invocations: readonly AssistantToolInvocation[],
  options?: { name?: string },
): AssistantWorkflowDraft {
  const parameters: AppParameter[] = [];
  const parameterBindings: AssistantStepParameterBinding[] = [];
  const usedIds = new Set<string>();
  const steps: ProcessingModel["steps"] = [];

  const allocateParamId = (base: string): string => {
    const clean = base.replace(/[^a-zA-Z0-9_]/g, "_");
    if (!usedIds.has(clean)) {
      usedIds.add(clean);
      return clean;
    }
    let suffix = 2;
    while (usedIds.has(`${clean}_${suffix}`)) suffix += 1;
    const unique = `${clean}_${suffix}`;
    usedIds.add(unique);
    return unique;
  };

  invocations.forEach((inv, idx) => {
    const stepId = inv.id ?? `step_${idx + 1}`;
    const stepParams: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(inv.args)) {
      if (
        typeof val === "number" &&
        Number.isFinite(val) &&
        /distance|radius|tolerance|width|threshold|limit|bins/i.test(key)
      ) {
        const paramId = allocateParamId(`${inv.toolName}_${key}`);
        const abs = Math.abs(val);
        const step = numericSliderStep(abs);
        const max = abs > 0 ? Math.max(step, Number((abs * 4).toPrecision(4))) : 100;
        const min = val < 0 ? -max : 0;
        parameters.push({
          id: paramId,
          label: `${inv.toolName}: ${key}`,
          type: "number",
          value: val,
          defaultValue: val,
          min,
          max,
          step,
        });
        parameterBindings.push({ stepId, inputKey: key, parameterId: paramId });
        // Keep executable numeric default on the model step while binding it via parameterBindings
        stepParams[key] = val;
      } else {
        stepParams[key] = val;
      }
    }
    steps.push({
      id: stepId,
      toolId: inv.toolName,
      parameters: stepParams,
    });
  });

  const model: ProcessingModel = {
    id: `assistant-model-${Date.now()}`,
    name: options?.name?.trim() || "AI Assistant Workflow",
    steps,
  };

  return { model, parameters, parameterBindings };
}

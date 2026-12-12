/**
 * Proactive Spatial AI Copilot helpers:
 *   1. "Explain This Area" spatial briefing synthesizer collecting nearby vector
 *      features (inline GeoJSON or GeoArrow/dataset-backed), numeric summaries,
 *      and visible layer inventory around a clicked point (including antimeridian).
 *   2. Inline visual preview card descriptors (`kpi-row`, `feature-table`, `sparkline`)
 *      rendered inside AI chat responses.
 *   3. One-click conversion of an AI assistant tool-call history into a reactive
 *      `AppParameter[]` + `ProcessingModel` workflow draft with explicit bindings.
 */

import {
  geoArrowToFeatureCollection,
  getVectorDataset,
  type AppParameter,
  type GeoLibreLayer,
  type ProcessingModel,
} from "@geolibre/core";
import type { Feature, Geometry } from "geojson";
import { bboxIntersectsExtent, computeGeometryBBox } from "./dashboard-brush";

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
  readonly numericSummaries: ReadonlyArray<{
    readonly field: string;
    readonly min: number;
    readonly max: number;
    readonly mean: number;
  }>;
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

const METERS_PER_DEGREE_LAT = 111_320;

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
  const r = Math.max(10, radiusMeters);
  const dLat = r / METERS_PER_DEGREE_LAT;
  const cosLat = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  const dLng = Math.min(180, r / (METERS_PER_DEGREE_LAT * cosLat));
  return [lng - dLng, Math.max(-89.9, lat - dLat), lng + dLng, Math.min(89.9, lat + dLat)];
}

function summarizeNumericFields(
  propsList: ReadonlyArray<Record<string, unknown>>,
): AreaLayerSummary["numericSummaries"] {
  const buckets = new Map<string, number[]>();
  for (const props of propsList) {
    for (const [key, value] of Object.entries(props)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        const arr = buckets.get(key) ?? [];
        arr.push(value);
        buckets.set(key, arr);
      }
    }
  }
  const summaries: Array<{ field: string; min: number; max: number; mean: number }> = [];
  for (const [field, vals] of buckets.entries()) {
    if (vals.length === 0) continue;
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const v of vals) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    summaries.push({ field, min, max, mean: sum / vals.length });
  }
  return summaries.slice(0, 4);
}

function resolveVectorFeatures(
  layer: GeoLibreLayer,
): ReadonlyArray<Feature<Geometry | null>> | null {
  if (layer.geojson) return layer.geojson.features;
  if (layer.geoarrow) {
    return geoArrowToFeatureCollection(layer.geoarrow).features;
  }
  if (layer.datasetId) {
    const batch = getVectorDataset(layer.datasetId);
    if (batch) return geoArrowToFeatureCollection(batch).features;
  }
  return null;
}

/**
 * Synthesize an "Explain This Area" spatial briefing around `center` from all
 * visible project layers, including structured inline preview cards and a
 * concise Markdown prompt ready to send to the AI Assistant.
 */
export function buildAreaBriefing(
  center: readonly [number, number],
  radiusMeters: number,
  layers: readonly GeoLibreLayer[],
): AreaBriefing {
  const queryBounds = radiusToBounds(center, radiusMeters);
  const extentTuple: [number, number, number, number] = [
    queryBounds[0],
    queryBounds[1],
    queryBounds[2],
    queryBounds[3],
  ];
  const summaries: AreaLayerSummary[] = [];
  let visibleLayerCount = 0;
  let totalIntersectingFeatures = 0;

  for (const layer of layers) {
    if (!layer.visible) continue;
    visibleLayerCount += 1;
    const allFeatures = resolveVectorFeatures(layer);
    if (allFeatures) {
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
          sampleProperties: hits.slice(0, 5),
          numericSummaries: summarizeNumericFields(hits),
        });
      }
    } else {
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
  }

  const matchedVectorLayers = summaries.filter((s) => s.spatiallyTested);
  const contextOnlyLayers = summaries.filter((s) => !s.spatiallyTested);

  const previewCards: AssistantPreviewCard[] = [
    {
      kind: "kpi-row",
      title: "Area Overview",
      items: [
        { label: "Location", value: `${center[1].toFixed(4)}, ${center[0].toFixed(4)}` },
        {
          label: "Search Radius",
          value:
            radiusMeters >= 1000
              ? `${(radiusMeters / 1000).toFixed(1)} km`
              : `${Math.round(radiusMeters)} m`,
        },
        { label: "Visible Layers", value: String(visibleLayerCount) },
        { label: "Matched Features", value: String(totalIntersectingFeatures) },
      ],
    },
  ];

  const firstVector = matchedVectorLayers.find((s) => s.sampleProperties.length > 0);
  if (firstVector) {
    const cols = Object.keys(firstVector.sampleProperties[0]).slice(0, 4);
    if (cols.length > 0) {
      previewCards.push({
        kind: "feature-table",
        title: `${firstVector.layerName} (nearby sample)`,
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

  const lines = [
    `Explain the area around (${center[1].toFixed(4)}, ${center[0].toFixed(4)}) within ${Math.round(radiusMeters)} m.`,
    `Matched vector layers (${matchedVectorLayers.length} of ${visibleLayerCount} visible):`,
    ...matchedVectorLayers.map(
      (s) =>
        `- ${s.layerName} (${s.layerType}): ${s.intersectingCount} of ${s.totalCount} features nearby`,
    ),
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

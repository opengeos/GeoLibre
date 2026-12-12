/**
 * Proactive Spatial AI Copilot helpers:
 *   1. "Explain This Area" spatial briefing synthesizer collecting nearby vector
 *      features, numeric summaries, and layer inventory around a clicked point.
 *   2. Inline visual preview card descriptors (`kpi-row`, `feature-table`, `sparkline`)
 *      rendered inside AI chat responses.
 *   3. One-click conversion of an AI assistant tool-call history into a reactive
 *      `AppParameter[]` + `ProcessingModel` workflow draft.
 */

import type { AppParameter, GeoLibreLayer, ProcessingModel } from "@geolibre/core";
import { computeGeometryBBox } from "./dashboard-brush";

/** One layer's spatial summary inside an "Explain This Area" briefing. */
export interface AreaLayerSummary {
  readonly layerId: string;
  readonly layerName: string;
  readonly layerType: string;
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
  readonly totalIntersectingFeatures: number;
  readonly layers: readonly AreaLayerSummary[];
  readonly previewCards: readonly AssistantPreviewCard[];
  readonly promptMarkdown: string;
}

const METERS_PER_DEGREE_LAT = 111_320;

/**
 * Convert a center `[lng, lat]` and radius in meters into a WGS84 bounding box
 * `[west, south, east, north]`.
 */
export function radiusToBounds(
  center: readonly [number, number],
  radiusMeters: number,
): readonly [number, number, number, number] {
  const [lng, lat] = center;
  const r = Math.max(10, radiusMeters);
  const dLat = r / METERS_PER_DEGREE_LAT;
  const cosLat = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  const dLng = r / (METERS_PER_DEGREE_LAT * cosLat);
  return [
    Math.max(-180, lng - dLng),
    Math.max(-89.9, lat - dLat),
    Math.min(180, lng + dLng),
    Math.min(89.9, lat + dLat),
  ];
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
  const [west, south, east, north] = queryBounds;
  const summaries: AreaLayerSummary[] = [];
  let totalIntersectingFeatures = 0;

  for (const layer of layers) {
    if (!layer.visible) continue;
    if (layer.geojson) {
      const allFeatures = layer.geojson.features;
      const hits: Record<string, unknown>[] = [];
      for (const f of allFeatures) {
        const bbox = computeGeometryBBox(f.geometry);
        if (!bbox) continue;
        const [minX, minY, maxX, maxY] = bbox;
        if (maxX >= west && minX <= east && maxY >= south && minY <= north) {
          hits.push((f.properties ?? {}) as Record<string, unknown>);
        }
      }
      totalIntersectingFeatures += hits.length;
      if (hits.length > 0) {
        summaries.push({
          layerId: layer.id,
          layerName: layer.name,
          layerType: layer.type,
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
        intersectingCount: 0,
        totalCount: 0,
        sampleProperties: [],
        numericSummaries: [],
      });
    }
  }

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
        { label: "Visible Layers", value: String(summaries.length) },
        { label: "Matched Features", value: String(totalIntersectingFeatures) },
      ],
    },
  ];

  const firstVector = summaries.find((s) => s.sampleProperties.length > 0);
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
    `Visible layers intersecting or covering this area (${summaries.length}):`,
    ...summaries.map((s) =>
      s.totalCount > 0
        ? `- ${s.layerName} (${s.layerType}): ${s.intersectingCount} of ${s.totalCount} features nearby`
        : `- ${s.layerName} (${s.layerType})`,
    ),
  ];

  return {
    center,
    radiusMeters,
    queryBounds,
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

/** Draft reactive app + Model Builder workflow distilled from an AI chat thread. */
export interface AssistantWorkflowDraft {
  readonly model: ProcessingModel;
  readonly parameters: readonly AppParameter[];
}

/**
 * Convert a sequence of executed AI Assistant tool calls into a reusable
 * Model Builder {@link ProcessingModel} and candidate reactive {@link AppParameter}
 * controls (e.g. numeric distance/radius sliders and SQL filter inputs).
 */
export function extractWorkflowDraftFromAssistantTools(
  invocations: readonly AssistantToolInvocation[],
  options?: { name?: string },
): AssistantWorkflowDraft {
  const parameters: AppParameter[] = [];
  const seenParamIds = new Set<string>();
  const steps: ProcessingModel["steps"] = [];

  const registerNumericParam = (id: string, label: string, value: number) => {
    if (seenParamIds.has(id)) return;
    seenParamIds.add(id);
    const abs = Math.abs(value);
    const max = abs > 0 ? Math.ceil(abs * 4) : 100;
    const min = value < 0 ? -max : 0;
    parameters.push({
      id,
      label,
      type: "number",
      value,
      defaultValue: value,
      min,
      max,
      step: max > 100 ? 10 : 1,
    });
  };

  invocations.forEach((inv, idx) => {
    const stepId = inv.id ?? `step_${idx + 1}`;
    const stepParams: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(inv.args)) {
      stepParams[key] = val;
      if (
        typeof val === "number" &&
        Number.isFinite(val) &&
        /distance|radius|tolerance|width|threshold|limit|bins/i.test(key)
      ) {
        const paramId = `${inv.toolName}_${key}`.replace(/[^a-zA-Z0-9_]/g, "_");
        registerNumericParam(paramId, `${inv.toolName}: ${key}`, val);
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

  return { model, parameters };
}

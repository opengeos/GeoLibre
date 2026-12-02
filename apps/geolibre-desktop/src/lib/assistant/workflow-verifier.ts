/**
 * Reproducible Plan-Execute-Verify workflows for GeoLibre's AI Assistant.
 *
 * Provides:
 * 1. Intermediate layer sanity checks (CRS validity, feature counts, null/empty
 *    geometries, per-field null rates, geometry type homogeneity, spatial extent).
 * 2. Standardized provenance attachment on output layers (`metadata.provenance`).
 * 3. Reproducible Jupyter Notebook (`.ipynb` v4.5) generation from any editable
 *    Model Builder DAG so multi-step spatial analysis is auditable and shareable.
 */

import {
  detectNonGeographicCoordinates,
  geoArrowToFeatureCollection,
  resolveLayerGeoArrow,
  type GeoLibreLayer,
  type ProcessingModel,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { projectedGeoJsonCrs } from "../crs-utils";

export interface LayerFieldNullRate {
  field: string;
  nullCount: number;
  nullRatio: number;
}

export interface LayerSanityReport {
  layerId: string;
  layerName: string;
  passed: boolean;
  severity: "ok" | "warning" | "error";
  featureCount: number;
  nullGeometryCount: number;
  emptyGeometryCount: number;
  invalidCoordCount: number;
  geometryTypes: string[];
  declaredCrs: string | null;
  nonGeographicCrs: boolean;
  bounds: [number, number, number, number] | null;
  highNullFields: LayerFieldNullRate[];
  warnings: string[];
  errors: string[];
}

export interface WorkflowProvenanceStep {
  stepKey: string;
  algorithmId: string;
  parameters: Record<string, unknown>;
  outputFeatureCount?: number;
  sanityPassed?: boolean;
}

export interface WorkflowProvenance {
  workflowName: string;
  modelId: string;
  executedAt: string;
  inputLayerIds: string[];
  inputLayerNames: string[];
  steps: WorkflowProvenanceStep[];
  outputSanity: {
    passed: boolean;
    featureCount: number;
    warnings: string[];
  };
  notebookIncluded: boolean;
}

interface CoordTraversalState {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  valid: number;
  invalid: number;
  outOfWgs84: boolean;
}

function collectCoordsBounds(coords: unknown, state: CoordTraversalState): void {
  if (!Array.isArray(coords) || coords.length === 0) return;
  if (typeof coords[0] === "number") {
    const x = coords[0];
    const y = coords[1];
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      Number.isFinite(x) &&
      Number.isFinite(y)
    ) {
      state.valid += 1;
      if (x < state.minX) state.minX = x;
      if (y < state.minY) state.minY = y;
      if (x > state.maxX) state.maxX = x;
      if (y > state.maxY) state.maxY = y;
      if (Math.abs(x) > 180.5 || Math.abs(y) > 90.5) {
        state.outOfWgs84 = true;
      }
    } else {
      state.invalid += 1;
    }
    return;
  }
  for (let i = 0; i < coords.length; i++) {
    collectCoordsBounds(coords[i], state);
  }
}

function inspectGeometryRecursive(
  geom: { type: string; coordinates?: unknown; geometries?: unknown[] },
  geomTypes: Set<string>,
  state: CoordTraversalState,
): void {
  if (geom.type === "GeometryCollection") {
    if (Array.isArray(geom.geometries)) {
      for (const child of geom.geometries) {
        if (child && typeof child === "object" && "type" in child) {
          inspectGeometryRecursive(
            child as { type: string; coordinates?: unknown; geometries?: unknown[] },
            geomTypes,
            state,
          );
        }
      }
    }
    return;
  }
  geomTypes.add(geom.type);
  collectCoordsBounds(geom.coordinates, state);
}

/**
 * Inspect a vector layer or FeatureCollection for CRS issues, empty results,
 * null geometries, non-finite coordinates, mixed geometry types, and high-null
 * attribute columns.
 */
function isFeatureCollectionTarget(
  target:
    | Pick<GeoLibreLayer, "id" | "name" | "geojson" | "datasetId" | "geoarrow">
    | FeatureCollection,
): target is FeatureCollection {
  return "type" in target && target.type === "FeatureCollection";
}

export function inspectLayerSanity(
  target:
    | Pick<GeoLibreLayer, "id" | "name" | "geojson" | "datasetId" | "geoarrow">
    | FeatureCollection,
  options?: { layerId?: string; layerName?: string; nullThreshold?: number },
): LayerSanityReport {
  const isFc = isFeatureCollectionTarget(target);
  const layerId = options?.layerId ?? (isFc ? "collection" : target.id);
  const layerName = options?.layerName ?? (isFc ? "FeatureCollection" : target.name);
  const nullThreshold = options?.nullThreshold ?? 0.5;
  const fc: FeatureCollection | null = isFc
    ? target
    : target.geojson
      ? target.geojson
      : (() => {
          const batch = resolveLayerGeoArrow(target);
          return batch ? (geoArrowToFeatureCollection(batch) as FeatureCollection) : null;
        })();

  const warnings: string[] = [];
  const errors: string[] = [];

  if (!fc) {
    errors.push(`Layer "${layerName}" has no readable vector features.`);
    return {
      layerId,
      layerName,
      passed: false,
      severity: "error",
      featureCount: 0,
      nullGeometryCount: 0,
      emptyGeometryCount: 0,
      invalidCoordCount: 0,
      geometryTypes: [],
      declaredCrs: null,
      nonGeographicCrs: false,
      bounds: null,
      highNullFields: [],
      warnings,
      errors,
    };
  }

  const features = fc.features ?? [];
  const featureCount = features.length;
  const declaredCrs = projectedGeoJsonCrs(fc) ?? null;
  const nonGeo = detectNonGeographicCoordinates(fc);

  let nullGeometryCount = 0;
  let emptyGeometryCount = 0;
  const geomTypes = new Set<string>();
  const coordState: CoordTraversalState = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    valid: 0,
    invalid: 0,
    outOfWgs84: false,
  };
  const fieldNames = new Set<string>();
  const nonNullCounts = new Map<string, number>();

  for (const feature of features) {
    const g = feature?.geometry;
    if (!g) {
      nullGeometryCount += 1;
    } else {
      const prevValid = coordState.valid;
      const prevInvalid = coordState.invalid;
      inspectGeometryRecursive(g, geomTypes, coordState);
      if (coordState.valid === prevValid && coordState.invalid === prevInvalid) {
        emptyGeometryCount += 1;
      }
    }
    const props = feature?.properties;
    if (props && typeof props === "object") {
      for (const [k, v] of Object.entries(props)) {
        fieldNames.add(k);
        if (v !== null && v !== undefined && v !== "") {
          nonNullCounts.set(k, (nonNullCounts.get(k) ?? 0) + 1);
        }
      }
    }
  }
  const nonGeographicCrs = Boolean(nonGeo) || coordState.outOfWgs84;

  const highNullFields: LayerFieldNullRate[] = [];
  if (featureCount > 0) {
    for (const field of [...fieldNames].sort()) {
      const present = nonNullCounts.get(field) ?? 0;
      const nullCount = featureCount - present;
      const nullRatio = nullCount / featureCount;
      if (nullRatio >= nullThreshold) {
        highNullFields.push({
          field,
          nullCount,
          nullRatio: Number(nullRatio.toFixed(3)),
        });
      }
    }
  }

  if (featureCount === 0) {
    warnings.push(`Layer "${layerName}" produced 0 features.`);
  }
  if (nonGeographicCrs) {
    errors.push(
      `Layer "${layerName}" appears to contain projected/non-geographic coordinates outside WGS84 bounds.`,
    );
  }
  if (declaredCrs) {
    warnings.push(`Layer "${layerName}" declares non-WGS84 CRS (${declaredCrs}).`);
  }
  if (nullGeometryCount > 0) {
    warnings.push(`Layer "${layerName}" has ${nullGeometryCount} feature(s) with null geometry.`);
  }
  if (emptyGeometryCount > 0) {
    warnings.push(
      `Layer "${layerName}" has ${emptyGeometryCount} feature(s) with empty coordinates.`,
    );
  }
  if (coordState.invalid > 0) {
    errors.push(`Layer "${layerName}" has ${coordState.invalid} non-finite coordinate(s).`);
  }
  if (geomTypes.size > 1) {
    warnings.push(
      `Layer "${layerName}" mixes multiple geometry types (${[...geomTypes].join(", ")}).`,
    );
  }
  if (highNullFields.length > 0) {
    warnings.push(
      `High null rate (>= ${Math.round(nullThreshold * 100)}%) in field(s): ${highNullFields
        .map((f) => `${f.field} (${Math.round(f.nullRatio * 100)}%)`)
        .join(", ")}.`,
    );
  }

  const bounds: [number, number, number, number] | null =
    coordState.minX !== Infinity
      ? [coordState.minX, coordState.minY, coordState.maxX, coordState.maxY]
      : null;

  const severity: "ok" | "warning" | "error" =
    errors.length > 0 ? "error" : warnings.length > 0 ? "warning" : "ok";

  return {
    layerId,
    layerName,
    passed: errors.length === 0,
    severity,
    featureCount,
    nullGeometryCount,
    emptyGeometryCount,
    invalidCoordCount: coordState.invalid,
    geometryTypes: [...geomTypes].sort(),
    declaredCrs,
    nonGeographicCrs,
    bounds,
    highNullFields,
    warnings,
    errors,
  };
}

/** Merge a standardized {@link WorkflowProvenance} block onto layer metadata. */
export function attachWorkflowProvenance(
  metadata: Record<string, unknown> | undefined,
  provenance: WorkflowProvenance,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    provenance,
  };
}

export interface JupyterNotebookCell {
  id: string;
  cell_type: "markdown" | "code";
  metadata: Record<string, unknown>;
  source: string[];
  outputs?: unknown[];
  execution_count?: number | null;
}

export interface JupyterNotebookDocument {
  nbformat: 4;
  nbformat_minor: 5;
  metadata: {
    kernelspec: { display_name: string; language: string; name: string };
    language_info: { name: string };
    geolibre: { modelId: string; modelName: string; generatedAt: string };
  };
  cells: JupyterNotebookCell[];
}

function toNotebookSource(lines: string[]): string[] {
  return lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
}

function sanitizeCommentText(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ");
}

/** Serialize a JSON-compatible JS value as a valid Python literal expression. */
export function toPythonLiteral(value: unknown, indent = 0): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "None";
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((v) => toPythonLiteral(v, indent + 2));
    return `[${items.join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    const pad = " ".repeat(indent + 2);
    const closePad = " ".repeat(indent);
    const lines = entries.map(
      ([k, v]) => `${pad}${JSON.stringify(k)}: ${toPythonLiteral(v, indent + 2)}`,
    );
    return `{\n${lines.join(",\n")}\n${closePad}}`;
  }
  return "None";
}

/**
 * Emit a reproducible Jupyter Notebook (`.ipynb` v4.5) representing a validated
 * GeoLibre Model Builder DAG with executable step invocations and sanity checks.
 */
export function generateWorkflowNotebook(
  model: ProcessingModel,
  options?: {
    inputLayerNames?: Record<string, string>;
    generatedAt?: string;
  },
): JupyterNotebookDocument {
  const generatedAt = options?.generatedAt ?? new Date().toISOString();
  const cells: JupyterNotebookCell[] = [];
  let cellIndex = 0;
  const nextCellId = (prefix: string) => `${prefix}-${++cellIndex}`;

  const stepSummary = model.steps
    .map((s, idx) => `${idx + 1}. \`${s.toolId}\` (${sanitizeCommentText(s.id)})`)
    .join("\n");

  cells.push({
    id: nextCellId("md"),
    cell_type: "markdown",
    metadata: {},
    source: toNotebookSource([
      `# ${sanitizeCommentText(model.name)}`,
      "",
      `Reproducible geospatial workflow generated by GeoLibre AI Assistant on \`${generatedAt}\`.`,
      "",
      "## Pipeline Steps",
      stepSummary || "_No steps defined._",
    ]),
  });

  cells.push({
    id: nextCellId("init"),
    cell_type: "code",
    metadata: {},
    execution_count: null,
    outputs: [],
    source: toNotebookSource([
      "import geolibre",
      "",
      "m = geolibre.Map()",
      `WORKFLOW_MODEL = ${toPythonLiteral({
        id: model.id,
        name: model.name,
        stepCount: model.steps.length,
      })}`,
      "step_outputs = {}",
      "current_layer_id = None",
      "print(f\"Initialized reproducible workflow: {WORKFLOW_MODEL['name']}\")",
    ]),
  });

  if (options?.inputLayerNames && Object.keys(options.inputLayerNames).length > 0) {
    const lines = [
      "# Declared input layers",
      `INPUT_LAYERS = ${toPythonLiteral(options.inputLayerNames)}`,
      "current_layer_id = next(iter(INPUT_LAYERS.keys()), None)",
    ];
    for (const [id, name] of Object.entries(options.inputLayerNames)) {
      lines.push(`# - ${sanitizeCommentText(name)} (layer_id=${JSON.stringify(id)})`);
    }
    cells.push({
      id: nextCellId("inputs"),
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toNotebookSource(lines),
    });
  }

  for (let i = 0; i < model.steps.length; i++) {
    const step = model.steps[i];
    const varName = `step_${i + 1}_result`;
    const inputParam = step.inputParam ?? "layer";
    cells.push({
      id: nextCellId(`step-${i + 1}`),
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toNotebookSource([
        `# Step ${i + 1}: ${sanitizeCommentText(step.id)} (${sanitizeCommentText(step.toolId)})`,
        `step_${i + 1}_params = ${toPythonLiteral(step.parameters ?? {})}`,
        `if current_layer_id is not None and ${JSON.stringify(inputParam)} not in step_${i + 1}_params:`,
        `    step_${i + 1}_params[${JSON.stringify(inputParam)}] = current_layer_id`,
        `${varName} = m.run_algorithm(${JSON.stringify(step.toolId)}, step_${i + 1}_params)`,
        `assert ${varName} is not None, "Processing step returned no output"`,
        `step_${i + 1}_layer_ids = ${varName}.get("resultLayerIds") or []`,
        `if step_${i + 1}_layer_ids:`,
        `    current_layer_id = step_${i + 1}_layer_ids[0]`,
        `    step_outputs[${JSON.stringify(step.id)}] = current_layer_id`,
        `print("Completed step ${i + 1}:", ${JSON.stringify(step.toolId)}, "->", current_layer_id)`,
      ]),
    });
  }

  cells.push({
    id: nextCellId("summary"),
    cell_type: "markdown",
    metadata: {},
    source: toNotebookSource([
      "## Verification & Audit Trail",
      "Run `verify_layer_sanity` on intermediate and final vector outputs in GeoLibre (or inspect feature counts and CRS in Python) to confirm pipeline integrity.",
    ]),
  });

  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: "Python 3",
        language: "python",
        name: "python3",
      },
      language_info: {
        name: "python",
      },
      geolibre: {
        modelId: model.id,
        modelName: model.name,
        generatedAt,
      },
    },
    cells,
  };
}

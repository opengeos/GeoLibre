// Reactive geospatial dataflow executor.
//
// Evaluates derived layers (`vector-tool`, `sql-query`, `model-graph`) in
// topological order using `@geolibre/processing` background workers and
// DuckDB-WASM, with cancellation support, multi-hop propagation, and a
// lightweight runtime status store that stays outside undo/redo history.

import type { FeatureCollection } from "geojson";
import {
  DEFAULT_LAYER_STYLE,
  getEffectiveLayerDerivation,
  interpolateSqlParameters,
  resolveToolParametersWithBindings,
  type AppParameter,
  type GeoLibreLayer,
  type ModelGraphNode,
  type ProcessingModel,
  type ReactiveRecomputePlan,
} from "@geolibre/core";
import {
  getVectorTool,
  runAlgorithmCapture,
  runModelGraph,
  type DuckDbCapability,
  type ModelToolDescriptor,
  type ModelValue,
} from "@geolibre/processing";

export type ReactiveRunStatus = "idle" | "computing" | "error";

export interface ReactiveLayerStatus {
  status: ReactiveRunStatus;
  durationMs?: number;
  error?: string;
  updatedAt?: number;
}

// ---------------------------------------------------------------------------
// Runtime status registry (outside Zustand / undo history)
// ---------------------------------------------------------------------------

const statusByLayer = new Map<string, ReactiveLayerStatus>();
const statusListeners = new Set<() => void>();
let statusSnapshot: ReadonlyMap<string, ReactiveLayerStatus> = new Map();

function emitStatusChange(): void {
  statusSnapshot = new Map(statusByLayer);
  for (const listener of statusListeners) listener();
}

export function getReactiveLayerStatus(layerId: string): ReactiveLayerStatus | undefined {
  return statusByLayer.get(layerId);
}

export function getReactiveStatusSnapshot(): ReadonlyMap<string, ReactiveLayerStatus> {
  return statusSnapshot;
}

export function setReactiveLayerStatus(layerId: string, next: ReactiveLayerStatus): void {
  statusByLayer.set(layerId, next);
  emitStatusChange();
}

export function clearReactiveStatuses(): void {
  if (statusByLayer.size === 0) return;
  statusByLayer.clear();
  emitStatusChange();
}

export function subscribeReactiveStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

// ---------------------------------------------------------------------------
// Derived layer execution
// ---------------------------------------------------------------------------

export interface ReactiveSqlRunner {
  (sql: string, layers: GeoLibreLayer[]): Promise<{ geojson: FeatureCollection | null }>;
}

export interface ReactiveExecutorOptions {
  /** Current project layers snapshot. */
  layers: GeoLibreLayer[];
  /** Current project app parameters. */
  appParameters: readonly AppParameter[];
  /** Saved project models (needed for `model-graph` derivations). */
  models?: readonly ProcessingModel[];
  /** Optional DuckDB capability for vector tools requiring DuckDB. */
  duckdb?: DuckDbCapability;
  /** Optional custom SQL runner (defaults to lazy-loaded DuckDB `runSqlQuery`). */
  runSql?: ReactiveSqlRunner;
  /** Optional map viewport bounds provider. */
  viewportBounds?: () => [number, number, number, number] | null;
  /** Abort signal for cancelling superseded recompute passes. */
  signal?: AbortSignal;
  /** Optional logger for tool diagnostics. */
  log?: (message: string) => void;
}

function makeSyntheticGeoJsonLayer(
  id: string,
  name: string,
  geojson: FeatureCollection,
): GeoLibreLayer {
  return {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible: false,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson,
  };
}

function applyModelParameterBindings(
  nodes: readonly ModelGraphNode[],
  bindings: Record<string, string> | undefined,
  paramsById: ReadonlyMap<string, AppParameter>,
): ModelGraphNode[] {
  if (!bindings || Object.keys(bindings).length === 0) {
    return nodes.map((node) => ({ ...node }));
  }
  return nodes.map((node) => {
    if (node.kind !== "tool") return { ...node };
    const nextParams = { ...(node.parameters ?? {}) };
    let changed = false;
    for (const [bindingKey, appParamId] of Object.entries(bindings)) {
      const dotIdx = bindingKey.indexOf(".");
      if (dotIdx <= 0) continue;
      const targetNodeId = bindingKey.slice(0, dotIdx);
      const paramKey = bindingKey.slice(dotIdx + 1);
      if (targetNodeId !== node.id || !paramKey) continue;
      const param = paramsById.get(appParamId);
      if (!param) continue;
      nextParams[paramKey] = param.value;
      changed = true;
    }
    return changed ? { ...node, parameters: nextParams } : { ...node };
  });
}

function resolveVectorModelDescriptor(
  provider: string | undefined,
  toolId: string | undefined,
): ModelToolDescriptor | undefined {
  if (provider !== "vector" || !toolId) return undefined;
  const tool = getVectorTool(toolId);
  if (!tool) return undefined;
  const inputs = tool.parameters
    .filter((p) => p.type === "layer")
    .map((p) => ({
      id: p.id,
      label: p.label,
      kind: "vector" as const,
      required: p.required,
    }));
  const parameters = tool.parameters.filter((p) => p.type !== "layer");
  return {
    key: `vector:${tool.id}`,
    provider: "vector",
    toolId: tool.id,
    name: tool.name,
    group: tool.group ?? "Vector",
    description: tool.description,
    inputs,
    outputs: [{ id: "out", label: "Output", kind: "vector" }],
    parameters,
  };
}

/**
 * Recompute one derived layer against the provided layers and parameters.
 * Returns the freshly computed FeatureCollection (possibly empty when a filter
 * or spatial clip matches zero features).
 */
export async function executeDerivedLayer(
  layer: GeoLibreLayer,
  options: ReactiveExecutorOptions,
): Promise<FeatureCollection> {
  const derivation = getEffectiveLayerDerivation(layer);
  if (!derivation) {
    throw new Error(`Layer "${layer.name}" has no reactive derivation.`);
  }
  const paramsById = new Map(options.appParameters.map((p) => [p.id, p] as const));
  const log = options.log ?? (() => undefined);

  if (derivation.kind === "vector-tool") {
    const tool = getVectorTool(derivation.toolId);
    if (!tool) {
      throw new Error(`Unknown vector tool "${derivation.toolId}".`);
    }
    // Check if an optional AOI-bound overlay parameter was cleared (value === null):
    // in that case, pass through the primary input layer's features untouched.
    if (derivation.parameterBindings) {
      for (const [toolParamKey, appParamId] of Object.entries(derivation.parameterBindings)) {
        const boundParam = paramsById.get(appParamId);
        if (boundParam?.type === "aoi" && boundParam.value === null && toolParamKey !== "layer") {
          const primaryLayerId = derivation.parameters.layer;
          if (typeof primaryLayerId === "string") {
            const primary = options.layers.find((l) => l.id === primaryLayerId);
            if (primary?.geojson) {
              return {
                type: "FeatureCollection",
                features: primary.geojson.features.slice(),
              };
            }
          }
        }
      }
    }

    const { parameters, syntheticLayers } = resolveToolParametersWithBindings(
      derivation,
      paramsById,
      undefined,
      tool.parameters,
    );
    const effectiveLayers =
      syntheticLayers.length > 0
        ? [
            ...options.layers,
            ...syntheticLayers.map((s) => makeSyntheticGeoJsonLayer(s.id, s.name, s.geojson)),
          ]
        : options.layers;

    const captured = await runAlgorithmCapture(tool, parameters, {
      layers: effectiveLayers,
      log,
      duckdb: options.duckdb,
      viewportBounds: options.viewportBounds,
      signal: options.signal,
    });
    return captured ?? { type: "FeatureCollection", features: [] };
  }

  if (derivation.kind === "sql-query") {
    const interpolatedSql = interpolateSqlParameters(derivation.sql, paramsById);
    const sourceLayers = options.layers.filter((candidate) => candidate.id !== layer.id);
    const runSql: ReactiveSqlRunner =
      options.runSql ??
      (async (sql, layers) => {
        const { runSqlQuery } = await import("./sql-workspace");
        return runSqlQuery(sql, layers);
      });
    const result = await runSql(interpolatedSql, sourceLayers);
    if (!result.geojson) {
      throw new Error(`SQL derivation for "${layer.name}" did not return a geometry column.`);
    }
    return result.geojson;
  }

  if (derivation.kind === "model-graph") {
    const model = options.models?.find((m) => m.id === derivation.modelId);
    if (!model?.graph) {
      throw new Error(
        `Model "${derivation.modelId}" not found for reactive layer "${layer.name}".`,
      );
    }
    const boundGraph = {
      nodes: applyModelParameterBindings(
        model.graph.nodes,
        derivation.parameterBindings,
        paramsById,
      ),
      edges: model.graph.edges,
    };

    const capturedOutputs = new Map<string, FeatureCollection>();
    await runModelGraph(boundGraph, {
      resolveDescriptor: resolveVectorModelDescriptor,
      resolveInput: async (layerId) => {
        const found = options.layers.find((l) => l.id === layerId);
        return found?.geojson ? { kind: "vector", geojson: found.geojson } : null;
      },
      executeTool: async ({ node, descriptor, inputs, signal }) => {
        if (descriptor.provider !== "vector") {
          throw new Error(
            `Reactive model execution only supports vector tools (got ${descriptor.provider}).`,
          );
        }
        const tool = getVectorTool(descriptor.toolId);
        if (!tool) throw new Error(`Unknown tool "${descriptor.toolId}".`);
        const synthetic: GeoLibreLayer[] = [];
        const parameters: Record<string, unknown> = { ...(node.parameters ?? {}) };
        for (const [portId, val] of Object.entries(inputs)) {
          if (val.kind === "vector") {
            const synId = `__geolibre_reactive_model_${node.id}_${portId}`;
            synthetic.push(makeSyntheticGeoJsonLayer(synId, portId, val.geojson));
            parameters[portId] = synId;
          } else if (
            val.kind === "number" ||
            val.kind === "string" ||
            val.kind === "boolean" ||
            val.kind === "any"
          ) {
            parameters[portId] = val.value;
          }
        }
        const output = await runAlgorithmCapture(tool, parameters, {
          layers: [...options.layers, ...synthetic],
          log,
          duckdb: options.duckdb,
          viewportBounds: options.viewportBounds,
          signal,
        });
        const fc: FeatureCollection = output ?? { type: "FeatureCollection", features: [] };
        return { out: { kind: "vector", geojson: fc } as ModelValue };
      },
      emitOutput: (name, value, node) => {
        if (value.kind !== "vector") return;
        capturedOutputs.set(node.id, value.geojson);
        capturedOutputs.set(name, value.geojson);
      },
      log,
      signal: options.signal,
    });

    const target = capturedOutputs.get(derivation.outputNodeId);
    if (!target) {
      throw new Error(`Model "${model.name}" did not emit output "${derivation.outputNodeId}".`);
    }
    return target;
  }

  throw new Error(`Unsupported layer derivation kind.`);
}

export interface ReactivePlanExecutionResult {
  updated: Array<{ layerId: string; geojson: FeatureCollection; durationMs: number }>;
  errors: Array<{ layerId: string; error: string }>;
  cancelled: boolean;
}

/**
 * Execute every derived layer in `plan.orderedLayerIds` in topological order,
 * propagating each layer's freshly computed GeoJSON to downstream layers in the
 * same pass.
 */
export async function executeReactivePlan(
  plan: ReactiveRecomputePlan,
  options: ReactiveExecutorOptions & {
    onLayerStart?: (layerId: string) => void;
    onLayerComputed?: (layerId: string, geojson: FeatureCollection, durationMs: number) => void;
    onLayerError?: (layerId: string, error: string) => void;
  },
): Promise<ReactivePlanExecutionResult> {
  const updated: ReactivePlanExecutionResult["updated"] = [];
  const errors: ReactivePlanExecutionResult["errors"] = [];

  if (plan.orderedLayerIds.length === 0) {
    return { updated, errors, cancelled: false };
  }

  const workingLayers = options.layers.slice();
  const indexById = new Map(workingLayers.map((l, idx) => [l.id, idx] as const));

  for (const layerId of plan.orderedLayerIds) {
    if (options.signal?.aborted) {
      return { updated, errors, cancelled: true };
    }
    const idx = indexById.get(layerId);
    if (idx === undefined) continue;
    const layer = workingLayers[idx];

    options.onLayerStart?.(layerId);
    setReactiveLayerStatus(layerId, { status: "computing" });
    const startMs = performance.now();

    try {
      const geojson = await executeDerivedLayer(layer, {
        ...options,
        layers: workingLayers,
      });
      if (options.signal?.aborted) {
        return { updated, errors, cancelled: true };
      }
      const durationMs = Math.round(performance.now() - startMs);
      workingLayers[idx] = { ...layer, geojson, datasetId: undefined, geoarrow: undefined };
      setReactiveLayerStatus(layerId, {
        status: "idle",
        durationMs,
        updatedAt: Date.now(),
      });
      updated.push({ layerId, geojson, durationMs });
      options.onLayerComputed?.(layerId, geojson, durationMs);
    } catch (err) {
      if (options.signal?.aborted) {
        return { updated, errors, cancelled: true };
      }
      const message = err instanceof Error ? err.message : String(err);
      setReactiveLayerStatus(layerId, {
        status: "error",
        error: message,
        updatedAt: Date.now(),
      });
      errors.push({ layerId, error: message });
      options.onLayerError?.(layerId, message);
    }
  }

  return { updated, errors, cancelled: false };
}

// Reactive geospatial dataflow executor.
//
// Evaluates derived layers (`vector-tool`, `sql-query`, `model-graph`) in
// topological order using `@geolibre/processing` background workers and
// DuckDB-WASM, with cancellation support, multi-hop propagation, and a
// lightweight runtime status store that stays outside undo/redo history.

import type { FeatureCollection } from "geojson";
import {
  DEFAULT_LAYER_STYLE,
  buildReactiveDependencyGraph,
  coerceBoundParameterValue,
  extractDerivationDependencies,
  getEffectiveLayerDerivation,
  hasDisallowedAutomaticSqlAccess,
  interpolateSqlParameters,
  materializeLayerGeoJson,
  parseCrsTransformMetadata,
  resolveToolParametersWithBindings,
  type AppParameter,
  type CrsTransformMetadataRecord,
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
  /** Optional i18n key under `appControls.errors.*` for user-facing localization. */
  errorKey?: string;
  /** Interpolation params for `errorKey`. */
  errorParams?: Record<string, string | number>;
  updatedAt?: number;
}

class ReactiveExecutionError extends Error {
  readonly errorKey: string;
  readonly errorParams?: Record<string, string | number>;

  constructor(
    errorKey: string,
    fallbackMessage: string,
    errorParams?: Record<string, string | number>,
  ) {
    super(fallbackMessage);
    this.name = "ReactiveExecutionError";
    this.errorKey = errorKey;
    this.errorParams = errorParams;
  }
}

/** Return the set of layer-typed parameter IDs for a registered vector tool. */
export function getVectorToolLayerParamKeys(toolId: string): ReadonlySet<string> | undefined {
  const tool = getVectorTool(toolId);
  if (!tool) return undefined;
  return new Set(
    tool.parameters.filter((p) => p.type === "layer" || p.type === "layers").map((p) => p.id),
  );
}

/**
 * Live derived layers computed, directly or through other derived layers,
 * from `layerId`, in project order. Removing `layerId` stops all of them
 * updating, so the remove confirmation lists them.
 */
export function findReactiveDependentLayers(
  layerId: string,
  layers: readonly GeoLibreLayer[],
  appParameters: readonly AppParameter[] = [],
  models: readonly ProcessingModel[] = [],
): GeoLibreLayer[] {
  const graph = buildReactiveDependencyGraph(layers, appParameters, models, {
    getToolLayerParamKeys: getVectorToolLayerParamKeys,
  });
  const dependents = new Set<string>();
  const queue = [layerId];
  for (let head = 0; head < queue.length; head++) {
    for (const downstreamId of graph.dependentsByLayer.get(queue[head]) ?? []) {
      if (downstreamId === layerId || dependents.has(downstreamId)) continue;
      dependents.add(downstreamId);
      queue.push(downstreamId);
    }
  }
  return layers.filter((layer) => dependents.has(layer.id));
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

export function deleteReactiveLayerStatus(layerId: string): void {
  if (!statusByLayer.delete(layerId)) return;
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
  (
    sql: string,
    layers: GeoLibreLayer[],
    signal?: AbortSignal,
  ): Promise<{ geojson: FeatureCollection | null }>;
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
  /**
   * Optional CRS transformation guard invoked when a reactive `reproject`
   * layer's `source_crs` changes away from its confirmed record.
   */
  confirmCrsTransform?: (
    sourceCrs: string,
    layerName: string,
    signal?: AbortSignal,
  ) => Promise<{ proceed: boolean; record: CrsTransformMetadataRecord | null }>;
  /** Internal callback used by `executeReactivePlan` to carry updated CRS records. */
  onCrsTransformResolved?: (
    layerId: string,
    record: CrsTransformMetadataRecord | null,
    sourceExpression?: string | null,
  ) => void;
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
): {
  nodes: ModelGraphNode[];
  syntheticLayers: GeoLibreLayer[];
  boundPortsByNode: Map<string, Set<string>>;
  clearedAoiPortsByNode: Map<string, Array<{ portId: string; paramId: string }>>;
} {
  const syntheticLayers: GeoLibreLayer[] = [];
  const syntheticByParamId = new Map<string, string>();
  const boundPortsByNode = new Map<string, Set<string>>();
  const clearedAoiPortsByNode = new Map<string, Array<{ portId: string; paramId: string }>>();

  const markBoundPort = (nodeId: string, portId: string) => {
    let set = boundPortsByNode.get(nodeId);
    if (!set) {
      set = new Set();
      boundPortsByNode.set(nodeId, set);
    }
    set.add(portId);
  };

  const transformNodes = (list: readonly ModelGraphNode[]): ModelGraphNode[] =>
    list.map((node) => {
      const nextBody = node.body
        ? { ...node.body, nodes: transformNodes(node.body.nodes) }
        : undefined;

      if (node.kind !== "tool" || !bindings || Object.keys(bindings).length === 0) {
        return nextBody ? { ...node, body: nextBody } : { ...node };
      }

      const tool = node.provider === "vector" && node.toolId ? getVectorTool(node.toolId) : null;
      const expectedTypeById = tool
        ? new Map(tool.parameters.map((def) => [def.id, def.type] as const))
        : null;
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

        markBoundPort(node.id, paramKey);

        if (param.type === "aoi") {
          if (param.value) {
            let synId = syntheticByParamId.get(appParamId);
            if (!synId) {
              synId = `__geolibre_param_aoi_${appParamId}`;
              syntheticByParamId.set(appParamId, synId);
              syntheticLayers.push(
                makeSyntheticGeoJsonLayer(synId, param.label, {
                  type: "FeatureCollection",
                  features: [
                    {
                      type: "Feature",
                      properties: { parameterId: param.id, label: param.label },
                      geometry: param.value,
                    },
                  ],
                }),
              );
            }
            nextParams[paramKey] = synId;
          } else {
            delete nextParams[paramKey];
            const paramDef = tool?.parameters.find((p) => p.id === paramKey);
            if (paramDef?.type === "layer" && paramKey !== "layer") {
              const listForNode = clearedAoiPortsByNode.get(node.id) ?? [];
              listForNode.push({ portId: paramKey, paramId: param.id });
              clearedAoiPortsByNode.set(node.id, listForNode);
            }
          }
          changed = true;
        } else if (param.type === "date-range") {
          nextParams[paramKey] = [param.value[0], param.value[1]];
          changed = true;
        } else {
          nextParams[paramKey] = coerceBoundParameterValue(
            param.value,
            expectedTypeById?.get(paramKey),
          );
          changed = true;
        }
      }

      if (changed || nextBody) {
        return {
          ...node,
          ...(changed ? { parameters: nextParams } : {}),
          ...(nextBody ? { body: nextBody } : {}),
        };
      }
      return { ...node };
    });

  return {
    nodes: transformNodes(nodes),
    syntheticLayers,
    boundPortsByNode,
    clearedAoiPortsByNode,
  };
}

function hasOutputNodeWithId(nodes: readonly ModelGraphNode[], targetId: string): boolean {
  for (const node of nodes) {
    if (node.kind === "output" && node.id === targetId) return true;
    if (node.body && hasOutputNodeWithId(node.body.nodes, targetId)) return true;
  }
  return false;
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
    throw new ReactiveExecutionError(
      "appControls.errors.noDerivation",
      `Layer "${layer.name}" has no reactive derivation.`,
      { layer: layer.name },
    );
  }

  const paramsById = new Map(options.appParameters.map((p) => [p.id, p] as const));
  const log = options.log ?? (() => {});

  if (derivation.kind === "vector-tool") {
    const tool = getVectorTool(derivation.toolId);
    if (!tool) {
      throw new ReactiveExecutionError(
        "appControls.errors.unknownTool",
        `Unknown vector tool "${derivation.toolId}".`,
        { tool: derivation.toolId },
      );
    }
    // When a cleared AOI control (value === null) is bound to a secondary
    // layer-typed overlay parameter (e.g. `clip.overlay` or `select-by-location.overlay`),
    // pass through the primary input layer's features untouched.
    if (derivation.parameterBindings) {
      for (const [toolParamKey, appParamId] of Object.entries(derivation.parameterBindings)) {
        const boundParam = paramsById.get(appParamId);
        const paramDef = tool.parameters.find((p) => p.id === toolParamKey);
        if (
          boundParam?.type === "aoi" &&
          boundParam.value === null &&
          paramDef?.type === "layer" &&
          toolParamKey !== "layer"
        ) {
          const primaryLayerId = derivation.parameters.layer;
          if (typeof primaryLayerId === "string") {
            const primary = options.layers.find((l) => l.id === primaryLayerId);
            const primaryGeojson = materializeLayerGeoJson(primary);
            if (primary && primaryGeojson) {
              log(
                `AOI parameter "${boundParam.id}" is cleared; passing "${primary.name}" through "${tool.name}" unchanged.`,
              );
              return {
                type: "FeatureCollection",
                features: primaryGeojson.features.slice(),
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

    // A deleted input layer must fail loudly: the tool would only log and add
    // no result, and the `?? empty` fallback below would publish that as a
    // successful zero-feature recompute, wiping the derived layer's last good
    // result with no error status.
    const knownLayerIds = new Set(effectiveLayers.map((l) => l.id));
    for (const paramDef of tool.parameters) {
      if (paramDef.type !== "layer" && paramDef.type !== "layers") continue;
      const value = parameters[paramDef.id];
      const ids = (Array.isArray(value) ? value : [value]).filter(
        (id): id is string => typeof id === "string" && id !== "",
      );
      if (ids.some((id) => !knownLayerIds.has(id))) {
        throw new ReactiveExecutionError(
          "appControls.errors.missingInputLayer",
          `An input layer of "${layer.name}" is no longer in the project.`,
          { layer: layer.name },
        );
      }
    }

    // Reconfirm CRS transformation when a reactive `reproject` layer's bound
    // `source_crs` expression changes away from its previously confirmed
    // expression (comparing the exact raw expression rather than display ID so
    // distinct WKT definitions sharing an EPSG authority still reconfirm).
    if (tool.id === "reproject") {
      const sourceCrsParam = String(parameters.source_crs ?? "").trim();
      const existingRecord = parseCrsTransformMetadata(layer.metadata);
      const confirmedExpression =
        typeof layer.metadata.crsTransformSourceExpression === "string"
          ? layer.metadata.crsTransformSourceExpression.trim()
          : (existingRecord?.sourceCrs.trim() ?? "");
      if (sourceCrsParam) {
        const crsChanged =
          !confirmedExpression ||
          confirmedExpression.toUpperCase() !== sourceCrsParam.toUpperCase();
        if (crsChanged) {
          if (options.confirmCrsTransform) {
            const check = await options.confirmCrsTransform(
              sourceCrsParam,
              layer.name,
              options.signal,
            );
            if (options.signal?.aborted) {
              throw new DOMException("Recompute aborted", "AbortError");
            }
            if (!check.proceed) {
              throw new ReactiveExecutionError(
                "crsTransform.warning.cancelledLog",
                `Reprojection of "${layer.name}" was cancelled after CRS transformation warning.`,
              );
            }
            options.onCrsTransformResolved?.(layer.id, check.record, sourceCrsParam);
          } else if (existingRecord || confirmedExpression) {
            options.onCrsTransformResolved?.(layer.id, null, null);
          }
        }
      } else if (existingRecord || confirmedExpression) {
        options.onCrsTransformResolved?.(layer.id, null, null);
      }
    }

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
    if (options.signal?.aborted) {
      throw new DOMException("Query aborted", "AbortError");
    }
    const interpolatedSql = interpolateSqlParameters(derivation.sql, paramsById);
    // Enforce local-layers-only access for automatic reactive SQL derivations:
    // reject remote URIs, external file/network reader functions (including
    // concatenated URLs), and external commands so shared projects cannot
    // exfiltrate local layer data on slider interaction.
    if (hasDisallowedAutomaticSqlAccess(interpolatedSql)) {
      throw new ReactiveExecutionError(
        "appControls.errors.sqlRemoteDisallowed",
        `Reactive SQL derivation for "${layer.name}" cannot access external files or remote URLs automatically.`,
        { layer: layer.name },
      );
    }
    const sourceLayers = options.layers.filter((candidate) => candidate.id !== layer.id);
    const runSql: ReactiveSqlRunner =
      options.runSql ??
      (async (sql, layers, signal) => {
        const { runSqlQuery } = await import("./sql-workspace");
        return runSqlQuery(sql, layers, signal, { allowExternalAccess: false });
      });
    const result = await runSql(interpolatedSql, sourceLayers, options.signal);
    if (!result.geojson) {
      throw new ReactiveExecutionError(
        "appControls.errors.sqlNoGeometry",
        `SQL derivation for "${layer.name}" did not return a geometry column.`,
        { layer: layer.name },
      );
    }
    return result.geojson;
  }

  if (derivation.kind === "model-graph") {
    const model = options.models?.find((m) => m.id === derivation.modelId);
    if (!model?.graph) {
      throw new ReactiveExecutionError(
        "appControls.errors.modelNotFound",
        `Model "${derivation.modelId}" not found for reactive layer "${layer.name}".`,
        { model: derivation.modelId, layer: layer.name },
      );
    }
    const bound = applyModelParameterBindings(
      model.graph.nodes,
      derivation.parameterBindings,
      paramsById,
    );
    const boundGraph = {
      nodes: bound.nodes,
      edges: model.graph.edges,
    };

    const capturedOutputsById = new Map<string, FeatureCollection>();
    const capturedOutputsByName = new Map<string, FeatureCollection>();
    const graphResult = await runModelGraph(boundGraph, {
      resolveDescriptor: resolveVectorModelDescriptor,
      resolveInput: async (layerId) => {
        const found = options.layers.find((l) => l.id === layerId);
        const geojson = materializeLayerGeoJson(found);
        return geojson ? { kind: "vector", geojson } : null;
      },
      executeTool: async ({ node, descriptor, inputs, signal }) => {
        if (descriptor.provider !== "vector") {
          throw new ReactiveExecutionError(
            "appControls.errors.modelUnsupportedProvider",
            `Reactive model execution only supports vector tools (got ${descriptor.provider}).`,
            { provider: descriptor.provider },
          );
        }
        const tool = getVectorTool(descriptor.toolId);
        if (!tool) {
          throw new ReactiveExecutionError(
            "appControls.errors.unknownTool",
            `Unknown vector tool "${descriptor.toolId}".`,
            { tool: descriptor.toolId },
          );
        }

        // Apply cleared-AOI pass-through consistently with vector-tool derivations
        // when a secondary layer-typed input is bound to a cleared AOI parameter.
        const clearedAois = bound.clearedAoiPortsByNode.get(node.id);
        if (clearedAois && clearedAois.length > 0 && inputs.layer?.kind === "vector") {
          log(
            `AOI parameter "${clearedAois[0].paramId}" is cleared; passing primary input through "${tool.name}" unchanged.`,
          );
          return {
            out: {
              kind: "vector",
              geojson: {
                type: "FeatureCollection",
                features: inputs.layer.geojson.features.slice(),
              },
            } as ModelValue,
          };
        }

        const synthetic: GeoLibreLayer[] = [...bound.syntheticLayers];
        const parameters: Record<string, unknown> = { ...(node.parameters ?? {}) };
        const explicitlyBoundPorts = bound.boundPortsByNode.get(node.id);
        for (const [portId, val] of Object.entries(inputs)) {
          // Explicit parameter bindings take precedence over wired graph edges
          // so a bound control is never silently overwritten at runtime.
          if (explicitlyBoundPorts?.has(portId)) continue;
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
        capturedOutputsById.set(node.id, value.geojson);
        capturedOutputsByName.set(name, value.geojson);
      },
      log,
      signal: options.signal,
    });

    // If outputNodeId matches a declared output node in the model graph, only
    // resolve by node ID so a skipped branch can never silently fall back to
    // another branch whose display name happens to match.
    const declaredById = hasOutputNodeWithId(model.graph.nodes, derivation.outputNodeId);
    const target = declaredById
      ? capturedOutputsById.get(derivation.outputNodeId)
      : (capturedOutputsById.get(derivation.outputNodeId) ??
        capturedOutputsByName.get(derivation.outputNodeId));
    if (!target) {
      if (graphResult.error?.message) {
        throw new ReactiveExecutionError(
          "appControls.errors.modelFailed",
          graphResult.error.message,
          {
            message: graphResult.error.message,
          },
        );
      }
      throw new ReactiveExecutionError(
        "appControls.errors.modelMissingOutput",
        `Model "${model.name}" did not emit output "${derivation.outputNodeId}".`,
        { model: model.name, output: derivation.outputNodeId },
      );
    }
    return target;
  }

  throw new ReactiveExecutionError(
    "appControls.errors.unsupportedDerivation",
    "Unsupported layer derivation kind.",
  );
}

export interface ReactivePlanExecutionResult {
  updated: Array<{
    layerId: string;
    geojson: FeatureCollection;
    durationMs: number;
    crsTransform?: CrsTransformMetadataRecord | null;
    crsTransformSourceExpression?: string | null;
  }>;
  errors: Array<{ layerId: string; error: string }>;
  blocked: Array<{ layerId: string; reason: string }>;
  cancelled: boolean;
}

/**
 * Execute every derived layer in `plan.orderedLayerIds` in topological order,
 * propagating each layer's freshly computed GeoJSON to downstream layers in the
 * same pass. If an upstream derived layer fails, its downstream dependents are
 * marked blocked and skipped (preserving their last successful result) while
 * independent branches continue running.
 */
export async function executeReactivePlan(
  plan: ReactiveRecomputePlan,
  options: ReactiveExecutorOptions & {
    onLayerStart?: (layerId: string) => void;
    onLayerComputed?: (layerId: string, geojson: FeatureCollection, durationMs: number) => void;
    onLayerError?: (layerId: string, error: string) => void;
    onLayerBlocked?: (layerId: string, reason: string) => void;
    isStatusCurrent?: () => boolean;
  },
): Promise<ReactivePlanExecutionResult> {
  const updated: ReactivePlanExecutionResult["updated"] = [];
  const errors: ReactivePlanExecutionResult["errors"] = [];
  const blocked: ReactivePlanExecutionResult["blocked"] = [];

  if (plan.orderedLayerIds.length === 0) {
    return { updated, errors, blocked, cancelled: false };
  }

  const workingLayers = options.layers.slice();
  const indexById = new Map(workingLayers.map((l, idx) => [l.id, idx] as const));
  const failedOrBlockedIds = new Set<string>();
  const canWriteStatus = () => !options.signal?.aborted && (options.isStatusCurrent?.() ?? true);

  for (const layerId of plan.orderedLayerIds) {
    if (options.signal?.aborted) {
      return { updated, errors, blocked, cancelled: true };
    }
    const idx = indexById.get(layerId);
    if (idx === undefined) continue;
    const layer = workingLayers[idx];

    // Do not compute or publish downstream layers whose effective upstream failed in this pass.
    const deps = extractDerivationDependencies(layer, workingLayers, options.models ?? [], {
      appParameters: options.appParameters,
      getToolLayerParamKeys: getVectorToolLayerParamKeys,
    });
    const blockedByUpstream = deps.upstreamLayerIds.find((upId) => failedOrBlockedIds.has(upId));
    if (blockedByUpstream !== undefined) {
      const upstreamName =
        workingLayers.find((candidate) => candidate.id === blockedByUpstream)?.name ??
        blockedByUpstream;
      const reason = `Skipped because upstream layer "${upstreamName}" failed.`;
      failedOrBlockedIds.add(layerId);
      if (canWriteStatus()) {
        setReactiveLayerStatus(layerId, {
          status: "error",
          error: reason,
          errorKey: "appControls.errors.upstreamFailed",
          errorParams: { upstream: upstreamName },
          updatedAt: Date.now(),
        });
      }
      blocked.push({ layerId, reason });
      options.onLayerBlocked?.(layerId, reason);
      continue;
    }

    options.onLayerStart?.(layerId);
    if (canWriteStatus()) {
      setReactiveLayerStatus(layerId, { status: "computing" });
    }
    const startMs = performance.now();

    try {
      let resolvedCrsTransform: CrsTransformMetadataRecord | null | undefined;
      let resolvedSourceExpression: string | null | undefined;
      const geojson = await executeDerivedLayer(layer, {
        ...options,
        layers: workingLayers,
        onCrsTransformResolved: (resolvedLayerId, record, sourceExpression) => {
          if (resolvedLayerId === layerId) {
            resolvedCrsTransform = record;
            resolvedSourceExpression = sourceExpression;
          }
        },
      });
      if (options.signal?.aborted) {
        return { updated, errors, blocked, cancelled: true };
      }
      const durationMs = Math.round(performance.now() - startMs);
      const nextMetadata =
        resolvedCrsTransform === undefined && resolvedSourceExpression === undefined
          ? layer.metadata
          : (() => {
              const copy = { ...layer.metadata };
              if (resolvedCrsTransform === null) delete copy.crsTransform;
              else if (resolvedCrsTransform !== undefined) copy.crsTransform = resolvedCrsTransform;
              if (resolvedSourceExpression === null) delete copy.crsTransformSourceExpression;
              else if (resolvedSourceExpression !== undefined) {
                copy.crsTransformSourceExpression = resolvedSourceExpression;
              }
              return copy;
            })();
      workingLayers[idx] = {
        ...layer,
        geojson,
        datasetId: undefined,
        geoarrow: undefined,
        metadata: nextMetadata,
      };
      if (canWriteStatus()) {
        setReactiveLayerStatus(layerId, {
          status: "idle",
          durationMs,
          updatedAt: Date.now(),
        });
      }
      updated.push({
        layerId,
        geojson,
        durationMs,
        ...(resolvedCrsTransform !== undefined ? { crsTransform: resolvedCrsTransform } : {}),
        ...(resolvedSourceExpression !== undefined
          ? { crsTransformSourceExpression: resolvedSourceExpression }
          : {}),
      });
      options.onLayerComputed?.(layerId, geojson, durationMs);
    } catch (err) {
      if (options.signal?.aborted) {
        return { updated, errors, blocked, cancelled: true };
      }
      const message = err instanceof Error ? err.message : String(err);
      const errorKey = err instanceof ReactiveExecutionError ? err.errorKey : undefined;
      const errorParams = err instanceof ReactiveExecutionError ? err.errorParams : undefined;
      failedOrBlockedIds.add(layerId);
      if (canWriteStatus()) {
        setReactiveLayerStatus(layerId, {
          status: "error",
          error: message,
          ...(errorKey ? { errorKey, errorParams } : {}),
          updatedAt: Date.now(),
        });
      }
      errors.push({ layerId, error: message });
      options.onLayerError?.(layerId, message);
    }
  }

  return { updated, errors, blocked, cancelled: false };
}

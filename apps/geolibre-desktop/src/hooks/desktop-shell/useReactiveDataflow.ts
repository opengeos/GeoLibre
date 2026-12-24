import { useEffect, useRef, type RefObject } from "react";
import {
  buildReactiveDependencyGraph,
  computeDerivationFingerprint,
  getEffectiveLayerDerivation,
  orderAffectedSubgraph,
  planReactiveRecompute,
  useAppStore,
  withoutHistory,
  type AppParameter,
  type GeoLibreLayer,
  type ProcessingModel,
  type ReactiveDependencyGraph,
  type ReactiveRecomputePlan,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { createDuckDbCapability } from "../../lib/duckdb-processing";
import { lazyChunk } from "../../lib/lazy-chunk";
import {
  clearReactiveStatuses,
  deleteReactiveLayerStatus,
  getReactiveLayerStatus,
  setReactiveLayerStatus,
} from "../../lib/reactive-layers";
import { confirmCrsTransformPlacement } from "../useCrsTransformWarning";

const REACTIVE_DEBOUNCE_MS = 120;

const loadReactiveExecutor = lazyChunk(
  "The live layer executor",
  () => import("../../lib/reactive-executor"),
);

interface ActiveRunState {
  seq: number;
  startFingerprints: Map<string, string>;
  plannedIds: Set<string>;
}

/**
 * Given a set of derived layers whose direct inputs changed, return a
 * topological execution plan covering those layers plus all transitive
 * downstream derived layers, plus any currently-failed upstream ancestors so
 * downstream layers never run against stale geometry from a failed upstream.
 */
function buildAffectedPlan(
  graph: ReactiveDependencyGraph,
  directlyDirtyIds: ReadonlySet<string>,
  failedLayerIds: ReadonlySet<string>,
): ReactiveRecomputePlan {
  const downstream = planReactiveRecompute(graph, directlyDirtyIds);
  const allAffected = new Set<string>(directlyDirtyIds);
  for (const id of downstream.orderedLayerIds) allAffected.add(id);
  for (const id of downstream.cycleLayerIds) allAffected.add(id);
  for (const id of downstream.blockedByCycleLayerIds ?? []) allAffected.add(id);

  // Pull in any failed upstream ancestors of affected layers AND the full
  // downstream path from each failed ancestor so intermediate layers (e.g. B in
  // A -> B -> C) stay in topological order and stay blocked if A fails again.
  if (failedLayerIds.size > 0) {
    const failedAncestors = new Set<string>();
    const ancestorQueue = [...allAffected];
    const visitedAncestors = new Set<string>(allAffected);
    for (let head = 0; head < ancestorQueue.length; head++) {
      const current = ancestorQueue[head];
      const deps = graph.dependenciesByLayer.get(current);
      if (!deps) continue;
      for (const upId of deps.upstreamLayerIds) {
        if (visitedAncestors.has(upId)) continue;
        visitedAncestors.add(upId);
        ancestorQueue.push(upId);
        if (failedLayerIds.has(upId)) {
          failedAncestors.add(upId);
          allAffected.add(upId);
        }
      }
    }
    if (failedAncestors.size > 0) {
      const fromFailed = planReactiveRecompute(graph, failedAncestors);
      for (const id of fromFailed.orderedLayerIds) allAffected.add(id);
      for (const id of fromFailed.cycleLayerIds) allAffected.add(id);
      for (const id of fromFailed.blockedByCycleLayerIds ?? []) allAffected.add(id);
    }
  }

  return orderAffectedSubgraph(graph, allAffected);
}

function snapshotFingerprintsForGraph(
  graph: ReactiveDependencyGraph,
  layers: readonly GeoLibreLayer[],
  appParameters: readonly AppParameter[],
  models: readonly ProcessingModel[],
): Map<string, string> {
  const layersById = new Map(layers.map((l) => [l.id, l] as const));
  const paramsById = new Map(appParameters.map((p) => [p.id, p] as const));
  const modelsById = new Map(models.map((m) => [m.id, m] as const));
  const out = new Map<string, string>();
  for (const id of graph.derivedLayerIds) {
    const layer = layersById.get(id);
    const deps = graph.dependenciesByLayer.get(id);
    if (!layer || !deps) continue;
    out.set(id, computeDerivationFingerprint(layer, deps, layersById, paramsById, modelsById));
  }
  return out;
}

function hasAnyActiveDerivation(layers: readonly GeoLibreLayer[]): boolean {
  for (const layer of layers) {
    const derivation = getEffectiveLayerDerivation(layer);
    if (derivation && derivation.autoUpdate !== false) return true;
  }
  return false;
}

interface LayerGraphInputSlice {
  id: string;
  name: string;
  type: unknown;
  geojson: unknown;
  datasetId: unknown;
  timeFilter: unknown;
  quickFilters: unknown;
  filterExpression: unknown;
  derivation: unknown;
  sourceKind: unknown;
  sqlQuery: unknown;
}

interface ReactiveGraphInputsSnapshot {
  layers: LayerGraphInputSlice[];
  appParameters: readonly AppParameter[];
  models: readonly ProcessingModel[];
}

function captureGraphInputsSnapshot(
  layers: readonly GeoLibreLayer[],
  appParameters: readonly AppParameter[],
  models: readonly ProcessingModel[],
): ReactiveGraphInputsSnapshot {
  return {
    layers: layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      type: layer.type,
      geojson: layer.geojson,
      datasetId: layer.datasetId,
      timeFilter: layer.timeFilter,
      quickFilters: layer.quickFilters,
      filterExpression: layer.filterExpression,
      derivation: layer.derivation,
      sourceKind: layer.metadata?.sourceKind,
      sqlQuery: layer.metadata?.sqlQuery,
    })),
    appParameters,
    models,
  };
}

function isSameGraphInputsSnapshot(
  prev: ReactiveGraphInputsSnapshot | null,
  layers: readonly GeoLibreLayer[],
  appParameters: readonly AppParameter[],
  models: readonly ProcessingModel[],
): boolean {
  if (!prev) return false;
  if (!Object.is(prev.appParameters, appParameters) || !Object.is(prev.models, models)) {
    return false;
  }
  if (prev.layers.length !== layers.length) return false;
  for (let i = 0; i < layers.length; i++) {
    const a = prev.layers[i];
    const b = layers[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.type !== b.type ||
      !Object.is(a.geojson, b.geojson) ||
      !Object.is(a.datasetId, b.datasetId) ||
      !Object.is(a.timeFilter, b.timeFilter) ||
      !Object.is(a.quickFilters, b.quickFilters) ||
      !Object.is(a.filterExpression, b.filterExpression) ||
      !Object.is(a.derivation, b.derivation) ||
      !Object.is(a.sourceKind, b.metadata?.sourceKind) ||
      !Object.is(a.sqlQuery, b.metadata?.sqlQuery)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Live reactive dataflow coordinator mounted once in `DesktopShell`.
 *
 * Watches project layers, `appParameters`, and `models`. Whenever an upstream
 * layer's data/filters or a bound parameter value changes, debounces rapid
 * slider drags, cancels any stale in-flight worker run, recomputes only the
 * affected downstream subgraph in topological order, and batch-commits updated
 * features via `withoutHistory` so undo/redo stays clean and multi-hop chains
 * execute each hop once per trigger.
 */
export function useReactiveDataflow(mapControllerRef: RefObject<MapEngine | null>): void {
  const layers = useAppStore((s) => s.layers);
  const appParameters = useAppStore((s) => s.appParameters);
  const models = useAppStore((s) => s.models);
  const projectLoadCount = useAppStore((s) => s.projectLoadCount);

  const lastFingerprintsRef = useRef<Map<string, string>>(new Map());
  /** Fingerprints remembered for layers whose autoUpdate was turned off, so re-enabling them after input edits recomputes instead of seeding stale output. */
  const retiredFingerprintsRef = useRef<Map<string, string>>(new Map());
  /** Fingerprints of layers whose most recent attempt errored (prevents spin on unrelated renders while keeping them failed). */
  const failedAttemptFingerprintsRef = useRef<Map<string, string>>(new Map());
  const failedLayerIdsRef = useRef<Set<string>>(new Set());
  const pendingDirtyRef = useRef<Set<string>>(new Set());
  const activeRunRef = useRef<ActiveRunState | null>(null);
  const lastProjectLoadCountRef = useRef<number>(-1);
  const lastGraphInputsRef = useRef<ReactiveGraphInputsSnapshot | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef<number>(0);

  useEffect(() => {
    const cancelOutstandingWork = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      activeRunRef.current = null;
      runSeqRef.current += 1;
    };

    // On first mount or full project load, seed fingerprints from the saved
    // snapshot so opening a project renders immediately without recomputing.
    if (lastProjectLoadCountRef.current !== projectLoadCount) {
      lastProjectLoadCountRef.current = projectLoadCount;
      lastGraphInputsRef.current = captureGraphInputsSnapshot(layers, appParameters, models);
      cancelOutstandingWork();
      pendingDirtyRef.current.clear();
      retiredFingerprintsRef.current.clear();
      failedLayerIdsRef.current.clear();
      failedAttemptFingerprintsRef.current.clear();
      clearReactiveStatuses();
      if (hasAnyActiveDerivation(layers)) {
        const initGraph = buildReactiveDependencyGraph(layers, appParameters, models);
        lastFingerprintsRef.current = snapshotFingerprintsForGraph(
          initGraph,
          layers,
          appParameters,
          models,
        );
      } else {
        lastFingerprintsRef.current = new Map();
      }
      return;
    }

    // Skip rebuilding the dependency graph, re-parsing SQL relations, and
    // snapshotting fingerprints on renders that only touch non-dataflow fields
    // such as layer style, opacity, or visibility.
    if (isSameGraphInputsSnapshot(lastGraphInputsRef.current, layers, appParameters, models)) {
      return;
    }
    lastGraphInputsRef.current = captureGraphInputsSnapshot(layers, appParameters, models);

    const existingLayerIds = new Set(layers.map((l) => l.id));
    for (const id of [...retiredFingerprintsRef.current.keys()]) {
      if (!existingLayerIds.has(id)) {
        retiredFingerprintsRef.current.delete(id);
      }
    }

    // Fast path when no layer in the project has an active reactive derivation.
    if (!hasAnyActiveDerivation(layers)) {
      if (
        lastFingerprintsRef.current.size > 0 ||
        pendingDirtyRef.current.size > 0 ||
        activeRunRef.current !== null ||
        timerRef.current !== null ||
        abortRef.current !== null
      ) {
        for (const [id, fp] of lastFingerprintsRef.current.entries()) {
          if (existingLayerIds.has(id)) {
            retiredFingerprintsRef.current.set(id, fp);
          }
        }
        cancelOutstandingWork();
        lastFingerprintsRef.current.clear();
        pendingDirtyRef.current.clear();
        failedLayerIdsRef.current.clear();
        failedAttemptFingerprintsRef.current.clear();
        clearReactiveStatuses();
      }
      return;
    }

    const graph = buildReactiveDependencyGraph(layers, appParameters, models);
    const nextFingerprints = snapshotFingerprintsForGraph(graph, layers, appParameters, models);
    const prevFingerprints = lastFingerprintsRef.current;
    const newlyDirtyIds = new Set<string>();

    const recoveredIds: string[] = [];
    for (const [id, fp] of nextFingerprints.entries()) {
      const prev = prevFingerprints.get(id);
      if (prev === undefined) {
        const retiredFp = retiredFingerprintsRef.current.get(id);
        retiredFingerprintsRef.current.delete(id);
        if (retiredFp !== undefined && retiredFp !== fp) {
          // Re-enabled layer whose inputs changed while autoUpdate was off:
          // preserve the retired fingerprint and mark dirty so it recomputes.
          prevFingerprints.set(id, retiredFp);
          newlyDirtyIds.add(id);
        } else {
          // Brand-new derived layer added with its initial output: seed without rerunning.
          prevFingerprints.set(id, fp);
        }
      } else if (prev !== fp) {
        const failedFp = failedAttemptFingerprintsRef.current.get(id);
        if (failedFp !== fp) {
          newlyDirtyIds.add(id);
        }
      } else if (failedLayerIdsRef.current.has(id)) {
        // Inputs reverted to the last successful fingerprint: clear failure markers
        // and stale error status because stored geometry matches live inputs again.
        failedLayerIdsRef.current.delete(id);
        failedAttemptFingerprintsRef.current.delete(id);
        recoveredIds.push(id);
        if (getReactiveLayerStatus(id)?.status === "error") {
          setReactiveLayerStatus(id, { status: "idle", updatedAt: Date.now() });
        }
      }
    }
    if (recoveredIds.length > 0) {
      const recoveredDownstream = planReactiveRecompute(graph, recoveredIds);
      for (const downId of recoveredDownstream.orderedLayerIds) {
        const hasOtherFailedAncestor = (
          graph.dependenciesByLayer.get(downId)?.upstreamLayerIds ?? []
        ).some((upId) => failedLayerIdsRef.current.has(upId));
        if (
          !hasOtherFailedAncestor &&
          nextFingerprints.get(downId) === prevFingerprints.get(downId) &&
          getReactiveLayerStatus(downId)?.status === "error"
        ) {
          setReactiveLayerStatus(downId, { status: "idle", updatedAt: Date.now() });
        }
      }
    }

    // Prune fingerprints, pending work, failure markers, and runtime status for
    // layers that left the reactive graph (deleted or autoUpdate disabled).
    for (const id of [...prevFingerprints.keys()]) {
      if (!nextFingerprints.has(id)) {
        const oldFp = prevFingerprints.get(id);
        if (oldFp !== undefined && existingLayerIds.has(id)) {
          retiredFingerprintsRef.current.set(id, oldFp);
        }
        prevFingerprints.delete(id);
        pendingDirtyRef.current.delete(id);
        failedLayerIdsRef.current.delete(id);
        failedAttemptFingerprintsRef.current.delete(id);
        deleteReactiveLayerStatus(id);
      }
    }

    // Check if an active or scheduled pass was started for inputs that no longer
    // match the current state (for example, dragging a control to 50 km and
    // resetting back to the already-completed 10 km before 50 km finishes, or
    // disabling/removing a planned layer mid-pass).
    const activeRun = activeRunRef.current;
    if (activeRun) {
      let inputsDiverged = false;
      for (const id of activeRun.plannedIds) {
        if (
          !nextFingerprints.has(id) ||
          nextFingerprints.get(id) !== activeRun.startFingerprints.get(id)
        ) {
          inputsDiverged = true;
          break;
        }
      }
      if (inputsDiverged) {
        const previousPlanned = [...activeRun.plannedIds];
        cancelOutstandingWork();
        for (const id of previousPlanned) {
          const currentFp = nextFingerprints.get(id);
          const completedFp = prevFingerprints.get(id);
          if (currentFp !== undefined && currentFp === completedFp) {
            pendingDirtyRef.current.delete(id);
            if (getReactiveLayerStatus(id)?.status === "computing") {
              setReactiveLayerStatus(id, { status: "idle", updatedAt: Date.now() });
            }
          }
        }
      }
    }

    for (const id of newlyDirtyIds) {
      pendingDirtyRef.current.add(id);
    }

    if (newlyDirtyIds.size === 0 && pendingDirtyRef.current.size === 0) return;
    if (
      newlyDirtyIds.size === 0 &&
      activeRunRef.current !== null &&
      (timerRef.current !== null || abortRef.current !== null)
    ) {
      return;
    }

    const plan = buildAffectedPlan(graph, pendingDirtyRef.current, failedLayerIdsRef.current);
    for (const cycleId of plan.cycleLayerIds) {
      pendingDirtyRef.current.delete(cycleId);
      setReactiveLayerStatus(cycleId, {
        status: "error",
        error: "Circular reactive dependency detected.",
        errorKey: "appControls.errors.circularDependency",
        updatedAt: Date.now(),
      });
    }
    for (const blockedId of plan.blockedByCycleLayerIds ?? []) {
      pendingDirtyRef.current.delete(blockedId);
      setReactiveLayerStatus(blockedId, {
        status: "error",
        error: "Blocked by an upstream circular reactive dependency.",
        errorKey: "appControls.errors.blockedByCycle",
        updatedAt: Date.now(),
      });
    }
    if (plan.orderedLayerIds.length === 0) return;

    for (const id of plan.orderedLayerIds) {
      pendingDirtyRef.current.add(id);
    }

    if (timerRef.current) clearTimeout(timerRef.current);
    const seq = ++runSeqRef.current;
    activeRunRef.current = {
      seq,
      startFingerprints: new Map(nextFingerprints),
      plannedIds: new Set(plan.orderedLayerIds),
    };

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const state = useAppStore.getState();
      const currentGraph = buildReactiveDependencyGraph(
        state.layers,
        state.appParameters,
        state.models,
      );
      const currentPlan = buildAffectedPlan(
        currentGraph,
        pendingDirtyRef.current,
        failedLayerIdsRef.current,
      );
      if (currentPlan.orderedLayerIds.length === 0) {
        if (abortRef.current === controller) abortRef.current = null;
        if (activeRunRef.current?.seq === seq) activeRunRef.current = null;
        return;
      }

      const runStartFingerprints = snapshotFingerprintsForGraph(
        currentGraph,
        state.layers,
        state.appParameters,
        state.models,
      );
      const plannedIds = new Set(currentPlan.orderedLayerIds);
      activeRunRef.current = {
        seq,
        startFingerprints: runStartFingerprints,
        plannedIds,
      };

      // The executor brings the processing tools, which the first view does
      // not need (issue #4110).
      void loadReactiveExecutor()
        .then(({ executeReactivePlan }) =>
          executeReactivePlan(currentPlan, {
            layers: state.layers,
            appParameters: state.appParameters,
            models: state.models,
            duckdb: createDuckDbCapability(),
            viewportBounds: () => mapControllerRef.current?.getViewBounds() ?? null,
            signal: controller.signal,
            isStatusCurrent: () => runSeqRef.current === seq,
            confirmCrsTransform: async (sourceCrs, layerName, signal) => {
              const outcome = await confirmCrsTransformPlacement(sourceCrs, {
                layerName,
                signal,
              });
              return { proceed: outcome.proceed, record: outcome.record };
            },
          }),
        )
        .then((result) => {
          if (result.cancelled || controller.signal.aborted || runSeqRef.current !== seq) {
            return;
          }

          // Re-check live graph & inputs before publishing. If ANY planned
          // layer was disabled/removed or had its inputs change while the pass
          // was running, abandon the whole pass so no downstream dependent can
          // publish inconsistent results derived from a dropped upstream.
          const latestBeforeCommit = useAppStore.getState();
          const liveGraph = buildReactiveDependencyGraph(
            latestBeforeCommit.layers,
            latestBeforeCommit.appParameters,
            latestBeforeCommit.models,
          );
          const liveDerivedSet = new Set(liveGraph.derivedLayerIds);
          const liveFingerprints = snapshotFingerprintsForGraph(
            liveGraph,
            latestBeforeCommit.layers,
            latestBeforeCommit.appParameters,
            latestBeforeCommit.models,
          );

          for (const id of plannedIds) {
            if (!liveDerivedSet.has(id)) {
              return;
            }
            if (liveFingerprints.get(id) !== runStartFingerprints.get(id)) {
              return;
            }
          }

          if (result.updated.length > 0) {
            withoutHistory(() => {
              const store = useAppStore.getState();
              for (const item of result.updated) {
                const existing = store.layers.find((candidate) => candidate.id === item.layerId);
                const metadataPatch =
                  (item.crsTransform !== undefined ||
                    item.crsTransformSourceExpression !== undefined) &&
                  existing
                    ? (() => {
                        const nextMeta = { ...existing.metadata };
                        if (item.crsTransform === null) {
                          delete nextMeta.crsTransform;
                        } else if (item.crsTransform !== undefined) {
                          nextMeta.crsTransform = item.crsTransform;
                        }
                        if (item.crsTransformSourceExpression === null) {
                          delete nextMeta.crsTransformSourceExpression;
                        } else if (item.crsTransformSourceExpression !== undefined) {
                          nextMeta.crsTransformSourceExpression = item.crsTransformSourceExpression;
                        }
                        return { metadata: nextMeta };
                      })()
                    : {};
                store.updateLayer(item.layerId, {
                  geojson: item.geojson,
                  datasetId: undefined,
                  geoarrow: undefined,
                  ...metadataPatch,
                });
              }
            });
          }

          // Snapshot post-commit fingerprints atomically across all hops so the
          // resulting React effect sees every committed layer as up to date and
          // does not re-trigger downstream hops.
          const postCommit = useAppStore.getState();
          const postGraph = buildReactiveDependencyGraph(
            postCommit.layers,
            postCommit.appParameters,
            postCommit.models,
          );
          const postFingerprints = snapshotFingerprintsForGraph(
            postGraph,
            postCommit.layers,
            postCommit.appParameters,
            postCommit.models,
          );

          for (const item of result.updated) {
            pendingDirtyRef.current.delete(item.layerId);
            failedLayerIdsRef.current.delete(item.layerId);
            failedAttemptFingerprintsRef.current.delete(item.layerId);
            const fp = postFingerprints.get(item.layerId);
            if (fp !== undefined) {
              lastFingerprintsRef.current.set(item.layerId, fp);
            }
          }
          // Keep failed layers out of `lastFingerprintsRef` (recording only
          // `failedAttemptFingerprintsRef` to avoid spinning on unrelated renders)
          // and tracked in `failedLayerIdsRef` so any downstream dependent
          // retries the failed upstream first on later passes.
          for (const errItem of result.errors) {
            pendingDirtyRef.current.delete(errItem.layerId);
            failedLayerIdsRef.current.add(errItem.layerId);
            const fp = postFingerprints.get(errItem.layerId);
            if (fp !== undefined) {
              failedAttemptFingerprintsRef.current.set(errItem.layerId, fp);
            }
          }
          for (const blockedItem of result.blocked) {
            pendingDirtyRef.current.delete(blockedItem.layerId);
          }
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || runSeqRef.current !== seq) return;
          const message = err instanceof Error ? err.message : String(err);
          for (const id of plannedIds) {
            pendingDirtyRef.current.delete(id);
            // Marked as failed, so inputs that go back to what the stored
            // output was made from clear the error.
            failedLayerIdsRef.current.add(id);
            setReactiveLayerStatus(id, {
              status: "error",
              error: message,
              updatedAt: Date.now(),
            });
          }
        })
        .finally(() => {
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          if (activeRunRef.current?.seq === seq) {
            activeRunRef.current = null;
          }
        });
    }, REACTIVE_DEBOUNCE_MS);
  }, [layers, appParameters, models, projectLoadCount, mapControllerRef]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      abortRef.current?.abort();
      activeRunRef.current = null;
      runSeqRef.current += 1;
    };
  }, []);
}

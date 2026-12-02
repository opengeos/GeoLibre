import { useEffect, useRef, type RefObject } from "react";
import {
  buildReactiveDependencyGraph,
  computeDerivationFingerprint,
  partitionCycleNodes,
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
import {
  clearReactiveStatuses,
  deleteReactiveLayerStatus,
  executeReactivePlan,
  getReactiveLayerStatus,
  setReactiveLayerStatus,
} from "../../lib/reactive-executor";

const REACTIVE_DEBOUNCE_MS = 120;

interface ActiveRunState {
  seq: number;
  startFingerprints: Map<string, string>;
  plannedIds: Set<string>;
}

/**
 * Given a set of derived layers whose direct inputs changed, return a
 * topological execution plan covering those layers plus all transitive
 * downstream derived layers, separating true cycle members from downstream
 * layers merely blocked by an upstream cycle.
 */
function buildAffectedPlan(
  graph: ReactiveDependencyGraph,
  directlyDirtyIds: ReadonlySet<string>,
): ReactiveRecomputePlan {
  const downstream = planReactiveRecompute(graph, directlyDirtyIds);
  const allAffected = new Set<string>(directlyDirtyIds);
  for (const id of downstream.orderedLayerIds) allAffected.add(id);
  for (const id of downstream.cycleLayerIds) allAffected.add(id);
  for (const id of downstream.blockedByCycleLayerIds ?? []) allAffected.add(id);

  // Kahn topological sort restricted to `allAffected`.
  const indegree = new Map<string, number>();
  for (const id of allAffected) {
    const deps = graph.dependenciesByLayer.get(id);
    let deg = 0;
    if (deps) {
      for (const upId of deps.upstreamLayerIds) {
        if (allAffected.has(upId)) deg++;
      }
    }
    indegree.set(id, deg);
  }

  const ready: string[] = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) ready.push(id);
  }

  const orderedLayerIds: string[] = [];
  for (let head = 0; head < ready.length; head++) {
    const id = ready[head];
    orderedLayerIds.push(id);
    for (const next of graph.dependentsByLayer.get(id) ?? []) {
      if (!allAffected.has(next)) continue;
      const nextDeg = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, nextDeg);
      if (nextDeg === 0) ready.push(next);
    }
  }

  if (orderedLayerIds.length < allAffected.size) {
    const emitted = new Set(orderedLayerIds);
    const unprocessed = new Set<string>();
    for (const id of allAffected) {
      if (!emitted.has(id)) unprocessed.add(id);
    }
    const { cycleLayerIds, blockedByCycleLayerIds } = partitionCycleNodes(graph, unprocessed);
    return { orderedLayerIds, cycleLayerIds, blockedByCycleLayerIds };
  }
  return { orderedLayerIds, cycleLayerIds: [], blockedByCycleLayerIds: [] };
}

function snapshotFingerprints(
  layers: readonly GeoLibreLayer[],
  appParameters: readonly AppParameter[],
  models: readonly ProcessingModel[],
): Map<string, string> {
  const graph = buildReactiveDependencyGraph(layers, appParameters, models);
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
  const pendingDirtyRef = useRef<Set<string>>(new Set());
  const activeRunRef = useRef<ActiveRunState | null>(null);
  const lastProjectLoadCountRef = useRef<number>(-1);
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
      cancelOutstandingWork();
      pendingDirtyRef.current.clear();
      clearReactiveStatuses();
      lastFingerprintsRef.current = snapshotFingerprints(layers, appParameters, models);
      return;
    }

    const graph = buildReactiveDependencyGraph(layers, appParameters, models);
    if (graph.derivedLayerIds.length === 0) {
      cancelOutstandingWork();
      lastFingerprintsRef.current.clear();
      pendingDirtyRef.current.clear();
      clearReactiveStatuses();
      return;
    }

    const layersById = new Map(layers.map((l) => [l.id, l] as const));
    const paramsById = new Map(appParameters.map((p) => [p.id, p] as const));
    const modelsById = new Map(models.map((m) => [m.id, m] as const));

    const prevFingerprints = lastFingerprintsRef.current;
    const nextFingerprints = new Map<string, string>();
    const newlyDirtyIds = new Set<string>();

    for (const id of graph.derivedLayerIds) {
      const layer = layersById.get(id);
      const deps = graph.dependenciesByLayer.get(id);
      if (!layer || !deps) continue;
      const fp = computeDerivationFingerprint(layer, deps, layersById, paramsById, modelsById);
      nextFingerprints.set(id, fp);
      const prev = prevFingerprints.get(id);
      if (prev === undefined) {
        // Brand-new derived layer added with its initial output: seed without rerunning.
        prevFingerprints.set(id, fp);
      } else if (prev !== fp) {
        newlyDirtyIds.add(id);
      }
    }

    // Prune fingerprints, pending work, and runtime status for layers that left
    // the reactive graph (deleted or autoUpdate disabled).
    for (const id of [...prevFingerprints.keys()]) {
      if (!nextFingerprints.has(id)) {
        prevFingerprints.delete(id);
        pendingDirtyRef.current.delete(id);
        deleteReactiveLayerStatus(id);
      }
    }

    // Check if an active or scheduled pass was started for inputs that no longer
    // match the current state (for example, dragging a control to 50 km and
    // resetting back to the already-completed 10 km before 50 km finishes).
    const activeRun = activeRunRef.current;
    if (activeRun) {
      let inputsDiverged = false;
      for (const id of activeRun.plannedIds) {
        if (nextFingerprints.get(id) !== activeRun.startFingerprints.get(id)) {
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

    const plan = buildAffectedPlan(graph, pendingDirtyRef.current);
    for (const cycleId of plan.cycleLayerIds) {
      pendingDirtyRef.current.delete(cycleId);
      setReactiveLayerStatus(cycleId, {
        status: "error",
        error: "Circular reactive dependency detected.",
        updatedAt: Date.now(),
      });
    }
    for (const blockedId of plan.blockedByCycleLayerIds ?? []) {
      pendingDirtyRef.current.delete(blockedId);
      setReactiveLayerStatus(blockedId, {
        status: "error",
        error: "Blocked by an upstream circular reactive dependency.",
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
      const currentPlan = buildAffectedPlan(currentGraph, pendingDirtyRef.current);
      if (currentPlan.orderedLayerIds.length === 0) {
        if (abortRef.current === controller) abortRef.current = null;
        if (activeRunRef.current?.seq === seq) activeRunRef.current = null;
        return;
      }

      const runStartFingerprints = snapshotFingerprints(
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

      void executeReactivePlan(currentPlan, {
        layers: state.layers,
        appParameters: state.appParameters,
        models: state.models,
        duckdb: createDuckDbCapability(),
        viewportBounds: () => mapControllerRef.current?.getViewBounds() ?? null,
        signal: controller.signal,
        isStatusCurrent: () => runSeqRef.current === seq,
      })
        .then((result) => {
          if (result.cancelled || controller.signal.aborted || runSeqRef.current !== seq) {
            return;
          }

          // Re-check live inputs before publishing so results computed against
          // superseded parameters or removed/disabled layers are discarded.
          const latestBeforeCommit = useAppStore.getState();
          const liveGraph = buildReactiveDependencyGraph(
            latestBeforeCommit.layers,
            latestBeforeCommit.appParameters,
            latestBeforeCommit.models,
          );
          const liveDerivedSet = new Set(liveGraph.derivedLayerIds);
          const liveFingerprints = snapshotFingerprints(
            latestBeforeCommit.layers,
            latestBeforeCommit.appParameters,
            latestBeforeCommit.models,
          );

          for (const id of plannedIds) {
            if (!liveDerivedSet.has(id)) continue;
            if (liveFingerprints.get(id) !== runStartFingerprints.get(id)) {
              // External inputs changed while the pass was in flight: discard.
              return;
            }
          }

          const eligibleUpdates = result.updated.filter((item) => liveDerivedSet.has(item.layerId));
          if (eligibleUpdates.length > 0) {
            withoutHistory(() => {
              const store = useAppStore.getState();
              for (const item of eligibleUpdates) {
                store.updateLayer(item.layerId, {
                  geojson: item.geojson,
                  datasetId: undefined,
                  geoarrow: undefined,
                });
              }
            });
          }

          // Snapshot post-commit fingerprints atomically across all hops so the
          // resulting React effect sees every committed layer as up to date and
          // does not re-trigger downstream hops.
          const postCommit = useAppStore.getState();
          const postFingerprints = snapshotFingerprints(
            postCommit.layers,
            postCommit.appParameters,
            postCommit.models,
          );

          for (const item of eligibleUpdates) {
            pendingDirtyRef.current.delete(item.layerId);
            const fp = postFingerprints.get(item.layerId);
            if (fp !== undefined) {
              lastFingerprintsRef.current.set(item.layerId, fp);
            }
          }
          for (const errItem of result.errors) {
            if (!liveDerivedSet.has(errItem.layerId)) continue;
            pendingDirtyRef.current.delete(errItem.layerId);
            const fp = postFingerprints.get(errItem.layerId);
            if (fp !== undefined) {
              lastFingerprintsRef.current.set(errItem.layerId, fp);
            }
          }
          // Blocked downstream layers keep their previous completed fingerprint
          // and remain outside the committed set so they recompute once their
          // upstream layer succeeds on a later pass.
          for (const blockedItem of result.blocked) {
            pendingDirtyRef.current.delete(blockedItem.layerId);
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

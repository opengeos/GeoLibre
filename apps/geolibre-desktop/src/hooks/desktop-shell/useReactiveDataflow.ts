import { useEffect, useRef, type RefObject } from "react";
import {
  buildReactiveDependencyGraph,
  computeDerivationFingerprint,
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
  executeReactivePlan,
  setReactiveLayerStatus,
} from "../../lib/reactive-executor";

const REACTIVE_DEBOUNCE_MS = 120;

/**
 * Given a set of derived layers whose direct inputs changed, return a
 * topological execution plan covering those layers plus all transitive
 * downstream derived layers.
 */
function buildAffectedPlan(
  graph: ReactiveDependencyGraph,
  directlyDirtyIds: ReadonlySet<string>,
): ReactiveRecomputePlan {
  // Include directly dirty derived layers AND anything downstream of them.
  const downstream = planReactiveRecompute(graph, directlyDirtyIds);
  const allAffected = new Set<string>(directlyDirtyIds);
  for (const id of downstream.orderedLayerIds) allAffected.add(id);
  for (const id of downstream.cycleLayerIds) allAffected.add(id);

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

  const cycleLayerIds: string[] = [];
  if (orderedLayerIds.length < allAffected.size) {
    const emitted = new Set(orderedLayerIds);
    for (const id of allAffected) {
      if (!emitted.has(id)) cycleLayerIds.push(id);
    }
  }
  return { orderedLayerIds, cycleLayerIds };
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
 * affected downstream subgraph in topological order, and commits updated
 * features via `withoutHistory` so undo/redo stays clean.
 */
export function useReactiveDataflow(mapControllerRef: RefObject<MapEngine | null>): void {
  const layers = useAppStore((s) => s.layers);
  const appParameters = useAppStore((s) => s.appParameters);
  const models = useAppStore((s) => s.models);
  const projectLoadCount = useAppStore((s) => s.projectLoadCount);

  const lastFingerprintsRef = useRef<Map<string, string>>(new Map());
  const pendingDirtyRef = useRef<Set<string>>(new Set());
  const lastProjectLoadCountRef = useRef<number>(-1);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef<number>(0);

  useEffect(() => {
    // On first mount or full project load, seed fingerprints from the saved
    // snapshot so opening a project renders immediately without recomputing.
    if (lastProjectLoadCountRef.current !== projectLoadCount) {
      lastProjectLoadCountRef.current = projectLoadCount;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      pendingDirtyRef.current.clear();
      clearReactiveStatuses();
      lastFingerprintsRef.current = snapshotFingerprints(layers, appParameters, models);
      return;
    }

    const graph = buildReactiveDependencyGraph(layers, appParameters, models);
    if (graph.derivedLayerIds.length === 0) {
      lastFingerprintsRef.current.clear();
      pendingDirtyRef.current.clear();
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

    // Prune fingerprints and pending entries for removed derived layers.
    for (const id of [...prevFingerprints.keys()]) {
      if (!nextFingerprints.has(id)) {
        prevFingerprints.delete(id);
        pendingDirtyRef.current.delete(id);
      }
    }

    // Ignore store updates caused exclusively by committing a layer that is
    // already executing in an active pass when no new external inputs changed.
    for (const id of newlyDirtyIds) {
      pendingDirtyRef.current.add(id);
    }

    if (newlyDirtyIds.size === 0 && pendingDirtyRef.current.size === 0) return;
    if (newlyDirtyIds.size === 0 && (timerRef.current !== null || abortRef.current !== null)) {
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
    if (plan.orderedLayerIds.length === 0) return;

    // Track every planned downstream layer in pendingDirtyRef until it completes.
    for (const id of plan.orderedLayerIds) {
      pendingDirtyRef.current.add(id);
    }

    if (timerRef.current) clearTimeout(timerRef.current);
    const seq = ++runSeqRef.current;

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
        abortRef.current = null;
        return;
      }

      void executeReactivePlan(currentPlan, {
        layers: state.layers,
        appParameters: state.appParameters,
        models: state.models,
        duckdb: createDuckDbCapability(),
        viewportBounds: () => mapControllerRef.current?.getViewBounds() ?? null,
        signal: controller.signal,
        onLayerComputed: (layerId, geojson) => {
          if (controller.signal.aborted || runSeqRef.current !== seq) return;
          withoutHistory(() => {
            useAppStore.getState().updateLayer(layerId, {
              geojson,
              datasetId: undefined,
              geoarrow: undefined,
            });
          });
          pendingDirtyRef.current.delete(layerId);
          const latest = useAppStore.getState();
          const latestSnaps = snapshotFingerprints(
            latest.layers,
            latest.appParameters,
            latest.models,
          );
          const fp = latestSnaps.get(layerId);
          if (fp !== undefined) {
            lastFingerprintsRef.current.set(layerId, fp);
          }
        },
        onLayerError: (layerId) => {
          if (controller.signal.aborted || runSeqRef.current !== seq) return;
          pendingDirtyRef.current.delete(layerId);
          const latest = useAppStore.getState();
          const latestSnaps = snapshotFingerprints(
            latest.layers,
            latest.appParameters,
            latest.models,
          );
          const fp = latestSnaps.get(layerId);
          if (fp !== undefined) {
            lastFingerprintsRef.current.set(layerId, fp);
          }
        },
      }).finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      });
    }, REACTIVE_DEBOUNCE_MS);
  }, [layers, appParameters, models, projectLoadCount, mapControllerRef]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      abortRef.current?.abort();
    };
  }, []);
}

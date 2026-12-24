// What the shell needs to know about reactive derived layers before any of them
// runs: which layers depend on which, and each one's runtime status. The
// executor pulls in the processing tools, so it loads with the first recompute
// (issue #4110). Do not import `@geolibre/processing` here.

import {
  buildReactiveDependencyGraph,
  type AppParameter,
  type GeoLibreLayer,
  type ProcessingModel,
} from "@geolibre/core";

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
  const graph = buildReactiveDependencyGraph(layers, appParameters, models);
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

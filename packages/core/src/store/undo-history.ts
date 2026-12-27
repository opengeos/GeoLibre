/**
 * Undo/redo for the app store. zundo's `temporal` middleware tracks only the
 * project-data fields that {@link partializeHistory} lists (layers, groups,
 * basemap, story map, comments, dashboard widgets, legend); every other field,
 * including the whole `ui`
 * dialog sub-state, selection and the camera, is outside the history, so
 * changing it never records an undo step and undo/redo never reverts it.
 *
 * The functions here act on the store bound by {@link bindHistoryStore}
 * rather than importing it, so the slices (whose `newProject`/`loadProject`
 * call {@link clearHistory}) can depend on this module without a cycle.
 */
import type { FeatureCollection } from "geojson";
import { shallow } from "zustand/shallow";
import type { StoreApi } from "zustand";
import type { TemporalState, ZundoOptions } from "zundo";
import { DEFAULT_ELLIPSOID_ID, getPlanetaryBasemapByStyleUrl } from "../ellipsoids";
import {
  getHistoryCoalesceMs,
  getMaxHistoryFeatureCount,
  leadingDebounce,
  trimHistoryBySize,
} from "../history";
import { applyJoinsToLayer } from "../joins";
import { isFetchedGeoJson } from "../remote-geojson";
import { scrubPrintLayoutForLayers } from "../print-layout-config";
import { getRegionalBasemapByStyleUrl } from "../regional-basemaps";
import {
  DEFAULT_BASEMAP,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
} from "../types";
import {
  hasLayerVectorData,
  materializeLayerGeoJson,
  pruneVectorDatasets,
  resolveLayerGeoArrow,
} from "../vector-dataset-store";
import {
  IDENTITY_VECTOR_PATCH,
  applyVectorFeaturePatch,
  attachHistoryLayerPatch,
  computeVectorFeatureDiff,
  getHistoryLayerPatch,
  type VectorFeaturePatch,
} from "../vector-diff";
import {
  scrubAttributeTableDrafts,
  scrubOverviewMapLayerRefs,
  scrubSecondaryPaneLayerVisibility,
} from "./layer-removal";
import { IDENTIFY_ALL_LAYERS_ID, identifyStateWithoutLayers } from "./session-slice";
import type { AppState } from "./types";

/** The fields undo/redo snapshots, restores and compares. */
export type HistoryState = Pick<
  AppState,
  | "layers"
  | "layerGroups"
  | "basemapStyleUrl"
  | "basemapVisible"
  | "basemapOpacity"
  | "blankBackgroundColor"
  | "basemapLabelLanguage"
  | "storymap"
  | "comments"
  | "widgets"
  | "appParameters"
  | "legend"
>;

/** The parts of the bound store the history functions use. */
interface HistoryStore {
  getState: () => AppState;
  setState: (partial: Partial<AppState>) => void;
  temporal: StoreApi<TemporalState<HistoryState>>;
}

let historyStore: HistoryStore | null = null;

/** Point the history functions at the app store; called once by `store.ts`. */
export function bindHistoryStore(store: HistoryStore): void {
  historyStore = store;
}

function boundStore(): HistoryStore {
  if (!historyStore) throw new Error("The app store has not been created yet.");
  return historyStore;
}

/**
 * Compare two `layerGroups` arrays for undo-history purposes, ignoring the
 * `collapsed` flag so expand/collapse (a UI-panel preference) never records a
 * history entry. Every other field — order, name, visibility, opacity — is
 * still compared, so real edits are tracked.
 */
function layerGroupsEqualForHistory(a: LayerGroup[], b: LayerGroup[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.visible !== y.visible ||
      x.opacity !== y.opacity ||
      x.parentId !== y.parentId
    ) {
      return false;
    }
  }
  return true;
}

/** Cancels the active history coalesce window (assigned by zundo's handleSet). */
let cancelHistoryCoalesce: () => void = () => {};

interface ProjectRestoreHistoryEntry {
  before: GeoLibreProject;
  beforePath: string | null;
  after: GeoLibreProject;
  afterPath: string | null;
}

let projectRestoreUndo: ProjectRestoreHistoryEntry | null = null;
let projectRestoreRedo: ProjectRestoreHistoryEntry | null = null;
let applyingProjectRestoreHistory = false;
const projectRestoreHistoryListeners = new Set<() => void>();

function notifyProjectRestoreHistory(): void {
  projectRestoreHistoryListeners.forEach((listener) => listener());
}

export function subscribeProjectRestoreHistory(listener: () => void): () => void {
  projectRestoreHistoryListeners.add(listener);
  return () => projectRestoreHistoryListeners.delete(listener);
}

const historyStepListeners = new Set<(layersBefore: readonly GeoLibreLayer[]) => void>();

/**
 * Be told of each {@link undo} and {@link redo} once it is applied, to put back
 * what is no edit. A step restores whole layers the way they were recorded, so
 * it also takes back what {@link runQuietly} has written to them since.
 *
 * Not called for a whole-project restore, or while a {@link HistoryDelegate} is
 * installed.
 *
 * @param listener - Gets the layers as they were before the step. It must write
 *   with `runQuietly`, since a recorded change would clear the redo stack.
 * @returns A function that removes the listener.
 */
export function subscribeHistoryStep(
  listener: (layersBefore: readonly GeoLibreLayer[]) => void,
): () => void {
  historyStepListeners.add(listener);
  return () => historyStepListeners.delete(listener);
}

/**
 * An undo history that replaces the store's own while it is installed. A live
 * collaboration session installs one backed by a per-user CRDT undo manager
 * (#3530): the store's snapshot history would revert collaborators' edits along
 * with the user's, so while a delegate is set the store records no history and
 * {@link undo} / {@link redo} go to the delegate.
 */
export interface HistoryDelegate {
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
}

let historyDelegate: HistoryDelegate | null = null;

/**
 * Install (or, with `null`, remove) the {@link HistoryDelegate}. Either way the
 * store's own history is cleared: entries recorded before a session describe a
 * project the session has since replaced, and none are recorded during one.
 *
 * @param delegate - The history to use, or `null` to go back to the store's.
 */
export function setHistoryDelegate(delegate: HistoryDelegate | null): void {
  historyDelegate = delegate;
  clearHistory();
  notifyProjectRestoreHistory();
}

/**
 * Tell undo/redo availability listeners that the delegate's stacks changed.
 * They subscribe through {@link subscribeProjectRestoreHistory}.
 */
export function notifyHistoryDelegateChanged(): void {
  notifyProjectRestoreHistory();
}

/**
 * Whether undo has something to do beyond the store's snapshot stack: a
 * whole-project restore, or the installed {@link HistoryDelegate}'s history.
 */
export function canUndoProjectRestore(): boolean {
  if (historyDelegate) return historyDelegate.canUndo();
  return projectRestoreUndo !== null;
}

/** The redo counterpart of {@link canUndoProjectRestore}. */
export function canRedoProjectRestore(): boolean {
  if (historyDelegate) return historyDelegate.canRedo();
  return projectRestoreRedo !== null;
}

/**
 * Register a whole-project restore as one undoable operation. The regular
 * temporal history intentionally tracks only editing fields, while restoring a
 * history snapshot also changes project metadata, camera, plugins, and other
 * serialized state, so it needs a full canonical project pair.
 */
export function registerProjectRestoreHistory(
  before: GeoLibreProject,
  beforePath: string | null,
  after: GeoLibreProject,
  afterPath: string | null = null,
): void {
  projectRestoreUndo = { before, beforePath, after, afterPath };
  projectRestoreRedo = null;
  notifyProjectRestoreHistory();
}

/** Minimum feature count required before delta-compressing a history layer. */
const HISTORY_DIFF_MIN_FEATURES = 2;

/**
 * Create a lightweight history layer stub that omits `geojson` and attaches a
 * reversible {@link VectorFeaturePatch} via WeakMap so undo/redo can reconstruct
 * the exact FeatureCollection without pinning full dataset copies in history.
 */
function makePatchedHistoryLayer(layer: GeoLibreLayer, patch: VectorFeaturePatch): GeoLibreLayer {
  const { geojson: _stripped, ...rest } = layer;
  const stub = rest as GeoLibreLayer;
  attachHistoryLayerPatch(stub, patch);
  return stub;
}

/**
 * Compact the newest snapshot in `pastStates` against the current live layers:
 * whenever a layer's `geojson` changed incrementally (e.g. attribute edit, vertex
 * edit, or feature insert/delete), replace the snapshot's full `geojson` with a
 * lightweight op-based {@link VectorFeaturePatch}. Also replace earlier adjacent
 * snapshots that held the exact same `geojson` reference with
 * {@link IDENTITY_VECTOR_PATCH} so the old FeatureCollection can be GC'd at once.
 */
function compactLatestPastSnapshot(): void {
  const store = boundStore();
  const temporalStore = store.temporal;
  const { pastStates } = temporalStore.getState();
  if (pastStates.length === 0) return;

  const topIndex = pastStates.length - 1;
  const topSnap = pastStates[topIndex];
  const prevLayers = topSnap?.layers;
  if (!prevLayers || prevLayers.length === 0) return;

  const currById = new Map(store.getState().layers.map((layer) => [layer.id, layer]));
  const replacedByLayerId = new Map<string, FeatureCollection>();
  let topChanged = false;

  const nextTopLayers = prevLayers.map((prevLayer) => {
    if (!prevLayer.geojson) return prevLayer;
    const currLayer = currById.get(prevLayer.id);
    if (!currLayer?.geojson || currLayer.geojson === prevLayer.geojson) return prevLayer;
    const patch = computeVectorFeatureDiff(prevLayer.geojson, currLayer.geojson, {
      minFeatures: HISTORY_DIFF_MIN_FEATURES,
    });
    if (!patch) return prevLayer;
    topChanged = true;
    replacedByLayerId.set(prevLayer.id, prevLayer.geojson);
    return makePatchedHistoryLayer(prevLayer, patch);
  });

  if (!topChanged) return;

  const nextPast = pastStates.slice();
  nextPast[topIndex] = { ...topSnap, layers: nextTopLayers };

  // Strip the same superseded FeatureCollection reference from contiguous older
  // snapshots (created by non-geometry edits like opacity/style changes) so the
  // old FeatureCollection becomes eligible for GC immediately.
  for (const [layerId, supersededGeojson] of replacedByLayerId) {
    for (let k = topIndex - 1; k >= 0; k--) {
      const snap = nextPast[k];
      if (!snap?.layers) break;
      const idx = snap.layers.findIndex((l) => l.id === layerId);
      if (idx < 0) break;
      const candidate = snap.layers[idx];
      if (candidate.geojson !== supersededGeojson) break;
      const updatedLayers = snap.layers.slice();
      updatedLayers[idx] = makePatchedHistoryLayer(candidate, IDENTITY_VECTOR_PATCH);
      nextPast[k] = { ...snap, layers: updatedLayers };
    }
  }

  temporalStore.setState({ pastStates: nextPast });
}

/**
 * Reconcile a burst-coalesced edit (when `leadingDebounce` suppresses pushing a
 * new snapshot) with any delta-compressed layer on top of `pastStates`.
 *
 * @returns `true` if any delta stub expanded into a full snapshot or changed size.
 */
function reconcileCoalescedPastSnapshot(
  pastState: Partial<HistoryState> | undefined,
  currentState: Partial<HistoryState> | undefined,
): boolean {
  const temporalStore = boundStore().temporal;
  const { pastStates } = temporalStore.getState();
  if (pastStates.length === 0) return false;

  const topIndex = pastStates.length - 1;
  const topSnap = pastStates[topIndex];
  if (!topSnap?.layers?.length) return false;

  const beforeLayers = new Map((pastState?.layers ?? []).map((l) => [l.id, l]));
  const afterLayers = new Map((currentState?.layers ?? []).map((l) => [l.id, l]));
  let changed = false;

  const updatedLayers = topSnap.layers.map((layer) => {
    const existingPatch = getHistoryLayerPatch(layer);
    if (!existingPatch) return layer;
    const beforeLayer = beforeLayers.get(layer.id);
    const afterLayer = afterLayers.get(layer.id);
    if (beforeLayer?.geojson === afterLayer?.geojson) return layer;
    if (!beforeLayer?.geojson) return layer;
    // Reconstruct the true original pre-burst FeatureCollection from the state
    // right before this coalesced step.
    let originalBefore: FeatureCollection;
    try {
      originalBefore = applyVectorFeaturePatch(beforeLayer.geojson, existingPatch, "inverse");
    } catch (error) {
      console.warn(
        "[GeoLibre] Could not reconcile coalesced history patch; falling back to intermediate pre-step snapshot.",
        error,
      );
      changed = true;
      return { ...layer, geojson: beforeLayer.geojson };
    }
    changed = true;
    if (afterLayer?.geojson) {
      const recomputed = computeVectorFeatureDiff(originalBefore, afterLayer.geojson, {
        minFeatures: HISTORY_DIFF_MIN_FEATURES,
      });
      if (recomputed) {
        return makePatchedHistoryLayer(layer, recomputed);
      }
    }
    return { ...layer, geojson: originalBefore };
  });

  if (changed) {
    const nextPast = pastStates.slice();
    nextPast[topIndex] = { ...topSnap, layers: updatedLayers };
    temporalStore.setState({ pastStates: nextPast });
  }
  return changed;
}

/**
 * Hydrate any delta-compressed layer stubs in the top entry of `stack` (`pastStates`
 * for undo, `futureStates` for redo) against the current live layers, returning
 * the applied patches keyed by layer ID so the opposite stack entry can be
 * re-compacted right after `temporal.undo()` / `temporal.redo()`.
 */
/**
 * Hydrate any delta-compacted layers on the top entry of `stack` right before
 * zundo pops it. Returns the patches that were applied so the inverse stack
 * can immediately re-compact the previous live snapshot, or `null` if a patch
 * failed to apply (in which case the corrupted top entry is dropped so undo or
 * redo never silently applies metadata while leaving stale features intact).
 */
function hydrateTopHistoryEntry(
  stack: "pastStates" | "futureStates",
  direction: "inverse" | "forward",
  liveLayers: readonly GeoLibreLayer[],
): Map<string, VectorFeaturePatch> | null {
  const applied = new Map<string, VectorFeaturePatch>();
  const temporalStore = boundStore().temporal;
  const entries = temporalStore.getState()[stack];
  if (entries.length === 0) return applied;

  const topIndex = entries.length - 1;
  const topSnap = entries[topIndex];
  if (!topSnap?.layers?.length) return applied;

  const liveById = new Map(liveLayers.map((layer) => [layer.id, layer]));
  let changed = false;
  let failed = false;

  const hydratedLayers = topSnap.layers.map((layer) => {
    const patch = getHistoryLayerPatch(layer);
    if (!patch) return layer;
    const liveLayer = liveById.get(layer.id);
    const liveGeojson = materializeLayerGeoJson(liveLayer);
    if (!liveGeojson) return layer;
    try {
      const restoredGeojson = applyVectorFeaturePatch(liveGeojson, patch, direction);
      applied.set(layer.id, patch);
      changed = true;
      return { ...layer, geojson: restoredGeojson };
    } catch (error) {
      console.warn(
        `[GeoLibre] Could not apply ${direction} history patch for layer "${layer.id}"; dropping stale history entry to avoid partial state restore.`,
        error,
      );
      failed = true;
      return layer;
    }
  });

  if (failed) {
    // Clear the remaining entries on this stack so older delta stubs cannot be
    // applied against a diverged live state on subsequent undo/redo calls.
    temporalStore.setState({ [stack]: [] });
    return null;
  }

  if (changed) {
    const nextEntries = entries.slice();
    nextEntries[topIndex] = { ...topSnap, layers: hydratedLayers };
    temporalStore.setState({ [stack]: nextEntries });
  }
  return applied;
}

/**
 * Re-compact the top entry of `stack` after `temporal.undo()` / `temporal.redo()`
 * moved the previous live state onto it.
 */
function compactTopStackWithPatches(
  stack: "pastStates" | "futureStates",
  patches: ReadonlyMap<string, VectorFeaturePatch>,
): void {
  if (patches.size === 0) return;
  const temporalStore = boundStore().temporal;
  const entries = temporalStore.getState()[stack];
  if (entries.length === 0) return;

  const topIndex = entries.length - 1;
  const topSnap = entries[topIndex];
  if (!topSnap?.layers?.length) return;

  let changed = false;
  const nextLayers = topSnap.layers.map((layer) => {
    const patch = patches.get(layer.id);
    if (!patch || !layer.geojson) return layer;
    changed = true;
    return makePatchedHistoryLayer(layer, patch);
  });

  if (changed) {
    const nextEntries = entries.slice();
    nextEntries[topIndex] = { ...topSnap, layers: nextLayers };
    temporalStore.setState({ [stack]: nextEntries });
  }
}

/**
 * Hydrate boundary delta stubs on `pastStates` / `futureStates` if an
 * untracked `withoutHistory` mutation replaced or removed a layer's `geojson`.
 *
 * @returns `true` if a `pastStates` boundary stub expanded into a full snapshot.
 */
function rehydrateBoundaryDeltasIfNeeded(
  beforeGeojsonById: ReadonlyMap<string, FeatureCollection>,
): boolean {
  if (beforeGeojsonById.size === 0) return false;
  const store = boundStore();
  const afterById = new Map(store.getState().layers.map((layer) => [layer.id, layer]));
  const changedIds = new Set<string>();
  for (const [id, beforeGeojson] of beforeGeojsonById) {
    if (afterById.get(id)?.geojson !== beforeGeojson) {
      changedIds.add(id);
    }
  }
  if (changedIds.size === 0) return false;

  const temporalStore = store.temporal;
  const hydrateBoundary = (
    stack: "pastStates" | "futureStates",
    direction: "inverse" | "forward",
  ): boolean => {
    const entries = temporalStore.getState()[stack];
    if (entries.length === 0) return false;
    const topIndex = entries.length - 1;
    const topSnap = entries[topIndex];
    if (!topSnap?.layers?.length) return false;
    let changed = false;
    const nextLayers = topSnap.layers.map((layer) => {
      if (!changedIds.has(layer.id)) return layer;
      const patch = getHistoryLayerPatch(layer);
      if (!patch) return layer;
      const base = beforeGeojsonById.get(layer.id);
      if (!base) return layer;
      changed = true;
      try {
        return { ...layer, geojson: applyVectorFeaturePatch(base, patch, direction) };
      } catch (error) {
        console.warn(
          `[GeoLibre] Could not rehydrate ${stack} boundary patch for layer "${layer.id}"; preserving prior features.`,
          error,
        );
        return { ...layer, geojson: base };
      }
    });
    if (changed) {
      const nextEntries = entries.slice();
      nextEntries[topIndex] = { ...topSnap, layers: nextLayers };
      temporalStore.setState({ [stack]: nextEntries });
    }
    return changed;
  };

  const pastExpanded = hydrateBoundary("pastStates", "inverse");
  hydrateBoundary("futureStates", "forward");
  return pastExpanded;
}

/**
 * Repeat on `target` the change that turned `before` into `after`. A field in
 * which `target` already differs from `before` keeps its own value, unless the
 * change removed that field.
 */
function repeatChange<T extends object>(target: T, before: T, after: T): T {
  if (before === after) return target;
  const next = { ...target };
  for (const key of Object.keys({ ...before, ...after }) as (keyof T)[]) {
    if (!(key in after)) delete next[key];
    else if (before[key] !== after[key] && shallow(target[key], before[key])) {
      next[key] = after[key];
    }
  }
  return next;
}

/** What a layer's joined and virtual columns are made from, to compare with `shallow`. */
function derivedColumnInputs(layer: GeoLibreLayer, layers: readonly GeoLibreLayer[]): unknown[] {
  const joinTables = (layer.joins ?? []).map(({ joinLayerId }) => {
    const table = layers.find(({ id }) => id === joinLayerId);
    return table?.geojson ?? table?.datasetId ?? table?.geoarrow;
  });
  return [layer.joins, layer.virtualFields, ...joinTables];
}

/**
 * Hand features that loaded in behind the project to the undo and redo steps
 * recorded while their layer still had none, so that restoring such a step does
 * not empty the layer. An empty collection, which a stream starts from, counts
 * as loaded.
 *
 * A step that holds the layer with the same `source` gets them, along with
 * whatever else the load changed on the layer. It shares the live layer's
 * collection, which takes no extra memory, unless its joins, virtual fields or
 * join tables are others. Then it gets a copy without the joined columns, which
 * {@link applyMissingJoins} adds when the step is restored.
 *
 * @param layersBefore - The live layers as they were before the change.
 */
function addLateFeaturesToHistory(
  layersBefore: readonly GeoLibreLayer[],
  replaceFetched = false,
): void {
  const { getState, temporal } = boundStore();
  const { pastStates, futureStates } = temporal.getState();
  if (pastStates.length === 0 && futureStates.length === 0) return;

  const live = getState().layers;
  const arrived: {
    before: GeoLibreLayer;
    after: GeoLibreLayer;
    replacingFetched: boolean;
    loadedInputs: unknown[];
    // The copy for steps with other join tables, shared by those with the same definitions.
    unjoined: { from: GeoLibreLayer; to: GeoLibreLayer } | null;
  }[] = [];
  for (const before of layersBefore) {
    const replacingFetched = replaceFetched && isFetchedGeoJson(before.geojson);
    if (hasLayerVectorData(before) && !replacingFetched) continue;
    const after = live.find(({ id }) => id === before.id);
    if (!after || !hasLayerVectorData(after)) continue;
    if (replacingFetched && after.geojson === before.geojson) continue;
    arrived.push({
      before,
      after,
      replacingFetched,
      loadedInputs: derivedColumnInputs(before, live),
      unjoined: null,
    });
  }
  if (arrived.length === 0) return;

  const arrivedById = new Map(arrived.map((entry) => [entry.before.id, entry]));
  let anyChanged = false;
  const fill = (states: Partial<HistoryState>[]): Partial<HistoryState>[] => {
    let stackChanged = false;
    const nextStates = states.map((state) => {
      const layers = state.layers;
      if (!layers || layers.length === 0) return state;
      let stateChanged = false;
      const nextLayers = layers.map((layer) => {
        const arrival = arrivedById.get(layer.id);
        if (!arrival) return layer;
        const { before, after, replacingFetched, loadedInputs } = arrival;
        if (!shallow(layer.source, before.source)) return layer;
        if (getHistoryLayerPatch(layer)) return layer;
        const canReplace = replacingFetched
          ? !hasLayerVectorData(layer) || isFetchedGeoJson(layer.geojson)
          : !hasLayerVectorData(layer);
        if (!canReplace) return layer;

        let from = before;
        let to = after;
        if (!shallow(derivedColumnInputs(layer, layers), loadedInputs)) {
          const { joins, virtualFields } = layer;
          if (
            !arrival.unjoined ||
            arrival.unjoined.from.joins !== joins ||
            arrival.unjoined.from.virtualFields !== virtualFields
          ) {
            arrival.unjoined = {
              from: { ...before, joins, virtualFields },
              to: applyJoinsToLayer(after, [], joins ?? [], virtualFields ?? []),
            };
          }
          from = arrival.unjoined.from;
          to = arrival.unjoined.to;
        }
        if (replacingFetched && layer.geojson !== from.geojson) {
          from = { ...from, geojson: layer.geojson };
        }
        stateChanged = true;
        return layer === from
          ? to
          : {
              ...repeatChange(layer, from, to),
              metadata: repeatChange(layer.metadata, before.metadata, after.metadata),
            };
      });
      if (!stateChanged) return state;
      stackChanged = true;
      return { ...state, layers: nextLayers };
    });
    if (!stackChanged) return states;
    anyChanged = true;
    return nextStates;
  };

  const nextPast = fill(pastStates);
  const nextFuture = fill(futureStates);
  if (anyChanged) {
    temporal.setState({ pastStates: nextPast, futureStates: nextFuture });
  }
}

/**
 * Add the joined columns a restored step lacks because the features of the join
 * table, or of the layer itself, only reached it later (see
 * {@link addLateFeaturesToHistory}).
 */
function applyMissingJoins(): void {
  const { layers, setLayerJoins } = boundStore().getState();
  const lacking = layers.filter(
    (layer) =>
      hasLayerVectorData(layer) &&
      layer.joins?.some(
        ({ enabled, joinLayerId, stats }) =>
          enabled !== false &&
          !stats &&
          joinLayerId !== layer.id &&
          hasLayerVectorData(layers.find(({ id }) => id === joinLayerId)),
      ),
  );
  if (lacking.length === 0) return;
  withoutHistory(() => {
    for (const { id, joins } of lacking) setLayerJoins(id, joins ?? []);
  });
}

/** Collect all datasetIds still reachable from live layers or undo/redo history and prune the rest. */
function reclaimUnreferencedVectorDatasets(): void {
  const store = boundStore();
  const activeIds = new Set<string>();
  const collect = (layers: readonly { datasetId?: string }[] | undefined) => {
    if (!layers) return;
    for (const layer of layers) {
      if (layer.datasetId) activeIds.add(layer.datasetId);
    }
  };
  collect(store.getState().layers);
  const { pastStates, futureStates } = store.temporal.getState();
  for (const snap of pastStates) collect(snap.layers);
  for (const snap of futureStates) collect(snap.layers);
  pruneVectorDatasets(activeIds);
}

/**
 * Drop the oldest undo snapshots once their combined feature payload exceeds the
 * configured budget, bounding the memory held by history when a large vector
 * layer is edited repeatedly (issue #341). Called after a snapshot is appended.
 * Operates on the live temporal store directly; this never touches the main
 * store, so it does not itself record a history entry.
 */
function pruneHistoryBySize(): void {
  const temporalStore = boundStore().temporal;
  const { pastStates } = temporalStore.getState();
  const trimmed = trimHistoryBySize(pastStates, getMaxHistoryFeatureCount());
  if (trimmed.length !== pastStates.length) {
    temporalStore.setState({ pastStates: trimmed });
  }
  reclaimUnreferencedVectorDatasets();
}

/**
 * Only these fields participate in undo/redo; everything else (selection,
 * ui flags, mapView/camera, pointerCoords, project metadata, isDirty, ...)
 * is excluded, so changing them never creates a history entry.
 */
export function partializeHistory(s: AppState): HistoryState {
  return {
    layers: s.layers,
    layerGroups: s.layerGroups,
    basemapStyleUrl: s.basemapStyleUrl,
    basemapVisible: s.basemapVisible,
    basemapOpacity: s.basemapOpacity,
    blankBackgroundColor: s.blankBackgroundColor,
    basemapLabelLanguage: s.basemapLabelLanguage,
    storymap: s.storymap,
    comments: s.comments,
    // Widgets and legend entries reference layers, and deleting a layer
    // scrubs them; tracking them makes undoing a delete (or a snapshot layer
    // restore) bring them back with the layer instead of leaving them lost or
    // dangling. Secondary panes and the Print Layout are deliberately not
    // tracked (see finishHistoryStep).
    widgets: s.widgets,
    appParameters: s.appParameters,
    legend: s.legend,
  };
}

/** zundo options for the app store's undo history. */
export function createHistoryOptions(): ZundoOptions<AppState, HistoryState> {
  return {
    partialize: partializeHistory,
    // Records a history entry only when the tracked slice really changed.
    // Basemap fields compare with ===; `layers` is compared element-by-element
    // (Object.is per element) via shallow. Every mutating action creates new
    // layer/group objects, so real changes differ; two distinct empty arrays
    // compare equal, so resetting them (e.g. newProject) records nothing.
    // `storymap` is compared by reference: every authoring action creates a
    // new object, so real edits differ while an unchanged null stays equal.
    // `layerGroups` is compared ignoring `collapsed`, which is a UI preference
    // excluded from undo (see toggleLayerGroupCollapsed).
    // `comments` and `widgets` are compared shallowly by reference, and
    // `legend` by reference: setLegend always stores a new object.
    equality: (a, b) =>
      a.basemapStyleUrl === b.basemapStyleUrl &&
      a.basemapVisible === b.basemapVisible &&
      a.basemapOpacity === b.basemapOpacity &&
      a.blankBackgroundColor === b.blankBackgroundColor &&
      a.basemapLabelLanguage === b.basemapLabelLanguage &&
      a.storymap === b.storymap &&
      shallow(a.layers, b.layers) &&
      shallow(a.comments, b.comments) &&
      shallow(a.widgets, b.widgets) &&
      shallow(a.appParameters, b.appParameters) &&
      a.legend === b.legend &&
      layerGroupsEqualForHistory(a.layerGroups, b.layerGroups),
    limit: 100,
    // Group rapid bursts (slider drags) into one entry; window is 0 in tests.
    // Keep the debounced wrapper so clearHistory can reset an in-flight burst.
    handleSet: (baseHandleSet) => {
      const debounced = leadingDebounce(baseHandleSet, getHistoryCoalesceMs);
      cancelHistoryCoalesce = debounced.cancel;
      // Trim history back under the feature-payload budget so editing large
      // layers can't pin unbounded copies of their feature sets in memory
      // (issue #341). Only the leading-edge call actually pushes a snapshot;
      // burst-suppressed calls leave `pastStates` untouched, so skip the scan
      // unless a new snapshot was appended.
      return (...args: Parameters<typeof debounced>) => {
        // A history delegate owns undo for now; record nothing here.
        if (historyDelegate) return;
        const before = boundStore().temporal.getState().pastStates;
        debounced(...args);
        if (boundStore().temporal.getState().pastStates !== before) {
          if (!applyingProjectRestoreHistory && projectRestoreRedo) {
            projectRestoreRedo = null;
            notifyProjectRestoreHistory();
          }
          compactLatestPastSnapshot();
          pruneHistoryBySize();
        } else {
          if (
            reconcileCoalescedPastSnapshot(
              args[0] as Partial<HistoryState> | undefined,
              partializeHistory(boundStore().getState()),
            )
          ) {
            pruneHistoryBySize();
          }
        }
      };
    },
  };
}

/**
 * After an undo/redo restores the tracked slice, mark the project dirty and
 * drop references the step left pointing at a layer that no longer exists:
 * the selection, the compare pin, per-pane layer visibility, and Print
 * Layout data/atlas blocks. None of those is tracked in history (selection is
 * UI state; panes carry their own camera and must stay in step with the
 * untracked grid layout; the Print Layout composer keeps a local copy it
 * writes back), so they are scrubbed the way deleting the layer would have
 * scrubbed them.
 *
 * @param before - The state before the step.
 */
function finishHistoryStep(before: AppState): void {
  // First, so that the selection is checked against the features that stay.
  historyStepListeners.forEach((listener) => {
    try {
      listener(before.layers);
    } catch (error) {
      // The step is applied already, so what follows must run in any case.
      console.error("Could not follow a step of the undo history.", error);
    }
  });
  const s = boundStore().getState();
  const layerIds = new Set(s.layers.map((layer) => layer.id));
  const danglingPaneIds = new Set<string>();
  for (const pane of s.secondaryMapViews) {
    for (const id of Object.keys(pane.layerVisibility)) {
      if (!layerIds.has(id)) danglingPaneIds.add(id);
    }
    if (pane.layerStyles) {
      for (const id of Object.keys(pane.layerStyles)) {
        if (!layerIds.has(id)) danglingPaneIds.add(id);
      }
    }
  }
  const secondaryMapViews = scrubSecondaryPaneLayerVisibility(s.secondaryMapViews, danglingPaneIds);
  const danglingOverviewIds = s.overviewMap.layerIds.filter((id) => !layerIds.has(id));
  const overviewMap = scrubOverviewMapLayerRefs(s.overviewMap, danglingOverviewIds);
  const printLayout = scrubPrintLayoutForLayers(s.printLayout, layerIds);
  // Drafts are not undoable, so a step that removes a layer would otherwise
  // leave its drafts behind with no table to resolve them in.
  const attributeTableDrafts = scrubAttributeTableDrafts(
    s.ui.attributeTableDrafts,
    Object.keys(s.ui.attributeTableDrafts).filter((id) => !layerIds.has(id)),
  );
  // The compare pin is session state too; a step that takes its layer away
  // clears it, as removing the layer would, so redo cannot revive it.
  const comparePinPatch =
    s.comparePin && !layerIds.has(s.comparePin.layerId) ? { comparePin: null } : {};
  const danglingIdentifyIds = new Set<string>();
  if (
    s.identifyLayerId &&
    s.identifyLayerId !== IDENTIFY_ALL_LAYERS_ID &&
    !layerIds.has(s.identifyLayerId)
  ) {
    danglingIdentifyIds.add(s.identifyLayerId);
  }
  for (const id of s.identifyLayerIds ?? []) {
    if (!layerIds.has(id)) danglingIdentifyIds.add(id);
  }
  const identifyPatch =
    danglingIdentifyIds.size > 0 ? identifyStateWithoutLayers(s, danglingIdentifyIds) : {};
  const selectByExpressionLayerId =
    s.ui.selectByExpressionLayerId && !layerIds.has(s.ui.selectByExpressionLayerId)
      ? null
      : s.ui.selectByExpressionLayerId;
  const selectByLocationLayerId =
    s.ui.selectByLocationLayerId && !layerIds.has(s.ui.selectByLocationLayerId)
      ? null
      : s.ui.selectByLocationLayerId;
  const loadEditorFeaturesLayerId =
    s.ui.loadEditorFeaturesLayerId && !layerIds.has(s.ui.loadEditorFeaturesLayerId)
      ? null
      : s.ui.loadEditorFeaturesLayerId;
  const perFeatureExportLayerId =
    s.ui.perFeatureExportLayerId && !layerIds.has(s.ui.perFeatureExportLayerId)
      ? null
      : s.ui.perFeatureExportLayerId;
  const similarFeaturesReference =
    s.ui.similarFeaturesReference && !layerIds.has(s.ui.similarFeaturesReference.layerId)
      ? null
      : s.ui.similarFeaturesReference;
  const uiChanged =
    attributeTableDrafts !== s.ui.attributeTableDrafts ||
    similarFeaturesReference !== s.ui.similarFeaturesReference ||
    selectByExpressionLayerId !== s.ui.selectByExpressionLayerId ||
    selectByLocationLayerId !== s.ui.selectByLocationLayerId ||
    loadEditorFeaturesLayerId !== s.ui.loadEditorFeaturesLayerId ||
    perFeatureExportLayerId !== s.ui.perFeatureExportLayerId;
  const referencePatch = {
    ...comparePinPatch,
    ...identifyPatch,
    ...(secondaryMapViews !== s.secondaryMapViews ? { secondaryMapViews } : {}),
    ...(overviewMap !== s.overviewMap ? { overviewMap } : {}),
    ...(printLayout !== s.printLayout ? { printLayout } : {}),
    ...(uiChanged
      ? {
          ui: {
            ...s.ui,
            attributeTableDrafts,
            selectByExpressionLayerId,
            selectByLocationLayerId,
            loadEditorFeaturesLayerId,
            perFeatureExportLayerId,
            similarFeaturesReference,
          },
        }
      : {}),
  };
  const selectedLayer =
    s.selectedLayerId !== null
      ? (s.layers.find((layer) => layer.id === s.selectedLayerId) ?? null)
      : null;
  const selectionDangling = s.selectedLayerId !== null && selectedLayer === null;
  // When the selected layer survives an undo/redo step, prune any selected
  // feature IDs that no longer exist in its restored GeoJSON or GeoArrow dataset.
  let featureSelectionPatch: Partial<AppState> = {};
  if (
    !selectionDangling &&
    selectedLayer &&
    (s.selectedFeatureId !== null || s.selectedFeatureIds.length > 0)
  ) {
    let validFeatureIds: Set<string> | null = null;
    if (selectedLayer.geojson) {
      validFeatureIds = new Set(
        selectedLayer.geojson.features.map((feature, index) => String(feature.id ?? index)),
      );
    } else {
      const batch = resolveLayerGeoArrow(selectedLayer);
      if (batch) {
        validFeatureIds = new Set<string>();
        for (let i = 0; i < batch.featureCount; i++) {
          validFeatureIds.add(String(batch.featureIds ? (batch.featureIds[i] ?? i) : i));
        }
      }
    }
    if (validFeatureIds) {
      const survivingFeatureIds = s.selectedFeatureIds.filter((id) => validFeatureIds.has(id));
      const survivingAnchor =
        s.selectedFeatureId !== null && validFeatureIds.has(s.selectedFeatureId)
          ? s.selectedFeatureId
          : (survivingFeatureIds[0] ?? null);
      if (
        survivingFeatureIds.length !== s.selectedFeatureIds.length ||
        survivingAnchor !== s.selectedFeatureId
      ) {
        featureSelectionPatch = {
          selectedFeatureIds: survivingFeatureIds,
          selectedFeatureId: survivingAnchor,
        };
      }
    }
  }
  // The basemap is in the undo history but the ellipsoid preference is not, so a
  // step that restores a *different* basemap can leave the two out of sync (e.g.
  // undoing a switch to Mars would keep the Mars radius under an Earth basemap).
  // Re-derive the ellipsoid from the restored basemap's body — Earth for a
  // non-planetary basemap — but only when this step actually changed the
  // basemap. Steps that leave the basemap untouched must not touch the ellipsoid,
  // which the user can set independently of the basemap in Settings.
  const restoredEllipsoidId =
    getPlanetaryBasemapByStyleUrl(s.basemapStyleUrl)?.ellipsoidId ?? DEFAULT_ELLIPSOID_ID;
  const ellipsoidPatch =
    s.basemapStyleUrl !== before.basemapStyleUrl &&
    s.preferences.map.ellipsoidId !== restoredEllipsoidId
      ? {
          preferences: {
            ...s.preferences,
            map: { ...s.preferences.map, ellipsoidId: restoredEllipsoidId },
          },
        }
      : {};
  // A step recorded before the deployment disabled regional basemaps must not
  // bring one back.
  const basemapPatch: { basemapStyleUrl?: string } =
    s.regionalBasemapPolicy === "block" && getRegionalBasemapByStyleUrl(s.basemapStyleUrl)
      ? { basemapStyleUrl: DEFAULT_BASEMAP }
      : {};
  boundStore().setState(
    selectionDangling
      ? {
          isDirty: true,
          selectedLayerId: null,
          selectedFeatureId: null,
          selectedFeatureIds: [],
          ...ellipsoidPatch,
          ...referencePatch,
        }
      : { isDirty: true, ...featureSelectionPatch, ...ellipsoidPatch, ...referencePatch },
  );
  // The basemap is tracked, so recording this correction as an edit would
  // clear the redo stack and leave the regional basemap one undo step back.
  if (basemapPatch.basemapStyleUrl) withoutHistory(() => boundStore().setState(basemapPatch));
  applyMissingJoins();
  // The setState above must not leave a coalesce window open for the next edit.
  cancelHistoryCoalesce();
}

/**
 * Step the layer/basemap history back one entry and mark the project dirty.
 * zundo restores the partialized slice via the store's set; the resulting new
 * `layers`/basemap refs drive MapCanvas's existing effects, so the map
 * reconciles through MapController.syncLayers (never mutated directly here).
 */
export function undo(): void {
  if (historyDelegate) {
    if (!historyDelegate.canUndo()) return;
    historyDelegate.undo();
    boundStore().setState({ isDirty: true });
    return;
  }
  const temporal = boundStore().temporal.getState();
  if (temporal.pastStates.length === 0 && projectRestoreUndo) {
    const entry = projectRestoreUndo;
    applyingProjectRestoreHistory = true;
    try {
      boundStore().getState().loadProject(entry.before, entry.beforePath, {
        rememberRecent: false,
        presenting: false,
        // A snapshot of the store, whose basemap already passed the gate.
        trustBasemap: true,
      });
      projectRestoreUndo = null;
      boundStore().setState({ isDirty: true });
      projectRestoreRedo = entry;
      notifyProjectRestoreHistory();
    } catch (error) {
      console.error("Could not undo the project snapshot restore.", error);
    } finally {
      applyingProjectRestoreHistory = false;
    }
    return;
  }
  if (temporal.pastStates.length === 0) return; // nothing to undo; stay clean
  cancelHistoryCoalesce(); // break any in-flight burst so the next edit records
  const before = boundStore().getState();
  const patches = hydrateTopHistoryEntry("pastStates", "inverse", before.layers);
  if (patches === null) return;
  temporal.undo();
  compactTopStackWithPatches("futureStates", patches);
  finishHistoryStep(before);
}

/** Step the history forward one entry and mark the project dirty. */
export function redo(): void {
  if (historyDelegate) {
    if (!historyDelegate.canRedo()) return;
    historyDelegate.redo();
    boundStore().setState({ isDirty: true });
    return;
  }
  const temporal = boundStore().temporal.getState();
  if (temporal.futureStates.length === 0 && projectRestoreRedo) {
    const entry = projectRestoreRedo;
    applyingProjectRestoreHistory = true;
    try {
      boundStore().getState().loadProject(entry.after, entry.afterPath, {
        rememberRecent: false,
        presenting: false,
        // A snapshot of the store, whose basemap already passed the gate.
        trustBasemap: true,
      });
      projectRestoreRedo = null;
      boundStore().setState({ isDirty: true });
      projectRestoreUndo = entry;
      notifyProjectRestoreHistory();
    } catch (error) {
      console.error("Could not redo the project snapshot restore.", error);
    } finally {
      applyingProjectRestoreHistory = false;
    }
    return;
  }
  if (temporal.futureStates.length === 0) return; // nothing to redo; stay clean
  cancelHistoryCoalesce(); // break any in-flight burst so the next edit records
  const before = boundStore().getState();
  const patches = hydrateTopHistoryEntry("futureStates", "forward", before.layers);
  if (patches === null) return;
  temporal.redo();
  compactTopStackWithPatches("pastStates", patches);
  finishHistoryStep(before);
}

/** Options for {@link withoutHistory} and {@link runQuietly}. */
export interface WithoutHistoryOptions {
  /**
   * Also update undo/redo snapshots that still hold an unedited fetched
   * collection (`isFetchedGeoJson`) replaced by this write, so undoing an
   * unrelated edit does not revert to the earlier opening fetch.
   */
  replaceFetched?: boolean;
}

/** Nesting depth for {@link withoutHistory} so inner calls never resume prematurely. */
let withoutHistoryDepth = 0;
let withoutHistoryReplaceFetched = false;

/**
 * Apply a store change that is not the user's (data loading in behind a
 * project) without recording an undo step for it or losing earlier steps.
 * Features that load into a layer which had none stay when an earlier step is
 * undone (see {@link addLateFeaturesToHistory}). Other changes do not: undoing
 * an earlier step restores the layers as they were, for example with the
 * features from before a refresh.
 *
 * @param change - The store updates to apply.
 * @param options - Optional backfill controls.
 */
export function withoutHistory(change: () => void, options?: WithoutHistoryOptions): void {
  const isOutermost = withoutHistoryDepth === 0;
  let layersBefore: GeoLibreLayer[] = [];
  let beforeGeojsonById: Map<string, FeatureCollection> | null = null;
  if (isOutermost) {
    cancelHistoryCoalesce(); // a burst left open would record this change
    withoutHistoryReplaceFetched = false;
    layersBefore = boundStore().getState().layers;
    beforeGeojsonById = new Map();
    for (const layer of layersBefore) {
      if (layer.geojson) beforeGeojsonById.set(layer.id, layer.geojson);
    }
  }
  if (options?.replaceFetched) withoutHistoryReplaceFetched = true;
  withoutHistoryDepth += 1;
  const temporal = boundStore().temporal.getState();
  if (isOutermost) {
    temporal.pause();
  }
  try {
    change();
  } finally {
    try {
      if (isOutermost && beforeGeojsonById) {
        if (rehydrateBoundaryDeltasIfNeeded(beforeGeojsonById)) {
          pruneHistoryBySize();
        }
        addLateFeaturesToHistory(layersBefore, withoutHistoryReplaceFetched);
      }
    } finally {
      withoutHistoryDepth -= 1;
      if (withoutHistoryDepth === 0) {
        withoutHistoryReplaceFetched = false;
        temporal.resume();
      }
    }
  }
}

/**
 * Apply a store change that is no edit, such as features loading in behind a
 * project: without an undo step (see {@link withoutHistory}), and without
 * making an unchanged project count as changed.
 *
 * @param change - The store updates to apply.
 * @param options - Optional backfill controls forwarded to {@link withoutHistory}.
 */
export function runQuietly(change: () => void, options?: WithoutHistoryOptions): void {
  const { isDirty } = boundStore().getState();
  withoutHistory(change, options);
  // In the same turn, so nothing renders with it set.
  if (!isDirty) boundStore().setState({ isDirty: false });
}

/**
 * Rewrite the basemap recorded in every undo/redo snapshot from `from` to `to`.
 *
 * Used when the user accepts a regional basemap a loaded project asked for:
 * snapshots taken while the confirmation was open recorded the fallback, which
 * is not a basemap anyone chose, so undo must not bring it back.
 *
 * @param from - The basemap style URL to replace (the fallback).
 * @param to - The basemap style URL to record instead.
 */
export function replaceHistoryBasemap(from: string, to: string): void {
  const temporal = boundStore().temporal;
  const swap = (states: Partial<HistoryState>[]) =>
    states.map((s) => (s.basemapStyleUrl === from ? { ...s, basemapStyleUrl: to } : s));
  const { pastStates, futureStates } = temporal.getState();
  if (pastStates.length === 0 && futureStates.length === 0) return;
  temporal.setState({ pastStates: swap(pastStates), futureStates: swap(futureStates) });
}

/** Empty both the undo and redo stacks (e.g. on new/loaded project). */
export function clearHistory(): void {
  cancelHistoryCoalesce(); // reset any in-flight burst so the next edit records
  boundStore().temporal.getState().clear();
  if (!applyingProjectRestoreHistory) {
    projectRestoreUndo = null;
    projectRestoreRedo = null;
    notifyProjectRestoreHistory();
  }
  reclaimUnreferencedVectorDatasets();
}

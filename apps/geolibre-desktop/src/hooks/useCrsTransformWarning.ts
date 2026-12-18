import {
  buildCrsTransformRecord,
  effectiveCrsTransformAccuracyThreshold,
  useAppStore,
  type CrsTransformEvaluation,
  type CrsTransformMetadataRecord,
} from "@geolibre/core";
import { create } from "zustand";
import {
  crsRecordFor,
  formatCrsRecordLabel,
  getLoadedCrsRegistry,
  loadCrsRegistry,
  type CrsRegistry,
} from "../lib/crs-registry";

/** Request shown by {@link CrsTransformWarningDialog} before placing a layer. */
export interface CrsTransformWarningRequest {
  /** Layer or file name about to be placed on the map. */
  layerName: string;
  /** Full evaluation of the required CRS transformation. */
  evaluation: CrsTransformEvaluation;
  /**
   * When true, even an unavailable transform offers a secondary "Continue
   * anyway" action (for example when a downstream engine may still attempt
   * placement). Defaults to false so untransformable coordinates are not
   * silently placed on the map.
   */
  allowContinueOnUnavailable?: boolean;
}

/** Result of evaluating and (when required) prompting for a CRS transformation. */
export interface CrsTransformPlacementOutcome {
  /** True when data placement should proceed; false when the user cancelled. */
  proceed: boolean;
  /** The full evaluation of the source -> target CRS transformation. */
  evaluation: CrsTransformEvaluation;
  /**
   * Operation details to persist in `layer.metadata.crsTransform`, or `null`
   * when no transformation was needed or placement was cancelled.
   */
  record: CrsTransformMetadataRecord | null;
}

/** Option presented in the GeoPackage layer selection dialog before CRS checks. */
export interface GeoPackageTableChoice {
  tableName: string;
  crsLabel: string | null;
}

/** Request shown to choose GeoPackage layers before evaluating their CRS transforms. */
export interface GeoPackageTableSelectRequest {
  fileName: string;
  tables: GeoPackageTableChoice[];
}

interface PendingPrompt {
  request: CrsTransformWarningRequest;
  resolve: (proceed: boolean) => void;
  cleanup?: () => void;
}

interface PendingTableSelect {
  request: GeoPackageTableSelectRequest;
  resolve: (selectedTables: string[] | null) => void;
  cleanup?: () => void;
}

interface CrsTransformWarningState {
  /** The active warning request, or null when closed. */
  request: CrsTransformWarningRequest | null;
  /** The active GeoPackage table selection request, or null when closed. */
  tableSelectRequest: GeoPackageTableSelectRequest | null;
  /** True while {@link CrsTransformWarningDialog} is mounted in the shell. */
  mounted: boolean;
  setMounted: (mounted: boolean) => void;
  /**
   * Open the warning dialog (queued if another prompt is open) and resolve
   * with the user's choice. Aborting `signal` retires the prompt immediately
   * from either the active slot or the queue and resolves `false`.
   */
  prompt: (request: CrsTransformWarningRequest, signal?: AbortSignal) => Promise<boolean>;
  /**
   * Open the GeoPackage layer picker before CRS confirmation and resolve with
   * the chosen table names, or `null` when cancelled or aborted.
   */
  promptGeoPackageTables: (
    request: GeoPackageTableSelectRequest,
    signal?: AbortSignal,
  ) => Promise<string[] | null>;
  /** User chose to continue with the approximation (optionally bound to the displayed request). */
  confirm: (expectedRequest?: CrsTransformWarningRequest) => void;
  /** User cancelled placement. */
  cancel: () => void;
  /** User confirmed selected GeoPackage tables (optionally bound to the displayed request). */
  confirmGeoPackageTables: (
    selectedTables: string[],
    expectedRequest?: GeoPackageTableSelectRequest,
  ) => void;
  /** User cancelled GeoPackage table selection. */
  cancelGeoPackageTables: () => void;
  /** Cancel all pending prompts and reset state (used in tests). */
  reset: () => void;
}

const queue: PendingPrompt[] = [];
let activePrompt: PendingPrompt | null = null;
const tableSelectQueue: PendingTableSelect[] = [];
let activeTableSelect: PendingTableSelect | null = null;

function advanceQueue(set: (partial: Partial<CrsTransformWarningState>) => void): void {
  const next = queue.shift() ?? null;
  activePrompt = next;
  set({ request: next ? next.request : null });
}

function advanceTableSelectQueue(set: (partial: Partial<CrsTransformWarningState>) => void): void {
  const next = tableSelectQueue.shift() ?? null;
  activeTableSelect = next;
  set({ tableSelectRequest: next ? next.request : null });
}

function settleAllPending(
  set: (partial: Partial<CrsTransformWarningState>) => void,
  extra: Partial<CrsTransformWarningState> = {},
): void {
  const pending = [activePrompt, ...queue].filter((item): item is PendingPrompt => item !== null);
  const pendingTables = [activeTableSelect, ...tableSelectQueue].filter(
    (item): item is PendingTableSelect => item !== null,
  );
  activePrompt = null;
  queue.length = 0;
  activeTableSelect = null;
  tableSelectQueue.length = 0;
  set({ request: null, tableSelectRequest: null, ...extra });
  for (const item of pending) {
    item.cleanup?.();
    item.resolve(false);
  }
  for (const item of pendingTables) {
    item.cleanup?.();
    item.resolve(null);
  }
}

/**
 * App-wide store backing {@link CrsTransformWarningDialog}. Queues overlapping
 * prompts (e.g. a multi-file drop) so every file requiring confirmation gets
 * its own clear decision without dropping or clobbering another prompt.
 */
export const useCrsTransformWarning = create<CrsTransformWarningState>((set) => ({
  request: null,
  tableSelectRequest: null,
  mounted: false,
  setMounted: (mounted) => {
    if (!mounted) {
      // Unmounting the dialog settles any pending prompts with false/null so callers
      // never hang waiting on a dialog that is no longer rendered.
      settleAllPending(set, { mounted: false });
      return;
    }
    set({ mounted: true });
  },
  prompt: (request, signal) => {
    if (signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const entry: PendingPrompt = { request, resolve };
      if (signal) {
        const onAbort = () => {
          entry.cleanup?.();
          if (activePrompt === entry) {
            advanceQueue(set);
            resolve(false);
            return;
          }
          const idx = queue.indexOf(entry);
          if (idx >= 0) {
            queue.splice(idx, 1);
            resolve(false);
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      if (!activePrompt) {
        activePrompt = entry;
        set({ request });
      } else {
        queue.push(entry);
      }
    });
  },
  promptGeoPackageTables: (request, signal) => {
    if (signal?.aborted) {
      return Promise.resolve(null);
    }
    return new Promise<string[] | null>((resolve) => {
      const entry: PendingTableSelect = { request, resolve };
      if (signal) {
        const onAbort = () => {
          entry.cleanup?.();
          if (activeTableSelect === entry) {
            advanceTableSelectQueue(set);
            resolve(null);
            return;
          }
          const idx = tableSelectQueue.indexOf(entry);
          if (idx >= 0) {
            tableSelectQueue.splice(idx, 1);
            resolve(null);
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      if (!activeTableSelect) {
        activeTableSelect = entry;
        set({ tableSelectRequest: request });
      } else {
        tableSelectQueue.push(entry);
      }
    });
  },
  confirm: (expectedRequest) => {
    const current = activePrompt;
    if (!current) return;
    if (expectedRequest && current.request !== expectedRequest) return;
    current.cleanup?.();
    const canContinue =
      current.request.evaluation.status !== "unavailable" ||
      current.request.allowContinueOnUnavailable === true;
    advanceQueue(set);
    current.resolve(canContinue);
  },
  cancel: () => {
    const current = activePrompt;
    if (!current) return;
    current.cleanup?.();
    advanceQueue(set);
    current.resolve(false);
  },
  confirmGeoPackageTables: (selectedTables, expectedRequest) => {
    const current = activeTableSelect;
    if (!current) return;
    if (expectedRequest && current.request !== expectedRequest) return;
    current.cleanup?.();
    advanceTableSelectQueue(set);
    current.resolve(selectedTables.length > 0 ? selectedTables : null);
  },
  cancelGeoPackageTables: () => {
    const current = activeTableSelect;
    if (!current) return;
    current.cleanup?.();
    advanceTableSelectQueue(set);
    current.resolve(null);
  },
  reset: () => {
    settleAllPending(set, { mounted: false });
  },
}));

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, abortedValue: T): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve(abortedValue);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      resolve(abortedValue);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve(abortedValue);
        } else {
          reject(err);
        }
      },
    );
  });
}

/**
 * Prompt the user to pick which tables to import from a multi-table GeoPackage
 * BEFORE running CRS confirmation, bound to the active `projectGeneration`.
 * In headless/non-UI mode (dialog unmounted), returns all tables so automated
 * callers remain non-blocking.
 */
export async function promptGeoPackageTableSelection(
  fileName: string,
  tables: GeoPackageTableChoice[],
  signal?: AbortSignal,
): Promise<string[] | null> {
  const startProjectGen = useAppStore.getState().projectGeneration;
  if (signal?.aborted || !useCrsTransformWarning.getState().mounted) {
    return signal?.aborted ? null : tables.map((entry) => entry.tableName);
  }
  const promptAbort = new AbortController();
  const onCallerAbort = () => promptAbort.abort();
  if (signal) {
    if (signal.aborted) promptAbort.abort();
    else signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const unsubscribeProject = useAppStore.subscribe((state) => {
    if (state.projectGeneration !== startProjectGen && !promptAbort.signal.aborted) {
      promptAbort.abort();
    }
  });
  try {
    const selected = await useCrsTransformWarning
      .getState()
      .promptGeoPackageTables({ fileName, tables }, promptAbort.signal);
    if (
      promptAbort.signal.aborted ||
      useAppStore.getState().projectGeneration !== startProjectGen
    ) {
      return null;
    }
    return selected;
  } finally {
    unsubscribeProject();
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

function makeLabelResolver(registry: CrsRegistry | null): (crsId: string) => string | undefined {
  return (crsId: string) => {
    if (!registry) return undefined;
    const record = crsRecordFor(registry, crsId);
    return record ? formatCrsRecordLabel(record) : undefined;
  };
}

export interface ConfirmCrsTransformOptions {
  /** Layer or file name shown in the confirmation dialog. */
  layerName: string;
  /** Target CRS identifier; defaults to `"EPSG:4326"`. */
  targetCrs?: string;
  /** Override accuracy threshold in metres (otherwise read from project preferences). */
  thresholdMeters?: number | null;
  /** Allow a secondary "Continue anyway" button even for unavailable transforms. */
  allowContinueOnUnavailable?: boolean;
  /** Custom prompt handler (useful in unit tests or non-shell hosts). */
  onPrompt?: (
    request: CrsTransformWarningRequest,
    signal: AbortSignal,
  ) => boolean | Promise<boolean>;
  /** Optional abort signal that retires any pending prompt immediately when aborted. */
  signal?: AbortSignal;
}

/**
 * Evaluate a required CRS transformation before placing data on the map.
 *
 * When the transformation is unavailable or below the selected accuracy
 * threshold, prompts the user via {@link CrsTransformWarningDialog} (or an
 * injected `onPrompt`) and returns both the continue/cancel decision and the
 * persistable {@link CrsTransformMetadataRecord} to retain on the layer.
 *
 * Every confirmation is automatically bound to the active `projectGeneration`
 * and any caller `signal`: replacing the workspace or aborting the caller
 * immediately retires the pending prompt from the queue and returns
 * `{ proceed: false, record: null }` so stale imports cannot land in a new project.
 */
export async function confirmCrsTransformPlacement(
  sourceCrs: string | null | undefined,
  options: ConfirmCrsTransformOptions,
): Promise<CrsTransformPlacementOutcome> {
  const startProjectGen = useAppStore.getState().projectGeneration;
  const thresholdMeters =
    options.thresholdMeters !== undefined
      ? options.thresholdMeters
      : effectiveCrsTransformAccuracyThreshold(useAppStore.getState().preferences.map);

  let registry = getLoadedCrsRegistry();
  const { evaluateCrsTransform } = await import("@geolibre/map/epsg-proj4");
  let evaluation = await evaluateCrsTransform(sourceCrs, {
    targetCrs: options.targetCrs,
    thresholdMeters,
    resolveLabel: makeLabelResolver(registry),
  });

  if (options.signal?.aborted || useAppStore.getState().projectGeneration !== startProjectGen) {
    return { proceed: false, evaluation, record: null };
  }

  if (evaluation.status === "none") {
    return { proceed: true, evaluation, record: null };
  }

  if (!evaluation.requiresConfirmation) {
    return {
      proceed: true,
      evaluation,
      record: buildCrsTransformRecord(evaluation, "automatic"),
    };
  }

  // Enrich the warning dialog with full CRS names from the registry when it is
  // not loaded yet; only paid on the warning path, never on normal WGS84 loads.
  if (!registry) {
    try {
      registry = await loadCrsRegistry();
      const resolveLabel = makeLabelResolver(registry);
      const sourceLabel = resolveLabel(evaluation.sourceCrs);
      const targetLabel = resolveLabel(evaluation.targetCrs);
      evaluation = {
        ...evaluation,
        ...(sourceLabel && !evaluation.sourceCrsLabel ? { sourceCrsLabel: sourceLabel } : {}),
        ...(targetLabel && !evaluation.targetCrsLabel ? { targetCrsLabel: targetLabel } : {}),
      };
    } catch {
      // Registry load is optional; bare CRS codes remain readable.
    }
  }

  if (options.signal?.aborted || useAppStore.getState().projectGeneration !== startProjectGen) {
    return { proceed: false, evaluation, record: null };
  }

  const request: CrsTransformWarningRequest = {
    layerName: options.layerName,
    evaluation,
    allowContinueOnUnavailable: options.allowContinueOnUnavailable,
  };

  // Bind the pending prompt to BOTH the caller's signal and the originating
  // projectGeneration so replacing the workspace immediately dismisses and
  // dequeues any stale warning.
  const promptAbort = new AbortController();
  const onCallerAbort = () => promptAbort.abort();
  if (options.signal) {
    if (options.signal.aborted) promptAbort.abort();
    else options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const unsubscribeProject = useAppStore.subscribe((state) => {
    if (state.projectGeneration !== startProjectGen && !promptAbort.signal.aborted) {
      promptAbort.abort();
    }
  });

  let proceed: boolean;
  let promptedUser = false;
  try {
    if (options.onPrompt) {
      promptedUser = true;
      proceed = await raceWithAbort(
        Promise.resolve(options.onPrompt(request, promptAbort.signal)),
        promptAbort.signal,
        false,
      );
      if (evaluation.status === "unavailable" && options.allowContinueOnUnavailable !== true) {
        proceed = false;
      }
    } else if (useCrsTransformWarning.getState().mounted) {
      promptedUser = true;
      proceed = await useCrsTransformWarning.getState().prompt(request, promptAbort.signal);
    } else {
      // Non-UI / headless fallback: never silently place an unavailable transform,
      // while allowing approximate transforms without falsely recording user approval.
      proceed = evaluation.status !== "unavailable";
    }
  } finally {
    unsubscribeProject();
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  if (
    !proceed ||
    promptAbort.signal.aborted ||
    useAppStore.getState().projectGeneration !== startProjectGen
  ) {
    return { proceed: false, evaluation, record: null };
  }

  const decision = !promptedUser
    ? "automatic"
    : evaluation.status === "unavailable"
      ? "continued-unavailable"
      : "continued-approximate";
  return {
    proceed: true,
    evaluation,
    record: buildCrsTransformRecord(evaluation, decision),
  };
}

import {
  buildCrsTransformRecord,
  effectiveCrsTransformAccuracyThreshold,
  useAppStore,
  type CrsTransformEvaluation,
  type CrsTransformMetadataRecord,
} from "@geolibre/core";
import { evaluateCrsTransform } from "@geolibre/map/epsg-proj4";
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

interface PendingPrompt {
  request: CrsTransformWarningRequest;
  resolve: (proceed: boolean) => void;
}

interface CrsTransformWarningState {
  /** The active warning request, or null when closed. */
  request: CrsTransformWarningRequest | null;
  /** True while {@link CrsTransformWarningDialog} is mounted in the shell. */
  mounted: boolean;
  setMounted: (mounted: boolean) => void;
  /** Open the warning dialog (queued if another prompt is open) and resolve with the user's choice. */
  prompt: (request: CrsTransformWarningRequest) => Promise<boolean>;
  /** User chose to continue with the approximation. */
  confirm: () => void;
  /** User cancelled placement. */
  cancel: () => void;
  /** Cancel all pending prompts and reset state (used in tests). */
  reset: () => void;
}

const queue: PendingPrompt[] = [];
let activePrompt: PendingPrompt | null = null;

function advanceQueue(set: (partial: Partial<CrsTransformWarningState>) => void): void {
  const next = queue.shift() ?? null;
  activePrompt = next;
  set({ request: next ? next.request : null });
}

/**
 * App-wide store backing {@link CrsTransformWarningDialog}. Queues overlapping
 * prompts (e.g. a multi-file drop) so every file requiring confirmation gets
 * its own clear decision without dropping or clobbering another prompt.
 */
export const useCrsTransformWarning = create<CrsTransformWarningState>((set) => ({
  request: null,
  mounted: false,
  setMounted: (mounted) => set({ mounted }),
  prompt: (request) =>
    new Promise<boolean>((resolve) => {
      const entry: PendingPrompt = { request, resolve };
      if (!activePrompt) {
        activePrompt = entry;
        set({ request });
      } else {
        queue.push(entry);
      }
    }),
  confirm: () => {
    const current = activePrompt;
    if (!current) return;
    const canContinue =
      current.request.evaluation.status !== "unavailable" ||
      current.request.allowContinueOnUnavailable === true;
    advanceQueue(set);
    current.resolve(canContinue);
  },
  cancel: () => {
    const current = activePrompt;
    if (!current) return;
    advanceQueue(set);
    current.resolve(false);
  },
  reset: () => {
    const pending = [activePrompt, ...queue].filter((item): item is PendingPrompt => item !== null);
    activePrompt = null;
    queue.length = 0;
    set({ request: null, mounted: false });
    for (const item of pending) item.resolve(false);
  },
}));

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
  onPrompt?: (request: CrsTransformWarningRequest) => boolean | Promise<boolean>;
}

/**
 * Evaluate a required CRS transformation before placing data on the map.
 *
 * When the transformation is unavailable or below the selected accuracy
 * threshold, prompts the user via {@link CrsTransformWarningDialog} (or an
 * injected `onPrompt`) and returns both the continue/cancel decision and the
 * persistable {@link CrsTransformMetadataRecord} to retain on the layer.
 */
export async function confirmCrsTransformPlacement(
  sourceCrs: string | null | undefined,
  options: ConfirmCrsTransformOptions,
): Promise<CrsTransformPlacementOutcome> {
  const thresholdMeters =
    options.thresholdMeters !== undefined
      ? options.thresholdMeters
      : effectiveCrsTransformAccuracyThreshold(useAppStore.getState().preferences.map);

  let registry = getLoadedCrsRegistry();
  let evaluation = await evaluateCrsTransform(sourceCrs, {
    targetCrs: options.targetCrs,
    thresholdMeters,
    resolveLabel: makeLabelResolver(registry),
  });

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

  const request: CrsTransformWarningRequest = {
    layerName: options.layerName,
    evaluation,
    allowContinueOnUnavailable: options.allowContinueOnUnavailable,
  };

  let proceed: boolean;
  let promptedUser = false;
  if (options.onPrompt) {
    promptedUser = true;
    proceed = await options.onPrompt(request);
  } else if (useCrsTransformWarning.getState().mounted) {
    promptedUser = true;
    proceed = await useCrsTransformWarning.getState().prompt(request);
  } else {
    // Non-UI / headless fallback: never silently place an unavailable transform,
    // while allowing approximate transforms without falsely recording user approval.
    proceed = evaluation.status !== "unavailable";
  }

  if (!proceed) {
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

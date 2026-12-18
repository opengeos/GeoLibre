/**
 * Shared GPS track recovery utilities: checkpoint summaries, saving/exporting
 * recovered tracks through the same GeoJSON/GPX pipeline as GpsTrackingDialog,
 * cross-component handoff from the startup recovery dialog to GpsTrackingDialog,
 * and lightweight multi-tab liveness probing so a second browser tab does not
 * prompt while another tab is actively recording.
 */
import type { FeatureCollection } from "geojson";
import {
  buildTrackGpx,
  GPS_TRACK_FLAG,
  lineSegments,
  trackFeatureCollection,
  trackPointCount,
  trackSegmentCount,
  trackStats,
  type GpsTrackSegments,
} from "./gps-tracking";
import {
  clearGpsTrackCheckpoint,
  loadGpsTrackCheckpointRecord,
  saveGpsTrackCheckpoint,
  type GpsTrackCheckpoint,
  type StorageLike,
} from "./gps-wake-lock";
import { logGpsFailure } from "./gps-diagnostics";
import { saveTextFileWithOutcome } from "./tauri-io";

export interface GpsTrackCheckpointSummary {
  pointCount: number;
  segmentCount: number;
  drawableSegmentCount: number;
  distanceM: number;
  durationS: number;
  canSaveOrExport: boolean;
  startedAt: number;
  savedAt: number;
  recordingState: GpsTrackCheckpoint["recordingState"];
  source: GpsTrackCheckpoint["source"];
  receiverLabel: string | null;
}

/** Derive display statistics and capabilities for a persisted GPS checkpoint. */
export function summarizeGpsCheckpoint(checkpoint: GpsTrackCheckpoint): GpsTrackCheckpointSummary {
  const stats = trackStats(checkpoint.segments);
  const drawableSegmentCount = lineSegments(checkpoint.segments).length;
  return {
    pointCount: stats.pointCount,
    segmentCount: trackSegmentCount(checkpoint.segments),
    drawableSegmentCount,
    distanceM: stats.distanceM,
    durationS: stats.durationS,
    canSaveOrExport: stats.pointCount >= 2 && drawableSegmentCount > 0,
    startedAt: checkpoint.startedAt,
    savedAt: checkpoint.savedAt,
    recordingState: checkpoint.recordingState,
    source: checkpoint.source,
    receiverLabel: checkpoint.receiverLabel,
  };
}

export interface GpsTrackLayerStoreLike {
  addGeoJsonLayer: (name: string, geojson: FeatureCollection) => string;
  updateLayer: (id: string, patch: { metadata: Record<string, unknown> }) => void;
}

/**
 * Save recorded GPS track segments into the project store as a GeoJSON layer
 * tagged with {@link GPS_TRACK_FLAG}. Returns the new layer id, or null when
 * no segment has at least 2 points.
 */
export function saveGpsTrackLayer(
  segments: GpsTrackSegments,
  name: string,
  store: GpsTrackLayerStoreLike,
): string | null {
  if (lineSegments(segments).length === 0) return null;
  const id = store.addGeoJsonLayer(name, trackFeatureCollection(segments));
  store.updateLayer(id, { metadata: { [GPS_TRACK_FLAG]: true } });
  return id;
}

/** Segments containing a single fix, which `lineSegments()` omits on save/export. */
export function singletonSegments(segments: GpsTrackSegments): GpsTrackSegments {
  return segments.filter((seg) => seg.length === 1);
}

/**
 * Check whether the checkpoint currently stored in `storage` still matches
 * `checkpoint` (same start time, last-saved timestamp, and point count).
 * Prevents a recovery dialog opened earlier from deleting or overwriting a
 * checkpoint that another tab has since resumed or replaced.
 */
export function checkpointMatchesStored(
  checkpoint: GpsTrackCheckpoint,
  storage?: StorageLike | null,
): boolean {
  const stored = loadGpsTrackCheckpointRecord(storage);
  if (!stored) return false;
  return (
    stored.startedAt === checkpoint.startedAt &&
    stored.savedAt === checkpoint.savedAt &&
    trackPointCount(stored.segments) === trackPointCount(checkpoint.segments)
  );
}

/**
 * Reconcile persisted checkpoint storage after a confirmed save or export.
 * When `lineSegments()` dropped any 1-point segments, preserve those omitted
 * fixes in storage and return the narrowed checkpoint; otherwise clear storage
 * and return null.
 */
export function reconcileCheckpointAfterOutput(
  checkpoint: GpsTrackCheckpoint,
  storage?: StorageLike | null,
  now: number = Date.now(),
): GpsTrackCheckpoint | null {
  const remaining = singletonSegments(checkpoint.segments);
  if (remaining.length === 0) {
    clearGpsTrackCheckpoint(storage);
    return null;
  }
  saveGpsTrackCheckpoint(
    remaining,
    storage,
    {
      recordingState: "paused",
      startedAt: checkpoint.startedAt,
      source: checkpoint.source,
      receiverLabel: checkpoint.receiverLabel,
      settings: checkpoint.settings,
    },
    now,
  );
  return {
    ...checkpoint,
    version: 2,
    savedAt: now,
    recordingState: "paused",
    segments: remaining,
  };
}

export type GpsTrackExportFormat = "gpx" | "geojson";
export type GpsTrackExportResult = "exported" | "downloaded" | "cancelled" | "failed";

/**
 * Export recorded GPS track segments as GPX 1.1 or GeoJSON using the platform
 * file dialog (or browser download fallback). Returns `"exported"` only when
 * the write completed through a confirmed save path (Tauri native dialog,
 * File System Access picker, or OS share sheet), `"downloaded"` when the
 * browser fell back to an unconfirmed anchor download (including after a
 * non-abort picker error), `"cancelled"` when dismissed, or `"failed"` on error.
 */
export async function exportGpsTrackFile(
  segments: GpsTrackSegments,
  name: string,
  format: GpsTrackExportFormat,
  saveTextFn: typeof saveTextFileWithOutcome = saveTextFileWithOutcome,
): Promise<GpsTrackExportResult> {
  if (lineSegments(segments).length === 0) return "cancelled";
  const content =
    format === "gpx"
      ? buildTrackGpx(segments, name)
      : JSON.stringify(trackFeatureCollection(segments), null, 2);
  try {
    const outcome = await saveTextFn(content, {
      defaultName: `${name.replace(/[\\/:]+/g, "-")}.${format}`,
      filters: [
        format === "gpx"
          ? { name: "GPX", extensions: ["gpx"] }
          : { name: "GeoJSON", extensions: ["geojson", "json"] },
      ],
      browserTypes: [
        format === "gpx"
          ? { description: "GPX", accept: { "application/gpx+xml": [".gpx"] } }
          : {
              description: "GeoJSON",
              accept: { "application/geo+json": [".geojson", ".json"] },
            },
      ],
      mimeType: format === "gpx" ? "application/gpx+xml" : "application/geo+json",
    });
    if (!outcome.path) return "cancelled";
    return outcome.confirmed ? "exported" : "downloaded";
  } catch (error) {
    logGpsFailure(`GPS: exporting the track as ${format} failed`, error);
    return "failed";
  }
}

export type GpsTrackRecoveryAction = "resume" | "review";

export interface PendingGpsTrackRecovery {
  checkpoint: GpsTrackCheckpoint;
  action: GpsTrackRecoveryAction;
}

let pendingRecovery: PendingGpsTrackRecovery | null = null;
const recoveryListeners = new Set<() => void>();

/**
 * Queue a recovered GPS checkpoint for GpsTrackingDialog and notify listeners
 * (the toolbar opens the dialog; the dialog takes the pending payload).
 */
export function requestGpsTrackRecovery(
  checkpoint: GpsTrackCheckpoint,
  action: GpsTrackRecoveryAction = "resume",
): void {
  pendingRecovery = { checkpoint, action };
  for (const listener of [...recoveryListeners]) {
    try {
      listener();
    } catch (error) {
      logGpsFailure("GPS: track recovery handoff listener failed", error);
    }
  }
}

/** Consume the queued GPS track recovery payload, if any. */
export function takePendingGpsTrackRecovery(): PendingGpsTrackRecovery | null {
  const current = pendingRecovery;
  pendingRecovery = null;
  return current;
}

/** Clear any queued GPS track recovery payload (primarily for test teardown). */
export function clearPendingGpsTrackRecovery(): void {
  pendingRecovery = null;
}

/** Subscribe to GPS track recovery handoff requests. */
export function onGpsTrackRecoveryRequest(listener: () => void): () => void {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
}

const GPS_LIVE_RECORDING_CHANNEL = "geolibre-gps-recording-live";
/** Default probe window for sibling tabs answering a live-recording ping. */
export const GPS_LIVE_PROBE_MS = 250;
/** Longer probe window before starting a new recording when another tab may own storage. */
export const GPS_RECORD_LIVE_PROBE_MS = 350;

/**
 * Unique identifier for this document load. Generated in memory rather than
 * persisted in sessionStorage so duplicated or opener-spawned tabs never
 * inherit the same ID and self-filter a sibling tab's live-recording reply.
 */
const DOCUMENT_GPS_TAB_ID =
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * Answer liveness pings from sibling tabs while this tab owns an active or
 * paused GPS track recording, and broadcast active/inactive transitions so
 * already-open sibling tabs update their recording guard in real time.
 */
export function announceLiveGpsRecording(tabId: string = DOCUMENT_GPS_TAB_ID): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(GPS_LIVE_RECORDING_CHANNEL);
  } catch {
    return () => {};
  }
  const post = (type: "active" | "inactive") => {
    try {
      channel.postMessage({ type, tabId });
    } catch {
      // Ignore post errors if the channel closed concurrently.
    }
  };
  channel.onmessage = (event: MessageEvent<{ type?: string } | null>) => {
    if (event.data?.type === "ping") post("active");
  };
  const onPageHide = () => post("inactive");
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
  }
  post("active");
  return () => {
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
    }
    post("inactive");
    try {
      channel.close();
    } catch {
      // Ignore close errors.
    }
  };
}

/**
 * Subscribe to live GPS recording activity in sibling tabs. Sends an immediate
 * ping so any tab already recording replies right away, and tracks active
 * sibling tab IDs across active/inactive broadcasts.
 */
export function subscribeLiveGpsRecording(
  onChange: (otherTabRecording: boolean) => void,
  tabId: string = DOCUMENT_GPS_TAB_ID,
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(GPS_LIVE_RECORDING_CHANNEL);
  } catch {
    return () => {};
  }
  const activePeers = new Set<string>();
  let lastReported = false;
  const emit = () => {
    const next = activePeers.size > 0;
    if (next !== lastReported) {
      lastReported = next;
      onChange(next);
    }
  };
  channel.onmessage = (event: MessageEvent<{ type?: string; tabId?: string } | null>) => {
    const peerId = event.data?.tabId;
    if (typeof peerId !== "string" || peerId === tabId) return;
    if (event.data?.type === "active") {
      activePeers.add(peerId);
      emit();
    } else if (event.data?.type === "inactive") {
      activePeers.delete(peerId);
      emit();
    }
  };
  try {
    channel.postMessage({ type: "ping" });
  } catch {
    // Ignore post errors.
  }
  return () => {
    try {
      channel.close();
    } catch {
      // Ignore close errors.
    }
  };
}

/**
 * Probe whether another live tab on the same origin is currently recording a
 * GPS track. Only called when a persisted checkpoint exists on startup or
 * when opening the GPS dialog directly.
 */
export async function hasOtherLiveGpsRecordingTab(
  timeoutMs: number = GPS_LIVE_PROBE_MS,
  tabId: string = DOCUMENT_GPS_TAB_ID,
): Promise<boolean> {
  if (typeof BroadcastChannel === "undefined") return false;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(GPS_LIVE_RECORDING_CHANNEL);
  } catch {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (found: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
      resolve(found);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    channel.onmessage = (event: MessageEvent<{ type?: string; tabId?: string } | null>) => {
      if (
        event.data?.type === "active" &&
        typeof event.data.tabId === "string" &&
        event.data.tabId !== tabId
      ) {
        finish(true);
      }
    };
    try {
      channel.postMessage({ type: "ping" });
    } catch {
      finish(false);
    }
  });
}

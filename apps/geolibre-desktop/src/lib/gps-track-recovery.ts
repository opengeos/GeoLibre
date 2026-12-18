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

/** Outcome of reconciling storage after a confirmed save or export. */
export type ReconcileCheckpointResult =
  | { status: "cleared" }
  | { status: "narrowed"; checkpoint: GpsTrackCheckpoint }
  | { status: "failed"; checkpoint: GpsTrackCheckpoint };

/**
 * Reconcile persisted checkpoint storage after a confirmed save or export.
 * Checks storage mutation acknowledgment so the UI never adopts an uncommitted
 * state: returns `"cleared"` only when removal succeeds, `"narrowed"` only
 * when writing omitted 1-point segments succeeds, and `"failed"` (retaining
 * the original checkpoint identity) if storage refuses the mutation.
 */
export function reconcileCheckpointAfterOutput(
  checkpoint: GpsTrackCheckpoint,
  storage?: StorageLike | null,
  now: number = Date.now(),
): ReconcileCheckpointResult {
  const remaining = singletonSegments(checkpoint.segments);
  if (remaining.length === 0) {
    const cleared = clearGpsTrackCheckpoint(storage);
    return cleared ? { status: "cleared" } : { status: "failed", checkpoint };
  }
  const saved = saveGpsTrackCheckpoint(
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
  if (!saved) {
    return { status: "failed", checkpoint };
  }
  return {
    status: "narrowed",
    checkpoint: {
      ...checkpoint,
      version: 2,
      savedAt: now,
      recordingState: "paused",
      segments: remaining,
    },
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

export const GPS_LIVE_RECORDING_CHANNEL = "geolibre-gps-recording-live";
/** Storage key holding the current tab's short-lived recording ownership claim. */
export const GPS_TRACK_OWNER_KEY = "geolibre.gpsTracking.activeOwner";
/** Lease duration for a tab's ownership claim when no BroadcastChannel reply arrives. */
export const GPS_OWNER_LEASE_TTL_MS = 60_000;
const GPS_OWNER_REFRESH_MS = 20_000;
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

export interface GpsOwnerClaim {
  tabId: string;
  claimedAt: number;
}

function defaultOwnerStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function parseOwnerClaim(raw: string | null): GpsOwnerClaim | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { tabId?: unknown; claimedAt?: unknown };
    if (
      typeof parsed?.tabId === "string" &&
      parsed.tabId.length > 0 &&
      typeof parsed.claimedAt === "number" &&
      Number.isFinite(parsed.claimedAt)
    ) {
      return { tabId: parsed.tabId, claimedAt: parsed.claimedAt };
    }
  } catch {
    // Ignore corrupt owner claim payloads.
  }
  return null;
}

/**
 * Record this tab's ownership claim in storage and read it back to narrow
 * cross-tab races when starting a recording or handing off a resume.
 */
export function claimGpsRecordingOwnership(
  storage: StorageLike | null = defaultOwnerStorage(),
  tabId: string = DOCUMENT_GPS_TAB_ID,
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const existing = parseOwnerClaim(storage.getItem(GPS_TRACK_OWNER_KEY));
    if (
      existing &&
      existing.tabId !== tabId &&
      now - existing.claimedAt <= GPS_OWNER_LEASE_TTL_MS
    ) {
      return false;
    }
    storage.setItem(GPS_TRACK_OWNER_KEY, JSON.stringify({ tabId, claimedAt: now }));
    const confirmed = parseOwnerClaim(storage.getItem(GPS_TRACK_OWNER_KEY));
    return confirmed?.tabId === tabId;
  } catch {
    return false;
  }
}

/** Release this tab's ownership claim if it still owns the key. */
export function releaseGpsRecordingOwnership(
  storage: StorageLike | null = defaultOwnerStorage(),
  tabId: string = DOCUMENT_GPS_TAB_ID,
): void {
  if (!storage) return;
  try {
    const current = parseOwnerClaim(storage.getItem(GPS_TRACK_OWNER_KEY));
    if (!current || current.tabId === tabId) {
      storage.removeItem(GPS_TRACK_OWNER_KEY);
    }
  } catch {
    // Ignore storage errors on cleanup.
  }
}

/**
 * Read a fresh ownership claim belonging to a *different* tab, or null if
 * absent, expired, or owned by this tab.
 */
export function readOtherGpsRecordingOwner(
  storage: StorageLike | null = defaultOwnerStorage(),
  tabId: string = DOCUMENT_GPS_TAB_ID,
  now: number = Date.now(),
): GpsOwnerClaim | null {
  if (!storage) return null;
  try {
    const claim = parseOwnerClaim(storage.getItem(GPS_TRACK_OWNER_KEY));
    if (!claim || claim.tabId === tabId) return null;
    if (now - claim.claimedAt > GPS_OWNER_LEASE_TTL_MS) return null;
    return claim;
  } catch {
    return null;
  }
}

/**
 * Answer liveness pings from sibling tabs while this tab owns an active or
 * paused GPS track recording, maintain its storage ownership lease, and
 * broadcast active/inactive transitions so sibling tabs stay synchronized.
 */
export function announceLiveGpsRecording(tabId: string = DOCUMENT_GPS_TAB_ID): () => void {
  const refreshLease = (): boolean => {
    const storage = defaultOwnerStorage();
    if (!storage) return true;
    if (claimGpsRecordingOwnership(storage, tabId)) return true;
    return readOtherGpsRecordingOwner(storage, tabId) === null;
  };
  let ownsLease = refreshLease();
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(GPS_LIVE_RECORDING_CHANNEL);
    } catch {
      channel = null;
    }
  }
  const post = (type: "active" | "inactive") => {
    if (!channel) return;
    try {
      channel.postMessage({ type, tabId });
    } catch {
      // Ignore post errors if the channel closed concurrently.
    }
  };
  if (channel) {
    channel.onmessage = (event: MessageEvent<{ type?: string } | null>) => {
      if (event.data?.type === "ping") {
        ownsLease = refreshLease();
        if (ownsLease) post("active");
      }
    };
  }
  const refreshTimer = setInterval(() => {
    const stillOwns = refreshLease();
    if (stillOwns) {
      ownsLease = true;
      post("active");
    } else if (ownsLease) {
      ownsLease = false;
      post("inactive");
    }
  }, GPS_OWNER_REFRESH_MS);
  const onPageHide = () => {
    releaseGpsRecordingOwnership(defaultOwnerStorage(), tabId);
    post("inactive");
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
  }
  if (ownsLease) post("active");
  return () => {
    clearInterval(refreshTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
    }
    releaseGpsRecordingOwnership(defaultOwnerStorage(), tabId);
    post("inactive");
    try {
      channel?.close();
    } catch {
      // Ignore close errors.
    }
  };
}

export interface SubscribeLiveGpsRecordingOptions {
  /** Expire silent peers after this duration without a heartbeat (defaults to GPS_OWNER_LEASE_TTL_MS). */
  peerTtlMs?: number;
  /** Interval for pruning stale peers and pinging active peers (defaults to GPS_OWNER_REFRESH_MS). */
  pruneIntervalMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

/**
 * Subscribe to live GPS recording activity in sibling tabs. Sends an immediate
 * ping so any tab already recording replies right away, tracks active sibling
 * tab IDs with last-seen timestamps, and expires stale peers whose tab crashed
 * without sending `inactive`.
 */
export function subscribeLiveGpsRecording(
  onChange: (otherTabRecording: boolean) => void,
  tabId: string = DOCUMENT_GPS_TAB_ID,
  options?: SubscribeLiveGpsRecordingOptions,
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(GPS_LIVE_RECORDING_CHANNEL);
  } catch {
    return () => {};
  }
  const peerTtlMs = options?.peerTtlMs ?? GPS_OWNER_LEASE_TTL_MS;
  const pruneIntervalMs = options?.pruneIntervalMs ?? GPS_OWNER_REFRESH_MS;
  const now = options?.now ?? (() => Date.now());
  const activePeers = new Map<string, number>();
  let lastReported = false;
  const pruneStalePeers = () => {
    const cutoff = now() - peerTtlMs;
    for (const [peerId, lastSeenAt] of activePeers) {
      if (lastSeenAt < cutoff) {
        activePeers.delete(peerId);
      }
    }
  };
  const emit = () => {
    pruneStalePeers();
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
      activePeers.set(peerId, now());
      emit();
    } else if (event.data?.type === "inactive") {
      activePeers.delete(peerId);
      emit();
    }
  };
  const pruneTimer = setInterval(() => {
    if (activePeers.size === 0) return;
    emit();
    if (activePeers.size > 0) {
      try {
        channel.postMessage({ type: "ping" });
      } catch {
        // Ignore post errors.
      }
    }
  }, pruneIntervalMs);
  try {
    channel.postMessage({ type: "ping" });
  } catch {
    // Ignore post errors.
  }
  return () => {
    clearInterval(pruneTimer);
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

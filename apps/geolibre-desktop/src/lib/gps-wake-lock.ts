/**
 * Screen wake-lock management and resilient track checkpoint persistence for
 * mobile/field GPS track logging.
 *
 * Delegates Screen Wake Lock acquisition/re-acquire/dedupe to the shared
 * {@link createWakeLockController} helper in `./wake-lock`, and provides
 * throttled checkpoint persistence so an unexpected mobile WebView reload or
 * background eviction does not lose recorded fixes without causing O(n^2)
 * serialization on every GPS fix.
 */

import {
  normalizeGpsSettings,
  type GpsFix,
  type GpsTrackingSettings,
  type GpsTrackSegments,
} from "./gps-tracking";
import {
  createWakeLockController,
  type WakeLockNavigatorLike,
  type WakeLockSentinelLike,
} from "./wake-lock";

export type { WakeLockNavigatorLike, WakeLockSentinelLike };

export const GPS_TRACK_CHECKPOINT_KEY = "geolibre.gpsTracking.activeCheckpoint";
export const GPS_CHECKPOINT_THROTTLE_MS = 5_000;
/** Periodic background refresh while a track is actively recording or paused. */
export const GPS_CHECKPOINT_PERIODIC_MS = 30_000;
const MAX_CHECKPOINT_FIXES = 25_000;

export type GpsCheckpointRecordingState = "recording" | "paused";
export type GpsCheckpointPositionSource = "device" | "nmea";

/** Optional recording metadata persisted alongside track segments. */
export interface GpsTrackCheckpointMeta {
  recordingState?: GpsCheckpointRecordingState;
  startedAt?: number;
  source?: GpsCheckpointPositionSource;
  receiverLabel?: string | null;
  settings?: GpsTrackingSettings;
}

/** Full persisted checkpoint payload returned when recovering an unfinished recording. */
export interface GpsTrackCheckpoint {
  version: 1 | 2;
  savedAt: number;
  segments: GpsTrackSegments;
  recordingState: GpsCheckpointRecordingState;
  startedAt: number;
  source: GpsCheckpointPositionSource;
  receiverLabel: string | null;
  settings?: GpsTrackingSettings;
}

export interface WakeLockDocumentLike {
  visibilityState?: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface GpsWakeLockController {
  /** Begin holding the screen wake lock (idempotent, deduplicates in-flight requests). */
  start(): Promise<boolean>;
  /** Release the screen wake lock and detach visibility listeners. */
  stop(): Promise<void>;
  /** Whether a wake lock sentinel is currently held. */
  isHeld(): boolean;
}

/**
 * Create a lifecycle-safe Screen Wake Lock controller backed by the shared
 * {@link createWakeLockController} implementation.
 */
export function createGpsWakeLockController(deps?: {
  nav?: WakeLockNavigatorLike | null;
  doc?: WakeLockDocumentLike | null;
}): GpsWakeLockController {
  let held = false;
  let inner: ReturnType<typeof createWakeLockController> | null = null;

  const ensureInner = () => {
    if (inner) return inner;
    const nav = deps?.nav === null ? {} : deps?.nav;
    const doc =
      deps?.doc === null
        ? ({
            visibilityState: "visible",
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          } as unknown as Pick<
            Document,
            "visibilityState" | "addEventListener" | "removeEventListener"
          >)
        : (deps?.doc as
            | Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">
            | undefined);
    inner = createWakeLockController({
      navigator: nav,
      document: doc,
      onChange: (active) => {
        held = active;
      },
    });
    return inner;
  };

  return {
    async start(): Promise<boolean> {
      const ok = await ensureInner().acquire();
      held = ok;
      return ok;
    },
    async stop(): Promise<void> {
      const current = inner;
      inner = null;
      held = false;
      if (current) {
        await current.release();
        current.dispose();
      }
    },
    isHeld(): boolean {
      return held;
    },
  };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Upper bound for plausible Unix millisecond timestamps (2100-01-01T00:00:00Z). */
const MAX_VALID_TIMESTAMP_MS = 4_102_444_800_000;

function isValidFix(value: unknown): value is GpsFix {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.lng === "number" &&
    Number.isFinite(candidate.lng) &&
    Math.abs(candidate.lng) <= 180 &&
    typeof candidate.lat === "number" &&
    Number.isFinite(candidate.lat) &&
    Math.abs(candidate.lat) <= 90 &&
    typeof candidate.accuracy === "number" &&
    Number.isFinite(candidate.accuracy) &&
    candidate.accuracy >= 0 &&
    typeof candidate.timestamp === "number" &&
    Number.isFinite(candidate.timestamp) &&
    candidate.timestamp >= 0 &&
    candidate.timestamp <= MAX_VALID_TIMESTAMP_MS
  );
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeRecordingState(value: unknown): GpsCheckpointRecordingState {
  return value === "recording" ? "recording" : "paused";
}

function normalizePositionSource(value: unknown): GpsCheckpointPositionSource {
  return value === "nmea" ? "nmea" : "device";
}

function normalizeReceiverLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Persist an in-progress or paused track recording so a crash, accidental
 * close, reload, or mobile WebView suspension can recover logged fixes and
 * recording metadata. Truncates oldest fixes if above the safety cap so
 * storage quota is bounded.
 */
export function saveGpsTrackCheckpoint(
  segments: GpsTrackSegments,
  storage: StorageLike | null = defaultStorage(),
  meta?: GpsTrackCheckpointMeta,
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  const nonEmpty = segments.filter((seg) => seg.length > 0);
  if (nonEmpty.length === 0) {
    clearGpsTrackCheckpoint(storage);
    return true;
  }
  let remaining = MAX_CHECKPOINT_FIXES;
  const bounded: GpsTrackSegments = [];
  // Keep the most recent fixes if the recording exceeds the cap.
  for (let i = nonEmpty.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const seg = nonEmpty[i];
    if (seg.length <= remaining) {
      bounded.unshift(seg);
      remaining -= seg.length;
    } else {
      bounded.unshift(seg.slice(seg.length - remaining));
      remaining = 0;
    }
  }
  const firstTimestamp = bounded[0]?.[0]?.timestamp ?? now;
  const startedAt =
    typeof meta?.startedAt === "number" && Number.isFinite(meta.startedAt)
      ? meta.startedAt
      : firstTimestamp;
  const payload: GpsTrackCheckpoint = {
    version: 2,
    savedAt: now,
    segments: bounded,
    recordingState: meta?.recordingState === "paused" ? "paused" : "recording",
    startedAt,
    source: normalizePositionSource(meta?.source),
    receiverLabel: normalizeReceiverLabel(meta?.receiverLabel),
    ...(meta?.settings ? { settings: normalizeGpsSettings(meta.settings) } : {}),
  };
  try {
    storage.setItem(GPS_TRACK_CHECKPOINT_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/** Maximum age of a saved GPS checkpoint before it is treated as stale (7 days). */
export const GPS_CHECKPOINT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ThrottledCheckpointSaver {
  /** Save at most once per `intervalMs`; queues a trailing write when throttled. */
  schedule(segments: GpsTrackSegments, meta?: GpsTrackCheckpointMeta): boolean | null;
  /** Flush immediately regardless of throttle interval. */
  flush(segments: GpsTrackSegments, meta?: GpsTrackCheckpointMeta): boolean;
  /** Reset throttle state and cancel any pending trailing write. */
  reset(): void;
}

/**
 * Throttle GPS track checkpoint writes to bound `localStorage` serialization
 * frequency on high-frequency fixes while still scheduling a trailing write for
 * throttled fixes (so a fix recorded right after a flush is never stranded) and
 * allowing immediate flushes on pagehide / beforeunload / visibilitychange / pause.
 */
export function createThrottledCheckpointSaver(options?: {
  intervalMs?: number;
  storage?: StorageLike | null;
  now?: () => number;
  onSaveResult?: (ok: boolean, segments: GpsTrackSegments, meta?: GpsTrackCheckpointMeta) => void;
}): ThrottledCheckpointSaver {
  const intervalMs = options?.intervalMs ?? GPS_CHECKPOINT_THROTTLE_MS;
  const now = options?.now ?? Date.now;
  let lastSavedAt = -Infinity;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSegments: GpsTrackSegments | null = null;
  let pendingMeta: GpsTrackCheckpointMeta | undefined;

  const cancelPending = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingSegments = null;
    pendingMeta = undefined;
  };

  const writeNow = (segments: GpsTrackSegments, meta?: GpsTrackCheckpointMeta): boolean => {
    cancelPending();
    const ok = saveGpsTrackCheckpoint(
      segments,
      options?.storage !== undefined ? options.storage : defaultStorage(),
      meta,
    );
    lastSavedAt = now();
    options?.onSaveResult?.(ok, segments, meta);
    return ok;
  };

  return {
    schedule(segments: GpsTrackSegments, meta?: GpsTrackCheckpointMeta): boolean | null {
      const elapsed = now() - lastSavedAt;
      if (elapsed < intervalMs) {
        pendingSegments = segments;
        pendingMeta = meta;
        if (pendingTimer === null) {
          const delay = Math.max(0, intervalMs - elapsed);
          pendingTimer = setTimeout(() => {
            const latestSegments = pendingSegments;
            const latestMeta = pendingMeta;
            pendingTimer = null;
            pendingSegments = null;
            pendingMeta = undefined;
            if (latestSegments) writeNow(latestSegments, latestMeta);
          }, delay);
        }
        return null;
      }
      return writeNow(segments, meta);
    },
    flush(segments: GpsTrackSegments, meta?: GpsTrackCheckpointMeta): boolean {
      return writeNow(segments, meta);
    },
    reset(): void {
      cancelPending();
      lastSavedAt = -Infinity;
    },
  };
}

/**
 * Restore a previously checkpointed track recording with its metadata, or null
 * if absent, invalid, or stale. Supports both legacy v1 and v2 payloads.
 */
export function loadGpsTrackCheckpointRecord(
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): GpsTrackCheckpoint | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(GPS_TRACK_CHECKPOINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      savedAt?: unknown;
      segments?: unknown;
      recordingState?: unknown;
      startedAt?: unknown;
      source?: unknown;
      receiverLabel?: unknown;
      settings?: unknown;
    };
    if ((parsed?.version !== 1 && parsed?.version !== 2) || !Array.isArray(parsed.segments)) {
      return null;
    }
    // Treat a missing or non-numeric savedAt as expired (0) so corrupted or
    // undated checkpoints cannot linger indefinitely.
    const savedAt =
      typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0;
    if (now - savedAt > GPS_CHECKPOINT_MAX_AGE_MS) {
      clearGpsTrackCheckpoint(storage);
      return null;
    }
    const segments: GpsTrackSegments = [];
    for (const seg of parsed.segments) {
      if (!Array.isArray(seg)) continue;
      const valid = seg.filter(isValidFix).map((fix) => {
        const sat = finiteOrNull(fix.satellites);
        return {
          lng: fix.lng,
          lat: fix.lat,
          accuracy: fix.accuracy,
          satellites: sat !== null && sat >= 0 ? Math.floor(sat) : null,
          altitude: finiteOrNull(fix.altitude),
          heading: finiteOrNull(fix.heading),
          speed: finiteOrNull(fix.speed),
          timestamp: fix.timestamp,
        };
      });
      if (valid.length > 0) segments.push(valid);
    }
    if (segments.length === 0) return null;
    const firstTimestamp = segments[0][0].timestamp;
    const startedAt =
      typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt)
        ? parsed.startedAt
        : firstTimestamp;
    return {
      version: parsed.version,
      savedAt,
      segments,
      recordingState:
        parsed.version === 2 ? normalizeRecordingState(parsed.recordingState) : "paused",
      startedAt,
      source: normalizePositionSource(parsed.source),
      receiverLabel: normalizeReceiverLabel(parsed.receiverLabel),
      ...(parsed.settings && typeof parsed.settings === "object"
        ? { settings: normalizeGpsSettings(parsed.settings) }
        : {}),
    };
  } catch {
    return null;
  }
}

/** Restore a previously checkpointed track's segments, or null if absent/invalid/stale. */
export function loadGpsTrackCheckpoint(
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): GpsTrackSegments | null {
  return loadGpsTrackCheckpointRecord(storage, now)?.segments ?? null;
}

/** Remove any stored active GPS track checkpoint. Returns true when removal succeeded. */
export function clearGpsTrackCheckpoint(storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(GPS_TRACK_CHECKPOINT_KEY);
    return true;
  } catch {
    return false;
  }
}

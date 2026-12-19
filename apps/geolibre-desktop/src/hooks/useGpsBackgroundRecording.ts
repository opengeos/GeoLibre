import { useCallback, useEffect, useLayoutEffect, useRef, type MutableRefObject } from "react";
import i18next from "i18next";
import type { GpsTrackSegments } from "../lib/gps-tracking";
import {
  clearGpsTrackCheckpoint,
  createGpsWakeLockController,
  createThrottledCheckpointSaver,
  GPS_CHECKPOINT_PERIODIC_MS,
  type GpsTrackCheckpointMeta,
  type GpsWakeLockController,
  type ThrottledCheckpointSaver,
} from "../lib/gps-wake-lock";
import { announceLiveGpsRecording, readOtherGpsRecordingOwner } from "../lib/gps-track-recovery";
import { notify } from "../lib/notify";

/**
 * Build a lightweight O(segments) signature covering track segments and
 * recording metadata so periodic checkpoint ticks skip redundant serialization
 * when nothing has changed since the last successful write.
 */
export function computeCheckpointSignature(
  segments: GpsTrackSegments,
  meta?: GpsTrackCheckpointMeta,
): string {
  let firstTs = 0;
  let lastTs = 0;
  const lengths: number[] = [];
  for (const seg of segments) {
    if (seg.length === 0) continue;
    lengths.push(seg.length);
    if (firstTs === 0) firstTs = seg[0].timestamp;
    lastTs = seg[seg.length - 1].timestamp;
  }
  const s = meta?.settings;
  return [
    lengths.join(","),
    firstTs,
    lastTs,
    meta?.recordingState ?? "",
    meta?.startedAt ?? "",
    meta?.source ?? "",
    meta?.receiverLabel ?? "",
    s ? `${s.minDistanceM}:${s.minTimeS}:${s.maxAccuracyM}` : "",
  ].join("|");
}

/**
 * Refresh `savedAt` at least once per day for an unchanged active/paused
 * recording so a multi-day paused session stays well inside the 7-day
 * staleness window without re-serializing on every 30s tick.
 */
const GPS_CHECKPOINT_HEARTBEAT_MS = 24 * 60 * 60 * 1000;

/**
 * Keep the device screen awake while actively recording a GPS track, throttle
 * per-fix track checkpoint writes, periodically refresh active and paused
 * checkpoints when dirty, and flush immediately on `visibilitychange`,
 * `pagehide`, `beforeunload`, pause, resume, or unmount so crashes, reloads,
 * or mobile OS suspension do not lose fixes.
 */
export function useGpsBackgroundRecording(
  recording: "off" | "recording" | "paused",
  fixesRef: MutableRefObject<GpsTrackSegments>,
  onRestoredCount: (count: number) => void,
  getMeta?: () => GpsTrackCheckpointMeta,
): {
  scheduleCheckpoint: (segments: GpsTrackSegments) => void;
  flushCheckpoint: (segments: GpsTrackSegments) => void;
  clearCheckpoint: () => boolean;
  reconcileAfterExport: (unchangedSinceExport: boolean) => boolean;
} {
  const wakeLockRef = useRef<GpsWakeLockController | null>(null);
  const saverRef = useRef<ThrottledCheckpointSaver | null>(null);
  const warnedQuotaRef = useRef(false);
  const restoredOnceRef = useRef(false);
  const checkpointClearedRef = useRef(false);
  const mountedRef = useRef(true);
  const lastSavedSignatureRef = useRef<string | null>(null);
  const lastSavedAtRef = useRef<number>(-Infinity);
  const getMetaRef = useRef(getMeta);
  useLayoutEffect(() => {
    getMetaRef.current = getMeta;
  }, [getMeta]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const readMeta = useCallback((): GpsTrackCheckpointMeta | undefined => {
    return getMetaRef.current?.();
  }, []);

  const getSaver = useCallback((): ThrottledCheckpointSaver => {
    if (!saverRef.current) {
      saverRef.current = createThrottledCheckpointSaver({
        onSaveResult: (ok, savedSegments, savedMeta) => {
          if (!ok) {
            // Clear the last-saved signature so the periodic tick retries once
            // storage pressure eases.
            lastSavedSignatureRef.current = null;
            lastSavedAtRef.current = -Infinity;
            if (!warnedQuotaRef.current) {
              warnedQuotaRef.current = true;
              notify.warning(i18next.t("gps.checkpointQuotaWarning"), {
                dedupeKey: "gps-checkpoint-quota",
              });
            }
          } else {
            warnedQuotaRef.current = false;
            // Compute the saved signature only when a write actually commits
            // rather than on every 1 Hz fix passed to scheduleCheckpoint.
            lastSavedSignatureRef.current = computeCheckpointSignature(savedSegments, savedMeta);
            lastSavedAtRef.current = Date.now();
          }
        },
      });
    }
    return saverRef.current;
  }, []);

  useEffect(() => {
    if (restoredOnceRef.current) return;
    restoredOnceRef.current = true;
    const restoredCount = fixesRef.current.reduce((n, seg) => n + seg.length, 0);
    if (restoredCount > 0) onRestoredCount(restoredCount);
  }, [fixesRef, onRestoredCount]);

  useEffect(() => {
    if (!wakeLockRef.current) {
      wakeLockRef.current = createGpsWakeLockController();
    }
    const controller = wakeLockRef.current;
    const saver = getSaver();
    const flushIfDirty = () => {
      if (
        checkpointClearedRef.current ||
        !fixesRef.current.some((seg) => seg.length > 0) ||
        readOtherGpsRecordingOwner() !== null
      ) {
        return;
      }
      const meta = readMeta();
      const signature = computeCheckpointSignature(fixesRef.current, meta);
      const needsHeartbeat = Date.now() - lastSavedAtRef.current >= GPS_CHECKPOINT_HEARTBEAT_MS;
      if (signature === lastSavedSignatureRef.current && !needsHeartbeat) return;
      saver.flush(fixesRef.current, meta);
    };
    // Page-exit and backgrounding flushes always write non-empty unsaved tracks
    // regardless of the in-memory signature so the track can still be restored
    // even if a sibling tab transiently modified or cleared the shared slot,
    // while yielding if another tab actively holds the ownership lease.
    const flushOnExit = () => {
      if (
        checkpointClearedRef.current ||
        !fixesRef.current.some((seg) => seg.length > 0) ||
        readOtherGpsRecordingOwner() !== null
      ) {
        return;
      }
      saver.flush(fixesRef.current, readMeta());
    };
    if (recording === "recording") {
      void controller.start();
    } else {
      void controller.stop();
    }
    flushIfDirty();
    const stopAnnouncing = recording !== "off" ? announceLiveGpsRecording() : null;
    const periodicTimer =
      recording !== "off"
        ? window.setInterval(() => {
            flushIfDirty();
          }, GPS_CHECKPOINT_PERIODIC_MS)
        : undefined;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushOnExit();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushOnExit);
    window.addEventListener("beforeunload", flushOnExit);
    return () => {
      if (periodicTimer !== undefined) window.clearInterval(periodicTimer);
      stopAnnouncing?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushOnExit);
      window.removeEventListener("beforeunload", flushOnExit);
      flushOnExit();
      // Cancel any pending trailing timer even when the track is now empty so
      // an earlier queued write cannot fire after unmount or discard.
      saver.reset();
      void controller.stop();
    };
  }, [recording, fixesRef, getSaver, readMeta]);

  const scheduleCheckpoint = useCallback(
    (segments: GpsTrackSegments) => {
      if (readOtherGpsRecordingOwner() !== null) return;
      checkpointClearedRef.current = false;
      getSaver().schedule(segments, readMeta());
    },
    [getSaver, readMeta],
  );

  const flushCheckpoint = useCallback(
    (segments: GpsTrackSegments) => {
      if (readOtherGpsRecordingOwner() !== null) return;
      checkpointClearedRef.current = false;
      getSaver().flush(segments, readMeta());
    },
    [getSaver, readMeta],
  );

  const clearCheckpoint = useCallback((): boolean => {
    checkpointClearedRef.current = true;
    lastSavedSignatureRef.current = null;
    lastSavedAtRef.current = -Infinity;
    getSaver().reset();
    const cleared = clearGpsTrackCheckpoint();
    if (!cleared) {
      checkpointClearedRef.current = false;
    }
    return cleared;
  }, [getSaver]);

  // `lineSegments()` only exports segments with >= 2 points; keep or flush the
  // checkpoint if any singleton segment was omitted or new fixes arrived during
  // the async save dialog. Skip once unmounted so a stale save completion can
  // never clear or overwrite a newer dialog instance's shared checkpoint.
  const reconcileAfterExport = useCallback(
    (unchangedSinceExport: boolean): boolean => {
      if (!mountedRef.current) return true;
      const segments = fixesRef.current;
      const hasUnexportedFixes = segments.some((seg) => seg.length === 1);
      if (unchangedSinceExport && !hasUnexportedFixes) {
        return clearCheckpoint();
      } else if (segments.some((seg) => seg.length > 0)) {
        flushCheckpoint(segments);
      }
      return true;
    },
    [fixesRef, clearCheckpoint, flushCheckpoint],
  );

  return { scheduleCheckpoint, flushCheckpoint, clearCheckpoint, reconcileAfterExport };
}

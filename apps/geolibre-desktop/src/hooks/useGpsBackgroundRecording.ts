import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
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
import { announceLiveGpsRecording } from "../lib/gps-track-recovery";
import { notify } from "../lib/notify";

/**
 * Keep the device screen awake while actively recording a GPS track, throttle
 * per-fix track checkpoint writes, periodically refresh active and paused
 * checkpoints, and flush immediately on `visibilitychange`, `pagehide`,
 * `beforeunload`, pause, resume, or unmount so crashes, reloads, or mobile OS
 * suspension do not lose fixes.
 */
export function useGpsBackgroundRecording(
  recording: "off" | "recording" | "paused",
  fixesRef: MutableRefObject<GpsTrackSegments>,
  onRestoredCount: (count: number) => void,
  getMeta?: () => GpsTrackCheckpointMeta,
): {
  scheduleCheckpoint: (segments: GpsTrackSegments) => void;
  flushCheckpoint: (segments: GpsTrackSegments) => void;
  clearCheckpoint: () => void;
  reconcileAfterExport: (unchangedSinceExport: boolean) => void;
} {
  const wakeLockRef = useRef<GpsWakeLockController | null>(null);
  const saverRef = useRef<ThrottledCheckpointSaver | null>(null);
  const warnedQuotaRef = useRef(false);
  const restoredOnceRef = useRef(false);
  const checkpointClearedRef = useRef(false);
  const mountedRef = useRef(true);
  const getMetaRef = useRef(getMeta);
  getMetaRef.current = getMeta;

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
        onSaveResult: (ok) => {
          if (!ok && !warnedQuotaRef.current) {
            warnedQuotaRef.current = true;
            notify.warning(i18next.t("gps.checkpointQuotaWarning"), {
              dedupeKey: "gps-checkpoint-quota",
            });
          } else if (ok) {
            warnedQuotaRef.current = false;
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
    const flushNow = () => {
      if (!checkpointClearedRef.current && fixesRef.current.some((seg) => seg.length > 0)) {
        saver.flush(fixesRef.current, readMeta());
      }
    };
    if (recording === "recording") {
      void controller.start();
      // Immediately persist the transition to "recording" when resuming a
      // paused/recovered track that already holds fixes.
      flushNow();
    } else {
      void controller.stop();
      flushNow();
    }
    const stopAnnouncing = recording !== "off" ? announceLiveGpsRecording() : null;
    const periodicTimer =
      recording !== "off"
        ? window.setInterval(() => {
            flushNow();
          }, GPS_CHECKPOINT_PERIODIC_MS)
        : undefined;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushNow);
    window.addEventListener("beforeunload", flushNow);
    return () => {
      if (periodicTimer !== undefined) window.clearInterval(periodicTimer);
      stopAnnouncing?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushNow);
      window.removeEventListener("beforeunload", flushNow);
      flushNow();
      // Cancel any pending trailing timer even when the track is now empty so
      // an earlier queued write cannot fire after unmount or discard.
      saver.reset();
      void controller.stop();
    };
  }, [recording, fixesRef, getSaver, readMeta]);

  const scheduleCheckpoint = useCallback(
    (segments: GpsTrackSegments) => {
      checkpointClearedRef.current = false;
      getSaver().schedule(segments, readMeta());
    },
    [getSaver, readMeta],
  );

  const flushCheckpoint = useCallback(
    (segments: GpsTrackSegments) => {
      checkpointClearedRef.current = false;
      getSaver().flush(segments, readMeta());
    },
    [getSaver, readMeta],
  );

  const clearCheckpoint = useCallback(() => {
    checkpointClearedRef.current = true;
    getSaver().reset();
    clearGpsTrackCheckpoint();
  }, [getSaver]);

  // `lineSegments()` only exports segments with >= 2 points; keep or flush the
  // checkpoint if any singleton segment was omitted or new fixes arrived during
  // the async save dialog. Skip once unmounted so a stale save completion can
  // never clear or overwrite a newer dialog instance's shared checkpoint.
  const reconcileAfterExport = useCallback(
    (unchangedSinceExport: boolean) => {
      if (!mountedRef.current) return;
      const segments = fixesRef.current;
      const hasUnexportedFixes = segments.some((seg) => seg.length === 1);
      if (unchangedSinceExport && !hasUnexportedFixes) {
        clearCheckpoint();
      } else if (segments.some((seg) => seg.length > 0)) {
        flushCheckpoint(segments);
      }
    },
    [fixesRef, clearCheckpoint, flushCheckpoint],
  );

  return { scheduleCheckpoint, flushCheckpoint, clearCheckpoint, reconcileAfterExport };
}

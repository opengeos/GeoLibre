import { useAppStore } from "@geolibre/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatTrackName, trackPointCount } from "../lib/gps-tracking";
import {
  clearGpsTrackCheckpoint,
  loadGpsTrackCheckpointRecord,
  type GpsTrackCheckpoint,
} from "../lib/gps-wake-lock";
import {
  checkpointMatchesStored,
  claimGpsRecordingOwnership,
  exportGpsTrackFile,
  GPS_OWNER_LEASE_TTL_MS,
  hasOtherLiveGpsRecordingTab,
  readOtherGpsRecordingOwner,
  reconcileCheckpointAfterOutput,
  requestGpsTrackRecovery,
  saveGpsTrackLayer,
  type GpsTrackExportFormat,
} from "../lib/gps-track-recovery";
import { notify } from "../lib/notify";

export interface UseGpsTrackRecoveryOptions {
  /** Only probe and offer recovery when GPS tracking is available in the shell. */
  enabled: boolean;
  /** Defer showing the dialog while another startup recovery prompt is open. */
  suppressed?: boolean;
  /** Override file export implementation (defaults to {@link exportGpsTrackFile}). */
  exportTrack?: typeof exportGpsTrackFile;
}

export interface GpsTrackRecoveryController {
  /** Recovered checkpoint ready for display, or null when hidden / absent. */
  checkpoint: GpsTrackCheckpoint | null;
  notice: string | null;
  exporting: boolean;
  exported: boolean;
  handleResume: () => void;
  handleSaveAsLayer: () => void;
  handleExport: (format: GpsTrackExportFormat) => Promise<void>;
  handleDiscard: () => void;
  handleDismiss: () => void;
}

async function verifyCheckpointOwnership(
  target: GpsTrackCheckpoint,
): Promise<"ok" | "other-tab" | "stale"> {
  const otherLive = await hasOtherLiveGpsRecordingTab().catch(() => false);
  if (otherLive || readOtherGpsRecordingOwner() !== null) return "other-tab";
  if (!checkpointMatchesStored(target)) return "stale";
  return "ok";
}

/**
 * Detect an unfinished GPS track checkpoint on app startup and coordinate the
 * recovery actions (resume in GPS Tracking, save as layer, export GPX/GeoJSON,
 * discard, or defer until later).
 */
export function useGpsTrackRecovery({
  enabled,
  suppressed = false,
  exportTrack = exportGpsTrackFile,
}: UseGpsTrackRecoveryOptions): GpsTrackRecoveryController {
  const { t } = useTranslation();
  const [checkpoint, setCheckpoint] = useState<GpsTrackCheckpoint | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState(false);
  // Monotonic generation invalidating in-flight async exports/actions whenever
  // the user triggers another action, dismisses, or unmounts.
  const actionGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  // Tracks the exact checkpoint whose layer was already added to the store so
  // retrying after a storage reconciliation failure does not add a duplicate.
  const savedLayerCheckpointRef = useRef<GpsTrackCheckpoint | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let retryTimer: number | null = null;
    const scheduleLeaseRetry = (claimedAt: number) => {
      const remainingMs = Math.max(0, claimedAt + GPS_OWNER_LEASE_TTL_MS - Date.now());
      retryTimer = window.setTimeout(probeStartup, remainingMs + 50);
    };
    const probeStartup = () => {
      const candidate = loadGpsTrackCheckpointRecord();
      if (!candidate) return;
      void hasOtherLiveGpsRecordingTab()
        .then((otherLive) => {
          if (cancelled || otherLive) return;
          const foreignOwner = readOtherGpsRecordingOwner();
          if (foreignOwner) {
            // A crashed tab can leave a lease behind for up to GPS_OWNER_LEASE_TTL_MS.
            // Recheck liveness and ownership right after it expires.
            scheduleLeaseRetry(foreignOwner.claimedAt);
            return;
          }
          const latest = loadGpsTrackCheckpointRecord();
          if (latest) setCheckpoint(latest);
        })
        .catch(() => {
          if (cancelled) return;
          const foreignOwner = readOtherGpsRecordingOwner();
          if (foreignOwner) {
            scheduleLeaseRetry(foreignOwner.claimedAt);
            return;
          }
          const latest = loadGpsTrackCheckpointRecord();
          if (latest) setCheckpoint(latest);
        });
    };
    probeStartup();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [enabled]);

  const resetLocalState = useCallback(() => {
    savedLayerCheckpointRef.current = null;
    setCheckpoint(null);
    setNotice(null);
    setExported(false);
    setExporting(false);
  }, []);

  const handleStaleCheckpoint = useCallback(() => {
    savedLayerCheckpointRef.current = null;
    const refreshed = loadGpsTrackCheckpointRecord();
    if (refreshed) {
      setCheckpoint(refreshed);
      setExported(false);
      setNotice(t("gps.recoveryUpdated"));
      return;
    }
    notify.info(t("gps.recoveryAlreadyResolved"), { dedupeKey: "gps-recovery-resolved" });
    resetLocalState();
  }, [resetLocalState, t]);

  const handleResume = useCallback(() => {
    if (!checkpoint) return;
    const target = checkpoint;
    const gen = ++actionGenerationRef.current;
    setExporting(false);
    void verifyCheckpointOwnership(target).then((status) => {
      if (!mountedRef.current || gen !== actionGenerationRef.current) return;
      if (status === "other-tab") {
        notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
        resetLocalState();
        return;
      }
      if (status === "stale") {
        handleStaleCheckpoint();
        return;
      }
      // Reserve storage ownership before handing off so another tab racing on
      // Resume sees this tab's claim before GpsTrackingDialog mounts.
      if (!claimGpsRecordingOwnership()) {
        if (readOtherGpsRecordingOwner() !== null) {
          notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
          resetLocalState();
        } else {
          setNotice(t("gps.recoveryStorageUpdateFailed"));
        }
        return;
      }
      requestGpsTrackRecovery(target, "resume");
      resetLocalState();
    });
  }, [checkpoint, handleStaleCheckpoint, resetLocalState, t]);

  const handleSaveAsLayer = useCallback(() => {
    if (!checkpoint) return;
    const target = checkpoint;
    const gen = ++actionGenerationRef.current;
    setExporting(false);
    void verifyCheckpointOwnership(target).then((status) => {
      if (!mountedRef.current || gen !== actionGenerationRef.current) return;
      if (status === "other-tab") {
        notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
        resetLocalState();
        return;
      }
      if (status === "stale") {
        handleStaleCheckpoint();
        return;
      }
      const alreadySaved = savedLayerCheckpointRef.current === target;
      const name = formatTrackName(target.segments, t("gps.trackLayerName"));
      if (!alreadySaved) {
        const id = saveGpsTrackLayer(target.segments, name, useAppStore.getState());
        if (!id) return;
        savedLayerCheckpointRef.current = target;
      }
      const reconciled = reconcileCheckpointAfterOutput(target);
      if (!alreadySaved) {
        notify.success(t("gps.trackSaved", { name }));
      }
      if (reconciled.status === "cleared") {
        resetLocalState();
        return;
      }
      if (reconciled.status === "narrowed") {
        savedLayerCheckpointRef.current = null;
      }
      setCheckpoint(reconciled.checkpoint);
      setExported(false);
      setNotice(
        reconciled.status === "narrowed"
          ? t("gps.recoveryRemainingSingletons", {
              count: trackPointCount(reconciled.checkpoint.segments),
            })
          : t("gps.recoveryStorageUpdateFailed"),
      );
    });
  }, [checkpoint, handleStaleCheckpoint, resetLocalState, t]);

  const handleExport = useCallback(
    async (format: GpsTrackExportFormat) => {
      if (!checkpoint) return;
      const target = checkpoint;
      const gen = ++actionGenerationRef.current;
      const name = formatTrackName(target.segments, t("gps.trackLayerName"));
      setExporting(true);
      try {
        const result = await exportTrack(target.segments, name, format);
        if (!mountedRef.current || gen !== actionGenerationRef.current) return;
        if (result === "exported") {
          const status = await verifyCheckpointOwnership(target);
          if (!mountedRef.current || gen !== actionGenerationRef.current) return;
          if (status !== "ok") {
            // Another tab resumed or replaced the checkpoint while the file
            // save dialog was open: leave storage untouched.
            setExported(true);
            setNotice(t("gps.trackExported"));
            return;
          }
          const reconciled = reconcileCheckpointAfterOutput(target);
          if (reconciled.status === "cleared") {
            setExported(true);
            setNotice(t("gps.recoveryExportedHint"));
          } else if (reconciled.status === "narrowed") {
            setCheckpoint(reconciled.checkpoint);
            setExported(false);
            setNotice(
              t("gps.recoveryExportedRemainingSingletons", {
                count: trackPointCount(reconciled.checkpoint.segments),
              }),
            );
          } else {
            setCheckpoint(reconciled.checkpoint);
            setExported(false);
            setNotice(t("gps.recoveryStorageUpdateFailed"));
          }
        } else if (result === "downloaded") {
          setNotice(t("gps.recoveryDownloadedHint"));
        } else if (result === "cancelled") {
          setNotice(t("gps.exportCancelled"));
        } else {
          setNotice(t("gps.exportFailed"));
        }
      } finally {
        if (mountedRef.current && gen === actionGenerationRef.current) {
          setExporting(false);
        }
      }
    },
    [checkpoint, exportTrack, t],
  );

  const handleDiscard = useCallback(() => {
    if (!checkpoint) return;
    const target = checkpoint;
    const gen = ++actionGenerationRef.current;
    setExporting(false);
    void verifyCheckpointOwnership(target).then((status) => {
      if (!mountedRef.current || gen !== actionGenerationRef.current) return;
      if (status === "other-tab") {
        notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
        resetLocalState();
        return;
      }
      if (status === "stale") {
        handleStaleCheckpoint();
        return;
      }
      const cleared = clearGpsTrackCheckpoint();
      if (!cleared) {
        setNotice(t("gps.recoveryStorageUpdateFailed"));
        return;
      }
      resetLocalState();
    });
  }, [checkpoint, handleStaleCheckpoint, resetLocalState, t]);

  const handleDismiss = useCallback(() => {
    actionGenerationRef.current += 1;
    resetLocalState();
  }, [resetLocalState]);

  return {
    checkpoint: suppressed ? null : checkpoint,
    notice,
    exporting,
    exported,
    handleResume,
    handleSaveAsLayer,
    handleExport,
    handleDiscard,
    handleDismiss,
  };
}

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
  exportGpsTrackFile,
  hasOtherLiveGpsRecordingTab,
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
  if (otherLive) return "other-tab";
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const candidate = loadGpsTrackCheckpointRecord();
    if (!candidate) return;
    let cancelled = false;
    void hasOtherLiveGpsRecordingTab()
      .then((otherLive) => {
        if (!cancelled && !otherLive) {
          setCheckpoint(candidate);
        }
      })
      .catch(() => {
        if (!cancelled) setCheckpoint(candidate);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const resetLocalState = useCallback(() => {
    setCheckpoint(null);
    setNotice(null);
    setExported(false);
    setExporting(false);
  }, []);

  const handleResume = useCallback(() => {
    if (!checkpoint) return;
    const target = checkpoint;
    const gen = ++actionGenerationRef.current;
    void verifyCheckpointOwnership(target).then((status) => {
      if (!mountedRef.current || gen !== actionGenerationRef.current) return;
      if (status === "other-tab") {
        notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
        resetLocalState();
        return;
      }
      if (status === "stale") {
        resetLocalState();
        return;
      }
      requestGpsTrackRecovery(target, "resume");
      resetLocalState();
    });
  }, [checkpoint, resetLocalState, t]);

  const handleSaveAsLayer = useCallback(() => {
    if (!checkpoint) return;
    const target = checkpoint;
    const gen = ++actionGenerationRef.current;
    void verifyCheckpointOwnership(target).then((status) => {
      if (!mountedRef.current || gen !== actionGenerationRef.current) return;
      if (status === "other-tab") {
        notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
        resetLocalState();
        return;
      }
      if (status === "stale") {
        resetLocalState();
        return;
      }
      const name = formatTrackName(target.segments, t("gps.trackLayerName"));
      const id = saveGpsTrackLayer(target.segments, name, useAppStore.getState());
      if (!id) return;
      const remaining = reconcileCheckpointAfterOutput(target);
      notify.success(t("gps.trackSaved", { name }));
      if (remaining) {
        setCheckpoint(remaining);
        setExported(false);
        setNotice(
          t("gps.recoveryRemainingSingletons", {
            count: trackPointCount(remaining.segments),
          }),
        );
        return;
      }
      resetLocalState();
    });
  }, [checkpoint, resetLocalState, t]);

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
          const remaining = reconcileCheckpointAfterOutput(target);
          if (remaining) {
            setCheckpoint(remaining);
            setExported(false);
            setNotice(
              t("gps.recoveryExportedRemainingSingletons", {
                count: trackPointCount(remaining.segments),
              }),
            );
          } else {
            setExported(true);
            setNotice(t("gps.recoveryExportedHint"));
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
    void verifyCheckpointOwnership(target).then((status) => {
      if (!mountedRef.current || gen !== actionGenerationRef.current) return;
      if (status === "other-tab") {
        notify.warning(t("gps.otherTabRecording"), { dedupeKey: "gps-other-tab-recording" });
        resetLocalState();
        return;
      }
      if (status === "ok") {
        clearGpsTrackCheckpoint();
      }
      resetLocalState();
    });
  }, [checkpoint, resetLocalState, t]);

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

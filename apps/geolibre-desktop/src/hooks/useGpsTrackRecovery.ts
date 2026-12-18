import { useAppStore } from "@geolibre/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatTrackName, trackPointCount } from "../lib/gps-tracking";
import {
  clearGpsTrackCheckpoint,
  loadGpsTrackCheckpointRecord,
  type GpsTrackCheckpoint,
} from "../lib/gps-wake-lock";
import {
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
  }, []);

  const handleResume = useCallback(() => {
    if (!checkpoint) return;
    requestGpsTrackRecovery(checkpoint, "resume");
    resetLocalState();
  }, [checkpoint, resetLocalState]);

  const handleSaveAsLayer = useCallback(() => {
    if (!checkpoint) return;
    const name = formatTrackName(checkpoint.segments, t("gps.trackLayerName"));
    const id = saveGpsTrackLayer(checkpoint.segments, name, useAppStore.getState());
    if (!id) return;
    const remaining = reconcileCheckpointAfterOutput(checkpoint);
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
  }, [checkpoint, resetLocalState, t]);

  const handleExport = useCallback(
    async (format: GpsTrackExportFormat) => {
      if (!checkpoint) return;
      const name = formatTrackName(checkpoint.segments, t("gps.trackLayerName"));
      setExporting(true);
      try {
        const result = await exportTrack(checkpoint.segments, name, format);
        if (result === "exported") {
          const remaining = reconcileCheckpointAfterOutput(checkpoint);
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
        setExporting(false);
      }
    },
    [checkpoint, exportTrack, t],
  );

  const handleDiscard = useCallback(() => {
    clearGpsTrackCheckpoint();
    resetLocalState();
  }, [resetLocalState]);

  const handleDismiss = useCallback(() => {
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

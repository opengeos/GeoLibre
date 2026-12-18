import { useEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@geolibre/ui";
import { Download, LocateFixed, Play, Save, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDistance, formatDuration } from "../../lib/gps-tracking";
import { summarizeGpsCheckpoint, type GpsTrackExportFormat } from "../../lib/gps-track-recovery";
import type { GpsTrackCheckpoint } from "../../lib/gps-wake-lock";

export interface GpsTrackRecoveryDialogProps {
  checkpoint: GpsTrackCheckpoint | null;
  notice: string | null;
  exporting: boolean;
  exported: boolean;
  onResume: () => void;
  onSaveAsLayer: () => void;
  onExport: (format: GpsTrackExportFormat) => void;
  onDiscard: () => void;
  onDismiss: () => void;
}

function formatSavedTime(timestamp: number, language: string | undefined): string {
  try {
    return new Intl.DateTimeFormat(language || undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

/**
 * Startup prompt shown when GeoLibre finds an unfinished GPS track checkpoint
 * from a prior session, letting the user resume, save as a layer, export
 * GPX/GeoJSON, discard, or defer the choice.
 */
export function GpsTrackRecoveryDialog({
  checkpoint,
  notice,
  exporting,
  exported,
  onResume,
  onSaveAsLayer,
  onExport,
  onDiscard,
  onDismiss,
}: GpsTrackRecoveryDialogProps) {
  const { t, i18n } = useTranslation();
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  useEffect(() => {
    setConfirmingDiscard(false);
  }, [checkpoint]);
  const summary = checkpoint ? summarizeGpsCheckpoint(checkpoint) : null;

  const sourceLabel = summary
    ? summary.source === "nmea"
      ? summary.receiverLabel
        ? t("gps.recoverySourceNmeaNamed", { device: summary.receiverLabel })
        : t("gps.recoverySourceNmea")
      : t("gps.recoverySourceDevice")
    : null;

  return (
    <Dialog open={checkpoint !== null} onOpenChange={(open) => !open && onDismiss()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <LocateFixed className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span>{t("gps.recoveryTitle")}</span>
          </DialogTitle>
          <DialogDescription>{t("gps.recoveryDescription")}</DialogDescription>
        </DialogHeader>

        {summary && (
          <div className="space-y-3">
            <div className="space-y-1.5 rounded-md border bg-muted/50 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {summary.recordingState === "recording"
                    ? t("gps.recoveryStateRecording")
                    : t("gps.recoveryStatePaused")}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t("gps.recoverySavedAt", {
                    time: formatSavedTime(summary.savedAt, i18n.language),
                  })}
                </span>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums text-foreground">
                <span>{t("gps.points", { count: summary.pointCount })}</span>
                <span>{t("gps.segments", { count: summary.segmentCount })}</span>
                <span>{formatDistance(summary.distanceM)}</span>
                <span>{formatDuration(summary.durationS)}</span>
              </div>
              {sourceLabel && (
                <p className="text-xs text-muted-foreground text-start">{sourceLabel}</p>
              )}
            </div>

            {!summary.canSaveOrExport && (
              <p className="text-xs text-muted-foreground text-start">
                {t("gps.recoveryTooShortHint")}
              </p>
            )}

            {notice && (
              <p
                aria-live="polite"
                className="rounded-md bg-muted p-2.5 text-sm text-muted-foreground text-start"
              >
                {notice}
              </p>
            )}

            {!exported && (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={exporting}
                  onClick={() => {
                    setConfirmingDiscard(false);
                    onResume();
                  }}
                >
                  <Play className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {t("gps.resume")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!summary.canSaveOrExport || exporting}
                  onClick={() => {
                    setConfirmingDiscard(false);
                    onSaveAsLayer();
                  }}
                >
                  <Save className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {t("gps.saveTrack")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!summary.canSaveOrExport || exporting}
                  onClick={() => {
                    setConfirmingDiscard(false);
                    onExport("gpx");
                  }}
                >
                  <Download className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {t("gps.exportGpx")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!summary.canSaveOrExport || exporting}
                  onClick={() => {
                    setConfirmingDiscard(false);
                    onExport("geojson");
                  }}
                >
                  <Download className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {t("gps.exportGeojson")}
                </Button>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              {!exported ? (
                confirmingDiscard ? (
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={exporting}
                      onClick={() => {
                        setConfirmingDiscard(false);
                        onDiscard();
                      }}
                    >
                      <Trash2 className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      {t("gps.confirmDiscard")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={exporting}
                      onClick={() => setConfirmingDiscard(false)}
                    >
                      {t("common.cancel")}
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={exporting}
                    onClick={() => setConfirmingDiscard(true)}
                  >
                    <Trash2 className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    {t("gps.discard")}
                  </Button>
                )
              ) : (
                <span />
              )}
              <Button size="sm" variant="outline" onClick={onDismiss}>
                {exported ? t("common.close") : t("gps.recoveryLater")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

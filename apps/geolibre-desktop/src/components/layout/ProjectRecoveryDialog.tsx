import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@geolibre/ui";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { MAX_SNAPSHOT_BYTES, type ProjectHistorySnapshot } from "../../lib/project-history-store";
import type { ProjectRecoveryState, UnavailableProjectRecovery } from "../../lib/project-recovery";

export interface ProjectRecoveryDialogProps {
  recovery: ProjectRecoveryState | null;
  restoreError: string | null;
  onRestore: (snapshot: ProjectHistorySnapshot) => boolean | Promise<boolean>;
  onDiscard: () => void;
  onDismiss: () => void;
}

function formatSnapshotTime(formatter: Intl.DateTimeFormat, iso: string | undefined): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return formatter.format(parsed);
}

export function ProjectRecoveryDialog({
  recovery,
  restoreError,
  onRestore,
  onDiscard,
  onDismiss,
}: ProjectRecoveryDialogProps) {
  const { t, i18n } = useTranslation();
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        dateStyle: "medium",
        timeStyle: "medium",
      }),
    [i18n.language],
  );
  const zoomFormatter = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    [i18n.language],
  );
  const limitLabel = useMemo(
    () => new Intl.NumberFormat(i18n.language).format(MAX_SNAPSHOT_BYTES / (1024 * 1024)),
    [i18n.language],
  );

  const unavailableDescription = (state: UnavailableProjectRecovery): string => {
    switch (state.reason) {
      case "autosave-paused":
        return t("projectHistory.recoveryUnavailableAutosavePaused", {
          name: state.projectName,
          limit: limitLabel,
        });
      case "autosave-unavailable":
        return t("projectHistory.recoveryUnavailableAutosaveUnavailable", {
          name: state.projectName,
        });
      case "autosave-failed":
        return t("projectHistory.recoveryUnavailableAutosaveFailed", {
          name: state.projectName,
        });
      case "corrupt-snapshot":
        return t("projectHistory.recoveryUnavailableCorrupt", {
          name: state.projectName,
          time: formatSnapshotTime(dateFormatter, state.snapshotCreatedAt),
        });
      case "storage-read-failed":
        return t("projectHistory.recoveryUnavailableStorageRead", {
          name: state.projectName,
        });
      case "no-snapshot":
        return t("projectHistory.recoveryUnavailableNoSnapshot", {
          name: state.projectName,
        });
    }
  };

  const recoverable = recovery?.kind === "recoverable" ? recovery : null;
  const unavailable = recovery?.kind === "unavailable" ? recovery : null;
  const snapshotTime = recoverable
    ? formatSnapshotTime(dateFormatter, recoverable.snapshot.createdAt)
    : "";

  return (
    <Dialog open={recovery !== null} onOpenChange={(open) => !open && onDismiss()}>
      <DialogContent>
        {recoverable ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("projectHistory.recoveryTitle")}</DialogTitle>
              <DialogDescription>
                {snapshotTime
                  ? t("projectHistory.recoveryDescriptionWithTime", {
                      name: recoverable.snapshot.name,
                      time: snapshotTime,
                    })
                  : t("projectHistory.recoveryDescription", {
                      name: recoverable.snapshot.name,
                    })}
              </DialogDescription>
            </DialogHeader>
            <div className="rounded-md border p-3">
              <p className="truncate text-sm font-medium">{recoverable.snapshot.name}</p>
              {snapshotTime ? (
                <p className="text-xs text-muted-foreground">{snapshotTime}</p>
              ) : null}
              <p className="truncate text-xs text-muted-foreground">
                {t("projectHistory.summary", {
                  count: recoverable.snapshot.layerCount,
                  zoom: zoomFormatter.format(recoverable.snapshot.camera.zoom),
                })}
              </p>
            </div>
            {recoverable.unreadableNewerSnapshotAt ? (
              <p
                role="status"
                className="rounded-md border border-amber-500/50 p-3 text-sm text-amber-700 dark:text-amber-300"
              >
                {t("projectHistory.recoveryNewerUnreadable", {
                  time: formatSnapshotTime(dateFormatter, recoverable.unreadableNewerSnapshotAt),
                })}
              </p>
            ) : null}
            {recoverable.autosavePausedAfterSnapshot ? (
              <p
                role="status"
                className="rounded-md border border-amber-500/50 p-3 text-sm text-amber-700 dark:text-amber-300"
              >
                {t("projectHistory.recoveryAutosavePausedAfter", { limit: limitLabel })}
              </p>
            ) : null}
            {recoverable.autosaveFailedAfterSnapshot ? (
              <p
                role="status"
                className="rounded-md border border-amber-500/50 p-3 text-sm text-amber-700 dark:text-amber-300"
              >
                {t("projectHistory.recoveryAutosaveFailedAfter")}
              </p>
            ) : null}
            {restoreError ? (
              <p
                role="alert"
                className="rounded-md border border-destructive/50 p-3 text-sm text-destructive"
              >
                {restoreError}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={onDiscard}>
                {t("projectHistory.discard")}
              </Button>
              <Button onClick={() => void onRestore(recoverable.snapshot)}>
                {t("projectHistory.restore")}
              </Button>
            </div>
          </>
        ) : unavailable ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("projectHistory.recoveryUnavailableTitle")}</DialogTitle>
              <DialogDescription>{unavailableDescription(unavailable)}</DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-2">
              {unavailable.reason === "corrupt-snapshot" && unavailable.corruptSnapshotId ? (
                <Button variant="outline" onClick={onDiscard}>
                  {t("projectHistory.discard")}
                </Button>
              ) : null}
              <Button onClick={onDismiss}>{t("common.close")}</Button>
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

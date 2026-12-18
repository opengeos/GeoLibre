import { Button } from "@geolibre/ui";
import { AlertTriangle, FolderOpen, Loader2, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatAreaKm2 } from "../../lib/offline-data-package-planner";
import type { OfflineDataPackageSummary } from "../../lib/offline-data-package-store";
import { formatBytes } from "../../lib/offline-regions";

export interface OfflineDataPackageSavedListProps {
  packages: readonly OfflineDataPackageSummary[];
  loaded?: boolean;
  loadError?: string | null;
  activePackageId?: string | null;
  openingId: string | null;
  openingDisabled?: boolean;
  deletingId: string | null;
  onRetry?: () => void;
  onOpenPackage: (entry: OfflineDataPackageSummary) => void;
  onDeletePackage: (entry: OfflineDataPackageSummary) => void;
}

function formatCreatedDate(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Managed list of saved Offline Data Packages stored in IndexedDB, with
 * one-click offline open and confirmed deletion.
 */
export function OfflineDataPackageSavedList({
  packages,
  loaded = true,
  loadError = null,
  activePackageId = null,
  openingId,
  openingDisabled = false,
  deletingId,
  onRetry,
  onOpenPackage,
  onDeletePackage,
}: OfflineDataPackageSavedListProps) {
  const { t, i18n } = useTranslation();
  const appLocale = i18n.resolvedLanguage || i18n.language || undefined;
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  if (loadError) {
    return (
      <div
        role="alert"
        data-testid="offline-data-package-saved-error"
        className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
      >
        <div>{t("offlineDataPackage.savedLoadError", { message: loadError })}</div>
        {onRetry ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={onRetry}
          >
            {t("offlineDataPackage.retry")}
          </Button>
        ) : null}
      </div>
    );
  }

  if (!loaded && packages.length === 0) {
    return (
      <div
        role="status"
        data-testid="offline-data-package-saved-loading"
        className="flex items-center justify-center gap-2 rounded-md border border-dashed px-3 py-6 text-xs text-muted-foreground"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        <span>{t("offlineDataPackage.savedLoading")}</span>
      </div>
    );
  }

  if (loaded && packages.length === 0) {
    return (
      <p className="rounded-md border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
        {t("offlineDataPackage.savedEmpty")}
      </p>
    );
  }

  return (
    <div className="space-y-2" data-testid="offline-data-package-saved-list">
      {packages.map((entry) => {
        const isOpening = openingId === entry.id;
        const isDeleting = deletingId === entry.id;
        const isActive = activePackageId === entry.id;
        const confirming = confirmDeleteId === entry.id;
        return (
          <div
            key={entry.id}
            className="rounded-md border bg-background/60 p-2.5 text-xs"
            data-testid={`offline-package-row-${entry.id}`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <div className="truncate font-medium text-foreground" title={entry.name}>
                    {entry.name}
                  </div>
                  {isActive ? (
                    <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      {t("offlineDataPackage.savedActiveBadge")}
                    </span>
                  ) : null}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {t("offlineDataPackage.savedMeta", {
                    count: entry.layerCount,
                    size: formatBytes(entry.totalBytes),
                    area: formatAreaKm2(entry.areaKm2, appLocale),
                  })}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {formatCreatedDate(entry.createdAt, appLocale)}
                  {entry.minZoom !== undefined && entry.maxZoom !== undefined
                    ? ` · ${t("offlineDataPackage.summaryZoomRange", {
                        min: entry.minZoom,
                        max: entry.maxZoom,
                      })}`
                    : ""}
                </div>
                {entry.failedTileCount > 0 ? (
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      {t("offlineDataPackage.savedTileFailures", { count: entry.failedTileCount })}
                    </span>
                  </div>
                ) : null}
                {(entry.truncatedLayerCount ?? 0) > 0 ? (
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      {t("offlineDataPackage.savedTruncatedLayers", {
                        count: entry.truncatedLayerCount ?? 0,
                      })}
                    </span>
                  </div>
                ) : null}
                {(entry.failedLayers?.length ?? 0) > 0 ? (
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      {t("offlineDataPackage.savedFailedLayers", {
                        count: entry.failedLayers?.length ?? 0,
                      })}
                    </span>
                  </div>
                ) : null}
                {confirming && isActive ? (
                  <div
                    data-testid="offline-package-delete-active-warning"
                    className="mt-1.5 rounded border border-destructive/40 bg-destructive/10 p-1.5 text-[11px] text-destructive"
                  >
                    {t("offlineDataPackage.savedDeleteActiveWarning")}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="mt-2 flex items-center justify-end gap-1.5">
              {confirming ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="h-7 px-2 text-xs"
                    disabled={isDeleting}
                    onClick={() => {
                      setConfirmDeleteId(null);
                      onDeletePackage(entry);
                    }}
                  >
                    {isDeleting ? (
                      <Loader2 className="me-1 h-3 w-3 animate-spin" />
                    ) : (
                      <Trash2 className="me-1 h-3 w-3" />
                    )}
                    {t("offlineDataPackage.confirmDelete")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    disabled={isDeleting}
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    {t("offlineDataPackage.cancelDelete")}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="h-7 px-2.5 text-xs"
                    disabled={openingDisabled || isOpening || isDeleting}
                    onClick={() => onOpenPackage(entry)}
                  >
                    {isOpening ? (
                      <Loader2 className="me-1 h-3 w-3 animate-spin" />
                    ) : (
                      <FolderOpen className="me-1 h-3 w-3" />
                    )}
                    {isOpening
                      ? t("offlineDataPackage.openingOffline")
                      : t("offlineDataPackage.openOffline")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                    disabled={isOpening || isDeleting}
                    aria-label={t("offlineDataPackage.deletePackage")}
                    onClick={() => setConfirmDeleteId(entry.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { CloudOff, MapPinOff, X } from "lucide-react";
import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { dismissOfflineMapNotice, useOfflineMapStatus } from "../../lib/offline-map-status";
import {
  clearOfflinePackageMissingTiles,
  evaluateOfflinePackageCoverage,
  readOfflinePackageCoverage,
  useOfflinePackageMissingTiles,
  type OfflinePackageCoverageStatus,
} from "../../lib/offline-package-coverage";

export interface OfflineMapIndicatorProps {
  mapControllerRef?: RefObject<MapEngine | null>;
  mapReadyGeneration?: number;
}

/**
 * Compact, non-blocking map-canvas pills shown when:
 * 1. The browser is offline and the user has panned into an area whose remote
 *    tiles are not cached locally (issue #4140).
 * 2. An offline data package is open and the user has panned outside its
 *    packaged coverage area or into missing packaged tiles (issue #4173).
 */
export function OfflineMapIndicator({
  mapControllerRef,
  mapReadyGeneration = 0,
}: OfflineMapIndicatorProps) {
  const { t } = useTranslation();
  const { offline, unavailable, dismissed } = useOfflineMapStatus();
  const projectMetadata = useAppStore((s) => s.metadata);
  const coverage = useMemo(() => readOfflinePackageCoverage(projectMetadata), [projectMetadata]);
  const missingTile = useOfflinePackageMissingTiles();

  const [packageStatus, setPackageStatus] = useState<OfflinePackageCoverageStatus>("inside");
  const [packageDismissed, setPackageDismissed] = useState(false);

  const missingForActivePackage =
    Boolean(coverage) && missingTile.packageId === coverage?.packageId && missingTile.count > 0;

  const evaluateCurrentView = useCallback(
    (options?: { clearMissingIfInside?: boolean }) => {
      if (!coverage) {
        setPackageStatus("inside");
        return;
      }
      const engine = mapControllerRef?.current;
      const viewportBbox = engine?.getViewBounds() ?? null;
      const view = engine?.readView();
      const geoStatus = evaluateOfflinePackageCoverage({
        viewportBbox,
        viewportCenter: view?.center ?? null,
        viewportZoom: view?.zoom ?? null,
        coverage,
        missingTileObserved: false,
      });
      if (options?.clearMissingIfInside && geoStatus === "inside") {
        clearOfflinePackageMissingTiles(coverage.packageId);
        setPackageStatus("inside");
        setPackageDismissed(false);
        return;
      }
      const next = geoStatus === "inside" && missingForActivePackage ? "partial" : geoStatus;
      setPackageStatus(next);
      if (next === "inside") {
        setPackageDismissed(false);
      }
    },
    [coverage, mapControllerRef, missingForActivePackage],
  );

  // Reset dismissal and missing-tile state whenever the active package changes.
  const activePackageId = coverage?.packageId ?? null;
  useEffect(() => {
    setPackageDismissed(false);
    if (!activePackageId) {
      setPackageStatus("inside");
      clearOfflinePackageMissingTiles();
    }
  }, [activePackageId]);

  useEffect(() => {
    evaluateCurrentView();
  }, [evaluateCurrentView]);

  useEffect(() => {
    if (!coverage) return;
    const engine = mapControllerRef?.current;
    if (!engine) return;
    return engine.onCameraIdle(() => {
      evaluateCurrentView({ clearMissingIfInside: true });
    });
  }, [coverage, evaluateCurrentView, mapControllerRef, mapReadyGeneration]);

  const handleZoomToCoverage = useCallback(() => {
    if (!coverage) return;
    clearOfflinePackageMissingTiles(coverage.packageId);
    setPackageDismissed(false);
    mapControllerRef?.current?.fitBounds(coverage.bbox);
  }, [coverage, mapControllerRef]);

  const showOfflineTilePill = offline && unavailable && !dismissed;
  const showPackageCoveragePill =
    Boolean(coverage) && packageStatus !== "inside" && !packageDismissed;

  if (!showOfflineTilePill && !showPackageCoveragePill) {
    return null;
  }

  const offlineTooltip = t("map.offlineUnavailableAreaHint");
  const packageHint = coverage ? t("map.offlinePackageOutsideHint", { name: coverage.name }) : "";

  return (
    <div className="pointer-events-none absolute start-1/2 top-3 z-10 flex -translate-x-1/2 flex-col items-center gap-1.5 rtl:translate-x-1/2">
      {showPackageCoveragePill && coverage ? (
        <div
          role="status"
          title={packageHint}
          data-testid="offline-package-coverage-indicator"
          className="pointer-events-auto flex max-w-[min(92vw,32rem)] items-center gap-1.5 rounded-full border map-glass px-3 py-1 text-xs font-medium text-foreground shadow-sm"
        >
          <MapPinOff
            className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <span className="truncate">
            {packageStatus === "outside"
              ? t("map.offlinePackageOutsideCoverage")
              : t("map.offlinePackagePartialCoverage")}
          </span>
          <span className="sr-only">{packageHint}</span>
          {mapControllerRef ? (
            <button
              type="button"
              onClick={handleZoomToCoverage}
              className="ms-1 shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20"
            >
              {t("map.offlinePackageZoomToArea")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setPackageDismissed(true)}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="ms-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {showOfflineTilePill ? (
        <div
          role="status"
          title={offlineTooltip}
          data-testid="offline-map-indicator"
          className="pointer-events-auto flex max-w-[min(90vw,28rem)] items-center gap-1.5 rounded-full border map-glass px-3 py-1 text-xs font-medium text-foreground shadow-sm"
        >
          <CloudOff
            className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <span className="truncate">{t("map.offlineUnavailableArea")}</span>
          <span className="sr-only">{offlineTooltip}</span>
          <button
            type="button"
            onClick={dismissOfflineMapNotice}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="ms-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { AlertTriangle, CloudOff, MapPinOff, X } from "lucide-react";
import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { dismissOfflineMapNotice, useOfflineMapStatus } from "../../lib/offline-map-status";
import {
  clearOfflinePackageMissingTiles,
  evaluateOfflinePackageCoverage,
  hasMissingTileInViewport,
  readOfflinePackageCoverage,
  useOfflinePackageMissingTiles,
  type MissingTileSourceMeta,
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
  const layers = useAppStore((s) => s.layers);
  const coverage = useMemo(() => readOfflinePackageCoverage(projectMetadata), [projectMetadata]);
  const missingTile = useOfflinePackageMissingTiles();
  const tileSourceMetaByLayerId = useMemo(() => {
    const map = new Map<string, MissingTileSourceMeta>();
    if (!coverage) return map;
    for (const layer of layers) {
      // Exclude hidden layers from current-view missing-tile relevance while
      // retaining their recorded entries so toggling visibility restores the warning.
      if (layer.visible === false) continue;
      const isRaster =
        layer.type === "raster" ||
        layer.type === "xyz" ||
        layer.type === "wms" ||
        layer.type === "wmts";
      const isVector = layer.type === "vector-tiles";
      if (!isRaster && !isVector) continue;
      const rawMin = layer.source?.minzoom;
      const minZoom = typeof rawMin === "number" && Number.isFinite(rawMin) ? rawMin : undefined;
      const rawMax = layer.source?.maxzoom;
      const maxZoom = typeof rawMax === "number" && Number.isFinite(rawMax) ? rawMax : undefined;
      const rawTileSize = layer.source?.tileSize;
      const tileSize =
        typeof rawTileSize === "number" && Number.isFinite(rawTileSize) && rawTileSize > 0
          ? rawTileSize
          : isRaster
            ? 256
            : 512;
      map.set(layer.id, { minZoom, maxZoom, tileSize });
    }
    return map;
  }, [coverage, layers]);

  const [packageStatus, setPackageStatus] = useState<OfflinePackageCoverageStatus>("inside");
  const [packageDismissed, setPackageDismissed] = useState(false);
  const [truncatedDismissed, setTruncatedDismissed] = useState(false);
  const [failedDismissed, setFailedDismissed] = useState(false);

  const evaluateCurrentView = useCallback(() => {
    if (!coverage) {
      setPackageStatus("inside");
      return;
    }
    const engine = mapControllerRef?.current;
    const viewportBbox = engine?.getViewBounds() ?? null;
    const view = engine?.readView();
    const missingInView = hasMissingTileInViewport(
      missingTile,
      coverage.packageId,
      viewportBbox,
      view?.zoom ?? null,
      coverage.maxZoom,
      tileSourceMetaByLayerId,
    );
    const next = evaluateOfflinePackageCoverage({
      viewportBbox,
      viewportCenter: view?.center ?? null,
      viewportZoom: view?.zoom ?? null,
      coverage,
      missingTileObserved: missingInView,
      tileSourceMetaByLayerId,
    });
    setPackageStatus(next);
    if (next === "inside") {
      setPackageDismissed(false);
    }
  }, [coverage, mapControllerRef, missingTile, tileSourceMetaByLayerId]);

  // Reset dismissal and missing-tile state whenever the active package changes.
  const activePackageId = coverage?.packageId ?? null;
  useEffect(() => {
    setPackageDismissed(false);
    setTruncatedDismissed(false);
    setFailedDismissed(false);
    if (!activePackageId) {
      setPackageStatus("inside");
      clearOfflinePackageMissingTiles();
    }
  }, [activePackageId]);

  // Re-evaluate whenever coverage, missing tiles, or map engine readiness changes.
  useEffect(() => {
    evaluateCurrentView();
  }, [evaluateCurrentView, mapReadyGeneration]);

  useEffect(() => {
    if (!coverage) return;
    const engine = mapControllerRef?.current;
    if (!engine) return;
    return engine.onCameraIdle(() => {
      evaluateCurrentView();
    });
  }, [coverage, evaluateCurrentView, mapControllerRef, mapReadyGeneration]);

  const handleZoomToCoverage = useCallback(() => {
    if (!coverage) return;
    setPackageDismissed(false);
    mapControllerRef?.current?.fitBounds(coverage.bbox);
  }, [coverage, mapControllerRef]);

  const showOfflineTilePill = offline && unavailable && !dismissed;
  const showPackageCoveragePill =
    Boolean(coverage) && packageStatus !== "inside" && !packageDismissed;
  const truncatedLayers = coverage?.truncatedLayers ?? [];
  const showTruncatedPill = Boolean(coverage) && truncatedLayers.length > 0 && !truncatedDismissed;
  const failedLayers = coverage?.failedLayers ?? [];
  const showFailedPill = Boolean(coverage) && failedLayers.length > 0 && !failedDismissed;

  if (!showOfflineTilePill && !showPackageCoveragePill && !showTruncatedPill && !showFailedPill) {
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
              : packageStatus === "zoom"
                ? t("map.offlinePackageOutsideZoom")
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
      {showTruncatedPill && coverage ? (
        <div
          role="status"
          data-testid="offline-package-truncated-indicator"
          title={truncatedLayers
            .map((item) =>
              t("offlineDataPackage.truncatedLayerDetail", {
                layer: item.name,
                count: item.featureCount,
              }),
            )
            .join(", ")}
          className="pointer-events-auto flex max-w-[min(92vw,32rem)] items-center gap-1.5 rounded-full border map-glass px-3 py-1 text-xs font-medium text-foreground shadow-sm"
        >
          <AlertTriangle
            className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <span className="truncate">
            {t("offlineDataPackage.truncatedHeading", { count: truncatedLayers.length })}
          </span>
          <button
            type="button"
            onClick={() => setTruncatedDismissed(true)}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="ms-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {showFailedPill && coverage ? (
        <div
          role="status"
          data-testid="offline-package-failed-indicator"
          title={failedLayers
            .map((item) =>
              t("offlineDataPackage.failureLayerError", {
                layer: item.name,
                message: t(`offlineDataPackage.errors.${item.code}`, {
                  defaultValue: t("offlineDataPackage.errors.layerPackageFailed"),
                }),
              }),
            )
            .join(", ")}
          className="pointer-events-auto flex max-w-[min(92vw,32rem)] items-center gap-1.5 rounded-full border map-glass px-3 py-1 text-xs font-medium text-foreground shadow-sm"
        >
          <AlertTriangle
            className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <span className="truncate">
            {t("offlineDataPackage.activeFailedHeading", { count: failedLayers.length })}
          </span>
          <button
            type="button"
            onClick={() => setFailedDismissed(true)}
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

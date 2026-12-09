import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { type RefObject, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  collectTargetFeatures,
  computeOffscreenIndicators,
  selectActiveOffscreenLayer,
  type EdgePadding,
  type OffscreenEdgeIndicator,
} from "../../lib/offscreen-indicators";

export interface OffscreenFeatureArrowsProps {
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
}

const OVERLAY_EDGE_PADDING: EdgePadding = {
  top: 28,
  right: 28,
  bottom: 32,
  left: 28,
};

const OVERLAY_CLUSTER_RADIUS_PX = 48;

function indicatorsEquivalent(
  prev: readonly OffscreenEdgeIndicator[],
  next: readonly OffscreenEdgeIndicator[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let index = 0; index < prev.length; index++) {
    const a = prev[index];
    const b = next[index];
    if (
      a.id !== b.id ||
      a.edge !== b.edge ||
      a.compassDirection !== b.compassDirection ||
      a.count !== b.count ||
      a.selectedCount !== b.selectedCount ||
      a.relatedCount !== b.relatedCount ||
      a.bbox.some((value, bboxIndex) => value !== b.bbox[bboxIndex]) ||
      Math.abs(a.x - b.x) >= 0.5 ||
      Math.abs(a.y - b.y) >= 0.5 ||
      Math.abs(a.angleDeg - b.angleDeg) >= 0.5
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Directional edge indicators pointing to selected (and optionally related)
 * features that fall outside the current map viewport (#3456).
 *
 * Opt-in via `preferences.map.offscreenFeatureArrows`. When disabled or when
 * there are no target features, renders nothing and attaches no map or resize
 * listeners.
 */
export function OffscreenFeatureArrows({
  mapControllerRef,
  mapReadyGeneration,
}: OffscreenFeatureArrowsProps) {
  const { t } = useTranslation();
  const enabled = useAppStore((s) => s.preferences.map.offscreenFeatureArrows);
  const relationField = useAppStore((s) => s.preferences.map.offscreenFeatureRelationField);
  const selectedFeatureIds = useAppStore((s) => s.selectedFeatureIds);
  const selectedLayer = useAppStore(selectActiveOffscreenLayer);
  const [indicators, setIndicators] = useState<OffscreenEdgeIndicator[]>([]);

  const targets = useMemo(() => {
    if (!enabled || !selectedLayer) return [];
    const features = selectedLayer.geojson?.features;
    if (!features || features.length === 0 || selectedFeatureIds.length === 0) return [];
    return collectTargetFeatures(features, selectedFeatureIds, { relationField });
  }, [enabled, selectedLayer, selectedFeatureIds, relationField]);

  useEffect(() => {
    if (!enabled || targets.length === 0) {
      setIndicators((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const engine = mapControllerRef.current;
    const surface = engine?.getRenderSurface() ?? null;
    if (!engine || !surface) {
      setIndicators((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const container = surface.getContainer();
    const update = () => {
      const canvas = surface.getCanvas();
      const width = container.clientWidth || canvas.clientWidth;
      const height = container.clientHeight || canvas.clientHeight;
      if (!(width > 0) || !(height > 0)) {
        setIndicators((prev) => (prev.length === 0 ? prev : []));
        return;
      }

      const view = engine.readView();
      const next = computeOffscreenIndicators(targets, {
        viewport: { width, height },
        project: (lngLat) => surface.project(lngLat),
        viewCenter: view.center,
        bearingDeg: surface.getBearing(),
        isGlobe: engine.readProjection() === "globe",
        padding: OVERLAY_EDGE_PADDING,
        clusterRadiusPx: OVERLAY_CLUSTER_RADIUS_PX,
      });

      setIndicators((prev) => (indicatorsEquivalent(prev, next) ? prev : next));
    };

    let pendingFrame: number | null = null;
    const cancelScheduledUpdate = () => {
      if (pendingFrame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(pendingFrame);
        pendingFrame = null;
      }
    };
    const updateNow = () => {
      cancelScheduledUpdate();
      update();
    };
    const scheduleUpdate = () => {
      if (typeof requestAnimationFrame !== "function") {
        update();
        return;
      }
      if (pendingFrame !== null) return;
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null;
        update();
      });
    };

    const detachMove = engine.onCameraMove(scheduleUpdate);
    const detachIdle = engine.onCameraIdle(updateNow);
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(updateNow);
      resizeObserver.observe(container);
    }

    updateNow();

    return () => {
      cancelScheduledUpdate();
      detachMove();
      detachIdle();
      resizeObserver?.disconnect();
    };
  }, [enabled, targets, mapControllerRef, mapReadyGeneration]);

  if (!enabled || indicators.length === 0) {
    return null;
  }

  const handleSelectIndicator = (indicator: OffscreenEdgeIndicator) => {
    const engine = mapControllerRef.current;
    if (!engine) return;
    engine.fitBounds(indicator.bbox);
  };

  return (
    <div
      className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
      role="region"
      aria-label={t("map.offscreenArrows.regionLabel")}
      data-testid="offscreen-feature-arrows"
    >
      {indicators.map((indicator) => {
        const direction = t(`map.offscreenArrows.direction.${indicator.compassDirection}`);
        const label =
          indicator.relatedCount === 0
            ? t("map.offscreenArrows.selectedAria", { count: indicator.count, direction })
            : indicator.selectedCount === 0
              ? t("map.offscreenArrows.relatedAria", { count: indicator.count, direction })
              : t("map.offscreenArrows.mixedAria", {
                  count: indicator.count,
                  selected: indicator.selectedCount,
                  related: indicator.relatedCount,
                  direction,
                });
        const relatedOnly = indicator.selectedCount === 0 && indicator.relatedCount > 0;

        return (
          <button
            key={indicator.id}
            type="button"
            onClick={() => handleSelectIndicator(indicator)}
            aria-label={label}
            title={label}
            data-edge={indicator.edge}
            data-count={indicator.count}
            data-angle={Math.round(indicator.angleDeg)}
            data-related-only={relatedOnly ? "true" : "false"}
            style={{
              left: 0,
              top: 0,
              transform: `translate(${indicator.x}px, ${indicator.y}px) translate(-50%, -50%)`,
            }}
            className={`pointer-events-auto absolute flex items-center gap-1 rounded-full border map-glass px-2 py-1 text-xs font-semibold text-foreground shadow-md transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
              relatedOnly ? "border-dashed border-amber-500/70" : "border-primary/50"
            }`}
          >
            <svg
              viewBox="0 0 12 12"
              className={`h-3 w-3 shrink-0 ${
                relatedOnly ? "text-amber-600 dark:text-amber-400" : "text-primary"
              }`}
              style={{ transform: `rotate(${indicator.angleDeg}deg)` }}
              aria-hidden="true"
            >
              <path
                d="M2 6h7.5M6.5 2.5 10 6l-3.5 3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="tabular-nums leading-none">
              {t("map.offscreenArrows.countBadge", { count: indicator.count })}
            </span>
          </button>
        );
      })}
    </div>
  );
}

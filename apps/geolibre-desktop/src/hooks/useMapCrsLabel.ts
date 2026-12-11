import { MAP_CRS_CHANGE_EVENT, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { useEffect, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { formatMapCrsLabel, type ActiveMapCrsLabelValue } from "../lib/map-crs-label";

function sameMapCrs(a: ActiveMapCrsLabelValue | null, b: ActiveMapCrsLabelValue | null): boolean {
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.code === b.code;
}

/** Build the localized label for the CRS the primary engine is currently drawing. */
export function useMapCrsLabel(engineRef: RefObject<MapEngine | null> | undefined): string {
  const { t } = useTranslation();
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const projection = useAppStore((s) => s.preferences.map.projection);
  const ellipsoidId = useAppStore((s) => s.preferences.map.ellipsoidId);
  const [activeMapCrs, setActiveMapCrs] = useState<ActiveMapCrsLabelValue | null>(null);

  useEffect(() => {
    const sync = () => {
      const crs = engineRef?.current?.getMapCrs?.();
      const next = crs ? { id: crs.id, code: crs.code } : null;
      setActiveMapCrs((previous) => (sameMapCrs(previous, next) ? previous : next));
    };

    sync();
    window.addEventListener(MAP_CRS_CHANGE_EVENT, sync);
    return () => window.removeEventListener(MAP_CRS_CHANGE_EVENT, sync);
  }, [engineRef, primaryRenderer]);

  return formatMapCrsLabel(activeMapCrs, projection, ellipsoidId, {
    globeLabel: t("statusBar.mapCrsGlobe"),
    webMercatorLabel: t("statusBar.mapCrsWebMercator"),
    presetName: (preset) =>
      t(`settings.map.mapCrsPresets.${preset.id}`, { defaultValue: preset.name }),
  });
}

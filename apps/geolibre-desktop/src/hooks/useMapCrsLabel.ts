import { MAP_CRS_CHANGE_EVENT, MAP_DISPLAY_CRS_EVENT, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { useEffect, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  formatMapCrsLabel,
  readEngineMapCrsSnapshot,
  type LiveMapCrsSnapshot,
} from "../lib/map-crs-label";

function sameSnapshot(a: LiveMapCrsSnapshot, b: LiveMapCrsSnapshot): boolean {
  if (a.projection !== b.projection) return false;
  if (a.activeMapCrs === null || b.activeMapCrs === null) return a.activeMapCrs === b.activeMapCrs;
  return a.activeMapCrs.id === b.activeMapCrs.id && a.activeMapCrs.code === b.activeMapCrs.code;
}

/** Build the localized label for the CRS the primary engine is currently drawing. */
export function useMapCrsLabel(engineRef: RefObject<MapEngine | null> | undefined): string {
  const { t } = useTranslation();
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const projection = useAppStore((s) => s.preferences.map.projection);
  const ellipsoidId = useAppStore((s) => s.preferences.map.ellipsoidId);
  const [snapshot, setSnapshot] = useState<LiveMapCrsSnapshot>(() =>
    readEngineMapCrsSnapshot(engineRef?.current),
  );

  useEffect(() => {
    const sync = () => {
      const next = readEngineMapCrsSnapshot(engineRef?.current);
      setSnapshot((previous) => (sameSnapshot(previous, next) ? previous : next));
    };

    sync();
    window.addEventListener(MAP_CRS_CHANGE_EVENT, sync);
    window.addEventListener(MAP_DISPLAY_CRS_EVENT, sync);
    return () => {
      window.removeEventListener(MAP_CRS_CHANGE_EVENT, sync);
      window.removeEventListener(MAP_DISPLAY_CRS_EVENT, sync);
    };
  }, [
    engineRef,
    // Re-sync when the primary engine instance is swapped (engineRef.current is not reactive).
    primaryRenderer,
    // Re-sync when the stored projection preference changes on engines whose toggle updates the store.
    projection,
  ]);

  return formatMapCrsLabel(snapshot.activeMapCrs, snapshot.projection ?? projection, ellipsoidId, {
    globeLabel: t("statusBar.mapCrsGlobe"),
    webMercatorLabel: t("statusBar.mapCrsWebMercator"),
    presetName: (preset) =>
      t(`settings.map.mapCrsPresets.${preset.id}`, { defaultValue: preset.name }),
  });
}

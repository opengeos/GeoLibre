import { getMapCrsPreset, type MapCrsPreset, type MapProjection } from "@geolibre/core";

export interface ActiveMapCrsLabelValue {
  id: string;
  code: string;
}

export interface MapCrsLabelOptions {
  /** Localized label for the non-planar globe projection. */
  globeLabel?: string;
  /** Localized, body-neutral label for a flat projection off Earth. */
  webMercatorLabel?: string;
  /** Resolve a non-EPSG preset name through the active locale. */
  presetName?: (preset: MapCrsPreset) => string;
}

/**
 * Describe the coordinate reference system the map is actually drawn in.
 *
 * This is deliberately separate from the pointer coordinate format: the
 * latter can project a readout into any chosen CRS without changing the map.
 */
export function formatMapCrsLabel(
  activeMapCrs: ActiveMapCrsLabelValue | null,
  projection: MapProjection | null | undefined,
  ellipsoidId?: string | null,
  options: MapCrsLabelOptions = {},
): string {
  if (activeMapCrs) {
    if (/^EPSG:\d+$/i.test(activeMapCrs.code)) return activeMapCrs.code.toUpperCase();
    const preset = getMapCrsPreset(activeMapCrs.id);
    if (preset) return options.presetName?.(preset) ?? preset.name;
  }

  if (projection === "globe") return options.globeLabel ?? "Globe";
  // Projects saved before planetary bodies had no ellipsoid: they are Earth.
  return !ellipsoidId || ellipsoidId === "earth"
    ? "EPSG:3857"
    : (options.webMercatorLabel ?? "Web Mercator");
}

/**
 * Store-backed control bridge and geometry helpers for the native data-aware
 * Overview Map / Minimap (issue #4139).
 */
import {
  DEFAULT_OVERVIEW_MAP_CONFIG,
  OVERVIEW_MAP_HEIGHT_BOUNDS,
  OVERVIEW_MAP_WIDTH_BOUNDS,
  OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS,
  useAppStore,
  type OverviewMapConfig,
  type OverviewMapDatasetMode,
  type OverviewMapPosition,
} from "@geolibre/core";
import type { MapExtent } from "@geolibre/map";
import type { GeoLibreMinimapOptions } from "@geolibre/plugins";

const POSITIONS = new Set<OverviewMapPosition>([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);
const DATASET_MODES = new Set<OverviewMapDatasetMode>(["same", "custom", "basemap"]);

/**
 * Validate {@link GeoLibreMinimapOptions} and build an {@link OverviewMapConfig}
 * patch. Mirrors the validation rules enforced by the scripting API.
 */
export function validateMinimapOptions(
  options?: GeoLibreMinimapOptions,
): Partial<OverviewMapConfig> {
  if (!options) return {};
  const patch: Partial<OverviewMapConfig> = {};

  if (options.collapsed !== undefined) {
    if (typeof options.collapsed !== "boolean") {
      throw new Error("Minimap collapsed must be a boolean");
    }
    patch.collapsed = options.collapsed;
  }

  for (const key of ["zoomOffset", "width", "height"] as const) {
    const value = options[key];
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      (key !== "zoomOffset" && value <= 0)
    ) {
      throw new Error(
        `Minimap ${key} must be a finite ${key === "zoomOffset" ? "number" : "positive number"}`,
      );
    }
    if (key === "zoomOffset") {
      patch.zoomOffset = Math.max(
        OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.min,
        Math.min(OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.max, value),
      );
    } else if (key === "width") {
      patch.width = Math.round(
        Math.max(OVERVIEW_MAP_WIDTH_BOUNDS.min, Math.min(OVERVIEW_MAP_WIDTH_BOUNDS.max, value)),
      );
    } else {
      patch.height = Math.round(
        Math.max(OVERVIEW_MAP_HEIGHT_BOUNDS.min, Math.min(OVERVIEW_MAP_HEIGHT_BOUNDS.max, value)),
      );
    }
  }

  if (options.position !== undefined) {
    if (typeof options.position !== "string" || !POSITIONS.has(options.position)) {
      throw new Error("Minimap position must be a valid control corner");
    }
    patch.position = options.position;
  }

  if (options.datasetMode !== undefined) {
    if (typeof options.datasetMode !== "string" || !DATASET_MODES.has(options.datasetMode)) {
      throw new Error("Minimap datasetMode must be 'same', 'custom', or 'basemap'");
    }
    patch.datasetMode = options.datasetMode;
  }

  if (options.layerIds !== undefined) {
    if (!Array.isArray(options.layerIds) || options.layerIds.some((id) => typeof id !== "string")) {
      throw new Error("Minimap layerIds must be an array of strings");
    }
    patch.layerIds = [...new Set(options.layerIds.map((id) => id.trim()).filter(Boolean))];
  }

  if (options.basemapStyleUrl !== undefined) {
    if (typeof options.basemapStyleUrl !== "string") {
      throw new Error("Minimap basemapStyleUrl must be a string");
    }
    patch.basemapStyleUrl = options.basemapStyleUrl.trim() || undefined;
  }

  return patch;
}

/** Open or update the native Overview Map from the plugin / scripting host. */
export function openOverviewMapPanel(options?: GeoLibreMinimapOptions): void {
  const patch = validateMinimapOptions(options);
  const store = useAppStore.getState();
  // Preserve an explicit collapsed choice; otherwise keep an already-open
  // overview's collapsed state and expand a newly opened one.
  const collapsed =
    patch.collapsed !== undefined
      ? patch.collapsed
      : store.overviewMap.visible
        ? store.overviewMap.collapsed
        : false;
  store.setOverviewMap({ ...patch, visible: true, collapsed }, false);
}

/** Close the native Overview Map and restore default options (matching docs/plugin-api.md). */
export function closeOverviewMapPanel(markDirty = false): void {
  const store = useAppStore.getState();
  store.setOverviewMap(
    {
      ...DEFAULT_OVERVIEW_MAP_CONFIG,
      visible: false,
      layerIds: [],
      basemapStyleUrl: undefined,
    },
    markDirty,
  );
}

/** Read whether the native Overview Map is currently open. */
export function isOverviewMapPanelVisible(): boolean {
  return useAppStore.getState().overviewMap.visible;
}

export interface ProjectedOverviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  /** True when the projected viewport is smaller than a minimum box and should show a dot. */
  pointFallback: boolean;
}

/**
 * Project the primary map's geographic bounds into pixel coordinates on the
 * overview canvas for rendering the viewport extent frame.
 */
export function projectOverviewViewportRect(
  bounds: MapExtent | null,
  center: [number, number],
  canvasSize: { width: number; height: number },
  project: (lngLat: [number, number]) => { x: number; y: number },
): ProjectedOverviewRect | null {
  const centerPx = project(center);
  if (!Number.isFinite(centerPx.x) || !Number.isFinite(centerPx.y)) return null;
  if (!bounds) {
    return {
      x: centerPx.x - 3,
      y: centerPx.y - 3,
      width: 6,
      height: 6,
      centerX: centerPx.x,
      centerY: centerPx.y,
      pointFallback: true,
    };
  }

  const [west, south, east, north] = bounds;
  if (
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north)
  ) {
    return null;
  }

  const clampedNorth = Math.max(-85, Math.min(85, north));
  const clampedSouth = Math.max(-85, Math.min(85, south));
  // Unwrap antimeridian-crossing bounds (east < west) and shift both longitude
  // endpoints into the camera center's world copy so unwrapped engines like
  // Cesium (e.g. bounds 170..200 with center -175) project around the overview
  // center rather than a world copy away.
  const unwrappedEast = east < west ? east + 360 : east;
  const spanDeg = unwrappedEast - west;
  const midLng = (west + unwrappedEast) / 2;
  const worldShift = Math.round((center[0] - midLng) / 360) * 360;
  const shiftedWest = west + worldShift;
  const shiftedEast = unwrappedEast + worldShift;

  const nw = project([shiftedWest, clampedNorth]);
  const se = project([shiftedEast, clampedSouth]);
  if (
    !Number.isFinite(nw.x) ||
    !Number.isFinite(nw.y) ||
    !Number.isFinite(se.x) ||
    !Number.isFinite(se.y)
  ) {
    return null;
  }

  const fullWorldSpan = spanDeg >= 359;
  const rawLeft = fullWorldSpan ? 0 : Math.min(nw.x, se.x);
  const rawRight = fullWorldSpan ? canvasSize.width : Math.max(nw.x, se.x);
  const rawTop = Math.min(nw.y, se.y);
  const rawBottom = Math.max(nw.y, se.y);

  const x = Math.max(0, Math.min(canvasSize.width, rawLeft));
  const y = Math.max(0, Math.min(canvasSize.height, rawTop));
  const right = Math.max(0, Math.min(canvasSize.width, rawRight));
  const bottom = Math.max(0, Math.min(canvasSize.height, rawBottom));
  const width = Math.max(0, right - x);
  const height = Math.max(0, bottom - y);

  return {
    x,
    y,
    width,
    height,
    centerX: centerPx.x,
    centerY: centerPx.y,
    pointFallback: width < 6 && height < 6,
  };
}

/**
 * Pure helpers for resolving per-pane layer overrides and filters in split-view
 * maps, and dataset selection in the overview map / minimap (issue #4139).
 */
import { applyGroupEffects } from "./layer-groups";
import type {
  GeoLibreLayer,
  LayerGroup,
  LayerQuickFilter,
  OverviewMapConfig,
  SecondaryLayerStyleOverride,
  SecondaryMapView,
} from "./types";

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Layer kinds whose primary color is driven by `style.fillColor` / `style.strokeColor`. */
const VECTOR_COLOR_LAYER_TYPES = new Set<GeoLibreLayer["type"]>([
  "geojson",
  "vector-tiles",
  "pmtiles",
  "mbtiles",
  "flatgeobuf",
  "geoparquet",
  "duckdb-query",
  "streaming",
]);

/** Whether a layer supports fill/stroke color overrides in the compact split-view controls. */
export function supportsSecondaryColorOverride(
  layer: Pick<GeoLibreLayer, "type" | "source" | "metadata">,
): boolean {
  if (!VECTOR_COLOR_LAYER_TYPES.has(layer.type)) return false;
  // MBTiles and PMTiles archives can contain raster tiles (PNG/JPG/WebP) as
  // well as vector tiles; raster archives ignore fillColor/strokeColor.
  if (layer.type === "mbtiles" || layer.type === "pmtiles") {
    const tileType = layer.metadata?.tileType;
    const sourceType = layer.source?.type;
    if (tileType === "raster" || sourceType === "raster") return false;
  }
  return true;
}

/** Validate and normalize a hex color string (`#rgb` or `#rrggbb`), or return `undefined`. */
export function normalizeSecondaryOverrideColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

/** Clamp a finite opacity number into `[0, 1]`, or return `undefined`. */
export function normalizeSecondaryOverrideOpacity(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

/**
 * Return a normalized {@link SecondaryLayerStyleOverride}, or `undefined` when
 * no valid field remains.
 */
export function normalizeSecondaryLayerStyleOverride(
  value: unknown,
): SecondaryLayerStyleOverride | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<SecondaryLayerStyleOverride>;
  const opacity = normalizeSecondaryOverrideOpacity(candidate.opacity);
  const fillColor = normalizeSecondaryOverrideColor(candidate.fillColor);
  const strokeColor = normalizeSecondaryOverrideColor(candidate.strokeColor);
  if (opacity === undefined && fillColor === undefined && strokeColor === undefined) {
    return undefined;
  }
  return {
    ...(opacity !== undefined ? { opacity } : {}),
    ...(fillColor !== undefined ? { fillColor } : {}),
    ...(strokeColor !== undefined ? { strokeColor } : {}),
  };
}

/** True when a secondary pane carries any visibility or style override. */
export function hasSecondaryPaneOverrides(
  pane: Pick<SecondaryMapView, "layerVisibility" | "layerStyles"> | undefined,
): boolean {
  if (!pane) return false;
  if (Object.keys(pane.layerVisibility).length > 0) return true;
  if (pane.layerStyles && Object.keys(pane.layerStyles).length > 0) return true;
  return false;
}

/** True when a specific layer has a visibility or style override on `pane`. */
export function hasSecondaryLayerOverride(
  pane: Pick<SecondaryMapView, "layerVisibility" | "layerStyles"> | undefined,
  layerId: string,
): boolean {
  if (!pane) return false;
  if (Object.hasOwn(pane.layerVisibility, layerId)) return true;
  if (pane.layerStyles && Object.hasOwn(pane.layerStyles, layerId)) return true;
  return false;
}

/** The last layer each pane's filter list narrowed, and the result. */
const lastFiltered = new WeakMap<
  readonly LayerQuickFilter[],
  { layer: GeoLibreLayer; filtered: GeoLibreLayer }
>();

/**
 * Add a pane's filters to a layer's own Quick Filters, which every renderer
 * already compiles. An unchanged layer gives the same object back, and its
 * combined list stays the same array while the layer's own list does, so a
 * color change does not make a renderer filter the data again.
 */
function withPaneFilters(layer: GeoLibreLayer, filters: LayerQuickFilter[]): GeoLibreLayer {
  const last = lastFiltered.get(filters);
  if (last?.layer === layer) return last.filtered;
  const quickFilters =
    last && last.layer.quickFilters === layer.quickFilters
      ? last.filtered.quickFilters
      : [...(layer.quickFilters ?? []), ...filters];
  const filtered = { ...layer, quickFilters };
  lastFiltered.set(filters, { layer, filtered });
  return filtered;
}

/**
 * Apply a secondary pane's per-layer visibility and style overrides, and its
 * layer filters, to the shared `layers` array.
 *
 * When `syncLayers` is true, the overrides are skipped so all panes stay locked
 * to the primary map's visibility and styling; the filters still apply.
 * Preserves per-layer object identity whenever an individual layer has no
 * effective change, keeping downstream diffing cheap.
 */
export function applySecondaryPaneOverrides(
  layers: GeoLibreLayer[],
  pane: Pick<SecondaryMapView, "layerVisibility" | "layerStyles" | "layerFilters"> | undefined,
  syncLayers = false,
): GeoLibreLayer[] {
  if (!pane) return layers;
  const { layerFilters } = pane;
  const shown = syncLayers ? layers : applyVisibilityAndStyle(layers, pane);
  if (!layerFilters || !shown.some((layer) => Object.hasOwn(layerFilters, layer.id))) return shown;
  return shown.map((layer) =>
    Object.hasOwn(layerFilters, layer.id) ? withPaneFilters(layer, layerFilters[layer.id]) : layer,
  );
}

/** The visibility and style half of {@link applySecondaryPaneOverrides}. */
function applyVisibilityAndStyle(
  layers: GeoLibreLayer[],
  pane: Pick<SecondaryMapView, "layerVisibility" | "layerStyles">,
): GeoLibreLayer[] {
  const { layerVisibility, layerStyles } = pane;
  const hasVisibility = Object.keys(layerVisibility).length > 0;
  const hasStyles = Boolean(layerStyles && Object.keys(layerStyles).length > 0);
  if (!hasVisibility && !hasStyles) return layers;

  let anyChanged = false;
  const next = layers.map((layer) => {
    const visOverride = Object.hasOwn(layerVisibility, layer.id)
      ? layerVisibility[layer.id]
      : undefined;
    const styleOverride =
      layerStyles && Object.hasOwn(layerStyles, layer.id) ? layerStyles[layer.id] : undefined;
    const nextVisible = visOverride !== undefined ? visOverride : layer.visible;
    const nextOpacity =
      styleOverride?.opacity !== undefined ? styleOverride.opacity : layer.opacity;
    const nextFillColor =
      styleOverride?.fillColor !== undefined ? styleOverride.fillColor : layer.style.fillColor;
    const nextStrokeColor =
      styleOverride?.strokeColor !== undefined
        ? styleOverride.strokeColor
        : layer.style.strokeColor;

    const styleChanged =
      nextFillColor !== layer.style.fillColor || nextStrokeColor !== layer.style.strokeColor;
    if (nextVisible === layer.visible && nextOpacity === layer.opacity && !styleChanged) {
      return layer;
    }
    anyChanged = true;
    return {
      ...layer,
      visible: nextVisible,
      opacity: nextOpacity,
      style: styleChanged
        ? {
            ...layer.style,
            fillColor: nextFillColor,
            strokeColor: nextStrokeColor,
          }
        : layer.style,
    };
  });
  return anyChanged ? next : layers;
}

/**
 * Resolve the layer stack rendered by the on-map overview / minimap.
 *
 * - `"basemap"`: returns `[]` so only the overview basemap draws.
 * - `"same"`: mirrors the primary map's layers with group effects applied.
 * - `"custom"`: renders only the selected `layerIds`, forcing each selected
 *   layer visible in the overview even if it is hidden on the primary map
 *   (so the overview can depict a different dataset at smaller scale).
 */
export function resolveOverviewMapLayers(
  layers: GeoLibreLayer[],
  layerGroups: LayerGroup[],
  overviewMap: Pick<OverviewMapConfig, "datasetMode" | "layerIds">,
): GeoLibreLayer[] {
  if (overviewMap.datasetMode === "basemap") return [];
  if (overviewMap.datasetMode === "same") {
    return applyGroupEffects(layers, layerGroups);
  }
  const selected = new Set(overviewMap.layerIds);
  if (selected.size === 0) return [];
  return layers
    .filter((layer) => selected.has(layer.id))
    .map((layer) => (layer.visible ? layer : { ...layer, visible: true }));
}

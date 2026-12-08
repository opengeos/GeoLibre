import type { MapRendererKind } from "@geolibre/core";

// These loaders still depend on MapLibre protocols or custom render passes.
// Keep the menu and command palette in agreement until they have adapters.
// Sources drawn through the shared deck.gl overlay (Deck.gl Layer, 3D Model,
// DuckDB, 3D Tiles, LiDAR) are not listed: `@deck.gl/mapbox` hosts them on
// Mapbox natively. KML/KMZ is not listed either: off the globe it goes through
// the host KML importer, the same path a dropped file takes on any renderer.
// VTPK/TPKX tiles are read through MapLibre's `tilepackage://` protocol, which
// neither Mapbox GL nor the ArcGIS SDK view can resolve.
const MAPBOX_UNSUPPORTED_SOURCES = new Set(["mbtiles", "vtpk", "splatting", "cesium-ion", "czml"]);

// Adapted deck.gl plugins are gated separately by flat/local view capabilities.
// STAC's browser draws its results as MapLibre/Mapbox layers, and the SDK has
// no video overlay.
const ARCGIS_UNSUPPORTED_SOURCES = new Set([
  ...[...MAPBOX_UNSUPPORTED_SOURCES].filter((id) => id !== "mbtiles"),
  "stac",
  "video",
]);

const ARCGIS_DECK_SOURCES = new Set(["deckgl-viz", "gltf-model", "lidar", "duckdb", "3d-tiles"]);

// The LiDAR, Gaussian splat, and DuckDB panels are MapLibre controls that
// render through deck.gl or a custom WebGL layer, and cannot mount on the
// globe's control host (it has no MapLibre transform or WebGL context to lend
// them), so on the globe those entries would silently do nothing. Point clouds
// and splat tilesets the globe draws natively come in as 3D Tiles or Cesium
// ion assets; Deck.gl visualizations (all 14 kinds, including glTF models)
// draw natively via `cesium-deck-viz`.
const CESIUM_UNSUPPORTED_SOURCES = new Set(["lidar", "splatting", "duckdb"]);

export function requiresArcgisDeckOverlay(id: string): boolean {
  return ARCGIS_DECK_SOURCES.has(id);
}

export function supportsAddDataRenderer(
  id: string,
  renderer: MapRendererKind,
  deckOverlay = true,
): boolean {
  // eslint-disable-next-line local/no-renderer-kind-checks -- per-engine Add Data support table
  if (renderer === "mapbox") return !MAPBOX_UNSUPPORTED_SOURCES.has(id);
  // eslint-disable-next-line local/no-renderer-kind-checks -- per-engine Add Data support table
  if (renderer === "arcgis")
    return !ARCGIS_UNSUPPORTED_SOURCES.has(id) && (deckOverlay || !requiresArcgisDeckOverlay(id));
  // eslint-disable-next-line local/no-renderer-kind-checks -- per-engine Add Data support table
  if (renderer === "cesium") return !CESIUM_UNSUPPORTED_SOURCES.has(id);
  return true;
}

/**
 * The i18n key for the tooltip on an Add Data entry the active engine cannot
 * render. The message names the engine, so each renderer gets its own key.
 */
export function unsupportedAddDataTitleKey(renderer: MapRendererKind, id: string) {
  // eslint-disable-next-line local/no-renderer-kind-checks -- the message names the engine
  if (renderer === "cesium") return "renderer.layerUnsupported";
  // eslint-disable-next-line local/no-renderer-kind-checks -- the message names the engine
  if (renderer === "arcgis")
    return requiresArcgisDeckOverlay(id)
      ? "renderer.layerArcgisViewUnsupported"
      : "renderer.layerArcgisUnsupported";
  return "renderer.layerMapboxUnsupported";
}

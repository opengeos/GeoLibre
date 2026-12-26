// What each alternate engine can do. Kept out of the engine modules, so the app
// can ask before the engine's code is loaded.
import { ARCGIS_VALUE_ARROW_MAX_LENGTH } from "@geolibre/core";
import { ARCGIS_SUPPORTED_LAYER_KINDS } from "./arcgis-layers";
import { CESIUM_SUPPORTED_LAYER_KINDS } from "./cesium-layer-records";
import type { MapEngineCapabilities } from "./map-engine";
import { MAPBOX_SUPPORTED_LAYER_KINDS } from "./mapbox-layers";

export const MAPBOX_CAPABILITIES: MapEngineCapabilities = Object.freeze({
  styleSpec: true,
  nativeMapInstance: false,
  customLayers: false,
  // `@deck.gl/mapbox` targets mapbox-gl natively: the shared interleaved
  // overlay binds to the Mapbox map through `getMapboxMap`, which is how 3D
  // Tiles, LiDAR, Deck.gl Layers and DuckDB query results draw here.
  deckOverlay: true,
  terrain: true,
  picking: true,
  onMapDrawing: true,
  domControls: true,
  screenOverlays: true,
  flatProjection: true,
  // Custom COG DEMs are served to mapbox-gl's `raster-dem` source as Terrarium
  // PNG tiles via the async `transformRequest` hook in `mapbox-cog-terrain.ts`.
  terrainSource: true,
  ionTerrain: false,
  nativeZarr: false,
  nativeDataSources: false,
  // The engine is published after the initial style loads.
  deferredEngineReady: true,
  measureTool: true,
  edgeLengthLabels: true,
  featureCompare: true,
  geometryGenerators: true,
  controlLayerPanels: true,
  supportedLayerKinds: MAPBOX_SUPPORTED_LAYER_KINDS,
});

/**
 * What the globe can do (issue #2260).
 *
 * The `false` flags are not "not yet wired" — they are the operations
 * Cesium has no equivalent for, or that this engine deliberately does not claim:
 *
 * - `styleSpec` / `nativeMapInstance`: Cesium draws imagery layers and
 *   primitives, not a Mapbox Style document, and there is no `maplibregl.Map`
 *   behind it. Everything that edits paint properties or reads the MapLibre
 *   canvas stays 2D-only.
 * - `customLayers` / `deckOverlay`: a MapLibre `CustomLayerInterface` is a
 *   callback into MapLibre's own WebGL pass, and deck.gl's `MapboxOverlay` is
 *   the same shape; neither has a Cesium interop.
 *
 * `terrain: true` is the flag worth noting in the other direction — terrain is
 * native on the globe, and the old `primaryRenderer === "cesium"` gates disabled
 * it anyway.
 */
export const CESIUM_CAPABILITIES: MapEngineCapabilities = Object.freeze({
  styleSpec: false,
  nativeMapInstance: false,
  customLayers: false,
  deckOverlay: false,
  terrain: true,
  picking: true,
  onMapDrawing: true,
  domControls: true,
  // A globe: screen-space boxes break past the limb, and the 2D projection
  // preference has no flat mode here to map onto.
  screenOverlays: false,
  flatProjection: false,
  terrainSource: true,
  ionTerrain: true,
  // Zarr cubes, KML/KMZ, CZML and ion assets load through the globe's own
  // imagery and data-source loaders.
  nativeZarr: true,
  nativeDataSources: true,
  deferredEngineReady: false,
  measureTool: true,
  // Side labels are a MapLibre/Mapbox symbol layer; the globe has no analogue yet.
  edgeLengthLabels: false,
  // The globe's hover tip does not take part in pin and compare yet.
  featureCompare: false,
  geometryGenerators: false,
  controlLayerPanels: true,
  supportedLayerKinds: CESIUM_SUPPORTED_LAYER_KINDS,
});

/**
 * Capabilities of a globe rendered as a **grid pane** rather than the primary
 * map area.
 *
 * Identical to {@link CESIUM_CAPABILITIES} except for `domControls`: the
 * control host is a singleton owned by the primary globe, so a pane has nowhere
 * to mount an `IControl`.
 */
export const CESIUM_PANE_CAPABILITIES: MapEngineCapabilities = Object.freeze({
  ...CESIUM_CAPABILITIES,
  domControls: false,
});

/**
 * What the ArcGIS engine can do (issue #2421).
 *
 * The `false` flags are the operations the SDK has no equivalent for, or that
 * this engine deliberately does not claim:
 *
 * - `styleSpec` / `nativeMapInstance`: the SDK draws layers with renderers,
 *   not a Mapbox Style document, and there is no `maplibregl.Map` behind it.
 * - `customLayers`: MapLibre custom layers have no native SDK equivalent.
 *   `deckOverlay` is enabled separately on primary 2D and local scene views.
 * - `terrain` is claimed: the pane renders a `SceneView` over Esri's world
 *   elevation while terrain is on (see `arcgisSceneMode`).
 * - `domControls`: the primary view hosts adapted controls through `view.ui`.
 *   Rendering operations still require an explicit native or deck.gl bridge.
 */
export const ARCGIS_CAPABILITIES: MapEngineCapabilities = Object.freeze({
  styleSpec: false,
  nativeMapInstance: false,
  customLayers: false,
  deckOverlay: false,
  terrain: true,
  picking: true,
  onMapDrawing: true,
  domControls: true,
  screenOverlays: false,
  flatProjection: true,
  terrainSource: true,
  ionTerrain: false,
  // The SDK draws Zarr from the record, and ArcgisControlHost renders the
  // MeasureControl shadow-style overlay onto its GraphicsLayer. The raster and
  // PMTiles panels remain MapLibre controls, so those go through Add Data.
  nativeZarr: true,
  nativeDataSources: false,
  // The engine is published once its view is ready.
  deferredEngineReady: true,
  measureTool: true,
  // Side labels are a MapLibre/Mapbox symbol layer; the SDK has no analogue yet.
  edgeLengthLabels: false,
  featureCompare: true,
  geometryGenerators: true,
  controlLayerPanels: false,
  supportedLayerKinds: ARCGIS_SUPPORTED_LAYER_KINDS,
  maxValueArrowLength: ARCGIS_VALUE_ARROW_MAX_LENGTH,
});

export const ARCGIS_DECK_CAPABILITIES: MapEngineCapabilities = Object.freeze({
  ...ARCGIS_CAPABILITIES,
  deckOverlay: true,
});

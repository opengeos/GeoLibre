import { restoreMapboxTiles, isMapboxTilesLayer, flyToDeckTilesLocation } from "./mapbox-3d-tiles";
import {
  allowsCredentialHeaders,
  DEFAULT_LAYER_STYLE,
  getGoogleMapsApiKey,
  GOOGLE_MAPS_API_KEY_HEADER,
  googleMapsApiKeyHeaderValue,
  isGooglePhotorealisticTilesetUrl,
  nonEmptyRecord,
  persistedThreeDTilesRequestHeaders,
  resolveThreeDTilesRequestHeaders,
  stripGoogleMapsApiKeyHeader,
  type GeoLibreLayer,
  useAppStore,
  hasHeaderReferences,
  resolveProjectHeaderReferences,
} from "@geolibre/core";
import type { Layer } from "@deck.gl/core";
import type { Map as MapLibreMap } from "maplibre-gl";
import type {
  LoadedTilesetMetadata,
  ThreeDTilesControl,
  ThreeDTilesControlEventHandler,
  ThreeDTilesControlOptions,
  ThreeDTilesItemState,
  ThreeDTilesLayer,
} from "maplibre-gl-3d-tiles";
import { createPluginTranslator } from "../plugin-i18n";
import type { GeoLibreAppAPI, GeoLibreDeckGL, GeoLibreMapControlPosition } from "../types";
import {
  acquireMercatorProjectionLock,
  releaseMercatorProjectionLock,
} from "./map-projection-utils";
import { ensureSharedDeckOverlay, setSharedDeckLayers } from "./shared-deck-overlay";
import {
  addArcgisI3sTilesLayer,
  probeArcgisI3sLayers,
  applyThreeDTilesTilesetMemoryLimit,
  arcgisI3sSceneLayerName,
  createArcgisI3sStoreLayer,
  isArcgisI3sSceneLayerUrl,
  isArcgisViewUnsupportedTilesetUrl,
  restoreArcgisI3sTilesLayers,
  THREE_D_TILES_DECK_LOAD_OPTIONS,
} from "./arcgis-i3s-tiles";

/**
 * `metadata.sourceKind` marking the 3D Tiles layers this plugin adds. Exported so the Layer Library's restore
 * dispatch keys off the same value this plugin writes rather than a hand-typed
 * copy (issue #1520).
 */
export const THREE_D_TILES_SOURCE_KIND = "3d-tiles-url";

const threeDTilesControlPosition: GeoLibreMapControlPosition = "top-left";
const THREE_D_TILES_LAYER_ID = "geolibre-3d-tiles";
// Keep in sync with the three.js version maplibre-gl-3d-tiles is built
// against. Only used as a fallback when the control does not expose its own
// decoder paths (see getThreeDTilesDecoderOptions).
const THREE_VERSION = "0.184.0";

// Injected by vite.config.ts; declared locally (module scope, so it does not
// collide with the app's global declaration in vite-env.d.ts) because this
// package must stay importable from a plain Node test where the define is
// absent.
declare const __NO_EXTERNAL_CDN__: boolean;

// When the build strips external CDN references there is no host to fetch the
// Draco/KTX2 decoders from, so the fallback paths are left empty and only the
// control's own decoder paths (if it exposes any) are used.
const NO_EXTERNAL_CDN = typeof __NO_EXTERNAL_CDN__ !== "undefined" && __NO_EXTERNAL_CDN__;

const DEFAULT_DRACO_DECODER_PATH = NO_EXTERNAL_CDN
  ? ""
  : `https://unpkg.com/three@${THREE_VERSION}/examples/jsm/libs/draco/`;
const DEFAULT_KTX2_TRANSCODER_PATH = NO_EXTERNAL_CDN
  ? ""
  : `https://unpkg.com/three@${THREE_VERSION}/examples/jsm/libs/basis/`;
const GOOGLE_PHOTOREALISTIC_TILES_URL = "https://tile.googleapis.com/v1/3dtiles/root.json";
const GOOGLE_PHOTOREALISTIC_TILES_LABEL = "Google Photorealistic 3D Tiles";
const ARCGIS_I3S_SAMPLE_TILES_URL =
  "https://tiles.arcgis.com/tiles/z2tnIkrLQ2BRzr6P/arcgis/rest/services/SanFrancisco_Bldgs/SceneServer/layers/0";
const ARCGIS_I3S_SAMPLE_TILES_LABEL = "San Francisco Buildings (ArcGIS I3S)";
// Esri's Building E in Redlands, a WGS84 Building Scene Layer (BIM). Its heights
// are NAVD 88 elevations near 383 m, so it also exercises grounding on a flat map.
const ARCGIS_I3S_BUILDING_SAMPLE_TILES_URL =
  "https://tiles.arcgis.com/tiles/cFEFS0EWrhfDeVw9/arcgis/rest/services/BSL__4326__US_Redlands__BuildingE/SceneServer/layers/0";
const ARCGIS_I3S_BUILDING_SAMPLE_TILES_LABEL = "Redlands Building E (ArcGIS I3S BIM)";
const THREE_D_BAG_SAMPLE_TILES_URL =
  "https://data.3dbag.nl/v20250903/cesium3dtiles/lod22/tileset.json";
const THREE_D_BAG_SAMPLE_TILES_LABEL = "3D BAG Netherlands (LoD 2.2)";
// 3D BAG stores ellipsoidal heights; the geoid sits ~43 m above the ellipsoid
// across the Netherlands, so this puts NAP ground level on the map.
const THREE_D_BAG_SAMPLE_ALTITUDE_OFFSET = -43;
const GOOGLE_MAPS_API_KEY_MASK = "********";
const GOOGLE_PHOTOREALISTIC_SOURCE_KIND = "google-photorealistic-3d-tiles";
const GOOGLE_PHOTOREALISTIC_LAYER_ID_PREFIX = "geolibre-google-photorealistic-3d-tiles";
const GOOGLE_PHOTOREALISTIC_INITIAL_VIEW = {
  center: [14.42, 50.089] as [number, number],
  zoom: 16,
  bearing: 90,
  pitch: 60,
};

/**
 * Builds the options for a new ThreeDTilesControl.
 *
 * @param defaultTilesetUrl - The package's sample tileset URL, read from the
 *   lazily imported module.
 * @returns The control options.
 */
const threeDTilesOptions = (defaultTilesetUrl: string) =>
  ({
    className: "geolibre-3d-tiles-control",
    collapsed: true,
    collapseOnClickOutside: false,
    layerId: THREE_D_TILES_LAYER_ID,
    panelWidth: 365,
    title: "Add 3D Tiles layer",
    // Empty input; the sample tileset is the explicit, opt-in way to load one.
    tilesetUrl: "",
    sampleData: [
      { label: "AGI HQ", url: defaultTilesetUrl },
      {
        label: GOOGLE_PHOTOREALISTIC_TILES_LABEL,
        url: GOOGLE_PHOTOREALISTIC_TILES_URL,
      },
      {
        label: ARCGIS_I3S_SAMPLE_TILES_LABEL,
        url: ARCGIS_I3S_SAMPLE_TILES_URL,
      },
      {
        label: ARCGIS_I3S_BUILDING_SAMPLE_TILES_LABEL,
        url: ARCGIS_I3S_BUILDING_SAMPLE_TILES_URL,
      },
      {
        label: THREE_D_BAG_SAMPLE_TILES_LABEL,
        url: THREE_D_BAG_SAMPLE_TILES_URL,
        altitudeOffset: THREE_D_BAG_SAMPLE_ALTITUDE_OFFSET,
      },
    ],
  }) satisfies ThreeDTilesControlOptions;

type ThreeDTilesModule = typeof import("maplibre-gl-3d-tiles");

// maplibre-gl-3d-tiles (~0.8 MB) is imported on first use, not at startup.
// The resolved module is kept so code that runs once a control exists can use
// it synchronously.
let threeDTilesModule: ThreeDTilesModule | null = null;
let threeDTilesModulePromise: Promise<ThreeDTilesModule> | null = null;
// Bumped by closeThreeDTilesLayerPanel so an open or restore still awaiting the
// package import does not mount the control after the panel was closed.
let threeDTilesLoadGeneration = 0;

let threeDTilesControl: ThreeDTilesControl | null = null;
let threeDTilesControlMounted = false;
let threeDTilesPanelPinned = false;
let threeDTilesStoreUnsubscribe: (() => void) | null = null;
let threeDTilesStoreSyncSuspended = 0;
let threeDTilesRuntimeEnvUnsubscribe: (() => void) | null = null;
/** Stops re-labelling the panel's own controls on a language change. */
let threeDTilesLocaleUnsubscribe: (() => void) | null = null;
let activeThreeDTilesApp: GeoLibreAppAPI | null = null;
/** Resolves `plugin.3d-tiles.*` keys through the active app, falling back to English. */
const tr = createPluginTranslator(() => activeThreeDTilesApp, "3d-tiles");
const pendingThreeDTilesStyleRestores = new WeakSet<MapLibreMap>();

// The Google tiles render through the shared interleaved deck overlay
// (./shared-deck-overlay.ts) under the "google-3d-tiles" source, so they coexist
// with the deckgl-viz overlay and the COG raster overlay instead of clobbering
// deck.gl's per-map Deck (see #1149). This module only builds the layer list;
// the shared overlay owns the MapboxOverlay and its map binding.
let googleTilesStoreUnsubscribe: (() => void) | null = null;
let googleTilesDeckGL: GeoLibreDeckGL | null = null;
let googleTilesApp: GeoLibreAppAPI | null = null;
let ensureGoogleTilesOverlayInFlight: Promise<void> | null = null;
/** Ref-counted mercator lock key for this overlay (see map-projection-utils). */
const GOOGLE_PROJECTION_LOCK_KEY = "google-photorealistic";
let googleAltitudeOffsetTile3DLayerClass: DeckTile3DLayerClass | null = null;
// Runtime-env listener owned by the Google overlay lifecycle, so a project with
// only Google layers (which never creates the native ThreeDTilesControl) still
// picks up an API-key change without reopening the project.
let googleTilesRuntimeEnvUnsubscribe: (() => void) | null = null;
// The last rendered Google-layer signature, used to skip rebuilding deck layers
// when an unrelated layer mutation fires the store subscription. Non-null means
// Google layers are currently contributed to the shared overlay.
let lastGoogleTilesLayerSignature: string | null = null;
const googleTilesApiKeysByLayerId = new Map<string, string>();
const googleTilesApiKeysByPanel = new WeakMap<HTMLElement, string>();

type ThreeDTilesLayerInstance = InstanceType<typeof ThreeDTilesLayer>;

// Structural shape of the deck.gl Tile3DLayer instances we subclass. It is
// intentionally NOT `Layer & …`: the abstract `Layer` base declares abstract
// members (e.g. initializeState) that a class expression extending this
// constructor would otherwise be required to implement, even though the real
// runtime base (deck.gl's Tile3DLayer) already provides them.
type RenderableDeckLayer = {
  props: Record<string, unknown>;
  renderLayers(): unknown;
};
type DeckTile3DLayerClass = new (props: Record<string, unknown>) => RenderableDeckLayer;

interface ThreeDTilesControlInternals {
  _layers?: Map<string, ThreeDTilesLayerInstance>;
  _options?: {
    dracoDecoderPath?: string;
    ktx2TranscoderPath?: string;
  };
}

/**
 * Loads maplibre-gl-3d-tiles on first use.
 *
 * A failed load (e.g. offline) is dropped so the next call retries the import.
 *
 * @returns The package module.
 */
function loadThreeDTilesModule(): Promise<ThreeDTilesModule> {
  if (threeDTilesModulePromise) return threeDTilesModulePromise;
  const promise = import("maplibre-gl-3d-tiles").then((module) => {
    // When the stale-chunk handler cancels Vite's preload error, the import
    // resolves to undefined instead of rejecting; treat that as a failure.
    if (!module) throw new Error("maplibre-gl-3d-tiles failed to load");
    threeDTilesModule = module;
    return module;
  });
  threeDTilesModulePromise = promise;
  promise.catch(() => {
    if (threeDTilesModulePromise === promise) threeDTilesModulePromise = null;
  });
  return promise;
}

/**
 * Runs `callback` once maplibre-gl-3d-tiles is loaded: synchronously when it
 * already is, otherwise after the import resolves. The callback is skipped when
 * the panel was closed (or a new project reset it) while the package loaded.
 *
 * @param action - What is being loaded for, used in the failure log.
 * @param callback - The work that needs the package.
 */
function withThreeDTilesModule(action: string, callback: () => void): void {
  if (threeDTilesModule) {
    callback();
    return;
  }
  const generation = threeDTilesLoadGeneration;
  loadThreeDTilesModule().then(
    () => {
      if (generation === threeDTilesLoadGeneration) callback();
    },
    (error: unknown) => {
      console.error(`[GeoLibre] Failed to load the 3D Tiles control to ${action}`, error);
    },
  );
}

export function openThreeDTilesLayerPanel(app: GeoLibreAppAPI): void {
  withThreeDTilesModule("open the panel", () => {
    openStandaloneThreeDTilesControl(app);
  });
}

export function closeThreeDTilesLayerPanel(app: GeoLibreAppAPI): void {
  threeDTilesLoadGeneration += 1;
  if (threeDTilesControl && threeDTilesControlMounted) {
    app.removeMapControl(threeDTilesControl);
    return;
  }
  resetThreeDTilesControl(threeDTilesControl);
}

export function restoreThreeDTilesLayers(app: GeoLibreAppAPI): void {
  const renderer = app.getMapRenderer?.() ?? "";
  // The globe loads every 3D Tiles record from the store on its own, tileset,
  // Google and I3S alike, so there is nothing to bind to a renderer here, and
  // the control's facade map has neither the style layers the MapLibre restore
  // queries nor the deck overlay the Google/I3S restores need (issue #2505).
  // Each engine restores 3D Tiles through its own path.
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  if (renderer === "cesium") {
    // The globe reads no layer document itself; probe scene layers for the
    // Building settings it honours (#3374).
    probeArcgisI3sLayers();
    return;
  }
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  if (renderer === "arcgis") {
    if (useAppStore.getState().layers.some(isMapboxTilesLayer))
      void restoreMapboxTiles(app).catch(console.error);
    return;
  }
  restoreGooglePhotorealisticTilesLayers(app);
  restoreArcgisI3sTilesLayers(app);
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  if (renderer === "mapbox") {
    if (useAppStore.getState().layers.some(isMapboxTilesLayer))
      void restoreMapboxTiles(app).catch(console.error);
    return;
  }

  if (!useAppStore.getState().layers.some(isThreeDTilesControlLayer)) return;
  withThreeDTilesModule("restore 3D Tiles layers", () => restoreThreeDTilesControlLayers(app));
}

/**
 * Restores the tileset layers the MapLibre 3D Tiles control paints. Needs the
 * maplibre-gl-3d-tiles module to be loaded.
 *
 * @param app - The GeoLibre app API.
 */
function restoreThreeDTilesControlLayers(app: GeoLibreAppAPI): void {
  // Re-read the store: the project may have changed while the package loaded.
  const layers = useAppStore.getState().layers.filter(isThreeDTilesControlLayer);
  if (layers.length === 0) return;

  const map = app.getMap?.();
  if (map && deferThreeDTilesRestoreUntilMapIdle(map, () => restoreThreeDTilesLayers(app))) {
    return;
  }

  const control = runWithThreeDTilesStoreSyncSuspended(() => ensureThreeDTilesControl(app));
  if (!control) return;

  const panelCollapsed = threeDTilesPanelCollapsedFromLayers(layers);
  runWithThreeDTilesStoreSyncSuspended(() => {
    showThreeDTilesControl(control);
    threeDTilesPanelPinned = !panelCollapsed;
    if (panelCollapsed) {
      control.collapse();
    } else {
      control.expand();
    }
  });
  try {
    hydrateThreeDTilesControlFromStore(control, { replaceExisting: true });
    syncThreeDTilesStoreFromControl(control);
  } catch (error) {
    console.error("[GeoLibre] Failed to restore 3D Tiles layers", error);
  }
}

/**
 * Queue one restore after an in-progress MapLibre style load becomes idle.
 *
 * Project restoration can run while the saved basemap is still replacing the
 * initial style. MapLibre accepts a custom layer during that window, then
 * discards it when the new style finishes loading. This mirrors the upstream
 * control's style-ready guard. The `idle` event is used because the host's
 * initial `load` callback can run after `style.load` while `isStyleLoaded()`
 * remains false. Repeated restore passes are deduplicated.
 *
 * @param map - The MapLibre map receiving the restored custom layer.
 * @param restore - Replays the current project state after the map becomes idle.
 * @returns True when restoration was deferred, otherwise false.
 */
export function deferThreeDTilesRestoreUntilMapIdle(
  map: MapLibreMap,
  restore: () => void,
): boolean {
  if (map.isStyleLoaded()) return false;
  if (pendingThreeDTilesStyleRestores.has(map)) return true;

  pendingThreeDTilesStyleRestores.add(map);
  map.once("idle", () => {
    pendingThreeDTilesStyleRestores.delete(map);
    restore();
  });
  return true;
}

function openStandaloneThreeDTilesControl(app: GeoLibreAppAPI): boolean {
  const control = ensureThreeDTilesControl(app);
  if (!control) return false;

  window.setTimeout(() => {
    threeDTilesPanelPinned = true;
    showThreeDTilesControl(control);
    control.expand();
    try {
      hydrateThreeDTilesControlFromStore(control);
      syncThreeDTilesStoreFromControl(control);
    } catch (error) {
      console.error("[GeoLibre] Failed to open 3D Tiles layer panel", error);
    }
  }, 0);

  return true;
}

function ensureThreeDTilesControl(app: GeoLibreAppAPI): ThreeDTilesControl | null {
  activeThreeDTilesApp = app;
  threeDTilesControl ??= createThreeDTilesControl();

  if (!threeDTilesControlMounted) {
    const added = app.addMapControl(threeDTilesControl, threeDTilesControlPosition);
    if (!added) {
      resetThreeDTilesControl(threeDTilesControl);
      if (activeThreeDTilesApp === app) activeThreeDTilesApp = null;
      return null;
    }
    threeDTilesControlMounted = true;
  }
  threeDTilesLocaleUnsubscribe ??= app.onLocaleChange?.(relabelThreeDTilesPanel) ?? null;

  return threeDTilesControl;
}

function createThreeDTilesControl(): ThreeDTilesControl {
  const { DEFAULT_TILESET_URL, ThreeDTilesControl } = requireThreeDTilesModule();
  const control = new ThreeDTilesControl(threeDTilesOptions(DEFAULT_TILESET_URL));
  const syncHandler: ThreeDTilesControlEventHandler = () => {
    if (!isThreeDTilesStoreSyncSuspended()) {
      syncThreeDTilesStoreFromControl(control);
    }
    keepThreeDTilesPanelExpanded(control);
    // The panel may render after showThreeDTilesControl ran, so retry the
    // (idempotent) handler installation whenever the control state changes.
    installThreeDTilesPanelHandlers(control);
  };

  control.on("statechange", syncHandler);
  patchThreeDTilesControlOnRemove(control);
  addThreeDTilesRuntimeEnvListener(control);
  threeDTilesStoreUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    if (state.layers !== previous.layers) {
      // Forget the resolved headers of tilesets that left the project.
      for (const id of threeDTilesResolvedHeaders.keys()) {
        if (!state.layers.some((layer) => layer.id === id)) threeDTilesResolvedHeaders.delete(id);
      }
      updateDeckTilesPanelList(control);
    }

    // On the globe the control owns no tilesets: the store records are drawn by
    // Cesium and its own layer sync applies their visibility and opacity, so
    // forwarding those here would only rewrite the panel's form fields from a
    // tileset the control never loaded (issue #2505).
    if (isGlobeThreeDTilesRenderer()) return;

    const currentById = new Map(state.layers.map((layer) => [layer.id, layer]));

    for (const layer of previous.layers) {
      if (!isThreeDTilesControlLayer(layer)) continue;

      const currentLayer = currentById.get(layer.id);
      if (!currentLayer) {
        if (hasThreeDTilesTileset(control, layer.id)) {
          control.removeTileset(layer.id);
        }
        continue;
      }

      if (!isThreeDTilesControlLayer(currentLayer)) continue;

      if (currentLayer.visible !== layer.visible) {
        control.setVisible(currentLayer.visible, currentLayer.id);
      }

      if (currentLayer.opacity !== layer.opacity) {
        setThreeDTilesOpacity(control, currentLayer.id, currentLayer.opacity);
      }

      // The Style panel's height field writes the offset to the store (#3107);
      // the control repositions the loaded tileset without reloading it.
      const offset = numberValue(currentLayer.source.altitudeOffset, 0);
      if (offset !== numberValue(layer.source.altitudeOffset, 0)) {
        setThreeDTilesAltitudeOffset(control, currentLayer.id, offset);
      }
    }
  });

  return control;
}

function syncThreeDTilesStoreFromControl(control: ThreeDTilesControl): void {
  // On a store-driven renderer the control holds no tilesets of its own, so
  // mirroring its state onto the store would remove the records that renderer
  // is drawing from.
  if (isStoreDrivenThreeDTilesRenderer()) return;
  const store = useAppStore.getState();
  const state = control.getState();
  const tilesetIds = new Set(state.tilesets.map((tileset) => tileset.id));

  for (const layer of store.layers) {
    if (isThreeDTilesControlLayer(layer) && !tilesetIds.has(layer.id)) {
      store.removeLayer(layer.id);
    }
  }

  // Re-read state: the removals above produce a new store snapshot, so the
  // captured `store.layers` would still include the just-removed layers.
  const layersById = new Map(useAppStore.getState().layers.map((layer) => [layer.id, layer]));
  for (const tileset of state.tilesets) {
    const existingLayer = layersById.get(tileset.id);
    const layer = createThreeDTilesStoreLayer(tileset, tileset.opacity, state.collapsed);

    if (existingLayer) {
      const update = createThreeDTilesLayerUpdate(existingLayer, layer);
      if (update) store.updateLayer(layer.id, update);
      continue;
    }

    store.addLayer(layer);
  }
}

function hydrateThreeDTilesControlFromStore(
  control: ThreeDTilesControl,
  options: { replaceExisting?: boolean } = {},
): void {
  if (isStoreDrivenThreeDTilesRenderer()) return;
  const layers = useAppStore.getState().layers.filter(isThreeDTilesControlLayer);
  if (layers.length === 0) return;

  const tilesets = control.getState().tilesets;
  if (tilesets.length > 0) {
    if (!options.replaceExisting) return;

    runWithThreeDTilesStoreSyncSuspended(() => {
      for (const tileset of tilesets) {
        control.removeTileset(tileset.id);
      }
    });
  }

  for (const layer of layers) {
    const url = stringValue(layer.source.url) ?? layer.sourcePath;
    if (!url) continue;

    restoreThreeDTilesMapLayer(control, layer, url);
  }
}

/**
 * @param flyToOnLoad Fly to the tileset once it loads, as the panel's "Fly to
 *   tileset after load" does for the library's own submit path.
 */
function restoreThreeDTilesMapLayer(
  control: ThreeDTilesControl,
  layer: GeoLibreLayer,
  url: string,
  flyToOnLoad = false,
): boolean {
  const map = control.getMap();
  const controlLayers = getThreeDTilesControlLayers(control);
  if (!map || !controlLayers || !hasStyleLayerApi(map)) return false;

  const id = layer.id;
  const layerId = restoredThreeDTilesLayerId(layer);
  const layerName = layer.name || layerNameFromUrl(url, id);
  const beforeId = validThreeDTilesBeforeId(control, layer.beforeId);
  const altitudeOffset = numberValue(layer.source.altitudeOffset, 0);
  // The control state is persisted back to the store (createThreeDTilesStoreLayer),
  // so it keeps the `${NAME}` template; only the rendered layer gets values.
  const requestHeaders = stringRecordValue(layer.source.requestHeaders);
  const loadHeaders = resolveThreeDTilesRequestHeaders(
    url,
    resolveProjectHeaderReferences(requestHeaders),
  );
  const existingTilesets = control.getState().tilesets.filter((tileset) => tileset.id !== id);
  const savedCenter = lngLatPairValue(layer.metadata.center);
  const savedAltitude = optionalNumberValue(layer.metadata.altitude);
  const status = savedCenter ? "loaded" : "loading";

  const restoredTileset: ThreeDTilesItemState = {
    id,
    layerId,
    layerName,
    beforeId,
    tilesetUrl: url,
    altitudeOffset,
    opacity: layer.opacity,
    visible: layer.visible,
    status,
    center: savedCenter,
    altitude: savedAltitude,
    requestHeaders,
  };

  runWithThreeDTilesStoreSyncSuspended(() => {
    control.setState({
      activeTilesetId: id,
      altitude: restoredTileset.altitude,
      altitudeOffset,
      beforeId,
      center: restoredTileset.center,
      error: undefined,
      layerName,
      opacity: layer.opacity,
      requestHeaders,
      status,
      tilesetUrl: url,
      tilesets: [...existingTilesets, restoredTileset],
      visible: layer.visible,
    });
  });

  if (map.getLayer(layerId)) {
    moveThreeDTilesMapLayer(map, layerId, beforeId);
    return true;
  }

  if (loadHeaders && Object.keys(loadHeaders).length > 0 && !allowsCredentialHeaders(url)) {
    updateThreeDTilesError(control, id, new Error(THREE_D_TILES_INSECURE_HEADERS));
    return false;
  }
  if (hasHeaderReferences(requestHeaders)) {
    threeDTilesResolvedHeaders.set(id, JSON.stringify(loadHeaders ?? null));
  }

  const { ThreeDTilesLayer } = requireThreeDTilesModule();
  const restoredLayer = new ThreeDTilesLayer({
    id: layerId,
    tilesetUrl: url,
    altitudeOffset,
    opacity: layer.opacity,
    visible: layer.visible,
    requestHeaders: loadHeaders,
    ...getThreeDTilesDecoderOptions(control),
    onLoad: (metadata) => {
      updateThreeDTilesLoaded(control, id, metadata);
      if (flyToOnLoad) control.flyToTileset(id);
    },
    onError: (error) => updateThreeDTilesError(control, id, error),
  });
  // ThreeDTilesControl keys its internal `_layers` map by tileset id (see
  // loadTileset/removeTileset in the library), so removeTileset(id) reaches
  // this entry. The ThreeDTilesLayer itself carries the native map layer id.
  controlLayers.set(id, restoredLayer);
  try {
    map.addLayer(restoredLayer, beforeId);
  } catch (error) {
    controlLayers.delete(id);
    throw error;
  }
  return true;
}

const THREE_D_TILES_INSECURE_HEADERS =
  "Request headers are only sent to an HTTPS tileset URL (or localhost).";

/**
 * The resolved `${NAME}` headers each native tileset was built with, so a
 * changed variable can rebuild exactly the tilesets it affects.
 */
const threeDTilesResolvedHeaders = new Map<string, string>();

/**
 * Rebuild native tilesets whose `${NAME}` request headers resolve differently
 * now. The store records hold only the template, so nothing else notices.
 */
function rebuildThreeDTilesWithChangedHeaders(control: ThreeDTilesControl): void {
  if (isStoreDrivenThreeDTilesRenderer()) return;
  const layers = new Map(
    useAppStore
      .getState()
      .layers.filter(isThreeDTilesControlLayer)
      .map((layer) => [layer.id, layer]),
  );
  for (const [id, built] of threeDTilesResolvedHeaders) {
    const layer = layers.get(id);
    const url = layer ? (stringValue(layer.source.url) ?? layer.sourcePath) : undefined;
    if (!layer || !url) {
      threeDTilesResolvedHeaders.delete(id);
      continue;
    }
    const now = resolveThreeDTilesRequestHeaders(
      url,
      resolveProjectHeaderReferences(stringRecordValue(layer.source.requestHeaders)),
    );
    if (JSON.stringify(now ?? null) === built) continue;
    threeDTilesResolvedHeaders.delete(id);
    runWithThreeDTilesStoreSyncSuspended(() => {
      control.removeTileset(id);
      restoreThreeDTilesMapLayer(control, layer, url);
    });
  }
}

function updateThreeDTilesLoaded(
  control: ThreeDTilesControl,
  id: string,
  metadata: LoadedTilesetMetadata,
): void {
  const state = control.getState();
  const tilesets = state.tilesets.map((tileset) =>
    tileset.id === id
      ? {
          ...tileset,
          altitude: metadata.altitude,
          center: metadata.center,
          error: undefined,
          status: "loaded" as const,
        }
      : tileset,
  );
  const activeTileset =
    tilesets.find((tileset) => tileset.id === state.activeTilesetId) ?? tilesets.at(-1);

  control.setState({
    altitude: activeTileset?.altitude,
    center: activeTileset?.center,
    error: activeTileset?.error,
    status: activeTileset?.status ?? "idle",
    tilesets,
  });
}

function updateThreeDTilesError(control: ThreeDTilesControl, id: string, error: Error): void {
  const state = control.getState();
  const message = error.message || "Unable to load 3D Tiles layer.";
  const tilesets = state.tilesets.map((tileset) =>
    tileset.id === id
      ? {
          ...tileset,
          error: message,
          status: "error" as const,
        }
      : tileset,
  );
  const activeTileset =
    tilesets.find((tileset) => tileset.id === state.activeTilesetId) ?? tilesets.at(-1);

  control.setState({
    error: activeTileset?.error,
    status: activeTileset?.status ?? "idle",
    tilesets,
  });
}

function createThreeDTilesStoreLayer(
  tileset: ThreeDTilesItemState,
  opacity = 1,
  panelCollapsed = true,
): GeoLibreLayer {
  const layerName = tileset.layerName || layerNameFromUrl(tileset.tilesetUrl, tileset.id);
  const beforeId = tileset.beforeId;

  return {
    id: tileset.id,
    name: layerName,
    type: "3d-tiles",
    source: {
      altitudeOffset: tileset.altitudeOffset,
      sourceId: tileset.id,
      type: "3d-tiles",
      url: tileset.tilesetUrl,
      // Non-Google authenticated tilesets still persist their headers. Google
      // Photorealistic 3D Tiles resolves its API key from runtime env instead,
      // so shared projects do not carry the key in plain text.
      requestHeaders: persistedThreeDTilesRequestHeaders(
        tileset.tilesetUrl,
        tileset.requestHeaders,
      ),
    },
    visible: tileset.visible,
    opacity,
    style: { ...DEFAULT_LAYER_STYLE },
    beforeId,
    metadata: {
      altitude: tileset.altitude,
      altitudeOffset: tileset.altitudeOffset,
      beforeId,
      center: tileset.center,
      customLayerType: "3d-tiles",
      error: tileset.error,
      externalNativeLayer: true,
      identifiable: false,
      layerName,
      nativeLayerIds: [tileset.layerId],
      panelCollapsed,
      sourceId: tileset.id,
      sourceKind: THREE_D_TILES_SOURCE_KIND,
      status: tileset.status,
    },
    sourcePath: tileset.tilesetUrl,
  };
}

function createThreeDTilesLayerUpdate(
  existingLayer: GeoLibreLayer,
  layer: GeoLibreLayer,
): Partial<GeoLibreLayer> | null {
  if (existingLayer.metadata.bounds && !layer.metadata.bounds) {
    layer = { ...layer, metadata: { ...layer.metadata, bounds: existingLayer.metadata.bounds } };
  }
  const update: Partial<GeoLibreLayer> = {};
  const name = existingLayer.name || layer.name;

  if (existingLayer.name !== name) update.name = name;
  if (existingLayer.beforeId !== layer.beforeId) update.beforeId = layer.beforeId;
  if (existingLayer.opacity !== layer.opacity) update.opacity = layer.opacity;
  if (existingLayer.visible !== layer.visible) update.visible = layer.visible;
  if (existingLayer.sourcePath !== layer.sourcePath) {
    update.sourcePath = layer.sourcePath;
  }
  if (!recordsEqual(existingLayer.source, layer.source)) {
    update.source = layer.source;
  }
  if (!recordsEqual(existingLayer.metadata, layer.metadata)) {
    update.metadata = layer.metadata;
  }

  return Object.keys(update).length > 0 ? update : null;
}

/**
 * Returns the loaded maplibre-gl-3d-tiles module. Only called on paths that run
 * after {@link withThreeDTilesModule} resolved it.
 *
 * @returns The package module.
 */
function requireThreeDTilesModule(): ThreeDTilesModule {
  if (!threeDTilesModule) {
    throw new Error("maplibre-gl-3d-tiles is used before it was loaded");
  }
  return threeDTilesModule;
}

function patchThreeDTilesControlOnRemove(control: ThreeDTilesControl): void {
  const originalOnRemove = control.onRemove.bind(control);
  control.onRemove = () => {
    originalOnRemove();
    resetThreeDTilesControl(control);
  };
}

function resetThreeDTilesControl(control: ThreeDTilesControl | null): void {
  if (threeDTilesControl !== control) return;

  threeDTilesStoreUnsubscribe?.();
  threeDTilesStoreUnsubscribe = null;
  threeDTilesRuntimeEnvUnsubscribe?.();
  threeDTilesRuntimeEnvUnsubscribe = null;
  threeDTilesLocaleUnsubscribe?.();
  threeDTilesLocaleUnsubscribe = null;
  threeDTilesPanelPinned = false;
  threeDTilesControlMounted = false;
  threeDTilesControl = null;
  activeThreeDTilesApp = null;
  // Clear the suspension counter so a control torn down mid-hydration cannot
  // leave its successor permanently suppressing store sync events.
  threeDTilesStoreSyncSuspended = 0;
}

/** The renderer the panel is currently attached to, `""` when unknown. */
function activeThreeDTilesRenderer(): string {
  return activeThreeDTilesApp?.getMapRenderer?.() ?? "";
}

/**
 * Whether the globe is the active renderer.
 *
 * Cesium draws a 3D Tiles store record itself (`Cesium3DTileset` /
 * `I3SDataProvider` in `cesium-layer-sync`), and the map the control is mounted
 * on there is `CesiumMapFacade`, an object that answers the camera and
 * container parts of the MapLibre API but has no style layers at all, so
 * `getLayer` is missing outright and `addLayer` throws. Every path that would
 * create, query or restore the control's own custom layer therefore has to stay
 * out of the way and let the store record reach the globe (issue #2505).
 */
function isGlobeThreeDTilesRenderer(): boolean {
  // eslint-disable-next-line local/no-renderer-kind-checks -- the globe's facade map has no style layers
  return activeThreeDTilesRenderer() === "cesium";
}

/**
 * Renderers whose 3D Tiles layers live in the store rather than as a custom
 * layer the `maplibre-gl-3d-tiles` control owns: Mapbox and ArcGIS draw them
 * through deck.gl, Cesium through its own tileset primitives.
 */
function isStoreDrivenThreeDTilesRenderer(): boolean {
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  return ["mapbox", "arcgis", "cesium"].includes(activeThreeDTilesRenderer());
}

function isThreeDTilesControlLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "3d-tiles" &&
    layer.metadata.sourceKind === THREE_D_TILES_SOURCE_KIND &&
    layer.metadata.externalNativeLayer === true &&
    !isGooglePhotorealisticTilesetLayerUrl(layer)
  );
}

function hasThreeDTilesTileset(control: ThreeDTilesControl, id: string): boolean {
  return control.getState().tilesets.some((tileset) => tileset.id === id);
}

function hideThreeDTilesControl(control: ThreeDTilesControl | null): void {
  const container = control?.getContainer();
  if (container) container.style.display = "none";
}

function showThreeDTilesControl(control: ThreeDTilesControl | null): void {
  const container = control?.getContainer();
  if (container) container.style.display = "";
  installThreeDTilesPanelHandlers(control);
}

function installThreeDTilesPanelHandlers(control: ThreeDTilesControl | null): void {
  const panel = getThreeDTilesPanel(control);
  if (panel) {
    panel.classList.add("geolibre-3d-tiles-panel");
    applyThreeDTilesHeaderHint(panel);
    installThreeDTilesCloseHandler(control, panel);
    if (control) {
      installGooglePhotorealisticTilesPanelHandlers(control, panel);
      updateDeckTilesPanelList(control);
      installArcgisI3sTilesPanelHandlers(control, panel);
    }
  }
  installThreeDTilesToggleHandler(control);
}

const THREE_D_TILES_HEADER_PLACEHOLDER = "Authorization: Bearer ${TOKEN}";
const THREE_D_TILES_HEADER_HINT =
  "One per line as Name: Value. Use ${NAME} to insert an environment variable from Settings → Environment; the value is not saved with the layer.";

/**
 * Point the Request headers field at `${NAME}` references, so a token lives
 * in Settings → Environment instead of on the layer.
 */
function applyThreeDTilesHeaderHint(panel: HTMLElement): void {
  if (panel.dataset.geolibreHeaderHint === "true") return;
  const headersInput = panel.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Request headers"]',
  );
  if (!headersInput) return;
  panel.dataset.geolibreHeaderHint = "true";
  headersInput.placeholder = THREE_D_TILES_HEADER_PLACEHOLDER;
  const hint = headersInput
    .closest(".three-d-tiles-field")
    ?.querySelector<HTMLElement>(".three-d-tiles-field-hint");
  if (hint) {
    hint.textContent =
      activeThreeDTilesApp?.translate?.("plugin.3d-tiles.headersHint", THREE_D_TILES_HEADER_HINT) ??
      THREE_D_TILES_HEADER_HINT;
  }
}

function addThreeDTilesRuntimeEnvListener(control: ThreeDTilesControl): void {
  if (threeDTilesRuntimeEnvUnsubscribe || typeof window === "undefined") return;

  const handleRuntimeEnvChange = () => {
    applyGooglePhotorealisticTilesPanelDefaults(control);
    rebuildThreeDTilesWithChangedHeaders(control);
    // The resolved API key may have changed, but the persisted layer records
    // (which never carry the key) have not, so the render signature would be
    // unchanged. Force a rebuild so the new key reaches the deck.gl layer.
    lastGoogleTilesLayerSignature = null;
    renderGooglePhotorealisticTilesLayers();
  };

  window.addEventListener("geolibre:runtime-env-change", handleRuntimeEnvChange);
  threeDTilesRuntimeEnvUnsubscribe = () => {
    window.removeEventListener("geolibre:runtime-env-change", handleRuntimeEnvChange);
  };
}

function installGooglePhotorealisticTilesPanelHandlers(
  control: ThreeDTilesControl,
  panel: HTMLElement,
): void {
  if (panel.dataset.geolibreGoogleTilesHandler === "true") return;
  panel.dataset.geolibreGoogleTilesHandler = "true";

  const applyDefaults = () => applyGooglePhotorealisticTilesPanelDefaults(control);
  const deferApplyDefaults = () => window.setTimeout(applyDefaults, 0);
  const urlInput = getThreeDTilesUrlInput(panel);
  urlInput?.addEventListener("input", applyDefaults);
  urlInput?.addEventListener("change", applyDefaults);
  // Once the user edits the Layer name it is theirs, even if they type a
  // sample label back in, so forget the name a sample pick filled in.
  panel
    .querySelector<HTMLInputElement>('input[aria-label="Layer name"]')
    ?.addEventListener("input", () => {
      delete panel.dataset.geolibreSampleLayerName;
    });
  // Intercept the submit on the panel (an ancestor of the form) during the
  // capture phase so this runs before maplibre-gl-3d-tiles' own form-level
  // submit listener. A capture listener on the form target itself would not:
  // per the DOM spec, listeners on the same target fire in registration order
  // regardless of the capture flag, and the library registers its submit
  // listener first (at panel construction, before this lazy install). Capturing
  // on the ancestor also covers both Load-button clicks and Enter submission.
  panel.addEventListener(
    "submit",
    (event) => {
      if (
        !(event.target instanceof HTMLElement) ||
        !event.target.classList.contains("three-d-tiles-form")
      ) {
        return;
      }
      applyDefaults();
      const url = urlInput?.value.trim() ?? "";
      // The globe renders tileset.json, Google Photorealistic and I3S sources
      // natively from the store record, so add it here rather than letting the
      // library build a MapLibre custom layer: `loadTileset` calls `getLayer`
      // and `addLayer` on the Cesium facade and throws before any of its state
      // (and so any store record) exists (issue #2505). A blank URL still falls
      // through to the library's own "Tileset URL is required." error.
      if (url && isGlobeThreeDTilesRenderer()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        addThreeDTilesLayerForGlobe(control, panel, url);
        return;
      }
      if (
        // eslint-disable-next-line local/no-renderer-kind-checks -- the ArcGIS deck bridge has no Google or I3S tiles
        activeThreeDTilesRenderer() === "arcgis" &&
        isArcgisViewUnsupportedTilesetUrl(url)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        setThreeDTilesPanelError(
          panel,
          "plugin.3d-tiles.arcgisSourceUnsupported",
          "Use a 3D Tiles tileset.json URL in this ArcGIS view. Google Photorealistic and I3S tiles require another renderer.",
        );
        return;
      }
      // A blank URL falls through to the library's own submit handler so its
      // "Tileset URL is required." error is shown, on Mapbox as on MapLibre.
      if (
        url &&
        activeThreeDTilesApp &&
        // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
        ["mapbox", "arcgis"].includes(activeThreeDTilesRenderer()) &&
        !isGooglePhotorealisticTilesetUrl(url) &&
        !isArcgisI3sSceneLayerUrl(url)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const tileset = threeDTilesItemStateFromPanel(control, panel, url, "loading");
        const id = tileset.id;
        const layer = createThreeDTilesStoreLayer(tileset, control.getState().opacity);
        useAppStore.getState().addLayer(layer);
        const flyTo =
          panel.querySelector<HTMLInputElement>('input[aria-label="Fly to tileset after load"]')
            ?.checked ?? true;
        void restoreMapboxTiles(activeThreeDTilesApp, flyTo ? id : undefined).catch(console.error);
        control.collapse();
        return;
      }
      const panelHeaders = parseThreeDTilesRequestHeaders(
        panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="Request headers"]')?.value ??
          "",
      );
      const nativeTileset =
        url && !isGooglePhotorealisticTilesetUrl(url) && !isArcgisI3sSceneLayerUrl(url);
      // The library's own loader sends headers to the URL as given, plaintext
      // included; keep credentials to HTTPS (or localhost).
      if (
        nativeTileset &&
        panelHeaders &&
        Object.keys(panelHeaders).length > 0 &&
        !allowsCredentialHeaders(url)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        setThreeDTilesPanelError(
          panel,
          "plugin.3d-tiles.insecureHeaders",
          THREE_D_TILES_INSECURE_HEADERS,
        );
        return;
      }
      // The library's own `loadTileset` would send `${NAME}` literally and
      // keep it in its state, so a templated header is loaded here instead:
      // the store record and control state hold the template, only the
      // ThreeDTilesLayer gets the resolved values.
      if (nativeTileset && hasHeaderReferences(panelHeaders)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const tileset = threeDTilesItemStateFromPanel(control, panel, url, "loading");
        const layer = createThreeDTilesStoreLayer(tileset, control.getState().opacity);
        const flyToOnLoad =
          panel.querySelector<HTMLInputElement>('input[aria-label="Fly to tileset after load"]')
            ?.checked ?? true;
        runWithThreeDTilesStoreSyncSuspended(() => {
          useAppStore.getState().addLayer(layer);
          restoreThreeDTilesMapLayer(control, layer, url, flyToOnLoad);
        });
        control.collapse();
        return;
      }
      if (!isGooglePhotorealisticTilesetUrl(url)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void addGooglePhotorealisticTilesFromPanel(control, panel);
    },
    { capture: true },
  );
  panel.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const option = target.closest<HTMLButtonElement>(".three-d-tiles-sample-option");
    if (!option) return;
    // The library's own option handler (on the option itself, so it ran
    // first) only fills the URL and altitude; name the layer after the sample
    // too, unless the user typed a name of their own (#3258).
    const layerNameInput = panel.querySelector<HTMLInputElement>('input[aria-label="Layer name"]');
    if (layerNameInput) {
      const currentName = layerNameInput.value;
      const nextName = threeDTilesSampleLayerName(
        currentName,
        option.textContent ?? "",
        panel.dataset.geolibreSampleLayerName,
      );
      layerNameInput.value = nextName;
      // Remember only a name this pick filled in, so the next pick can tell it
      // apart from one the user typed (even one that matches a sample label).
      if (nextName !== currentName) panel.dataset.geolibreSampleLayerName = nextName;
    }
    // Run the URL defaults for every pick, not only the Google one: the
    // library sets the URL without an input event, so switching from the
    // Google sample to another would otherwise keep its masked
    // X-GOOG-API-KEY header.
    deferApplyDefaults();
  });

  applyDefaults();
}

/**
 * The Layer name to show after a sample tileset is picked. A blank name, the
 * "3D Tiles" default, or the name the previous sample pick filled in is
 * replaced by the picked sample's label, so switching samples renames the
 * layer; any other name is one the user typed and is kept.
 *
 * @param currentName - The Layer name field's current value.
 * @param sampleLabel - The label of the sample that was just picked.
 * @param lastSampleName - The name the previous sample pick filled in, if any.
 * @returns The Layer name to put in the field.
 */
export function threeDTilesSampleLayerName(
  currentName: string,
  sampleLabel: string,
  lastSampleName?: string,
): string {
  const label = sampleLabel.trim();
  if (!label) return currentName;
  const current = currentName.trim();
  const replaceable =
    !current || current === "3D Tiles" || (!!lastSampleName && current === lastSampleName.trim());
  return replaceable ? label : currentName;
}

/**
 * One tileset entry built from what the user typed in the panel, for the
 * renderers that add the store record themselves instead of letting the
 * library's `loadTileset` do it.
 *
 * @param control - The panel's control, read for the opacity slider.
 * @param panel - The panel DOM holding the form fields.
 * @param url - The tileset URL, already trimmed and known non-empty.
 * @param status - The status to record on the new entry.
 * @param defaultName - Name to use when the Layer name field is blank.
 * @returns The tileset entry, with a fresh id.
 */
function threeDTilesItemStateFromPanel(
  control: ThreeDTilesControl,
  panel: HTMLElement,
  url: string,
  status: ThreeDTilesItemState["status"],
  defaultName = "3D Tiles",
): ThreeDTilesItemState {
  const id = `tiles-${crypto.randomUUID()}`;
  return {
    id,
    layerId: `${id}-tiles`,
    tilesetUrl: url,
    layerName:
      panel.querySelector<HTMLInputElement>('input[aria-label="Layer name"]')?.value.trim() ||
      defaultName,
    altitudeOffset: numberInputValue(
      panel.querySelector<HTMLInputElement>('input[aria-label="Altitude offset"]')?.value,
      0,
    ),
    opacity: control.getState().opacity,
    visible:
      panel.querySelector<HTMLInputElement>('input[aria-label="Visible on load"]')?.checked ?? true,
    requestHeaders: parseThreeDTilesRequestHeaders(
      panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="Request headers"]')?.value ??
        "",
    ),
    status,
  };
}

/**
 * Shows a message in the panel's own status line, the way the library does for
 * its load errors.
 *
 * @param panel - The panel DOM.
 * @param key - Translation key for the message.
 * @param message - English fallback, used when no catalog entry is found.
 */
function setThreeDTilesPanelError(panel: HTMLElement, key: string, message: string): void {
  const status = panel.querySelector<HTMLElement>(".three-d-tiles-status");
  if (!status) return;
  status.dataset.status = "error";
  status.textContent = activeThreeDTilesApp?.translate?.(key, message) ?? message;
}

/**
 * The name to give a tileset whose Layer name field was left blank, matching
 * what each flavour's own panel path would have named it.
 *
 * @param url - The tileset URL.
 * @returns The default display name.
 */
function threeDTilesDefaultLayerName(url: string): string {
  if (isArcgisI3sSceneLayerUrl(url))
    return arcgisI3sSceneLayerName(url) || layerNameFromUrl(url, "ArcGIS I3S Scene Layer");
  if (isGooglePhotorealisticTilesetUrl(url)) return GOOGLE_PHOTOREALISTIC_TILES_LABEL;
  return "3D Tiles";
}

/**
 * The store record the globe should draw for a tileset added from the panel
 * (issue #2505).
 *
 * The globe loads all three flavours natively, but each has to keep its own
 * `sourceKind`: `cesium-layer-sync` routes a scene service to
 * `I3SDataProvider` on `arcgis-i3s` alone, and the two 2D restore paths find a
 * Google tileset by its Google kind, so a record filed under the generic kind
 * would fail to render here or be skipped after a switch to a 2D renderer.
 *
 * @param tileset - The panel's fields, already read into a tileset entry.
 * @returns The store layer for that URL's flavour.
 */
export function createThreeDTilesGlobeStoreLayer(tileset: ThreeDTilesItemState): GeoLibreLayer {
  const url = tileset.tilesetUrl;
  if (isArcgisI3sSceneLayerUrl(url)) {
    return createArcgisI3sStoreLayer({
      url,
      name: tileset.layerName,
      opacity: tileset.opacity,
      visible: tileset.visible,
    });
  }
  if (isGooglePhotorealisticTilesetUrl(url)) {
    return createGooglePhotorealisticStoreLayer({
      name: tileset.layerName,
      altitudeOffset: tileset.altitudeOffset,
      opacity: tileset.opacity,
      visible: tileset.visible,
      requestHeaders: tileset.requestHeaders,
    });
  }
  return createThreeDTilesStoreLayer(tileset, tileset.opacity);
}

/**
 * Adds a tileset to the store for the globe to draw (issue #2505).
 *
 * Cesium owns the tileset from here: `cesium-layer-sync` creates the
 * `Cesium3DTileset` (or `I3SDataProvider`) for the record, applies the altitude
 * offset and resolves the same request headers the 2D path resolves, and
 * reports a load failure through the engine's readiness channel rather than
 * back onto the record, so the entry is recorded as loaded rather than left
 * reading "loading" forever. The panel's "Fly to tileset after load" asks the
 * engine to frame the layer (`fitLayer`), which the globe defers until the
 * tileset has loaded and its extent is known; without it, a tileset added
 * from the world view loaded out of sight and looked as if it had not drawn.
 *
 * @param control - The panel's control, collapsed once the layer is added.
 * @param panel - The panel DOM holding the form fields.
 * @param url - The tileset URL, already trimmed and known non-empty.
 */
function addThreeDTilesLayerForGlobe(
  control: ThreeDTilesControl,
  panel: HTMLElement,
  url: string,
): void {
  // Google's tiles authenticate with a Maps API key, and the globe can only
  // read it from runtime env: the key is deliberately stripped from the record,
  // and the per-layer key the deck.gl path keeps in memory for a manually typed
  // one is not reachable from `cesium-layer-sync`. Say so instead of adding a
  // layer whose every tile request would 401.
  if (isGooglePhotorealisticTilesetUrl(url) && !getGoogleMapsApiKey()) {
    setThreeDTilesPanelError(
      panel,
      "plugin.3d-tiles.globeGoogleKeyRequired",
      "Google Photorealistic 3D Tiles need a Google Maps API key in Settings to load on the globe.",
    );
    return;
  }

  const tileset = threeDTilesItemStateFromPanel(
    control,
    panel,
    url,
    "loaded",
    threeDTilesDefaultLayerName(url),
  );
  const layer = createThreeDTilesGlobeStoreLayer(tileset);
  useAppStore.getState().addLayer(layer);
  probeArcgisI3sLayers();
  // The checkbox is on by default, so a panel without it flies, as in 2D.
  const flyTo =
    panel.querySelector<HTMLInputElement>('input[aria-label="Fly to tileset after load"]')
      ?.checked ?? true;
  if (flyTo) activeThreeDTilesApp?.fitLayer?.(layer.id);
  control.collapse();
}

/**
 * Adds a 3D Tiles `tileset.json` by URL, without the panel: the `?data=` deep
 * link's entry point. Each renderer takes the path its own panel submit takes:
 * the globe draws the store record natively, Mapbox and the ArcGIS view replay
 * it through the deck.gl bridge, and MapLibre gets the control's custom layer.
 *
 * Google Photorealistic and I3S URLs are refused: they need an API key or a
 * scene-layer probe that only the panel collects.
 *
 * @param app - The GeoLibre app API.
 * @param url - The tileset URL.
 * @param options - The layer name, and whether to frame the tileset once it loads.
 * @returns The id of the store layer that was added.
 * @throws When the URL is a Google or I3S source, or the control cannot mount.
 */
export async function addThreeDTilesLayerFromUrl(
  app: GeoLibreAppAPI,
  url: string,
  options: { name?: string; flyTo?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const translate = createPluginTranslator(app, "3d-tiles");
  if (isGooglePhotorealisticTilesetUrl(url) || isArcgisI3sSceneLayerUrl(url)) {
    throw new Error(
      translate(
        "usePanel",
        "Open Google Photorealistic and I3S tiles from the Add 3D Tiles panel.",
      ),
    );
  }
  const flyTo = options.flyTo ?? true;
  let bounds: [number, number, number, number] | null = null;
  if (!flyTo) {
    try {
      bounds = await (
        await import("./three-d-tiles-bounds")
      ).loadThreeDTilesBounds(url, options.signal, translate);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Error(
        translate("extentUnavailable", "The 3D Tiles extent could not be read for batch framing."),
        { cause: error },
      );
    }
  }
  const id = `tiles-${crypto.randomUUID()}`;
  const tileset: ThreeDTilesItemState = {
    id,
    layerId: `${id}-tiles`,
    tilesetUrl: url,
    layerName: options.name?.trim() || layerNameFromUrl(url, "3D Tiles"),
    altitudeOffset: 0,
    opacity: 1,
    visible: true,
    status: "loading",
  };
  const renderer = app.getMapRenderer?.() ?? "";
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  if (renderer === "cesium") {
    const layer = createThreeDTilesGlobeStoreLayer({ ...tileset, status: "loaded" });
    if (bounds) layer.metadata.bounds = bounds;
    useAppStore.getState().addLayer(layer);
    if (flyTo) app.fitLayer?.(layer.id);
    return layer.id;
  }
  const layer = createThreeDTilesStoreLayer(tileset);
  if (bounds) layer.metadata.bounds = bounds;
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  if (renderer === "mapbox" || renderer === "arcgis") {
    activeThreeDTilesApp = app;
    useAppStore.getState().addLayer(layer);
    try {
      await restoreMapboxTiles(app, flyTo ? id : undefined);
    } catch (error) {
      useAppStore.getState().removeLayer(layer.id);
      throw error;
    }
    return id;
  }
  await loadThreeDTilesModule();
  const control = runWithThreeDTilesStoreSyncSuspended(() => ensureThreeDTilesControl(app));
  if (!control)
    throw new Error(
      translate("controlUnavailable", "The 3D Tiles control could not be added to the map."),
    );
  const map = control.getMap();
  if (!map)
    throw new Error(
      translate("controlUnavailable", "The 3D Tiles control could not be added to the map."),
    );
  if (!map.isStyleLoaded()) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        map.off("idle", ready);
        options.signal?.removeEventListener("abort", aborted);
      };
      const ready = () => {
        cleanup();
        resolve();
      };
      const aborted = () => {
        cleanup();
        reject(new DOMException("3D Tiles loading was aborted.", "AbortError"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            translate("styleTimeout", "The map style did not finish loading for 3D Tiles."),
          ),
        );
      }, 30_000);
      map.once("idle", ready);
      options.signal?.addEventListener("abort", aborted, { once: true });
      if (options.signal?.aborted) aborted();
    });
  }
  if (options.signal?.aborted)
    throw new DOMException("3D Tiles loading was aborted.", "AbortError");
  runWithThreeDTilesStoreSyncSuspended(() => {
    showThreeDTilesControl(control);
    control.collapse();
    useAppStore.getState().addLayer(layer);
    try {
      if (!restoreThreeDTilesMapLayer(control, layer, url, flyTo)) {
        throw new Error(
          translate("controlUnavailable", "The 3D Tiles control could not be added to the map."),
        );
      }
    } catch (error) {
      control.removeTileset(id);
      useAppStore.getState().removeLayer(id);
      throw error;
    }
  });
  return id;
}

function applyGooglePhotorealisticTilesPanelDefaults(control: ThreeDTilesControl): void {
  const panel = getThreeDTilesPanel(control);
  if (!panel) return;

  const urlInput = getThreeDTilesUrlInput(panel);
  if (!urlInput || !isGooglePhotorealisticTilesetUrl(urlInput.value)) {
    // Switched away from the Google tileset: drop the masked X-GOOG-API-KEY the
    // Google flow injected so the native 3D Tiles submit path does not send or
    // persist a bogus custom header (which would cause avoidable CORS/preflight
    // failures on the non-Google source).
    const headersInput = panel.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Request headers"]',
    );
    if (headersInput) {
      const rawHeaders = parseThreeDTilesRequestHeaders(headersInput.value);
      // Keep a typed key in panel memory (never in the field) so switching to
      // another sample and back to Google does not make the user re-enter it.
      rememberGoogleMapsApiKeyFromHeaders(panel, rawHeaders);
      headersInput.value = serializeThreeDTilesRequestHeaders(
        stripGoogleMapsApiKeyHeader(rawHeaders),
      );
      headersInput.placeholder = THREE_D_TILES_HEADER_PLACEHOLDER;
    }
    panel.dataset.geolibreGoogleMapsApiKeyVisible = "false";
    // Re-arm the one-shot altitude default so it applies again if the user
    // returns to a Google URL.
    delete panel.dataset.geolibreGoogleAltitudeApplied;
    setGooglePhotorealisticHeadersToggleVisible(panel, false);
    return;
  }

  const layerNameInput = panel.querySelector<HTMLInputElement>('input[aria-label="Layer name"]');
  if (
    layerNameInput &&
    (!layerNameInput.value.trim() ||
      layerNameInput.value.trim() === "3D Tiles" ||
      layerNameInput.value.trim() === layerNameFromUrl(GOOGLE_PHOTOREALISTIC_TILES_URL, "3D Tiles"))
  ) {
    layerNameInput.value = GOOGLE_PHOTOREALISTIC_TILES_LABEL;
    // An auto-filled name, so a later sample pick may replace it.
    panel.dataset.geolibreSampleLayerName = GOOGLE_PHOTOREALISTIC_TILES_LABEL;
  }

  const altitudeInput = panel.querySelector<HTMLInputElement>(
    'input[aria-label="Altitude offset"]',
  );
  // Google photorealistic tiles are anchored to the WGS84 ellipsoid, so the
  // native control's -300 default offset is wrong for them. Apply a 0 default
  // once, the first time the URL becomes a Google tileset, then leave the field
  // alone. This defaults pass runs on every URL input/change, so overwriting
  // unconditionally would silently reset a value the user deliberately typed
  // (including -300, which is indistinguishable from the native default).
  if (
    altitudeInput &&
    panel.dataset.geolibreGoogleAltitudeApplied !== "true" &&
    (!altitudeInput.value.trim() || Number(altitudeInput.value) === -300)
  ) {
    altitudeInput.value = "0";
    panel.dataset.geolibreGoogleAltitudeApplied = "true";
  }

  const headersInput = panel.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Request headers"]',
  );
  if (!headersInput) return;

  headersInput.placeholder = `${GOOGLE_MAPS_API_KEY_HEADER}: <your Google Maps API key>`;
  const rawHeaders = parseThreeDTilesRequestHeaders(headersInput.value);
  const panelApiKey = rememberGoogleMapsApiKeyFromHeaders(panel, rawHeaders);
  const headers = resolveThreeDTilesRequestHeaders(
    GOOGLE_PHOTOREALISTIC_TILES_URL,
    rawHeaders,
    panelApiKey,
  );
  installGooglePhotorealisticHeadersToggle(panel, headersInput);
  headersInput.value = serializeGooglePhotorealisticPanelRequestHeaders(
    headers,
    panel.dataset.geolibreGoogleMapsApiKeyVisible === "true",
  );
  setGooglePhotorealisticHeadersToggleVisible(
    panel,
    Boolean(headers?.[GOOGLE_MAPS_API_KEY_HEADER]),
  );
}

function getThreeDTilesUrlInput(panel: HTMLElement): HTMLInputElement | null {
  return panel.querySelector<HTMLInputElement>('input[aria-label="Tileset URL"]');
}

function installGooglePhotorealisticHeadersToggle(
  panel: HTMLElement,
  headersInput: HTMLTextAreaElement,
): void {
  if (panel.querySelector(".geolibre-google-tiles-key-toggle")) return;

  panel.dataset.geolibreGoogleMapsApiKeyVisible = "false";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "geolibre-google-tiles-key-toggle three-d-tiles-small-button";
  toggle.setAttribute("aria-pressed", "false");
  updateGooglePhotorealisticHeadersToggle(toggle, false);
  toggle.hidden = true;

  toggle.addEventListener("click", () => {
    const visible = panel.dataset.geolibreGoogleMapsApiKeyVisible !== "true";
    panel.dataset.geolibreGoogleMapsApiKeyVisible = visible ? "true" : "false";
    updateGooglePhotorealisticHeadersToggle(toggle, visible);

    const rawHeaders = parseThreeDTilesRequestHeaders(headersInput.value);
    const panelApiKey = rememberGoogleMapsApiKeyFromHeaders(panel, rawHeaders);
    const headers = resolveThreeDTilesRequestHeaders(
      GOOGLE_PHOTOREALISTIC_TILES_URL,
      rawHeaders,
      panelApiKey,
    );
    headersInput.value = serializeGooglePhotorealisticPanelRequestHeaders(headers, visible);
  });

  headersInput.closest(".three-d-tiles-field")?.insertAdjacentElement("afterend", toggle) ??
    headersInput.insertAdjacentElement("afterend", toggle);
}

function setGooglePhotorealisticHeadersToggleVisible(panel: HTMLElement, visible: boolean): void {
  const toggle = panel.querySelector<HTMLButtonElement>(".geolibre-google-tiles-key-toggle");
  if (toggle) toggle.hidden = !visible;
}

/** Labels a layer row's visibility checkbox from its `data-geolibre-toggle-name`. */
function labelThreeDTilesVisibilityToggle(input: HTMLInputElement): void {
  input.setAttribute(
    "aria-label",
    tr("toggleLayerAria", "Toggle {{name}}", { name: input.dataset.geolibreToggleName ?? "" }),
  );
}

/**
 * Re-applies the text GeoLibre adds to the 3D Tiles panel (the API-key toggle
 * and the layer rows' visibility checkboxes) after the app language changes.
 * The rest of the panel is the upstream control's own DOM.
 */
function relabelThreeDTilesPanel(): void {
  if (typeof document === "undefined") return;
  for (const toggle of document.querySelectorAll<HTMLButtonElement>(
    ".geolibre-google-tiles-key-toggle",
  )) {
    const panel = toggle.closest<HTMLElement>("[data-geolibre-google-maps-api-key-visible]");
    updateGooglePhotorealisticHeadersToggle(
      toggle,
      panel?.dataset.geolibreGoogleMapsApiKeyVisible === "true",
    );
  }
  for (const input of document.querySelectorAll<HTMLInputElement>(
    "input[data-geolibre-toggle-name]",
  )) {
    labelThreeDTilesVisibilityToggle(input);
  }
}

function updateGooglePhotorealisticHeadersToggle(
  toggle: HTMLButtonElement,
  visible: boolean,
): void {
  toggle.textContent = visible ? tr("hideKey", "Hide key") : tr("showKey", "Show key");
  toggle.setAttribute(
    "aria-label",
    visible
      ? tr("hideKeyAria", "Hide Google Maps API key")
      : tr("showKeyAria", "Show Google Maps API key"),
  );
  toggle.setAttribute("aria-pressed", visible ? "true" : "false");
}

async function addGooglePhotorealisticTilesFromPanel(
  control: ThreeDTilesControl,
  panel: HTMLElement,
): Promise<void> {
  const app = activeThreeDTilesApp;
  if (!app) return;

  // The submitted URL is only used to detect that this is the Google tileset;
  // the layer always loads the canonical root URL and takes its key from the
  // env / X-GOOG-API-KEY header. Warn if the user embedded a `key=` query
  // parameter (as Google's docs often show), which is silently ignored here.
  const submittedUrl = getThreeDTilesUrlInput(panel)?.value.trim();
  if (submittedUrl && urlHasKeyQueryParam(submittedUrl)) {
    console.warn(
      "[GeoLibre] Ignoring the `key` query parameter in the Google Photorealistic 3D Tiles URL; the API key is taken from VITE_GOOGLE_MAPS_API_KEY (or the X-GOOG-API-KEY request header) instead.",
    );
  }

  const name =
    panel.querySelector<HTMLInputElement>('input[aria-label="Layer name"]')?.value.trim() ||
    GOOGLE_PHOTOREALISTIC_TILES_LABEL;
  const rawHeaders = parseThreeDTilesRequestHeaders(
    panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="Request headers"]')?.value ?? "",
  );
  const manualGoogleMapsApiKey = rememberGoogleMapsApiKeyFromHeaders(panel, rawHeaders);
  const headers = resolveThreeDTilesRequestHeaders(
    GOOGLE_PHOTOREALISTIC_TILES_URL,
    rawHeaders,
    manualGoogleMapsApiKey,
  );
  const flyToOnLoad =
    panel.querySelector<HTMLInputElement>('input[aria-label="Fly to tileset after load"]')
      ?.checked ?? true;
  const visible =
    panel.querySelector<HTMLInputElement>('input[aria-label="Visible on load"]')?.checked ?? true;
  const opacity = numberValue(control.getState().opacity, 1);
  const altitudeOffset = numberInputValue(
    panel.querySelector<HTMLInputElement>('input[aria-label="Altitude offset"]')?.value,
    numberValue(control.getState().altitudeOffset, 0),
  );

  addGooglePhotorealisticTilesLayer(app, {
    name,
    altitudeOffset,
    opacity,
    visible,
    requestHeaders: headers,
    googleMapsApiKey: manualGoogleMapsApiKey,
    flyTo: flyToOnLoad,
    map: control.getMap(),
  });
  control.collapse();
  updateDeckTilesPanelList(control);
}

/**
 * Intercept the 3D Tiles panel submit for ArcGIS I3S Scene Layer URLs and route
 * them to the deck.gl I3S overlay, since maplibre-gl-3d-tiles' three.js renderer
 * only handles OGC 3D Tiles. Mirrors the Google Photorealistic interception.
 */
function installArcgisI3sTilesPanelHandlers(control: ThreeDTilesControl, panel: HTMLElement): void {
  if (panel.dataset.geolibreI3sTilesHandler === "true") return;
  panel.dataset.geolibreI3sTilesHandler = "true";

  const urlInput = getThreeDTilesUrlInput(panel);
  // Capture on the panel (an ancestor of the form) so this runs before
  // maplibre-gl-3d-tiles' own submit listener — see the Google handler above.
  panel.addEventListener(
    "submit",
    (event) => {
      if (
        !(event.target instanceof HTMLElement) ||
        !event.target.classList.contains("three-d-tiles-form")
      ) {
        return;
      }
      if (!isArcgisI3sSceneLayerUrl(urlInput?.value ?? "")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      addArcgisI3sTilesFromPanel(control, panel);
    },
    { capture: true },
  );
}

function addArcgisI3sTilesFromPanel(control: ThreeDTilesControl, panel: HTMLElement): void {
  const app = activeThreeDTilesApp;
  if (!app) {
    console.warn("[GeoLibre] ArcGIS I3S submit ignored: no active 3D Tiles app");
    return;
  }
  const url = getThreeDTilesUrlInput(panel)?.value.trim();
  if (!url) {
    console.warn("[GeoLibre] ArcGIS I3S submit ignored: empty URL");
    return;
  }

  const name =
    panel.querySelector<HTMLInputElement>('input[aria-label="Layer name"]')?.value.trim() ||
    arcgisI3sSceneLayerName(url) ||
    layerNameFromUrl(url, "ArcGIS I3S Scene Layer");
  const flyTo =
    panel.querySelector<HTMLInputElement>('input[aria-label="Fly to tileset after load"]')
      ?.checked ?? true;
  const visible =
    panel.querySelector<HTMLInputElement>('input[aria-label="Visible on load"]')?.checked ?? true;
  const opacity = numberValue(control.getState().opacity, 1);

  addArcgisI3sTilesLayer(app, { url, name, opacity, visible, flyTo });
  control.collapse();
}

function restoreGooglePhotorealisticTilesLayers(app: GeoLibreAppAPI): void {
  if (useAppStore.getState().layers.some(isGooglePhotorealisticTilesLayer)) {
    void ensureGooglePhotorealisticTilesOverlay(app);
  }
}

/**
 * The store record for a Google Photorealistic 3D Tiles layer.
 *
 * Split from {@link addGooglePhotorealisticTilesLayer} so the globe, which
 * loads the tileset itself and needs no deck.gl overlay, records the same
 * shape. The `sourceKind` matters beyond the render in progress: it is what
 * `isGooglePhotorealisticTilesLayer` looks for, so a Google tileset filed as a
 * plain `3d-tiles-url` record would be skipped by both restore paths if the
 * user later switched to a 2D renderer (issue #2505).
 *
 * @param options Display name, altitude offset, opacity, visibility, headers.
 * @returns The store layer, with a fresh id.
 */
function createGooglePhotorealisticStoreLayer(options: {
  name: string;
  altitudeOffset: number;
  opacity: number;
  visible: boolean;
  requestHeaders?: Record<string, string>;
}): GeoLibreLayer {
  const id = `${GOOGLE_PHOTOREALISTIC_LAYER_ID_PREFIX}-${crypto.randomUUID()}`;
  const deckLayerId = `${id}-deck`;

  return {
    id,
    name: options.name,
    type: "3d-tiles",
    source: {
      sourceId: id,
      type: GOOGLE_PHOTOREALISTIC_SOURCE_KIND,
      url: GOOGLE_PHOTOREALISTIC_TILES_URL,
      altitudeOffset: options.altitudeOffset,
      // Keep non-Google custom headers, but never persist the API key header.
      requestHeaders: persistedThreeDTilesRequestHeaders(
        GOOGLE_PHOTOREALISTIC_TILES_URL,
        options.requestHeaders,
      ),
    },
    visible: options.visible,
    opacity: options.opacity,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      customLayerType: GOOGLE_PHOTOREALISTIC_SOURCE_KIND,
      externalDeckLayer: true,
      externalNativeLayer: true,
      identifiable: false,
      nativeLayerIds: [deckLayerId],
      sourceId: id,
      sourceKind: GOOGLE_PHOTOREALISTIC_SOURCE_KIND,
      bounds: [-180, -85, 180, 85],
      altitudeOffset: options.altitudeOffset,
    },
    sourcePath: GOOGLE_PHOTOREALISTIC_TILES_URL,
  };
}

function addGooglePhotorealisticTilesLayer(
  app: GeoLibreAppAPI,
  options: {
    name: string;
    altitudeOffset: number;
    opacity: number;
    visible: boolean;
    requestHeaders?: Record<string, string>;
    googleMapsApiKey?: string;
    flyTo: boolean;
    map?: ReturnType<ThreeDTilesControl["getMap"]>;
  },
): string {
  const layer = createGooglePhotorealisticStoreLayer(options);
  const id = layer.id;
  if (options.googleMapsApiKey) {
    googleTilesApiKeysByLayerId.set(id, options.googleMapsApiKey);
  }

  useAppStore.getState().addLayer(layer);

  void ensureGooglePhotorealisticTilesOverlay(app);
  if (options.flyTo) flyToGooglePhotorealisticTiles(app, options.map);
  return id;
}

function updateDeckTilesPanelList(control: ThreeDTilesControl | null): void {
  const panel = getThreeDTilesPanel(control);
  if (!panel) return;

  const nativeTilesetCount = control?.getState().tilesets.length ?? 0;
  const googleLayers = useAppStore
    .getState()
    .layers.filter(
      (layer) =>
        isGooglePhotorealisticTilesLayer(layer) ||
        (isStoreDrivenThreeDTilesRenderer() && isMapboxTilesLayer(layer)),
    );
  const nativeStatus = panel.querySelector<HTMLElement>(".three-d-tiles-status");
  if (nativeStatus) {
    nativeStatus.hidden = nativeTilesetCount === 0 && googleLayers.length > 0;
  }

  const googleList = ensureDeckTilesPanelList(panel);
  googleList.hidden = googleLayers.length === 0;

  // Only rebuild the DOM when the SET of Google layers changes. This runs on
  // every store mutation anywhere in the app, and an unconditional
  // replaceChildren() would detach and recreate the per-layer opacity <input>
  // mid-drag (dropping pointer capture and truncating the gesture). The slider
  // and visibility checkbox already reflect their own live state, and the map
  // is updated by renderGooglePhotorealisticTilesLayers, so skipping the
  // rebuild when the ids are unchanged is safe.
  // The fly target is part of the signature, not just the id: a tileset on the
  // 2D renderers learns its centre when it finishes loading, and the row has to
  // be rebuilt then so its Fly control appears.
  const idSignature = googleLayers
    .map((layer) => `${layer.id}:${hasThreeDTilesFlyTarget(layer) ? 1 : 0}`)
    .join("|");
  if (googleList.dataset.geolibreGoogleListIds === idSignature) {
    for (const layer of googleLayers) {
      const item = Array.from(googleList.children).find(
        (child) => (child as HTMLElement).dataset.layerId === layer.id,
      );
      const status = item?.querySelector<HTMLElement>(".three-d-tiles-list-status");
      if (status) {
        status.textContent = String(layer.metadata.error ?? layer.metadata.status ?? "loaded");
        status.dataset.status = String(layer.metadata.status ?? "loaded");
      }
      const visible = item?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (visible) visible.checked = layer.visible;
      const opacity = item?.querySelector<HTMLInputElement>('input[type="range"]');
      if (opacity) opacity.value = String(layer.opacity);
    }
    return;
  }
  googleList.dataset.geolibreGoogleListIds = idSignature;

  googleList.replaceChildren();
  if (googleLayers.length === 0) return;

  for (const layer of googleLayers) {
    googleList.appendChild(createDeckTilesPanelListItem(layer));
  }
}

function ensureDeckTilesPanelList(panel: HTMLElement): HTMLElement {
  const existing = panel.querySelector<HTMLElement>(".geolibre-google-tiles-list");
  if (existing) return existing;

  const googleList = document.createElement("div");
  googleList.className = "geolibre-google-tiles-list three-d-tiles-list";
  googleList.hidden = true;

  const nativeList = panel.querySelector<HTMLElement>(".three-d-tiles-list");
  if (nativeList) {
    nativeList.insertAdjacentElement("afterend", googleList);
  } else {
    panel.appendChild(googleList);
  }

  return googleList;
}

/**
 * Whether this list entry has somewhere to fly to.
 *
 * The Google tiles always do (a fixed initial view). A tileset entry flies to
 * the centre recorded when it loaded, which the 2D renderers write onto the
 * record and the globe never does: Cesium owns the tileset there and reports no
 * centre back, so the control offers no Fly button rather than one that would
 * do nothing (issue #2505).
 *
 * @param layer - The store layer behind the list entry.
 * @returns True when a Fly control would move the camera.
 */
function hasThreeDTilesFlyTarget(layer: GeoLibreLayer): boolean {
  if (!isMapboxTilesLayer(layer)) return true;
  return Array.isArray(
    useAppStore.getState().layers.find(({ id }) => id === layer.id)?.metadata.center,
  );
}

function createDeckTilesPanelListItem(layer: GeoLibreLayer): HTMLElement {
  const item = document.createElement("div");
  item.className = "geolibre-google-tiles-list-item three-d-tiles-list-item active";
  item.dataset.layerId = layer.id;

  const meta = document.createElement("div");
  meta.className = "three-d-tiles-list-meta";

  const title = document.createElement("button");
  title.className = "three-d-tiles-list-title";
  title.type = "button";
  title.textContent = layer.name || GOOGLE_PHOTOREALISTIC_TILES_LABEL;
  const flyToLayer = () => {
    if (isMapboxTilesLayer(layer)) {
      const current = useAppStore.getState().layers.find(({ id }) => id === layer.id);
      const center = current?.metadata.center;
      if (Array.isArray(center) && activeThreeDTilesApp)
        flyToDeckTilesLocation(
          activeThreeDTilesApp,
          [Number(center[0]), Number(center[1])],
          Number(current?.metadata.zoom ?? 16),
        );
    } else if (googleTilesApp) flyToGooglePhotorealisticTiles(googleTilesApp);
  };
  const canFly = hasThreeDTilesFlyTarget(layer);
  if (canFly) title.addEventListener("click", flyToLayer);
  else title.disabled = true;

  const url = document.createElement("span");
  url.className = "three-d-tiles-list-url";
  url.textContent = String(layer.source.url ?? GOOGLE_PHOTOREALISTIC_TILES_URL);

  const status = document.createElement("span");
  status.className = "three-d-tiles-list-status";
  status.dataset.status = String(layer.metadata.status ?? "loaded");
  status.textContent = String(layer.metadata.error ?? layer.metadata.status ?? "loaded");

  meta.appendChild(title);
  meta.appendChild(url);
  meta.appendChild(status);

  const actions = document.createElement("div");
  actions.className = "three-d-tiles-list-actions";

  const visible = document.createElement("input");
  visible.type = "checkbox";
  visible.checked = layer.visible;
  visible.dataset.geolibreToggleName = layer.name || GOOGLE_PHOTOREALISTIC_TILES_LABEL;
  labelThreeDTilesVisibilityToggle(visible);
  visible.addEventListener("change", () => {
    useAppStore.getState().updateLayer(layer.id, { visible: visible.checked });
  });

  const opacity = document.createElement("input");
  opacity.className = "three-d-tiles-opacity";
  opacity.type = "range";
  opacity.min = "0";
  opacity.max = "1";
  opacity.step = "0.05";
  opacity.value = String(layer.opacity);
  opacity.setAttribute(
    "aria-label",
    `Opacity for ${layer.name || GOOGLE_PHOTOREALISTIC_TILES_LABEL}`,
  );
  opacity.addEventListener("input", () => {
    const nextOpacity = Number(opacity.value);
    if (Number.isFinite(nextOpacity)) {
      useAppStore.getState().updateLayer(layer.id, { opacity: nextOpacity });
    }
  });

  const flyTo = createGooglePhotorealisticTilesPanelSmallButton("Fly");
  flyTo.addEventListener("click", flyToLayer);

  const remove = createGooglePhotorealisticTilesPanelSmallButton("Remove");
  remove.addEventListener("click", () => {
    useAppStore.getState().removeLayer(layer.id);
  });

  actions.appendChild(visible);
  actions.appendChild(opacity);
  if (canFly) actions.appendChild(flyTo);
  actions.appendChild(remove);

  item.appendChild(meta);
  item.appendChild(actions);
  return item;
}

function createGooglePhotorealisticTilesPanelSmallButton(label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = "three-d-tiles-small-button";
  button.type = "button";
  button.textContent = label;
  return button;
}

function flyToGooglePhotorealisticTiles(
  app: GeoLibreAppAPI,
  mapOverride?: ReturnType<ThreeDTilesControl["getMap"]>,
): void {
  forceGooglePhotorealisticMercatorProjection(app, mapOverride);
  useAppStore.getState().setMapView(
    {
      ...GOOGLE_PHOTOREALISTIC_INITIAL_VIEW,
      bbox: undefined,
    },
    false,
  );
  const map = mapOverride ?? app.getMap?.() ?? app.getMapboxMap?.();
  if (!map) {
    app.fitBounds?.([14.35, 50.05, 14.49, 50.12]);
    return;
  }
  map.flyTo({
    ...GOOGLE_PHOTOREALISTIC_INITIAL_VIEW,
    essential: true,
  });
}

function forceGooglePhotorealisticMercatorProjection(
  app: GeoLibreAppAPI,
  mapOverride?: ReturnType<ThreeDTilesControl["getMap"]>,
): void {
  acquireMercatorProjectionLock(GOOGLE_PROJECTION_LOCK_KEY, app, mapOverride ?? app.getMap?.());
}

function restoreGooglePhotorealisticPreviousProjection(): void {
  if (!googleTilesApp) return;
  releaseMercatorProjectionLock(GOOGLE_PROJECTION_LOCK_KEY, googleTilesApp);
}

function isGooglePhotorealisticTilesLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "3d-tiles" &&
    (layer.metadata.sourceKind === GOOGLE_PHOTOREALISTIC_SOURCE_KIND ||
      isGooglePhotorealisticTilesetLayerUrl(layer))
  );
}

function ensureGooglePhotorealisticTilesOverlay(app: GeoLibreAppAPI): Promise<void> {
  if (ensureGoogleTilesOverlayInFlight) return ensureGoogleTilesOverlayInFlight;
  ensureGoogleTilesOverlayInFlight = runEnsureGooglePhotorealisticTilesOverlay(app).finally(() => {
    ensureGoogleTilesOverlayInFlight = null;
  });
  return ensureGoogleTilesOverlayInFlight;
}

async function runEnsureGooglePhotorealisticTilesOverlay(app: GeoLibreAppAPI): Promise<void> {
  googleTilesApp = app;
  if (!app.getDeckGL) return;
  googleTilesDeckGL ??= await app.getDeckGL();

  // The shared overlay owns the single interleaved MapboxOverlay and its map
  // binding (including rebind on a globe/projection toggle); this module only
  // supplies the "google-3d-tiles" layer list. Clearing the signature forces the
  // next render to rebuild the layers into the (possibly fresh) shared overlay.
  await ensureSharedDeckOverlay(app);
  lastGoogleTilesLayerSignature = null;
  addGoogleTilesRuntimeEnvListener();
  googleTilesStoreUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    if (state.layers !== previous.layers) {
      const currentGoogleLayerIds = new Set(
        state.layers.filter(isGooglePhotorealisticTilesLayer).map(({ id }) => id),
      );
      for (const layer of previous.layers) {
        if (isGooglePhotorealisticTilesLayer(layer) && !currentGoogleLayerIds.has(layer.id)) {
          googleTilesApiKeysByLayerId.delete(layer.id);
        }
      }
      renderGooglePhotorealisticTilesLayers();
    }
  });
  renderGooglePhotorealisticTilesLayers();
}

function addGoogleTilesRuntimeEnvListener(): void {
  if (googleTilesRuntimeEnvUnsubscribe || typeof window === "undefined") return;

  // A newly entered API key does not change any persisted layer record, so the
  // render signature would be unchanged; reset it to force a rebuild that
  // threads the new key into the deck.gl Tile3DLayer. Registered here (not only
  // in createThreeDTilesControl) so Google-only projects, which never open the
  // native 3D Tiles panel, still react to a key change.
  const handleRuntimeEnvChange = () => {
    lastGoogleTilesLayerSignature = null;
    renderGooglePhotorealisticTilesLayers();
  };
  window.addEventListener("geolibre:runtime-env-change", handleRuntimeEnvChange);
  googleTilesRuntimeEnvUnsubscribe = () => {
    window.removeEventListener("geolibre:runtime-env-change", handleRuntimeEnvChange);
  };
}

function renderGooglePhotorealisticTilesLayers(): void {
  if (!googleTilesDeckGL || !googleTilesApp) return;

  const layers = useAppStore.getState().layers.filter(isGooglePhotorealisticTilesLayer);

  // Drop our contribution and release the mercator lock once the last Google
  // tileset is gone. A non-null signature means we currently hold layers, so
  // this clears exactly once on the transition to empty (the store subscription
  // fires on ANY layer change).
  if (layers.length === 0) {
    if (lastGoogleTilesLayerSignature !== null) {
      setSharedDeckLayers("google-3d-tiles", []);
      lastGoogleTilesLayerSignature = null;
      restoreGooglePhotorealisticPreviousProjection();
    }
    return;
  }

  forceGooglePhotorealisticMercatorProjection(googleTilesApp);

  // The store subscription fires on ANY layer-set change, not just Google ones.
  // Rebuilding hands deck.gl new loadOptions/fetch object references each time,
  // which can trigger a needless tileset re-fetch, so skip when nothing about
  // the Google layers themselves changed.
  const signature = googleTilesLayerSignature(layers);
  if (signature === lastGoogleTilesLayerSignature) return;
  lastGoogleTilesLayerSignature = signature;

  const deckLayers = layers
    .filter((layer) => layer.visible)
    .map((layer) => buildGooglePhotorealisticTilesDeckLayer(layer))
    .filter((layer): layer is Layer => layer !== null)
    .reverse();

  setSharedDeckLayers("google-3d-tiles", deckLayers);
}

function googleTilesLayerSignature(layers: GeoLibreLayer[]): string {
  return layers
    .map((layer) => {
      const headers = resolveProjectHeaderReferences(
        stringRecordValue(layer.source.requestHeaders),
      );
      const altitudeOffset = numberValue(layer.source.altitudeOffset, 0);
      // Sign both header names AND values: a changed custom header value must
      // produce a new signature so the Tile3DLayer rebuilds rather than reusing
      // stale request headers.
      const headerEntries = headers
        ? JSON.stringify(
            Object.entries(headers).sort(([left], [right]) => left.localeCompare(right)),
          )
        : "";
      return `${layer.id}:${layer.visible ? 1 : 0}:${layer.opacity}:${altitudeOffset}:${headerEntries}`;
    })
    .join("|");
}

function buildGooglePhotorealisticTilesDeckLayer(layer: GeoLibreLayer): Layer | null {
  if (!googleTilesDeckGL) return null;
  const altitudeOffset = numberValue(layer.source.altitudeOffset, 0);
  const requestHeaders = resolveThreeDTilesRequestHeaders(
    GOOGLE_PHOTOREALISTIC_TILES_URL,
    resolveProjectHeaderReferences(stringRecordValue(layer.source.requestHeaders)),
    googleTilesApiKeysByLayerId.get(layer.id),
  );

  const Tile3DLayer = getGoogleAltitudeOffsetTile3DLayerClass();
  return new Tile3DLayer({
    id: googlePhotorealisticTilesDeckLayerId(layer),
    data: GOOGLE_PHOTOREALISTIC_TILES_URL,
    altitudeOffset,
    // Tileset caps + main-thread parsing shared with the I3S overlay (see
    // THREE_D_TILES_DECK_LOAD_OPTIONS for why workers are disabled), plus this
    // layer's per-request auth headers.
    loadOptions: {
      ...THREE_D_TILES_DECK_LOAD_OPTIONS,
      fetch: requestHeaders ? { headers: requestHeaders } : undefined,
    },
    onTilesetLoad: applyThreeDTilesTilesetMemoryLimit,
    opacity: layer.opacity,
    pickable: false,
    operation: "draw",
  }) as unknown as Layer;
}

function getGoogleAltitudeOffsetTile3DLayerClass(): DeckTile3DLayerClass {
  if (googleAltitudeOffsetTile3DLayerClass) {
    return googleAltitudeOffsetTile3DLayerClass;
  }
  if (!googleTilesDeckGL) {
    throw new Error("deck.gl modules are not loaded");
  }

  const BaseLayer = googleTilesDeckGL.geoLayers.Tile3DLayer as unknown as DeckTile3DLayerClass;
  googleAltitudeOffsetTile3DLayerClass = class extends BaseLayer {
    static componentName = "GoogleAltitudeOffsetTile3DLayer";

    override renderLayers(): unknown {
      const altitudeOffset = numberValue(this.props.altitudeOffset, 0);
      return offsetGooglePhotorealisticTileLayers(super.renderLayers(), altitudeOffset);
    }
  };
  return googleAltitudeOffsetTile3DLayerClass;
}

function offsetGooglePhotorealisticTileLayers(layers: unknown, altitudeOffset: number): unknown {
  if (!Number.isFinite(altitudeOffset) || altitudeOffset === 0) {
    return layers;
  }
  if (Array.isArray(layers)) {
    return layers.map((layer) => offsetGooglePhotorealisticTileLayers(layer, altitudeOffset));
  }
  if (!isDeckLayerInstance(layers)) return layers;

  return layers.clone({
    modelMatrix: translatedModelMatrix(matrix16Value(layers.props.modelMatrix), altitudeOffset),
  });
}

function translatedModelMatrix(modelMatrix: number[] | null, altitudeOffset: number): number[] {
  const source = modelMatrix ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const translated = [...source];
  translated[12] = source[12] + source[8] * altitudeOffset;
  translated[13] = source[13] + source[9] * altitudeOffset;
  translated[14] = source[14] + source[10] * altitudeOffset;
  translated[15] = source[15] + source[11] * altitudeOffset;
  return translated;
}

function matrix16Value(value: unknown): number[] | null {
  if (!isArrayLike(value)) return null;
  const values = Array.from(value);
  if (values.length === 16 && values.every((entry): entry is number => typeof entry === "number")) {
    return values;
  }
  return null;
}

function isDeckLayerInstance(value: unknown): value is Layer & {
  props: Record<string, unknown>;
  clone(props: Record<string, unknown>): Layer;
} {
  return isRecord(value) && isRecord(value.props) && typeof value.clone === "function";
}

function googlePhotorealisticTilesDeckLayerId(layer: GeoLibreLayer): string {
  const nativeLayerIds = layer.metadata.nativeLayerIds;
  if (Array.isArray(nativeLayerIds)) {
    const deckLayerId = nativeLayerIds.find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    if (deckLayerId) return deckLayerId;
  }
  return `${layer.id}-deck`;
}

function getThreeDTilesPanel(control: ThreeDTilesControl | null): HTMLElement | null {
  return (
    control?.getMap()?.getContainer().querySelector<HTMLElement>(".three-d-tiles-control-panel") ??
    null
  );
}

function installThreeDTilesToggleHandler(control: ThreeDTilesControl | null): void {
  if (!control) return;

  const toggleButton = control
    .getContainer()
    ?.querySelector<HTMLButtonElement>(".three-d-tiles-control-toggle");
  if (!toggleButton || toggleButton.dataset.geolibreToggleHandler === "true") {
    return;
  }

  toggleButton.dataset.geolibreToggleHandler = "true";
  toggleButton.addEventListener(
    "click",
    () => {
      threeDTilesPanelPinned = false;
      window.setTimeout(() => {
        threeDTilesPanelPinned = !control.getState().collapsed;
      }, 0);
    },
    { capture: true },
  );
}

function installThreeDTilesCloseHandler(
  control: ThreeDTilesControl | null,
  panel: HTMLElement | null,
): void {
  const closeButton = panel?.querySelector<HTMLButtonElement>(".three-d-tiles-control-close");
  if (!closeButton || closeButton.dataset.geolibreCloseHandler === "true") {
    return;
  }

  closeButton.dataset.geolibreCloseHandler = "true";
  closeButton.addEventListener("click", () => {
    threeDTilesPanelPinned = false;
    window.setTimeout(() => hideThreeDTilesControl(control), 0);
  });
}

function keepThreeDTilesPanelExpanded(control: ThreeDTilesControl): void {
  if (!threeDTilesPanelPinned || !control.getState().collapsed) return;

  window.setTimeout(() => {
    if (threeDTilesPanelPinned && control.getState().collapsed) {
      control.expand();
    }
  }, 0);
}

function setThreeDTilesOpacity(control: ThreeDTilesControl, id: string, opacity: number): void {
  runWithThreeDTilesStoreSyncSuspended(() => {
    control.setOpacity(opacity, id, false);
  });
}

function setThreeDTilesAltitudeOffset(
  control: ThreeDTilesControl,
  id: string,
  altitudeOffset: number,
): void {
  runWithThreeDTilesStoreSyncSuspended(() => {
    control.setAltitudeOffset(altitudeOffset, id, false);
  });
}

function runWithThreeDTilesStoreSyncSuspended<T>(callback: () => T): T {
  threeDTilesStoreSyncSuspended += 1;
  try {
    return callback();
  } finally {
    threeDTilesStoreSyncSuspended -= 1;
  }
}

function isThreeDTilesStoreSyncSuspended(): boolean {
  return threeDTilesStoreSyncSuspended > 0;
}

function threeDTilesPanelCollapsedFromLayers(layers: GeoLibreLayer[]): boolean {
  const panelCollapsed = layers.find((layer) => typeof layer.metadata.panelCollapsed === "boolean")
    ?.metadata.panelCollapsed;
  // Default to collapsed to match the control's initial state, so projects
  // saved before panelCollapsed existed do not pop the panel open on load.
  return typeof panelCollapsed === "boolean" ? panelCollapsed : true;
}

function validThreeDTilesBeforeId(
  control: ThreeDTilesControl,
  beforeId: string | undefined,
): string | undefined {
  if (!beforeId) return undefined;
  const map = control.getMap();
  if (!map || !hasStyleLayerApi(map)) return undefined;
  return map.getLayer(beforeId) ? beforeId : undefined;
}

/**
 * Whether the map behind the control is a real MapLibre style map rather than a
 * facade.
 *
 * A control mounted on the Cesium globe is handed `CesiumMapFacade`, which
 * implements the camera and container API but no style layers: `getLayer` is
 * absent outright (calling it is a `TypeError`) and `addLayer` throws by
 * design. The renderer guards above keep the custom-layer paths off the globe;
 * this is the last line of defence for any caller that reaches them anyway
 * (issue #2505).
 */
function hasStyleLayerApi(map: MapLibreMap): boolean {
  return typeof map.getLayer === "function" && typeof map.addLayer === "function";
}

function restoredThreeDTilesLayerId(layer: GeoLibreLayer): string {
  const nativeLayerIds = layer.metadata.nativeLayerIds;
  if (Array.isArray(nativeLayerIds)) {
    const layerId = nativeLayerIds.find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    if (layerId) return layerId;
  }
  return `${THREE_D_TILES_LAYER_ID}-${layer.id}`;
}

function getThreeDTilesControlLayers(
  control: ThreeDTilesControl,
): Map<string, ThreeDTilesLayerInstance> | null {
  const layers = (control as unknown as ThreeDTilesControlInternals)._layers;
  if (!(layers instanceof Map)) {
    console.warn(
      "[GeoLibre] ThreeDTilesControl._layers unavailable; skipping 3D Tiles restore. The library internals may have changed.",
    );
    return null;
  }
  return layers;
}

function getThreeDTilesDecoderOptions(control: ThreeDTilesControl): {
  dracoDecoderPath: string;
  ktx2TranscoderPath: string;
} {
  const options = (control as unknown as ThreeDTilesControlInternals)._options;
  if (!options?.dracoDecoderPath || !options?.ktx2TranscoderPath) {
    // The control normally exposes its configured decoder paths via _options.
    // When it does not, fall back to a CDN build of three pinned to the
    // version maplibre-gl-3d-tiles depends on (THREE_VERSION). This is a
    // network-dependent supply-chain fallback, so surface it for diagnosis.
    // A no-external-CDN build has no such fallback to offer, so say that
    // rather than naming a unpkg URL this build will never request.
    console.warn(
      NO_EXTERNAL_CDN
        ? "[GeoLibre] ThreeDTilesControl decoder paths unavailable and external CDNs are disabled in this build; Draco/KTX2-compressed tilesets will fail to load."
        : `[GeoLibre] ThreeDTilesControl decoder paths unavailable; falling back to unpkg three@${THREE_VERSION}. Compressed tilesets will fail offline.`,
    );
  }
  return {
    dracoDecoderPath: options?.dracoDecoderPath ?? DEFAULT_DRACO_DECODER_PATH,
    ktx2TranscoderPath: options?.ktx2TranscoderPath ?? DEFAULT_KTX2_TRANSCODER_PATH,
  };
}

function moveThreeDTilesMapLayer(
  map: ReturnType<ThreeDTilesControl["getMap"]>,
  layerId: string,
  beforeId: string | undefined,
): void {
  if (!map?.getLayer(layerId)) return;
  try {
    if (beforeId && beforeId !== layerId && map.getLayer(beforeId)) {
      map.moveLayer(layerId, beforeId);
      return;
    }
    map.moveLayer(layerId);
  } catch {
    // Style reloads can make ordering transiently unavailable. The next
    // restore/sync pass will retry with the same saved layer metadata.
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function numberInputValue(value: unknown, fallback: number): number {
  // Number("") is 0 (finite), so guard the empty/whitespace case explicitly:
  // a blank field must fall back, not silently resolve to 0.
  if (typeof value !== "string" || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function lngLatPairValue(value: unknown): [number, number] | undefined {
  if (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90
  ) {
    return [value[0], value[1]];
  }
  return undefined;
}

function stringRecordValue(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  // Keep only valid string-valued headers with a non-empty name (an empty
  // header name is invalid per RFC 7230); drop malformed entries from a
  // hand-edited project file rather than discarding the whole set.
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => entry[0].trim() !== "" && typeof entry[1] === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function rememberGoogleMapsApiKeyFromHeaders(
  panel: HTMLElement,
  headers: Record<string, string> | undefined,
): string | undefined {
  const apiKey = googleMapsApiKeyHeaderValue(headers);
  if (apiKey) {
    googleTilesApiKeysByPanel.set(panel, apiKey);
    return apiKey;
  }
  return googleTilesApiKeysByPanel.get(panel);
}

function isGooglePhotorealisticTilesetLayerUrl(layer: GeoLibreLayer): boolean {
  const url = stringValue(layer.source.url) ?? layer.sourcePath;
  return url ? isGooglePhotorealisticTilesetUrl(url) : false;
}

function urlHasKeyQueryParam(url: string): boolean {
  try {
    return new URL(url).searchParams.has("key");
  } catch {
    return false;
  }
}

function parseThreeDTilesRequestHeaders(text: string): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const name = line.slice(0, separator).trim();
    if (!name) continue;
    headers[name] = line.slice(separator + 1).trim();
  }
  return nonEmptyRecord(headers);
}

function serializeThreeDTilesRequestHeaders(headers: Record<string, string> | undefined): string {
  if (!headers) return "";
  return Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

function serializeGooglePhotorealisticPanelRequestHeaders(
  headers: Record<string, string> | undefined,
  showApiKey: boolean,
): string {
  if (!headers) return "";
  if (showApiKey) return serializeThreeDTilesRequestHeaders(headers);

  return serializeThreeDTilesRequestHeaders(
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        name.toLowerCase() === GOOGLE_MAPS_API_KEY_HEADER.toLowerCase()
          ? GOOGLE_MAPS_API_KEY_MASK
          : value,
      ]),
    ),
  );
}

function recordsEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!valuesEqual(left[key], right[key])) return false;
  }
  return true;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((value, index) => valuesEqual(value, right[index]));
  }

  if (isRecord(left) || isRecord(right)) {
    return isRecord(left) && isRecord(right) && recordsEqual(left, right);
  }

  return Object.is(left, right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArrayLike(value: unknown): value is ArrayLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "length" in value &&
    typeof value.length === "number"
  );
}

function layerNameFromUrl(url: string, fallback: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const fileName = segments.at(-1);
    const parentName = segments.at(-2);
    return parentName && fileName ? `${parentName}/${fileName}` : (fileName ?? parsed.hostname);
  } catch {
    return fallback;
  }
}

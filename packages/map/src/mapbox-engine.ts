import { showGlSearchResult } from "./gl-search-result";
import { notifyMapDisplayCrsChange } from "./active-map-crs";
import type * as mapboxgl from "mapbox-gl";
import type { MapDiagnosticEvent } from "./map-diagnostic";
import type * as maplibregl from "maplibre-gl";
import type { Feature, FeatureCollection, Point, Polygon } from "geojson";
import type {
  GeoLibreLayer,
  MapPreferences,
  MapProjection,
  MapViewState,
  StoryChapterAnimation,
  StoryChapterLocation,
} from "@geolibre/core";
import {
  DEFAULT_LAYER_STYLE,
  controlRendersLayer,
  geojsonHasZCoordinates,
  normalizeSourceReloadRevision,
  redactUrlCredentials,
  styleValue,
} from "@geolibre/core";
import { circlePaint, fillPaint, linePaint, rasterPaint, withPaintResets } from "./style-mapper";
import { OwnedPaintResets } from "./owned-paint-resets";
import {
  DEFAULT_BUILT_IN_CONTROL_POSITIONS,
  DEFAULT_BUILT_IN_CONTROL_VISIBILITY,
  STORY_OPACITY_PAINT_PROPERTIES,
  type MapEngine,
  type MapEngineCapabilities,
  type MapRenderSurface,
  type FitBoundsOptions,
  type FlyToCamera,
  type BuiltInMapControl,
  type CameraIdleEvent,
  type IdentifiedFeature,
  type ManualPlacementOptions,
  type ExtentDrawingOptions,
  type MapExtent,
} from "./map-engine";
import {
  compileMapboxLayer,
  DEFAULT_MAPBOX_TEXT_FONT,
  type MapboxLayerPlan,
} from "./gl-style-compiler";
import {
  isInternalMapboxLayer,
  isMapboxPluginLayer,
  MAPBOX_SUPPORTED_LAYER_KINDS,
} from "./mapbox-layers";
import {
  BASEMAP_LABEL_KEY,
  clearLayerLabels,
  publishLayerLabels,
  styleLayerLabel,
} from "./layer-labels";
import { mapboxSourceId } from "./style-layer-ids";
import { unregisterAllGeoJsonVtSourcesForOwner } from "./geojson-vt-protocol";
import { ensureGeneratedImageHandler } from "./generated-images";
import { installSelectionDragGuard } from "./selection-drag-guard";
import { hasZoomDependentClusterFilter } from "./cluster-input";
import { BufferResync } from "./derived-geometry";
import { resolveTextFontFromStyleLayers } from "./text-font";
import {
  EDGE_LENGTH_LAYER_ID,
  EDGE_LENGTH_SOURCE_ID,
  edgeLengthLayer,
  edgeLengthLines,
} from "./edge-lengths";
import { getLayerBounds } from "./geojson-loader";
import { loadedVectorTileFeatureBounds } from "./loaded-feature-bounds";
import { captureEngineImage } from "./map-capture";
import { createExtentDrawingSlot, drawExtentOnCanvas } from "./extent-drawing";
import { globeSafeMaxZoom } from "./globe-fit-bounds";
import {
  prepareMapboxStandard,
  isMapboxStandard,
  STANDARD_OPACITY,
  STANDARD_BLANK_COLOR,
} from "./mapbox-standard-style";
import { arcgisOpacity } from "./vector-style";
import { LayerControlHost, normalizeLayerBounds } from "./layer-control-host";
import { resetOrientation } from "./orientation-reset";
import { ResetBearingControl } from "./reset-bearing-control";
import { MapboxGlobeControl } from "./mapbox-globe-control";
import {
  registerCogDemSource,
  terrainSourceDisplayName,
  type CogDemSourceRegistration,
} from "./cog-dem-source";
import { registerMapboxCogDem, type RegisteredMapboxCogDem } from "./mapbox-cog-terrain";
import { removeUnusedValueArrowImages } from "./value-arrows";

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
  controlLayerPanels: true,
  supportedLayerKinds: MAPBOX_SUPPORTED_LAYER_KINDS,
});

const BLANK_BACKGROUND_LAYER_ID = "geolibre-blank-background";

/** Identical to the MapLibre engine's fit padding, so the two settle alike. */
const FIT_BOUNDS_PADDING = 40;

const HIGHLIGHT_SOURCE_ID = "geolibre-mapbox-highlight";
const HIGHLIGHT_LAYER_IDS = [
  "geolibre-mapbox-highlight-fill",
  "geolibre-mapbox-highlight-line",
  "geolibre-mapbox-highlight-point",
];

/** App-owned overlays that must remain above project layers after every sync. */
function isOverlayLayerId(id: string): boolean {
  return (
    HIGHLIGHT_LAYER_IDS.includes(id) ||
    id === EDGE_LENGTH_LAYER_ID ||
    id.startsWith("geolibre-mapbox-extent-") ||
    id.startsWith("geolibre-search-")
  );
}

/**
 * The built-in controls Mapbox can put a button on the map for, in the order
 * `MapController.init` adds them: both engines stack controls by insertion
 * within a corner, so the same order gives the same top-right cluster
 * (fullscreen, then the compass under it, then the globe toggle). Terrain is a
 * scene setting on Mapbox (no button, like Cesium), the layer control mounts
 * from the shared host once the style has loaded, and the logos are not
 * hostable: Mapbox draws its own wordmark and the Maptoolkit basemaps are
 * MapLibre styles.
 */
const MAPBOX_HOSTED_CONTROL_ORDER: readonly BuiltInMapControl[] = [
  "fullscreen",
  "compass",
  "navigation",
  "geolocate",
  "globe",
  "scale",
  "attribution",
];
const MAPBOX_HOSTED_CONTROLS: ReadonlySet<BuiltInMapControl> = new Set(MAPBOX_HOSTED_CONTROL_ORDER);

export function redactMapboxError(message: string): string {
  return message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, redactUrlCredentials)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [redacted]")
    .replace(
      /(["'](?:access_?token|api_?key|token|authorization)["']\s*:\s*["'])[^"']*(["'])/gi,
      "$1[redacted]$2",
    )
    .replace(/\b(?:pk|sk)\.[\w.-]+/g, "[redacted]");
}

function diagnosticResourceKey(url: string | undefined, message: string): string {
  if (!url) return `map:${redactMapboxError(message)}`;
  try {
    const parsed = new URL(url);
    const path = parsed.pathname
      .replace(/\/(?:-?\d+(?:\.\d+)?)(?=[/.@]|$)/g, "/{n}")
      .replace(/\/\d+-\d+(?=\.|$)/g, "/{range}");
    return `map:${parsed.origin}${path}`;
  } catch {
    return `map:${redactMapboxError(url)}`;
  }
}

/** Mapbox owns its own native objects; getMap deliberately remains MapLibre-only. */

/**
 * Camera options for a story chapter location, leaving out an absent pitch or
 * bearing. mapbox-gl tests `"bearing" in options`, so an own `undefined` key
 * would be read as a target (NaN) instead of "keep the current value".
 *
 * @param location The chapter's camera target.
 * @returns Options for `flyTo`/`easeTo`/`jumpTo`.
 */
function storyCameraOptions(location: StoryChapterLocation): mapboxgl.CameraOptions {
  const { center, zoom, pitch, bearing } = location;
  return {
    center,
    zoom,
    ...(pitch === undefined ? {} : { pitch }),
    ...(bearing === undefined ? {} : { bearing }),
  };
}

export class MapboxEngine implements MapEngine {
  readonly kind = "mapbox" as const;
  readonly capabilities = MAPBOX_CAPABILITIES;
  private map: mapboxgl.Map | null;
  private surface: MapRenderSurface | null;
  private layers: GeoLibreLayer[] = [];
  /** The Layers panel's name for the basemap row, mirrored into the label bridge. */
  private backgroundLabel = "Background";
  private plans = new Map<string, MapboxLayerPlan>();
  private previous = new Map<string, GeoLibreLayer>();
  private errors = new Map<string, string>();
  private readonly bufferResync = new BufferResync(() => this.syncLayers(this.layers));
  /** The nullable paint GeoLibre wrote on plugin native layers (see OwnedPaintResets). */
  private readonly ownedPaintResets = new OwnedPaintResets();
  private basemap: mapboxgl.LayerSpecification[] = [];
  // Label font borrowed from the basemap: a style only serves its own glyphs.
  private textFont: string[] = DEFAULT_MAPBOX_TEXT_FONT;
  private basemapVisible = true;
  private basemapOpacity = 1;
  private styleRequest = 0;
  private blankColor: string | null = null;
  private terrain = false;
  private exaggeration = 1;
  private cogDemRegistration: CogDemSourceRegistration | null = null;
  private cogDemTileBinding: RegisteredMapboxCogDem | null = null;
  private cogDemUrl: string | null = null;
  private cogDemSourceName: string | null = null;
  private cogDemGeneration = 0;
  private terrainSourcePending = false;
  private terrainRestorePending = false;
  private retiredCogDems: Array<{
    registration: CogDemSourceRegistration | null;
    binding: RegisteredMapboxCogDem | null;
  }> = [];
  private openCogDem: typeof registerCogDemSource = registerCogDemSource;
  private preferences: MapPreferences | null = null;
  /** Whether the sides of highlighted polygons are labeled with their lengths. */
  private edgeLengthsEnabled = false;
  /** The features the highlight shows now, so the side labels can be redrawn. */
  private highlightedFeatures: Feature[] = [];
  /**
   * A label update arrived while the map was loading (as it is right after
   * the highlight adds its source), so it is retried when the map is idle.
   */
  private edgeLengthsPending = false;
  private featureHighlightPending = false;
  private pluginControls = new Map<maplibregl.IControl, mapboxgl.IControl>();
  private controlVisibility: Record<BuiltInMapControl, boolean>;
  /** See the constructor option of the same name. */
  private ownsLayerLabels: boolean;
  private controlPositions: Record<BuiltInMapControl, maplibregl.ControlPosition> = {
    ...DEFAULT_BUILT_IN_CONTROL_POSITIONS,
  };
  /** The mounted built-in controls; a hidden or unsupported id has no entry. */
  private builtInControls = new Map<BuiltInMapControl, mapboxgl.IControl>();
  // The same compass (reset pitch & bearing) button MapLibre shows, and a
  // globe toggle standing in for MapLibre's GlobeControl, which mapbox-gl
  // lacks. Both are kept typed so labels and projection changes reach them.
  private compassControl: ResetBearingControl | null = null;
  private globeControl: MapboxGlobeControl | null = null;
  private scaleControl: mapboxgl.ScaleControl | null = null;
  private compassLabel: string | undefined;
  private disposers = new Set<() => void>();
  private layerControlVisible: boolean;
  // The same on-map layer control MapLibre shows, driven through the shared
  // host: the control only needs the style API and IControl, which Mapbox has.
  private layerControlHost = new LayerControlHost({
    getMap: () => this.map,
    addControl: (control, position) => {
      this.addControl(control, position);
    },
    removeControl: (control) => this.removeControl(control),
    getLayers: () => this.layers,
    getNativeLayerIds: (layer) => this.nativeLayerIds(layer),
    getSourceIds: (layer) => this.getLayerSourceIds(layer),
    excludedLayerIds: [BLANK_BACKGROUND_LAYER_ID, ...HIGHLIGHT_LAYER_IDS, EDGE_LENGTH_LAYER_ID],
    // Never hand the control a URL: `mapbox://` styles are not fetchable, and
    // the engine already holds the loaded style's own layers (see styleLoaded),
    // which is a better basemap answer than a second fetch would give.
    getBasemapStyleUrl: () => null,
    getBasemapLayerIds: () => this.getBasemapStyleLayerIds(),
    getBasemapState: () => ({
      visible: this.basemapVisible,
      opacity: this.basemapOpacity,
    }),
  });
  private storyOpacities = new Map<string, number>();
  // The paint a control-owned native layer carried before a story fade
  // replaced its opacity, keyed by store layer id then native id, so
  // `restoreLayerStyles` can hand it back: the ordinary mirror never writes
  // paint on those layers.
  private storyPaintBackups = new Map<string, Map<string, Map<string, unknown>>>();
  // Style layers a chapter's `durationMs` gave a paint transition, so
  // `restoreLayerStyles` can take it back off them before the opacities are
  // restored (otherwise the restore itself animates).
  private storyTransitions = new Set<string>();
  private storyCameraToken = 0;
  private onDiagnostic?: (event: MapDiagnosticEvent) => void;
  private reportedDiagnosticKeys = new Set<string>();
  private pendingStoryRotate:
    | ((event: mapboxgl.MapEventOf<"moveend"> & { storyCameraToken?: number }) => void)
    | null = null;
  private syncPending = false;
  private basemapPending = false;
  private flushLayers = () => {
    if (this.terrainSourcePending || this.terrainRestorePending) this.reconcileTerrainSource();
    if (this.syncPending) this.syncLayers(this.layers);
    if (this.basemapPending) this.applyBasemap();
    if (this.featureHighlightPending) this.syncFeatureHighlight();
    if (this.edgeLengthsPending) this.syncEdgeLengths();
  };
  /**
   * A clustered layer's authored filters are applied to its data before
   * clustering, once per sync. A filter that reads `["zoom"]` therefore needs
   * a sync per zoom to stay truthful, as MapLibre's controller does; the
   * cluster input is cached per zoom, so an unchanged outcome costs no setData.
   */
  private onZoomEnd = () => {
    if (hasZoomDependentClusterFilter(this.layers)) this.syncLayers(this.layers);
  };

  constructor(
    map: mapboxgl.Map,
    private gl: typeof mapboxgl.default,
    private accessToken = "",
    options: {
      /**
       * Override built-in control visibility before the controls are added.
       * Secondary (split/grid) panes pass `{ "layer-control": false }` so they
       * don't mount a second layer control that would write the shared
       * layer/basemap state back to the global store.
       */
      controlVisibility?: Partial<Record<BuiltInMapControl, boolean>>;
      /**
       * Whether this engine publishes the friendly style-layer names the swipe
       * panel reads (see `./layer-labels`). The bridge is one window global, so
       * only the primary pane may write it: a secondary (split/grid) pane draws
       * the same layers under the same style-layer ids but filtered by its own
       * per-pane visibility, so letting it publish would republish a subset —
       * changing the sibling count and so the qualifiers — and letting it clear
       * on teardown would wipe the primary's names until its next sync, leaving
       * the swipe panel listing raw ids. Secondary panes pass `false`.
       */
      ownsLayerLabels?: boolean;
      /** Report renderer failures through the app's Diagnostics panel. */
      onDiagnostic?: (event: MapDiagnosticEvent) => void;
    } = {},
  ) {
    this.map = map;
    this.onDiagnostic = options.onDiagnostic;
    this.ownsLayerLabels = options.ownsLayerLabels ?? true;
    this.controlVisibility = {
      ...DEFAULT_BUILT_IN_CONTROL_VISIBILITY,
      ...options.controlVisibility,
      // Attribution is required by Mapbox; an override cannot hide it, the
      // same rule setBuiltInControlVisible applies later.
      attribution: true,
    };
    this.layerControlVisible = this.controlVisibility["layer-control"];
    this.surface = {
      getCanvas: () => map.getCanvas(),
      getContainer: () => map.getContainer(),
      getBearing: () => map.getBearing(),
      project: (p) => map.project(p),
      unproject: (p) => map.unproject(p),
      redraw: () => map.triggerRepaint(),
    };
    // Marker icons, fill patterns and line decorations are generated sprites
    // the map asks for through `styleimagemissing`, as on MapLibre.
    ensureGeneratedImageHandler(map as unknown as maplibregl.Map);
    // Same guard as the MapLibre controller: keep a leftover text selection
    // from turning a pan into a native drag. Removed with the other disposers.
    this.disposers.add(installSelectionDragGuard(map.getCanvasContainer()));
    map.on("style.load", this.styleLoaded);
    map.on("error", this.onError);
    map.on("sourcedata", this.onSourceData);
    map.on("idle", this.flushLayers);
    map.on("zoomend", this.onZoomEnd);
    map.on("styledata", this.onStyleData);
    for (const id of MAPBOX_HOSTED_CONTROL_ORDER) {
      if (this.controlVisibility[id]) this.mountBuiltInControl(id);
    }
    // Terrain is a scene setting here (see setBuiltInControlVisible); an
    // override asking for it is applied now, or by styleLoaded once the style
    // is in, since setTerrainEnabled remembers the request either way.
    if (this.controlVisibility.terrain) this.setTerrainEnabled(true);
    if (map.isStyleLoaded()) this.styleLoaded();
  }
  getMap(): null {
    return null;
  }
  /** Typed escape hatch for integrations explicitly declaring Mapbox support. */
  getMapboxMap(): mapboxgl.Map | null {
    return this.map;
  }
  /**
   * The mapbox-gl namespace the engine was built with, for an integration that
   * has to construct Mapbox's own `Marker` / `Popup` / `LngLatBounds` on the map
   * (MapLibre's throw there). The Mapbox counterpart of the `@cesium/engine`
   * namespace `getCesiumScene` hands out: plugins never import mapbox-gl.
   */
  getMapboxGl(): typeof mapboxgl.default {
    return this.gl;
  }
  /**
   * The access token this engine's map was built with.
   *
   * mapbox-gl reads its token from the global `mapboxgl.accessToken` unless a
   * map is handed one in its constructor options, which is what the canvas
   * does — the global is never set. A plugin that constructs a second Mapbox
   * map (the Layer Swipe comparison pane) therefore has to pass the token
   * along, or that map refuses to render with "An API access token is
   * required to use Mapbox GL".
   *
   * `null` rather than the empty string when the app has no token configured,
   * so a caller that forwards it into another map's options omits the key
   * instead of handing mapbox-gl a blank token — the state a plugin has to
   * distinguish is "there is no token", not "the token is zero characters".
   */
  getMapboxAccessToken(): string | null {
    return this.accessToken || null;
  }
  private clearError(key: string): void {
    this.errors.delete(key);
    this.reportedDiagnosticKeys.delete(key);
    this.reportedDiagnosticKeys.delete(`source:${key}`);
  }
  private recordError(key: string, event: MapDiagnosticEvent, diagnosticKey = key): void {
    const message = redactMapboxError(event.message);
    this.errors.set(key, message);
    if (this.reportedDiagnosticKeys.has(diagnosticKey)) return;
    this.reportedDiagnosticKeys.add(diagnosticKey);
    this.onDiagnostic?.({
      ...event,
      message,
      ...(event.detail ? { detail: redactMapboxError(event.detail) } : {}),
      ...(event.url ? { url: redactMapboxError(event.url) } : {}),
    });
  }
  private onError = (event: {
    error: Error & { status?: number; url?: string; resource?: string };
    sourceId?: string;
    status?: number;
    url?: string;
  }) => {
    // Cancelled tile/style fetches are already captured as informational
    // network events. Treating them as renderer failures would double-count
    // normal panning, style swaps, and layer removal.
    if (event.error.name === "AbortError") return;
    const source = event.sourceId;
    const status = event.status ?? event.error.status;
    const url = event.url ?? event.error.url ?? event.error.resource;
    const message = event.error.message || "Mapbox reported an error.";
    this.recordError(
      source ?? "map",
      {
        message,
        detail: JSON.stringify({ source, status, url, error: event.error.message }, null, 2),
        source,
        status,
        url,
      },
      source ? `source:${source}` : diagnosticResourceKey(url, message),
    );
  };
  /**
   * A source error is stored under the source id and must not outlive the
   * failure: Mapbox emits `sourcedata` for metadata, visibility and error
   * changes too, so only a completed `content` load clears the entry.
   */
  private onSourceData = (event: {
    sourceId?: string;
    sourceDataType?: "metadata" | "content" | "visibility" | "error";
    isSourceLoaded?: boolean;
  }) => {
    if (event.sourceId && event.sourceDataType === "content" && event.isSourceLoaded) {
      this.clearError(event.sourceId);
      // A sync deferred while this source was still loading is otherwise only
      // retried on `idle`, which a map with an animated canvas source (the Sun
      // plugin's night mask) or a render loop never reaches — so a layer added
      // during any tile fetch would stay off the map for good.
      this.flushLayers();
    }
  };
  private styleLoaded = () => {
    const map = this.map;
    if (!map) return;
    this.plans.clear();
    this.previous.clear();
    this.errors.clear();
    this.reportedDiagnosticKeys.clear();
    this.basemap = structuredClone(map.getStyle()?.layers ?? []);
    this.textFont = resolveTextFontFromStyleLayers(
      this.basemap as { type: string; layout?: Record<string, unknown> }[],
      DEFAULT_MAPBOX_TEXT_FONT,
    );
    if (this.preferences) this.applyMapPreferences(this.preferences);
    this.applyBasemap();
    this.setBlankBackgroundColor(this.blankColor);
    // A fresh style dropped any previous native terrain source, so pending
    // source swaps are already superseded and retired COG DEM bindings can be released.
    this.terrainSourcePending = false;
    this.terrainRestorePending = false;
    this.releaseRetiredCogDems();
    this.setTerrainEnabled(this.terrain);
    this.syncLayers(this.layers);
    this.syncFeatureHighlight();
    if (this.layerControlVisible) this.layerControlHost.add();
  };
  // Plugins can add native style layers directly (outside the layer store);
  // refresh the layer control on style changes so internal-flagged layers are
  // excluded reactively (debounced by the host).
  private onStyleData = () => {
    this.layerControlHost.scheduleStyleRefresh();
  };
  destroy(): void {
    if (!this.map) return;
    this.styleRequest++;
    this.stopCamera();
    for (const dispose of this.disposers) dispose();
    this.disposers.clear();
    this.map.off("style.load", this.styleLoaded);
    this.map.off("error", this.onError);
    this.map.off("sourcedata", this.onSourceData);
    this.map.off("idle", this.flushLayers);
    this.map.off("zoomend", this.onZoomEnd);
    this.map.off("styledata", this.onStyleData);
    this.layerControlHost.destroy();
    // Leave no stale names behind for whichever engine mounts next — but only
    // for the pane that owns the bridge; see `ownsLayerLabels`.
    if (this.ownsLayerLabels) clearLayerLabels();
    this.cogDemGeneration++;
    this.terrainSourcePending = false;
    this.terrainRestorePending = false;
    this.releaseRetiredCogDems();
    this.cogDemTileBinding?.unregister();
    this.cogDemTileBinding = null;
    this.cogDemRegistration?.dispose();
    this.cogDemRegistration = null;
    this.cogDemUrl = null;
    unregisterAllGeoJsonVtSourcesForOwner(this.map);
    this.map.remove();
    this.pluginControls.clear();
    this.builtInControls.clear();
    this.compassControl = null;
    this.globeControl = null;
    this.scaleControl = null;
    this.map = null;
    this.surface = null;
    this.plans.clear();
    this.previous.clear();
  }
  readView(): MapViewState {
    const map = this.map;
    return map
      ? {
          center: map.getCenter().toArray(),
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch(),
          ...(this.getViewBounds() ? { bbox: this.getViewBounds()! } : {}),
        }
      : { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 };
  }
  applyView(view: MapViewState): void {
    const old = this.readView();
    if (
      Math.abs(old.center[0] - view.center[0]) < 1e-8 &&
      Math.abs(old.center[1] - view.center[1]) < 1e-8 &&
      Math.abs(old.zoom - view.zoom) < 1e-8 &&
      old.bearing === view.bearing &&
      old.pitch === view.pitch
    )
      return;
    this.map?.jumpTo(this.constrainView(view));
  }
  easeToView(view: MapViewState): void {
    this.map?.easeTo(this.constrainView(view));
  }
  /**
   * Clamp a view to the project's zoom, pitch and world-copy preferences ahead
   * of the camera move, as the MapLibre engine does: the native constraints
   * still enforce the limits, but correcting an out-of-range saved camera
   * after the jump shows as a one-frame snap.
   */
  private constrainView(view: MapViewState): {
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
  } {
    const p = this.preferences;
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    const minZoom = p ? clamp(p.minZoom, 0, 24) : 0;
    const maxZoom = p ? Math.max(minZoom, clamp(p.maxZoom, 0, 24)) : 24;
    return {
      center: [
        !p || p.renderWorldCopies ? view.center[0] : clamp(view.center[0], -180, 180),
        clamp(view.center[1], -85, 85),
      ],
      zoom: clamp(view.zoom, minZoom, maxZoom),
      bearing: view.bearing,
      pitch: clamp(view.pitch, 0, p ? clamp(p.maxPitch, 0, 85) : 85),
    };
  }
  readCameraAltitude(): number | null {
    const p = this.map?.getFreeCameraOptions().position;
    return p ? p.toAltitude() : null;
  }
  readTerrainElevation(lngLat?: [number, number]): number | null {
    if (!this.map) return null;
    if (this.readProjection() === "globe") return 0;
    if (!this.isTerrainEnabled() && !this.map.getTerrain?.()) return 0;
    try {
      // Matches readCameraAltitude(), which reports Mapbox Earth-datum metres
      // without planetary body radius scaling.
      const target = lngLat ?? this.map.getCenter();
      const raw = this.map.queryTerrainElevation(target);
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
      // When no DEM tile is loaded at the center, Mapbox may still retain the
      // camera's last center elevation offset on transform._centerAltitude.
      if (!lngLat) {
        const host = this.map as { transform?: { _centerAltitude?: number } };
        const retained = host.transform?._centerAltitude;
        if (typeof retained === "number" && Number.isFinite(retained)) return retained;
      }
      return null;
    } catch {
      return null;
    }
  }
  flyTo(camera: FlyToCamera): void {
    this.map?.flyTo({ duration: 800, ...camera });
  }
  flyToView(location: StoryChapterLocation): void {
    const map = this.map;
    if (!map) return;
    // A fresh token, so this preview's moveend can't satisfy a chapter's
    // pending rotate-on-settle listener, which is detached as superseded.
    const token = ++this.storyCameraToken;
    if (this.pendingStoryRotate) {
      map.off("moveend", this.pendingStoryRotate);
      this.pendingStoryRotate = null;
    }
    map.flyTo(storyCameraOptions(location), { storyCameraToken: token });
  }
  applyStoryChapterCamera(
    location: StoryChapterLocation,
    animation: StoryChapterAnimation = "flyTo",
    rotate = false,
    onArrive?: () => void,
  ): void {
    const map = this.map;
    if (!map) {
      onArrive?.();
      return;
    }
    const token = ++this.storyCameraToken;
    if (this.pendingStoryRotate) {
      map.off("moveend", this.pendingStoryRotate);
      this.pendingStoryRotate = null;
    }
    if (!rotate && !onArrive) {
      map[animation](
        { ...storyCameraOptions(location), duration: 800 },
        { storyCameraToken: token },
      );
      return;
    }
    const onMoveEnd = (event: mapboxgl.MapEventOf<"moveend"> & { storyCameraToken?: number }) => {
      if (event.storyCameraToken !== token) return;
      map.off("moveend", onMoveEnd);
      if (this.pendingStoryRotate === onMoveEnd) this.pendingStoryRotate = null;
      if (this.storyCameraToken !== token || !this.map) return;
      onArrive?.();
      if (rotate && this.storyCameraToken === token && this.map) {
        this.map.rotateTo(this.map.getBearing() + 180, {
          duration: 30000,
          easing: (time) => time,
        });
      }
    };
    // Listen before moving: jumpTo fires its moveend synchronously.
    this.pendingStoryRotate = onMoveEnd;
    map.on("moveend", onMoveEnd);
    map[animation]({ ...storyCameraOptions(location), duration: 800 }, { storyCameraToken: token });
  }
  zoomIn(): void {
    this.map?.zoomIn();
  }
  zoomOut(): void {
    this.map?.zoomOut();
  }
  resetNorth(): void {
    if (this.map) resetOrientation(this.map, { bearing: 0 });
  }
  resetNorthPitch(): void {
    if (this.map) resetOrientation(this.map, { bearing: 0, pitch: 0 });
  }
  resetPitch(): void {
    if (this.map) resetOrientation(this.map, { pitch: 0 });
  }
  fitBounds(bounds: MapExtent, options?: FitBoundsOptions): void {
    const map = this.map;
    if (!map) return;
    if (bounds.some((value) => !Number.isFinite(value))) return;
    // A degenerate point-sized box cannot be fit; fly to the point instead.
    if (bounds[0] === bounds[2] && bounds[1] === bounds[3]) {
      const pointZoom = Math.max(map.getZoom(), 14);
      const zoom =
        options?.maxZoom !== undefined ? Math.min(pointZoom, options.maxZoom) : pointZoom;
      map.flyTo({
        center: [bounds[0], bounds[1]],
        zoom,
        duration: 800,
        ...(options?.pitch === undefined ? {} : { pitch: options.pitch }),
      });
      return;
    }
    // An extent wider than the hemisphere a globe can show has no camera that
    // contains it, and mapbox-gl's globe fit answers one of those by zooming
    // *in*, leaving the data behind the horizon. Cap those at the flat-map
    // zoom so they settle on a whole-globe view instead; narrower fits are
    // untouched. (Same rule the MapLibre engine applies.)
    const padding = options?.padding ?? FIT_BOUNDS_PADDING;
    const maxZoom = globeSafeMaxZoom(bounds, this.getViewportSize(), padding, options?.maxZoom);
    map.fitBounds(
      [
        [bounds[0], bounds[1]],
        [bounds[2], bounds[3]],
      ],
      {
        padding,
        duration: 800,
        ...(maxZoom === null ? {} : { maxZoom }),
        ...(options?.pitch === undefined ? {} : { pitch: options.pitch }),
      },
    );
  }
  fitLayer(layer: GeoLibreLayer): boolean {
    // getLayerBounds already falls through to layer.source.bounds →
    // layer.metadata.bounds with the same finite-number check, so the only
    // additions for Mapbox are the source *plan* bounds (the id of the compiled
    // native source), which getLayerBounds cannot reach, and, for a bare
    // vector-tile template with no bounds at all, its loaded features' extent.
    const map = this.map;
    const bounds =
      getLayerBounds(layer) ??
      this.getLayerSourceBounds(layer) ??
      loadedVectorTileFeatureBounds(map, layer, this.getLayerSourceIds(layer));
    if (bounds) {
      this.fitBounds(bounds);
      return true;
    }
    if (!map) return false;
    const center = layer.metadata.center;
    if (
      Array.isArray(center) &&
      center.length >= 2 &&
      center.slice(0, 2).every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      map.flyTo({
        center: [center[0] as number, center[1] as number],
        zoom: typeof layer.metadata.zoom === "number" ? layer.metadata.zoom : 16,
        // Match MapController.fitLayer: a tileset is looked at in perspective.
        ...(layer.type === "3d-tiles" ? { pitch: Math.max(map.getPitch(), 60) } : {}),
      });
      return true;
    }
    return false;
  }
  /** The map viewport in CSS pixels, or null when the canvas has not been
   * laid out yet — a zero size would make any derived ceiling nonsense. */
  private getViewportSize(): { width: number; height: number } | null {
    const canvas = this.map?.getCanvas();
    const width = canvas?.clientWidth ?? 0;
    const height = canvas?.clientHeight ?? 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  /** The native source ids a layer's compiled plan draws from. */
  private getLayerSourceIds(layer: GeoLibreLayer): string[] {
    const plan = this.plans.get(layer.id);
    return plan ? [plan.sourceId, ...Object.keys(plan.additionalSources ?? {})] : [];
  }
  /** Bounds a layer advertises about itself from its source, if any. */
  private getLayerSourceBounds(layer: GeoLibreLayer): [number, number, number, number] | null {
    const map = this.map;
    for (const id of this.getLayerSourceIds(layer)) {
      const source = map?.getSource(id) as
        | { bounds?: [number, number, number, number] }
        | undefined;
      const bounds = normalizeLayerBounds(source?.bounds);
      if (bounds) return bounds;
    }
    return null;
  }
  readProjection(): MapProjection {
    return this.map?.getProjection().name === "globe" ? "globe" : "mercator";
  }
  applyMapPreferences(p: MapPreferences): void {
    this.preferences = p;
    const map = this.map;
    if (!map) return;
    // Clear old constraints before applying a disjoint new zoom interval.
    map.setMinZoom(0);
    map.setMaxZoom(24);
    map.setMaxZoom(Math.min(24, Math.max(0, p.maxZoom)));
    map.setMinZoom(Math.min(map.getMaxZoom(), Math.max(0, p.minZoom)));
    map.setMaxPitch(Math.min(85, Math.max(0, p.maxPitch)));
    map.setMaxBounds(
      p.restrictBounds
        ? [
            [p.bounds[0], p.bounds[1]],
            [p.bounds[2], p.bounds[3]],
          ]
        : null!,
    );
    map.setRenderWorldCopies(p.renderWorldCopies);
    const prevProjection = this.readProjection();
    map.setProjection(p.projection);
    if (this.readProjection() !== prevProjection) notifyMapDisplayCrsChange();
    // mapbox-gl announces neither change through an event the controls could
    // watch, so tell them directly.
    this.globeControl?.update();
    this.scaleControl?.setUnit(p.scaleUnit);
    this.setTerrainEnabled(p.terrainEnabled);
    // The side labels are in the scale bar's unit system.
    if (this.edgeLengthsEnabled && this.highlightedFeatures.length > 0) this.syncEdgeLengths();
  }
  syncLayers(layers: GeoLibreLayer[]): void {
    this.layers = layers;
    const map = this.map;
    this.syncPending = true;
    if (!map?.isStyleLoaded()) return;
    this.syncPending = false;
    void this.bufferResync.afterSync(layers);
    const ids = new Set(layers.map((layer) => layer.id));
    for (const id of this.plans.keys()) if (!ids.has(id)) this.removeLayer(id);
    // A control-rendered row that leaves the store mid-story gets its paint
    // back now; a later row under the same id starts from the control's
    // paint at that time, not from this snapshot.
    for (const id of [...this.storyPaintBackups.keys()])
      if (!ids.has(id)) this.restoreControlLayerPaint(id);
    for (const key of this.errors.keys())
      if (key.startsWith("layer:") && !ids.has(key.slice(6))) this.clearError(key);
    // The app-owned overlays are never touched by this loop, so the anchor that
    // keeps project layers beneath them is resolved once per sync.
    const beforeOverlay = map
      .getStyle()
      ?.layers?.find((candidate) => isOverlayLayerId(candidate.id))?.id;
    // Store order is topmost first. Add and move in reverse so overlays agree
    // with the layer panel, including after a style swap or drag reorder.
    for (const original of [...layers].reverse()) {
      try {
        // The plugin controls own these layers and synchronize their display
        // settings from the store. They synchronize custom renderers separately
        // from native sources; the ones that also draw native style layers get
        // the store's visibility and opacity mirrored onto those, as MapLibre's
        // layer-sync does for every external native layer.
        // A story chapter's transient opacity applies to plugin-owned layers too.
        const opacity = this.storyOpacities.get(original.id);
        const layer = opacity === undefined ? original : { ...original, opacity };
        if (isMapboxPluginLayer(original)) {
          this.removeLayer(original.id);
          this.mirrorPluginLayerState(layer);
          continue;
        }
        if (!original.visible) this.clearError(`layer:${original.id}`);
        // A Z-aware deck.gl overlay owns this representation on both GL
        // engines. Compiling the same GeoJSON into flat Mapbox layers would
        // draw every feature twice.
        if (
          original.type === "geojson" &&
          original.geojson &&
          styleValue(original.style, "elevation3dEnabled") === true &&
          geojsonHasZCoordinates(original.geojson)
        ) {
          this.removeLayer(original.id);
          this.clearError(`layer:${original.id}`);
          continue;
        }
        const plan = compileMapboxLayer(layer, { textFont: this.textFont, zoom: map.getZoom() });
        const previous = this.previous.get(layer.id);
        const oldPlan = this.plans.get(layer.id);
        const sourceChanged = mapboxSourceNeedsRebuild(previous, layer, oldPlan, plan);
        if (sourceChanged) this.removeLayer(layer.id);
        else if (oldPlan) {
          // A companion source that went away or changed shape (the dedup
          // label points appearing as a filter clears, say) is swapped on its
          // own, with only the style layers that read it; the layer's other
          // style layers stay as they are.
          for (const [id, old] of Object.entries(oldPlan.additionalSources ?? {})) {
            const next = plan.additionalSources?.[id];
            if (next && sourcesShapeKey({ [id]: next }) === sourcesShapeKey({ [id]: old }))
              continue;
            for (const spec of oldPlan.layers)
              if ("source" in spec && spec.source === id && map.getLayer(spec.id))
                map.removeLayer(spec.id);
            if (map.getSource(id)) map.removeSource(id);
            this.clearError(id);
          }
        }
        for (const [id, source] of Object.entries(plan.additionalSources ?? {})) {
          if (!map.getSource(id)) map.addSource(id, source);
          else if (
            source.type === "geojson" &&
            oldPlan?.additionalSources?.[id]?.type === "geojson" &&
            (oldPlan.additionalSources[id] as mapboxgl.GeoJSONSourceSpecification).data !==
              source.data
          ) {
            // A companion GeoJSON source (the dedup label points) got new data.
            (map.getSource(id) as mapboxgl.GeoJSONSource).setData(source.data!);
          }
        }
        if (!map.getSource(plan.sourceId)) map.addSource(plan.sourceId, plan.source);
        else if (
          plan.source.type === "geojson" &&
          (previous?.geojson !== layer.geojson ||
            previous?.source !== layer.source ||
            // A clustered layer's data is its GeoJSON narrowed by the authored
            // filters, so a filter edit changes the data without a new layer.
            (oldPlan?.source.type === "geojson" && oldPlan.source.data !== plan.source.data))
        ) {
          (map.getSource(plan.sourceId) as mapboxgl.GeoJSONSource).setData(plan.source.data!);
        }
        const wanted = new Set(plan.layers.map((spec) => spec.id));
        for (const old of oldPlan?.layers ?? [])
          if (!wanted.has(old.id) && map.getLayer(old.id)) map.removeLayer(old.id);
        for (const spec of plan.layers) {
          const oldSpec = oldPlan?.layers.find((s) => s.id === spec.id);
          const old = map.getLayer(spec.id);
          // A style layer's type and source are fixed once added.
          if (
            old &&
            (old.type !== spec.type ||
              ("source" in spec && "source" in old && old.source !== spec.source))
          )
            map.removeLayer(spec.id);
          if (!map.getLayer(spec.id)) map.addLayer(spec);
          else if (JSON.stringify(oldSpec) !== JSON.stringify(spec)) {
            for (const [key, value] of Object.entries(spec.paint ?? {}))
              map.setPaintProperty(spec.id, key as keyof mapboxgl.AnyPaint, value);
            for (const [key, value] of Object.entries(spec.layout ?? {}))
              map.setLayoutProperty(spec.id, key as keyof mapboxgl.AnyLayout, value);
            // A property the new plan dropped (a cleared label priority, say)
            // goes back to its default rather than keeping its last value.
            for (const key of Object.keys(oldSpec?.paint ?? {}))
              if (!(key in (spec.paint ?? {})))
                map.setPaintProperty(spec.id, key as keyof mapboxgl.AnyPaint, undefined);
            for (const key of Object.keys(oldSpec?.layout ?? {}))
              if (!(key in (spec.layout ?? {})))
                map.setLayoutProperty(spec.id, key as keyof mapboxgl.AnyLayout, undefined);
            if ("filter" in spec) map.setFilter(spec.id, spec.filter ?? null);
            map.setLayerZoomRange(spec.id, spec.minzoom ?? 0, spec.maxzoom ?? 24);
          }
          map.moveLayer(spec.id, beforeOverlay);
        }
        this.plans.set(layer.id, plan);
        this.previous.set(layer.id, original);
        this.clearError(`layer:${layer.id}`);
      } catch (error) {
        this.removeLayer(original.id, { preserveError: true });
        if (original.visible) {
          const message = `${original.name}: ${redactMapboxError(String(error))}`;
          this.recordError(`layer:${original.id}`, {
            message,
            detail: `Mapbox could not compile or synchronize layer ${original.id}.`,
            source: original.name,
          });
        }
      }
    }
    removeUnusedValueArrowImages(map, layers);
    this.publishLayerDisplayNames(layers);
    this.layerControlHost.refresh();
    this.layerControlHost.syncState();
  }
  /**
   * Publish what each style layer on this map should be called, so a control
   * that lists style layers can show the name the Layers panel shows.
   *
   * The Layer Swipe panel is the one that needs it: it drives its two sides by
   * style layer id, and this engine compiles a store layer into
   * `geolibre-mapbox-<id>-<sourceLayer>-<kind>` rows, which is not a name to
   * put in front of anyone. MapLibre's controller publishes the same bridge for
   * its own id scheme — without this the panel fell back to the raw ids on
   * Mapbox while showing "Counties Polygons" on MapLibre.
   *
   * A layer's style layers are taken from the plan the engine compiled for it,
   * plus the ids a plugin registered itself — never by matching the
   * `geolibre-mapbox-<id>-` prefix against the whole style, which would let a
   * layer named `a` claim the rows of one named `a-b`. Both are then filtered
   * against the live style, so a layer is not named before its rows exist.
   */
  private publishLayerDisplayNames(layers: GeoLibreLayer[]): void {
    const map = this.map;
    if (!map || !this.ownsLayerLabels) return;
    let present: Set<string>;
    try {
      present = new Set((map.getStyle()?.layers ?? []).map((styleLayer) => styleLayer.id));
    } catch {
      // getStyle throws while a style is loading; the next sync republishes.
      return;
    }

    const entries: Array<readonly [string, string]> = [];
    for (const layer of layers) {
      const prefix = `${mapboxSourceId(layer.id)}-`;
      // Companion layers (masks, generator shapes, decorations, dedup labels)
      // are not the layer's own, so no control lists them, as on MapLibre.
      const planned =
        this.plans
          .get(layer.id)
          ?.layers.filter((spec) => !isInternalMapboxLayer(spec))
          .map((spec) => spec.id) ?? [];
      const native = Array.isArray(layer.metadata?.nativeLayerIds)
        ? layer.metadata.nativeLayerIds.filter((id): id is string => typeof id === "string")
        : [];
      const own = [...new Set([...planned, ...native])].filter((id) => present.has(id));
      for (const id of own) {
        // The kind is the last segment either way —
        // `geolibre-mapbox-<layerId>-<sourceLayer>-<kind>` for a layer this
        // engine compiled, and whatever a plugin named its own rows for one it
        // only adopted. Taking it from the id in both cases is what lets a
        // plugin that registered several native layers get a distinct name per
        // row, as MapLibre's `nativeLayerSuffix` does for the same case.
        const suffix = (id.startsWith(prefix) ? id.slice(prefix.length) : id).split("-").pop();
        entries.push([id, styleLayerLabel(layer, suffix, own.length)]);
      }
    }
    // Last, so this synthetic row always wins over a layer that happens to
    // share the id — the same ordering MapController uses.
    entries.push([BASEMAP_LABEL_KEY, this.backgroundLabel]);
    publishLayerLabels(entries);
  }
  /**
   * Apply a plugin-owned store layer's visibility and paint to the native
   * style layers its plugin registered under `metadata.nativeLayerIds` (the
   * Time Slider's and Timelapse's rasters, Mapillary's coverage lines, for
   * instance), the way MapLibre's layer-sync (`setExternalNativeLayerPaint`)
   * does: the whole paint object from the shared builders, so the Style
   * panel's colour/width/radius edits land and the store opacity scales the
   * style's own opacity instead of replacing it. Layers the plugin draws
   * outside the style (deck.gl overlays) have no such ids, or none the style
   * knows, and are left alone; so is paint when the control declares it owns
   * it (`metadata.controlOwnsPaint`).
   */
  private mirrorPluginLayerState(layer: GeoLibreLayer): void {
    const map = this.map;
    const ids = layer.metadata.nativeLayerIds;
    if (!map || !Array.isArray(ids)) return;
    const style = { ...DEFAULT_LAYER_STYLE, ...layer.style };
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const native = map.getLayer(id);
      if (!native) continue;
      const visibility = layer.visible ? "visible" : "none";
      if (map.getLayoutProperty(id, "visibility") !== visibility)
        map.setLayoutProperty(id, "visibility", visibility);
      // A control that paints its own layers (`controlOwnsPaint`), or renders
      // them outright from its own panel state (`customLayerType`, the
      // ordering-only path on MapLibre: Overture Maps), keeps its paint; the
      // store's opacity reaches it through the plugin's own store sync. A
      // story chapter's transient opacity is the one exception, applied (and
      // taken back) directly, as MapLibre's `setStoryLayerOpacity` does.
      if (layer.metadata.controlOwnsPaint === true || controlRendersLayer(layer)) {
        this.applyStoryOpacityToControlLayer(layer.id, id, native.type);
        continue;
      }
      const paint =
        native.type === "raster"
          ? rasterPaint(style, layer.opacity)
          : native.type === "fill"
            ? fillPaint(style, layer.opacity)
            : native.type === "line"
              ? linePaint(style, layer.opacity)
              : native.type === "circle"
                ? circlePaint(style, layer.opacity)
                : null;
      if (!paint) continue;
      // Mapbox's map.getLayer serializes a fresh copy on every call, so the
      // style's own layer object stands in for the layer's identity. Without
      // it nothing is owned and nothing is reset (see OwnedPaintResets).
      const lookup = (layerId: string): object | undefined =>
        (
          map as unknown as { style?: { getOwnLayer?: (id: string) => object | undefined } }
        ).style?.getOwnLayer?.(layerId) ?? undefined;
      // A `null` from withPaintResets is the reset of a property the style no
      // longer sets (a dash cleared back to solid); setPaintProperty takes it.
      for (const [property, value] of Object.entries(withPaintResets(native.type, paint))) {
        if (value === undefined || property.endsWith("-layer-opacity")) continue;
        // As on MapLibre (`setExternalNativeLayerPaint`): a reset only clears a
        // value GeoLibre wrote, never the plugin's own (its dashes).
        if (value === null && !this.ownedPaintResets.mayReset(lookup, id, property)) continue;
        const key = property as keyof mapboxgl.AnyPaint;
        try {
          // An unset property reads back as undefined; compare it as null so a
          // reset that already happened is not repeated on every sync.
          if (JSON.stringify(map.getPaintProperty(id, key) ?? null) !== JSON.stringify(value)) {
            map.setPaintProperty(id, key, value as mapboxgl.AnyPaint[keyof mapboxgl.AnyPaint]);
            if (value !== null) this.ownedPaintResets.recordWrite(lookup, id, property);
          }
        } catch {
          // A control's native layers can be heterogeneous; skip a paint
          // property that does not apply to this one.
        }
      }
    }
  }
  /**
   * Replace a control-owned native layer's opacity with the active story
   * chapter's value, remembering the control's own paint the first time, and
   * put that paint back once the chapter opacity is cleared.
   */
  private applyStoryOpacityToControlLayer(layerId: string, nativeId: string, type: string): void {
    const map = this.map;
    if (!map) return;
    const story = this.storyOpacities.get(layerId);
    const props = STORY_OPACITY_PAINT_PROPERTIES[type] ?? [];
    const backups = this.storyPaintBackups.get(layerId);
    const saved = backups?.get(nativeId);
    if (story === undefined) {
      this.restoreControlLayerPaint(layerId, nativeId);
      return;
    }
    const backup = saved ?? new Map<string, unknown>();
    for (const prop of props) {
      const key = prop as keyof mapboxgl.AnyPaint;
      if (!backup.has(prop)) backup.set(prop, map.getPaintProperty(nativeId, key));
      try {
        if (map.getPaintProperty(nativeId, key) !== story)
          map.setPaintProperty(nativeId, key, story as never);
      } catch {
        // A property this native layer does not carry.
      }
    }
    if (!backups) this.storyPaintBackups.set(layerId, new Map([[nativeId, backup]]));
    else backups.set(nativeId, backup);
  }
  /**
   * Hand a control-owned native layer (or all of a store layer's) the paint it
   * carried before a story fade, and forget the snapshot.
   */
  private restoreControlLayerPaint(layerId: string, nativeId?: string): void {
    const map = this.map;
    const backups = this.storyPaintBackups.get(layerId);
    if (!backups) return;
    for (const [id, saved] of backups) {
      if (nativeId !== undefined && id !== nativeId) continue;
      if (map?.getLayer(id)) {
        for (const [prop, value] of saved) {
          try {
            map.setPaintProperty(id, prop as keyof mapboxgl.AnyPaint, value as never);
          } catch {
            // The control may have replaced the layer meanwhile; its own paint
            // then already applies.
          }
        }
      }
      backups.delete(id);
    }
    if (backups.size === 0) this.storyPaintBackups.delete(layerId);
  }
  private removeLayer(id: string, options: { preserveError?: boolean } = {}): void {
    const plan = this.plans.get(id),
      map = this.map;
    if (map && plan) {
      for (const spec of [...plan.layers].reverse())
        if (map.getLayer(spec.id)) map.removeLayer(spec.id);
      if (map.getSource(plan.sourceId)) map.removeSource(plan.sourceId);
      for (const id of Object.keys(plan.additionalSources ?? {})) {
        if (map.getSource(id)) map.removeSource(id);
      }
    }
    this.plans.delete(id);
    this.previous.delete(id);
    if (!options.preserveError) this.clearError(`layer:${id}`);
    if (plan) this.clearError(plan.sourceId);
    for (const id of Object.keys(plan?.additionalSources ?? {})) this.clearError(id);
  }
  waitAndSyncLayers(layers: GeoLibreLayer[]): void {
    this.syncLayers(layers);
  }
  /**
   * Style layer ids on the map that render a project layer: the ones this
   * engine compiled for it, plus the ones a plugin registered for a
   * control-drawn layer (`metadata.nativeLayerIds`), which has no plan at all.
   * MapLibre resolves the same pair through `getCandidateStyleLayers`.
   *
   * Wider than {@link nativeLayerIds}, which answers the layer control and so
   * deliberately names only the rows this engine owns; the live-source readers
   * and story fades below need the plugin-registered ones too, or they miss
   * every control-drawn layer.
   */
  private candidateLayerIds(layer: GeoLibreLayer): string[] {
    const map = this.map;
    if (!map) return [];
    const planned = (this.plans.get(layer.id)?.layers ?? []).map((spec) => spec.id);
    const native = Array.isArray(layer.metadata.nativeLayerIds)
      ? layer.metadata.nativeLayerIds.filter((id): id is string => typeof id === "string")
      : [];
    return [...new Set([...planned, ...native])].filter((id) => Boolean(map.getLayer(id)));
  }

  /** The source id a style layer reads, when it names one. */
  private styleLayerSourceId(nativeId: string): string | null {
    const styleLayer = this.map?.getLayer(nativeId);
    const sourceId =
      styleLayer && "source" in styleLayer
        ? (styleLayer as { source?: unknown }).source
        : undefined;
    return typeof sourceId === "string" ? sourceId : null;
  }

  /**
   * The distinct sources behind a project layer's style layers, in draw order.
   * Deduplicated because a layer usually compiles to several style layers over
   * one source (a fill and its outline), and the readers below would otherwise
   * serialize, or re-fetch, the same source once per row.
   */
  private candidateSourceIds(layer: GeoLibreLayer): string[] {
    return [
      ...new Set(
        this.candidateLayerIds(layer)
          .map((nativeId) => this.styleLayerSourceId(nativeId))
          .filter((sourceId): sourceId is string => sourceId !== null),
      ),
    ];
  }

  /**
   * Resolve a layer's rendered GeoJSON from its live Mapbox source.
   *
   * The store record only carries inline GeoJSON for layers added from
   * in-memory data; a URL-backed layer and a layer a plugin draws itself keep
   * their features only in the source, so the story-map HTML export would drop
   * them (#936). MapLibre asks its worker for the parsed collection through
   * `GeoJSONSource.getData()`; mapbox-gl has no such call, so a source set from
   * an object is read back through `serialize()` and a URL-backed one is
   * fetched from the same URL the source loaded (the browser cache normally
   * answers it).
   *
   * @param id GeoLibre store layer id.
   * @returns The source's FeatureCollection, or null when it has none.
   */
  async getLayerGeoJson(id: string): Promise<FeatureCollection | null> {
    const map = this.map;
    const layer = this.layers.find((candidate) => candidate.id === id);
    if (!map || !layer) return layer?.geojson ?? null;
    for (const sourceId of this.candidateSourceIds(layer)) {
      const source = map.getSource(sourceId);
      if (source?.type !== "geojson") continue;
      let data: unknown;
      try {
        data = (source as mapboxgl.GeoJSONSource).serialize().data;
      } catch {
        // A source still being set up cannot be serialized; try the next one.
        continue;
      }
      if (data && typeof data === "object" && "features" in data) return data as FeatureCollection;
      // A URL-backed source keeps only the URL. Only http(s) is fetched back:
      // a `data:`/`blob:` URL would already have been an object above, and an
      // app-internal protocol has no fetchable body.
      if (typeof data === "string" && /^https?:\/\//i.test(data)) {
        try {
          const response = await fetch(data);
          if (!response.ok) continue;
          const parsed: unknown = await response.json();
          if (parsed && typeof parsed === "object" && "features" in parsed)
            return parsed as FeatureCollection;
        } catch {
          // Offline, CORS, or unparseable: fall through so the export simply
          // omits this layer's features, as MapLibre does when its source has
          // no usable data.
        }
      }
    }
    return layer.geojson ?? null;
  }
  /**
   * Read the live Mapbox raster source spec backing a project layer.
   *
   * Service-backed rasters a plugin registers (the Time Slider's and
   * Timelapse's frames) carry no tile or TileJSON URL in their store record and
   * have no compiled plan, so the story-map export could only inline them by
   * reading the source back off the map (#1272). Only http(s) URLs are
   * returned, matching MapController: a source backed by an app-internal
   * protocol cannot load in a standalone page.
   *
   * @param id GeoLibre store layer id.
   * @returns The serialized raster source spec, or null when the layer has no
   *   embeddable raster source.
   */
  getLayerRasterSource(id: string): Record<string, unknown> | null {
    const map = this.map;
    const layer = this.layers.find((candidate) => candidate.id === id);
    if (!map || !layer) return null;
    const httpUrl = (value: unknown): value is string =>
      typeof value === "string" && /^https?:\/\//i.test(value);
    for (const sourceId of this.candidateSourceIds(layer)) {
      const source = map.getSource(sourceId);
      if (source?.type !== "raster") continue;
      let spec: Record<string, unknown> | undefined;
      try {
        spec = (source as mapboxgl.RasterTileSource).serialize() as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!spec || typeof spec !== "object") continue;
      // Prefer the TileJSON `url` over `tiles`, as MapController does: it is
      // the stable endpoint, rather than a resolved tile template that can
      // embed a time-limited token.
      if (httpUrl(spec.url)) {
        const { tiles: _tiles, ...rest } = spec;
        return rest;
      }
      const tiles = Array.isArray(spec.tiles) ? spec.tiles.filter(httpUrl) : [];
      if (tiles.length > 0) {
        const { url: _url, ...rest } = spec;
        return { ...rest, tiles };
      }
    }
    return null;
  }
  setStyle(url: string): void {
    this.setResolvedStyle(url);
  }
  /** Accepts GeoLibre's expanded inline basemaps without persisting an engine-specific style. */
  setResolvedStyle(style: string | mapboxgl.StyleSpecification): void {
    const request = ++this.styleRequest;
    const apply = (prepared: string | mapboxgl.StyleSpecification) => {
      if (!this.map || request !== this.styleRequest) return;
      this.errors.clear();
      this.reportedDiagnosticKeys.clear();
      this.plans.clear();
      this.previous.clear();
      // The new style carries none of the old style layers, so the fade
      // transitions recorded against them are gone with it.
      this.storyTransitions.clear();
      this.layerControlHost.remove();
      this.map.setStyle(prepared, {
        diff: false,
        localFontFamily: null,
        localIdeographFontFamily: "sans-serif",
      });
    };
    if (!isMapboxStandard(style)) {
      apply(style);
      return;
    }
    void prepareMapboxStandard(style, this.accessToken)
      .then(apply)
      .catch((error: unknown) => {
        if (this.map && request === this.styleRequest)
          this.onError({
            error: error instanceof Error ? error : new Error(String(error)),
          });
      });
  }
  getBasemapStyleLayerIds(): string[] {
    return this.basemap.map((s) => s.id);
  }
  setBasemapVisible(visible: boolean): void {
    this.basemapVisible = visible;
    this.applyBasemap();
    this.layerControlHost.syncState();
  }
  setBasemapOpacity(opacity: number): void {
    this.basemapOpacity = opacity;
    this.applyBasemap();
    this.layerControlHost.syncState();
  }
  private applyBasemap(): void {
    const map = this.map;
    if (!map?.isStyleLoaded()) {
      this.basemapPending = true;
      return;
    }
    this.basemapPending = false;
    for (const imported of map.getStyle()?.imports ?? []) {
      if (!imported.data?.schema?.[STANDARD_OPACITY]) continue;
      const opacity = this.basemapVisible ? this.basemapOpacity : 0;
      const color =
        this.blankColor ??
        (document.documentElement.classList.contains("dark") ? "#262626" : "#ffffff");
      if (map.getConfigProperty(imported.id, STANDARD_OPACITY) !== opacity)
        map.setConfigProperty(imported.id, STANDARD_OPACITY, opacity);
      if (map.getConfigProperty(imported.id, STANDARD_BLANK_COLOR) !== color)
        map.setConfigProperty(imported.id, STANDARD_BLANK_COLOR, color);
    }
    for (const spec of this.basemap) {
      if (!map.getLayer(spec.id)) continue;
      map.setLayoutProperty(
        spec.id,
        "visibility",
        this.basemapVisible ? (spec.layout?.visibility ?? "visible") : "none",
      );
      const props =
        spec.type === "symbol" ? ["text-opacity", "icon-opacity"] : [`${spec.type}-opacity`];
      if (
        [
          "background",
          "fill",
          "line",
          "circle",
          "symbol",
          "raster",
          "fill-extrusion",
          "heatmap",
        ].includes(spec.type)
      ) {
        for (const prop of props)
          map.setPaintProperty(
            spec.id,
            prop as keyof mapboxgl.AnyPaint,
            arcgisOpacity(
              (spec.paint as Record<string, unknown> | undefined)?.[prop],
              this.basemapOpacity,
            ) as mapboxgl.ExpressionSpecification | number,
          );
      }
    }
  }
  setBlankBackgroundColor(color: string | null): void {
    this.blankColor = color;
    this.applyBasemap();
    if (this.map?.getLayer(BLANK_BACKGROUND_LAYER_ID))
      this.map.setPaintProperty(
        BLANK_BACKGROUND_LAYER_ID,
        "background-color",
        color ?? (document.documentElement.classList.contains("dark") ? "#262626" : "#ffffff"),
      );
  }
  /**
   * Fade a project layer in or out for story-map playback.
   *
   * A chapter changes several layers at once and the presenter replays every
   * change it passes, so this writes the opacity paint of that one layer
   * instead of re-running a whole `syncLayers` per call. `durationMs` becomes
   * the layer's paint transition, as it does on MapLibre: without it mapbox-gl
   * cuts straight to the new opacity and a chapter's fade is a hard switch.
   *
   * @param id GeoLibre store layer id to fade.
   * @param opacity Target opacity, clamped to the 0-1 range.
   * @param durationMs Optional transition duration in milliseconds. Pass 0 for
   *   an instant change; leave undefined to keep the style's own transition.
   */
  setStoryLayerOpacity(id: string, opacity: number, durationMs?: number): void {
    const clamped = Math.min(1, Math.max(0, opacity));
    this.storyOpacities.set(id, clamped);
    const map = this.map;
    const layer = this.layers.find((candidate) => candidate.id === id);
    // Nothing is on the map to fade yet (a chapter replayed before the style
    // finished loading); the next sync picks the stored opacity up.
    if (!map?.isStyleLoaded() || !layer) {
      this.syncLayers(this.layers);
      return;
    }
    for (const nativeId of this.candidateLayerIds(layer))
      this.setStoryOpacityTransition(nativeId, durationMs);
    if (isMapboxPluginLayer(layer)) {
      this.mirrorPluginLayerState({ ...layer, opacity: clamped });
      return;
    }
    // Not compiled yet (or deliberately not compiled, as for a 3D Z layer the
    // deck.gl overlay owns): let the ordinary sync decide what to draw.
    if (!this.plans.has(id)) {
      this.syncLayers(this.layers);
      return;
    }
    let plan: MapboxLayerPlan;
    try {
      plan = compileMapboxLayer(
        { ...layer, opacity: clamped },
        { textFont: this.textFont, zoom: map.getZoom() },
      );
    } catch {
      // The layer does not compile at all; a full sync reports that the usual
      // way instead of failing silently here.
      this.syncLayers(this.layers);
      return;
    }
    for (const spec of plan.layers) {
      if (!map.getLayer(spec.id)) continue;
      const paint = (spec.paint ?? {}) as Record<string, unknown>;
      for (const property of STORY_OPACITY_PAINT_PROPERTIES[spec.type] ?? []) {
        const value = paint[property];
        if (value === undefined) continue;
        try {
          map.setPaintProperty(spec.id, property as keyof mapboxgl.AnyPaint, value as never);
        } catch {
          // A property this style layer does not carry.
        }
      }
    }
    // Keep the remembered plan in step with what the map now shows, or the
    // next `syncLayers` would diff the restored paint against a plan that
    // still holds the pre-fade opacity and skip writing it back. Only the
    // paint was applied here, so the sources stay the ones the map holds: a
    // recompiled clustered source's data was never pushed with setData.
    const applied = this.plans.get(id);
    this.plans.set(
      id,
      applied
        ? { ...plan, source: applied.source, additionalSources: applied.additionalSources }
        : plan,
    );
  }
  /**
   * Give a story fade mapbox-gl's paint transition, so the chapter's duration
   * animates the opacity instead of cutting to it. The `-transition` keys are
   * the same ones MapLibre's `setStoryLayerOpacity` writes.
   */
  private setStoryOpacityTransition(nativeId: string, durationMs: number | undefined): void {
    const map = this.map;
    if (!map || typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0)
      return;
    const type = map.getLayer(nativeId)?.type;
    if (!type) return;
    for (const property of STORY_OPACITY_PAINT_PROPERTIES[type] ?? []) {
      try {
        map.setPaintProperty(
          nativeId,
          `${property}-transition` as keyof mapboxgl.AnyPaint,
          {
            duration: durationMs,
          } as never,
        );
        this.storyTransitions.add(nativeId);
      } catch {
        // A property this style layer does not carry.
      }
    }
  }
  restoreLayerStyles(): void {
    this.stopStoryCamera();
    // Clear the fade transitions first, otherwise the restored opacities
    // animate back in over the last chapter's duration (MapLibre's
    // `restoreLayerStyles` does the same).
    this.setStoryTransitionsInstant();
    this.storyOpacities.clear();
    this.syncLayers(this.layers);
  }
  /** Take the transition back off every style layer a story fade touched. */
  private setStoryTransitionsInstant(): void {
    const map = this.map;
    for (const nativeId of this.storyTransitions) {
      const type = map?.getLayer(nativeId)?.type;
      if (!map || !type) continue;
      for (const property of STORY_OPACITY_PAINT_PROPERTIES[type] ?? []) {
        try {
          map.setPaintProperty(
            nativeId,
            `${property}-transition` as keyof mapboxgl.AnyPaint,
            {
              duration: 0,
            } as never,
          );
        } catch {
          // The layer may have been replaced meanwhile; its own paint applies.
        }
      }
    }
    this.storyTransitions.clear();
  }
  /** Style layer ids currently on the map that render `layer`. */
  private nativeLayerIds(layer: GeoLibreLayer): string[] {
    const map = this.map;
    return (this.plans.get(layer.id)?.layers ?? [])
      .map((spec) => spec.id)
      .filter((id) => Boolean(map?.getLayer(id)));
  }
  identifyFeatures(lngLat: [number, number], layerId?: string): IdentifiedFeature[] {
    const map = this.map;
    if (!map?.isStyleLoaded()) return [];
    const ids = [...this.plans]
      .filter(([id]) => !layerId || id === layerId)
      .flatMap(([id, p]) =>
        p.layers.filter((s) => !isInternalMapboxLayer(s)).map((s) => ({ id: s.id, layerId: id })),
      );
    const byId = new Map(ids.map((s) => [s.id, s.layerId]));
    const queryIds = ids.map((s) => s.id).filter((id) => map.getLayer(id));
    if (!queryIds.length) return [];
    const seen = new Set<string>();
    return map.queryRenderedFeatures(map.project(lngLat), { layers: queryIds }).flatMap((f) => {
      const id = byId.get(f.layer?.id ?? "");
      if (!id) return [];
      const featureId = this.featureIdForLayer(id, f);
      const key = `${id}:${featureId ?? JSON.stringify(f.properties)}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [
        {
          layerId: id,
          featureId,
          properties: f.properties ?? {},
          geometry: f.geometry,
        },
      ];
    });
  }
  /** Resolve the top rendered feature at a screen point to GeoLibre's stable id. */
  featureIdAtPoint(layerId: string, point: { x: number; y: number }): string | null {
    const map = this.map;
    if (!map?.isStyleLoaded()) return null;
    const layer = this.layers.find((candidate) => candidate.id === layerId);
    const queryIds = layer
      ? (this.plans.get(layer.id)?.layers ?? [])
          .filter((spec) => !isInternalMapboxLayer(spec) && this.map?.getLayer(spec.id))
          .map((spec) => spec.id)
      : [];
    if (!queryIds.length) return null;
    const queryable = new Set(queryIds);
    const feature = map
      .queryRenderedFeatures(
        [
          [point.x - 4, point.y - 4],
          [point.x + 4, point.y + 4],
        ],
        { layers: queryIds },
      )
      .find((candidate) => queryable.has(candidate.layer?.id ?? ""));
    return feature ? this.featureIdForLayer(layerId, feature) : null;
  }
  /**
   * Resolve a queried feature's id to the app's `String(feature.id ?? index)`
   * identity. GeoJSON sources are compiled with `generateId`, so Mapbox reports
   * the feature's index in the source data and overwrites any authored id; map
   * it back through the layer's own GeoJSON so selection and highlighting key
   * on the same value as the attribute table.
   *
   * A clustered source indexes the data the plan handed it, which the layer's
   * authored filters may have narrowed (`authoredClusterInput`), so the index
   * is read against that collection and the feature is then located in the
   * layer's own. A cluster bubble aggregates many points and is no feature of
   * the layer, so it has no id to select.
   */
  private featureIdForLayer(
    layerId: string,
    queried: { id?: string | number; properties?: Record<string, unknown> | null },
  ): string | null {
    if (queried.id == null) return null;
    if (queried.properties?.cluster === true) return null;
    const features = this.layers.find((l) => l.id === layerId)?.geojson?.features;
    if (!features) return String(queried.id);
    const source = this.plans.get(layerId)?.source;
    const data = source?.type === "geojson" ? source.data : undefined;
    const indexed =
      data && typeof data === "object" && "features" in data ? data.features : features;
    const index = Number(queried.id);
    const feature = Number.isInteger(index) ? indexed[index] : undefined;
    if (!feature) return String(queried.id);
    if (feature.id != null) return String(feature.id);
    return String(indexed === features ? index : featureIndex(features, feature));
  }
  highlightFeature(
    layer: GeoLibreLayer | undefined,
    featureId: string | string[] | null,
    options?: { fit?: boolean },
  ): void {
    // Adding the highlight source starts asynchronous loading. Preserve the
    // readiness of this request rather than testing again after the write.
    const fit = options?.fit && this.map?.isStyleLoaded();
    const ids = new Set(Array.isArray(featureId) ? featureId : [featureId]);
    this.highlightedFeatures =
      layer?.geojson && featureId !== null
        ? layer.geojson.features.filter((f, i) => ids.has(String(f.id ?? i)))
        : [];
    this.syncFeatureHighlight();
    if (fit && layer && this.highlightedFeatures.length > 0) {
      this.fitLayer({
        ...layer,
        geojson: { type: "FeatureCollection", features: this.highlightedFeatures },
      });
    }
  }
  /** Rebuild the latest selection once source/style loading permits writes. */
  private syncFeatureHighlight(): void {
    const map = this.map;
    if (!map) return;
    if (!map.isStyleLoaded()) {
      this.featureHighlightPending = true;
      return;
    }
    this.featureHighlightPending = false;
    for (const id of HIGHLIGHT_LAYER_IDS) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(HIGHLIGHT_SOURCE_ID)) map.removeSource(HIGHLIGHT_SOURCE_ID);
    if (this.highlightedFeatures.length === 0) {
      this.syncEdgeLengths();
      return;
    }
    const data: FeatureCollection = {
      type: "FeatureCollection",
      features: this.highlightedFeatures,
    };
    map.addSource(HIGHLIGHT_SOURCE_ID, { type: "geojson", data });
    map.addLayer({
      id: HIGHLIGHT_LAYER_IDS[0],
      type: "fill",
      source: HIGHLIGHT_SOURCE_ID,
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": "#facc15", "fill-opacity": 0.25 },
    });
    map.addLayer({
      id: HIGHLIGHT_LAYER_IDS[1],
      type: "line",
      source: HIGHLIGHT_SOURCE_ID,
      paint: { "line-color": "#facc15", "line-width": 4 },
    });
    map.addLayer({
      id: HIGHLIGHT_LAYER_IDS[2],
      type: "circle",
      source: HIGHLIGHT_SOURCE_ID,
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": 10,
        "circle-color": "#facc15",
        "circle-opacity": 0.6,
      },
    });
    this.syncEdgeLengths();
  }
  clearFeatureHighlight(): void {
    this.highlightedFeatures = [];
    this.syncFeatureHighlight();
  }
  setEdgeLengthLabels(enabled: boolean): void {
    if (enabled === this.edgeLengthsEnabled) return;
    this.edgeLengthsEnabled = enabled;
    this.syncEdgeLengths();
  }
  /** Redraw the side labels of the highlighted polygons; see `edge-lengths.ts`. */
  private syncEdgeLengths(): void {
    const map = this.map;
    if (!map) return;
    // `isStyleLoaded()` is false while any source is loading, including the
    // highlight source added just before this call: retry on idle with the
    // latest selection and setting rather than dropping the update.
    if (!map.isStyleLoaded()) {
      this.edgeLengthsPending = true;
      return;
    }
    this.edgeLengthsPending = false;
    if (map.getLayer(EDGE_LENGTH_LAYER_ID)) map.removeLayer(EDGE_LENGTH_LAYER_ID);
    if (map.getSource(EDGE_LENGTH_SOURCE_ID)) map.removeSource(EDGE_LENGTH_SOURCE_ID);
    if (!this.edgeLengthsEnabled || this.highlightedFeatures.length === 0) return;
    const data = edgeLengthLines(this.highlightedFeatures, {
      unit: this.preferences?.scaleUnit ?? "metric",
    });
    if (data.features.length === 0) return;
    map.addSource(EDGE_LENGTH_SOURCE_ID, { type: "geojson", data });
    map.addLayer(edgeLengthLayer(this.textFont) as Parameters<typeof map.addLayer>[0]);
  }
  startManualPlacement(lngLat: [number, number], options: ManualPlacementOptions): () => void {
    if (!this.map) return () => {};
    const marker = new this.gl.Marker({ draggable: true }).setLngLat(lngLat).addTo(this.map);
    const content = document.createElement("div");
    const hint = document.createElement("p");
    hint.textContent = options.hint;
    const button = document.createElement("button");
    button.textContent = options.doneLabel;
    content.append(hint, button);
    marker.setPopup(new this.gl.Popup().setDOMContent(content)).togglePopup();
    marker.on("dragend", () => options.onMove(marker.getLngLat().toArray()));
    const dispose = () => {
      marker.remove();
      this.disposers.delete(dispose);
    };
    button.onclick = () => {
      options.onMove(marker.getLngLat().toArray());
      dispose();
      options.onDone?.();
    };
    this.disposers.add(dispose);
    return dispose;
  }
  private readonly extentDrawingSlot = createExtentDrawingSlot();
  drawExtent(options: ExtentDrawingOptions): () => void {
    const map = this.map;
    if (!map) {
      this.extentDrawingSlot.dispose();
      return () => {};
    }
    const stop = this.extentDrawingSlot.start(options, (wrappedOptions) =>
      drawExtentOnCanvas(
        map.getCanvas(),
        (p) => map.unproject([p.x, p.y]).toArray(),
        () => this.suspendNavigation(),
        wrappedOptions,
      ),
    );
    const dispose = () => {
      stop();
      this.disposers.delete(dispose);
    };
    this.disposers.add(dispose);
    return dispose;
  }
  getViewBounds(): MapExtent | null {
    const b = this.map?.getBounds();
    return b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : null;
  }
  showSearchResult(geometry: Point | Polygon): () => void {
    const map = this.map;
    if (!map) return () => {};
    return showGlSearchResult(
      map,
      geometry,
      (center, color) => new this.gl.Marker({ color }).setLngLat(center).addTo(map),
      this.disposers,
    );
  }

  showExtent(extent: MapExtent): () => void {
    const map = this.map;
    if (!map?.isStyleLoaded()) return () => {};
    const id = `geolibre-mapbox-extent-${crypto.randomUUID()}`;
    const [w, s, e, n] = extent;
    map.addSource(id, {
      type: "geojson",
      data: {
        type: "Feature",
        properties: {},
        geometry: {
          type: "LineString",
          coordinates: [
            [w, s],
            [e, s],
            [e, n],
            [w, n],
            [w, s],
          ],
        },
      },
    });
    map.addLayer({
      id,
      type: "line",
      source: id,
      paint: { "line-color": "#f59e0b", "line-width": 3 },
    });
    const dispose = () => {
      if (this.map?.getLayer(id)) this.map.removeLayer(id);
      if (this.map?.getSource(id)) this.map.removeSource(id);
      this.disposers.delete(dispose);
    };
    this.disposers.add(dispose);
    return dispose;
  }
  getRenderSurface(): MapRenderSurface | null {
    return this.surface;
  }
  getRenderStatus(): { pending: string[]; errors: string[] } {
    const pending: string[] = [];
    if (!this.map?.loaded() || !this.map.areTilesLoaded()) pending.push("Mapbox map loading");
    if (this.bufferResync.pending) pending.push("Buffer geometry");
    return { pending, errors: [...this.errors.values()] };
  }
  captureImage(): Promise<Blob> {
    return captureEngineImage(this);
  }
  onMapClick(listener: (lngLat: [number, number]) => void): () => void {
    const map = this.map;
    const onClick = (event: mapboxgl.MapMouseEvent) =>
      listener([event.lngLat.lng, event.lngLat.lat]);
    map?.on("click", onClick);
    return () => {
      map?.off("click", onClick);
    };
  }
  isCameraMoving(): boolean {
    return this.map?.isMoving() ?? false;
  }
  onCameraMove(listener: () => void): () => void {
    const map = this.map;
    map?.on("move", listener);
    return () => {
      map?.off("move", listener);
    };
  }
  onCameraIdle(listener: (event?: CameraIdleEvent) => void): () => void {
    const map = this.map;
    const onMoveEnd = (event: mapboxgl.MapEventOf<"moveend"> & { storyCameraToken?: number }) =>
      listener({ storyCamera: event?.storyCameraToken !== undefined });
    map?.on("moveend", onMoveEnd);
    return () => {
      map?.off("moveend", onMoveEnd);
    };
  }
  stopCamera(): void {
    this.stopStoryCamera();
  }
  stopStoryCamera(): void {
    this.storyCameraToken++;
    if (this.pendingStoryRotate) {
      this.map?.off("moveend", this.pendingStoryRotate);
      this.pendingStoryRotate = null;
    }
    this.map?.stop();
  }
  suspendNavigation(): () => void {
    const map = this.map;
    if (!map) return () => {};
    const enabled = [
      map.boxZoom,
      map.doubleClickZoom,
      map.dragPan,
      map.dragRotate,
      map.keyboard,
      map.scrollZoom,
      map.touchZoomRotate,
      map.touchPitch,
    ].filter((h) => h.isEnabled());
    for (const handler of enabled) handler.disable();
    return () => {
      if (this.map) for (const handler of enabled) handler.enable();
    };
  }
  addControl(
    control: maplibregl.IControl,
    position: maplibregl.ControlPosition = "top-right",
  ): boolean {
    if (!this.map) return false;
    if (this.pluginControls.has(control)) return true;
    // Only plugins declaring Mapbox support should mount; the vector importer
    // additionally uses its store-only source bridge.
    const adapter = this.adaptControl(control);
    this.map.addControl(adapter, position);
    this.pluginControls.set(control, adapter);
    return true;
  }
  /**
   * Wrap a MapLibre-typed control for a mapbox-gl map. IControl's lifecycle is
   * shared, but its TypeScript Map parameter is engine-specific, and the DOM
   * conventions differ in two ways the wrapper papers over.
   */
  private adaptControl(control: maplibregl.IControl): mapboxgl.IControl {
    return {
      onAdd: (map) => {
        // DOM controls locate their corner by MapLibre's CSS class names.
        // Without these aliases a top-left panel assumes top-right and opens
        // outside the map, underneath the Layers sidebar.
        for (const corner of ["top-left", "top-right", "bottom-left", "bottom-right"]) {
          map
            .getContainer()
            .querySelector(`.mapboxgl-ctrl-${corner}`)
            ?.classList.add(`maplibregl-ctrl-${corner}`);
        }
        const element = control.onAdd(map as unknown as maplibregl.Map);
        element.classList.add("mapboxgl-ctrl");
        return element;
      },
      onRemove: (map) => control.onRemove(map as unknown as maplibregl.Map),
    };
  }
  removeControl(control: maplibregl.IControl): void {
    const adapter = this.pluginControls.get(control);
    if (adapter && this.map?.hasControl(adapter)) this.map.removeControl(adapter);
    this.pluginControls.delete(control);
  }
  /** Build the native or shared control behind a built-in id, or null when Mapbox cannot host it. */
  private createBuiltInControl(id: BuiltInMapControl): mapboxgl.IControl | null {
    const gl = this.gl;
    switch (id) {
      case "navigation":
        return new gl.NavigationControl();
      case "fullscreen":
        // Fullscreens the map container, as on MapLibre; the app hides the
        // surrounding chrome while fullscreen is active.
        return new gl.FullscreenControl();
      case "compass": {
        const control = new ResetBearingControl(
          this.compassLabel === undefined ? {} : { label: this.compassLabel },
        );
        this.compassControl = control;
        return this.adaptControl(control);
      }
      case "geolocate":
        return new gl.GeolocateControl({
          positionOptions: { enableHighAccuracy: true },
          trackUserLocation: true,
        });
      case "globe": {
        const control = new MapboxGlobeControl();
        this.globeControl = control;
        return control;
      }
      case "scale": {
        const control = new gl.ScaleControl({
          maxWidth: 120,
          unit: this.preferences?.scaleUnit ?? "metric",
        });
        this.scaleControl = control;
        return control;
      }
      case "attribution":
        return new gl.AttributionControl();
      default:
        return null;
    }
  }
  private mountBuiltInControl(id: BuiltInMapControl): void {
    if (!this.map || this.builtInControls.has(id)) return;
    const control = this.createBuiltInControl(id);
    if (!control) return;
    this.map.addControl(control, this.controlPositions[id]);
    this.builtInControls.set(id, control);
  }
  private unmountBuiltInControl(id: BuiltInMapControl): void {
    const control = this.builtInControls.get(id);
    if (!control) return;
    if (this.map?.hasControl(control)) this.map.removeControl(control);
    this.builtInControls.delete(id);
    if (id === "compass") this.compassControl = null;
    else if (id === "globe") this.globeControl = null;
    else if (id === "scale") this.scaleControl = null;
  }
  setBuiltInControlVisible(id: BuiltInMapControl, visible: boolean): boolean {
    if (!this.map) return false;
    if (id === "layer-control") {
      this.layerControlVisible = visible;
      if (visible) this.layerControlHost.add();
      else this.layerControlHost.remove();
      return true;
    }
    // Terrain has no button here; the menu and project restore still reach
    // the scene setting, as they do on Cesium.
    if (id === "terrain") {
      this.controlVisibility.terrain = visible;
      this.setTerrainEnabled(visible);
      return true;
    }
    if (!MAPBOX_HOSTED_CONTROLS.has(id)) return false;
    // Attribution is required by Mapbox; keep its native control present.
    if (id === "attribution" && !visible) return false;
    this.controlVisibility[id] = visible;
    if (visible) this.mountBuiltInControl(id);
    else this.unmountBuiltInControl(id);
    return true;
  }
  getBuiltInControlPosition(id: BuiltInMapControl): maplibregl.ControlPosition {
    if (id === "layer-control") return this.layerControlHost.getPosition();
    return this.controlPositions[id];
  }
  setBuiltInControlPosition(id: BuiltInMapControl, position: maplibregl.ControlPosition): boolean {
    if (!this.map) return false;
    if (id === "layer-control") {
      this.layerControlHost.setPosition(position);
      return true;
    }
    if (!MAPBOX_HOSTED_CONTROLS.has(id)) return false;
    this.controlPositions[id] = position;
    if (this.builtInControls.has(id)) {
      // Re-mount so the control lands in its new corner (and, as on MapLibre,
      // at the end of that corner's stack).
      this.unmountBuiltInControl(id);
      this.mountBuiltInControl(id);
    }
    return true;
  }
  setCompassLabel(label: string): void {
    // Cached so a compass re-added from the Controls menu picks up the latest
    // translation without another call.
    this.compassLabel = label;
    this.compassControl?.setLabel(label);
  }
  setBackgroundLabel(label: string): void {
    // Kept, not ignored: the swipe panel groups every basemap style layer under
    // one row and reads its name from the label bridge, so the translated
    // "Background" has to reach it here as it does on MapLibre.
    this.backgroundLabel = label;
    this.publishLayerDisplayNames(this.layers);
  }
  setTerrainLabel(_label: string): void {}
  isTerrainEnabled(): boolean {
    return this.terrain;
  }
  setTerrainEnabled(enabled: boolean): boolean {
    this.terrain = enabled;
    const map = this.map;
    if (!map?.isStyleLoaded()) return false;
    if (enabled && !map.getSource("geolibre-mapbox-dem")) {
      if (this.cogDemRegistration && this.cogDemTileBinding) {
        map.addSource("geolibre-mapbox-dem", {
          type: "raster-dem",
          tiles: [this.cogDemTileBinding.tileUrlTemplate],
          encoding: "terrarium",
          tileSize: 256,
          maxzoom: 16,
          ...(this.cogDemRegistration.bounds ? { bounds: this.cogDemRegistration.bounds } : {}),
        });
      } else {
        map.addSource("geolibre-mapbox-dem", {
          type: "raster-dem",
          url: "mapbox://mapbox.mapbox-terrain-dem-v1",
          tileSize: 512,
          maxzoom: 14,
        });
      }
    }
    map.setTerrain(
      enabled ? { source: "geolibre-mapbox-dem", exaggeration: this.exaggeration } : null,
    );
    return true;
  }
  getTerrainExaggeration(): number {
    return this.exaggeration;
  }
  setTerrainExaggeration(value: number): void {
    this.exaggeration = Math.max(0, Math.min(10, value));
    this.setTerrainEnabled(this.terrain);
  }
  getTerrainCogSource(): string | null {
    return this.cogDemUrl;
  }
  getTerrainCogSourceName(): string | null {
    return this.cogDemSourceName;
  }
  hasCustomTerrainSource(): boolean {
    return this.cogDemRegistration !== null;
  }
  async readTerrainDemTile(z: number, x: number, y: number): Promise<Float32Array | null> {
    if (!this.cogDemRegistration?.readElevationTile) return null;
    return this.cogDemRegistration.readElevationTile(z, x, y);
  }
  async setTerrainCogSource(source: string | Blob | null, band = 1): Promise<boolean> {
    const normalized = typeof source === "string" ? source.trim() || null : source;
    const generation = ++this.cogDemGeneration;
    let registration: CogDemSourceRegistration | null = null;
    try {
      registration = normalized ? await this.openCogDem(normalized, band) : null;
    } catch (error) {
      if (generation === this.cogDemGeneration) throw error;
      return false;
    }
    if (generation !== this.cogDemGeneration || !this.map) {
      registration?.dispose();
      return false;
    }

    const previousReg = this.cogDemRegistration;
    const previousBinding = this.cogDemTileBinding;
    const nextBinding = registration ? registerMapboxCogDem(registration) : null;

    this.cogDemRegistration = registration;
    this.cogDemTileBinding = nextBinding;
    this.cogDemUrl = typeof normalized === "string" ? normalized : null;
    this.cogDemSourceName = terrainSourceDisplayName(normalized);
    if (previousReg || previousBinding) {
      this.retiredCogDems.push({ registration: previousReg, binding: previousBinding });
    }
    this.terrainSourcePending = true;
    this.reconcileTerrainSource();
    return true;
  }

  private reconcileTerrainSource(): void {
    const map = this.map;
    if (!map || !map.isStyleLoaded()) return;
    if (this.terrainSourcePending) {
      this.terrainSourcePending = false;
      // Always detach native terrain before removing the source, even when
      // `this.terrain` was flipped to false while the style was still loading.
      map.setTerrain(null);
      if (map.getSource("geolibre-mapbox-dem")) map.removeSource("geolibre-mapbox-dem");
      this.releaseRetiredCogDems();
      if (this.terrain) {
        this.terrainRestorePending = true;
      }
    }
    if (this.terrainRestorePending) {
      if (!this.terrain) {
        this.terrainRestorePending = false;
      } else if (this.setTerrainEnabled(true)) {
        this.terrainRestorePending = false;
      }
    }
  }

  private releaseRetiredCogDems(): void {
    const retired = this.retiredCogDems.splice(0);
    for (const item of retired) {
      item.binding?.unregister();
      item.registration?.dispose();
    }
  }
}

/**
 * True when a Mapbox layer's primary source must be torn down and re-added
 * (source type/config changed, clustering options changed, or a non-GeoJSON
 * tile source bumped `metadata.sourceReloadRevision`).
 */
export function mapboxSourceNeedsRebuild(
  previous: GeoLibreLayer | undefined,
  layer: GeoLibreLayer,
  oldPlan: MapboxLayerPlan | undefined,
  plan: MapboxLayerPlan,
): boolean {
  if (!oldPlan) return false;
  if (oldPlan.source.type !== plan.source.type) return true;
  if (plan.source.type === "geojson" && oldPlan.source.type === "geojson") {
    // Clustering is a source option mapbox-gl cannot change in place, so a
    // renderer switch or new cluster radius/max zoom rebuilds the source; new
    // data alone goes through setData.
    return clusterOptionsKey(oldPlan.source) !== clusterOptionsKey(plan.source);
  }
  if (
    previous !== undefined &&
    normalizeSourceReloadRevision(previous.metadata?.sourceReloadRevision) !==
      normalizeSourceReloadRevision(layer.metadata?.sourceReloadRevision)
  ) {
    return true;
  }
  return JSON.stringify(oldPlan.source) !== JSON.stringify(plan.source);
}

/** The clustering options of a GeoJSON source, which mapbox-gl fixes at creation. */
function clusterOptionsKey(source: mapboxgl.SourceSpecification): string {
  if (source.type !== "geojson") return "";
  const { cluster, clusterRadius, clusterMaxZoom } = source;
  return JSON.stringify([cluster ?? false, clusterRadius, clusterMaxZoom]);
}

// A feature's index in its layer's collection, for identify on a filtered
// clustered source. Memoized per collection: an id-less layer would otherwise
// pay a linear scan for every hit of every click.
const featureIndexes = new WeakMap<Feature[], Map<Feature, number>>();
function featureIndex(features: Feature[], feature: Feature): number {
  let indexes = featureIndexes.get(features);
  if (!indexes) {
    indexes = new Map(features.map((candidate, index) => [candidate, index]));
    featureIndexes.set(features, indexes);
  }
  return indexes.get(feature) ?? -1;
}

/**
 * What a plan's companion sources look like apart from GeoJSON data, which
 * the engine updates in place with `setData` instead of rebuilding the layer.
 */
function sourcesShapeKey(sources: Record<string, mapboxgl.SourceSpecification> | undefined) {
  return JSON.stringify(
    Object.entries(sources ?? {}).map(([id, source]) =>
      source.type === "geojson"
        ? [id, { ...source, data: typeof source.data === "string" ? source.data : "inline" }]
        : [id, source],
    ),
  );
}

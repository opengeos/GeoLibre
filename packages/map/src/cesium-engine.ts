import { SEARCH_HIGHLIGHT_COLOR } from "./map-engine";
import { ORIENTATION_RESET_MS, type OrientationTarget } from "./orientation-reset";
import { notifyMapDisplayCrsChange } from "./active-map-crs";
import {
  shortestLongitudeExtent,
  useAppStore,
  type GeoLibreLayer,
  type MapPreferences,
  type MapProjection,
  type MapViewState,
  type StoryChapterAnimation,
  type StoryChapterLocation,
  storyLocationView,
} from "@geolibre/core";
import type { Cartesian2 } from "@cesium/core";
import type { CesiumTerrainProvider, CesiumWidget, PointPrimitiveCollection } from "@cesium/engine";
import type { FeatureCollection, Point, Polygon } from "geojson";
import type * as maplibregl from "maplibre-gl";
import {
  applyMapViewToCamera,
  cameraFovy,
  canvasHeight,
  canvasWidth,
  fitBoundsZoom,
  groundHeightAt,
  isSameReadoutView,
  isSameView,
  mapLibrePitchToCesiumDeg,
  normalizeBearing,
  pickGlobeHit,
  readMapViewFromCamera,
  trackCameraPose,
  zoomToRange,
  zoomToSceneRange,
} from "./cesium-camera";
import { getPrimaryCesiumControlHost } from "./cesium-control-host";
import { pickDrawingLocation, placeCesiumPin, suspendCesiumNavigation } from "./cesium-drawing";
import { createExtentDrawingSlot, drawExtentOnCanvas } from "./extent-drawing";
import { captureEngineImage } from "./map-capture";
import type { MapDiagnosticEvent } from "./map-diagnostic";
import { TerrariumTerrainProvider } from "./cesium-terrarium";
import {
  registerCogDemSource,
  terrainSourceDisplayName,
  type CogDemSourceRegistration,
} from "./cog-dem-source";
import type { MapRenderSurface } from "./map-engine";
import type { ExtentDrawingOptions, MapExtent } from "./map-engine";
import {
  CESIUM_SUPPORTED_LAYER_KINDS,
  CesiumLayerSync,
  type CesiumPointCloudBridge,
  type MovingPointFeatureDescription,
} from "./cesium-layer-sync";
import { getLayerBounds } from "./geojson-loader";
import { LayerControlHost } from "./layer-control-host";
import type {
  BuiltInMapControl,
  IdentifiedFeature,
  ManualPlacementOptions,
  MapEngine,
  MapEngineCapabilities,
  FitBoundsOptions,
  FlyToCamera,
} from "./map-engine";

type CesiumNs = typeof import("@cesium/engine");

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
 * Coerce a preference zoom into MapLibre's [0, 24] range, falling back to
 * `fallback` for a non-finite value. Mirrors `clampNumber` in `map-controller-style.ts`.
 */
function clampZoom(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(24, Math.max(0, value));
}

/**
 * Animation lengths, in seconds, matched to the 2D map's.
 *
 * The same click must not visibly run at a different speed depending on which
 * renderer is drawing, so each of these is pinned to what `MapController` does
 * rather than to one house default (#2265 review).
 */
/** MapLibre's `easeTo` default (500 ms), which backs `zoomIn`/`zoomOut`/`easeToView`. */
const EASE_SECONDS = 0.5;
/** The orientation resets, at the length every engine shares. */
const RESET_SECONDS = ORIENTATION_RESET_MS / 1000;
/** `MapController.flyTo` and `MapController.fitBounds` both use 800 ms. */
const FLY_SECONDS = 0.8;
/** Cursor aperture for tiny/moving Cesium primitives, in CSS pixels. */
const FEATURE_PICK_APERTURE_PX = 12;
/** Zoom floor when framing a point-sized extent; matches MapController.fitBounds. */
const POINT_FIT_ZOOM = 14;

/**
 * A `MapExtent`'s west/east pair in the form Cesium's `Rectangle` takes:
 * longitudes within ±180, with `west` greater than `east` for a box across the
 * antimeridian. Layer extents arrive unwrapped (`east > 180`, the MapLibre
 * form), which `Rectangle.fromDegrees` would read as an out-of-range east edge.
 *
 * @param west - West edge in degrees.
 * @param east - East edge in degrees, possibly past 180.
 * @returns The `[west, east]` pair for `Rectangle.fromDegrees`.
 */
export function cesiumLongitudes(west: number, east: number): [number, number] {
  if (east - west >= 360) return [-180, 180];
  const wrap = (lon: number) =>
    lon >= -180 && lon <= 180 ? lon : ((((lon + 180) % 360) + 360) % 360) - 180;
  return [wrap(west), wrap(east)];
}

/**
 * The globe's native scene, for the handful of plugins that drive Cesium
 * directly (issue #2287): the Sun simulation lights the globe, Atmospheric
 * Effects toggles the sky box and atmosphere, the Flight Simulator places the
 * camera every frame.
 *
 * This is the globe's counterpart to `MapEngine.getMap()` — an escape hatch
 * behind a typed accessor rather than a second untyped `getMap()`. It hands out
 * the namespace alongside the widget because Cesium classes (`SunLight`,
 * `JulianDate`, `Cartesian3`) are constructed from the namespace, and the
 * engine is the only thing that holds it: the plugin package never imports
 * `@cesium/engine` at runtime, which is what keeps the ~4.8 MB engine off the
 * 2D boot path.
 */
export interface CesiumSceneHandle {
  /** The `@cesium/engine` namespace the globe was built from. */
  readonly Cesium: CesiumNs;
  /** The live widget. Callers must not destroy it. */
  readonly viewer: CesiumWidget;
  /** Convenience for `viewer.scene`. */
  readonly scene: CesiumWidget["scene"];
  /** Convenience for `viewer.camera`. */
  readonly camera: CesiumWidget["camera"];
  /** Convenience for `viewer.clock`. */
  readonly clock: CesiumWidget["clock"];
  /** The WebGL canvas. */
  readonly canvas: HTMLCanvasElement;
  /**
   * Whether this globe is the primary map area rather than a grid pane. The
   * environment plugins bind to the primary globe only, the way they bind to
   * the primary MapLibre map and not to a secondary pane.
   */
  readonly primary: boolean;
  /** Ask the scene to draw a frame (a no-op outside request-render mode). */
  requestRender(): void;
  /** Connect a plugin-owned moving point batch to layer identify/selection. */
  registerMovingPointLayer(
    layerId: string,
    collection: PointPrimitiveCollection,
    descriptions?: readonly MovingPointFeatureDescription[],
  ): () => void;
  /**
   * The camera in the store's engine-neutral shape (`MapEngine.readView`), so
   * a plugin can seed from the current view without the camera maths.
   */
  readView(): MapViewState;
  /**
   * Apply a MapView directly to the Cesium camera without writing the store (for
   * 60 fps follow). With `keepOnTerrain` the view is placed again when the
   * terrain under it settles at another height, until anything else moves the
   * camera or `releaseCameraView` is called. Leave it out before moving the
   * camera yourself.
   */
  setCameraView?(view: MapViewState, options?: { keepOnTerrain?: boolean }): void;
  /** Stop placing the last `keepOnTerrain` view again. The camera stays where it is. */
  releaseCameraView?(): void;
  /**
   * Remember the camera as it is now. The returned function tells whether
   * something has moved it since; Cesium lifting it above terrain does not count.
   */
  trackCamera?(): () => boolean;
  /** Assign per-layer Cesium split directions for Layer Swipe (`null` resets all to NONE). */
  setLayerSplitDirections?(sides: ReadonlyMap<string, "left" | "right" | "none"> | null): void;
  /** Transiently hide/show a store layer on the globe without mutating store visibility. */
  setLayerSuppressed?(layerId: string, suppressed: boolean): void;
  /** Annotation bridge for decoded and streamed point clouds on the globe. */
  readonly pointClouds?: CesiumPointCloudBridge;
}

export interface CesiumEngineOptions {
  /** Whether this canvas has credentials for Cesium World Terrain. */
  worldTerrainAvailable?: boolean;
  /** Runtime Ion token used for the selected terrain asset. */
  ionToken?: string;
  /** Project-selected Ion terrain asset, if any. */
  terrainIonAssetId?: number | null;
  /**
   * Id of the `secondaryMapViews` record this globe draws, or `undefined` when
   * it *is* the primary map area. Decides which camera the engine publishes to
   * and whether per-pane visibility overrides apply — see `CesiumCanvas`.
   */
  viewId?: string;
  /**
   * Forwards a renderer failure to the app's Diagnostics panel, the way
   * `MapCanvas` and `MapboxCanvas` forward theirs. The globe's own failures are
   * layer loads: an Ion asset the account cannot stream, a tileset URL that
   * 404s, a KML that will not parse.
   */
  onDiagnostic?: (event: MapDiagnosticEvent) => void;
}

/**
 * The 3D globe as a {@link MapEngine} (issue #2260).
 *
 * This owns the globe's camera state machine, which used to live in
 * `CesiumCanvas`'s mount effect. Moving it here is what lets menus, panels, and
 * shortcuts drive the globe the way they drive the 2D map: a caller that runs
 * `zoomIn()` has to land in the same echo-suppression and dirty-tracking logic
 * as a user's own scroll, and a second, independent camera owner would fight it
 * (see {@link markUserDriven}).
 *
 * The engine is constructed with an existing `CesiumWidget` rather than creating
 * one, mirroring `CesiumLayerSync`: `CesiumCanvas` owns the widget's async
 * lifecycle (the lazy `import()`, the cancellation dance, the container), and
 * the engine owns everything after it exists. That is the same split as
 * `MapCanvas`/`MapController`, minus `init` — construction is the one thing the
 * engines legitimately do differently, which is why `MapEngine` does not declare
 * it.
 */
/**
 * The visibility and corner each of the primary globe's built-in controls
 * was last given, kept outside the engine because the engine does not
 * outlive the globe: a renderer swap away from Cesium and back destroys the
 * viewer, the control host, and the engine with them, while the Controls menu
 * and any plugin that moved a control keep their state. The next mount reads
 * this in {@link CesiumEngine.registerBuiltInControl} so a hidden control is
 * never mounted and a moved one lands in its corner, without waiting for the
 * menu to replay its checkboxes.
 *
 * A best-effort seed, not the authority: the menu still replays visibility
 * once the engine is ready, so a state that went stale while MapLibre was the
 * primary renderer (a new project resets the menu's checkboxes through
 * whichever engine is live) is corrected on that replay.
 */
const primaryBuiltInControlState = new Map<
  BuiltInMapControl,
  { visible?: boolean; position?: maplibregl.ControlPosition }
>();

function rememberPrimaryBuiltInControl(
  control: BuiltInMapControl,
  state: { visible?: boolean; position?: maplibregl.ControlPosition },
): void {
  primaryBuiltInControlState.set(control, {
    ...primaryBuiltInControlState.get(control),
    ...state,
  });
}

/**
 * Forget every remembered control state, so the next globe mounts its
 * controls visible at top-right.
 *
 * A new project resets the built-in controls through whichever engine is
 * live, which never reaches this record while MapLibre is the primary
 * renderer; the app calls this alongside that reset so a corner from the
 * previous project cannot follow the user into the new one. Tests, which
 * share the module, call it between cases.
 */
export function resetPrimaryCesiumBuiltInControlState(): void {
  primaryBuiltInControlState.clear();
}

export class CesiumEngine implements MapEngine {
  readonly kind = "cesium" as const;
  /**
   * Per-instance, because `domControls` is not true of every globe: the control
   * host is a singleton belonging to the primary map area, so a grid pane has
   * nowhere to mount an `IControl`. A flag that claimed otherwise while
   * {@link addControl} returned `false` would be the exact failure the
   * capability flags exist to prevent — UI gating on a capability the engine
   * does not actually honour.
   */
  readonly capabilities: MapEngineCapabilities;

  private readonly Cesium: CesiumNs;
  private viewer: CesiumWidget | null;
  private readonly viewId: string | undefined;
  private readonly layerSync: CesiumLayerSync;

  /**
   * The last view this engine pushed into the camera. Applying a view fires
   * Cesium's `moveEnd` with a (rounding-drifted) echo of that same view;
   * comparing against this is what tells a real user move from that echo.
   */
  private lastApplied: MapViewState | null = null;
  /**
   * Ground height (metres) the last `applyView` placed the camera against.
   * Terrain streams in after the camera is positioned, so the first apply over
   * a new area sees height 0; comparing against this tells a settled terrain
   * load whether the camera now needs correcting.
   */
  private lastGroundHeight = 0;
  /**
   * Set by real user input (or by a caller going through {@link markUserDriven})
   * and consumed by the `moveEnd` handler. Cesium's `camera.moveEnd` carries no
   * user-driven flag (unlike MapLibre's `moveend.originalEvent`), so this stands
   * in for it: an autonomous settle (terrain streaming, a container resize)
   * leaves it false and must not mark the project dirty.
   */
  private userMoved = false;
  /**
   * Whether something other than {@link applyView} has moved the camera since
   * its last placement: user input, a scene-mode morph, or an animated flight
   * (fly-to-layer, Set View, zoom in/out). Unlike {@link userMoved} (which
   * `moveEnd` consumes) this stays set until the next `applyView` or until a
   * flight lands untouched, and it is what stops the terrain correction from
   * re-applying a placement the camera has already left. See
   * {@link supersedePlacement}.
   */
  private placementSuperseded = false;
  /**
   * The view a plugin's follow camera was last placed at, which the terrain
   * correction keeps honest like an {@link applyView} placement. Kept apart from
   * `lastApplied`, because the store does not know about it. `null` once
   * anything else has the camera.
   */
  private followedView: MapViewState | null = null;
  /** Whether something else has moved the camera since `followedView` was placed. */
  private followedViewLeft: () => boolean = () => false;
  /**
   * Monotonic token incremented whenever a new placement, flight, user gesture,
   * external `setCameraView`, morph completion, or destroy takes ownership of
   * the camera. Guards Columbus-view arrival orientation placement and deferred
   * `postRender` publication so a superseded operation never writes over a
   * newer camera owner.
   */
  private placementGen = 0;
  /**
   * Whether an animated flight from {@link startFlight} has not landed yet.
   * The `moveEnd` that ends it hands the landed view back to the terrain
   * correction (see {@link adoptLandedFlight}).
   */
  private flightPending = false;
  /**
   * The angles an orientation reset still in flight is returning to 0. A new
   * flight holds every angle it is not given where the interrupted one left it,
   * so a reset pressed during another finishes both (#4137).
   */
  private runningReset: OrientationTarget | null = null;
  /**
   * The arrival callback of the animated flight in the air. Cancelling a
   * Cesium flight drops its `complete`, so a placement that cuts one short
   * runs this instead, as MapLibre's interrupted move still ends in `moveend`.
   */
  private flightArrive: (() => void) | null = null;
  /** Invalidates a story arrival callback when playback is paused or replaced. */
  private storyCameraToken = 0;

  /**
   * Zoom bounds from the project's `MapPreferences`, in MapLibre zoom levels.
   *
   * MapLibre enforces these for free: `setMinZoom`/`setMaxZoom` clamp every
   * camera operation, so `MapController.zoomIn()` cannot walk past the
   * project's `maxZoom`. Cesium has no equivalent — its
   * `screenSpaceCameraController` distance limits govern interactive navigation
   * only, not a programmatic `flyToBoundingSphere` — so the engine has to clamp
   * the target zoom itself or the two renderers disagree on the same click
   * (#2265 review). Defaults span MapLibre's full range until preferences
   * arrive.
   */
  private minZoom = 0;
  private maxZoom = 24;
  /**
   * A projection preference that arrived mid-morph. It is applied once that
   * morph lands; only a deferred change is replayed, so a scene-mode picker
   * morph is never undone by the (unchanged) stored preference.
   */
  private pendingProjection: MapProjection | null = null;

  private readonly worldTerrainAvailable: boolean;
  private readonly ionToken: string | undefined;
  private terrainEnabled = false;
  private terrainRequest = 0;
  private terrainExaggeration = 1;
  private terrainProvider: TerrariumTerrainProvider | null = null;
  private terrainIonAssetId: number | null;
  private cogTerrain: CogDemSourceRegistration | null = null;
  private cogTerrainUrl: string | null = null;
  private cogTerrainSourceName: string | null = null;
  private cogTerrainRequest = 0;
  private disposers: Array<() => void> = [];
  /**
   * Controls `CesiumCanvas` built and handed over under a built-in control id.
   * See {@link registerBuiltInControl}.
   */
  private builtInControls = new Map<BuiltInMapControl, maplibregl.IControl>();
  private layers: GeoLibreLayer[] = [];
  private basemapVisible = true;
  private basemapOpacity = 1;
  private layerControlHost: LayerControlHost | null = null;

  constructor(Cesium: CesiumNs, viewer: CesiumWidget, options: CesiumEngineOptions = {}) {
    this.Cesium = Cesium;
    this.viewer = viewer;
    this.viewId = options.viewId;
    this.worldTerrainAvailable = options.worldTerrainAvailable ?? true;
    this.ionToken = options.ionToken?.trim() || undefined;
    this.terrainIonAssetId = options.terrainIonAssetId ?? null;
    this.capabilities =
      options.viewId === undefined ? CESIUM_CAPABILITIES : CESIUM_PANE_CAPABILITIES;
    const onDiagnostic = options.onDiagnostic;
    this.layerSync = new CesiumLayerSync(Cesium, viewer, undefined, {
      onTilesetFields: publishTilesetFields,
      onFlyTo: () => this.startFlight(),
      onFlyToComplete: () => this.settleStillFlight(),
      onLayerError: ({ layerId, layerName, message }) =>
        onDiagnostic?.({
          message: `${layerName}: ${message}`,
          source: "cesium",
          layerId,
        }),
      onTileFailure: ({ layerId, layerName, message, status, loaded, failed }) =>
        onDiagnostic?.({
          message: `${layerName}: ${message}`,
          source: "cesium",
          layerId,
          status,
          tiles: { loaded, failed },
        }),
    });
    if (this.isPrimary) {
      this.layerControlHost = new LayerControlHost(
        {
          getMap: () => this.getControlMap(),
          addControl: (control, position) => {
            if (!this.addControl(control, position)) {
              throw new Error("CesiumEngine: failed to mount layer control.");
            }
          },
          removeControl: (control) => this.removeControl(control),
          getLayers: () => this.layers,
          getNativeLayerIds: () => [],
          getSourceIds: () => [],
          excludedLayerIds: [],
          getBasemapStyleUrl: () => null,
          getBasemapLayerIds: () => [],
          getBasemapState: () => ({
            visible: this.basemapVisible,
            opacity: this.basemapOpacity,
          }),
          showStyleEditor: false,
        },
        this.getBuiltInControlPosition("layer-control"),
      );
    }
    this.terrainExaggeration = viewer.scene.verticalExaggeration ?? 1;
    this.installInputTracking();
    this.installTerrainCorrection();
    this.installCameraPublisher();
    this.installMorphHandling();
  }

  /** Whether this globe is the primary map area rather than a grid pane. */
  private get isPrimary(): boolean {
    return this.viewId === undefined;
  }

  /** The viewer, or `null` once it has been destroyed out from under us. */
  private live(): CesiumWidget | null {
    const viewer = this.viewer;
    return viewer && !viewer.isDestroyed() ? viewer : null;
  }

  /**
   * Whether the scene is mid-flight between 2D, 3D and Columbus view.
   *
   * A morph is the one window where the camera cannot be read or written.
   * Cesium throws outright from `lookAt` and `flyTo` while morphing, and
   * `camera.heading` returns `undefined` — so both halves of the camera sync
   * have to stand down and let the morph finish. {@link installMorphHandling}
   * re-applies the stored view once it does.
   */
  isMorphing(): boolean {
    const viewer = this.live();
    return viewer?.scene.mode === this.Cesium.SceneMode.MORPHING;
  }

  /** Cesium's 2D scene ignores heading/pitch edits; 3D and Columbus view honor them. */
  supportsOrientation(): boolean {
    const viewer = this.live();
    return viewer?.scene.mode !== this.Cesium.SceneMode.SCENE2D;
  }

  // ---------------------------------------------------------------- lifecycle

  destroy(): void {
    this.placementGen += 1;
    this.stopStoryCamera();
    this.terrainRequest++;
    this.cogTerrainRequest++;
    this.terrainProvider?.destroy();
    this.cogTerrain?.dispose();
    this.drawingDispose?.();
    this.drawingDispose = null;
    this.extentDrawingSlot.dispose();
    for (const dispose of this.extentDisposers) dispose();
    for (const dispose of this.disposers.splice(0)) dispose();
    this.layerSync.destroy();
    this.layerControlHost?.destroy();
    this.layerControlHost = null;
    // The control host tears the controls themselves down; drop the references
    // so a late setBuiltInControlVisible cannot re-add one to a dead globe. The
    // visibility and corner each control was last given stay in
    // `primaryBuiltInControlState`, which is what the next mount reads.
    this.builtInControls.clear();
    // The widget itself belongs to CesiumCanvas, which destroys it; dropping the
    // handle here is what stops a late listener from touching a dead viewer.
    this.viewer = null;
  }

  // ------------------------------------------------------------------- camera

  applyView(view: MapViewState): void | Promise<void> {
    const viewer = this.live();
    if (!viewer || this.isMorphing()) return;
    this.placementGen += 1;
    this.lastApplied = view;
    // This placement is ours, so the terrain correction may adjust it.
    this.placementSuperseded = false;
    this.followedView = null;
    this.flightPending = false;
    this.runningReset = null;
    // A native flight still running would carry on from this placement and
    // land where it was going instead, as MapLibre's jumpTo stops one.
    const interrupted = this.flightArrive;
    this.flightArrive = null;
    viewer.camera.cancelFlight();
    this.lastGroundHeight = groundHeightAt(this.Cesium, viewer, view.center[0], view.center[1]);
    applyMapViewToCamera(this.Cesium, viewer, view);
    // A story chapter's arrival is token-guarded, so a stale one is a no-op.
    interrupted?.();
    return new Promise((resolve) => {
      const remove = viewer.scene.postRender.addEventListener(() => {
        remove();
        if (this.isPrimary && !useAppStore.getState().ui.storymapPresenting) {
          useAppStore.getState().setCameraAltitude(this.readCameraAltitude());
        }
        resolve();
      });
      viewer.scene.requestRender();
    });
  }

  readView(): MapViewState {
    const viewer = this.live();
    // A morph is as unreadable as a destroyed viewer, and for a sharper reason:
    // `camera.heading` returns `undefined` while `scene.mode` is MORPHING, and
    // Cesium's `Math.toDegrees` *throws* on that rather than returning NaN. So a
    // read that lands mid-morph does not merely report a half-projected camera,
    // it takes its caller down — and the callers are ordinary background work
    // (the autosave snapshot, the View menu's limit check, the status bar),
    // none of which expects reading the camera to be fallible. The last applied
    // view is the honest answer: the morph is on its way to it, and
    // `installMorphHandling` re-applies it on arrival.
    if (!viewer || this.isMorphing()) {
      return this.lastApplied ?? useAppStore.getState().mapView;
    }
    return readMapViewFromCamera(this.Cesium, viewer);
  }

  /**
   * Animate to `view` with a linear ease, matching `map.easeTo`'s 500 ms.
   *
   * Note the globe cannot reproduce MapLibre's *shape* distinction: `easeTo`
   * interpolates the camera directly while `flyTo` traces a curved
   * zoom-out-then-in arc, whereas Cesium exposes one flight primitive that both
   * {@link easeToView} and {@link flyToView} necessarily share. Only the
   * durations differ here. If a caller ever depends on the arc — a story
   * transition that reads as "travelling" rather than "sliding" — it needs a
   * real Cesium implementation, not a duration tweak.
   */
  easeToView(view: MapViewState): void {
    this.animateTo(view, EASE_SECONDS);
  }

  /** Animate to a story-chapter location. See {@link easeToView} on the arc. */
  flyToView(location: StoryChapterLocation): void {
    this.animateTo(storyLocationView(location, this.readView()), FLY_SECONDS);
  }

  applyStoryChapterCamera(
    location: StoryChapterLocation,
    animation: StoryChapterAnimation = "flyTo",
    _rotate = false,
    onArrive?: () => void,
  ): void {
    this.stopStoryCamera();
    const token = this.storyCameraToken;
    let arrived = false;
    const arrive = () => {
      if (arrived || token !== this.storyCameraToken) return;
      arrived = true;
      onArrive?.();
    };
    // Story auto-rotation is not implemented on the globe yet. Arrival still
    // completes normally, so playback does not wait for an unsupported orbit.
    // An absent pitch/bearing keeps the current one, as MapLibre does.
    const view = storyLocationView(location, this.readView());
    if (animation === "jumpTo") {
      const applied = this.applyView(view);
      if (applied) void applied.then(arrive);
      else arrive();
      return;
    }
    this.animateTo(view, animation === "easeTo" ? EASE_SECONDS : FLY_SECONDS, arrive);
  }

  flyTo(camera: FlyToCamera): void {
    const current = this.readView();
    const clampedZoom = Math.min(this.maxZoom, Math.max(this.minZoom, camera.zoom ?? current.zoom));
    const target: MapViewState = {
      center: camera.center ?? current.center,
      zoom: clampedZoom,
      bearing: camera.bearing ?? current.bearing,
      pitch: camera.pitch ?? current.pitch,
    };
    const durationSeconds = camera.duration === undefined ? FLY_SECONDS : camera.duration / 1000;
    // Cesium's animated flyToBoundingSphere ignores heading/pitch offsets in
    // Columbus view, while direct placement honors them. When not morphing:
    // - Orientation-only edits (or zero-duration moves) place immediately and
    //   publish the settled camera readback to mapView.
    // - Combined position + orientation moves animate the position for the
    //   requested duration and apply orientation on arrival.
    const viewer = this.live();
    const orientationRequested =
      (camera.bearing !== undefined &&
        Math.abs(normalizeBearing(target.bearing - current.bearing)) > 1e-4) ||
      (camera.pitch !== undefined && Math.abs(target.pitch - current.pitch) > 1e-4);
    if (
      viewer?.scene.mode === this.Cesium.SceneMode.COLUMBUS_VIEW &&
      !this.isMorphing() &&
      orientationRequested
    ) {
      const positionChanged =
        (camera.center !== undefined &&
          (Math.abs(normalizeBearing(target.center[0] - current.center[0])) > 1e-6 ||
            Math.abs(target.center[1] - current.center[1]) > 1e-6)) ||
        (camera.zoom !== undefined && Math.abs(target.zoom - current.zoom) > 1e-4);
      if (!positionChanged || durationSeconds <= 0) {
        this.placeProgrammaticView(target);
        return;
      }
      this.animateTo(target, durationSeconds, undefined, () => {
        this.placeProgrammaticView(target);
      });
      return;
    }
    this.animateTo(target, durationSeconds);
  }

  /**
   * Place the camera programmatically (without suppressing store publication as
   * a store-originated echo) and publish the actual settled readback to `mapView`.
   */
  private placeProgrammaticView(view: MapViewState): void {
    const viewer = this.live();
    if (!viewer || this.isMorphing()) return;
    const gen = ++this.placementGen;
    const clampedZoom = Math.min(this.maxZoom, Math.max(this.minZoom, view.zoom));
    const target: MapViewState = { ...view, zoom: clampedZoom };
    this.placementSuperseded = false;
    this.followedView = null;
    this.flightPending = false;
    this.runningReset = null;
    const interrupted = this.flightArrive;
    this.flightArrive = null;
    viewer.camera.cancelFlight();
    this.lastGroundHeight = groundHeightAt(this.Cesium, viewer, target.center[0], target.center[1]);
    applyMapViewToCamera(this.Cesium, viewer, target);
    interrupted?.();
    this.publishSettledProgrammaticView();
    const remove = viewer.scene.postRender.addEventListener(() => {
      remove();
      if (gen !== this.placementGen) return;
      this.publishSettledProgrammaticView();
    });
    viewer.scene.requestRender();
  }

  /** Publish the actual camera readback after a programmatic placement. */
  private publishSettledProgrammaticView(): void {
    const live = this.live();
    if (!live || this.isMorphing()) return;
    const actual = readMapViewFromCamera(this.Cesium, live);
    this.lastApplied = actual;
    const store = useAppStore.getState();
    if (store.ui.storymapPresenting) return;
    if (this.isPrimary) {
      if (!isSameReadoutView(actual, store.mapView)) store.setMapView(actual, false);
      store.setCameraAltitude(this.readCameraAltitude());
      return;
    }
    if (store.mapLayout.syncView && !isSameReadoutView(actual, store.mapView)) {
      store.setMapView(actual, false);
    }
    const paneId = this.viewId;
    if (paneId === undefined) return;
    const paneView = store.secondaryMapViews.find((pane) => pane.id === paneId)?.view;
    if (!paneView || !isSameReadoutView(actual, paneView)) {
      store.setSecondaryMapView(paneId, actual, false);
    }
  }

  zoomIn(): void {
    const view = this.readView();
    this.animateTo({ ...view, zoom: view.zoom + 1 });
  }

  zoomOut(): void {
    const view = this.readView();
    this.animateTo({ ...view, zoom: view.zoom - 1 });
  }

  resetNorth(): void {
    this.resetOrientation({ bearing: 0 });
  }

  resetNorthPitch(): void {
    this.resetOrientation({ bearing: 0, pitch: 0 });
  }

  resetPitch(): void {
    this.resetOrientation({ pitch: 0 });
  }

  private resetOrientation(target: OrientationTarget): void {
    const merged: OrientationTarget = { ...this.runningReset, ...target };
    // A flight with nowhere to go completes inside `animateTo`.
    let landed = false;
    this.animateTo({ ...this.readView(), ...merged }, RESET_SECONDS, () => {
      landed = true;
      this.runningReset = null;
    });
    if (!landed) this.runningReset = merged;
  }

  fitBounds(bounds: [number, number, number, number], options?: FitBoundsOptions): void {
    const viewer = this.live();
    // Cesium throws from `flyTo` mid-morph; skip the fit as `animateTo` does.
    if (!viewer || this.isMorphing()) return;
    const [west, south, east, north] = bounds;
    if (![west, south, east, north].every((value) => Number.isFinite(value))) return;
    // A degenerate point-sized box cannot be fit; fly to the point instead.
    // `fitLayer` on a single-point layer produces exactly this box, and a
    // zero-area Rectangle has no "zoom to fit" — Cesium would derive a
    // nonsensical camera distance from it. Mirrors MapController.fitBounds,
    // including its zoom floor, so a single marker frames the same on both
    // engines. `animateTo` starts its own flight (or none, mid-morph).
    if (west === east && south === north) {
      const pointZoom = Math.max(this.readView().zoom, POINT_FIT_ZOOM);
      this.animateTo(
        {
          center: [west, south],
          zoom: options?.maxZoom !== undefined ? Math.min(pointZoom, options.maxZoom) : pointZoom,
          bearing: 0,
          pitch: options?.pitch ?? 0,
        },
        FLY_SECONDS,
      );
      return;
    }
    // Cesium Rectangle.fromDegrees can clip tiny (< ~17 m) sub-cell footprints
    // such as fine Plus Code or H3 cells; derive a viewport-fitting zoom and
    // fly to the center directly (allowing zoom-out when starting closer).
    if (Math.max(Math.abs(east - west), Math.abs(north - south)) < 0.00015) {
      const maxZoom = options?.maxZoom !== undefined ? Math.min(20, options.maxZoom) : 20;
      const zoom = fitBoundsZoom(
        bounds,
        canvasWidth(viewer),
        canvasHeight(viewer),
        options?.padding,
        maxZoom,
        this.readView().bearing,
      );
      this.flyTo({
        center: [(west + east) / 2, (south + north) / 2],
        zoom,
        pitch: options?.pitch ?? 0,
      });
      return;
    }
    this.startFlight();
    const [rectWest, rectEast] = cesiumLongitudes(west, east);
    viewer.camera.flyTo({
      destination: this.Cesium.Rectangle.fromDegrees(rectWest, south, rectEast, north),
      duration: FLY_SECONDS,
      complete: () => this.settleStillFlight(),
    });
  }

  fitLayer(layer: GeoLibreLayer): boolean {
    const bounds = getLayerBounds(layer);
    if (bounds) {
      this.fitBounds(bounds);
      return true;
    }
    // An Ion asset, a tileset by URL, CZML and KML keep no bounds in the store:
    // their extent belongs to the Cesium object the sync loads. Hand the fit
    // over, including for a layer added a moment ago whose object is still
    // loading — the sync flies as soon as it has one, and reports that flight
    // through `onFlyTo`.
    this.layerSync.zoomToLayer(layer.id);
    return true;
  }

  readCameraAltitude(): number | null {
    const viewer = this.live();
    // Unreadable mid-morph, the same way {@link readView} is: the camera is
    // between two frames of reference and its cartographic height means nothing
    // in either. `null` is the value callers already handle for "no altitude".
    if (!viewer || this.isMorphing()) return null;
    const carto = this.Cesium.Cartographic.fromCartesian(viewer.camera.positionWC);
    if (!carto || !Number.isFinite(carto.height)) return null;
    const ground = groundHeightAt(
      this.Cesium,
      viewer,
      this.Cesium.Math.toDegrees(carto.longitude),
      this.Cesium.Math.toDegrees(carto.latitude),
    );
    return carto.height - ground;
  }

  /**
   * Morph the scene to a projection preference, deferring it while another
   * morph is running (Cesium would otherwise cut that one short).
   *
   * Args:
   *   projection: The preferred projection, if any.
   */
  private applyProjection(projection: MapProjection | undefined): void {
    const viewer = this.live();
    if (!viewer || !projection) return;
    if (this.isMorphing()) {
      this.pendingProjection = projection;
      return;
    }
    this.pendingProjection = null;
    const scene = viewer.scene as {
      morphTo2D?: (duration: number) => void;
      morphTo3D?: (duration: number) => void;
    };
    if (projection === "mercator") {
      // Any settled non-2D mode (3D or Columbus view) morphs to 2D.
      if (viewer.scene.mode === this.Cesium.SceneMode.SCENE2D) return;
      if (typeof scene.morphTo2D === "function") scene.morphTo2D(0);
      else {
        viewer.scene.mode = this.Cesium.SceneMode.SCENE2D;
        notifyMapDisplayCrsChange();
      }
    } else if (projection === "globe") {
      if (viewer.scene.mode === this.Cesium.SceneMode.SCENE3D) return;
      if (typeof scene.morphTo3D === "function") scene.morphTo3D(0);
      else {
        viewer.scene.mode = this.Cesium.SceneMode.SCENE3D;
        notifyMapDisplayCrsChange();
      }
    }
  }

  /** Both flat scene modes use the projected map instead of the 3D ellipsoid. */
  readProjection(): MapProjection {
    const mode = this.live()?.scene.mode;
    return mode === this.Cesium.SceneMode.SCENE2D || mode === this.Cesium.SceneMode.COLUMBUS_VIEW
      ? "mercator"
      : "globe";
  }

  /**
   * Mercator Columbus view computes camera range at equator scale (no cos(lat)
   * factor), while 3D globe and geographic flat views scale with cos(lat).
   */
  usesLatitudeScaledAltitude(): boolean {
    const viewer = this.live();
    if (!viewer) return true;
    return !(
      viewer.scene.mode === this.Cesium.SceneMode.COLUMBUS_VIEW &&
      !!viewer.scene.mapProjection &&
      typeof this.Cesium.WebMercatorProjection === "function" &&
      viewer.scene.mapProjection instanceof this.Cesium.WebMercatorProjection
    );
  }

  applyMapPreferences(preferences: MapPreferences): void {
    const viewer = this.live();
    if (!viewer) return;

    this.applyProjection(preferences.projection);

    // MapLibre's min/max zoom become camera distance limits, which is the
    // closest Cesium analogue. The latitude the conversion needs is the camera's
    // own, so the limits track the scale the user actually sees. Bounds and
    // maxPitch have no equivalent the globe can enforce without fighting
    // Cesium's own navigation, so they are left to the 2D map.
    const { latitude } = this.Cesium.Cartographic.fromCartesian(viewer.camera.positionWC) ?? {
      latitude: 0,
    };
    const latDeg = this.Cesium.Math.toDegrees(latitude);
    const height = canvasHeight(viewer);
    const fovy = cameraFovy(viewer);
    // Remember the bounds so programmatic moves clamp to them the way
    // MapLibre's setMinZoom/setMaxZoom clamp its own camera API. Same coercion
    // as MapController.applyMapPreferences, including maxZoom never falling
    // below minZoom.
    this.minZoom = clampZoom(preferences.minZoom, 0);
    this.maxZoom = Math.max(this.minZoom, clampZoom(preferences.maxZoom, 24));
    const controller = viewer.scene.screenSpaceCameraController;
    if (Number.isFinite(preferences.maxZoom)) {
      controller.minimumZoomDistance = Math.max(
        zoomToRange(preferences.maxZoom, latDeg, height, fovy),
        1,
      );
    }
    if (Number.isFinite(preferences.minZoom)) {
      controller.maximumZoomDistance = Math.max(
        zoomToRange(preferences.minZoom, latDeg, height, fovy),
        1,
      );
    }
    // A projection morph is still running; `installMorphHandling` clamps once
    // it lands.
    if (!this.isMorphing()) this.clampCameraToZoomRange();
  }

  /**
   * The controller limits only bound user input, so pull a camera already
   * outside the zoom range (a saved view, or a lowered maxZoom) back inside.
   */
  private clampCameraToZoomRange(): void {
    const view = this.readView();
    const zoom = Math.min(this.maxZoom, Math.max(this.minZoom, view.zoom));
    // Not mid-flight: the placement would cancel it (a plugin's fly-to), and
    // the flight lands inside the new limits, which bound its target.
    if (zoom !== view.zoom && !this.flightPending) void this.applyView({ ...view, zoom });
  }

  // ------------------------------------------------------------------- layers

  syncLayers(layers: GeoLibreLayer[]): void {
    this.layers = layers;
    this.layerSync.sync(layers);
    this.layerControlHost?.refresh();
    this.layerControlHost?.syncState();
  }

  /**
   * The globe has no style-swap window to wait out — `CesiumLayerSync` already
   * defers each layer's own async create — so this is `syncLayers`.
   */
  waitAndSyncLayers(layers: GeoLibreLayer[]): void {
    this.syncLayers(layers);
  }

  /**
   * The globe never holds features the store does not: `CesiumLayerSync` builds
   * its `GeoJsonDataSource`s *from* `layer.geojson`, so there is nothing to read
   * back that the caller cannot read from the store. Returns the layer's own
   * collection rather than `null` so callers that only need the features work.
   */
  getLayerGeoJson(layerId: string): Promise<FeatureCollection | null> {
    const layer = useAppStore.getState().layers.find((entry) => entry.id === layerId);
    return Promise.resolve(layer?.geojson ?? null);
  }

  getLayerRasterSource(layerId: string): Record<string, unknown> | null {
    const layer = useAppStore.getState().layers.find((entry) => entry.id === layerId);
    return layer?.source ? { ...layer.source } : null;
  }

  // ------------------------------------------------------------------ basemap

  /**
   * Basemap visibility and opacity are applied by `CesiumCanvas`, which holds
   * the imagery-layer handles the store's Background row drives. Storing them
   * here keeps the on-map layer control's Background row in sync.
   */
  setBasemapVisible(visible: boolean): void {
    this.basemapVisible = visible;
    this.layerControlHost?.syncState();
  }

  setBasemapOpacity(opacity: number): void {
    this.basemapOpacity = opacity;
    this.layerControlHost?.syncState();
  }

  /**
   * No-op: the globe has no style document. It draws the basemap by translating
   * the store's `basemapStyleUrl` through `basemapToCesiumImagery()`, so a
   * basemap change reaches it through the store, not through this call.
   * Guarded by {@link MapEngineCapabilities.styleSpec}.
   */
  setStyle(_url: string): void {}

  /** Empty: there are no style layers to name without a style document. */
  getBasemapStyleLayerIds(): string[] {
    return [];
  }

  setBlankBackgroundColor(_color: string | null): void {}

  // ---------------------------------------------------------- story rendering

  /**
   * Story playback fades layers through their MapLibre paint properties, which
   * the globe does not have. `CesiumLayerSync` applies `layer.opacity` on sync,
   * so a story that writes opacity to the store still fades on the globe.
   */
  setStoryLayerOpacity(layerId: string, opacity: number, _durationMs?: number): void {
    this.layerSync.setStoryLayerOpacity(layerId, opacity);
  }

  /**
   * Revert all temporary layer style overrides (such as story opacities) applied
   * during playback back to their stored layer opacities.
   */
  restoreLayerStyles(): void {
    this.layerSync.restoreStoryLayerStyles();
  }

  /**
   * Synchronize the globe clock's current time to a date (e.g. from the Time Slider).
   *
   * @param date Date, timestamp string, or epoch milliseconds to set on the Cesium clock.
   */
  setTime(date: Date | string | number): void {
    this.layerSync.setTime(date);
  }

  // ------------------------------------------------------------------ picking

  /** Ground coordinates under the cursor; an ellipsoid fallback has no terrain height. */
  readPointerAtScreen(point: Cartesian2): {
    coordinates: [number, number];
    elevation: number | null;
  } | null {
    const viewer = this.live();
    if (!viewer || this.isMorphing() || !Number.isFinite(point.x) || !Number.isFinite(point.y))
      return null;
    const hit = pickGlobeHit(this.Cesium, viewer, point);
    if (!hit) return null;
    // The same ellipsoid pickGlobeHit fell back to, so a globe-less scene
    // degrades to "no hit" rather than throwing on every pointer move.
    const ellipsoid = viewer.scene.globe?.ellipsoid ?? this.Cesium.Ellipsoid.WGS84;
    const position = ellipsoid.cartesianToCartographic(hit.position);
    if (!position) return null;
    const coordinates: [number, number] = [
      this.Cesium.Math.toDegrees(position.longitude),
      this.Cesium.Math.toDegrees(position.latitude),
    ];
    if (!coordinates.every(Number.isFinite)) return null;
    return {
      coordinates,
      elevation: hit.terrain && Number.isFinite(position.height) ? position.height : null,
    };
  }

  identifyFeatures(lngLat: [number, number], layerId?: string): IdentifiedFeature[] {
    const viewer = this.live();
    if (!viewer || this.isMorphing() || !lngLat.every(Number.isFinite)) return [];
    const height = groundHeightAt(this.Cesium, viewer, lngLat[0], lngLat[1]);
    const world = this.Cesium.Cartesian3.fromDegrees(lngLat[0], lngLat[1], height);
    if (viewer.scene.mode === this.Cesium.SceneMode.SCENE3D) {
      // Projection alone also maps the far hemisphere onto the visible globe.
      // Use the public ray/ellipsoid API (EllipsoidalOccluder is private).
      const origin = viewer.camera.positionWC;
      // Below-sea-level terrain must not be rejected merely for lying inside the ellipsoid.
      const target =
        height < 0 ? this.Cesium.Cartesian3.fromDegrees(lngLat[0], lngLat[1], 0) : world;
      const direction = this.Cesium.Cartesian3.subtract(
        target,
        origin,
        new this.Cesium.Cartesian3(),
      );
      const distance = this.Cesium.Cartesian3.magnitude(direction);
      if (distance === 0) return [];
      const intersection = this.Cesium.IntersectionTests.rayEllipsoid(
        new this.Cesium.Ray(origin, direction),
        viewer.scene.globe.ellipsoid,
      );
      // Allow rounding at the surface; only intersections before the target occlude it.
      if (intersection && intersection.start > 0 && intersection.start < distance - 1) return [];
    }
    const point = this.Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, world);
    return point ? this.identifyAtScreen(point, layerId) : [];
  }

  /** Use the actual pointer position for hover/click, including elevated geometry. */
  identifyAtScreen(point: Cartesian2, layerId?: string): IdentifiedFeature[] {
    const viewer = this.live();
    if (
      !viewer ||
      this.isMorphing() ||
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      point.x < 0 ||
      point.y < 0 ||
      point.x > viewer.canvas.clientWidth ||
      point.y > viewer.canvas.clientHeight
    )
      return [];
    return this.drillPickFeatures(
      viewer,
      point,
      FEATURE_PICK_APERTURE_PX,
      FEATURE_PICK_APERTURE_PX,
      layerId,
    );
  }

  /** Features inside a screen-space box, for control `queryRenderedFeatures` box queries. */
  identifyInScreenBox(
    box: { minX: number; minY: number; maxX: number; maxY: number },
    layerId?: string,
  ): IdentifiedFeature[] {
    const viewer = this.live();
    if (
      !viewer ||
      this.isMorphing() ||
      ![box.minX, box.minY, box.maxX, box.maxY].every(Number.isFinite)
    )
      return [];
    const canvasWidth = viewer.canvas.clientWidth;
    const canvasHeight = viewer.canvas.clientHeight;
    const minX = Math.max(0, Math.min(box.minX, box.maxX));
    const maxX = Math.min(canvasWidth, Math.max(box.minX, box.maxX));
    const minY = Math.max(0, Math.min(box.minY, box.maxY));
    const maxY = Math.min(canvasHeight, Math.max(box.minY, box.maxY));
    if (!(maxX >= minX) || !(maxY >= minY)) return [];
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const center = this.Cesium.Cartesian2
      ? new this.Cesium.Cartesian2(cx, cy)
      : ({ x: cx, y: cy } as Cartesian2);
    const scaleX =
      canvasWidth > 0 && Number.isFinite(viewer.canvas.width) && viewer.canvas.width > 0
        ? viewer.canvas.width / canvasWidth
        : 1;
    const scaleY =
      canvasHeight > 0 && Number.isFinite(viewer.canvas.height) && viewer.canvas.height > 0
        ? viewer.canvas.height / canvasHeight
        : 1;
    const width = Math.max(1, Math.ceil((maxX - minX) * scaleX));
    const height = Math.max(1, Math.ceil((maxY - minY) * scaleY));
    return this.drillPickFeatures(viewer, center, width, height, layerId);
  }

  private drillPickFeatures(
    viewer: CesiumWidget,
    center: Cartesian2,
    width: number,
    height: number,
    layerId?: string,
  ): IdentifiedFeature[] {
    const results: IdentifiedFeature[] = [];
    const seen = new Set<string>();
    for (const picked of viewer.scene.drillPick(center, undefined, width, height)) {
      const entity = picked?.id ?? picked?.primitive?.id;
      if (!entity || typeof entity !== "object") continue;
      const feature = this.layerSync.resolveFeature(entity);
      if (!feature || (layerId !== undefined && feature.layerId !== layerId)) continue;
      const key = JSON.stringify([feature.layerId, feature.featureId]);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(feature);
    }
    return results;
  }

  highlightFeature(
    layer: GeoLibreLayer | undefined,
    featureId: string | string[] | null,
    options: { fit?: boolean } = {},
  ): void {
    if (!this.live()) return;
    const ids = featureId === null ? [] : Array.isArray(featureId) ? featureId : [featureId];
    this.layerSync.highlight(layer?.id, ids);
    if (!options.fit || !layer || !ids.length) return;
    // CZML/KML entities are time-dynamic. Their materialized GeoJSON table row
    // is only a stable attribute anchor, so fitting that point would dive to an
    // obsolete ground location while the satellite remains hundreds of
    // kilometres away. Frame the live Cesium entity positions instead.
    const livePositions = this.layerSync.featurePositions(layer.id, ids);
    if (livePositions.length > 0) {
      const coordinates = livePositions.map((position) => {
        const cartographic = this.Cesium.Cartographic.fromCartesian(position);
        return [
          this.Cesium.Math.toDegrees(cartographic.longitude),
          this.Cesium.Math.toDegrees(cartographic.latitude),
        ] as const;
      });
      if (coordinates.length === 1) {
        // Frame the sub-satellite point at a regional scale. This keeps the
        // moving object, its close-range label, and the Earth beneath it in the
        // same view; targeting the elevated Cartesian directly can put the
        // globe behind the camera.
        this.animateTo({ center: [...coordinates[0]], zoom: 4, bearing: 0, pitch: 0 }, FLY_SECONDS);
      } else {
        const latitudes = coordinates.map(([, latitude]) => latitude);
        // Short way round: a pair at 179° and -179° is two degrees apart, not
        // 358°. fitBounds hands the unwrapped pair to Cesium as west > east.
        const [west, east] = shortestLongitudeExtent(
          coordinates.map(([longitude]) => [longitude, longitude]),
        ) ?? [-180, 180];
        this.fitBounds([west, Math.min(...latitudes), east, Math.max(...latitudes)]);
      }
      return;
    }
    if (!layer.geojson) return;
    const selected = new Set(ids);
    const features = layer.geojson.features.filter((feature, index) =>
      selected.has(String(feature.id ?? index)),
    );
    const bounds = getLayerBounds({
      ...layer,
      geojson: { type: "FeatureCollection", features },
    });
    if (features.length && bounds) this.fitBounds(bounds);
  }

  clearFeatureHighlight(): void {
    if (!this.live()) return;
    this.layerSync.highlight(undefined, []);
    this.live()?.scene.requestRender();
  }

  private drawingDispose: (() => void) | null = null;
  private extentDrawingSlot = createExtentDrawingSlot();
  private extentDisposers = new Set<() => void>();
  private renderSurface: MapRenderSurface | null = null;
  private cameraMoving = false;

  getRenderSurface(): MapRenderSurface | null {
    const viewer = this.live();
    if (!viewer) return null;
    const C = this.Cesium;
    this.renderSurface ??= {
      getCanvas: () => viewer.canvas,
      getContainer: () => viewer.container as HTMLElement,
      getBearing: () => this.readView().bearing,
      redraw: () => viewer.render(),
      project: ([lng, lat]) => {
        const toWindow = (lon: number, la: number) =>
          C.SceneTransforms.worldToWindowCoordinates(
            viewer.scene,
            C.Cartesian3.fromDegrees(lon, la, groundHeightAt(C, viewer, lon, la)),
          );
        let point = toWindow(lng, lat);
        if (!point) {
          // Behind the camera (the user panned or tilted after drawing an
          // extent): clamp into the visible rectangle so the caller clips to
          // the canvas edge, the way MapLibre's off-screen pixel degrades,
          // instead of failing the whole capture.
          const view = viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid);
          if (view) {
            const degrees = C.Math.toDegrees;
            const west = degrees(view.west);
            let east = degrees(view.east);
            if (east < west) east += 360;
            let lon = lng < west ? lng + 360 : lng;
            if (lon > east) lon = lon - 360 >= west ? lon - 360 : east;
            lon = Math.min(east, Math.max(west, lon));
            const la = Math.min(degrees(view.north), Math.max(degrees(view.south), lat));
            point = toWindow(lon, la);
          }
        }
        if (!point) throw new Error("The requested extent is outside the globe view");
        return point;
      },
      unproject: ([x, y]) => {
        const location = pickDrawingLocation(C, viewer, { x, y });
        return location ? { lng: location[0], lat: location[1] } : null;
      },
    };
    return this.renderSurface;
  }

  getRenderStatus(): { pending: string[]; errors: string[] } {
    const viewer = this.live();
    if (!viewer) return { pending: [], errors: ["The globe is not available"] };
    const status = this.layerSync.getRenderStatus();
    if (!viewer.scene.globe.tilesLoaded) status.pending.push("Globe tiles");
    if (this.isMorphing()) status.pending.push("Globe projection");
    if (this.cameraMoving) status.pending.push("Globe camera");
    if (!viewer.dataSourceDisplay.ready) status.pending.push("Globe features");
    return status;
  }

  captureImage(): Promise<Blob> {
    return captureEngineImage(this);
  }

  onMapClick(listener: (lngLat: [number, number]) => void): () => void {
    const viewer = this.live();
    if (!viewer) return () => {};
    const handler = new this.Cesium.ScreenSpaceEventHandler(viewer.canvas);
    handler.setInputAction((event: { position: { x: number; y: number } }) => {
      const location = pickDrawingLocation(this.Cesium, viewer, event.position);
      if (location) listener(location);
    }, this.Cesium.ScreenSpaceEventType.LEFT_CLICK);
    return () => {
      if (!handler.isDestroyed()) handler.destroy();
    };
  }

  isCameraMoving(): boolean {
    return this.cameraMoving;
  }

  onCameraMove(listener: () => void): () => void {
    const viewer = this.live();
    if (!viewer) return () => {};
    const onRender = () => {
      if (this.cameraMoving) listener();
    };
    return viewer.scene.preRender.addEventListener(onRender);
  }

  onCameraIdle(listener: () => void): () => void {
    return this.live()?.camera.moveEnd.addEventListener(listener) ?? (() => {});
  }
  stopCamera(): void {
    this.stopStoryCamera();
  }
  stopStoryCamera(): void {
    this.storyCameraToken++;
    this.runningReset = null;
    this.flightArrive = null;
    this.live()?.camera.cancelFlight();
    this.settleStillFlight();
  }
  suspendNavigation(): () => void {
    const viewer = this.live();
    return viewer ? suspendCesiumNavigation(viewer) : () => {};
  }

  startManualPlacement(lngLat: [number, number], options: ManualPlacementOptions): () => void {
    this.drawingDispose?.();
    const viewer = this.live();
    if (!viewer) return () => {};
    this.drawingDispose = placeCesiumPin(this.Cesium, viewer, lngLat, options, (element) => {
      const control = {
        onAdd: () => element,
        onRemove: () => element.remove(),
      };
      if (this.addControl(control, "top-left")) return () => this.removeControl(control);
      viewer.container.append(element);
      return () => element.remove();
    });
    return this.drawingDispose;
  }

  drawExtent(options: ExtentDrawingOptions): () => void {
    this.drawingDispose?.();
    const viewer = this.live();
    if (!viewer) {
      this.extentDrawingSlot.dispose();
      return () => {};
    }
    return this.extentDrawingSlot.start(options, (wrappedOptions) =>
      drawExtentOnCanvas(
        viewer.canvas,
        (point) => pickDrawingLocation(this.Cesium, viewer, point),
        () => suspendCesiumNavigation(viewer),
        wrappedOptions,
      ),
    );
  }

  getViewBounds(): MapExtent | null {
    const viewer = this.live();
    if (!viewer || this.isMorphing()) return null;
    const rectangle = viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid);
    if (!rectangle) return null;
    const degrees = this.Cesium.Math.toDegrees;
    const west = degrees(rectangle.west);
    const east = degrees(rectangle.east);
    // Cesium inverts the pair across the antimeridian; MapExtent unwraps it.
    return [
      west,
      degrees(rectangle.south),
      east < west ? east + 360 : east,
      degrees(rectangle.north),
    ];
  }

  showSearchResult(geometry: Point | Polygon): () => void {
    const viewer = this.live();
    if (!viewer) return () => {};
    const C = this.Cesium;
    const color = C.Color.fromCssColorString(SEARCH_HIGHLIGHT_COLOR);
    const primitives: unknown[] = [];
    let unsubscribeTileLoad: (() => void) | null = null;
    if (geometry.type === "Point") {
      const [lon, lat] = geometry.coordinates;
      let lastHeight = groundHeightAt(C, viewer, lon, lat);
      const points = new C.PointPrimitiveCollection();
      const marker = points.add({
        position: C.Cartesian3.fromDegrees(lon, lat, lastHeight),
        color,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        pixelSize: 12,
        outlineColor: C.Color.WHITE,
        outlineWidth: 2,
      });
      primitives.push(viewer.scene.primitives.add(points));
      const tileEvent = viewer.scene.globe?.tileLoadProgressEvent;
      if (tileEvent) {
        const onTileLoad = (queued: number) => {
          if (queued > 0 || viewer.isDestroyed() || points.isDestroyed()) return;
          const height = groundHeightAt(C, viewer, lon, lat);
          if (Math.abs(height - lastHeight) < 0.5) return;
          lastHeight = height;
          marker.position = C.Cartesian3.fromDegrees(lon, lat, height);
          viewer.scene.requestRender();
        };
        tileEvent.addEventListener(onTileLoad);
        unsubscribeTileLoad = () => {
          if (!viewer.isDestroyed()) {
            viewer.scene.globe?.tileLoadProgressEvent?.removeEventListener(onTileLoad);
          }
        };
      }
    } else {
      const positions = geometry.coordinates[0].map((p) => C.Cartesian3.fromDegrees(p[0], p[1]));
      const holeRings = geometry.coordinates
        .slice(1)
        .filter((ring) => ring.length >= 3)
        .map((ring) => ring.map((p) => C.Cartesian3.fromDegrees(p[0], p[1])));
      const holes = holeRings.map((ring) => new C.PolygonHierarchy(ring));
      const ground = this.terrainEnabled;
      const Fill = ground ? C.GroundPrimitive : C.Primitive;
      const Line = ground ? C.GroundPolylinePrimitive : C.Primitive;
      const LineGeometry = ground ? C.GroundPolylineGeometry : C.PolylineGeometry;
      const fill = new Fill({
        geometryInstances: new C.GeometryInstance({
          geometry: new C.PolygonGeometry({
            polygonHierarchy: new C.PolygonHierarchy(positions, holes),
            ...(ground ? {} : { perPositionHeight: true }),
          }),
          attributes: {
            color: C.ColorGeometryInstanceAttribute.fromColor(color.withAlpha(0.15)),
          },
        }),
        appearance: new C.PerInstanceColorAppearance({
          flat: true,
          translucent: true,
          closed: true,
        }),
      });
      const outlineInstances = [positions, ...holeRings].map(
        (ringPositions) =>
          new C.GeometryInstance({
            geometry: new LineGeometry({ positions: ringPositions, width: 2 }),
            attributes: {
              color: C.ColorGeometryInstanceAttribute.fromColor(color),
            },
          }),
      );
      const outline = new Line({
        geometryInstances: outlineInstances,
        appearance: new C.PolylineColorAppearance({ translucent: true }),
      });
      primitives.push(viewer.scene.primitives.add(fill), viewer.scene.primitives.add(outline));
    }
    const dispose = () => {
      if (!this.extentDisposers.delete(dispose)) return;
      unsubscribeTileLoad?.();
      if (!viewer.isDestroyed()) {
        for (const primitive of primitives) viewer.scene.primitives.remove(primitive);
        viewer.scene.requestRender();
      }
    };
    this.extentDisposers.add(dispose);
    viewer.scene.requestRender();
    return dispose;
  }

  showExtent(extent: MapExtent): () => void {
    const viewer = this.live();
    if (!viewer) return () => {};
    const C = this.Cesium;
    const [west, south, north] = [extent[0], extent[1], extent[3]];
    // Rectangle geometry requires east <= 180; an unwrapped crossing is handed
    // to Cesium in its own inverted (west > east) form.
    const east = extent[2] > 180 ? extent[2] - 360 : extent[2];
    const entity = viewer.entities.add({
      rectangle: {
        coordinates: C.Rectangle.fromDegrees(west, south, east, north),
        material: C.Color.fromCssColorString("#38bdf8").withAlpha(0.2),
      },
      polyline: {
        positions: C.Cartesian3.fromDegreesArray([
          west,
          south,
          east,
          south,
          east,
          north,
          west,
          north,
          west,
          south,
        ]),
        width: 2,
        material: C.Color.fromCssColorString("#38bdf8"),
        clampToGround: true,
        arcType: C.ArcType.RHUMB,
      },
    });
    const dispose = () => {
      if (!this.extentDisposers.delete(dispose)) return;
      if (!viewer.isDestroyed()) {
        viewer.entities.remove(entity);
        viewer.scene.requestRender();
      }
    };
    this.extentDisposers.add(dispose);
    viewer.scene.requestRender();
    return dispose;
  }

  // ----------------------------------------------------------------- controls

  /**
   * Mount a control on the globe's control host.
   *
   * Only the **primary** globe has one. The host is a module-level singleton
   * keyed to whichever globe owns the primary map area, so delegating from a
   * grid pane's engine would mount the pane's control onto a different viewer
   * — or onto nothing at all when the primary renderer is MapLibre. A pane
   * reports `false`, the same answer every caller already reads as "this engine
   * has nowhere to host it".
   */
  addControl(control: maplibregl.IControl, position?: maplibregl.ControlPosition): boolean {
    if (!this.isPrimary) return false;
    // Return the host's own result: it answers `false` for a control that is
    // already mounted, and a caller that reads `true` there would double-count
    // its registration.
    return getPrimaryCesiumControlHost()?.addControl(control, position) ?? false;
  }

  /**
   * The MapLibre-shaped map plugin controls receive on the globe: camera,
   * events and DOM through the globe, and a style that is recorded rather
   * than drawn (see `CesiumControlHost`). Null for a grid pane, which hosts no
   * controls, and before the primary host exists.
   */
  getControlMap(): maplibregl.Map | null {
    if (!this.isPrimary) return null;
    return getPrimaryCesiumControlHost()?.getControlMap() ?? null;
  }

  /** No-op for a grid pane, which never mounted a control. See {@link addControl}. */
  removeControl(control: maplibregl.IControl): void {
    if (!this.isPrimary) return;
    getPrimaryCesiumControlHost()?.removeControl(control);
  }

  /**
   * Put a control the canvas built under a built-in control id, so the app's
   * existing Controls menu can govern it (issue #2270).
   *
   * Home maps to compass, the scene-mode picker to globe, and fullscreen
   * keeps its shared id. Controls without a globe counterpart are refused.
   */
  registerBuiltInControl(control: BuiltInMapControl, instance: maplibregl.IControl): void {
    this.builtInControls.set(control, instance);
    // Mount it here, in the state it was last given, rather than leaving the
    // canvas to mount every control visible at top-right and the Controls
    // menu to correct that a frame later: a control the user hid would flash
    // on every remount, and one a plugin moved would snap back to the default
    // corner (#2295 review). A pane has no host to mount on; see `addControl`.
    if (!this.isPrimary) return;
    const state = primaryBuiltInControlState.get(control);
    if (state?.visible === false) return;
    getPrimaryCesiumControlHost()?.addControl(instance, this.getBuiltInControlPosition(control));
  }

  /**
   * Mount the on-map layer control onto the primary globe's control host,
   * honouring any visibility and corner remembered across renderer swaps.
   */
  mountLayerControl(): boolean {
    if (!this.isPrimary || !this.layerControlHost || !this.live()) return false;
    if (primaryBuiltInControlState.get("layer-control")?.visible === false) return false;
    return this.layerControlHost.add(this.getBuiltInControlPosition("layer-control"));
  }

  setBuiltInControlVisible(control: BuiltInMapControl, visible: boolean): boolean {
    // Terrain is a scene setting; unlike fullscreen it has no separate control
    // instance. The menu and project restore must still reach the engine.
    if (control === "terrain" && this.isPrimary) return this.setTerrainEnabled(visible);
    if (control === "layer-control") {
      if (!this.isPrimary || !this.layerControlHost || !this.live()) return false;
      const host = getPrimaryCesiumControlHost();
      if (!host) return false;
      if (visible) {
        if (
          !this.layerControlHost.isMounted() &&
          !this.layerControlHost.add(this.getBuiltInControlPosition("layer-control"))
        ) {
          return false;
        }
      } else {
        this.layerControlHost.remove();
      }
      rememberPrimaryBuiltInControl(control, { visible });
      return true;
    }
    const instance = this.builtInControls.get(control);
    if (!instance || !this.isPrimary) return false;
    const host = getPrimaryCesiumControlHost();
    if (!host) return false;
    // `addControl` is a no-op for a control already mounted and `removeControl`
    // for one already gone, so repeated calls (project restore replays every
    // control's visibility) settle rather than stacking duplicates.
    if (visible) host.addControl(instance, this.getBuiltInControlPosition(control));
    else host.removeControl(instance);
    rememberPrimaryBuiltInControl(control, { visible });
    return true;
  }

  getBuiltInControlPosition(control: BuiltInMapControl): maplibregl.ControlPosition {
    if (!this.isPrimary) return "top-right";
    return primaryBuiltInControlState.get(control)?.position ?? "top-right";
  }

  setBuiltInControlPosition(
    control: BuiltInMapControl,
    position: maplibregl.ControlPosition,
  ): boolean {
    if (control === "layer-control") {
      if (
        !this.isPrimary ||
        !this.layerControlHost ||
        !this.live() ||
        !getPrimaryCesiumControlHost()
      )
        return false;
      if (!["top-left", "top-right", "bottom-left", "bottom-right"].includes(position))
        return false;
      this.layerControlHost.setPosition(position);
      rememberPrimaryBuiltInControl(control, { position });
      return true;
    }
    const instance = this.builtInControls.get(control);
    if (!instance || !this.isPrimary) return false;
    const host = getPrimaryCesiumControlHost();
    if (!host?.setControlPosition(instance, position)) return false;
    rememberPrimaryBuiltInControl(control, { position });
    return true;
  }

  setCompassLabel(_label: string): void {}

  setBackgroundLabel(_label: string): void {}

  // ------------------------------------------------------------------ terrain

  isTerrainEnabled(): boolean {
    return this.terrainEnabled;
  }

  /**
   * Toggle native terrain (COG, World Terrain, or keyless Terrarium). Unlike MapLibre — where terrain is a raster-DEM
   * source added to the style — this swaps the globe's terrain provider, so the
   * relief is real geometry rather than a displacement of the basemap.
   *
   * Returns whether the toggle was accepted; the provider itself loads
   * asynchronously and is best-effort, matching how `CesiumCanvas` adds terrain
   * at mount.
   */
  setTerrainEnabled(enabled: boolean): boolean {
    const viewer = this.live();
    if (!viewer) return false;
    if (this.terrainEnabled === enabled) return true;
    if (!enabled) {
      this.terrainEnabled = false;
      this.terrainRequest++;
      viewer.terrainProvider = new this.Cesium.EllipsoidTerrainProvider();
      return true;
    }
    void this.enableWorldTerrain();
    return true;
  }

  /**
   * Await-able form of `setTerrainEnabled(true)`, for the mount path.
   *
   * `CesiumCanvas` adds terrain *before* it seeds the camera, because
   * ground height is what turns MapLibre's zoom into a camera distance — seeding
   * first would place the first frame against the ellipsoid and rely on the
   * terrain correction to fix it. The interface form cannot express that (it
   * returns `boolean`), so the mount path calls this and the interface delegates
   * to it fire-and-forget.
   *
   * A saved Ion asset that fails to load (revoked, deleted, wrong account) falls
   * back to World Terrain rather than leaving the globe with none. Callers that
   * are switching the source themselves pass `false` so they see the failure
   * and can keep the previous source.
   */
  async enableWorldTerrain(fallbackFromIon = true): Promise<boolean> {
    this.terrainEnabled = true;
    const request = ++this.terrainRequest;
    try {
      const provider =
        this.cogTerrain || !this.worldTerrainAvailable
          ? (this.terrainProvider ??= new TerrariumTerrainProvider(
              this.Cesium,
              this.cogTerrain?.renderTile,
              this.cogTerrain ? 22 : 15,
            ))
          : this.terrainIonAssetId !== null
            ? await this.loadIonTerrain(this.terrainIonAssetId).catch((error: unknown) => {
                if (!fallbackFromIon) throw error;
                return this.Cesium.createWorldTerrainAsync();
              })
            : await this.Cesium.createWorldTerrainAsync();
      const viewer = this.live();
      // The toggle may have been reversed, or the viewer destroyed, while the
      // provider loaded; applying it then would resurrect terrain the user just
      // turned off.
      if (viewer && this.terrainEnabled && request === this.terrainRequest) {
        viewer.terrainProvider = provider;
        return true;
      }
      return false;
    } catch {
      // Allow a subsequent enable to retry, without resetting a newer request.
      if (request === this.terrainRequest) this.terrainEnabled = false;
      return false;
    }
  }

  /** Resolve the project-selected Ion terrain asset, using the configured token explicitly. */
  private async loadIonTerrain(assetId: number): Promise<CesiumTerrainProvider> {
    if (!this.ionToken) throw new Error("A Cesium Ion token is required for Ion terrain.");
    const resource = await this.Cesium.IonResource.fromAssetId(assetId, {
      accessToken: this.ionToken,
    });
    return this.Cesium.CesiumTerrainProvider.fromUrl(resource);
  }

  getTerrainIonAssetId(): number | null {
    return this.terrainIonAssetId;
  }

  async setTerrainIonAssetId(assetId: number | null): Promise<boolean> {
    if (assetId !== null && (!Number.isSafeInteger(assetId) || assetId <= 0 || !this.ionToken))
      return false;
    if (this.terrainIonAssetId === assetId) return true;
    const previous = this.terrainIonAssetId;
    this.terrainIonAssetId = assetId;
    if (!this.terrainEnabled) {
      this.terrainRequest++;
      return true;
    }
    const before = this.terrainRequest;
    const applied = await this.enableWorldTerrain(false);
    // Roll back only a genuine load failure. A newer request (another asset, a
    // COG switch, or terrain turned off) bumps `terrainRequest` past ours, and
    // restoring `previous` then would override that newer state.
    if (!applied && this.terrainRequest === before + 1 && this.terrainIonAssetId === assetId) {
      this.terrainIonAssetId = previous;
      if (this.live()) await this.enableWorldTerrain();
    }
    return applied;
  }

  getTerrainExaggeration(): number {
    return this.terrainExaggeration;
  }

  setTerrainExaggeration(exaggeration: number): void {
    const viewer = this.live();
    this.terrainExaggeration = exaggeration;
    if (viewer) viewer.scene.verticalExaggeration = exaggeration;
  }

  getTerrainCogSource(): string | null {
    return this.cogTerrainUrl;
  }

  getTerrainCogSourceName(): string | null {
    return this.cogTerrainSourceName;
  }

  hasCustomTerrainSource(): boolean {
    return this.cogTerrain !== null;
  }

  async readTerrainDemTile(z: number, x: number, y: number): Promise<Float32Array | null> {
    if (!this.cogTerrain?.readElevationTile) return null;
    return this.cogTerrain.readElevationTile(z, x, y);
  }

  async setTerrainCogSource(source: string | Blob | null, band = 1): Promise<boolean> {
    if (!this.live()) return false;
    const normalized = typeof source === "string" ? source.trim() || null : source;
    if (this.cogTerrain === null && normalized === null) {
      // Still supersede a COG that is opening, so it cannot land after this.
      this.cogTerrainRequest++;
      this.cogTerrainUrl = null;
      return true;
    }
    const request = ++this.cogTerrainRequest;
    let registration: CogDemSourceRegistration | null;
    try {
      registration = normalized ? await registerCogDemSource(normalized, band) : null;
    } catch (error) {
      if (request !== this.cogTerrainRequest || !this.live()) return false;
      throw error;
    }
    if (request !== this.cogTerrainRequest || !this.live()) {
      registration?.dispose();
      return false;
    }
    this.terrainRequest++;
    const previousProvider = this.terrainProvider;
    const previousSource = this.cogTerrain;
    const previousUrl = this.cogTerrainUrl;
    const previousName = this.cogTerrainSourceName;
    this.terrainProvider = null;
    this.cogTerrain = registration;
    this.cogTerrainUrl = typeof normalized === "string" ? normalized : null;
    this.cogTerrainSourceName = terrainSourceDisplayName(normalized);
    if (this.terrainEnabled) {
      const before = this.terrainRequest;
      const applied = await this.enableWorldTerrain(false);
      // Clearing the COG falls back to Ion/World Terrain, which can fail to
      // load. Keep the active COG source then instead of leaving no terrain.
      if (!applied && this.terrainRequest === before + 1 && this.live()) {
        registration?.dispose();
        this.terrainProvider = previousProvider;
        this.cogTerrain = previousSource;
        this.cogTerrainUrl = previousUrl;
        this.cogTerrainSourceName = previousName;
        await this.enableWorldTerrain();
        return false;
      }
    }
    previousProvider?.destroy();
    previousSource?.dispose();
    return true;
  }

  setTerrainLabel(_label: string): void {}

  // ------------------------------------------------------------------- escape

  /** Always `null`: there is no MapLibre map behind the globe. */
  getMap(): maplibregl.Map | null {
    return null;
  }

  /**
   * The native scene, or `null` once the widget is gone. See
   * {@link CesiumSceneHandle} for who this is for.
   */
  getCesiumScene(): CesiumSceneHandle | null {
    const viewer = this.live();
    if (!viewer) return null;
    return {
      Cesium: this.Cesium,
      viewer,
      scene: viewer.scene,
      camera: viewer.camera,
      clock: viewer.clock,
      canvas: viewer.canvas,
      primary: this.isPrimary,
      requestRender: () => {
        if (!viewer.isDestroyed()) viewer.scene.requestRender();
      },
      registerMovingPointLayer: (layerId, collection, descriptions) =>
        this.layerSync.registerMovingPointLayer(layerId, collection, descriptions),
      readView: () => this.readView(),
      setCameraView: (view, options) =>
        this.placePluginView(viewer, view, options?.keepOnTerrain === true),
      releaseCameraView: () => {
        this.followedView = null;
      },
      trackCamera: () => trackCameraPose(viewer.camera),
      setLayerSplitDirections: (sides) => this.layerSync.setLayerSplitDirections(sides),
      setLayerSuppressed: (layerId, suppressed) =>
        this.layerSync.setLayerSuppressed(layerId, suppressed),
      pointClouds: this.layerSync.pointClouds,
    };
  }

  // ------------------------------------------------------------------ internal

  /** Place the camera for a plugin. See {@link CesiumSceneHandle.setCameraView}. */
  private placePluginView(viewer: CesiumWidget, view: MapViewState, keepOnTerrain: boolean): void {
    if (viewer.isDestroyed() || viewer.scene.mode === this.Cesium.SceneMode.MORPHING) return;
    applyMapViewToCamera(this.Cesium, viewer, view);
    this.supersedePlacement();
    if (keepOnTerrain) {
      this.followedView = view;
      this.followedViewLeft = trackCameraPose(viewer.camera);
      this.lastGroundHeight = groundHeightAt(this.Cesium, viewer, view.center[0], view.center[1]);
    }
    viewer.scene.requestRender();
  }

  /**
   * Flag the camera move that follows as user-driven, so the `moveEnd` handler
   * marks the project dirty.
   *
   * Raw input only. Cesium's `moveEnd` carries no user-driven flag, so this
   * stands in for MapLibre's `moveend.originalEvent` — and, like it, is set by
   * the user's own gesture and nothing else. A programmatic move does *not*
   * raise it: see {@link animateTo}.
   */
  private markUserDriven(): void {
    this.userMoved = true;
    this.supersedePlacement();
  }

  /**
   * Stop the terrain correction from re-applying the last {@link applyView}
   * placement, because the camera is leaving it.
   *
   * The correction re-applies `lastApplied` when terrain settles at a new
   * height. That is right only while the camera still sits on that placement.
   * A flight loads terrain all along its path, so the tile queue drains mid-air,
   * and re-applying the old placement then `lookAt`s the camera back where it
   * started: the fly-to-layer after a drop, or a Set View, would land at the
   * seed view instead, with nothing published to say so (#2878).
   */
  private supersedePlacement(): void {
    this.placementSuperseded = true;
    this.followedView = null;
    this.placementGen += 1;
  }

  /**
   * Note that an animated flight is leaving the current placement. The terrain
   * correction stands down until it lands, then takes over the landed view.
   */
  private startFlight(): void {
    this.supersedePlacement();
    this.flightPending = true;
    this.runningReset = null;
    // The new flight replaces the old one, whose arrival Cesium drops too.
    this.flightArrive = null;
  }

  /**
   * Make a landed flight's view the placement the terrain correction keeps
   * honest. A flight converts its target zoom to a distance against whatever
   * ground had loaded when it started, so it can land too close over terrain
   * that streams in afterwards; correcting the landed view fixes that the same
   * way it fixes an `applyView`.
   */
  private adoptLandedFlight(): void {
    const viewer = this.live();
    const view = this.lastApplied;
    if (!viewer || !view) return;
    this.lastGroundHeight = groundHeightAt(this.Cesium, viewer, view.center[0], view.center[1]);
    this.placementSuperseded = false;
  }

  /**
   * End a flight that finished, or was stopped, without moving the camera.
   *
   * The `moveEnd` handler lands a flight that moved. One that did not (a zoom
   * in already at the project's max zoom, a reset north on a north-up globe, a
   * stop before the first frame) gets no `moveEnd`: Cesium completes a flight
   * with nowhere to go at once, and raises `moveStart`/`moveEnd` only for real
   * camera motion. Without this the terrain correction would stay off until
   * the next `applyView`. A flight that is still moving is left to `moveEnd`.
   */
  private settleStillFlight(): void {
    if (!this.flightPending || this.cameraMoving) return;
    this.flightPending = false;
    if (!this.userMoved) this.adoptLandedFlight();
  }

  /**
   * Animate the camera to `view`. Never marks the project dirty.
   *
   * This matches the 2D map exactly, and the match is the point. `MapController`
   * drives MapLibre's own camera API with no `eventData`, so the resulting
   * `moveend` has no `originalEvent` and `MapCanvas` publishes it with
   * `markDirty=false` — clicking View → Zoom in, resetting the bearing, or
   * previewing a story chapter syncs the camera without flagging unsaved
   * changes. An engine that dirtied on the same actions would make identical
   * clicks behave differently depending on which renderer is drawing, which is
   * precisely what #2260 exists to prevent.
   */
  private animateTo(
    view: MapViewState,
    seconds?: number,
    onArrive?: () => void,
    onNativeComplete?: () => void,
  ): void {
    const viewer = this.live();
    if (!viewer || this.isMorphing()) {
      onArrive?.();
      return;
    }
    this.startFlight();
    const flightGen = this.placementGen;
    const arrive = onArrive ?? null;
    this.flightArrive = arrive;
    // Cesium has no "ease to a MapLibre view" primitive, so the flight is
    // expressed the same way applyView expresses a placement — a lookAt in the
    // target's local frame — with `flyTo`'s duration doing the animating.
    const [lng, lat] = view.center;
    const ground = groundHeightAt(this.Cesium, viewer, lng, lat);
    // Every programmatic camera move funnels through here, so this is where the
    // project's zoom bounds are enforced — the counterpart to MapLibre clamping
    // inside its own camera API.
    const zoom = Math.min(this.maxZoom, Math.max(this.minZoom, view.zoom));
    // Per scene mode: a camera distance in 3D and Columbus view, the width of
    // the orthographic box in 2D. `flyToBoundingSphere` reinterprets the offset
    // range exactly as `lookAt` does, so both paths agree on what a zoom means.
    const range = zoomToSceneRange(this.Cesium, viewer, { ...view, zoom });
    // The heading and pitch below are *not* flattened for 2D the way
    // `applyMapViewToCamera` flattens them (#2270 review). They do not need to
    // be: `lookAt` honours an offset's orientation in 2D — which is why the
    // instant path has to force it flat, or the map would sit visibly rotated
    // under a status bar reporting bearing 0 — but `flyToBoundingSphere` reads
    // the offset's orientation only when the scene is 3D, and passes no
    // direction/up at all in 2D *and Columbus view*. Mirroring the guard here
    // would be dead code.
    //
    // The Columbus half of that is a real limitation rather than a nicety: an
    // animated move cannot tilt or rotate a Columbus-view camera, so a story
    // chapter authored with a bearing plays back flat there. The instant path
    // (`applyView`) does honour both, and the readback
    // reports whatever ends up on screen, so nothing desynchronizes — the
    // animation is simply less expressive than in 3D.
    viewer.camera.flyToBoundingSphere(
      new this.Cesium.BoundingSphere(
        this.Cesium.Cartesian3.fromDegrees(lng, lat, ground),
        // A zero-radius sphere makes `offset.range` the whole distance, so the
        // arrival matches what applyView would have produced for this zoom.
        0,
      ),
      {
        // Same conversions applyMapViewToCamera uses, so an animated arrival and
        // an instant apply of the same view land in identical orientations.
        offset: new this.Cesium.HeadingPitchRange(
          this.Cesium.Math.toRadians(normalizeBearing(view.bearing)),
          this.Cesium.Math.toRadians(mapLibrePitchToCesiumDeg(view.pitch)),
          range,
        ),
        duration: seconds ?? EASE_SECONDS,
        complete: () => {
          if (this.flightArrive === arrive) this.flightArrive = null;
          this.settleStillFlight();
          onArrive?.();
          if (onNativeComplete && flightGen === this.placementGen) {
            onNativeComplete();
          }
        },
      },
    );
  }

  /**
   * Flag genuine camera-moving input on the globe so the `moveEnd` handler can
   * tell a real move from an autonomous settle. Only motion events count:
   * Cesium's `moveEnd` fires solely on actual camera movement, so a plain
   * click/tap that doesn't move the camera must NOT arm the flag — otherwise a
   * later autonomous settle (terrain, resize) would consume that stale flag and
   * dirty the project. A hover isn't a move either, so `pointermove` only counts
   * while a button is down.
   */
  private installInputTracking(): void {
    const viewer = this.live();
    if (!viewer) return;
    const canvas = viewer.canvas;
    const markMove = () => this.markUserDriven();
    const markDrag = (event: PointerEvent) => {
      if (event.buttons !== 0 && viewer.scene.screenSpaceCameraController?.enableInputs !== false)
        this.markUserDriven();
    };
    const opts: AddEventListenerOptions = { passive: true };
    canvas.addEventListener("pointermove", markDrag, opts);
    canvas.addEventListener("wheel", markMove, opts);
    canvas.addEventListener("touchmove", markMove, opts);
    this.disposers.push(() => {
      canvas.removeEventListener("pointermove", markDrag, opts);
      canvas.removeEventListener("wheel", markMove, opts);
      canvas.removeEventListener("touchmove", markMove, opts);
    });
  }

  /**
   * Re-apply the last placement once terrain settles at a different height.
   *
   * Terrain arrives after the camera is placed, and the ground height is what
   * turns MapLibre's zoom into a camera distance. Until the tiles for the view
   * land, `groundHeightAt` reports 0 and the camera is positioned against the
   * ellipsoid — over Las Vegas that renders ~2x too close at zoom 15. The guard
   * makes this a no-op without terrain (height stays 0) and stops it recursing:
   * the re-apply's own load settles at the same height.
   *
   * It corrects an `applyView` placement or a plugin's `followedView` only.
   * Navigating loads finer terrain, which drains the queue at a new height
   * mid-gesture; without the `placementSuperseded` guard that re-applied the
   * last settled view and yanked the camera back, so a wheel zoom over terrain
   * snapped straight back to where it started and the store never saw the move
   * (the yank's own `moveEnd` read as the suppressed echo). An animated flight
   * hits the same guard for the same reason (#2878). Once the user or a flight
   * is driving, that camera is authoritative and Cesium already keeps it above
   * terrain.
   */
  private installTerrainCorrection(): void {
    const viewer = this.live();
    if (!viewer) return;
    const onTileLoad = (queued: number) => {
      const live = this.live();
      // Not every move goes through this engine: Cesium's home button and a
      // plugin's own `camera.setView` do not.
      if (live && this.followedView && this.followedViewLeft()) this.followedView = null;
      const followed = this.followedView;
      const view = followed ?? this.lastApplied;
      if (queued > 0 || !live || !view) return;
      if (this.placementSuperseded && !followed) return;
      const height = groundHeightAt(this.Cesium, live, view.center[0], view.center[1]);
      if (Math.abs(height - this.lastGroundHeight) < 1) return;
      if (followed) this.placePluginView(live, followed, true);
      else void this.applyView(view);
    };
    viewer.scene.globe.tileLoadProgressEvent.addEventListener(onTileLoad);
    this.disposers.push(() => {
      const live = this.live();
      live?.scene.globe?.tileLoadProgressEvent.removeEventListener(onTileLoad);
    });
  }

  /** Follow Cesium's native morph endpoint without a second camera move. */
  private installMorphHandling(): void {
    const viewer = this.live();
    if (!viewer) return;
    const onMorphComplete = () => {
      // The native animation owns this camera, including any terrain settling.
      this.supersedePlacement();
      this.clampCameraToZoomRange();
      this.publishCameraView();
      notifyMapDisplayCrsChange();
      // A projection preference that landed mid-morph is applied now.
      if (this.pendingProjection) this.applyProjection(this.pendingProjection);
    };
    viewer.scene.morphComplete.addEventListener(onMorphComplete);
    this.disposers.push(() => {
      const live = this.live();
      live?.scene.morphComplete.removeEventListener(onMorphComplete);
    });
  }

  /**
   * Mirror the globe's camera back into the shared store. Echoes of our own
   * {@link applyView} are filtered by the `isSameView` guard.
   */
  private installCameraPublisher(): void {
    const viewer = this.live();
    if (!viewer) return;
    const onMoveStart = () => {
      this.cameraMoving = true;
    };
    const onMoveEnd = () => {
      this.cameraMoving = false;
      // A flight the user took over mid-air stays theirs.
      const landedFlight = this.flightPending && !this.userMoved;
      this.flightPending = false;
      this.runningReset = null;
      this.publishCameraView();
      if (landedFlight) this.adoptLandedFlight();
    };
    viewer.camera.moveStart.addEventListener(onMoveStart);
    viewer.camera.moveEnd.addEventListener(onMoveEnd);
    this.disposers.push(() => {
      const live = this.live();
      live?.camera.moveStart.removeEventListener(onMoveStart);
      live?.camera.moveEnd.removeEventListener(onMoveEnd);
    });
  }

  /** Publish a settled camera, shared by navigation and projection changes. */
  private publishCameraView(): void {
    const live = this.live();
    if (!live || this.isMorphing()) return;
    // Nothing to publish until the camera has been seeded. A fresh
    // CesiumWidget starts on its own default camera and settles onto it, which
    // fires moveEnd before `CesiumCanvas` has applied the project's view —
    // with no `lastApplied` to recognize it by, that settle would look like a
    // real move and overwrite the stored camera with Cesium's default. The
    // listener is armed in the constructor (so it cannot miss a move) rather
    // than after the seed, so the guard lives here.
    if (!this.lastApplied) return;
    const view = readMapViewFromCamera(this.Cesium, live);
    if (isSameView(view, this.lastApplied)) return;
    this.lastApplied = view;
    // Only the moves that follow real user input dirty the project; an
    // autonomous settle still syncs the camera (markDirty=false) so the panes
    // stay in step without flipping isDirty on a freshly opened project.
    const userDriven = this.userMoved;
    this.userMoved = false;
    const store = useAppStore.getState();
    if (store.ui.storymapPresenting) return;
    // Write only when the view actually differs from the stored camera:
    // `setMapView` has no same-camera guard in the store, and
    // `setSecondaryMapView`'s guard uses exact equality (which Cesium's lossy
    // readback never hits), so both are gated here with isSameView.
    if (this.isPrimary) {
      // The primary globe owns `mapView` outright (there is no pane record to
      // mirror into), so it writes regardless of the `syncView` toggle — that
      // toggle governs the secondary panes, and the primary map is the camera
      // they follow.
      if (!isSameView(view, store.mapView)) store.setMapView(view, userDriven);
      store.setCameraAltitude(this.readCameraAltitude());
      return;
    }
    if (store.mapLayout.syncView && !isSameView(view, store.mapView)) {
      store.setMapView(view, userDriven);
    }
    const paneId = this.viewId;
    if (paneId === undefined) return;
    const paneView = store.secondaryMapViews.find((pane) => pane.id === paneId)?.view;
    if (!paneView || !isSameView(view, paneView)) {
      store.setSecondaryMapView(paneId, view, userDriven);
    }
  }

  /**
   * The view last pushed into or read from the camera, for the canvas's own echo
   * guard. `CesiumCanvas` compares a store change against this before applying
   * it, so a view the globe itself just published is not re-applied.
   */
  getLastAppliedView(): MapViewState | null {
    return this.lastApplied;
  }
}

/**
 * Record a tileset's attribute names on its store layer (issue #2290).
 *
 * A 3D Tiles layer has no `layer.geojson`, so the Style panel's attribute
 * dropdowns have nothing to list until the tiles say what the features carry.
 * `metadata.fields` is the channel the panel already reads for layers in that
 * position (see `vector-layer-sync`, which fills it for control-managed vector
 * layers). Written only when the names actually differ, so a globe re-mount —
 * or a second pane drawing the same tileset — cannot loop the store.
 */
function publishTilesetFields(layerId: string, fields: string[]): void {
  const state = useAppStore.getState();
  const layer = state.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return;
  const existing = layer.metadata?.fields;
  const same =
    Array.isArray(existing) &&
    existing.length === fields.length &&
    existing.every((name, index) => name === fields[index]);
  if (same) return;
  state.updateLayer(layerId, {
    metadata: { ...layer.metadata, fields: [...fields] },
  });
}

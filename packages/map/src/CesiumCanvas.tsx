import {
  applyGroupEffects,
  applySecondaryPaneOverrides,
  availableCesiumBasemap,
  basemapToCesiumImagery,
  sameCesiumImagery,
  useAppStore,
  type CesiumBasemapImagery,
  type GeoLibreLayer,
  type MapViewState,
} from "@geolibre/core";
import type { CesiumWidget, ImageryLayer } from "@cesium/engine";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { applyBasemapAppearance, applyBasemapImagery } from "./cesium-basemap";
import { isSameReadoutView } from "./cesium-camera";
import { installCesiumInteractions } from "./cesium-interactions";
import { DEFAULT_POPUP_RANK_LABELS, type PopupRankLabels } from "./feature-popup";
import { CesiumEngine } from "./cesium-engine";
import { notifyMapDisplayCrsChange } from "./active-map-crs";
import { consumePendingIdentifyRestore } from "./map-identify-lifecycle";
import type { MapDiagnosticEvent } from "./map-diagnostic";
import type { BuiltInMapControl, MapEngine } from "./map-engine";
import { applySelectionHighlight, selectionFitKey } from "./map-selection";
import { CesiumControlHost } from "./cesium-control-host";
import { setPrimaryCesiumControlHost } from "./cesium-primary-state";
import type {
  CesiumWidgetControlHandle,
  CesiumWidgetControls,
  CesiumWidgetControlLabels,
} from "./cesium-widget-controls";
import "maplibre-gl-layer-control/style.css";
import "./layer-control-overrides.css";

// The Cesium 3D-globe view (see private/cesium-view-plan.md). M1 wired the
// build, token, and split-pane mount; M2 synced the camera with the shared store
// `mapView`; M3 (this) renders the store's data layers on the globe — GeoJSON,
// XYZ/WMS/WMTS raster tiles, and 3D Tiles — reusing the same per-pane
// layer-visibility overrides as SecondaryMapCanvas. The whole Cesium engine is
// loaded lazily inside the mount effect so it stays in its own build chunk and
// never touches the 2D boot path.

/**
 * Where copy-cesium-assets.ts stages Cesium's Workers/Assets/Widgets. Derived
 * from the app's base path (not a hardcoded `/cesium`) so it resolves under a
 * sub-path deploy — e.g. the `/demo/` build served with a relative base, where
 * an absolute `/cesium` would 404 the Workers/Assets and crash the render loop.
 */
const APP_BASE_URL =
  (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
const CESIUM_BASE_URL = `${APP_BASE_URL}cesium`;
/** id for the one-time <link> to Cesium's widget stylesheet (served from base). */
const CESIUM_CSS_LINK_ID = "cesium-widgets-css";
/**
 * The Cesium stylesheets this pane actually needs, in cascade order.
 *
 * Not the full `Widgets/widgets.css` (32 KB), which also carries the chrome for
 * the geocoder, timeline, animation dial and info box — none
 * of which this pane creates. All of them are staged by copy-cesium-assets, so
 * narrowing the links costs nothing and keeps unused rules out of the document.
 *
 * - `CesiumWidget.css` — canvas sizing, the credit container, the render-error
 *   panel. Always needed.
 * - `shared.css` — the `.cesium-button` / `.cesium-toolbar-button` base both
 *   toolbar widgets are built from. The home button has no stylesheet of its
 *   own; this is all it needs.
 * - `SceneModePicker.css` — the expanding drop-down that widget adds on top.
 * - `FullscreenButton.css` — the fullscreen button's own sizing.
 *
 * The widget sheets are only meaningful on the primary globe, the one pane that
 * hosts controls, but are linked unconditionally: the links are document-level
 * and a pane can become the primary map without a reload.
 */
const CESIUM_CSS_PATHS = [
  "/Widgets/CesiumWidget/CesiumWidget.css",
  "/Widgets/shared.css",
  "/Widgets/SceneModePicker/SceneModePicker.css",
  "/Widgets/FullscreenButton/FullscreenButton.css",
  "/Widgets/BaseLayerPicker/BaseLayerPicker.css",
] as const;

export interface CesiumCanvasProps {
  /**
   * Id of the `secondaryMapViews` entry this pane renders (label/telemetry).
   *
   * Omit it to render the **primary** map area (issue #2217). A primary globe
   * has no `secondaryMapViews` record behind it, so it reads and writes the
   * shared `mapView` directly, is never subject to the `syncView` toggle, and
   * shows every layer without per-pane visibility overrides.
   */
  viewId?: string;
  /**
   * Cesium Ion access token. It buys two things: world terrain (so tilted views
   * show relief) and Ion World Imagery as the fallback base layer for a basemap
   * with no raster form. Everything else — the globe itself, the store basemap,
   * and every data layer — works without one. The app injects this from the
   * CESIUM_TOKEN env var.
   */
  ionToken?: string;
  /**
   * Ref the globe publishes its {@link CesiumEngine} into, so the app can drive
   * it the way it drives `MapController` through `MapCanvas`'s `controllerRef`
   * (issue #2260). Set once the engine exists and nulled on unmount.
   *
   * Only meaningful for the primary globe: a grid pane's engine is not the one
   * menus and panels act on, and publishing it would let the last pane to mount
   * win the shared ref.
   */
  engineRef?: React.RefObject<MapEngine | null>;
  /** Called once the engine is live and the ref is set. */
  onEngineReady?: () => void;
  /**
   * Translated tooltips for the Cesium toolbar controls (home, scene mode).
   *
   * The controls are Cesium widgets rendered outside React, so their labels are
   * pushed in the way `MapController`'s compass and terrain labels are, rather
   * than read from a hook here — `@geolibre/map` has no i18n of its own. Omit
   * them and the widgets keep their English defaults.
   *
   * Only the primary globe hosts controls, so this is ignored on a grid pane.
   */
  controlLabels?: CesiumWidgetControlLabels;
  /** Translated accessible label for the Identify popup close button. */
  popupCloseLabel?: string;
  /** Translated text of a ranked popup field's standing ("12th highest of 67"). */
  popupRankLabels?: PopupRankLabels;
  /**
   * Forwards a layer that failed to load to the app's Diagnostics panel, the
   * way `MapCanvas` and `MapboxCanvas` forward their renderer failures.
   */
  onMapDiagnosticEvent?: (event: MapDiagnosticEvent) => void;
}

/**
 * Ensure Cesium can find its runtime assets and stylesheet before the engine
 * loads. Cesium reads `window.CESIUM_BASE_URL` at import time to locate its
 * Workers/Assets, and its widgets pull in a stylesheet we serve from the same
 * base (copied into public/cesium/ by the copy-cesium-assets Vite plugin).
 */
function prepareCesiumEnvironment(): void {
  const globalWindow = window as typeof window & { CESIUM_BASE_URL?: string };
  globalWindow.CESIUM_BASE_URL ??= CESIUM_BASE_URL;
  CESIUM_CSS_PATHS.forEach((path, index) => {
    const id = `${CESIUM_CSS_LINK_ID}-${index}`;
    if (document.getElementById(id)) return;
    const link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    link.href = `${CESIUM_BASE_URL}${path}`;
    document.head.appendChild(link);
  });
}

/**
 * A 3D globe rendered with CesiumJS. Mirrors {@link SecondaryMapCanvas}'s
 * conventions: the viewer is created exactly once in a dependency-free effect,
 * torn down on unmount, and its camera is kept in step with the shared store
 * camera.
 *
 * It serves two roles, told apart by whether `viewId` is given:
 *
 * - **A pane** in the multi-map grid, beside the MapLibre panes, backed by a
 *   `secondaryMapViews` record with its own camera and layer-visibility
 *   overrides.
 * - **The primary map area** (issue #2217), when the project's
 *   `primaryRenderer` is `"cesium"`. There is no pane record then: the globe
 *   reads and writes the shared `mapView`, ignores the `syncView` toggle (which
 *   exists to make panes follow the primary camera), and draws every layer with
 *   no per-pane overrides.
 */
export const CesiumCanvas = memo(function CesiumCanvas({
  viewId,
  ionToken,
  engineRef,
  onEngineReady,
  controlLabels,
  popupCloseLabel,
  popupRankLabels,
  onMapDiagnosticEvent,
}: CesiumCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<CesiumWidget | null>(null);
  const cesiumRef = useRef<typeof import("@cesium/engine") | null>(null);
  const engineInstanceRef = useRef<CesiumEngine | null>(null);
  const previousSelectedFeatureKey = useRef<string | null>(null);
  const interactionCleanup = useRef<(() => void) | null>(null);
  const controlHostRef = useRef<CesiumControlHost | null>(null);
  // The Cesium toolbar widgets mounted on the primary globe, kept so the label
  // effect can retranslate them and the unmount can remove them.
  const widgetControlsRef = useRef<CesiumWidgetControls | null>(null);
  // The imagery layers currently drawing the project basemap, at the bottom of
  // the stack. Tracked so a basemap change replaces exactly these and leaves
  // the data layers above them alone.
  const baseImageryLayersRef = useRef<ImageryLayer[]>([]);
  // Flips true once the viewer exists so the store-driven apply effects re-run
  // and drive the freshly created camera.
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Read the viewId/token through refs so the setup effect stays dependency-free
  // (a token change should not tear down and recreate the globe).
  const viewIdRef = useRef(viewId);
  viewIdRef.current = viewId;
  const ionTokenRef = useRef(ionToken);
  ionTokenRef.current = ionToken;
  const engineRefProp = useRef(engineRef);
  engineRefProp.current = engineRef;
  const onEngineReadyRef = useRef(onEngineReady);
  onEngineReadyRef.current = onEngineReady;
  const popupCloseLabelRef = useRef(popupCloseLabel);
  popupCloseLabelRef.current = popupCloseLabel;
  const popupRankLabelsRef = useRef(popupRankLabels);
  popupRankLabelsRef.current = popupRankLabels;
  const controlLabelsRef = useRef(controlLabels);
  controlLabelsRef.current = controlLabels;
  const onMapDiagnosticEventRef = useRef(onMapDiagnosticEvent);
  onMapDiagnosticEventRef.current = onMapDiagnosticEvent;

  // No pane id means this globe *is* the primary map area, not a pane beside it.
  const isPrimary = viewId === undefined;
  const isPrimaryRef = useRef(isPrimary);
  isPrimaryRef.current = isPrimary;

  // Camera sync inputs, mirrored from SecondaryMapCanvas: the shared global
  // camera when sync is on, otherwise this pane's own saved camera.
  const paneSyncView = useAppStore((s) => s.mapLayout.syncView);
  const globalView = useAppStore((s) => s.mapView);
  const entryView = useAppStore((s) =>
    viewId === undefined ? undefined : s.secondaryMapViews.find((p) => p.id === viewId)?.view,
  );
  // The primary globe *is* the shared camera, so it always follows `mapView`;
  // `syncView` only governs whether the secondary panes track it.
  const syncView = isPrimary || paneSyncView;

  // Layer sync inputs, mirrored from SecondaryMapCanvas: the shared layers with
  // this pane's per-layer visibility overrides, then group effects folded in.
  const layers = useAppStore((s) => s.layers);
  const selectedLayerId = useAppStore((s) => s.selectedLayerId);
  const selectedFeatureId = useAppStore((s) => s.selectedFeatureId);
  const selectedFeatureIds = useAppStore((s) => s.selectedFeatureIds);
  const zoomToSelectedFeature = useAppStore((s) => s.ui.zoomToSelectedFeature);
  const layerGroups = useAppStore((s) => s.layerGroups);
  const syncLayers = useAppStore((s) => Boolean(s.mapLayout.syncLayers));
  const layerVisibility = useAppStore((s) =>
    viewId === undefined
      ? undefined
      : s.secondaryMapViews.find((p) => p.id === viewId)?.layerVisibility,
  );
  const layerStyles = useAppStore((s) =>
    viewId === undefined
      ? undefined
      : s.secondaryMapViews.find((p) => p.id === viewId)?.layerStyles,
  );
  const layerFilters = useAppStore((s) =>
    viewId === undefined
      ? undefined
      : s.secondaryMapViews.find((p) => p.id === viewId)?.layerFilters,
  );
  const paneLayers = useMemo<GeoLibreLayer[]>(() => {
    const withOverrides = applySecondaryPaneOverrides(
      layers,
      layerVisibility ? { layerVisibility, layerStyles, layerFilters } : undefined,
      syncLayers,
    );
    return applyGroupEffects(withOverrides, layerGroups);
  }, [layers, layerVisibility, layerStyles, layerFilters, syncLayers, layerGroups]);
  // Read the latest layers from the mount effect's initial sync without making
  // that dependency-free effect re-run.
  const paneLayersRef = useRef(paneLayers);
  paneLayersRef.current = paneLayers;

  // The project basemap, translated into imagery the globe can draw. Every pane
  // shares the primary map's basemap, so this is read straight from the store
  // the way `layers` is.
  const basemapStyleUrl = useAppStore((s) => s.basemapStyleUrl);
  const cesiumBasemap = useAppStore((s) => s.preferences.map.cesiumBasemap);
  const terrainEnabled = useAppStore((s) => s.preferences.map.terrainEnabled);
  const terrainIonAssetId = useAppStore((s) => s.preferences.map.terrainIonAssetId);
  // Select only the fields the globe applies: setPreferences replaces the whole
  // preferences tree, so the `map` object changes on unrelated saves too.
  const mapProjection = useAppStore((s) => s.preferences.map.projection);
  const mapMinZoom = useAppStore((s) => s.preferences.map.minZoom);
  const mapMaxZoom = useAppStore((s) => s.preferences.map.maxZoom);
  const basemapImagery = useMemo(
    () =>
      basemapToCesiumImagery(
        basemapStyleUrl,
        availableCesiumBasemap(cesiumBasemap, Boolean(ionToken?.trim())),
      ),
    [basemapStyleUrl, cesiumBasemap, ionToken],
  );
  // Read from the mount effect's initial draw without making that
  // dependency-free effect re-run, mirroring paneLayersRef above.
  const basemapImageryRef = useRef(basemapImagery);
  basemapImageryRef.current = basemapImagery;
  // The descriptor currently drawn. `ready` flips right after the mount effect's
  // own draw, so the [ready, basemapImagery] effect below would otherwise redraw
  // the same basemap immediately — rebuilding the providers, restarting the
  // first tile requests, and flashing a hybrid basemap as its overlay is torn
  // down and re-added.
  const appliedImageryRef = useRef<CesiumBasemapImagery | null>(null);

  // The basemap's visibility and opacity (the layer panel's Background row).
  // Read through refs as well so the dependency-free mount effect can apply the
  // current values without re-running.
  const basemapVisible = useAppStore((s) => s.basemapVisible);
  const basemapOpacity = useAppStore((s) => s.basemapOpacity);
  const basemapVisibleRef = useRef(basemapVisible);
  basemapVisibleRef.current = basemapVisible;
  const basemapOpacityRef = useRef(basemapOpacity);
  basemapOpacityRef.current = basemapOpacity;

  /** Push the store's basemap visibility/opacity onto the drawn layers. */
  function applyBasemapLook(): void {
    applyBasemapAppearance(
      baseImageryLayersRef.current,
      basemapVisibleRef.current,
      basemapOpacityRef.current,
    );
    engineInstanceRef.current?.setBasemapVisible(basemapVisibleRef.current);
    engineInstanceRef.current?.setBasemapOpacity(basemapOpacityRef.current);
  }

  // Replace the globe's base imagery with the current basemap.
  function applyBasemap(): void {
    const Cesium = cesiumRef.current;
    const viewer = viewerRef.current;
    if (!Cesium || !viewer || viewer.isDestroyed()) return;
    const imagery = basemapImageryRef.current;
    // By value, not by reference: two basemaps can resolve to the same imagery
    // (OpenFreeMap liberty and bright share the streets analogue) through
    // separate descriptor objects, and rebuilding an identical provider costs a
    // flash and a round of re-requested tiles for no visible change.
    if (appliedImageryRef.current && sameCesiumImagery(appliedImageryRef.current, imagery)) return;
    appliedImageryRef.current = imagery;
    baseImageryLayersRef.current = applyBasemapImagery(
      Cesium,
      viewer,
      baseImageryLayersRef.current,
      imagery,
      ionTokenRef.current?.trim() || undefined,
    );
    // Fresh layers start shown and fully opaque, so carry the store's
    // visibility/opacity straight onto them.
    applyBasemapLook();
  }

  // Push a store view into the camera. The engine remembers it as the expected
  // echo and re-applies it if terrain settles at a different height.
  function applyView(view: MapViewState): void {
    void engineInstanceRef.current?.applyView(view);
  }

  /**
   * Whether `view` is the one the globe itself last published, arriving back
   * here through the store. Re-applying it would `lookAt` the camera again —
   * repositioning it to the last settled view and undoing whatever the user has
   * scrolled since.
   */
  function isEchoOfOurOwnCamera(view: MapViewState): boolean {
    const applied = engineInstanceRef.current?.getLastAppliedView();
    return Boolean(applied && isSameReadoutView(view, applied));
  }

  // Create the viewer exactly once. The deps are intentionally empty; everything
  // it reads is captured from the latest store state at mount/ready time.
  useEffect(() => {
    if (!containerRef.current || viewerRef.current) return;
    const container = containerRef.current;
    let cancelled = false;

    prepareCesiumEnvironment();

    void (async () => {
      try {
        const Cesium = await import("@cesium/engine");
        // The effect may have been cleaned up (StrictMode double-mount, fast
        // unmount) while the chunk loaded; bail before creating a viewer whose
        // container is gone.
        if (cancelled || !container.isConnected) return;

        const token = ionTokenRef.current?.trim();
        if (token) Cesium.Ion.defaultAccessToken = token;

        // CesiumWidget, not Viewer: this pane is a viewport, not a full Cesium
        // app. `Viewer` is a wrapper that builds the base-layer picker,
        // geocoder, home button, scene-mode picker, help button, timeline,
        // animation dial, fullscreen button, info box and selection indicator —
        // all of which this pane then had to switch off one by one — on top of
        // the widget. Constructing the widget directly skips building them, and
        // it already exposes everything the pane uses: `scene`, `camera`,
        // `canvas`, `imageryLayers`, `dataSources`, `terrainProvider` and
        // `screenSpaceEventHandler`.
        const viewer = new Cesium.CesiumWidget(container, {
          // No base imagery from Cesium: the project basemap supplies it, drawn
          // by applyBasemap() below and re-drawn whenever the basemap changes.
          // Letting Cesium add its own default here would both ignore the user's
          // choice and fail without an Ion token (Ion's default imagery needs
          // one), which is what used to keep the globe off the keyless path.
          baseLayer: false,
          // Draw at the display's real pixels, as MapLibre's canvas does.
          // Cesium defaults this to `true`, which pins the drawing buffer to
          // CSS pixels and lets the browser upscale it — on a HiDPI screen the
          // whole globe softens, and glyph-atlas text (satellite names, the
          // scale bar) is where it shows first. The cost is fragment work
          // proportional to the square of the device pixel ratio.
          useBrowserRecommendedResolution: false,
          contextOptions: { webgl: { preserveDrawingBuffer: true } },
          // Match the project map in flat modes, including its vertical extent.
          mapProjection: new Cesium.WebMercatorProjection(),
        });
        if (cancelled) {
          viewer.destroy();
          return;
        }
        cesiumRef.current = Cesium;
        viewerRef.current = viewer;

        // Match the pale globe and dark space used by the MapLibre view while
        // retaining Cesium's native stars and atmospheric glow.
        viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#cae2f8");
        viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#0c1b33");

        // Note for anyone reintroducing `Viewer`: it installs a double-click
        // "track entity" gesture that flies to and camera-locks a picked
        // feature, which fights the store-driven camera sync and isn't wired to
        // GeoLibre — the pane used to remove that input action explicitly.
        // CesiumWidget never installs it, so every camera move now reaches the
        // engine's moveEnd handler through the pointer/wheel/touch input it
        // flags, and a real move can't be mistaken for an autonomous one.

        // The engine owns everything from here: the camera state machine (echo
        // suppression, user-driven tracking, the terrain correction), input
        // tracking, publishing moves back to the store, and layer sync. It is
        // constructed before the terrain await below so its listeners are armed
        // for the whole mount, exactly as the hand-rolled versions were.
        const engine = new CesiumEngine(Cesium, viewer, {
          ionToken: token,
          terrainIonAssetId: useAppStore.getState().preferences.map.terrainIonAssetId,
          viewId: viewIdRef.current,
          worldTerrainAvailable: Boolean(token),
          onDiagnostic: (event) => onMapDiagnosticEventRef.current?.(event),
        });
        engineInstanceRef.current = engine;

        // Restore terrain, using keyless Terrarium when Ion is unavailable.
        // Awaited before the camera is seeded: ground height is what turns
        // MapLibre's zoom into a camera distance, so seeding first would place
        // the first frame against the ellipsoid.
        if (useAppStore.getState().preferences.map.terrainEnabled)
          await engine.enableWorldTerrain();
        // The unmount cleanup may have run during the terrain await (destroying
        // the viewer); re-check before touching it, mirroring the guard after the
        // dynamic import above and CesiumLayerSync's post-await checks. Otherwise
        // the seed/sync/moveEnd below would run against a dead viewer and leave a
        // moveEnd listener that cleanupInput never removes.
        if (cancelled || viewer.isDestroyed()) return;

        if (viewId === undefined) {
          const host = new CesiumControlHost(viewer, container, Cesium, {
            identify: (lngLat, layerId) => engine.identifyFeatures(lngLat, layerId),
            identifyBox: (box, layerId) => engine.identifyInScreenBox(box, layerId),
            fitBounds: (bounds) => engine.fitBounds(bounds),
            setTerrain: (enabled, exaggeration) => {
              engine.setTerrainEnabled(enabled);
              if (exaggeration !== undefined) engine.setTerrainExaggeration(exaggeration);
            },
          });
          controlHostRef.current = host;
          setPrimaryCesiumControlHost(host);
          // Cesium's native toolbar widgets. Imported
          // here rather than at module scope so `@cesium/widgets` stays in the
          // lazily fetched `cesium` chunk instead of joining the 2D boot path.
          const { createCesiumWidgetControls } = await import("./cesium-widget-controls");
          if (!cancelled && !viewer.isDestroyed()) {
            // Fullscreen expands the globe's own container, matching what
            // MapLibre's fullscreen control does with the 2D map's — the app
            // chrome around it goes away, the map fills the screen, and the
            // control host inside it comes along so the buttons stay reachable.
            const controls = createCesiumWidgetControls(
              viewer,
              container,
              controlLabelsRef.current,
              Boolean(token),
            );
            widgetControlsRef.current = controls;
            // Home, the scene-mode picker and fullscreen mount through the
            // engine under a built-in control id, so the Controls menu governs
            // them and a remount restores the visibility and corner each was
            // last given (a hidden control is not mounted at all). Home sits
            // under "compass": the 2D map's compass is itself a
            // reset-pitch-and-bearing button, and unlike "navigation" it is
            // visible by default, so the Controls menu checkbox matches the
            // button the globe mounts here. The base-layer picker has no 2D
            // counterpart and mounts directly. Iterating `all` keeps the
            // stacking order either way; top-right by default, above
            // MapLibre's navigation control on the 2D map, so the toolbar
            // reads the same whichever renderer is drawing.
            const builtInIds = new Map<CesiumWidgetControlHandle, BuiltInMapControl>([
              [controls.home, "compass"],
              [controls.sceneMode, "globe"],
              [controls.fullscreen, "fullscreen"],
            ]);
            for (const control of controls.all) {
              const id = builtInIds.get(control);
              if (id) engine.registerBuiltInControl(id, control);
              else host.addControl(control, "top-right");
            }
            engine.mountLayerControl();
          }
        }

        // Widget imports can finish after unmount has already destroyed this viewer.
        if (cancelled || viewer.isDestroyed()) return;

        // Seed the camera from the shared store camera before the first frame.
        // The primary globe always seeds from `mapView`, which is what carries
        // the camera across a renderer switch: MapLibre wrote the view the user
        // was looking at, and the globe picks up exactly that.
        const state = useAppStore.getState();
        const pane = isPrimaryRef.current
          ? undefined
          : state.secondaryMapViews.find((p) => p.id === viewIdRef.current);
        applyView(
          isPrimaryRef.current || state.mapLayout.syncView
            ? state.mapView
            : (pane?.view ?? state.mapView),
        );

        // Draw the project basemap, then the store layers above it, before the
        // first frame. Basemap first so it lands at the bottom of an empty
        // imagery stack rather than having to be lowered past the data layers.
        applyBasemap();
        engine.applyMapPreferences(state.preferences.map);
        engine.syncLayers(paneLayersRef.current);
        if (isPrimaryRef.current)
          interactionCleanup.current = installCesiumInteractions(
            Cesium,
            viewer,
            engine,
            () => popupCloseLabelRef.current ?? "Close",
            () => popupRankLabelsRef.current ?? DEFAULT_POPUP_RANK_LABELS,
          );

        // Publish the engine only for the primary globe — see `engineRef`.
        if (isPrimaryRef.current && engineRefProp.current) {
          engineRefProp.current.current = engine;
          notifyMapDisplayCrsChange();
          onEngineReadyRef.current?.();
        }

        if (!cancelled) setReady(true);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      cancelled = true;
      // Drops the engine's listeners and its layer sync; the viewer itself is
      // destroyed below.
      interactionCleanup.current?.();
      interactionCleanup.current = null;
      engineInstanceRef.current?.destroy();
      // Clear the published ref before the engine is torn down, so nothing can
      // reach a destroyed engine through it. Only ours is cleared: a pane never
      // published one.
      if (isPrimaryRef.current) {
        useAppStore.getState().setCameraAltitude(null);
        if (engineRefProp.current?.current === engineInstanceRef.current) {
          engineRefProp.current.current = null;
        }
      }
      engineInstanceRef.current = null;
      // The viewer's destroy() below tears the imagery down with it; just drop
      // the handles so a remount starts from an empty stack and redraws.
      baseImageryLayersRef.current = [];
      appliedImageryRef.current = null;
      if (viewId === undefined) {
        // The host's own destroy() removes every control it holds, these
        // included; dropping the handles here is what stops the label effect
        // from writing to a destroyed widget's view model afterwards.
        widgetControlsRef.current = null;
        if (controlHostRef.current) {
          controlHostRef.current.destroy();
          controlHostRef.current = null;
        }
        setPrimaryCesiumControlHost(null);
      }
      const viewer = viewerRef.current;
      if (viewer && !viewer.isDestroyed()) viewer.destroy();
      viewerRef.current = null;
      cesiumRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-draw the base imagery when the project basemap changes. `ready` re-runs
  // this once the viewer exists; applyBasemap's own guard makes that first run a
  // no-op, since the mount effect already drew this descriptor.
  useEffect(() => {
    if (!ready) return;
    applyBasemap();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, basemapImagery]);

  // Terrain selection uses the same saved preference as Controls → Terrain,
  // including globe panes that do not host a toolbar.
  useEffect(() => {
    const engine = engineInstanceRef.current;
    if (!ready || !engine) return;
    const enabled = terrainEnabled;
    if (engine.isTerrainEnabled() !== enabled) engine.setTerrainEnabled(enabled);
  }, [ready, terrainEnabled, ionToken]);

  // An Ion terrain selection is project state, so changing it while the globe
  // is mounted replaces the provider without rebuilding the widget.
  useEffect(() => {
    if (!ready) return;
    void engineInstanceRef.current?.setTerrainIonAssetId?.(terrainIonAssetId ?? null);
  }, [ready, terrainIonAssetId]);

  // Push project map preferences (min/max zoom, projection) onto the engine.
  useEffect(() => {
    if (!ready) return;
    engineInstanceRef.current?.applyMapPreferences(useAppStore.getState().preferences.map);
  }, [ready, mapProjection, mapMinZoom, mapMaxZoom]);

  // Hiding or fading the background is a live appearance change, so it re-styles
  // the existing layers rather than rebuilding them.
  useEffect(() => {
    if (!ready) return;
    applyBasemapLook();
  }, [ready, basemapVisible, basemapOpacity]);

  // Retranslate the Cesium toolbar tooltips when the UI language changes. The
  // widgets expose them as observables, so this updates the live DOM without
  // rebuilding the controls or touching the camera.
  useEffect(() => {
    if (!ready || !controlLabels) return;
    for (const control of widgetControlsRef.current?.all ?? []) control.setLabels(controlLabels);
  }, [ready, controlLabels]);

  // Reconcile the store layers (with this pane's overrides) onto the globe
  // whenever they change. `ready` re-runs this once the viewer exists; the
  // mount effect's initial sync already covers the value captured at ready time.
  useEffect(() => {
    if (!ready) return;
    engineInstanceRef.current?.syncLayers(paneLayers);
  }, [ready, paneLayers]);

  // The primary globe shares the same selection lifecycle as MapLibre. A
  // secondary pane is display-only and must not compete with the primary
  // engine for fitting or highlights.
  useEffect(() => {
    if (!ready || !isPrimary) return;
    const key = selectionFitKey({
      selectedLayerId,
      selectedFeatureIds,
      selectedFeatureId,
    });
    const restoring = consumePendingIdentifyRestore(key);
    previousSelectedFeatureKey.current = applySelectionHighlight(
      engineInstanceRef.current,
      layers,
      selectedLayerId,
      selectedFeatureId,
      selectedFeatureIds,
      zoomToSelectedFeature,
      previousSelectedFeatureKey.current,
      restoring,
    );
  }, [
    ready,
    isPrimary,
    layers,
    selectedLayerId,
    selectedFeatureId,
    selectedFeatureIds,
    zoomToSelectedFeature,
  ]);

  // Synced: follow the shared global camera. Depend on primitives so an
  // equal-valued mapView object does not re-apply. `ready` re-runs this once the
  // viewer exists (the initial seed above already covers the mount value).
  const globalLng = globalView.center[0];
  const globalLat = globalView.center[1];
  useEffect(() => {
    if (!ready || !syncView) return;
    // The view this canvas just published arrives straight back here through the
    // store. Re-applying it would `lookAt` the camera again — repositioning it
    // to the last settled view and undoing whatever the user has scrolled since.
    // Only a camera that genuinely differs is worth applying.
    if (isEchoOfOurOwnCamera(globalView)) return;
    applyView(globalView);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- depend on camera primitives so equal-valued objects do not re-apply
  }, [
    ready,
    syncView,
    globalLng,
    globalLat,
    globalView.zoom,
    globalView.bearing,
    globalView.pitch,
  ]);

  // Not synced: follow this pane's own saved camera.
  const entryLng = entryView?.center[0];
  const entryLat = entryView?.center[1];
  useEffect(() => {
    if (!ready || syncView || !entryView) return;
    // Same echo guard as the synced effect above.
    if (isEchoOfOurOwnCamera(entryView)) return;
    applyView(entryView);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- depend on camera primitives so equal-valued objects do not re-apply
  }, [ready, syncView, entryLng, entryLat, entryView?.zoom, entryView?.bearing, entryView?.pitch]);

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      data-testid="cesium-canvas"
      data-view-id={viewId}
      data-primary={isPrimary ? "true" : undefined}
    >
      <div ref={containerRef} className="relative h-full w-full overflow-hidden" />
      {error ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-destructive">
          {error}
        </div>
      ) : null}
    </div>
  );
});

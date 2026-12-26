import { SWIPE_PLUGIN_ID } from "../plugin-ids";
export { SWIPE_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { useAppStore } from "@geolibre/core";
import { ensureGeneratedImageHandler } from "@geolibre/map/generated-images";
import * as maplibregl from "maplibre-gl";
import type { Map as MapLibreMap, TransformConstrainFunction } from "maplibre-gl";
import { provideSwipeLoadState } from "../swipe-load-state";
import {
  SwipeControl,
  type CreateSwipeComparisonMap,
  type SwipeControlOptions,
  type SwipeLayerProvider,
  type SwipeLayerSide,
  type SwipeState,
} from "maplibre-gl-swipe";
import { pluginDisplayTitle } from "../plugin-i18n";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { getStyleMap, isCesiumHost } from "./style-map";
import { resolveSwipeSideIds, type SwipeStyleLayer } from "./swipe-layer-ids";
import { INTERNAL_HELPER_LAYER_PATTERNS } from "./internal-layers";
import {
  getSwipeCogRasters,
  getSwipeMaplibreRasters,
  subscribeSwipeCogChanges,
  type SwipeCogRasterSnapshot,
} from "./components/cog";
import { SwipeCogMirror } from "./swipe-cog-mirror";
import { getRasterMainVisibility, setRasterMainVisibility } from "./maplibre-raster";
import { setTransientRasterVisibility } from "./raster-layer-sync";
import { SwipeRasterMirror } from "./swipe-raster-mirror";
import { resolveDocumentTheme } from "./components/shared";
import {
  activateCesiumSwipe,
  applyCesiumSwipeState,
  deactivateCesiumSwipe,
  getCesiumSwipeState,
  isCesiumSwipeActive,
} from "./cesium-swipe";

/**
 * Plugin id for the Layer Swipe control. Exported so the app can coordinate it
 * with split view (the two comparison modes are mutually exclusive — see #844).
 */

const PANEL_ID = "layer-swipe-panel";
// The control's own toolbar button is hidden (the dock owns opening and
// closing), so its corner is irrelevant; it only has to be a valid position.
const SWIPE_CONTROL_POSITION = "top-left";
/** Marks the control's toolbar button so index.css can hide it. */
const SWIPE_CONTROL_CLASS = "geolibre-swipe-control";

let swipeControl: SwipeControl | null = null;
let savedSwipeState: SwipeState | null = null;
let unsubscribeBasemap: (() => void) | null = null;

// --- Docked panel -----------------------------------------------------------
// Only the control's settings panel docks. The slider and the clipped
// comparison map are map overlays and stay in the map container, and the
// control itself stays mounted on the map for as long as the plugin is active:
// another docked panel displacing this one runs its render cleanup, and that
// must not stop the swipe. So the dock adopts the panel element while it shows
// it and lets go of it when displaced; it never owns the control.

let unregisterPanel: (() => void) | null = null;
/** The dock body while it is showing the swipe panel, or null otherwise. */
let dockContainer: HTMLElement | null = null;
/** The live control's panel element, once the control has built it. */
let swipePanel: HTMLElement | null = null;
let panelObserver: MutationObserver | null = null;

function stopWatchingSwipePanel(): void {
  panelObserver?.disconnect();
  panelObserver = null;
}

/**
 * Take the panel the control appended to the map container: into the dock when
 * it is showing, otherwise out of the DOM until the dock shows it again.
 *
 * @returns Whether the panel was found.
 */
function takeSwipePanel(mapContainer: HTMLElement): boolean {
  const panel = mapContainer.querySelector<HTMLElement>(":scope > .swipe-control-panel");
  if (!panel) return false;
  swipePanel = panel;
  if (dockContainer) dockContainer.replaceChildren(panel);
  else panel.remove();
  return true;
}

/**
 * Move the newly mounted control's panel out of the map container. The control
 * builds its panel only after fetching a basemap style it has no layer ids
 * for, so when it is not there yet, watch for it.
 */
function adoptSwipePanel(app: GeoLibreAppAPI): void {
  stopWatchingSwipePanel();
  swipePanel = null;
  const mapContainer = getStyleMap(app)?.getContainer();
  if (!mapContainer || takeSwipePanel(mapContainer)) return;
  panelObserver = new MutationObserver(() => {
    if (takeSwipePanel(mapContainer)) stopWatchingSwipePanel();
  });
  panelObserver.observe(mapContainer, { childList: true });
}

/**
 * Mount a control on the map and hand its panel to the dock.
 *
 * @returns Whether the host accepted the control.
 */
function mountSwipeControl(app: GeoLibreAppAPI, control: SwipeControl): boolean {
  if (!app.addMapControl(control, SWIPE_CONTROL_POSITION)) return false;
  // The dock owns collapsing and closing; collapsing the control would leave an
  // empty dock open.
  control.collapse = () => {};
  adoptSwipePanel(app);
  return true;
}

// Keeps the control's color scheme on the in-app theme rather than the system
// `prefers-color-scheme`, which can differ. Late-bound to `swipeControl` so a
// rebuilt control is covered too; a rebuild also reads the theme afresh.
let themeObserver: MutationObserver | null = null;

function startThemeSync(): void {
  if (themeObserver || typeof MutationObserver === "undefined" || typeof document === "undefined") {
    return;
  }
  // The observer fires on any `class` change of <html>; only act on a flip.
  let lastTheme = resolveDocumentTheme();
  themeObserver = new MutationObserver(() => {
    const next = resolveDocumentTheme();
    if (next === lastTheme) return;
    lastTheme = next;
    swipeControl?.setTheme(next);
  });
  themeObserver.observe(document.documentElement, {
    attributeFilter: ["class"],
  });
}

function stopThemeSync(): void {
  themeObserver?.disconnect();
  themeObserver = null;
}

function registerSwipePanel(app: GeoLibreAppAPI): void {
  unregisterPanel?.();
  unregisterPanel =
    app.registerRightPanel?.({
      id: PANEL_ID,
      title: pluginDisplayTitle(app, SWIPE_PLUGIN_ID, "Layer swipe"),
      dock: "replace-style",
      defaultWidth: 320,
      deactivatePluginOnClose: true,
      render: (container) => {
        dockContainer = container;
        container.classList.add("geolibre-docked-map-control");
        if (swipePanel) container.replaceChildren(swipePanel);
        return () => {
          if (dockContainer === container) dockContainer = null;
          swipePanel?.remove();
          container.classList.remove("geolibre-docked-map-control");
        };
      },
    }) ?? null;
}

// --- COG raster swipe integration ------------------------------------------
// GeoLibre renders COG rasters on a deck.gl overlay, so they are MapLibre custom
// layers that the swipe control cannot see through getStyle(). This provider
// (passed to SwipeControl via the layerProvider option) lists them in the swipe
// panel and renders each per its side assignment: right/both/none rasters are
// mirrored onto the swipe comparison map (which the control already clips to the
// swipe region), and right-only rasters are hidden on the main map. See #1240.

// The comparison-map raster mirror, recreated whenever the swipe control makes a
// fresh comparison map (basemap change, re-activation).
let cogMirror: SwipeCogMirror | null = null;
let rasterMirror: SwipeRasterMirror | null = null;
// The main-map visibility this provider last forced per maplibre-gl-raster
// layer id, so it only toggles on change and can restore visibility on
// teardown. Legacy "cog-url" rasters have no main-map control any more (nothing
// draws them there), so only maplibre-gl-raster layers are tracked.
const cogMainForced = new Map<string, { visible: boolean }>();
// Side assignments accumulated during one _updateLayerVisibility pass (the
// control calls applySide once per provider layer); reconciled together so the
// comparison mirror syncs in a single pass.
const cogPendingSides = new Map<string, SwipeLayerSide>();
let cogPendingComparisonMap: MapLibreMap | undefined;
let cogReconcileScheduled = false;
let unsubscribeCogRasterChanges: (() => void) | null = null;

/** Read comparison rasters under the mirror's generated ids. */
export function getSwipeRasterLoadState(layerId: string) {
  const forced = cogMainForced.get(layerId);
  // This probe covers maplibre-gl-raster, including the Nepal flood project.
  // Legacy CogLayerControl rasters (sourceKind "cog-url") use a separate
  // private overlay in SwipeCogMirror with no tile-readiness probe and are
  // never in cogMainForced, so they stay on the inspector's existing
  // fail-closed path.
  if (!forced) return null;
  const state = swipeControl?.getState();
  // Left-only rasters are not mirrored. Unassigned and both-side rasters are.
  if (state?.leftLayers.includes(layerId) && !state.rightLayers.includes(layerId)) return null;
  const result = rasterMirror?.getLoadState(layerId) ?? {
    loading: true,
    error: null,
  };
  return { ...result, mainVisible: forced.visible };
}

const cogSwipeProvider: SwipeLayerProvider = {
  getLayers: () =>
    [...getSwipeCogRasters(), ...getSwipeMaplibreRasters()].map((raster) => ({
      id: raster.id,
      type: "raster",
      visible: raster.visible,
    })),
  applySide: (id, side, comparisonMap) => {
    cogPendingSides.set(id, side);
    cogPendingComparisonMap = comparisonMap;
    scheduleCogReconcile();
  },
  detachComparison: () => {
    teardownCogSwipe();
  },
};

function scheduleCogReconcile(): void {
  if (cogReconcileScheduled) return;
  cogReconcileScheduled = true;
  // Coalesce the per-layer applySide calls of one visibility pass into a single
  // reconcile so the mirror syncs its whole set at once.
  queueMicrotask(reconcileCogSwipe);
}

function reconcileCogSwipe(): void {
  cogReconcileScheduled = false;
  const sides = new Map(cogPendingSides);
  cogPendingSides.clear();
  const comparisonMap = cogPendingComparisonMap;

  // Rebuild the mirror when the comparison map changes identity (or drop it when
  // there is none).
  if (!comparisonMap) {
    cogMirror?.destroy();
    cogMirror = null;
  } else if (!cogMirror || cogMirror.getMap() !== comparisonMap) {
    cogMirror?.destroy();
    cogMirror = new SwipeCogMirror(comparisonMap);
  }
  if (!comparisonMap) {
    rasterMirror?.destroy();
    rasterMirror = null;
  } else if (!rasterMirror || rasterMirror.getMap() !== comparisonMap) {
    rasterMirror?.destroy();
    rasterMirror = new SwipeRasterMirror(comparisonMap);
  }

  const rasters = getSwipeCogRasters();
  const maplibreRasters = getSwipeMaplibreRasters();

  // Drop bookkeeping for rasters removed from the store while swiping (the loop
  // below only visits still-present rasters, so their entries would otherwise
  // linger until teardown).
  const rasterIds = new Set([...rasters, ...maplibreRasters].map((raster) => raster.id));
  for (const id of [...cogMainForced.keys()]) {
    if (!rasterIds.has(id)) cogMainForced.delete(id);
  }

  const sideFor = (raster: SwipeCogRasterSnapshot): SwipeLayerSide =>
    sides.get(raster.id) ?? "none";

  // A raster shows on the comparison (right) side for right/both, and for none
  // (unselected) so it stays full-screen like an unswiped layer. Left-only
  // rasters are omitted, so the comparison map shows the basemap there.
  const onComparison = (side: SwipeLayerSide): boolean =>
    side === "right" || side === "both" || side === "none";

  if (cogMirror) {
    void cogMirror.sync(
      rasters.filter((raster) => raster.visible && onComparison(sideFor(raster))),
    );
  }
  if (rasterMirror) {
    void rasterMirror.sync(
      maplibreRasters.filter((raster) => raster.visible && onComparison(sideFor(raster))),
    );
  }

  // Main map: hide right-only rasters (shown on the comparison side instead);
  // keep every other visible raster on the main map. Rasters the user hid are
  // left untouched (their store `visible` is false). Compare against the
  // control's LIVE visibility, not a cached value: a Layers-panel visibility
  // flip also toggles the control, so a cached target can drift and leave a
  // right-only raster shown. Legacy "cog-url" rasters have nothing on the main
  // map to hide, so only maplibre-gl-raster layers are visited here.
  for (const raster of maplibreRasters) {
    if (!raster.visible) {
      // The user hid it: drop this provider's bookkeeping so teardown does not
      // show it again, and clear the transient marker so the next control-side
      // visibility change is mirrored back to the store as a real edit.
      cogMainForced.delete(raster.id);
      setTransientRasterVisibility(raster.id, false);
      continue;
    }
    const wantVisible = sideFor(raster) !== "right";
    if (getRasterMainVisibility(raster.id) !== wantVisible) {
      setRasterMainVisibility(raster.id, wantVisible);
    }
    cogMainForced.set(raster.id, { visible: wantVisible });
  }
}

function teardownCogSwipe(): void {
  cogMirror?.destroy();
  cogMirror = null;
  rasterMirror?.destroy();
  rasterMirror = null;
  cogPendingSides.clear();
  cogPendingComparisonMap = undefined;
  cogReconcileScheduled = false;
  // Restore any raster this provider hid on the main map.
  for (const [id, forced] of cogMainForced) {
    if (!forced.visible) setRasterMainVisibility(id, true);
  }
  cogMainForced.clear();
}

// --- Project layer id resolution -------------------------------------------
// A saved project names each swipe side by **store** layer id, which is all the
// Python/MCP authoring side can write; the control matches **style** layer ids.
// See swipe-layer-ids.ts and #2161. The expansion runs against the live style and
// re-runs on every style change for as long as the control lives, because a
// layer's style layers arrive one `addLayer` at a time and an async PMTiles or
// vector-tile source reaches the map well after the project's plugin state is
// restored. Passes are cheap: one is skipped outright unless the style's layer
// order changed, and `contributedStyleLayerIds` keeps a resolved id from being
// re-added to a side the user has since edited.

/** Style layer ids already contributed, per store layer id. */
const contributedStyleLayerIds = new Map<string, Set<string>>();
let unsubscribeIdResolution: (() => void) | null = null;
/** The style layer order the last expansion pass ran against, to skip no-op passes. */
let lastResolvedLayerOrder: string[] | null = null;

function stopSwipeIdResolution(): void {
  unsubscribeIdResolution?.();
  unsubscribeIdResolution = null;
  lastResolvedLayerOrder = null;
}

function startSwipeIdResolution(app: GeoLibreAppAPI): void {
  stopSwipeIdResolution();
  const map = getStyleMap(app);
  if (!map) return;

  const handler = (): void => resolveSwipeProjectLayerIds(map);
  map.on("styledata", handler);
  unsubscribeIdResolution = () => map.off("styledata", handler);
  handler();
}

function sameLayerOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * Expand any store layer ids on either swipe side into the style layer ids that
 * currently draw them, and remember what was contributed so a later pass adds
 * only what is new.
 *
 * @param map - The main map, read for its live style.
 */
function resolveSwipeProjectLayerIds(map: MapLibreMap): void {
  if (!swipeControl) return;

  // `getLayersOrder` is MapLibre's; a mapbox-gl map has no such method, and the
  // serialized style's layer array is the same order on both engines.
  const layerOrder = map.getLayersOrder?.() ?? (map.getStyle()?.layers ?? []).map(({ id }) => id);
  if (lastResolvedLayerOrder && sameLayerOrder(lastResolvedLayerOrder, layerOrder)) return;
  // Recorded before the setLeftLayers/setRightLayers below, whose own
  // `setLayoutProperty` calls re-enter this handler through `styledata`.
  lastResolvedLayerOrder = [...layerOrder];

  const styleLayers: SwipeStyleLayer[] = layerOrder.map((id) => ({
    id,
    source: map.getLayer(id)?.source,
  }));
  const options = {
    styleLayers,
    projectLayers: useAppStore.getState().layers,
    // Rasters the COG provider assigns by store id itself, so their ids are
    // already the right ones for the control.
    providerLayerIds: new Set(
      [...getSwipeCogRasters(), ...getSwipeMaplibreRasters()].map((raster) => raster.id),
    ),
    contributed: contributedStyleLayerIds,
  };

  const state = swipeControl.getState();
  const left = resolveSwipeSideIds(state.leftLayers, options);
  const right = resolveSwipeSideIds(state.rightLayers, options);

  for (const [projectLayerId, styleLayerIds] of [...left.contributed, ...right.contributed]) {
    const known = contributedStyleLayerIds.get(projectLayerId) ?? new Set<string>();
    for (const styleLayerId of styleLayerIds) known.add(styleLayerId);
    contributedStyleLayerIds.set(projectLayerId, known);
  }
  if (left.changed) swipeControl.setLeftLayers(left.ids);
  if (right.changed) swipeControl.setRightLayers(right.ids);
}

export const maplibreSwipePlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-swipe"),

  // Both 2D engines: the control drives both maps only through the Style Spec
  // surface they share, and the one MapLibre object it built itself — the
  // clipped comparison map — now comes from `createMap`. The deck.gl raster
  // provider stays MapLibre-only (supportsRasterProvider). On Cesium, swipe
  // delegates to the native SplitDirection controller in `./cesium-swipe`.

  activate: (app: GeoLibreAppAPI) => {
    if (isCesiumHost(app)) {
      if (!activateCesiumSwipe(app, savedSwipeState, PANEL_ID)) return false;
      return;
    }
    if (!app.registerRightPanel || !app.openRightPanel) return false;
    const control = new SwipeControl(getSwipeControlOptions(app, savedSwipeState ?? undefined));
    if (!mountSwipeControl(app, control)) return false;
    swipeControl = control;
    startSwipeIdResolution(app);
    startThemeSync();

    // Keep the swipe panel's COG raster rows and comparison-map mirror in sync
    // as rasters are added, removed, or restyled while the swipe is active.
    // Only where the provider runs; on Mapbox there are no such rasters to
    // refresh, and the store subscription would be a standing no-op.
    if (supportsRasterProvider(app)) {
      unsubscribeCogRasterChanges = subscribeSwipeCogChanges(() => {
        swipeControl?.refreshLayers();
      });
    }

    // The control reads the basemap style only on construction, so recreate it
    // when the active basemap changes to keep its basemap-layer grouping in
    // sync. The previous slider state is carried over to avoid a visible reset.
    unsubscribeBasemap = app.onBasemapChange((styleUrl) => {
      if (!swipeControl) return;
      // Whatever this change needs, a rebuild queued by the *previous* one is
      // now stale: it would fire on the style this change is about to load and
      // tear down the control this one just built (and its comparison map's
      // live WebGL context) to build another.
      cancelPendingStyleLoadRebuild();
      // `onBasemapChange` fires the moment the store's URL changes, which is
      // before the engine has applied it. The control reads the basemap once, at
      // construction: from the URL it fetches (fine — it fetches the new one) or
      // from the engine's layer ids, which only refresh when the new style has
      // loaded. So in the second case wait for that, or the panel would group
      // the *previous* basemap's ids, which match nothing in the new style.
      if (isFetchableStyleUrl(styleUrl)) {
        rebuildSwipeControl(app);
        return;
      }
      rebuildOnStyleLoad(app);
    });

    registerSwipePanel(app);
    if (!app.openRightPanel(PANEL_ID)) {
      teardownSwipe(app);
      return false;
    }
  },
  deactivate: (app: GeoLibreAppAPI) => {
    if (isCesiumSwipeActive()) {
      savedSwipeState = deactivateCesiumSwipe();
      return;
    }
    teardownSwipe(app);
  },
  getProjectState: () =>
    getCesiumSwipeState() ?? swipeControl?.getState() ?? savedSwipeState ?? undefined,
  applyProjectState: (app: GeoLibreAppAPI, state: unknown) => {
    const nextState = normalizeSwipeProjectState(state);
    const currentState = getCesiumSwipeState() ?? swipeControl?.getState() ?? savedSwipeState;
    if (areSwipeStatesEqual(currentState, nextState)) return false;

    savedSwipeState = nextState;
    // A different project (or a reset) brings its own sides, so nothing carries
    // over from the last one's expansion.
    contributedStyleLayerIds.clear();
    if (isCesiumSwipeActive()) {
      applyCesiumSwipeState(savedSwipeState);
      return true;
    }
    if (!swipeControl) return true;

    app.removeMapControl(swipeControl);
    swipeControl = new SwipeControl(getSwipeControlOptions(app, savedSwipeState ?? undefined));
    if (!mountSwipeControl(app, swipeControl)) {
      stopSwipeIdResolution();
      swipeControl = null;
      return false;
    }
    startSwipeIdResolution(app);
  },
};

/** Remove the control, its subscriptions and its docked panel. */
function teardownSwipe(app: GeoLibreAppAPI): void {
  unsubscribeBasemap?.();
  unsubscribeBasemap = null;
  cancelPendingStyleLoadRebuild();
  stopSwipeIdResolution();
  stopWatchingSwipePanel();
  stopThemeSync();
  unsubscribeCogRasterChanges?.();
  unsubscribeCogRasterChanges = null;
  // Restore any main-map raster this provider hid; removeMapControl's
  // detachComparison also tears the mirror down, but that only runs when a
  // comparison map exists.
  teardownCogSwipe();
  if (swipeControl) {
    savedSwipeState = swipeControl.getState();
    app.removeMapControl(swipeControl);
    swipeControl = null;
  }
  swipePanel = null;
  app.closeRightPanel?.(PANEL_ID);
  unregisterPanel?.();
  unregisterPanel = null;
}

/**
 * Apply the camera the comparison map is handed unchanged.
 *
 * The comparison pane is non-interactive: its only camera input is the
 * control's `jumpTo` from the main map, which GeoLibre has already constrained
 * (`createMapTransformConstraint` in `@geolibre/map`). MapLibre's default
 * Mercator constraint would re-constrain it, raising the zoom until the world
 * fills the viewport height, so below that zoom the pane drifts off the main
 * map (#2736).
 */
const followHostCamera: TransformConstrainFunction = (center, zoom) => ({
  center,
  zoom,
});

/**
 * Let the comparison map draw GeoLibre's own symbols.
 *
 * Markers, fill patterns, line decorations and value arrows are images a map
 * asks for by id when it first draws them. The control copies the main map's
 * style, which carries the ids but not the images, so this map has to be able
 * to ask too.
 */
function withGeneratedImages(map: MapLibreMap): MapLibreMap {
  ensureGeneratedImageHandler(map);
  return map;
}

/**
 * Build the swipe's comparison map with the host's own engine.
 *
 * `maplibre-gl-swipe` constructs a second map for the clipped comparison pane.
 * On a Mapbox host that must be a mapbox-gl map — a MapLibre one cannot be
 * layered over a mapbox-gl canvas or fed a `mapbox://` style — and the control
 * drives it only through the Style Spec surface both engines share. On a
 * MapLibre host it is a MapLibre map that takes the main map's camera
 * verbatim ({@link followHostCamera}).
 *
 * @param app - The plugin host API, read for the mapbox-gl namespace.
 * @returns The comparison-map factory for the host's engine.
 */
export function swipeComparisonMapFactory(
  app: Pick<GeoLibreAppAPI, "getMapboxGl" | "getMapboxAccessToken"> | null,
): CreateSwipeComparisonMap {
  const mapboxgl = app?.getMapboxGl?.();
  if (!mapboxgl) {
    return (options) =>
      withGeneratedImages(new maplibregl.Map({ ...options, transformConstrain: followHostCamera }));
  }
  // mapbox-gl reads its token from the global `mapboxgl.accessToken` unless the
  // constructor is handed one, and GeoLibre passes it per map rather than
  // setting that global. Without it this second map renders nothing and logs
  // "An API access token is required to use Mapbox GL" every frame.
  const accessToken = app?.getMapboxAccessToken?.() ?? undefined;
  return (options) =>
    withGeneratedImages(
      new mapboxgl.Map({
        ...(options as unknown as ConstructorParameters<typeof mapboxgl.Map>[0]),
        ...(accessToken ? { accessToken } : {}),
      }) as unknown as MapLibreMap,
    );
}

/**
 * Whether the deck.gl raster provider can run on this host.
 *
 * The provider mirrors GeoLibre's COG and `maplibre-gl-raster` rasters onto the
 * comparison map, and both of those controls are MapLibre-only (their tile
 * protocols register with `maplibregl.addProtocol`, which Mapbox never sees).
 * On a Mapbox host the store can still carry such layers — a project authored on
 * MapLibre — but nothing draws them, so listing them in the swipe panel would
 * offer sides for rasters that are not on screen. Native style layers swipe
 * normally either way.
 */
function supportsRasterProvider(app: Pick<GeoLibreAppAPI, "getMapboxGl"> | null): boolean {
  return !app?.getMapboxGl?.();
}

/** Whether `fetch` can retrieve this style. `mapbox://` and the like cannot. */
function isFetchableStyleUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * The basemap's style layer ids, for a basemap the control cannot fetch.
 *
 * `undefined` everywhere else, which leaves the control fetching `basemapStyle`
 * exactly as it always has.
 */
function basemapLayerIdsFor(app: GeoLibreAppAPI, basemapStyleUrl: string): string[] | undefined {
  if (isFetchableStyleUrl(basemapStyleUrl)) return undefined;
  const ids = app.getBasemapLayerIds?.() ?? [];
  return ids.length > 0 ? ids : undefined;
}

/**
 * The options the control is (re)built with. Exported so a test can assert the
 * per-engine pieces — the comparison-map factory and the raster provider —
 * without standing up a real SwipeControl.
 */
export function getSwipeControlOptions(
  app: GeoLibreAppAPI,
  previousState?: SwipeState,
): SwipeControlOptions {
  const basemapStyleUrl = app.getActiveBasemap();
  return {
    orientation: previousState?.orientation ?? "vertical",
    position: previousState?.position ?? 50,
    showPanel: true,
    // Always expanded: the panel lives in the dock, which owns collapsing.
    collapsed: false,
    className: SWIPE_CONTROL_CLASS,
    // Follow the in-app theme, not the system one; kept in sync by startThemeSync.
    theme: resolveDocumentTheme(),
    title: "Layer Swipe",
    panelWidth: 300,
    // Upper bound only; the control also shrinks the panel to the available map height.
    maxHeight: 900,
    active: previousState?.active ?? true,
    leftLayers: previousState?.leftLayers ?? [],
    rightLayers: previousState?.rightLayers ?? [],
    // True only on first activation; restoring saved/project state keeps the user's selection.
    selectVisibleByDefault: previousState === undefined,
    basemapStyle: basemapStyleUrl,
    // The control fetches `basemapStyle` only to learn which layer ids make up
    // the basemap. A `mapbox://` URL has no HTTP form — `fetch` rejects it
    // outright — so hand the ids over instead and skip the request. The engine
    // knows them either way; this only matters where the fetch cannot work.
    //
    // Only when there are some: an empty array is truthy upstream, so passing
    // one would suppress the fetch *and* leave the grouping empty. Mapbox
    // Standard is exactly that case — it arrives as a style import, so the root
    // style has no layers of its own to group — and there the fetch fails
    // harmlessly instead, which is the same outcome the control reaches today.
    basemapLayerIds: basemapLayerIdsFor(app, basemapStyleUrl),
    // Hide plugin chrome layers (drawing/measure helpers, selection footprints,
    // highlight outlines, Vantor footprints) so they don't clutter the swipe
    // layer list. Shared with the Components control grid via
    // INTERNAL_HELPER_LAYER_PATTERNS so the excluded set stays consistent. These
    // globs are re-applied on every live refresh, so layers added after the
    // control mounts (e.g. Vantor footprints on search) are excluded too.
    excludeLayers: [...INTERNAL_HELPER_LAYER_PATTERNS],
    // List only currently visible layers (plus any already selected), kept in sync live (#843).
    visibleLayersOnly: true,
    // Surface deck.gl COG rasters (invisible to getStyle()) in the panel and
    // render them per side: right/both on the comparison map, right-only hidden
    // on the main map. See #1240 and swipe-cog-mirror.ts. MapLibre only — see
    // supportsRasterProvider.
    layerProvider: supportsRasterProvider(app) ? cogSwipeProvider : undefined,
    // The clipped comparison pane: a mapbox-gl map on Mapbox, and on MapLibre
    // one that mirrors the main map's camera without re-constraining it.
    createMap: swipeComparisonMapFactory(app),
  };
}

/** Rebuild the control against the live map, carrying the slider state over. */
function rebuildSwipeControl(app: GeoLibreAppAPI): void {
  if (!swipeControl) return;
  const previousState = swipeControl.getState();
  savedSwipeState = previousState;
  app.removeMapControl(swipeControl);

  const control = new SwipeControl(getSwipeControlOptions(app, previousState));
  if (!mountSwipeControl(app, control)) {
    // The host refused the add. That is not a transient failure: the app this
    // subscription closed over belongs to one activation, and the host stops
    // serving it once a later activation supersedes it. Publishing the refused
    // control anyway would leave `swipeControl` naming one that was never
    // mounted — a later remove would not find it, so its comparison map (a live
    // WebGL context) and its clipped pane would never be torn down. Keep the
    // module state empty instead; the activation that superseded this one owns
    // the control now.
    stopSwipeIdResolution();
    swipeControl = null;
    return;
  }

  swipeControl = control;
  // The new style has its own layer set, so any side id still unresolved gets
  // another chance against it.
  startSwipeIdResolution(app);
}

/**
 * The `style.load` rebuild waiting to happen, so a second basemap change does
 * not stack another one on top of it and so `deactivate` can drop it.
 */
let pendingStyleLoadRebuild: (() => void) | null = null;

/**
 * Drop a rebuild that has not fired yet. Safe to call when none is pending.
 *
 * Exported for the test that pairs it with {@link rebuildOnStyleLoad}.
 */
export function cancelPendingStyleLoadRebuild(): void {
  pendingStyleLoadRebuild?.();
  pendingStyleLoadRebuild = null;
}

/**
 * Rebuild once the engine has the new style, so its basemap ids are current.
 *
 * At most one of these is ever outstanding. Clicking through two basemaps
 * before the first style lands would otherwise leave two handlers on one
 * `style.load`, and both fire in the same tick: the first rebuild's control is
 * torn down and replaced by the second before it has drawn anything. And a
 * handler still waiting when the plugin is deactivated would rebuild a control
 * for a plugin that is no longer active, so `deactivate` cancels it too.
 *
 * Exported for tests; the plugin itself calls this from its basemap
 * subscription.
 */
export function rebuildOnStyleLoad(app: GeoLibreAppAPI): void {
  cancelPendingStyleLoadRebuild();
  const map = getStyleMap(app);
  if (!map) {
    rebuildSwipeControl(app);
    return;
  }
  const handler = () => {
    pendingStyleLoadRebuild = null;
    map.off("style.load", handler);
    rebuildSwipeControl(app);
  };
  pendingStyleLoadRebuild = () => map.off("style.load", handler);
  map.on("style.load", handler);
}

function normalizeSwipeProjectState(state: unknown): SwipeState | null {
  if (!state || typeof state !== "object") return null;
  const candidate = state as Partial<SwipeState>;

  return {
    orientation: candidate.orientation === "horizontal" ? "horizontal" : "vertical",
    position: normalizePosition(candidate.position),
    collapsed: normalizeBoolean(candidate.collapsed, false),
    active: normalizeBoolean(candidate.active, true),
    leftLayers: normalizeLayerIds(candidate.leftLayers),
    rightLayers: normalizeLayerIds(candidate.rightLayers),
    isDragging: false,
  };
}

function normalizePosition(position: unknown): number {
  if (!Number.isFinite(position)) return 50;
  return Math.min(100, Math.max(0, Number(position)));
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeLayerIds(layerIds: unknown): string[] {
  return Array.isArray(layerIds)
    ? layerIds.filter((id): id is string => typeof id === "string" && !!id)
    : [];
}

function areSwipeStatesEqual(
  left: SwipeState | null | undefined,
  right: SwipeState | null | undefined,
): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

provideSwipeLoadState(getSwipeRasterLoadState);

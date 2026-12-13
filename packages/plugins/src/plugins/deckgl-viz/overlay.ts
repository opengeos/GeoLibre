import {
  applyGroupEffects,
  type AppState,
  applyStoryLayerOpacity,
  type GeoLibreLayer,
  type LayerGroup,
  styleValue,
  useAppStore,
} from "@geolibre/core";
import type { Layer } from "@deck.gl/core";
import type { GeoLibreAppAPI, GeoLibreDeckGL } from "../../types";
import { ensureMercatorProjection } from "../map-projection-utils";
import {
  ensureSharedDeckOverlay,
  installGeoArrowDeckOverlayBridge,
  setSharedDeckLayers,
  pickSharedDeckObject,
} from "../shared-deck-overlay";
import { isCesiumHost } from "../style-map";
import { buildDiagramLayers, isDiagramLayer } from "./diagrams";
import { buildElevation3dLayers, identifyElevation3dObject, isElevation3dLayer } from "./elevation";
import { type DeckVizBuildContext, getDeckVizLayerDef } from "./registry";
import { deckVizRows, isDeckVizLayer, readDeckVizConfig } from "./store-layer";

/**
 * Renders every Deck.gl Layer in the store, plus ordinary vector layers whose
 * style enables 3D Z-value rendering (see ./elevation.ts), into the shared
 * interleaved deck overlay (../shared-deck-overlay.ts) under the "deckviz"
 * source. The store is the source of truth: this module rebuilds its layer list
 * whenever the layer set, visibility, or opacity changes, and drives an
 * animation clock for animated layer types (Trips). The shared overlay owns the
 * single MapboxOverlay so these layers coexist with Google 3D Tiles and the COG
 * raster overlay instead of clobbering deck.gl's per-map Deck (see #1149).
 */

// Data-time units advanced per real second for animated layers.
const ANIMATION_SPEED = 60;

let storeUnsubscribe: (() => void) | null = null;
let deckGL: GeoLibreDeckGL | null = null;
let appRef: GeoLibreAppAPI | null = null;

let rafHandle: number | null = null;
// Signature of the current animated-layer set; when it changes the loop length
// is recomputed and the clock restarts so the animation stays in range.
let animatedSignature = "";
let animationRange = 0;
let animationEpoch = 0;

/**
 * Activates the deck.gl visualization overlay: resolves the host's deck.gl
 * modules, creates the overlay, subscribes to the store, and renders any
 * layers already present (e.g. from a project opened before activation).
 * Called from the plugin's activate() (manual toggle); also reachable via
 * {@link restoreDeckViz}.
 *
 * @param app - The host application API.
 */
export async function activateDeckViz(app: GeoLibreAppAPI): Promise<void> {
  await ensureDeckVizOverlay(app);
}

/**
 * Idempotent startup/restore hook. `activeByDefault` plugins are marked active
 * without their activate() being called, so the desktop shell must kick this
 * after restoreProjectState (and on map re-init) — the same contract as
 * restoreDirections/restoreEffects.
 *
 * @param app - The host application API.
 * @param active - Whether the plugin is currently active.
 */
export function restoreDeckViz(app: GeoLibreAppAPI, active: boolean): void {
  if (!active) {
    deactivateDeckViz(app);
    return;
  }
  void ensureDeckVizOverlay(app);
}

// 3D elevation layers own no MapLibre style layer, so the map's Identify asks
// for them through this bridge, as it does for DuckDB layers.
if (typeof window !== "undefined") {
  (window as Window & { __GEOLIBRE_ELEVATION_3D__?: unknown }).__GEOLIBRE_ELEVATION_3D__ =
    Object.freeze({
      identifyLayerAtPoint: (layerId: string, point: { x: number; y: number }) => {
        const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
        if (!layer || !isElevation3dLayer(layer)) return null;
        return identifyElevation3dObject(
          layer,
          pickSharedDeckObject(layerId, point, 5, [`${layerId}-points`])?.object,
        );
      },
    });
}

// Serialises concurrent setup calls (plugin activate() and the shell's restore
// hook can both fire before the first getDeckGL() resolves) so two overlays are
// never created for the same map.
let ensureInFlight: Promise<void> | null = null;
let ensureInFlightGeneration = -1;
let disposeGeoArrowBridge: (() => void) | null = null;
let activationGeneration = 0;

function ensureDeckVizOverlay(app: GeoLibreAppAPI): Promise<void> {
  if (ensureInFlight && ensureInFlightGeneration === activationGeneration) {
    return ensureInFlight;
  }
  const gen = activationGeneration;
  let pending: Promise<void> | null = null;
  pending = runEnsureDeckVizOverlay(app, gen).finally(() => {
    if (ensureInFlight === pending) {
      ensureInFlight = null;
      ensureInFlightGeneration = -1;
    }
  });
  ensureInFlight = pending;
  ensureInFlightGeneration = gen;
  return pending;
}

async function runEnsureDeckVizOverlay(app: GeoLibreAppAPI, gen: number): Promise<void> {
  appRef = app;
  // CesiumLayerSync renders deckgl-viz and 3D-elevation layers natively on the
  // Cesium globe; skip initializing deck.gl or subscribing to the store there.
  if (isCesiumHost(app)) {
    deactivateDeckViz(app);
    return;
  }
  if (!app.getDeckGL) return;
  deckGL ??= await app.getDeckGL();
  if (gen !== activationGeneration) return;

  // The shared overlay owns the single interleaved MapboxOverlay and its map
  // binding (including rebind on a globe/projection toggle); this module only
  // supplies the "deckviz" layer list.
  await ensureSharedDeckOverlay(app);
  if (gen !== activationGeneration) return;
  disposeGeoArrowBridge?.();
  disposeGeoArrowBridge = installGeoArrowDeckOverlayBridge(app);
  storeUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    if (storeChangeRedraws(state, previous, !!appRef?.getArcgisView?.())) {
      renderDeckVizLayers();
    }
  });
  renderDeckVizLayers();
}

/**
 * Tears down the store subscription and clears this module's contribution to
 * the shared overlay. Store layers are left intact so re-activation (or a
 * project still holding them) re-renders.
 *
 * @param _app - The host application API (unused; the shared overlay owns the
 *   MapboxOverlay lifecycle).
 */
export function deactivateDeckViz(_app: GeoLibreAppAPI): void {
  activationGeneration += 1;
  disposeGeoArrowBridge?.();
  disposeGeoArrowBridge = null;
  storeUnsubscribe?.();
  storeUnsubscribe = null;
  stopAnimation();
  syncViewListeners(null);
  setSharedDeckLayers("deckviz", []);
}

// The map the diagram view listeners are attached to. Diagram layers with a
// min-zoom or decluttering need a rebuild when the view settles (the deck
// layer list itself is view-independent otherwise).
type ViewListenerMap = {
  on: (event: string, handler: () => void) => unknown;
  off: (event: string, handler: () => void) => unknown;
};
let viewListenerMap: ViewListenerMap | null = null;
const handleViewChange = (): void => renderDeckVizLayers();

function syncViewListeners(target: ViewListenerMap | null): void {
  if (viewListenerMap === target) return;
  viewListenerMap?.off("zoomend", handleViewChange);
  viewListenerMap?.off("moveend", handleViewChange);
  viewListenerMap = target;
  target?.on("zoomend", handleViewChange);
  target?.on("moveend", handleViewChange);
}

/**
 * Whether a store change must rebuild the overlay's layers.
 *
 * @param state - The new store state.
 * @param previous - The state before the change.
 * @param arcgis - True on the ArcGIS renderer, which publishes its camera on `mapView`.
 */
export function storeChangeRedraws(state: AppState, previous: AppState, arcgis: boolean): boolean {
  return (
    state.layers !== previous.layers ||
    // Only what a group changes in its layers: collapsing or renaming a folder
    // draws nothing different.
    !sameRenderGroups(state.layerGroups, previous.layerGroups) ||
    // 3D elevation layers draw their own selection highlight.
    ((state.selectedLayerId !== previous.selectedLayerId ||
      state.selectedFeatureId !== previous.selectedFeatureId ||
      state.selectedFeatureIds !== previous.selectedFeatureIds) &&
      state.layers.some(isElevation3dLayer)) ||
    // Story playback fades layers outside the store's `layers` (see
    // `ui.storymapLayerOpacity`), so those fades rebuild the overlay too.
    state.ui.storymapLayerOpacity !== previous.ui.storymapLayerOpacity ||
    // ArcgisCanvas publishes its camera when the native view becomes stationary.
    (arcgis && state.mapView !== previous.mapView && state.layers.some(isDiagramLayer))
  );
}

/** Whether two group lists draw the same: the fields `applyGroupEffects` reads. */
export function sameRenderGroups(a: readonly LayerGroup[], b: readonly LayerGroup[]): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((group, index) => {
        const other = b[index];
        return (
          group.id === other.id &&
          group.visible === other.visible &&
          group.opacity === other.opacity &&
          group.parentId === other.parentId
        );
      }))
  );
}

// The folded layers change only when the store's layers or groups do, not on each animation frame.
let foldedGroups: {
  layers: GeoLibreLayer[];
  groups: LayerGroup[];
  result: GeoLibreLayer[];
} | null = null;

function groupedLayersOf(layers: GeoLibreLayer[], groups: LayerGroup[]): GeoLibreLayer[] {
  if (foldedGroups?.layers === layers && foldedGroups.groups === groups) {
    return foldedGroups.result;
  }
  const result = applyGroupEffects(layers, groups);
  foldedGroups = { layers, groups, result };
  return result;
}

function renderDeckVizLayers(): void {
  if (!deckGL || !appRef) return;

  const state = useAppStore.getState();
  // Fold the active story presentation's fades into each layer's opacity so
  // diagrams and 3D geometry follow a chapter like the MapLibre layers do
  // (discussion #2326). Groups fold in first and the chapter's opacity then
  // replaces the result, as the MapLibre layers do. Untouched layers keep their
  // identity, so the FeatureCollection-keyed atlas/elevation caches still hit,
  // although the story fade copies the array while a presentation is fading layers.
  const storyOpacity = state.ui.storymapLayerOpacity;
  const groupedLayers = groupedLayersOf(state.layers, state.layerGroups);
  const storeLayers =
    Object.keys(storyOpacity).length === 0
      ? groupedLayers
      : groupedLayers.map((layer) => applyStoryLayerOpacity(layer, storyOpacity));
  // A hidden or fully faded layer has nothing to draw, so it is left out of
  // every decision below: it must not keep the animation loop, the Mercator
  // projection, or the diagram view listeners alive on its own.
  const renderableLayers = storeLayers.filter((layer) => layer.visible && layer.opacity > 0);
  const vizLayers = renderableLayers.filter(isDeckVizLayer);
  const diagramLayers = renderableLayers.filter(isDiagramLayer);
  const hasRenderableLayers =
    vizLayers.length > 0 || diagramLayers.length > 0 || renderableLayers.some(isElevation3dLayer);

  if (!hasRenderableLayers) {
    setSharedDeckLayers("deckviz", []);
    stopAnimation();
    syncViewListeners(null);
    return;
  }

  // The deck.gl overlay renders in a Mercator viewport and does not align with
  // either engine's globe projection, so force Mercator while deck layers are
  // shown (same contract as the DuckDB deck overlay). `getMap` is MapLibre-only;
  // on the Mapbox renderer the overlay is bound to the Mapbox map instead.
  // ArcGIS hosts deck.gl itself; a null map skips the projection switch.
  // engine-audit-allow: arcgis-null-map
  const map = appRef.getMap?.() ?? appRef.getMapboxMap?.() ?? null;
  ensureMercatorProjection(map);

  const contexts = vizLayers
    .map((layer) => buildContext(layer))
    .filter((entry): entry is RenderEntry => entry !== null);

  const currentTime = updateAnimationClock(contexts);
  const contextById = new Map(contexts.map((entry) => [entry.id, entry]));

  // Diagram layers need the live view for their min-zoom gate and optional
  // screen-space decluttering, and a rebuild when the view settles. Both
  // Style Spec maps expose getZoom/project/on/off; ArcGIS exposes zoom/toScreen
  // and uses the settled camera store subscription above.
  const arcgis = appRef.getArcgisView?.();
  const diagramOptions = {
    zoom: map?.getZoom() ?? (arcgis ? state.mapView.zoom : undefined),
    viewKey: arcgis ? JSON.stringify(state.mapView) : undefined,
    project: map
      ? (position: [number, number]) => map.project(position)
      : arcgis
        ? (position: [number, number]) =>
            arcgis.toScreen({
              type: "point",
              x: position[0],
              y: position[1],
              spatialReference: { wkid: 4326 },
            }) ?? { x: Number.NaN, y: Number.NaN }
        : null,
  };
  syncViewListeners(
    diagramLayers.some(
      (layer) =>
        styleValue(layer.style, "diagramMinZoom") > 0 ||
        styleValue(layer.style, "diagramDeclutter"),
    )
      ? (map as ViewListenerMap | null)
      : null,
  );

  // Walk the store order (first-is-top) so deck-viz layers, 3D Z-value vector
  // layers, and feature diagrams interleave exactly as the Layers panel shows
  // them.
  const deckLayers: Layer[] = [];
  for (const layer of renderableLayers) {
    const entry = contextById.get(layer.id);
    try {
      // Diagrams go first so the final reverse() puts them on top of the same
      // layer's other deck rendering (e.g. its 3D Z-value geometry).
      if (isDiagramLayer(layer)) {
        deckLayers.push(...buildDiagramLayers(deckGL, layer, diagramOptions));
      }
      if (entry) {
        deckLayers.push(
          entry.def.build(deckGL, entry.id, {
            ...entry.ctx,
            currentTime,
          }),
        );
      } else if (
        // eslint-disable-next-line local/no-renderer-kind-checks -- the ArcGIS deck bridge cannot draw elevation layers
        appRef.getMapRenderer?.() !== "arcgis" &&
        isElevation3dLayer(layer)
      ) {
        const selectedIds =
          layer.id !== state.selectedLayerId
            ? []
            : state.selectedFeatureIds.length > 0
              ? state.selectedFeatureIds
              : state.selectedFeatureId
                ? [state.selectedFeatureId]
                : [];
        deckLayers.push(...buildElevation3dLayers(deckGL, layer, selectedIds));
      }
    } catch (error) {
      console.warn("[GeoLibre] deckgl-viz: failed to build layer", error);
    }
  }

  // Reverse so the topmost layer in the panel draws last (on top), matching the
  // store's first-is-top ordering.
  deckLayers.reverse();
  setSharedDeckLayers("deckviz", deckLayers);

  if (animationRange > 0) startAnimation();
  else stopAnimation();
}

interface RenderEntry {
  id: string;
  def: NonNullable<ReturnType<typeof getDeckVizLayerDef>>;
  ctx: DeckVizBuildContext;
}

function buildContext(layer: GeoLibreLayer): RenderEntry | null {
  const config = readDeckVizConfig(layer);
  if (!config) return null;
  const def = getDeckVizLayerDef(config.layerKind);
  if (!def) return null;
  const isGeoJson = def.format === "geojson";
  // Bridge the Style panel: color/radius/line width come from the live
  // LayerStyle (which the panel edits) while deck-specific props (cellSize,
  // extrusion) stay on the viz config. Fill opacity folds into deck opacity.
  const style: DeckVizBuildContext["style"] = {
    ...config.style,
    color: layer.style.fillColor || config.style.color,
    // Number fields use a finite check (not `||`) so an explicit 0 from the
    // panel (e.g. hiding points) is honored rather than treated as unset.
    radius: Number.isFinite(layer.style.circleRadius)
      ? layer.style.circleRadius
      : config.style.radius,
    lineWidth: Number.isFinite(layer.style.strokeWidth)
      ? layer.style.strokeWidth
      : config.style.lineWidth,
  };
  const ctx: DeckVizBuildContext = {
    rows: isGeoJson ? undefined : (deckVizRows(layer) as DeckVizBuildContext["rows"]),
    geojson: isGeoJson ? layer.geojson : undefined,
    fieldMapping: config.fieldMapping,
    style,
    opacity: layer.opacity * layer.style.fillOpacity,
    scenegraph: config.scenegraph,
  };
  return { id: layer.id, def, ctx };
}

/**
 * Recomputes the animation loop length when the animated-layer set changes and
 * returns the current clock value (data-time units). Caches the loop length so
 * the per-frame path does not rescan timestamps.
 */
function updateAnimationClock(entries: RenderEntry[]): number {
  const animated = entries.filter((entry) => entry.def.animated);
  const signature = animated.map((entry) => entry.id).join("|");

  if (signature !== animatedSignature) {
    animatedSignature = signature;
    animationEpoch = performance.now();
    animationRange = 0;
    for (const entry of animated) {
      const range = entry.def.getTimeRange?.(entry.ctx) ?? 0;
      if (range > animationRange) animationRange = range;
    }
  }

  if (animationRange <= 0) return 0;
  const elapsedSeconds = (performance.now() - animationEpoch) / 1000;
  return (elapsedSeconds * ANIMATION_SPEED) % animationRange;
}

function startAnimation(): void {
  if (rafHandle !== null) return;
  const tick = (): void => {
    rafHandle = requestAnimationFrame(tick);
    renderDeckVizLayers();
  };
  rafHandle = requestAnimationFrame(tick);
}

function stopAnimation(): void {
  if (rafHandle === null) return;
  cancelAnimationFrame(rafHandle);
  rafHandle = null;
}

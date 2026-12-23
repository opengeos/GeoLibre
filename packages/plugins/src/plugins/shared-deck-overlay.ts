import type { ArcgisDeckOverlay } from "./arcgis-deck/overlay";
import { getActiveMapCrsInfo, MAP_CRS_CHANGE_EVENT, MAP_DISPLAY_CRS_EVENT } from "@geolibre/core";
import {
  setGeoArrowDeckOverlayHost,
  type GeoArrowDeckLayerDescriptor,
  type GeoArrowDeckOverlayHost,
} from "@geolibre/map/geoarrow-deck-layer";
import type { Layer, LayerContext, LayerExtension } from "@deck.gl/core";
import type { MapboxOverlay } from "@deck.gl/mapbox";
import type { Device } from "@luma.gl/core";
import type { GeoLibreAppAPI, GeoLibreDeckGL } from "../types";
import { setPluginDeckLayerReleaser } from "../plugin-deck-layer-release";
import { isCustomMapLibreProjection } from "./map-projection-utils";

/**
 * The single interleaved deck.gl overlay shared by every GeoLibre feature that
 * renders interleaved deck layers: the deckgl-viz overlay (Deck.gl layers plus
 * 3D Z-value vectors), Google Photorealistic 3D Tiles, and the web COG raster
 * control.
 *
 * deck.gl keeps exactly ONE interleaved Deck per map, stored on `map.__deck`
 * (see `@deck.gl/mapbox`'s getDeckInstance). A second interleaved MapboxOverlay
 * reuses that same Deck, but each overlay's `setProps({ layers })` overwrites
 * the Deck's entire layer list with only its own layers -- so the last overlay
 * to render wins and the others' layers silently vanish, and removing one
 * interleaved overlay finalizes the shared Deck out from under the others (see
 * opengeos/GeoLibre#1149: enabling a track's "3D (Z values)" made Google
 * Photorealistic tiles disappear). Routing every interleaved producer through
 * this one overlay keeps their layers in a single `setProps` call, so they
 * coexist. Overlaid (non-interleaved) overlays -- ArcGIS I3S, the Tauri raster
 * fallback -- own a separate deck canvas and are unaffected, so they keep their
 * own overlays.
 *
 * External plugins reach the same overlay through `GeoLibreAppAPI.setDeckLayers`
 * (see {@link setPluginDeckLayers}), so they never need an interleaved overlay
 * of their own.
 */

/** A device-ready listener; the luma device is opaque to this module. */
type DeviceListener = (device: unknown) => void;

/**
 * Draw order, bottom (drawn first) to top (drawn last). Rasters sit under 3D
 * tiles, which sit under vector / deck-viz overlays -- typical GIS stacking.
 * The route-animation marker/trail sit on top of everything so the animated
 * position stays visible above the 3D track it rides (see #1210).
 * Ordering WITHIN a source is whatever order that source supplies.
 */
const SOURCE_DRAW_ORDER = [
  "raster",
  "stac-search",
  "google-3d-tiles",
  "mapbox-3d-tiles",
  "geoarrow",
  "deckviz",
  "route-anim",
] as const;
export type SharedDeckSource = (typeof SOURCE_DRAW_ORDER)[number];

let overlay: MapboxOverlay | ArcgisDeckOverlay | null = null;
let overlayMounted = false;
let deckGL: GeoLibreDeckGL | null = null;
let appRef: GeoLibreAppAPI | null = null;
// The map the current overlay is bound to; on map re-init a fresh overlay is
// created and re-attached, mirroring the other deck overlays in this repo.
let boundMap: unknown;
// Serialises concurrent setup calls: several producers (deckgl-viz, Google,
// raster) can all race to ensure the overlay before the first getDeckGL()
// resolves, and only one overlay may exist per map.
let ensureInFlight: Promise<MapboxOverlay | ArcgisDeckOverlay | null> | null = null;

// The per-source layer lists, aggregated into one setProps on every render.
const layersBySource = new Map<SharedDeckSource, Layer[]>();
// Layers contributed by external plugins, keyed by plugin id. They draw after
// every built-in source, in the order each plugin first set layers.
const layersByPlugin = new Map<string, Layer[]>();
const loadErrors = new Map<string, string>();

/**
 * Whether a deck layer id belongs to a store layer: the id itself, or the
 * raster control's band-tagged variant (`<layerId>#b1-2-3`), which it re-keys
 * so a band change rebuilds the layer.
 */
function ownsDeckLayer(layerId: string, deckId: string): boolean {
  return deckId === layerId || deckId.startsWith(`${layerId}#`);
}

/** Inspect live deck layers, including their asynchronous tile sublayers. */
export function getSharedDeckLoadState(layerId: string) {
  const layers = aggregatedLayers().filter((layer) => ownsDeckLayer(layerId, layer.id));
  const loading = !overlayMounted || layers.some((layer) => !layer.isLoaded);
  // A recorded error deliberately outlives isLoaded flipping back to true: a
  // failed tile still resolves as loaded and leaves a hole in the raster. It
  // must not outlive the layer's NEXT fetch though -- a top-level layer id is
  // stable for the layer's whole life, so a one-off network blip would
  // otherwise pin readiness at `error` forever. Once the layer is loading
  // again a retry is in flight, so drop the stale error and let `onError`
  // re-record it if that attempt fails too.
  if (loading) for (const layer of layers) loadErrors.delete(layer.id);
  const error = layers.map((layer) => loadErrors.get(layer.id)).find(Boolean);
  return {
    found: layers.length > 0,
    loading,
    error: error ?? null,
  };
}

// The luma device from the shared Deck, forwarded to producers that need it to
// allocate GPU resources (the raster control's classification colormap
// textures). Reset on every rebind because a new Deck creates a new device.
let device: unknown = null;
const deviceListeners = new Set<DeviceListener>();

// Bounds the lazy-mount retry so a restore that races map init still mounts
// without spinning requestAnimationFrame forever if the map never becomes
// ready. ~2s at 60fps.
const MAX_MOUNT_RETRIES = 120;
let mountRetries = 0;
let mountRetryScheduled = false;
// Latches once the bounded retry gives up so the warning logs once, not on
// every subsequent render.
let mountGaveUp = false;

/**
 * Resolves the host's deck.gl modules, creates the shared overlay, and binds it
 * to the current map (recreating it after a map re-init). Idempotent; safe to
 * call from every producer's own ensure hook.
 *
 * @param app - The host application API.
 * @returns The shared overlay, or null when deck.gl is unavailable.
 */
export function ensureSharedDeckOverlay(
  app: GeoLibreAppAPI,
): Promise<MapboxOverlay | ArcgisDeckOverlay | null> {
  if (ensureInFlight) return ensureInFlight;
  ensureInFlight = runEnsureSharedDeckOverlay(app).finally(() => {
    ensureInFlight = null;
  });
  return ensureInFlight;
}

/** The map the overlay must be bound to; falls back to the ArcGIS view on that renderer. */
function currentMap(app: GeoLibreAppAPI): unknown {
  // engine-audit-allow: arcgis-null-map
  return app.getMap?.() ?? app.getMapboxMap?.() ?? app.getArcgisView?.() ?? null;
}

async function runEnsureSharedDeckOverlay(
  app: GeoLibreAppAPI,
): Promise<MapboxOverlay | ArcgisDeckOverlay | null> {
  appRef = app;
  if (!app.getDeckGL) return null;
  deckGL ??= await app.getDeckGL();

  const arcgisView = app.getArcgisView?.() ?? null;
  const map = currentMap(app);
  if (overlay && boundMap === map) {
    // Already bound to this map; just refresh the rendered layers.
    renderSharedDeckOverlay();
    return overlay;
  }

  // First attach, or the map was reinitialised (e.g. a projection/globe
  // toggle). Drop the stale overlay before building a fresh one so its Deck
  // cannot leak onto the new map.
  if (overlay && "mount" in overlay) {
    overlay.finalize();
  } else if (overlay && overlayMounted) {
    try {
      app.removeMapControl(overlay);
    } catch (error) {
      // The old map may already be gone; surface anything unexpected.
      console.debug("[GeoLibre] shared-deck-overlay: cleanup", error);
    }
  }
  boundMap = map;
  loadErrors.clear();
  device = null;
  if (arcgisView?.type === "3d" && arcgisView.viewingMode !== "local") {
    overlay = null;
    overlayMounted = false;
    return null;
  }
  // The old overlay's Deck finalized the layer instances it rendered, so hand
  // the new overlay fresh copies (same props and ids) of every retained layer.
  // Done after the unsupported-view return: no overlay would receive them there.
  refreshRetainedLayers();
  const props = {
    layers: [] as Layer[],
    onError: (error: Error, layer?: Layer) => {
      // A tile error can leave isLoaded=true with a hole in the raster.
      // Attribute sublayer errors to the producer's top-level layer.
      let root = layer;
      while (root?.parent) root = root.parent;
      if (root) loadErrors.set(root.id, error.message);
      console.error("[GeoLibre] deck layer failed", error);
    },
    onDeviceInitialized: (initializedDevice: unknown) => {
      device = initializedDevice;
      for (const listener of deviceListeners) {
        try {
          listener(initializedDevice);
        } catch (error) {
          console.warn("[GeoLibre] shared-deck-overlay: device listener", error);
        }
      }
    },
  };
  overlay = arcgisView
    ? new (await import("./arcgis-deck/overlay")).ArcgisDeckOverlay(arcgisView, props)
    : new deckGL.mapbox.MapboxOverlay({ ...props, interleaved: true });
  overlayMounted = false;
  mountRetries = 0;
  mountGaveUp = false;
  // Also clear the retry latch: a mount-retry rAF may still be queued for the
  // previous overlay, and leaving this true would make the fresh overlay's own
  // scheduleMountRetry a no-op if its first addMapControl attempt also fails.
  mountRetryScheduled = false;
  // Re-apply any layers producers registered before this (re)bind.
  renderSharedDeckOverlay();
  return overlay;
}

/**
 * Sets (or clears, when empty) the deck layers contributed by one producer and
 * re-renders the aggregated overlay. Layers registered before the overlay
 * mounts are retained and applied once it does.
 *
 * @param source - The producer key.
 * @param layers - That producer's deck layers, in its own draw order.
 */
export function setSharedDeckLayers(source: SharedDeckSource, layers: Layer[]): void {
  const ids = new Set(layers.map((layer) => layer.id));
  for (const previous of layersBySource.get(source) ?? []) {
    if (!ids.has(previous.id)) loadErrors.delete(previous.id);
  }
  if (layers.length > 0) layersBySource.set(source, layers);
  else layersBySource.delete(source);
  renderSharedDeckOverlay();
}

function rootDeckLayerId(layer: unknown): string | undefined {
  let cursor = layer as { id?: string; parent?: unknown } | null | undefined;
  while (cursor?.parent && typeof cursor.parent === "object") {
    cursor = cursor.parent as { id?: string; parent?: unknown };
  }
  return typeof cursor?.id === "string" ? cursor.id : undefined;
}

/**
 * The topmost object of one store layer's deck layers (sublayers included) at a
 * screen point, or null when nothing of it is there or the overlay can't pick.
 * Pass `extraLayerIds` when a store layer mounts companion top-level deck layers
 * (e.g. `${layerId}-points` for 3D elevation IconLayer) while still excluding
 * unrelated prefix-neighbor store layers.
 */
export function pickSharedDeckObject(
  layerId: string,
  point: { x: number; y: number },
  radius = 5,
  extraLayerIds?: readonly string[],
) {
  if (!overlay || !overlayMounted || !("pickObject" in overlay)) return null;
  const allowedRootIds =
    extraLayerIds && extraLayerIds.length > 0 ? new Set([layerId, ...extraLayerIds]) : null;
  const queryLayerIds = allowedRootIds ? [...allowedRootIds] : [layerId];
  const matchesOwnedRoot = (layer: unknown): boolean => {
    const rootId = rootDeckLayerId(layer);
    if (!rootId) return false;
    return allowedRootIds ? allowedRootIds.has(rootId) : rootId === layerId;
  };
  if ("pickMultipleObjects" in overlay && typeof overlay.pickMultipleObjects === "function") {
    const hits = overlay.pickMultipleObjects({
      x: point.x,
      y: point.y,
      radius,
      layerIds: queryLayerIds,
    });
    return hits.find((hit) => matchesOwnedRoot(hit.layer)) ?? null;
  }
  const hit = overlay.pickObject({ x: point.x, y: point.y, radius, layerIds: queryLayerIds });
  if (!hit || !matchesOwnedRoot(hit.layer)) return null;
  return hit;
}

/**
 * Sets (or clears, when empty) the deck layers of one external plugin on the
 * shared overlay and re-renders it. The plugin's previous list is replaced
 * wholesale, so a plugin animating a layer calls this with fresh props each
 * frame. The layers are retained and applied once the overlay exists, so they
 * survive a map re-initialisation too.
 *
 * @param app - The host application API, used to create the overlay on first use.
 * @param pluginId - The owning plugin, injected by the plugin manager.
 * @param layers - The plugin's deck layers, in its own draw order.
 */
export function setPluginDeckLayers(app: GeoLibreAppAPI, pluginId: string, layers: Layer[]): void {
  if (!replacePluginLayers(pluginId, layers)) return;
  // The identity check is a pointer compare, cheap enough for per-frame calls.
  // boundMap is set even where no overlay can exist (the ArcGIS 3D global
  // view), so a per-frame call there does not re-run the ensure every time.
  if (layers.length > 0 && (!boundMap || boundMap !== currentMap(app))) {
    ensureSharedDeckOverlay(app).catch((error: unknown) =>
      console.warn("[GeoLibre] shared-deck-overlay: plugin layers", error),
    );
  }
  renderSharedDeckOverlay();
}

/**
 * Drops every deck layer a plugin contributed, e.g. when it is deactivated.
 *
 * @param pluginId - The owning plugin.
 */
export function clearPluginDeckLayers(pluginId: string): void {
  if (replacePluginLayers(pluginId, [])) renderSharedDeckOverlay();
}

// The plugin manager clears a stopped plugin's layers through this hook, so it
// never has to import this module itself.
setPluginDeckLayerReleaser(clearPluginDeckLayers);

/**
 * Replaces each retained layer with an uninitialized copy carrying the same props.
 * deck.gl's `Component.clone(newProps)` (checked against deck.gl 9.4) returns
 * `new this.constructor({...props, ...newProps})`, an instance with no layer
 * state, which a new Deck initializes like any other layer.
 */
function refreshRetainedLayers(): void {
  const fresh = (list: Layer[]) =>
    list.map((layer) => (typeof layer.clone === "function" ? layer.clone({}) : layer));
  for (const [source, list] of layersBySource) layersBySource.set(source, fresh(list));
  for (const [pluginId, list] of layersByPlugin) layersByPlugin.set(pluginId, fresh(list));
}

const warnedCollisions = new Set<string>();
const customProjectionResumeMaps = new WeakSet<object>();
let customCrsDetachListenerAttached = false;

function detachOverlayForCustomProjection(): void {
  if (!appRef) return;
  // engine-audit-allow: getMap-mapbox (only MapLibre maps have custom CRSs)
  const currentMap = appRef.getMap?.();
  if (!currentMap) return;
  if (!getActiveMapCrsInfo(currentMap) && !isCustomMapLibreProjection(currentMap)) return;
  if (overlayMounted && overlay && "onAdd" in overlay) {
    try {
      appRef.removeMapControl(overlay);
    } catch {
      // Best-effort detach if the style is already mid-swap.
    }
    overlayMounted = false;
    // Removing the control can finalize deck.gl layer state; refresh retained
    // layer instances so remounting after returning to Mercator starts clean.
    refreshRetainedLayers();
  }
  if (!customProjectionResumeMaps.has(currentMap)) {
    customProjectionResumeMaps.add(currentMap);
    currentMap.once("style.load", () => {
      customProjectionResumeMaps.delete(currentMap);
      renderSharedDeckOverlay();
    });
  }
}

/**
 * Has deck.gl draw for the projection the map is in now. Once on the map, an
 * interleaved `MapboxOverlay` picks its globe or its flat view only in
 * `setProps` and on `styledata`, and MapLibre's `setProjection` fires no
 * `styledata`, so after a switch the layers would stay where the old projection
 * puts them. Empty props pick the view again without touching the layers. Not
 * needed once deck.gl follows `projectiontransition` itself
 * (visgl/deck.gl#11549).
 */
function followMapProjection(): void {
  if (!overlay || !overlayMounted || "mount" in overlay) return;
  // deck.gl throws on any other projection. The app takes the overlay off the
  // map before it enters a custom CRS, but a script can set one directly.
  // engine-audit-allow: getMap-mapbox (only MapLibre maps have custom CRSs)
  if (isCustomMapLibreProjection(appRef?.getMap?.())) return;
  overlay.setProps({});
}

if (typeof window !== "undefined" && !customCrsDetachListenerAttached) {
  customCrsDetachListenerAttached = true;
  window.addEventListener(MAP_CRS_CHANGE_EVENT, detachOverlayForCustomProjection);
  window.addEventListener(MAP_DISPLAY_CRS_EVENT, followMapProjection);
}

/**
 * Drops layers whose id another owner already draws. deck.gl matches layers by
 * id alone, so a shared id would hand one owner's layer state to the other's.
 */
function withoutIdCollisions(pluginId: string, layers: Layer[]): Layer[] {
  const taken = new Set<string>();
  for (const list of layersBySource.values()) for (const l of list) taken.add(l.id);
  for (const [owner, list] of layersByPlugin) {
    if (owner !== pluginId) for (const l of list) taken.add(l.id);
  }
  return layers.filter((layer) => {
    // Also drops a repeat of an id within the plugin's own list.
    if (!taken.has(layer.id)) {
      taken.add(layer.id);
      return true;
    }
    warnCollision(pluginId, layer.id);
    return false;
  });
}

/** Warns once per plugin and layer id that the layer was skipped. */
function warnCollision(pluginId: string, layerId: string): void {
  const key = `${pluginId} ${layerId}`;
  if (warnedCollisions.has(key)) return;
  warnedCollisions.add(key);
  console.warn(
    `[GeoLibre] shared-deck-overlay: layer id "${layerId}" from plugin "${pluginId}" is already used by another layer and was skipped; plugin deck layer ids must be unique (prefix with the plugin id).`,
  );
}

/** True when a built-in source currently draws a layer with this id. */
function builtInLayerHasId(id: string): boolean {
  for (const list of layersBySource.values()) if (list.some((l) => l.id === id)) return true;
  return false;
}

/** Stores a plugin's list; false when nothing changed (empty over empty). */
function replacePluginLayers(pluginId: string, requested: Layer[]): boolean {
  const previous = layersByPlugin.get(pluginId);
  if (!previous && requested.length === 0) return false;
  const layers = requested.length > 0 ? withoutIdCollisions(pluginId, requested) : requested;
  const ids = new Set(layers.map((layer) => layer.id));
  // A built-in registered after this plugin may now hold the id; its load
  // error is not the plugin's to drop.
  for (const old of previous ?? []) {
    if (!ids.has(old.id) && !builtInLayerHasId(old.id)) loadErrors.delete(old.id);
  }
  if (layers.length > 0) layersByPlugin.set(pluginId, layers);
  else layersByPlugin.delete(pluginId);
  return true;
}

/**
 * Registers a listener for the shared Deck's luma device, invoked immediately
 * when the device already exists. Producers that allocate GPU resources against
 * the shared Deck (the raster control) use this instead of passing their own
 * `onDeviceInitialized` to a private overlay.
 *
 * @param listener - Called with the device now (if ready) and on every rebind.
 * @returns An unsubscribe function.
 */
export function onSharedDeckDevice(listener: DeviceListener): () => void {
  deviceListeners.add(listener);
  if (device) {
    try {
      listener(device);
    } catch (error) {
      console.warn("[GeoLibre] shared-deck-overlay: device listener", error);
    }
  }
  return () => {
    deviceListeners.delete(listener);
  };
}

/**
 * Tell the shared Deck that the drawing buffer of the map canvas changed size.
 * deck.gl follows the canvas through a ResizeObserver, which stays silent when
 * only the map's pixel ratio changes: deck layers would then keep drawing into
 * the old part of the canvas, away from where the map puts them.
 */
export function syncSharedDeckDrawingBuffer(): void {
  const context = (device as Partial<Device> | null)?.getDefaultCanvasContext?.();
  context?.setDrawingBufferSize(context.canvas.width, context.canvas.height);
}

function aggregatedLayers(): Layer[] {
  const layers: Layer[] = [];
  for (const source of SOURCE_DRAW_ORDER) {
    const sourceLayers = layersBySource.get(source);
    if (sourceLayers) layers.push(...sourceLayers);
  }
  if (layersByPlugin.size === 0) return layers;
  // A built-in source may have registered a plugin's id after the plugin set
  // its layers; the built-in keeps the id and the plugin's layer is skipped.
  const seen = new Set(layers.map((layer) => layer.id));
  for (const [pluginId, pluginLayers] of layersByPlugin) {
    for (const layer of pluginLayers) {
      if (seen.has(layer.id)) {
        warnCollision(pluginId, layer.id);
      } else {
        seen.add(layer.id);
        layers.push(layer);
      }
    }
  }
  return layers;
}

function renderSharedDeckOverlay(): void {
  if (!overlay || !deckGL || !appRef) return;

  const layers = aggregatedLayers();
  if ("mount" in overlay) {
    const current = overlay;
    current.setProps({ layers });
    if (layers.length && !overlayMounted) {
      void current
        .mount()
        .then(() => {
          if (overlay === current) overlayMounted = true;
        })
        .catch((error: unknown) => console.error("[GeoLibre] ArcGIS deck overlay failed", error));
    }
    return;
  }

  // `@deck.gl/mapbox` only supports MapLibre's built-in `"mercator"` and
  // `"globe"` projections; attaching or updating it while a custom CRS (e.g.
  // EPSG:2056) is active throws `Error("Unsupported projection")`. Detach any
  // previously mounted overlay (refreshing retained layer instances) and defer
  // re-attaching until the map switches back to a standard projection.
  // engine-audit-allow: getMap-mapbox (only MapLibre maps have custom CRSs)
  const currentMap = appRef.getMap?.();
  if (getActiveMapCrsInfo(currentMap) || isCustomMapLibreProjection(currentMap)) {
    detachOverlayForCustomProjection();
    return;
  }

  // Mount lazily: the map must be ready for addMapControl to succeed, and there
  // is nothing to show until a producer registers layers. Once mounted the
  // overlay stays attached (even when momentarily empty) so its luma device --
  // which the raster control allocates textures against -- is not torn down and
  // recreated on every layer add/remove.
  if (!overlayMounted) {
    if (layers.length === 0) return;
    try {
      if (!appRef.addMapControl(overlay, "top-left")) {
        scheduleMountRetry();
        return;
      }
    } catch (error) {
      if (error instanceof Error && /unsupported projection/i.test(error.message)) {
        console.warn("[GeoLibre] shared-deck-overlay skipped on unsupported custom projection.");
        return;
      }
      throw error;
    }
    overlayMounted = true;
    mountRetries = 0;
    mountGaveUp = false;
    // The successful mount can happen on a later retry, after the map became
    // ready; record the map it actually bound to so a subsequent ensure() does
    // not see a stale value and needlessly rebind.
    // ArcGIS keeps the bound view recorded above.
    // engine-audit-allow: arcgis-null-map
    boundMap = appRef.getMap?.() ?? appRef.getMapboxMap?.() ?? boundMap;
  }

  try {
    overlay.setProps({ layers });
  } catch (error) {
    if (error instanceof Error && /unsupported projection/i.test(error.message)) {
      console.warn("[GeoLibre] shared-deck-overlay skipped on unsupported custom projection.");
      return;
    }
    throw error;
  }
}

function scheduleMountRetry(): void {
  if (mountRetryScheduled || mountGaveUp || typeof requestAnimationFrame === "undefined") {
    return;
  }
  if (mountRetries >= MAX_MOUNT_RETRIES) {
    mountGaveUp = true;
    console.warn(
      "[GeoLibre] shared-deck-overlay: gave up mounting after repeated addMapControl failures.",
    );
    if (activeGeoArrowBridgeHost) {
      activeGeoArrowBridgeApp = null;
      activeGeoArrowBridgeHost = null;
      pendingGeoArrowDescriptors = [];
      layersBySource.delete("geoarrow");
      setGeoArrowDeckOverlayHost(null);
    }
    return;
  }
  mountRetries += 1;
  mountRetryScheduled = true;
  requestAnimationFrame(() => {
    mountRetryScheduled = false;
    renderSharedDeckOverlay();
  });
}

/** Structural constructor type for deck.gl layer classes without expanding full namespace generics. */
export type GeoArrowDeckLayerCtor = new (...args: never[]) => Layer;

/** Minimal deck.gl layer constructors needed to instantiate GeoArrow descriptors. */
export interface GeoArrowDeckLayerConstructors {
  readonly ScatterplotLayer: GeoArrowDeckLayerCtor;
  readonly PathLayer: GeoArrowDeckLayerCtor;
  readonly GeoJsonLayer: GeoArrowDeckLayerCtor;
}

/** The part of `@deck.gl/core` needed to instantiate GeoArrow descriptors. */
type GeoArrowDeckCore = Pick<GeoLibreDeckGL["core"], "LayerExtension">;

/**
 * On the globe, draws a layer in front of the globe's surface and leaves out
 * the part of it on the far side.
 *
 * MapLibre writes the globe's surface into the depth buffer, and a layer on the
 * ground ties with it, so rounding decides which features are drawn. Between
 * zoom 11 and 12 MapLibre flattens the globe while deck.gl keeps a sphere, and
 * the whole layer can end up below the surface. So the layer takes the front
 * half of the depth range, and the far side is worked out here instead. That is
 * done per pixel because a long line or a wide polygon can be in view while its
 * vertices are past the horizon. It also keeps clicks off the far side: deck.gl
 * picks with the same shader, but without the globe's surface.
 */
const GLOBE_SURFACE_SHADERS = {
  "vs:#decl": `
    out vec3 globe_eye;
    out vec3 globe_position;
  `,
  "vs:DECKGL_FILTER_GL_POSITION": `
    // On the flat map, a place right below the eye: never on the far side.
    globe_eye = vec3(0.0, 0.0, 2.0);
    globe_position = vec3(0.0, 0.0, 1.0);
    if (project.projectionMode == PROJECTION_MODE_GLOBE) {
      globe_eye = project.cameraPosition / GLOBE_RADIUS;
      globe_position = geometry.position.xyz / GLOBE_RADIUS;
      position.z = 0.5 * (position.z - position.w);
    }
  `,
  "fs:#decl": `
    in vec3 globe_eye;
    in vec3 globe_position;
  `,
  // A long line or a wide polygon is drawn straight between its corners, below
  // the surface, so this goes by the place on the surface above it. A feature
  // above the surface goes by its own place. Either is on the far side if the
  // line of sight is past its closest point to the center of the globe, and that
  // point is inside the globe.
  "fs:#main-start": `
    vec3 globe_place = globe_position / min(length(globe_position), 1.0);
    vec3 globe_ray = globe_place - globe_eye;
    if (
      dot(globe_place, globe_ray) > 0.0 &&
      length(cross(globe_place, globe_ray)) < length(globe_ray)
    ) {
      discard;
    }
  `,
};

let globeSurfaceExtension: LayerExtension | null = null;

/** Shared, because deck.gl rebuilds a layer when it is given an extension of another class. */
function getGlobeSurfaceExtension(core: GeoArrowDeckCore): LayerExtension {
  if (!globeSurfaceExtension) {
    class GlobeSurfaceExtension extends core.LayerExtension {
      static override extensionName = "GlobeSurfaceExtension";
      override getShaders() {
        return { inject: GLOBE_SURFACE_SHADERS };
      }
      /**
       * Keeps the layer's depth on the globe out of the depth buffer, also when
       * its features have heights. It is not the true depth, so it would hide the
       * 3D blocks and deck.gl layers drawn above this layer. deck.gl sets the
       * parameters of the models right before it calls this. Of its map views,
       * only the globe has a `resolution`.
       */
      override draw(
        this: Layer,
        { context, parameters }: { context: LayerContext; parameters: object },
      ) {
        if (context.viewport.resolution === undefined) return;
        for (const model of this.getModels()) {
          model.setParameters({ ...parameters, depthWriteEnabled: false });
        }
      }
    }
    globeSurfaceExtension = new GlobeSurfaceExtension();
  }
  return globeSurfaceExtension;
}

/**
 * Instantiate a live `@deck.gl/layers` layer from a zero-copy
 * {@link GeoArrowDeckLayerDescriptor}.
 */
export function instantiateGeoArrowDeckLayer(
  deck: { readonly core: GeoArrowDeckCore; readonly layers: GeoArrowDeckLayerConstructors },
  descriptor: GeoArrowDeckLayerDescriptor,
): Layer {
  const baseProps: Record<string, unknown> = {
    id: descriptor.id,
    data: descriptor.data,
    visible: descriptor.visible,
    pickable: descriptor.pickable,
    opacity: descriptor.opacity,
    positionFormat: descriptor.positionFormat,
    extensions: [getGlobeSurfaceExtension(deck.core)],
    // A layer on the ground has nothing behind it to hide. If it wrote depth, it
    // would show through the deck.gl layers drawn above it.
    ...(descriptor.hasHeights ? {} : { parameters: { depthWriteEnabled: false } }),
    ...(descriptor.beforeId ? { beforeId: descriptor.beforeId } : {}),
  };

  if (descriptor.layerType === "ScatterplotLayer") {
    const ScatterplotCtor = deck.layers.ScatterplotLayer as new (
      props: Record<string, unknown>,
    ) => Layer;
    return new ScatterplotCtor({
      ...baseProps,
      stroked: descriptor.stroked,
      filled: descriptor.filled,
      ...(descriptor.radiusUnits ? { radiusUnits: descriptor.radiusUnits } : {}),
      ...(descriptor.getLineWidth !== undefined ? { getLineWidth: descriptor.getLineWidth } : {}),
      ...(descriptor.lineWidthUnits ? { lineWidthUnits: descriptor.lineWidthUnits } : {}),
    });
  }

  if (descriptor.layerType === "PathLayer") {
    const PathCtor = deck.layers.PathLayer as new (props: Record<string, unknown>) => Layer;
    return new PathCtor({
      ...baseProps,
      ...(descriptor.widthUnits ? { widthUnits: descriptor.widthUnits } : {}),
      ...(descriptor._pathType ? { _pathType: descriptor._pathType } : {}),
    });
  }

  const GeoJsonCtor = deck.layers.GeoJsonLayer as new (props: Record<string, unknown>) => Layer;
  return new GeoJsonCtor({
    ...baseProps,
    stroked: descriptor.stroked,
    filled: descriptor.filled,
    extruded: descriptor.extruded,
    ...(descriptor.lineWidthUnits ? { lineWidthUnits: descriptor.lineWidthUnits } : {}),
  });
}

let activeGeoArrowBridgeApp: GeoLibreAppAPI | null = null;
let activeGeoArrowBridgeHost: GeoArrowDeckOverlayHost | null = null;
let pendingGeoArrowDescriptors: readonly GeoArrowDeckLayerDescriptor[] = [];

/**
 * Connect `MapController`'s zero-copy GeoArrow deck.gl sync to the shared
 * interleaved deck.gl overlay (`"geoarrow"` source). Returns a disposer that
 * unregisters the bridge and clears its layers.
 */
export function installGeoArrowDeckOverlayBridge(app: GeoLibreAppAPI): () => void {
  if (activeGeoArrowBridgeApp === app && activeGeoArrowBridgeHost) {
    return () => {
      if (activeGeoArrowBridgeApp !== app) return;
      activeGeoArrowBridgeApp = null;
      activeGeoArrowBridgeHost = null;
      pendingGeoArrowDescriptors = [];
      setGeoArrowDeckOverlayHost(null);
      setSharedDeckLayers("geoarrow", []);
    };
  }

  const applyDescriptors = (descriptors: readonly GeoArrowDeckLayerDescriptor[]): void => {
    if (!deckGL) return;
    if (descriptors.length === 0) {
      setSharedDeckLayers("geoarrow", []);
      return;
    }
    const layers: Layer[] = [];
    for (const descriptor of descriptors) {
      try {
        layers.push(instantiateGeoArrowDeckLayer(deckGL, descriptor));
      } catch (error) {
        console.warn("[GeoLibre] geoarrow-deck-layer: failed to instantiate layer", error);
      }
    }
    setSharedDeckLayers("geoarrow", layers);
  };

  const host: GeoArrowDeckOverlayHost = {
    getBoundMap() {
      return currentMap(app);
    },
    pickGeoArrowFeature(layerId, point, radius) {
      const picked = pickSharedDeckObject(layerId, point, radius);
      if (!picked || typeof picked.index !== "number" || picked.index < 0) return null;
      if (rootDeckLayerId(picked.layer) !== layerId) return null;
      return picked.index;
    },
    syncGeoArrowLayers(descriptors) {
      pendingGeoArrowDescriptors = descriptors;
      if (descriptors.length === 0) {
        setSharedDeckLayers("geoarrow", []);
        return;
      }
      if (deckGL && overlay && overlayMounted && boundMap === currentMap(app)) {
        applyDescriptors(descriptors);
        return;
      }
      void ensureSharedDeckOverlay(app)
        .then(() => {
          if (activeGeoArrowBridgeHost !== host) return;
          if (!deckGL || !overlay || mountGaveUp) {
            // Terminal overlay setup failure or exhausted mount retries:
            // unregister bridge so controllers restore native rendering.
            activeGeoArrowBridgeApp = null;
            activeGeoArrowBridgeHost = null;
            pendingGeoArrowDescriptors = [];
            setSharedDeckLayers("geoarrow", []);
            setGeoArrowDeckOverlayHost(null);
            return;
          }
          if (boundMap === currentMap(app)) {
            applyDescriptors(pendingGeoArrowDescriptors);
          }
        })
        .catch((error: unknown) => {
          console.warn("[GeoLibre] shared-deck-overlay: geoarrow layers", error);
          if (activeGeoArrowBridgeHost === host) {
            activeGeoArrowBridgeApp = null;
            activeGeoArrowBridgeHost = null;
            pendingGeoArrowDescriptors = [];
            setSharedDeckLayers("geoarrow", []);
            setGeoArrowDeckOverlayHost(null);
          }
        });
    },
  };

  activeGeoArrowBridgeApp = app;
  activeGeoArrowBridgeHost = host;
  setGeoArrowDeckOverlayHost(host);

  return () => {
    if (activeGeoArrowBridgeHost !== host) return;
    activeGeoArrowBridgeApp = null;
    activeGeoArrowBridgeHost = null;
    pendingGeoArrowDescriptors = [];
    setGeoArrowDeckOverlayHost(null);
    setSharedDeckLayers("geoarrow", []);
  };
}

// MapController layer: map CRS, view constraints and style application.
// The MapController layer chain is documented in map-controller.ts.

import {
  normalizeMapCrs,
  type GeoLibreLayer,
  type MapPreferences,
  type MapProjection,
} from "@geolibre/core";
import * as maplibregl from "maplibre-gl";
import { getLayerMetadataBounds } from "./layer-control-host";
import { getLayerBounds } from "./geojson-loader";
import { loadedVectorTileFeatureBounds } from "./loaded-feature-bounds";
import { globeSafeMaxZoom } from "./globe-fit-bounds";
import { isMapboxStyleUrl, loadMapboxStyle, redactMapboxStyleUrl } from "./mapbox-style";
import {
  boundsFillMinZoom,
  latFromMercatorY,
  lngFromMercatorX,
  mercatorBoundsForLngLatBounds,
  mercatorXFromLng,
  mercatorYFromLat,
  normalizeMapBounds,
} from "./map-bounds";
import {
  BLANK_BACKGROUND_LAYER_ID,
  createBlankMapStyle,
  defaultBlankBackgroundColor,
  resolveMapStyle,
} from "./basemap-style";
import { isAbortError } from "./identify-sources";
import {
  notifyMapDisplayCrsChange,
  requestInitialMapCrsFrame,
  setActiveMapCrs,
  type ResolvedMapCrs,
} from "./active-map-crs";
import { createMapCrsStyle, registerMapCrs, resolveMapCrs } from "./map-crs";
import { cameraForMapCrsBox, placeExtentInMapCrs, type MapCrsConverter } from "./map-crs-fit";
import { MapControllerControls } from "./map-controller-controls";
import type { FitBoundsOptions } from "./map-engine";

const DEFAULT_PROJECTION: maplibregl.ProjectionSpecification = {
  type: "globe",
};

/**
 * Bounded backoff delays (ms) when a basemap retry immediately after the
 * browser's `online` event fails (e.g. OS NIC up before DNS/DHCP settles).
 */
const BASEMAP_RECOVERY_RETRY_DELAYS_MS = [2_000, 5_000] as const;

/** Whether `style` is a remote HTTP(S) style document URL that requires network fetch. */
function isRemoteStyleDocumentUrl(style: string | maplibregl.StyleSpecification): style is string {
  return typeof style === "string" && /^https?:\/\//i.test(style);
}

/** Whether the browser/runtime currently reports connectivity (defaults true off-browser). */
function isBrowserOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/** Extract the origin of an HTTP(S) URL, or null for non-HTTP(S)/invalid values. */
function httpOrigin(url: string | undefined | null): string | null {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Collect HTTP(S) origins referenced by the style's remote sprite/glyphs or basemap URL. */
function basemapAssetOrigins(
  style: maplibregl.StyleSpecification | undefined,
  basemapStyleUrl: string,
): Set<string> {
  const origins = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string") {
      const origin = httpOrigin(value);
      if (origin) origins.add(origin);
    }
  };
  add(basemapStyleUrl);
  const resolved = resolveMapStyle(basemapStyleUrl);
  if (typeof resolved === "string") add(resolved);
  add(style?.glyphs);
  const sprite = style?.sprite;
  if (typeof sprite === "string") {
    add(sprite);
  } else if (Array.isArray(sprite)) {
    for (const entry of sprite) {
      if (entry && typeof entry === "object" && "url" in entry) {
        add((entry as { url?: unknown }).url);
      }
    }
  }
  return origins;
}

/** Whether `error` looks like a browser network fetch rejection (no HTTP status/URL). */
function isNetworkTypeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "TypeError" && /failed to fetch|load failed|networkerror/i.test(error.message)
  );
}

/** Edge margin, in CSS pixels, kept free when fitting the camera to an extent. */
export const FIT_BOUNDS_PADDING = 40;

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function createMapTransformConstraint(
  preferences: MapPreferences,
  map: maplibregl.Map,
  minZoom: number,
  maxZoom: number,
): Parameters<maplibregl.Map["setTransformConstrain"]>[0] {
  return (lngLat, zoom) => {
    const constrainedZoom = clampNumber(zoom, minZoom, maxZoom);
    const bounds = preferences.restrictBounds && normalizeMapBounds(preferences.bounds);
    if (!bounds) {
      return {
        center: new maplibregl.LngLat(
          preferences.renderWorldCopies ? lngLat.lng : clampNumber(lngLat.lng, -180, 180),
          clampNumber(lngLat.lat, -85, 85),
        ),
        zoom: constrainedZoom,
      };
    }

    return {
      center: constrainCenterToVisibleBounds(
        [lngLat.lng, lngLat.lat],
        bounds,
        map,
        constrainedZoom,
      ),
      zoom: constrainedZoom,
    };
  };
}

export function effectiveMinZoomForPreferences(
  preferences: MapPreferences,
  map: maplibregl.Map,
  requestedMinZoom: number,
): number {
  const canvas = map.getCanvas();
  return boundsFillMinZoom(preferences, canvas.clientWidth, canvas.clientHeight, requestedMinZoom);
}

function constrainCenterToVisibleBounds(
  center: [number, number],
  bounds: MapPreferences["bounds"],
  map: maplibregl.Map,
  zoom: number,
): maplibregl.LngLat {
  const mercatorBounds = mercatorBoundsForLngLatBounds(bounds);
  const worldSize = 512 * 2 ** zoom;
  const halfWidth = map.getCanvas().clientWidth / (2 * worldSize);
  const halfHeight = map.getCanvas().clientHeight / (2 * worldSize);
  const centerMercator = {
    x: mercatorXFromLng(center[0]),
    y: mercatorYFromLat(center[1]),
  };
  const minX = mercatorBounds.west + halfWidth;
  const maxX = mercatorBounds.east - halfWidth;
  const minY = mercatorBounds.north + halfHeight;
  const maxY = mercatorBounds.south - halfHeight;

  return new maplibregl.LngLat(
    lngFromMercatorX(
      minX <= maxX
        ? clampNumber(centerMercator.x, minX, maxX)
        : (mercatorBounds.west + mercatorBounds.east) / 2,
    ),
    latFromMercatorY(
      minY <= maxY
        ? clampNumber(centerMercator.y, minY, maxY)
        : (mercatorBounds.north + mercatorBounds.south) / 2,
    ),
  );
}

/** A 3D Tiles layer's advertised `[lng, lat]` center, or null. */
export function tilesetCenter(layer: GeoLibreLayer): [number, number] | null {
  const center = layer.metadata.center;
  return Array.isArray(center) &&
    typeof center[0] === "number" &&
    typeof center[1] === "number" &&
    Number.isFinite(center[0]) &&
    Number.isFinite(center[1])
    ? [center[0], center[1]]
    : null;
}

export function mapBoundsForPreferences(
  preferences: MapPreferences,
): maplibregl.LngLatBoundsLike | null {
  const bounds = preferences.restrictBounds && normalizeMapBounds(preferences.bounds);
  if (!bounds) return null;

  return [
    [bounds[0], bounds[1]],
    [bounds[2], bounds[3]],
  ];
}

/**
 * MapController layer: the map CRS (projection, constraints, fits within the
 * CRS) and applying basemap styles to the map.
 */
export class MapControllerStyle extends MapControllerControls {
  // Bumped on every style application so an asynchronously resolved style (the
  // Mapbox path in applyStyleToMap) can tell whether it is still the current one.
  private styleGeneration = 0;

  // Aborts the in-flight Mapbox descriptor request, so a superseded basemap
  // change (or destroy) does not leave the fetch running.
  private pendingMapboxStyleAbort: AbortController | null = null;

  /**
   * Remote basemap URL that failed to load (e.g. while offline) and should be
   * retried automatically when connectivity returns.
   */
  protected pendingBasemapRecoveryUrl: string | null = null;

  /**
   * True while the map is showing the local blank fallback style because a
   * remote basemap style failed to load. Keeps local layers rendering offline
   * without overwriting the project's saved `basemapStyleUrl`.
   */
  protected usingOfflineBasemapFallback = false;

  /**
   * True while `init()` is showing its startup blank placeholder waiting for a
   * deferred Mapbox descriptor fetch to finish. Prevents that placeholder's
   * `style.load` from clearing a `pendingBasemapRecoveryUrl` recorded when the
   * descriptor fetch failed first.
   */
  protected awaitingDeferredMapboxStyle = false;

  /** Basemap source IDs whose tile fetches failed while the style was loaded. */
  protected failedBasemapSources = new Set<string>();

  /**
   * Source IDs owned by the loaded basemap style, captured once at `style.load`
   * before user layers, plugins, or transient previews add their own sources.
   * Null before `markBasemapStyleLoaded` has captured the style's sources.
   */
  protected basemapSourceIds: Set<string> | null = null;

  /**
   * Basemap source IDs whose metadata/TileJSON fetch failed while the style was
   * loaded. Tracked separately because MapLibre 6 sets `source._loaded = true`
   * even in the TileJSON catch block, so `source.loaded()` cannot detect this.
   */
  protected failedBasemapMetadataSources = new Set<string>();

  /** True when a loaded remote basemap hit a style-level asset error (sprites/glyphs). */
  protected basemapStyleAssetFailed = false;

  /** True when the in-flight style swap was triggered by reconnect recovery. */
  protected awaitingRecoveredStyleLoad = false;

  /** True during an active bounded recovery cycle (bounds backoff retries). */
  private basemapRecoveryActive = false;

  /** Number of recovery attempts made in the current cycle. */
  private basemapRecoveryAttempt = 0;

  /** Pending retry timer after a transient failure or post-`online` DNS race. */
  private basemapRecoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /** Bound listeners cleaned up in `destroy()`. */
  private basemapMapErrorHandler: ((event: maplibregl.ErrorEvent) => void) | null = null;
  private tileRecoveryIdleHandler: (() => void) | null = null;
  private networkOnlineHandler: (() => void) | null = null;
  private networkOfflineHandler: (() => void) | null = null;

  /** Optional host callback fired when a recovered basemap style finishes loading. */
  protected onBasemapStyleRecovered: (() => void) | null = null;

  /** The page-side converter for `activeCrs`, used to frame extents in it. */
  protected activeCrsConverter: MapCrsConverter | null = null;

  /** The normalized `mapCrs` the map is moving to, set before it resolves. */
  protected desiredCrsId: string | undefined;

  /** Bumped per CRS change so a slow resolution cannot overwrite a newer one. */
  protected crsGeneration = 0;

  /**
   * Whether the map still shows the blank style it was created with while its
   * CRS resolved (init), so a CRS that is cleared or fails before then must
   * apply the basemap itself.
   */
  protected crsStyleDeferred = false;

  /** A `mapCrs` that could not be drawn, not retried until the preference changes. */
  protected failedCrsId: string | undefined;

  /**
   * Whether the store set a view since the last CRS change began. Opening a
   * project applies its preferences and then its saved view in one commit, so
   * the CRS switch that follows must keep that view rather than frame its area.
   */
  protected storeViewSinceCrsChange = false;

  /** A link named a CRS and no view: the store's echo of the default view does not count. */
  protected initialCrsFrame = false;

  protected basemapOriginalPaintValues = new Map<string, Map<string, unknown>>();

  /** Each basemap symbol layer's `text-field` as the style defined it. */
  protected basemapOriginalTextFields = new Map<string, unknown>();

  /** Language for the basemap labels, or null to keep the style's own. */
  protected basemapLabelLanguage: string | null = null;

  /**
   * Keep every `fitBounds` on `map` on the custom CRS's tile grid, including
   * the ones plugin controls make on the MapLibre map directly (the PMTiles
   * panel frames each archive it adds that way, #3516). MapLibre fits a box
   * off the grid and then clamps the camera to the grid edge, far from the
   * data; this skips such a fit, and frames only the on-grid part of a box
   * that straddles the edge. On the default map it is a pass-through.
   */
  protected guardMapCrsFits(map: maplibregl.Map): void {
    const fitBounds = map.fitBounds.bind(map);
    map.fitBounds = (...args: Parameters<maplibregl.Map["fitBounds"]>) => {
      if (this.map === map && this.activeCrs && this.activeCrsConverter) {
        const [bounds, options, eventData] = args;
        let box: [number, number, number, number] | null = null;
        try {
          const lngLat = maplibregl.LngLatBounds.convert(bounds);
          box = [lngLat.getWest(), lngLat.getSouth(), lngLat.getEast(), lngLat.getNorth()];
        } catch {
          // Not a box MapLibre reads either; let it report that.
        }
        // The caller's animation and zoom ceiling carry over to a clipped fit.
        const fit = {
          padding: typeof options?.padding === "number" ? options.padding : FIT_BOUNDS_PADDING,
          duration: options?.duration,
          animate: options?.animate,
          maxZoom: options?.maxZoom,
          eventData,
        };
        if (box && box.every(Number.isFinite) && this.fitInMapCrs(box, null, fit) !== null) {
          return map;
        }
      }
      return fitBounds(...args);
    };
  }

  /** The CRS the map is drawn in, or `null` on the default Web Mercator map or globe. */
  getMapCrs(): ResolvedMapCrs | null {
    return this.activeCrs;
  }

  /**
   * Tears down the state that belongs to the outgoing style, immediately before
   * the incoming one is handed to MapLibre. `style.load` rebuilds all of it.
   *
   * Deliberately called per style application rather than at the top of
   * `setStyle`: the Mapbox path below only reaches `map.setStyle` after an
   * asynchronous fetch, and tearing down first would leave the controller
   * wedged if that fetch failed — `styleReady` stuck false with no `style.load`
   * coming to clear it, so layer syncing, basemap visibility/opacity and the
   * layer control would all stay disabled over a still-rendered old style.
   */
  private beginStyleSwap(): void {
    this.styleReady = false;
    this.basemapSourceIds = null;
    this.resetLayerSyncCache();
    this.basemapOriginalPaintValues.clear();
    this.basemapOriginalTextFields.clear();
    this.removeLayerControl();
  }

  /**
   * Hands a basemap style URL to MapLibre.
   *
   * Everything except Mapbox resolves synchronously, so `setStyle` is handed the
   * URL (or the inline style a GeoLibre sentinel expands to) directly. Mapbox
   * style descriptors are Mapbox-flavored and must be fetched and rewritten
   * before MapLibre will accept them (see ./mapbox-style), which makes that path
   * asynchronous: a generation counter drops the result of a swap the user has
   * already superseded, so a slow descriptor can never overwrite a newer
   * basemap. Validation is off for those, matching how the basemap control
   * applies them — the descriptor is transformed to spec, not authored here.
   */
  protected applyStyleToMap(url: string): void {
    const map = this.map;
    if (!map) return;
    const generation = ++this.styleGeneration;
    // Drop any descriptor still in flight for the basemap this one replaces:
    // its result is already destined for the generation check below, so the
    // request is pure waste. Also covers a request that never settles, which
    // would otherwise keep its closure (and this controller) alive.
    this.abortPendingMapboxStyle();

    // A map in a custom CRS draws its own basemap (or none): Web Mercator
    // basemaps would land in the wrong place. The URL is kept for the way back.
    if (this.activeCrs) {
      this.usingOfflineBasemapFallback = false;
      this.awaitingDeferredMapboxStyle = false;
      this.clearBasemapRecoveryState();
      this.beginStyleSwap();
      map.setStyle(createMapCrsStyle(this.activeCrs), { diff: false });
      return;
    }

    if (!isMapboxStyleUrl(url)) {
      this.usingOfflineBasemapFallback = false;
      this.awaitingDeferredMapboxStyle = false;
      this.beginStyleSwap();
      // GeoLibre deliberately rebuilds every style-owned control and layer in
      // style.load, so diffing cannot preserve any work for us. Disabling it
      // also avoids MapLibre's noisy fallback when a second basemap arrives
      // before the current style has finished loading.
      map.setStyle(resolveMapStyle(url), { diff: false });
      return;
    }

    const pending = new AbortController();
    this.pendingMapboxStyleAbort = pending;
    void loadMapboxStyle(url, pending.signal)
      .then((style) => {
        if (this.map !== map || this.styleGeneration !== generation) return;
        this.usingOfflineBasemapFallback = false;
        this.awaitingDeferredMapboxStyle = false;
        this.beginStyleSwap();
        map.setStyle(style, { diff: false, validate: false });
      })
      .catch((error: unknown) => {
        if (this.map !== map || this.styleGeneration !== generation) return;
        // Record the failed Mapbox descriptor so connectivity return (or a
        // bounded online retry) recovers it without blanking the live style.
        this.awaitingRecoveredStyleLoad = false;
        this.pendingBasemapRecoveryUrl = url;
        this.armOnlineTransientRetry();
        this.scheduleBasemapRecoveryRetry();
        // Nothing was torn down (beginStyleSwap runs only on success), so the
        // controller stays fully live over the style it already had — better
        // than blanking the map. The basemap control watches its own parallel
        // setStyle and rolls the basemap back through the store when a provider
        // style fails, which arrives here as a newer generation.
        // The URL carries the user's access_token, so log the descriptor id only.
        console.warn(
          `Failed to load the Mapbox basemap style "${redactMapboxStyleUrl(url)}".`,
          error,
        );
      })
      .finally(() => {
        if (this.pendingMapboxStyleAbort === pending) {
          this.pendingMapboxStyleAbort = null;
        }
      });
  }

  /** Cancel any scheduled reconnect retry timer. */
  protected cancelBasemapRecoveryTimer(): void {
    if (this.basemapRecoveryRetryTimer !== null) {
      clearTimeout(this.basemapRecoveryRetryTimer);
      this.basemapRecoveryRetryTimer = null;
    }
  }

  /** Detach any pending idle listener for tile-only recovery. */
  private clearTileRecoveryIdleListener(): void {
    if (this.tileRecoveryIdleHandler) {
      this.map?.off("idle", this.tileRecoveryIdleHandler);
      this.tileRecoveryIdleHandler = null;
    }
  }

  /** Reset all offline-fallback and reconnect-recovery bookkeeping. */
  protected clearBasemapRecoveryState(): void {
    this.cancelBasemapRecoveryTimer();
    this.clearTileRecoveryIdleListener();
    this.pendingBasemapRecoveryUrl = null;
    this.basemapSourceIds = null;
    this.failedBasemapSources.clear();
    this.failedBasemapMetadataSources.clear();
    this.basemapStyleAssetFailed = false;
    this.awaitingRecoveredStyleLoad = false;
    this.basemapRecoveryActive = false;
    this.basemapRecoveryAttempt = 0;
  }

  /**
   * Disarm the bounded recovery cycle once the map reaches `idle` with no new
   * basemap source or asset errors recorded during settlement.
   */
  private watchRecoveryIdle(map: maplibregl.Map): void {
    this.clearTileRecoveryIdleListener();
    const onIdle = () => {
      if (this.tileRecoveryIdleHandler !== onIdle) return;
      this.tileRecoveryIdleHandler = null;
      if (
        this.failedBasemapSources.size === 0 &&
        this.failedBasemapMetadataSources.size === 0 &&
        !this.basemapStyleAssetFailed &&
        this.basemapRecoveryRetryTimer === null
      ) {
        this.basemapRecoveryActive = false;
        this.basemapRecoveryAttempt = 0;
      }
    };
    this.tileRecoveryIdleHandler = onIdle;
    map.once?.("idle", onIdle);
  }

  /**
   * Capture the source IDs present in the basemap style at `style.load` time
   * (before plugins, previews, or synced user layers add their own sources),
   * avoiding per-error `getStyle()` serialization and plugin-source false
   * positives.
   */
  private captureBasemapSourceIds(): void {
    const styleSources = this.map?.getStyle?.()?.sources;
    if (!styleSources) {
      this.basemapSourceIds = null;
      return;
    }
    const ids = new Set<string>();
    for (const id of Object.keys(styleSources)) {
      if (!this.isUserSourceId(id)) ids.add(id);
    }
    this.basemapSourceIds = ids;
  }

  /**
   * Called from `style.load` once the active style finishes loading.
   * Captures the basemap's source IDs, clears pending style-URL recovery when
   * a real (non-fallback, non-placeholder) style loads, and keeps the bounded
   * recovery cycle alive through `idle` when this load came from reconnect
   * recovery so late TileJSON/tile/sprite failures can still schedule a retry.
   */
  protected markBasemapStyleLoaded(): boolean {
    if (this.usingOfflineBasemapFallback || this.awaitingDeferredMapboxStyle) return false;
    const recovered = this.awaitingRecoveredStyleLoad;
    const keepRecoveryActive = recovered && this.basemapRecoveryActive;
    const attempt = this.basemapRecoveryAttempt;
    this.clearBasemapRecoveryState();
    this.captureBasemapSourceIds();
    if (keepRecoveryActive && this.map) {
      this.basemapRecoveryActive = true;
      this.basemapRecoveryAttempt = attempt;
      this.watchRecoveryIdle(this.map);
    }
    return recovered;
  }

  /**
   * Arm the bounded retry cycle when a remote basemap fails while the browser
   * already reports being online (e.g. transient 5xx, DNS blip, or an OS
   * reconnect where `navigator.onLine` never transitioned through `false`).
   * While offline, leaves retries disarmed until the `online` event fires.
   */
  private armOnlineTransientRetry(): void {
    if (!this.basemapRecoveryActive && isBrowserOnline()) {
      this.basemapRecoveryActive = true;
      this.basemapRecoveryAttempt = 1;
    }
  }

  /**
   * Swap to a local blank style when a remote basemap style JSON fails to load
   * (e.g. while offline), so `style.load` still fires and local project layers
   * render immediately. Preserves `this.basemapStyleUrl` for automatic recovery
   * once connectivity returns.
   */
  protected applyOfflineBasemapFallback(failedUrl: string): void {
    const map = this.map;
    if (!map || this.activeCrs) return;
    this.pendingBasemapRecoveryUrl = failedUrl;
    this.usingOfflineBasemapFallback = true;
    this.awaitingRecoveredStyleLoad = false;
    this.beginStyleSwap();
    const fallback = createBlankMapStyle();
    const bgLayer = fallback.layers.find((layer) => layer.id === BLANK_BACKGROUND_LAYER_ID);
    if (bgLayer && bgLayer.type === "background") {
      bgLayer.paint = { ...bgLayer.paint, "background-color": defaultBlankBackgroundColor() };
    }
    map.setStyle(fallback, { diff: false });
    this.armOnlineTransientRetry();
    this.scheduleBasemapRecoveryRetry();
  }

  /**
   * If we are in an active post-`online` recovery cycle and still have attempts
   * left, schedule a bounded backoff retry (handles OS reconnects where `online`
   * fires slightly before DNS/routing is ready).
   */
  private scheduleBasemapRecoveryRetry(): void {
    if (!this.basemapRecoveryActive || !isBrowserOnline()) return;
    // Keep an already-armed timer for the current attempt so bursts of failing
    // tile requests cannot starve the backoff timer by continually resetting it.
    if (this.basemapRecoveryRetryTimer !== null) return;
    const delayIndex = this.basemapRecoveryAttempt - 1;
    if (delayIndex < 0 || delayIndex >= BASEMAP_RECOVERY_RETRY_DELAYS_MS.length) {
      this.basemapRecoveryActive = false;
      return;
    }
    const delay = BASEMAP_RECOVERY_RETRY_DELAYS_MS[delayIndex];
    this.basemapRecoveryRetryTimer = setTimeout(() => {
      this.basemapRecoveryRetryTimer = null;
      if (!this.map || !isBrowserOnline()) return;
      this.recoverBasemapAfterReconnect();
    }, delay);
  }

  /** Whether `sourceId` belongs to a synced user layer rather than the basemap. */
  private isUserSourceId(id: string): boolean {
    for (const layer of this.syncedLayers) {
      if (this.getLayerSourceIds(layer).includes(id)) return true;
    }
    return false;
  }

  /** Whether `sourceId` belongs to the active basemap style. */
  private isBasemapSourceId(id: string): boolean {
    if (this.basemapSourceIds !== null) {
      return this.basemapSourceIds.has(id) && !this.isUserSourceId(id);
    }
    if (this.isUserSourceId(id)) return false;
    const styleSources = this.map?.getStyle?.()?.sources;
    return Boolean(styleSources && Object.prototype.hasOwnProperty.call(styleSources, id));
  }

  /** Whether a post-`styleReady` non-source error can be attributed to the basemap style's remote assets. */
  private isBasemapStyleAssetError(error: unknown): boolean {
    const style = this.map?.getStyle?.();
    const origins = basemapAssetOrigins(style, this.basemapStyleUrl);
    if (origins.size === 0) return false;
    const errorUrl =
      error &&
      typeof error === "object" &&
      "url" in error &&
      typeof (error as { url?: unknown }).url === "string"
        ? (error as { url: string }).url
        : null;
    if (errorUrl !== null) {
      const origin = httpOrigin(errorUrl);
      return origin !== null && origins.has(origin);
    }
    // Browser fetch network rejections (e.g. offline sprite/glyph fetch) carry
    // no `.url`; only treat them as basemap asset failures when the active
    // style actually declares a remote sprite or glyphs URL.
    const hasRemoteSpriteOrGlyphs =
      httpOrigin(style?.glyphs) !== null ||
      (typeof style?.sprite === "string" && httpOrigin(style.sprite) !== null) ||
      (Array.isArray(style?.sprite) &&
        style.sprite.some((entry) => httpOrigin(entry?.url) !== null));
    return hasRemoteSpriteOrGlyphs && isNetworkTypeError(error);
  }

  /**
   * Handle MapLibre `error` events for offline resilience:
   * - Style-level failure before `styleReady` on a remote basemap URL: fall
   *   back to a local blank style so local project layers still render.
   * - Basemap source/tile or style-asset failure after `styleReady`: remember
   *   it so connectivity return reloads the missing basemap tiles/style.
   */
  protected handleBasemapMapError(event: maplibregl.ErrorEvent): void {
    if (!this.map || this.activeCrs || isAbortError(event.error)) return;
    const record = event as unknown as { sourceId?: unknown; tile?: unknown };
    const sourceId = typeof record.sourceId === "string" ? record.sourceId : null;
    const hasTile = record.tile !== undefined;

    if (!this.styleReady) {
      if (this.usingOfflineBasemapFallback || sourceId !== null || hasTile) return;
      const resolved = resolveMapStyle(this.basemapStyleUrl);
      if (isRemoteStyleDocumentUrl(resolved)) {
        this.applyOfflineBasemapFallback(this.basemapStyleUrl);
      }
      return;
    }

    if (this.usingOfflineBasemapFallback) return;

    if (sourceId !== null) {
      if (this.isBasemapSourceId(sourceId)) {
        if (hasTile) {
          this.failedBasemapSources.add(sourceId);
        } else {
          // A source error with no `tile` is a TileJSON/metadata fetch failure
          // (MapLibre 6 still flips `source._loaded = true` in its catch block).
          this.failedBasemapMetadataSources.add(sourceId);
        }
        if (this.basemapRecoveryActive) {
          this.scheduleBasemapRecoveryRetry();
        }
      }
      return;
    }

    if (!hasTile && this.isBasemapStyleAssetError(event.error)) {
      this.basemapStyleAssetFailed = true;
      if (this.basemapRecoveryActive) {
        this.scheduleBasemapRecoveryRetry();
      }
    }
  }

  /**
   * Re-attempt loading a failed remote basemap style or refresh basemap tile
   * sources whose requests failed while offline.
   */
  protected recoverBasemapAfterReconnect(): void {
    const map = this.map;
    if (!map || this.activeCrs) return;
    this.clearTileRecoveryIdleListener();

    if (
      this.pendingBasemapRecoveryUrl !== null &&
      this.pendingBasemapRecoveryUrl === this.basemapStyleUrl
    ) {
      this.basemapRecoveryActive = true;
      this.basemapRecoveryAttempt += 1;
      this.awaitingRecoveredStyleLoad = true;
      this.applyStyleToMap(this.basemapStyleUrl);
      return;
    }

    if (!this.isStyleReady() || this.usingOfflineBasemapFallback) return;
    if (
      this.failedBasemapSources.size === 0 &&
      this.failedBasemapMetadataSources.size === 0 &&
      !this.basemapStyleAssetFailed
    ) {
      return;
    }

    const failedTileSources = [...this.failedBasemapSources];
    const failedMetadataSources = [...this.failedBasemapMetadataSources];
    const assetFailed = this.basemapStyleAssetFailed;
    this.failedBasemapSources.clear();
    this.failedBasemapMetadataSources.clear();
    this.basemapStyleAssetFailed = false;

    const styleSources = map.getStyle?.()?.sources;
    const sourceExists = (id: string) =>
      styleSources
        ? Object.prototype.hasOwnProperty.call(styleSources, id)
        : Boolean(map.getSource(id));
    const liveMetadataFailures = failedMetadataSources.filter(sourceExists);
    const liveTileFailures = failedTileSources.filter(sourceExists);

    if (assetFailed || liveMetadataFailures.length > 0) {
      this.basemapRecoveryActive = true;
      this.basemapRecoveryAttempt += 1;
      this.awaitingRecoveredStyleLoad = true;
      this.applyStyleToMap(this.basemapStyleUrl);
      return;
    }

    if (liveTileFailures.length === 0) return;

    this.basemapRecoveryActive = true;
    this.basemapRecoveryAttempt += 1;
    this.watchRecoveryIdle(map);

    for (const id of liveTileFailures) {
      if (typeof map.refreshTiles !== "function") continue;
      try {
        map.refreshTiles(id);
      } catch {
        // Ignore sources without a tile manager (e.g. removed mid-recovery).
      }
    }
  }

  /** Wire map error and browser online/offline listeners for basemap recovery. */
  protected installBasemapRecoveryListeners(map: maplibregl.Map): void {
    this.removeBasemapRecoveryListeners();
    const onError = (event: maplibregl.ErrorEvent) => {
      this.handleBasemapMapError(event);
    };
    this.basemapMapErrorHandler = onError;
    map.on("error", onError);

    if (typeof window !== "undefined") {
      const onOnline = () => {
        this.cancelBasemapRecoveryTimer();
        this.basemapRecoveryAttempt = 0;
        this.recoverBasemapAfterReconnect();
      };
      const onOffline = () => {
        this.cancelBasemapRecoveryTimer();
        this.basemapRecoveryActive = false;
      };
      this.networkOnlineHandler = onOnline;
      this.networkOfflineHandler = onOffline;
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
  }

  /** Detach basemap error and browser online/offline listeners. */
  protected removeBasemapRecoveryListeners(): void {
    this.cancelBasemapRecoveryTimer();
    this.clearTileRecoveryIdleListener();
    if (this.basemapMapErrorHandler) {
      this.map?.off("error", this.basemapMapErrorHandler);
      this.basemapMapErrorHandler = null;
    }
    if (typeof window !== "undefined") {
      if (this.networkOnlineHandler) {
        window.removeEventListener("online", this.networkOnlineHandler);
        this.networkOnlineHandler = null;
      }
      if (this.networkOfflineHandler) {
        window.removeEventListener("offline", this.networkOfflineHandler);
        this.networkOfflineHandler = null;
      }
    }
  }

  /**
   * Cancels an in-flight Mapbox descriptor request, if any.
   *
   * An abort rejects the fetch with an `AbortError`, but that rejection always
   * lands on a superseded generation (this is only called after bumping it, or
   * from `destroy`, which nulls the map), so the handlers above return before
   * reaching the warning — no aborted request is ever reported as a failure.
   */
  protected abortPendingMapboxStyle(): void {
    this.pendingMapboxStyleAbort?.abort();
    this.pendingMapboxStyleAbort = null;
  }

  /**
   * Install the bounds and transform constraint for the map as it is drawn now.
   * They are Web Mercator math, so a map in another CRS keeps MapLibre's own
   * constraint, which knows the CRS's edge. Keyed on the CRS actually applied,
   * not the preference, so a CRS still resolving (or one that failed) leaves
   * the default map constrained as usual.
   *
   * Args:
   *   minZoom: The effective minimum zoom.
   *   maxZoom: The effective maximum zoom.
   */
  protected applyViewConstraints(minZoom: number, maxZoom: number): void {
    if (!this.map) return;
    if (this.activeCrs) {
      this.map.setMaxBounds(null);
      this.map.setTransformConstrain(null);
      return;
    }
    this.map.setMaxBounds(mapBoundsForPreferences(this.mapPreferences));
    this.map.setTransformConstrain(
      createMapTransformConstraint(this.mapPreferences, this.map, minZoom, maxZoom),
    );
  }

  /**
   * Whether a layer's extent lies wholly off the tile grid of the custom CRS
   * the map is drawn in, so Zoom to layer has nowhere to go (#3516). False on
   * the default map, or when the extent is unknown.
   */
  isLayerOutsideMapCrs(layer: GeoLibreLayer): boolean {
    const crs = this.activeCrs;
    const converter = this.activeCrsConverter;
    if (!crs || !converter) return false;
    // A tileset with an on-grid center is framed by it (fitLayer); otherwise
    // by its bounds, when it has any.
    const center = layer.type === "3d-tiles" ? tilesetCenter(layer) : null;
    if (center && !this.isExtentOutsideMapCrs([center[0], center[1], center[0], center[1]])) {
      return false;
    }
    const bounds = this.resolveLayerBounds(layer);
    return bounds ? this.isExtentOutsideMapCrs(bounds) : center !== null;
  }

  /** Whether `bounds` lies wholly off the active custom CRS's tile grid. */
  protected isExtentOutsideMapCrs(bounds: [number, number, number, number]): boolean {
    const crs = this.activeCrs;
    const converter = this.activeCrsConverter;
    if (!crs || !converter) return false;
    return placeExtentInMapCrs(bounds, converter, crs.tileMatrixSet)?.kind === "outside";
  }

  /**
   * Frame `bounds` on a map in a custom CRS when it does not lie wholly on the
   * CRS's tile grid.
   *
   * Returns:
   *   null to let the ordinary fit run (the default map, or an extent on the
   *   grid); false, without moving, for an extent wholly off the grid; true
   *   after flying to the part of the extent that is on the grid.
   */
  protected fitInMapCrs(
    bounds: [number, number, number, number],
    minRenderZoom: number | null,
    options: {
      padding?: number;
      duration?: number;
      animate?: boolean;
      maxZoom?: number;
      pitch?: number;
      /** Passed on to the camera move, as MapLibre's own fitBounds does. */
      eventData?: unknown;
    } = {},
  ): boolean | null {
    const map = this.map;
    const crs = this.activeCrs;
    const converter = this.activeCrsConverter;
    if (!map || !crs || !converter) return null;
    const placement = placeExtentInMapCrs(bounds, converter, crs.tileMatrixSet);
    if (!placement || placement.kind === "inside") return null;
    if (placement.kind === "outside") return false;
    // From here the extent straddles the grid edge, so an ordinary fit would
    // be clamped: when no camera can be worked out, stay put instead.
    const viewport = this.getViewportSize();
    if (!viewport) return false;
    const camera = cameraForMapCrsBox(
      placement.box,
      converter,
      crs.tileMatrixSet,
      viewport,
      options.padding ?? FIT_BOUNDS_PADDING,
    );
    if (!camera) return false;
    const zoom = Math.min(
      Math.max(camera.zoom, minRenderZoom ?? 0),
      typeof map.getMaxZoom === "function" ? map.getMaxZoom() : 24,
      options.maxZoom ?? Infinity,
    );
    map.flyTo(
      {
        center: camera.center,
        zoom,
        bearing: 0,
        ...(options.pitch === undefined ? {} : { pitch: options.pitch }),
        duration: options.duration ?? 800,
        ...(options.animate === undefined ? {} : { animate: options.animate }),
      },
      options.eventData as Parameters<maplibregl.Map["flyTo"]>[1],
    );
    return true;
  }

  /**
   * A layer's extent: its own features or advertised bounds first, then its
   * live source's bounds (TileJSON), then, for a vector-tile layer with none of
   * those (a bare `{z}/{x}/{y}` template), the extent of the features loaded so
   * far.
   */
  protected resolveLayerBounds(layer: GeoLibreLayer): [number, number, number, number] | null {
    return (
      getLayerBounds(layer) ??
      getLayerMetadataBounds(layer) ??
      this.getLayerSourceBounds(layer) ??
      loadedVectorTileFeatureBounds(this.map, layer, this.getLayerSourceIds(layer))
    );
  }

  /**
   * The map viewport in CSS pixels, or null when the canvas has not been laid
   * out yet (a fresh or detached container reports zero) and any size-derived
   * calculation would be nonsense.
   */
  protected getViewportSize(): { width: number; height: number } | null {
    const canvas = typeof this.map?.getCanvas === "function" ? this.map.getCanvas() : undefined;
    const width = canvas?.clientWidth ?? 0;
    const height = canvas?.clientHeight ?? 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  fitBounds(bounds: [number, number, number, number], options?: FitBoundsOptions): void {
    if (!this.map) return;
    if (bounds.some((value) => !Number.isFinite(value))) return;
    // A plugin's own fit (the PMTiles header bounds, #3516) comes through here
    // rather than fitLayer: keep it on the custom CRS's grid too.
    if (this.fitInMapCrs(bounds, null, options) !== null) return;
    // A degenerate point-sized box cannot be fit; fly to the point instead.
    if (bounds[0] === bounds[2] && bounds[1] === bounds[3]) {
      const pointZoom = Math.max(this.map.getZoom(), 14);
      const zoom =
        options?.maxZoom !== undefined ? Math.min(pointZoom, options.maxZoom) : pointZoom;
      this.map.flyTo({
        center: [bounds[0], bounds[1]],
        zoom,
        duration: 800,
        ...(options?.pitch === undefined ? {} : { pitch: options.pitch }),
      });
      return;
    }
    // An extent wider than the hemisphere a globe can show has no camera that
    // contains it, and MapLibre's globe fit answers one of those by zooming *in*,
    // leaving the data behind the horizon. Cap those at the flat-map zoom so they
    // settle on a whole-globe view instead; narrower fits are untouched.
    const padding = options?.padding ?? FIT_BOUNDS_PADDING;
    const maxZoom = globeSafeMaxZoom(bounds, this.getViewportSize(), padding, options?.maxZoom);
    this.map.fitBounds(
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

  /** Current map projection, normalized to the two values we persist. */
  readProjection(): MapProjection {
    // A custom CRS is flat, like Mercator; it is persisted as `mapCrs`.
    if (this.activeCrs) return "mercator";
    return this.map?.getProjection()?.type === "mercator" ? "mercator" : "globe";
  }

  /**
   * Move the map into the CRS `preferences.map.mapCrs` names, or back to the
   * default map, when that preference changed.
   *
   * Resolving an EPSG code loads the EPSG tables and proj4, so it is
   * asynchronous; a generation counter drops a result the user has already
   * superseded. Entering or leaving a CRS re-applies the style (see
   * applyStyleToMap), which rebuilds every layer in the new grid.
   *
   * Args:
   *   frame: Fit the view to the CRS's area when the current center lies
   *     outside it. Off for the CRS a map is created in, which keeps the
   *     project's saved view.
   */
  protected syncMapCrs(frame: boolean): void {
    const map = this.map;
    if (!map) return;
    const desired = normalizeMapCrs(this.mapPreferences.mapCrs);
    if (desired === this.desiredCrsId || (desired !== undefined && desired === this.failedCrsId)) {
      return;
    }
    this.failedCrsId = undefined;
    this.desiredCrsId = desired;
    this.storeViewSinceCrsChange = false;
    const generation = ++this.crsGeneration;
    if (desired === undefined) {
      this.showDefaultMap(frame);
      return;
    }
    // If the user started switching to another CRS and returned to the
    // already-active CRS before the other CRS resolved, incrementing
    // `crsGeneration` above already cancelled the pending switch; avoid
    // redundantly replacing the live style.
    if (this.activeCrs?.id === desired) {
      return;
    }
    const current = () => this.map === map && this.crsGeneration === generation;
    // A CRS that cannot be drawn leaves the default map, with its projection,
    // rather than the blank style or the previous CRS.
    const fallBack = () => {
      requestInitialMapCrsFrame(false);
      this.initialCrsFrame = false;
      this.failedCrsId = desired;
      this.desiredCrsId = undefined;
      this.showDefaultMap(false);
      this.enforceProjection();
    };
    void resolveMapCrs(desired)
      .then(async (crs) => {
        if (!current()) return;
        if (!crs) {
          console.warn(`Map CRS "${desired}" could not be resolved; drawing the default map.`);
          fallBack();
          return;
        }
        const converter = await registerMapCrs(crs);
        if (current()) this.applyMapCrs(crs, frame, converter);
      })
      .catch((error: unknown) => {
        if (!current()) return;
        console.warn(`Failed to switch the map to CRS "${desired}".`, error);
        fallBack();
      });
  }

  /** Leave a custom CRS, or replace the blank style a CRS map was created with. */
  private showDefaultMap(frame: boolean): void {
    if (this.activeCrs) {
      this.applyMapCrs(null, frame);
    } else if (this.crsStyleDeferred) {
      this.crsStyleDeferred = false;
      this.applyStyleToMap(this.basemapStyleUrl);
    }
  }

  /**
   * Draw the map in `crs` (or the default map for `null`) from a fresh style.
   *
   * Zoom levels of different grids are different scales, so a switch frames
   * the area the new map shows: a preset's own box, or an EPSG CRS's whole tile
   * grid, on the way in, and on the way out the box of the CRS being left (Web
   * Mercator stops at ±85°). Skipped when the store set a view meanwhile (a
   * project opening with its saved view).
   */
  private applyMapCrs(
    crs: ResolvedMapCrs | null,
    frame: boolean,
    converter: MapCrsConverter | null = null,
  ): void {
    const map = this.map;
    if (!map) return;
    const previous = this.activeCrs;
    this.activeCrs = crs;
    this.activeCrsConverter = crs ? converter : null;
    this.crsStyleDeferred = false;
    setActiveMapCrs(map, crs);
    const requestedMinZoom = clampNumber(this.mapPreferences.minZoom, 0, 24);
    const minZoom = effectiveMinZoomForPreferences(this.mapPreferences, map, requestedMinZoom);
    this.applyViewConstraints(
      minZoom,
      Math.max(minZoom, clampNumber(this.mapPreferences.maxZoom, 0, 24)),
    );
    // The globe toggle has nothing to switch to in a custom CRS.
    if (crs) this.removeGlobeControl();
    else this.addGlobeControl();
    this.applyStyleToMap(this.basemapStyleUrl);
    this.scaleControl?.refresh();
    if (!frame) return;
    let frameView: (() => void) | undefined;
    const box = crs ? crs.bounds : previous?.bounds;
    if (box) {
      const maxLat = crs ? 90 : 85;
      frameView = () =>
        map.fitBounds(
          [
            [box[0], Math.max(box[1], -maxLat)],
            [box[2], Math.min(box[3], maxLat)],
          ],
          { padding: FIT_BOUNDS_PADDING, animate: false },
        );
    } else if (crs?.gridCenter) {
      const center = crs.gridCenter;
      // Zoom 0 draws the grid's square 512 px wide; fit it to the canvas.
      frameView = () => {
        const canvas = map.getCanvas();
        const side = Math.max(1, Math.min(canvas.clientWidth, canvas.clientHeight));
        map.jumpTo({ center, zoom: Math.max(0, Math.log2(side / 512)), bearing: 0, pitch: 0 });
      };
    }
    if (!frameView) {
      this.initialCrsFrame = false;
      requestInitialMapCrsFrame(false);
      return;
    }
    const run = frameView;
    // After the style has set the projection: before it, the view would be
    // fitted in the outgoing one.
    map.once("style.load", () => {
      if (this.map !== map || this.activeCrs !== crs) return;
      const keepView = this.storeViewSinceCrsChange && !this.initialCrsFrame;
      this.initialCrsFrame = false;
      if (keepView) return;
      requestInitialMapCrsFrame(false);
      run();
    });
  }

  protected enforceProjection(): void {
    if (!this.map) return;
    if (this.desiredCrsId !== undefined) {
      // The CRS style carries its projection; this only reverts a stray
      // setProjection (a plugin, a script). Nothing to do while it resolves.
      const code = this.activeCrs?.code;
      if (!code || this.map.getProjection()?.type === code) return;
      try {
        this.map.setProjection({ type: code });
      } catch {
        this.map.once("idle", () => this.enforceProjection());
      }
      return;
    }
    const desired = this.mapPreferences.projection ?? DEFAULT_PROJECTION.type;
    try {
      if (this.map.getProjection()?.type === desired) return;
      this.map.setProjection({ type: desired });
      notifyMapDisplayCrsChange();
    } catch {
      this.map.once("idle", () => this.enforceProjection());
    }
  }
}

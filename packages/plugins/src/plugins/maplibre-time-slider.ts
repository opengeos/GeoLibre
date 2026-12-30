import {
  TIME_SLIDER_SOURCE_KIND as STORE_LAYER_SOURCE_KIND,
  getLayerTimeBinding,
  rehydrateTimeSliderSources as rehydrateSources,
  provideTimeSliderRuntime,
  syncTimelineControl,
  getTimelineRangeSnapshot,
  hasTimelineRangeOverride,
  resetTimelineRangeOverride,
} from "../time-slider-state";
export {
  TIME_SLIDER_SOURCE_KIND,
  getLayerTimeBinding,
  isTimeSliderIdle,
  registerTimeSliderSourceRehydrator,
  type TimeSliderSourceRehydrator,
} from "../time-slider-state";
import { TIME_SLIDER_PLUGIN_ID } from "../plugin-ids";
export { TIME_SLIDER_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { createPluginTranslator } from "../plugin-i18n";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { Feature, FeatureCollection } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";
import {
  resolveUrl,
  TimeSliderControl,
  type SourceSpec,
  type TimeSliderConfig,
  type TimeSliderOptions,
} from "maplibre-gl-time-slider";
import type { GeoLibreAppAPI, GeoLibreMapControlPosition, GeoLibrePlugin } from "../types";
import { getControlMap, isCesiumHost } from "./style-map";
import {
  buildTimeFilter,
  pickGranularity,
  type TimeBinding,
  type TimeGranularity,
} from "./time-slider-binding";
import {
  getTemporalLayerAdapter,
  isSelectorTimeBinding,
  nearestTimeIndex,
  offerGranularity,
  resolveSelectorDisplayUnits,
  subscribeTemporalLayers,
  TIME_GRANULARITIES,
  toEpochMsAxis,
  type SelectorTimeBinding,
  type TemporalLayerAdapter,
} from "./temporal-layers";
import { usesMosaicManifest } from "./time-slider-source-url";
import {
  isTileVectorLayer,
  sampleTileFeatureRecords,
  type TileSampleMap,
} from "./time-slider-tile-sample";
import {
  buildTimeRangeFilter,
  chooseHistogramBinCount,
  clampTimeWindow,
  collectTemporalHistogram,
  extractBoundTimestamps,
  isTimeSpanVisibleAtInstant,
  isTimeSpanVisibleInWindow,
  translateTimeWindow,
  type TimeHistogram,
  type TimeSpanSample,
  type TimeWindowRange,
} from "./time-slider-histogram";
import {
  createTimeSliderHistogramOverlay,
  findTimeSliderDockElement,
  type TimeSliderHistogramOverlay,
} from "./time-slider-histogram-overlay";

/**
 * Default configuration applied on first activation. No data sources are seeded:
 * the dock opens expanded (`collapsed: false`) with an empty timeline so the
 * user can add their own layers via the dock's "Add data" form. Seeding sample
 * sources was removed because the bundled examples cover different periods, so
 * the out-of-range ones flooded the console with 404 tile errors.
 *
 * The starting range matches the dock's default "Add data" example (the Landsat
 * annual COG, 1984-2013 yearly): COG is the form's default type, so its example
 * timeline is only applied when the user actively switches type. Aligning the
 * default here means the prefilled Landsat COG renders across its whole valid
 * range out of the box rather than against an unrelated span (which would
 * request tiles for years the data does not cover).
 */
export function buildDefaultOptions(): TimeSliderOptions {
  return {
    startDate: "1984-01-01",
    endDate: "2013-01-01",
    granularity: "year",
    granularities: ["year", "month", "day"],
    speed: 800,
    // Reaching the end should leave the map on the final frame. Apart from
    // being the less surprising default, this prevents a slow vector-tile
    // filter from finishing an old end-of-range render after the marker has
    // already wrapped to the beginning. A user can still enable looping, and
    // an explicitly saved `loop` value continues to round-trip unchanged.
    loop: false,
    collapsible: true,
    collapsed: false,
    // Match the in-app light/dark toggle rather than the system
    // `prefers-color-scheme`, which the dock's default `auto` theme follows and
    // which may differ from the in-app theme. startThemeSync keeps it in sync.
    theme: resolveDocumentTheme(),
    sources: [],
  };
}

/**
 * Reads the current GeoLibre theme from the `dark` class that the desktop app
 * toggles on the document element, so the time slider dock is forced to match
 * the in-app theme instead of the system `prefers-color-scheme`.
 *
 * @returns `"dark"` when the app is in dark mode, otherwise `"light"`.
 */
function resolveDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

// Observes the document element's `class` so the dock theme tracks the in-app
// light/dark toggle. A single module-level observer suffices: only one control
// is ever active at a time.
let themeObserver: MutationObserver | null = null;

/**
 * Forces the control's theme to the current in-app theme and keeps it in sync
 * with the light/dark toggle by observing the document element's `class`.
 *
 * @param control - The active time-slider control.
 */
function startThemeSync(control: TimeSliderControl): void {
  control.setTheme(resolveDocumentTheme());
  if (themeObserver || typeof MutationObserver === "undefined" || typeof document === "undefined") {
    return;
  }
  // The observer fires on any `class` mutation of <html>, so cache the last
  // applied theme and only call setTheme when the dark/light value flips. It
  // targets the module-level `timeSliderControl` (late-bound, like PrintControl)
  // so a rebuilt control still receives theme updates.
  let lastTheme = resolveDocumentTheme();
  themeObserver = new MutationObserver(() => {
    const next = resolveDocumentTheme();
    if (next === lastTheme) return;
    lastTheme = next;
    timeSliderControl?.setTheme(next);
  });
  themeObserver.observe(document.documentElement, {
    attributeFilter: ["class"],
  });
}

/**
 * Stops the document-theme observer started by {@link startThemeSync}.
 */
function stopThemeSync(): void {
  themeObserver?.disconnect();
  themeObserver = null;
}

// The control is a dock pinned to the bottom of the map, so its corner is fixed
// and the Plugins menu offers no Position submenu.
const TIME_SLIDER_POSITION: GeoLibreMapControlPosition = "bottom-left";
let timeSliderControl: TimeSliderControl | null = null;
// The host the control was activated on, so the source reconciliation can ask
// which renderer draws the map (see enforceEngineSupport).
let activeHost: GeoLibreAppAPI | null = null;
// Last known config, kept so deactivating/reactivating (or restoring a saved
// project) rebuilds the timeline and its layers exactly.
let savedConfig: TimeSliderConfig | null = null;
// Detaches the active control's store-sync listeners; set by attachStoreSync,
// cleared when invoked. Bound to a specific control so handlers cannot leak.
let detachStoreSync: (() => void) | null = null;

/** Stable id of this plugin, exported so the UI can activate/query it. */

/**
 * Returns the live {@link TimeSliderControl} instance while the plugin is
 * active, or null. Exposes the otherwise module-private singleton so features
 * such as the pixel time-series chart can read the configured raster sources and
 * the timeline range without going through the lossy serialized project state.
 *
 * @returns The active control, or null when the dock is not open.
 */
export function getActiveTimeSliderControl(): TimeSliderControl | null {
  return timeSliderControl;
}

/**
 * The active Time Slider control while it is still on the map. Unlike
 * {@link getActiveTimeSliderControl}, this is null in the window where the map
 * already removed the control (a renderer swap) but the plugin has not yet
 * deactivated, so the plugin timeline API never reports a dock that is gone.
 *
 * @returns The mounted control, or null.
 */
export function getMountedTimeSliderControl(): TimeSliderControl | null {
  return timeSliderControl && !configBeforeRemoval.has(timeSliderControl)
    ? timeSliderControl
    : null;
}

export const maplibreTimeSliderPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-time-slider"),

  // The dock only uses the style API both 2D engines share (raster tile and
  // GeoJSON sources, filters, paint), so it mounts on the Mapbox renderer too;
  // its store mirrors are plugin-owned there (`isMapboxPluginLayer`). COG and
  // mosaic sources render through maplibre-gl-raster, whose tile protocol only
  // registers with MapLibre, so those source types stay blank on Mapbox while
  // XYZ, WMS and GeoJSON sources animate as usual.

  // The dock's `collapsed` flag round-trips through getProjectState /
  // configToOptions, so the restored config decides whether it opens. Without
  // this the host's restore-time collapse sweep hid the dock entirely (its
  // collapsed style is `display: none`) even for a project saved expanded.

  activate: (app: GeoLibreAppAPI) => {
    if (timeSliderControl) return;
    activeHost = app;
    const control = rememberConfigOnRemove(
      savedConfig ? controlFromConfig(savedConfig) : new TimeSliderControl(buildDefaultOptions()),
    );
    timeSliderControl = control;
    attachStoreSync(control);

    const added = app.addMapControl(control, TIME_SLIDER_POSITION);
    if (!added) {
      detachStoreSync?.();
      activeHost = null;
      timeSliderControl = null;
      syncTimelineControl();
      return false;
    }
    mountHistogramOverlay(control);
    // Announce the dock only once it and its overlay are mounted, so a failed
    // mount never reaches plugin listeners (which could start playback on it).
    syncTimelineControl();
    // Layers (especially the async COG) only exist a tick after the control is
    // added, so reconcile the store once they have been created. Capture the
    // control locally so a later reassignment cannot redirect this callback.
    setTimeout(() => syncStoreLayers(control), 0);
  },
  deactivate: (app: GeoLibreAppAPI) => {
    activeHost = null;
    clearAllCesiumGeoJsonRetryTimers();
    if (!timeSliderControl) return;
    savedConfig =
      configBeforeRemoval.get(timeSliderControl) ??
      withoutTimelineRangeOverride(timeSliderControl, timeSliderControl.getConfig());
    detachStoreSync?.();
    app.removeMapControl(timeSliderControl);
    timeSliderControl = null;
    syncTimelineControl();
    removeAllTimeSliderStoreLayers();
  },
  getProjectState: () => {
    // A control its map already removed reports no sources; use its snapshot.
    const config =
      (timeSliderControl && configBeforeRemoval.get(timeSliderControl)) ??
      (timeSliderControl
        ? withoutTimelineRangeOverride(timeSliderControl, timeSliderControl.getConfig())
        : null) ??
      savedConfig;
    // Restore original `type: "cog"` on GPU/WASM COGs that the library
    // internally rewrote to `type: "mosaic"`, so a saved project keeps the
    // authored COG kind across renderer swaps even for extensionless URLs.
    const serializable = config
      ? {
          ...config,
          sources: config.sources.map((source) =>
            isAuthoredCog(source) ? { ...source, type: "cog" } : source,
          ),
        }
      : undefined;
    // getConfig() includes optional keys (e.g. dateFormat/beforeId) with
    // `undefined` values. The host drops plugin settings that are not strictly
    // JSON-compatible, and `undefined` fails that check, so round-trip through
    // JSON to strip those keys before persisting.
    return serializable
      ? (JSON.parse(JSON.stringify(serializable)) as TimeSliderConfig)
      : undefined;
  },
  applyProjectState: (app, state, options) => {
    const nextConfig = normalizeConfig(state);
    if (!nextConfig) {
      // A reset/new project (or an invalid value) clears the cached config so
      // the next activation rebuilds the default empty timeline. If a control is
      // still live (e.g. an invalid settings entry arrives while the plugin
      // stays active across a project switch), tear it down and rebuild so the
      // previous project's timeline cannot linger on screen.
      savedConfig = null;
      if (timeSliderControl) {
        detachStoreSync?.();
        app.removeMapControl(timeSliderControl);
        timeSliderControl = null;
        syncTimelineControl();
        clearAllCesiumGeoJsonRetryTimers();
        removeAllTimeSliderStoreLayers();
        return maplibreTimeSliderPlugin.activate(app) !== false;
      }
      return false;
    }

    savedConfig = nextConfig;
    if (!timeSliderControl) return true;

    // setConfig replaces the sources in place without firing
    // sourceadd/sourceremove, so reconcile the store via the setTimeout below
    // once the new layers exist. Capture the control so a later reassignment
    // cannot redirect this callback.
    const control = timeSliderControl;
    // A control its map already removed reports the snapshot instead of its
    // (now empty) live state; keep that snapshot in step with what was applied.
    if (configBeforeRemoval.has(control)) configBeforeRemoval.set(control, nextConfig);
    if (options?.styleReloaded) {
      // Only the sources have to be added again. The timeline keeps its live
      // range, which a plugin may have overridden, and the selected window.
      const playing = control.getState().isPlaying;
      control.setConfig({ ...control.getConfig(), sources: nextConfig.sources });
      // setConfig pauses, and a listener it calls may have closed the slider.
      if (playing && timeSliderControl === control) control.play();
    } else {
      activeTimeWindow = null;
      resetTimelineRangeOverride();
      control.setConfig(nextConfig);
    }
    refreshHistogramOverlay(control);
    setTimeout(() => syncStoreLayers(control), 0);
    return true;
  },
};

// Marks source specs that were originally authored as `type: "cog"` before
// maplibre-gl-time-slider rewrites GPU/WASM COGs to `type: "mosaic"` inside
// MosaicAdapter. Symbol properties survive object spread (`{ ...spec }`) in
// the library's adapter and `getSources()` while staying invisible to JSON
// serialization.
const AUTHORED_COG_SYMBOL = Symbol("geolibre:authored-cog");

function isAuthoredCog(spec: unknown): boolean {
  return Boolean(
    spec &&
    typeof spec === "object" &&
    (spec as Record<PropertyKey, unknown>)[AUTHORED_COG_SYMBOL] === true,
  );
}

function tagAuthoredCog(spec: SourceSpec): SourceSpec {
  if (spec.type === "cog" || isAuthoredCog(spec)) {
    return {
      ...spec,
      [AUTHORED_COG_SYMBOL]: true,
    } as unknown as SourceSpec;
  }
  return { ...spec };
}

// The config each control held when its map took it down. The library's
// `getSources()` reads its live adapters, which `onRemove` destroys, so a
// control removed by the map itself (a renderer swap tears the whole map down
// before the plugin manager deactivates the plugin) would otherwise report no
// sources at all and the user's stack would not survive the swap.
const configBeforeRemoval = new WeakMap<TimeSliderControl, TimeSliderConfig>();

/**
 * Instruments a control before it is added to the map:
 * - snapshots its config as `onRemove` begins so renderer swaps keep sources,
 * - preserves the original `type: "cog"` marker across `addSource`/`setConfig`
 *   before the library converts GPU/WASM COGs into `mosaic` adapters,
 * - forwards explicit dock display edits (`visible`/`opacity`) to the GeoLibre
 *   store on Cesium so hiding or fading a layer in the dock updates the globe.
 *
 * @param control - A control about to be added to the map.
 * @returns The same control.
 */
function withoutTimelineRangeOverride(
  control: TimeSliderControl,
  config: TimeSliderConfig,
): TimeSliderConfig {
  const snapshot = getTimelineRangeSnapshot(control);
  if (!snapshot) return config;
  return {
    ...config,
    startDate: snapshot.start,
    endDate: snapshot.end,
    interval: snapshot.interval ?? config.interval,
    granularity: snapshot.granularity,
    granularities: [...snapshot.granularities],
    dates: snapshot.dates ? [...snapshot.dates] : undefined,
    datesUrl: snapshot.datesUrl,
  };
}

function rememberConfigOnRemove(control: TimeSliderControl): TimeSliderControl {
  const onRemove = control.onRemove.bind(control);
  control.onRemove = (...args: Parameters<TimeSliderControl["onRemove"]>) => {
    configBeforeRemoval.set(control, withoutTimelineRangeOverride(control, control.getConfig()));
    onRemove(...args);
    // Release plugin timeline listeners from a control the map took down.
    syncTimelineControl();
  };
  const origAddSource = control.addSource.bind(control);
  control.addSource = (spec: SourceSpec) => origAddSource(tagAuthoredCog(spec));
  const origSetConfig = control.setConfig.bind(control);
  control.setConfig = (config: TimeSliderConfig) =>
    origSetConfig({
      ...config,
      sources: config.sources.map((source) => tagAuthoredCog(source)),
    });
  const origSetSourceProperty = control.setSourceProperty.bind(control);
  control.setSourceProperty = (id: string, patch: Partial<SourceSpec>) => {
    origSetSourceProperty(id, patch);
    if (forwardingDisplayToControl || timeSliderControl !== control || !isCesiumHost(activeHost)) {
      return;
    }
    const storePatch: Partial<GeoLibreLayer> = {};
    if (typeof patch.visible === "boolean") {
      storePatch.visible = patch.visible;
    }
    if (typeof patch.opacity === "number" && Number.isFinite(patch.opacity)) {
      storePatch.opacity = Math.min(1, Math.max(0, patch.opacity));
    }
    if (Object.keys(storePatch).length === 0) return;
    const store = useAppStore.getState();
    const existing = store.layers.find(
      (layer) => layer.id === id && layer.metadata.sourceKind === STORE_LAYER_SOURCE_KIND,
    );
    if (!existing) return;
    const nextOpacity = storePatch.opacity ?? existing.opacity ?? 1;
    const nextVisible = storePatch.visible ?? existing.visible !== false;
    if (existing.opacity === nextOpacity && (existing.visible !== false) === nextVisible) {
      return;
    }
    lastDisplay.set(id, { opacity: nextOpacity, visible: nextVisible });
    store.updateLayer(id, storePatch);
  };
  return control;
}

/**
 * Builds constructor options from a serialized config so a fresh control
 * restores the full timeline state and all of its sources.
 *
 * Exported so the restore contract can be asserted directly: every path that
 * rebuilds the control (activate from a saved project, and moving the dock)
 * goes through here, and a field missing from it is silently dropped rather
 * than failing a type check, since `TimeSliderOptions` keys are all optional.
 *
 * @param config - A config produced by `TimeSliderControl.getConfig()`.
 * @returns Options for a new `TimeSliderControl`.
 */
export function controlFromConfig(config: TimeSliderConfig): TimeSliderControl {
  const control = new TimeSliderControl(configToOptions(config));
  // `TimeSliderOptions` cannot express every `TimeSliderConfig` field: datesUrl
  // (the URL an ordinal date list was loaded from, which the dock echoes back
  // in its Dates box) has no option equivalent. setConfig does carry it and is
  // safe on a control that has not been added to a map yet: without a map it
  // creates no adapters and stashes the sources for onAdd instead, and every
  // view/container touch it makes is null-guarded. Replay it only when there is
  // something to recover, so the ordinary restore stays a single pass.
  if (config.datesUrl) {
    control.setConfig({
      ...config,
      sources: config.sources.map((source) => tagAuthoredCog(source)),
    });
  }
  return control;
}

export function configToOptions(config: TimeSliderConfig): TimeSliderOptions {
  return {
    startDate: config.startDate,
    endDate: config.endDate,
    // An ordinal timeline steps through this explicit list instead of the
    // start/end/interval range. Dropping it silently turned a restored project's
    // irregular date list back into a continuous range, so the slider stepped
    // over dates that have no data.
    dates: config.dates,
    interval: config.interval,
    granularity: config.granularity,
    granularities: config.granularities,
    initialDate: config.currentDate,
    speed: config.speed,
    loop: config.loop,
    autoPlay: config.autoPlay,
    theme: config.theme,
    dateFormat: config.dateFormat,
    collapsed: config.collapsed,
    beforeId: config.beforeId,
    // Copy each source so the rebuilt control cannot mutate the cached config,
    // and tag authored COGs so GPU/WASM rewrites retain their original kind.
    sources: config.sources.map((source) => tagAuthoredCog(source)),
    collapsible: true,
  };
}

/**
 * Returns true when a source URL-bearing field is safe to hand to the library:
 * absent/empty, a non-string (e.g. inline GeoJSON data objects), or a plain
 * http(s) URL. Other schemes (javascript:/data:/file:) are rejected.
 *
 * @param value - A candidate `url`/`tiles`/`data`/`baseUrl` value.
 * @returns Whether the value is safe.
 */
function isSafeSourceUrl(value: unknown): boolean {
  if (typeof value !== "string" || value === "") return true;
  return /^https?:\/\//i.test(value);
}

/**
 * Minimal validation of a restored project value before treating it as a
 * `TimeSliderConfig` (it arrives untyped from the saved project file).
 *
 * @param state - The raw value from the saved project.
 * @returns The config when it looks valid, otherwise null.
 */
function normalizeConfig(state: unknown): TimeSliderConfig | null {
  if (!state || typeof state !== "object") return null;
  const candidate = state as Partial<TimeSliderConfig>;
  if (
    typeof candidate.startDate !== "string" ||
    // endDate is optional: an "open" range (defaulted to the current date) is
    // saved without it so reopening re-resolves the end to today. Reject only a
    // present, non-null value that is not a string (treat both an absent key and
    // an explicit null as the open-end sentinel).
    (candidate.endDate != null && typeof candidate.endDate !== "string") ||
    typeof candidate.granularity !== "string" ||
    (candidate.currentDate !== undefined && typeof candidate.currentDate !== "string") ||
    // An ordinal timeline's explicit date list. Optional (a continuous timeline
    // omits it), but when present it must be a list of date strings — it is fed
    // straight to the library as the steps the slider walks.
    (candidate.dates !== undefined &&
      (!Array.isArray(candidate.dates) ||
        (candidate.dates as unknown[]).some((date) => typeof date !== "string"))) ||
    // Display-only, but it is rendered into the dock's Dates box, so hold it to
    // the same http(s)-only rule as the source URLs.
    (candidate.datesUrl !== undefined &&
      (typeof candidate.datesUrl !== "string" || !isSafeSourceUrl(candidate.datesUrl))) ||
    !Array.isArray(candidate.sources) ||
    (candidate.sources as unknown[]).some((source) => {
      if (!source || typeof source !== "object") return true;
      const spec = source as {
        id?: unknown;
        url?: unknown;
        tiles?: unknown;
        data?: unknown;
        baseUrl?: unknown;
      };
      // Reject malformed ids and any URL-bearing field that is not a plain
      // http(s) URL. A crafted project file could otherwise smuggle a
      // javascript:/data:/file: URI that MapLibre would fetch, which matters
      // under the Tauri desktop target.
      return (
        typeof spec.id !== "string" ||
        !isSafeSourceUrl(spec.url) ||
        !isSafeSourceUrl(spec.tiles) ||
        !isSafeSourceUrl(spec.data) ||
        !isSafeSourceUrl(spec.baseUrl)
      );
    })
  ) {
    return null;
  }
  // Normalize an open end to `undefined` (never `null`) so the open-end sentinel
  // the library expects (`endDate?: string`) is honored even if a hand-edited
  // project carried `"endDate": null`, rather than leaking null past the cast.
  return {
    ...candidate,
    endDate: candidate.endDate ?? undefined,
    sources: rehydrateSources(candidate.sources as SourceSpec[]),
  } as TimeSliderConfig;
}

/**
 * Opens the Time Slider (activating its plugin when needed) and replaces its
 * timeline, for a plugin that hands it a dated stack.
 *
 * Unlike a project restore this takes a live config, so a source may carry a
 * resolver function; pair it with `registerTimeSliderSourceRehydrator` if
 * it should survive a saved project.
 *
 * @param app - The GeoLibre app API.
 * @param build - Derives the new config from the dock's current one (null when it has none).
 * @returns True when the timeline was applied.
 */
export async function applyTimeSliderConfig(
  app: GeoLibreAppAPI,
  build: (current: TimeSliderConfig | null) => TimeSliderConfig,
): Promise<boolean> {
  if (!timeSliderControl) {
    const activated = await app.activatePlugin?.(TIME_SLIDER_PLUGIN_ID);
    if (!activated || !timeSliderControl) return false;
  }
  const control = timeSliderControl;
  const next = build(withoutTimelineRangeOverride(control, control.getConfig()));
  savedConfig = next;
  if (configBeforeRemoval.has(control)) configBeforeRemoval.set(control, next);
  resetTimelineRangeOverride();
  control.setConfig(next);
  if (next.collapsed === false) control.expand?.();
  setTimeout(() => syncStoreLayers(control), 0);
  return true;
}

// Only sourceadd/sourceremove change the store's layer set. statechange also
// fires on every playback tick (goTo emits it), so subscribing it to a store
// reconcile would run at animation speed for no benefit on MapLibre/Mapbox;
// on Cesium, however, the control renders onto a recording facade so each
// date step must mirror the resolved raster tile template / GeoJSON filter
// into the store layer for CesiumLayerSync to draw.
function attachStoreSync(control: TimeSliderControl): void {
  const onSourceAdd = () => syncStoreLayers(control);
  const onSourceRemove = () => syncStoreLayers(control);
  control.on("sourceadd", onSourceAdd);
  control.on("sourceremove", onSourceRemove);
  // Force the dock theme to follow the in-app light/dark toggle for as long as
  // this control is attached.
  startThemeSync(control);
  const detachBindingSync = attachBindingSync(control);
  const detachDisplaySync = attachDisplaySync(control);
  const detachCesiumMirror = attachCesiumMirrorSync(control, activeHost);
  // Bind the detacher to this specific control and its own handler closures so
  // a second attach can never orphan the previous control's listeners.
  detachStoreSync = () => {
    control.off("sourceadd", onSourceAdd);
    control.off("sourceremove", onSourceRemove);
    unmountHistogramOverlay();
    detachCesiumMirror();
    detachBindingSync();
    detachDisplaySync();
    stopThemeSync();
    detachStoreSync = null;
  };
}

// ----- Opacity and visibility ------------------------------------------------
// The Layers panel and Style panel drive a mirrored layer the way they drive any
// other: they write `opacity`/`visible` to the store, and MapController pushes
// those onto the layer's `nativeLayerIds`. That only reaches a source the
// library renders as a real MapLibre layer — an XYZ/WMS source, or a COG on the
// `titiler` engine. A mosaic (and therefore a COG on the `gpu`/`wasm` engine,
// which the library renders through the same adapter) draws on a deck.gl overlay
// or through the WASM tiler's own source, so those writes land on a layer id
// that does not exist and the controls appear dead. Forwarding the store's
// values to the control instead reaches every source type, because each adapter
// implements `setOpacity`/`setVisible` against whatever it actually rendered.

/** Last opacity/visibility forwarded per source id, so an unrelated store write
 * (a rename, another layer's edit) does not re-push identical values. */
const lastDisplay = new Map<string, { opacity: number; visible: boolean }>();
/** Re-entrancy guard while store display edits are forwarded to the control. */
let forwardingDisplayToControl = false;

/**
 * Forwards the store's opacity and visibility for mirrored dock layers to the
 * control, which routes them to the adapter that owns the rendering.
 *
 * @param control - The active control.
 * @returns A detacher that stops the subscription.
 */
function attachDisplaySync(control: TimeSliderControl): () => void {
  const apply = (): void => {
    const ids = new Set<string>();
    for (const layer of useAppStore.getState().layers) {
      if (layer.metadata.sourceKind !== STORE_LAYER_SOURCE_KIND) continue;
      ids.add(layer.id);
      const opacity = typeof layer.opacity === "number" ? layer.opacity : 1;
      const visible = layer.visible !== false;
      const previous = lastDisplay.get(layer.id);
      if (previous && previous.opacity === opacity && previous.visible === visible) continue;
      lastDisplay.set(layer.id, { opacity, visible });
      // Skip the first pass for a layer whose values already match the spec it
      // was mirrored from, so restoring a project does not re-push what the
      // control just rendered.
      if (!previous) continue;
      forwardingDisplayToControl = true;
      try {
        control.setSourceProperty(layer.id, {
          opacity,
          visible,
        } as Partial<SourceSpec>);
      } finally {
        forwardingDisplayToControl = false;
      }
    }
    for (const id of [...lastDisplay.keys()]) {
      if (!ids.has(id)) lastDisplay.delete(id);
    }
  };
  apply();
  return useAppStore.subscribe(apply);
}

// ----- Bound GeoLibre layers ------------------------------------------------
// The Time Slider can drive vector layers added through GeoLibre's own Add Data
// menu: a "Bind to Time Slider" action stores a `timeBinding` on the layer's
// metadata, and while the dock is active the timeline's current date is turned
// into a MapLibre filter written to the layer's transient `timeFilter`. The
// layer's styling and opacity stay under the Layers panel's control; only the
// visible feature set narrows. See `time-slider-binding.ts`.

// Last range pushed to the control, so an unrelated store change does not
// re-snap the marker by calling setRange again with identical bounds.
let lastBoundRangeKey: string | null = null;
// The control's range from just before the first binding overrode it, restored
// when the last binding is removed so any pre-existing temporal sources keep
// their own range across a bind/unbind cycle.
let preBindingRange: {
  start: string;
  // undefined when the captured range had an "open" end (auto, defaulting to
  // today); restored as-is so setRange re-opens it instead of pinning the saved
  // value (setRange treats a null/undefined end as open).
  end: string | undefined;
  granularity: TimeBinding["granularity"];
  granularities: TimeGranularity[];
} | null = null;
// Guards our own timeFilter writes from re-entering the store subscription.
let applyingBoundFilters = false;
// JSON of the last time filter pushed to each bound layer, so a playback tick
// that lands in the same window does not re-serialize the stored filter and
// re-write the store. Cleared when a layer is unbound or the dock detaches.
const appliedFilterKeys = new Map<string, string>();

// Changing a MapLibre filter invalidates the loaded vector-tile buckets and
// sends them back through the workers. At fast playback speeds a large bound
// layer can take longer to rebuild than one timeline step; sending every
// intermediate year then creates a worker backlog, so the map continues
// painting old cumulative frames after the marker has moved elsewhere. Keep a
// short leading/trailing throttle and retain only the newest requested date.
// The ordinary 800 ms default cadence remains completely unaffected.
const BOUND_FILTER_APPLY_INTERVAL_MS = 250;
let boundFilterApplyTimer: ReturnType<typeof setTimeout> | null = null;
let pendingBoundFilterControl: TimeSliderControl | null = null;

// Guards the store writes made by overlay-frame visibility toggling (mirrors
// `applyingBoundFilters`) so they do not re-trigger the store subscription.
let applyingOverlayVisibility = false;

// Histogram & draggable time-window state (null = normal point-in-time or
// cumulative mode). Reset whenever the dock detaches or all temporal layers go.
const HISTOGRAM_TILE_SAMPLE_LIMIT = 2000;
const tr = createPluginTranslator(() => activeHost, TIME_SLIDER_PLUGIN_ID);
let activeTimeWindow: TimeWindowRange | null = null;
let lastSliderDateMs: number | null = null;
let syncingControlDateFromWindow = false;
let histogramOverlay: TimeSliderHistogramOverlay | null = null;
let detachHistogramLocale: (() => void) | null = null;
let detachHistogramMapIdle: (() => void) | null = null;
let mountingHistogramOverlay = false;

// Cache parsed timestamps per GeoJSON object reference and memoize the computed
// histogram across playback ticks and brush drags when neither the range, bin
// count, nor bound data changed.
const geojsonRefIds = new WeakMap<FeatureCollection, number>();
let nextGeojsonRefId = 1;
const parsedGeoJsonTimestamps = new WeakMap<FeatureCollection, Map<string, number[]>>();
let tileHistogramRevision = 0;
let cachedHistogram: { key: string; histogram: TimeHistogram } | null = null;

function getGeoJsonRefId(geojson: FeatureCollection | undefined): number {
  if (!geojson) return 0;
  let id = geojsonRefIds.get(geojson);
  if (id === undefined) {
    id = nextGeojsonRefId++;
    geojsonRefIds.set(geojson, id);
  }
  return id;
}

function getCachedGeoJsonTimestamps(geojson: FeatureCollection, property: string): number[] {
  let byProperty = parsedGeoJsonTimestamps.get(geojson);
  if (!byProperty) {
    byProperty = new Map();
    parsedGeoJsonTimestamps.set(geojson, byProperty);
  }
  let cached = byProperty.get(property);
  if (!cached) {
    const records = (geojson.features ?? []).map((feature) => feature?.properties);
    cached = extractBoundTimestamps(records, property);
    byProperty.set(property, cached);
  }
  return cached;
}

function getControlRangeMs(control: TimeSliderControl): {
  minMs: number;
  maxMs: number;
  currentMs: number;
  granularity: TimeGranularity;
} {
  const state = typeof control.getState === "function" ? control.getState() : undefined;
  const config = control.getConfig();
  const currentMs = state ? state.currentDate.getTime() : new Date(config.currentDate).getTime();
  const rawStart = state ? state.startDate.getTime() : new Date(config.startDate).getTime();
  const rawEnd = state
    ? state.endDate.getTime()
    : config.endDate
      ? new Date(config.endDate).getTime()
      : Date.now();
  const minMs = Number.isFinite(rawStart) ? rawStart : Number.isFinite(currentMs) ? currentMs : 0;
  const maxMs = Number.isFinite(rawEnd) ? rawEnd : minMs;
  return {
    minMs: Math.min(minMs, maxMs),
    maxMs: Math.max(minMs, maxMs),
    currentMs: Number.isFinite(currentMs) ? currentMs : minMs,
    granularity: state?.granularity ?? config.granularity ?? "day",
  };
}

function buildControlHistogram(control: TimeSliderControl): TimeHistogram {
  const { minMs, maxMs } = getControlRangeMs(control);
  const binCount = chooseHistogramBinCount(maxMs - minMs, histogramOverlay?.getTrackWidth());
  const layers = useAppStore.getState().layers;

  const keyParts: string[] = [`${minMs}|${maxMs}|${binCount}`];
  let hasTileBound = false;
  for (const layer of layers) {
    const binding = layer.metadata?.timeBinding as TimeBinding | undefined;
    if (binding && typeof binding.property === "string") {
      if (layer.geojson?.features) {
        keyParts.push(
          `g:${layer.id}:${binding.property}:${getGeoJsonRefId(layer.geojson)}:${layer.geojson.features.length}`,
        );
      } else if (isTileVectorLayer(layer)) {
        hasTileBound = true;
        keyParts.push(`t:${layer.id}:${binding.property}`);
      }
    }
    const span = layer.metadata?.timeSpan as
      | { begin: number | null; end: number | null }
      | undefined;
    if (span && typeof span.begin === "number") {
      const featureCount = layer.geojson?.features?.length ?? 0;
      keyParts.push(`s:${layer.id}:${span.begin}:${span.end ?? ""}:${featureCount}`);
    }
  }
  if (hasTileBound) keyParts.push(`tileRev:${tileHistogramRevision}`);
  const cacheKey = keyParts.join(";");
  if (cachedHistogram && cachedHistogram.key === cacheKey) {
    return cachedHistogram.histogram;
  }

  const map = hasTileBound
    ? ((control.getMap?.() ?? getControlMap(activeHost)) as TileSampleMap | null | undefined)
    : undefined;
  const timestampGroups: number[][] = [];
  const timeSpans: TimeSpanSample[] = [];

  for (const layer of layers) {
    const binding = layer.metadata?.timeBinding as TimeBinding | undefined;
    if (binding && typeof binding.property === "string") {
      if (layer.geojson?.features) {
        timestampGroups.push(getCachedGeoJsonTimestamps(layer.geojson, binding.property));
      } else if (isTileVectorLayer(layer)) {
        const records = sampleTileFeatureRecords(
          map ?? undefined,
          layer,
          HISTOGRAM_TILE_SAMPLE_LIMIT,
        );
        timestampGroups.push(extractBoundTimestamps(records, binding.property));
      }
    }
    const span = layer.metadata?.timeSpan as
      | { begin: number | null; end: number | null }
      | undefined;
    if (span && typeof span.begin === "number") {
      const featureCount = layer.geojson?.features?.length ?? 0;
      timeSpans.push({
        begin: span.begin,
        end: typeof span.end === "number" ? span.end : null,
        weight: featureCount > 0 ? featureCount : 1,
      });
    }
  }

  const histogram = collectTemporalHistogram({
    minMs,
    maxMs,
    binCount,
    timestampGroups,
    timeSpans,
  });
  if (hasTileBound) histogram.sampled = true;
  cachedHistogram = { key: cacheKey, histogram };
  return histogram;
}

function refreshHistogramOverlay(control: TimeSliderControl): void {
  const dock = findTimeSliderDockElement(control);
  if (!dock) return;
  if (!histogramOverlay || !histogramOverlay.isMountedOn(dock)) {
    if (!mountingHistogramOverlay && timeSliderControl === control) {
      mountHistogramOverlay(control);
    }
    return;
  }
  const { currentMs, granularity } = getControlRangeMs(control);
  histogramOverlay.update({
    histogram: buildControlHistogram(control),
    window: activeTimeWindow,
    currentDateMs: currentMs,
    granularity,
    locale: activeHost?.getLocale?.(),
  });
}

function setActiveTimeWindow(control: TimeSliderControl, nextWindow: TimeWindowRange | null): void {
  const { minMs, maxMs } = getControlRangeMs(control);
  if (nextWindow === null) {
    activeTimeWindow = null;
  } else {
    activeTimeWindow = clampTimeWindow(nextWindow, minMs, maxMs);
    if (activeTimeWindow && typeof control.goTo === "function") {
      syncingControlDateFromWindow = true;
      try {
        control.goTo(new Date(activeTimeWindow.startMs));
      } finally {
        syncingControlDateFromWindow = false;
      }
      const nextCurrentMs = new Date(control.getConfig().currentDate).getTime();
      if (Number.isFinite(nextCurrentMs)) lastSliderDateMs = nextCurrentMs;
    }
  }
  scheduleSelectorTimes(control);
  scheduleBoundFilters(control);
  applyTimeOverlayVisibility(control, getTimeOverlayFrames());
  refreshHistogramOverlay(control);
}

function unmountHistogramOverlay(): void {
  detachHistogramLocale?.();
  detachHistogramLocale = null;
  detachHistogramMapIdle?.();
  detachHistogramMapIdle = null;
  histogramOverlay?.destroy();
  histogramOverlay = null;
  cachedHistogram = null;
}

function mountHistogramOverlay(control: TimeSliderControl): void {
  if (mountingHistogramOverlay) return;
  mountingHistogramOverlay = true;
  try {
    unmountHistogramOverlay();
    const dock = findTimeSliderDockElement(control);
    if (!dock) return;
    const overlay = createTimeSliderHistogramOverlay({
      dock,
      tr,
      onWindowChange: (next) => setActiveTimeWindow(control, next),
      onTrackResize: () => refreshHistogramOverlay(control),
    });
    if (!overlay) return;
    histogramOverlay = overlay;
    detachHistogramLocale =
      activeHost?.onLocaleChange?.(() => {
        refreshHistogramOverlay(control);
      }) ?? null;

    const map = control.getMap?.() ?? getControlMap(activeHost);
    if (map && typeof map.on === "function" && typeof map.off === "function") {
      // Only re-sample tile-vector layers when new vector source data has
      // loaded since the previous refresh, rather than on every pan/zoom idle.
      let tileSourceDataDirty = true;
      const onSourceData = (event: { dataType?: string; isSourceLoaded?: boolean }) => {
        if (event?.dataType === "source" && event?.isSourceLoaded) {
          tileSourceDataDirty = true;
        }
      };
      const onMapIdle = () => {
        if (!tileSourceDataDirty) return;
        const hasTileBound = useAppStore.getState().layers.some((layer) => {
          const binding = layer.metadata?.timeBinding as TimeBinding | undefined;
          return Boolean(
            binding && typeof binding.property === "string" && isTileVectorLayer(layer),
          );
        });
        if (!hasTileBound) return;
        tileSourceDataDirty = false;
        tileHistogramRevision += 1;
        refreshHistogramOverlay(control);
      };
      map.on("sourcedata", onSourceData);
      map.on("idle", onMapIdle);
      detachHistogramMapIdle = () => {
        map.off("sourcedata", onSourceData);
        map.off("idle", onMapIdle);
      };
    }
    refreshHistogramOverlay(control);
  } finally {
    mountingHistogramOverlay = false;
  }
}

interface BoundLayer {
  id: string;
  binding: TimeBinding;
}

/**
 * A layer whose time is an internal dimension (a Zarr data cube's `time` axis,
 * or a plugin's own custom layer), driven through the temporal-adapter registry
 * instead of a MapLibre filter or a source swap. See `temporal-layers.ts`.
 */
interface SelectorLayer {
  id: string;
  binding: SelectorTimeBinding;
  adapter: TemporalLayerAdapter;
}

/**
 * The epoch-ms window of a KML `<TimeSpan>`/`<TimeStamp>` frame: a ground
 * overlay or a time-tagged placemark layer, keyed by `metadata.timeSpan`.
 */
interface TimeOverlayFrame {
  id: string;
  begin: number;
  end: number | null;
}

/** Collect the KML ground-overlay and placemark frames tagged with a time window. */
function getTimeOverlayFrames(): TimeOverlayFrame[] {
  const frames: TimeOverlayFrame[] = [];
  for (const layer of useAppStore.getState().layers) {
    const span = layer.metadata?.timeSpan as
      | { begin: number | null; end: number | null }
      | undefined;
    if (span && typeof span.begin === "number") {
      frames.push({
        id: layer.id,
        begin: span.begin,
        end: typeof span.end === "number" ? span.end : null,
      });
    }
  }
  return frames;
}

/**
 * Show only the KML frames whose `[begin, end)` window contains the control's
 * current date (or overlaps the active brushed time window); hide the rest.
 * Writes are guarded and diffed so scrubbing does not churn the store. A frame
 * with an open end (the last in a sequence) stays visible for any date at or
 * after its start.
 */
function applyTimeOverlayVisibility(control: TimeSliderControl, frames: TimeOverlayFrame[]): void {
  if (frames.length === 0) return;
  const now = new Date(control.getConfig().currentDate).getTime();
  const store = useAppStore.getState();
  applyingOverlayVisibility = true;
  try {
    for (const frame of frames) {
      const visible = activeTimeWindow
        ? isTimeSpanVisibleInWindow(frame, activeTimeWindow)
        : isTimeSpanVisibleAtInstant(frame, now);
      const layer = store.layers.find((item) => item.id === frame.id);
      // Compare against the layer's live visibility (not a cache) so the slider
      // both avoids redundant writes and re-asserts the date-driven frame after
      // a manual toggle from the Layers panel.
      if (layer && layer.visible !== visible) {
        store.setLayerVisibility(frame.id, visible);
      }
    }
  } finally {
    applyingOverlayVisibility = false;
  }
}

/**
 * Collect the store layers that carry a {@link TimeBinding} on their metadata.
 */
function getBoundLayers(): BoundLayer[] {
  const bound: BoundLayer[] = [];
  for (const layer of useAppStore.getState().layers) {
    const binding = layer.metadata?.timeBinding as TimeBinding | undefined;
    if (binding && typeof binding.property === "string") {
      bound.push({ id: layer.id, binding });
    }
  }
  return bound;
}

/**
 * Collect the store layers bound to their own internal time dimension **and**
 * currently backed by a live adapter. A binding whose adapter is not registered
 * (yet) is skipped rather than dropped: the registry subscription in
 * {@link attachBindingSync} reconciles again the moment one appears, which is
 * what lets a restored project's cube start tracking the timeline as soon as
 * its renderer finishes loading.
 */
function getSelectorLayers(): SelectorLayer[] {
  const selectors: SelectorLayer[] = [];
  for (const layer of useAppStore.getState().layers) {
    const binding = layer.metadata?.timeBinding;
    if (!isSelectorTimeBinding(binding)) continue;
    const adapter = getTemporalLayerAdapter(layer.id);
    if (!adapter) continue;
    selectors.push({ id: layer.id, binding, adapter });
  }
  return selectors;
}

/**
 * Recompute and write each bound layer's time filter for the control's current
 * date. Writes are diffed so a no-op date tick does not churn the store, and a
 * re-entrancy guard keeps these writes from retriggering the store sync.
 */
function applyBoundFilters(control: TimeSliderControl, bound: BoundLayer[]): void {
  if (bound.length === 0) return;
  const date = new Date(control.getConfig().currentDate);
  const store = useAppStore.getState();
  applyingBoundFilters = true;
  try {
    for (const { id, binding } of bound) {
      const layer = store.layers.find((item) => item.id === id);
      if (!layer) continue;
      const filter = activeTimeWindow
        ? buildTimeRangeFilter(binding, activeTimeWindow)
        : buildTimeFilter(binding, date);
      const key = JSON.stringify(filter);
      // Compare against the last filter we applied (one serialization) rather
      // than re-serializing the stored filter on every tick.
      if (appliedFilterKeys.get(id) !== key) {
        store.updateLayer(id, { timeFilter: filter });
        appliedFilterKeys.set(id, key);
      }
    }
  } finally {
    applyingBoundFilters = false;
  }
}

/**
 * Apply bound vector filters at a rate MapLibre's tile workers can sustain.
 * The first change after an idle period is immediate; changes during the
 * cooldown collapse into one trailing apply that reads the control's latest
 * date when it runs.
 */
function scheduleBoundFilters(control: TimeSliderControl): void {
  const bound = getBoundLayers();
  if (bound.length === 0) {
    pendingBoundFilterControl = null;
    return;
  }
  pendingBoundFilterControl = control;
  if (boundFilterApplyTimer !== null) return;

  pendingBoundFilterControl = null;
  applyBoundFilters(control, bound);
  boundFilterApplyTimer = setTimeout(flushPendingBoundFilters, BOUND_FILTER_APPLY_INTERVAL_MS);
}

function flushPendingBoundFilters(): void {
  boundFilterApplyTimer = null;
  const control = pendingBoundFilterControl;
  pendingBoundFilterControl = null;
  if (control) scheduleBoundFilters(control);
}

function clearBoundFilterSchedule(): void {
  if (boundFilterApplyTimer !== null) clearTimeout(boundFilterApplyTimer);
  boundFilterApplyTimer = null;
  pendingBoundFilterControl = null;
}

/** Test seam for the latest-date throttle used by bound vector layers. */
export function __scheduleBoundFiltersForTests(control: TimeSliderControl): void {
  scheduleBoundFilters(control);
}

/** Test seam for driving the brushed histogram window against store filters/frames. */
export function __setActiveTimeWindowForTests(
  control: TimeSliderControl,
  window: TimeWindowRange | null,
): void {
  setActiveTimeWindow(control, window);
}

/** Test seam for reading the active brushed histogram window. */
export function __getActiveTimeWindowForTests(): TimeWindowRange | null {
  return activeTimeWindow;
}

/** Reset the module-level throttle and histogram window state between tests. */
export function __resetBoundFilterScheduleForTests(): void {
  clearBoundFilterSchedule();
  appliedFilterKeys.clear();
  activeTimeWindow = null;
  lastSliderDateMs = null;
  syncingControlDateFromWindow = false;
  cachedHistogram = null;
  tileHistogramRevision = 0;
}

// Last time index *requested* per selector-bound layer, so a tick that lands on
// the slice already showing costs nothing. Cleared when a layer is unbound or
// the dock detaches.
const appliedTimeIndices = new Map<string, number>();
// The in-flight (or just-finished) apply for each layer. New applies chain onto
// it so a layer's slices are handed to its adapter strictly in request order:
// a `setSelector` fetches chunks, and two overlapping calls could otherwise
// resolve out of order and leave the renderer on the older slice while the memo
// above records the newer index, stranding the cube behind the handle.
const selectorApplyChains = new Map<string, Promise<void>>();
// Pending throttled apply, so scrubbing (or playback) issues at most one chunk
// fetch per interval per layer instead of one per tick.
let selectorApplyTimer: ReturnType<typeof setTimeout> | null = null;
const SELECTOR_APPLY_INTERVAL_MS = 150;

/**
 * Step every selector-bound layer to the slice nearest the timeline's current
 * date, throttled: a Zarr `setSelector` fetches chunks, so dragging the handle
 * must not queue one request per intermediate date. The trailing edge always
 * runs, so the layer settles on wherever the handle was released.
 *
 * The layer set is re-read inside the timer rather than captured, so a binding
 * added or removed while an apply is pending is honored.
 *
 * @param control - The active control.
 */
function scheduleSelectorTimes(control: TimeSliderControl): void {
  if (selectorApplyTimer !== null) return;
  selectorApplyTimer = setTimeout(() => {
    selectorApplyTimer = null;
    applySelectorTimes(control);
  }, SELECTOR_APPLY_INTERVAL_MS);
}

function applySelectorTimes(control: TimeSliderControl): void {
  const selectors = getSelectorLayers();
  if (selectors.length === 0) return;
  const targetMs = new Date(control.getConfig().currentDate).getTime();
  if (!Number.isFinite(targetMs)) return;
  for (const { id, adapter } of selectors) {
    const axis = toEpochMsAxis(adapter.getTimeValues());
    if (!axis) continue;
    const index = nearestTimeIndex(axis, targetMs);
    if (index < 0 || appliedTimeIndices.get(id) === index) continue;
    appliedTimeIndices.set(id, index);
    // The adapter is handed the slice's own date, not the timeline's, so a
    // daily cube under a month-stepping slider lands on a real time value.
    // Chained per layer so the last requested index is also the last applied;
    // failures are the layer's own (a chunk fetch that 404s) and must not stop
    // the other layers, or this layer's later slices, from being applied.
    const date = new Date(axis[index]);
    const previous = selectorApplyChains.get(id) ?? Promise.resolve();
    const chained = previous.then(
      () => applySelectorTime(id, adapter, date, index),
      () => applySelectorTime(id, adapter, date, index),
    );
    selectorApplyChains.set(id, chained);
    // Drop the chain once it drains, so a quiet layer holds no reference to a
    // settled promise (and a removed layer leaves nothing behind).
    void chained.then(() => {
      if (selectorApplyChains.get(id) === chained) selectorApplyChains.delete(id);
    });
  }
}

/**
 * Hand one slice to a layer's adapter, swallowing its failure so the chain
 * survives. A failed apply drops the memo (unless a newer index has since been
 * requested) so the next tick retries rather than assuming the slice landed.
 */
async function applySelectorTime(
  id: string,
  adapter: TemporalLayerAdapter,
  date: Date,
  index: number,
): Promise<void> {
  try {
    await adapter.setTime(date);
  } catch {
    if (appliedTimeIndices.get(id) === index) appliedTimeIndices.delete(id);
  }
}

/**
 * Drop the transient time filter from layers that are no longer bound (or from
 * every layer, when the dock is torn down) so they show their full feature set
 * again.
 */
function clearBoundFilters(ids: string[]): void {
  if (ids.length === 0) return;
  const store = useAppStore.getState();
  applyingBoundFilters = true;
  try {
    for (const id of ids) {
      appliedFilterKeys.delete(id);
      const layer = store.layers.find((item) => item.id === id);
      if (layer && layer.timeFilter !== undefined) {
        store.updateLayer(id, { timeFilter: undefined });
      }
    }
  } finally {
    applyingBoundFilters = false;
  }
}

/**
 * Reconcile the timeline range with the union of every bound layer's extent and
 * refresh their filters. Called on activation and whenever the set of bound
 * layers (or their bindings) changes.
 */
function reconcileBoundLayers(control: TimeSliderControl): void {
  const selectors = getSelectorLayers();
  const bound = getBoundLayers();
  const frames = getTimeOverlayFrames();
  if (hasTimelineRangeOverride()) {
    // A plugin set the range (setTimelineRange) and holds it: leave the range,
    // the stepping unit and the captured pre-binding range alone. They are
    // reconciled once the override is released.
  } else if (bound.length > 0 || selectors.length > 0 || frames.length > 0) {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    let granularity: TimeGranularity =
      bound[0]?.binding.granularity ?? selectors[0]?.binding.granularity ?? "day";
    let widestSpan = -1;
    // A vector filter binding and a data cube's selector binding describe the
    // same thing here — an extent plus a suggested stepping unit — so they feed
    // the shared track through one pass.
    for (const { binding } of [...bound, ...selectors]) {
      if (binding.min < min) min = binding.min;
      if (binding.max > max) max = binding.max;
      const span = binding.max - binding.min;
      // The widest dataset sets the stepping granularity for the shared track.
      if (span > widestSpan) {
        widestSpan = span;
        granularity = binding.granularity;
      }
    }
    // Fold in the time-overlay frames' extents so the track covers them too.
    for (const frame of frames) {
      if (frame.begin < min) min = frame.begin;
      const frameMax = frame.end ?? frame.begin;
      if (frameMax > max) max = frameMax;
    }
    // With no data binding to set the stepping unit, derive one from the total
    // overlay span (reusing the vector path's bucketing so the two stay
    // consistent) so scrubbing steps through the frames at a sensible rate.
    if (
      bound.length === 0 &&
      selectors.length === 0 &&
      Number.isFinite(min) &&
      Number.isFinite(max)
    ) {
      granularity = pickGranularity(max - min);
    }
    const orderedDisplayUnits = resolveSelectorDisplayUnits(
      selectors.map(({ binding }) => binding),
      granularity,
    );
    const rangeKey = `${min}|${max}|${granularity}|${orderedDisplayUnits?.join(",") ?? ""}`;
    if (rangeKey !== lastBoundRangeKey) {
      // Capture the range the control had before any binding overrode it, so it
      // can be restored when every binding is later removed.
      if (lastBoundRangeKey === null) {
        const config = control.getConfig();
        preBindingRange = {
          start: config.startDate,
          end: config.endDate,
          granularity: config.granularity,
          granularities: [...(config.granularities ?? TIME_GRANULARITIES)],
        };
      }
      lastBoundRangeKey = rangeKey;
      control.setRange(new Date(min), new Date(max), undefined, granularity);
      if (!hasTimelineRangeOverride()) {
        const baseGranularities = preBindingRange?.granularities ??
          control.getConfig().granularities ?? [...TIME_GRANULARITIES];
        // The control snaps back to its first listed unit when the requested one
        // is not offered, so hourly KML frames on the default year/month/day
        // track would step a whole day and never advance (#2411). Offer the
        // stepping unit the data needs alongside the existing ones.
        control.setGranularities(
          orderedDisplayUnits
            ? orderedDisplayUnits
            : offerGranularity(baseGranularities, granularity),
        );
      }
    }
  } else {
    // The last binding/frame was removed: restore the pre-binding range so any
    // other temporal sources are not stranded at the bound layer's range.
    if (lastBoundRangeKey !== null && preBindingRange) {
      control.setRange(
        preBindingRange.start,
        preBindingRange.end,
        undefined,
        preBindingRange.granularity,
      );
      if (!hasTimelineRangeOverride()) control.setGranularities(preBindingRange.granularities);
    }
    preBindingRange = null;
    lastBoundRangeKey = null;
  }
  if (bound.length === 0 && frames.length === 0) {
    activeTimeWindow = null;
  } else if (activeTimeWindow !== null) {
    const { minMs, maxMs } = getControlRangeMs(control);
    activeTimeWindow = clampTimeWindow(activeTimeWindow, minMs, maxMs);
  }
  // Drop the memo for any layer that is no longer selector-bound, so re-binding
  // it re-applies the current date instead of assuming the last index still holds.
  const selectorIds = new Set(selectors.map((entry) => entry.id));
  for (const id of [...appliedTimeIndices.keys()]) {
    if (!selectorIds.has(id)) appliedTimeIndices.delete(id);
  }
  scheduleSelectorTimes(control);
  scheduleBoundFilters(control);
  applyTimeOverlayVisibility(control, frames);
  refreshHistogramOverlay(control);
}

/** Exercise binding reconciliation with a stub control in unit tests. */
export function __reconcileBoundLayersForTests(control: TimeSliderControl): void {
  reconcileBoundLayers(control);
}

/**
 * Wire the control's date changes and the GeoLibre store together so bound
 * layers track the timeline. Returns a detacher that also clears every applied
 * time filter, so deactivating the dock restores full feature visibility.
 *
 * @param control - The active time-slider control.
 * @returns A teardown function.
 */
function attachBindingSync(control: TimeSliderControl): () => void {
  clearBoundFilterSchedule();
  lastBoundRangeKey = null;
  preBindingRange = null;
  resetTimelineRangeOverride();
  activeTimeWindow = null;
  lastSliderDateMs = new Date(control.getConfig().currentDate).getTime();
  if (!Number.isFinite(lastSliderDateMs)) lastSliderDateMs = null;
  syncingControlDateFromWindow = false;
  appliedTimeIndices.clear();
  selectorApplyChains.clear();
  appliedFilterKeys.clear();
  // `statechange` fires on every date change (scrub and each playback tick) plus
  // range/granularity changes, which is exactly when bound filters, data cubes,
  // and overlay frames must update.
  const onStateChange = () => {
    const nowMs = new Date(control.getConfig().currentDate).getTime();
    if (
      activeTimeWindow !== null &&
      !syncingControlDateFromWindow &&
      lastSliderDateMs !== null &&
      Number.isFinite(nowMs) &&
      nowMs !== lastSliderDateMs
    ) {
      const { minMs, maxMs } = getControlRangeMs(control);
      activeTimeWindow = translateTimeWindow(
        activeTimeWindow,
        nowMs - lastSliderDateMs,
        minMs,
        maxMs,
      );
    }
    if (Number.isFinite(nowMs)) {
      lastSliderDateMs = nowMs;
    }
    scheduleSelectorTimes(control);
    scheduleBoundFilters(control);
    applyTimeOverlayVisibility(control, getTimeOverlayFrames());
    refreshHistogramOverlay(control);
  };
  control.on("statechange", onStateChange);
  // An adapter can register after its binding is restored (a cube's renderer
  // loads asynchronously), and that never touches the store, so the registry is
  // watched separately from it.
  const unsubscribeTemporal = subscribeTemporalLayers(() => reconcileBoundLayers(control));

  // Track the bound layers AND time-overlay frames so a store change only
  // re-snaps the range when one of them was added, removed, or edited (not on
  // every opacity drag). Ignore the store writes this sync makes itself.
  let boundSignature = temporalSignature();
  let boundIds = getBoundLayers().map((entry) => entry.id);
  const unsubscribe = useAppStore.subscribe(() => {
    if (applyingBoundFilters || applyingOverlayVisibility) return;
    const nextSignature = temporalSignature();
    if (nextSignature === boundSignature) return;
    const nextIds = getBoundLayers().map((entry) => entry.id);
    const removed = boundIds.filter((id) => !nextIds.includes(id));
    boundSignature = nextSignature;
    boundIds = nextIds;
    if (removed.length > 0) clearBoundFilters(removed);
    reconcileBoundLayers(control);
  });

  // Apply once now so a binding/frame set made before activation takes effect
  // immediately.
  reconcileBoundLayers(control);

  return () => {
    control.off("statechange", onStateChange);
    unsubscribeTemporal();
    if (selectorApplyTimer !== null) {
      clearTimeout(selectorApplyTimer);
      selectorApplyTimer = null;
    }
    clearBoundFilterSchedule();
    unsubscribe();
    clearBoundFilters(getBoundLayers().map((entry) => entry.id));
    // A cube stays on the slice it was last stepped to: unlike a filter, that is
    // a real view of the data rather than a timeline artifact. Only the memo is
    // dropped, so reactivating the dock re-applies whatever date it opens on.
    appliedTimeIndices.clear();
    selectorApplyChains.clear();
    appliedFilterKeys.clear();
    lastBoundRangeKey = null;
    preBindingRange = null;
    resetTimelineRangeOverride();
    activeTimeWindow = null;
    lastSliderDateMs = null;
    syncingControlDateFromWindow = false;
  };
}

/**
 * A compact signature of the current bindings and time-overlay frames (ids +
 * configs/spans) used to detect temporal changes without reacting to unrelated
 * store updates.
 */
function temporalSignature(): string {
  const layers = useAppStore.getState().layers;
  const geojsonMeta = new Map<string, [number, number]>();
  for (const layer of layers) {
    if (layer.geojson?.features) {
      geojsonMeta.set(layer.id, [getGeoJsonRefId(layer.geojson), layer.geojson.features.length]);
    }
  }
  return JSON.stringify({
    selectors: getSelectorLayers().map(({ id, binding }) => [id, binding]),
    bound: getBoundLayers().map(({ id, binding }) => [id, binding, geojsonMeta.get(id) ?? [0, 0]]),
    frames: getTimeOverlayFrames().map((frame) => [
      frame.id,
      frame.begin,
      frame.end,
      geojsonMeta.get(frame.id) ?? [0, 0],
    ]),
  });
}

/**
 * Reconciles the GeoLibre layer store with the control's current sources: each
 * source becomes (or updates) an external-native store layer, and store layers
 * whose source no longer exists are pruned. The maplibre layer id equals the
 * source id for every adapter type, so `nativeLayerIds` lets the Layers panel
 * and the on-map layer control drive the underlying layer.
 */
/** The fields of a COG source the dock's form authors, minus the engine choice. */
const COG_SOURCE_FIELDS = [
  "id",
  "name",
  "opacity",
  "visible",
  "beforeId",
  "bounds",
  "url",
  "endpoint",
  "colormap",
  "rescale",
  "bidx",
  "nodata",
  "tileSize",
] as const;

/** Resolve the recording map facade TimeSliderControl writes to on Cesium. */
function resolveCesiumFacade(
  control: Pick<TimeSliderControl, "getMap"> | null,
  app: GeoLibreAppAPI | null,
): MapLibreMap | null {
  return (control?.getMap?.() as MapLibreMap | undefined) ?? getControlMap(app);
}

/**
 * Keeps every dock source on a renderer that can draw it.
 *
 * The library renders a COG on the `gpu`/`wasm` engines, and any mosaic
 * manifest, through `maplibre-gl-raster`: a deck.gl tile layer that reads
 * MapLibre's viewport, or the WASM tiler's own `mlrcog://` protocol, neither of
 * which a mapbox-gl map or the Cesium globe can host. On Mapbox and Cesium a
 * single-COG source is therefore re-added on the `titiler` engine, which serves
 * ordinary XYZ tiles and works like any raster source (the same data, animated
 * over the same dates), and a real mosaic manifest, which has no such fallback,
 * is dropped with a console warning rather than left as a layer that renders
 * nothing. MapLibre is untouched; each source keeps the engine the user chose.
 *
 * Removing and re-adding fires the control's `sourceremove`/`sourceadd`, so
 * this runs before the store sync iterates and the nested sync sees only
 * supported sources. Exported for unit tests, which cannot mount the real
 * control (its `onAdd` builds DOM); it runs against the active host's renderer.
 *
 * @param control - The active control whose sources to reconcile.
 */
/** Re-entrancy guard preventing nested store sync during a COG rewrite batch. */
let rewritingSources = false;

export function enforceEngineSupport(
  control: Pick<TimeSliderControl, "getSources" | "removeSource" | "addSource">,
): void {
  if (rewritingSources) return;
  // eslint-disable-next-line local/no-renderer-kind-checks -- applies the Mapbox source support table
  const isMapbox = activeHost?.getMapRenderer?.() === "mapbox";
  const isCesium = isCesiumHost(activeHost);
  if (!isMapbox && !isCesium) return;
  const rendererLabel = isCesium ? "Cesium" : "Mapbox";
  rewritingSources = true;
  try {
    // Snapshot: the loop removes and re-adds sources on the control it iterates.
    for (const spec of [...control.getSources()]) {
      if (!spec.id) continue;
      const isMosaic = spec.type === "mosaic";
      const isClientCog = spec.type === "cog" && (spec.engine === "gpu" || spec.engine === "wasm");
      if (!isMosaic && !isClientCog) continue;
      // Preserve single COGs that were authored with `type: "cog"` before the
      // library wrapped GPU/WASM COGs in MosaicAdapter, even when their URL is
      // a resolver function or has no `.tif` suffix.
      const url = typeof spec.url === "string" ? spec.url : "";
      if (isMosaic && !isAuthoredCog(spec) && usesMosaicManifest(spec, url)) {
        console.warn(
          `[time-slider] Dropped source "${spec.id}": mosaic manifests render through maplibre-gl-raster, which the ${rendererLabel} renderer cannot host.`,
        );
        control.removeSource(spec.id);
        continue;
      }
      // An engine-rewritten COG: keep the authored fields and hand it to TiTiler.
      const cog: Record<string, unknown> = { type: "cog", engine: "titiler" };
      for (const key of COG_SOURCE_FIELDS) {
        const value = (spec as unknown as Record<string, unknown>)[key];
        if (value !== undefined) cog[key] = value;
      }
      control.removeSource(spec.id);
      control.addSource(cog as unknown as SourceSpec);
    }
  } finally {
    rewritingSources = false;
  }
}

// ----- Cesium store-mirroring sync -------------------------------------------
// On Cesium, TimeSliderControl renders into CesiumControlHost's shadow style
// facade. Mirroring each dock source's resolved raster tile template (XYZ /
// WMS / TiTiler-COG) or GeoJSON FeatureCollection + timeFilter onto the store
// layer lets CesiumLayerSync render and animate every step natively with full
// Layers-panel opacity, visibility, and styling.

/** Max fetch attempts (initial request + retries) for a transient GeoJSON failure. */
const CESIUM_GEOJSON_MAX_ATTEMPTS = 4;
/** Base backoff delay (ms) between retries of a failed remote GeoJSON fetch. */
const CESIUM_GEOJSON_RETRY_BASE_MS = 1000;

/** Cached remote GeoJSON FeatureCollections keyed by `${sourceId}|${url}`. */
const cesiumGeoJsonCache = new Map<string, FeatureCollection>();
/** Pending remote GeoJSON fetches keyed by `${sourceId}|${url}` -> generation. */
const cesiumGeoJsonInFlight = new Map<string, number>();
/** Bounded retry state for failed remote GeoJSON fetches keyed by `${sourceId}|${url}`. */
const cesiumGeoJsonFailures = new Map<string, { attempts: number; nextRetryAt: number }>();
/** Pending backoff retry timers for failed remote GeoJSON fetches keyed by `${sourceId}|${url}`. */
const cesiumGeoJsonRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Currently active URL per source id so URL swaps invalidate older fetches. */
const cesiumGeoJsonActiveUrl = new Map<string, string>();
/** Generation counter per source id to invalidate stale in-flight GeoJSON fetches. */
const cesiumGeoJsonGeneration = new Map<string, number>();
/** Reference-stable FeatureCollection cache for facade-serialized GeoJSON snapshots. */
const cesiumGeoJsonSnapshotCache = new Map<
  string,
  { rawRef: unknown; signature: string; data: FeatureCollection }
>();
/** WeakMap wrapping single inline GeoJSON Features into a stable FeatureCollection. */
const wrappedFeatureCollections = new WeakMap<object, FeatureCollection>();

/** Normalize a GeoJSON FeatureCollection or Feature object into a reference-stable FeatureCollection. */
function normalizeGeoJsonObject(value: unknown): FeatureCollection | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as {
    type?: unknown;
    features?: unknown;
    geometry?: unknown;
  };
  if (candidate.type === "FeatureCollection" && Array.isArray(candidate.features)) {
    return value as FeatureCollection;
  }
  if (candidate.type === "Feature") {
    let wrapped = wrappedFeatureCollections.get(value);
    if (!wrapped) {
      wrapped = { type: "FeatureCollection", features: [value as Feature] };
      wrappedFeatureCollections.set(value, wrapped);
    }
    return wrapped;
  }
  return null;
}

/** Cancel and remove a scheduled GeoJSON retry timer for `key`. */
function cancelCesiumGeoJsonRetryTimer(key: string): void {
  const timer = cesiumGeoJsonRetryTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    cesiumGeoJsonRetryTimers.delete(key);
  }
}

/** Cancel every scheduled Cesium GeoJSON retry timer (used on plugin teardown). */
function clearAllCesiumGeoJsonRetryTimers(): void {
  for (const timer of cesiumGeoJsonRetryTimers.values()) {
    clearTimeout(timer);
  }
  cesiumGeoJsonRetryTimers.clear();
}

/** Drop cached/pending/failed GeoJSON entries and retry timers for `id`, optionally preserving `keepKey`. */
function clearCesiumGeoJsonEntries(id: string, keepKey?: string): void {
  const prefix = `${id}|`;
  for (const key of [...cesiumGeoJsonCache.keys()]) {
    if (key.startsWith(prefix) && key !== keepKey) {
      cesiumGeoJsonCache.delete(key);
    }
  }
  for (const key of [...cesiumGeoJsonInFlight.keys()]) {
    if (key.startsWith(prefix) && key !== keepKey) {
      cesiumGeoJsonInFlight.delete(key);
    }
  }
  for (const key of [...cesiumGeoJsonFailures.keys()]) {
    if (key.startsWith(prefix) && key !== keepKey) {
      cesiumGeoJsonFailures.delete(key);
    }
  }
  for (const key of [...cesiumGeoJsonRetryTimers.keys()]) {
    if (key.startsWith(prefix) && key !== keepKey) {
      cancelCesiumGeoJsonRetryTimer(key);
    }
  }
}

/** Drop Cesium-mirrored GeoJSON caches for a removed source id. */
function forgetCesiumGeoJson(id: string): void {
  cesiumGeoJsonActiveUrl.delete(id);
  cesiumGeoJsonSnapshotCache.delete(id);
  cesiumGeoJsonGeneration.set(id, (cesiumGeoJsonGeneration.get(id) ?? 0) + 1);
  clearCesiumGeoJsonEntries(id);
}

/** Fetch a URL-backed GeoJSON dock source on Cesium with bounded retry and re-sync when it lands. */
function ensureCesiumGeoJson(
  control: TimeSliderControl,
  id: string,
  url: string,
  fromRetryTimer = false,
): void {
  const key = `${id}|${url}`;
  if (cesiumGeoJsonCache.has(key) || cesiumGeoJsonInFlight.has(key)) return;
  const failure = cesiumGeoJsonFailures.get(key);
  if (
    failure &&
    (failure.attempts >= CESIUM_GEOJSON_MAX_ATTEMPTS ||
      (!fromRetryTimer && Date.now() < failure.nextRetryAt))
  ) {
    return;
  }
  cancelCesiumGeoJsonRetryTimer(key);
  const generation = cesiumGeoJsonGeneration.get(id) ?? 0;
  cesiumGeoJsonInFlight.set(key, generation);
  void (async () => {
    let succeeded = false;
    try {
      const response = await fetch(url);
      if (!response.ok) return;
      const json: unknown = await response.json();
      const fc = normalizeGeoJsonObject(json);
      if (!fc || timeSliderControl !== control) return;
      if (
        (cesiumGeoJsonGeneration.get(id) ?? 0) !== generation ||
        cesiumGeoJsonActiveUrl.get(id) !== url
      ) {
        return;
      }
      succeeded = true;
      cancelCesiumGeoJsonRetryTimer(key);
      cesiumGeoJsonFailures.delete(key);
      cesiumGeoJsonCache.set(key, fc);
      syncStoreLayers(control);
    } catch {
      // Unreachable or malformed GeoJSON: leave the layer empty rather than crashing the dock.
    } finally {
      if (cesiumGeoJsonInFlight.get(key) === generation) {
        cesiumGeoJsonInFlight.delete(key);
      }
      if (
        !succeeded &&
        timeSliderControl === control &&
        (cesiumGeoJsonGeneration.get(id) ?? 0) === generation &&
        cesiumGeoJsonActiveUrl.get(id) === url
      ) {
        const attempts = (cesiumGeoJsonFailures.get(key)?.attempts ?? 0) + 1;
        const nextRetryAt = Date.now() + CESIUM_GEOJSON_RETRY_BASE_MS * 2 ** (attempts - 1);
        cesiumGeoJsonFailures.set(key, {
          attempts,
          nextRetryAt,
        });
        if (attempts < CESIUM_GEOJSON_MAX_ATTEMPTS) {
          cancelCesiumGeoJsonRetryTimer(key);
          const delay = Math.max(0, nextRetryAt - Date.now());
          const timer = setTimeout(() => {
            if (cesiumGeoJsonRetryTimers.get(key) === timer) {
              cesiumGeoJsonRetryTimers.delete(key);
            }
            if (
              timeSliderControl !== control ||
              (cesiumGeoJsonGeneration.get(id) ?? 0) !== generation ||
              cesiumGeoJsonActiveUrl.get(id) !== url
            ) {
              return;
            }
            ensureCesiumGeoJson(control, id, url, true);
          }, delay);
          cesiumGeoJsonRetryTimers.set(key, timer);
        }
      }
    }
  })();
}

/**
 * Subscribe to the Cesium control map's shadow-style events and the control's
 * `statechange` so raster tile updates and GeoJSON filter updates mirror into
 * the store layer as each date step resolves.
 */
function attachCesiumMirrorSync(
  control: TimeSliderControl,
  app: GeoLibreAppAPI | null,
): () => void {
  if (!isCesiumHost(app)) return () => {};
  let disposed = false;
  let queued = false;
  const schedule = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed || timeSliderControl !== control) return;
      syncStoreLayers(control);
    });
  };
  const onStateChange = () => {
    if (disposed || timeSliderControl !== control) return;
    bindFacade();
    syncStoreLayers(control);
    schedule();
  };
  control.on("statechange", onStateChange);
  let boundFacade: MapLibreMap | null = null;
  const onFacadeData = () => schedule();
  const bindFacade = () => {
    if (disposed || boundFacade) return;
    const facade = resolveCesiumFacade(control, app);
    if (!facade) return;
    boundFacade = facade;
    facade.on?.("sourcedata", onFacadeData);
    facade.on?.("styledata", onFacadeData);
  };
  bindFacade();
  const onSourceAddBind = () => bindFacade();
  control.on("sourceadd", onSourceAddBind);
  return () => {
    disposed = true;
    control.off("statechange", onStateChange);
    control.off("sourceadd", onSourceAddBind);
    boundFacade?.off?.("sourcedata", onFacadeData);
    boundFacade?.off?.("styledata", onFacadeData);
    boundFacade = null;
  };
}

/**
 * Enrich a mirrored dock store layer with the resolved raster tile template or
 * GeoJSON FeatureCollection + timeFilter recorded on the Cesium map facade.
 *
 * Exported as a helper so tests can assert the Cesium store-mirroring contract
 * directly against a facade without mounting DOM.
 */
export function applyCesiumMirrorToStoreLayer(
  control: TimeSliderControl,
  spec: SourceSpec,
  layer: GeoLibreLayer,
  facade: Pick<MapLibreMap, "getSource" | "getFilter"> | null,
): GeoLibreLayer {
  const sourceId = spec.id;
  if (!sourceId || !facade) return layer;

  const rawSource = facade.getSource?.(sourceId) as
    | { data?: unknown; serialize?: () => Record<string, unknown> }
    | undefined;
  const readSerializedSource = (): Record<string, unknown> | undefined =>
    typeof rawSource?.serialize === "function"
      ? (rawSource.serialize() as Record<string, unknown> | undefined)
      : undefined;

  if (spec.type === "geojson") {
    let geojson: FeatureCollection | undefined;
    const inlineSpecData = normalizeGeoJsonObject(spec.data);
    if (inlineSpecData) {
      if (cesiumGeoJsonActiveUrl.has(sourceId)) {
        forgetCesiumGeoJson(sourceId);
      }
      geojson = inlineSpecData;
    } else {
      const directData = rawSource && "data" in rawSource ? rawSource.data : undefined;
      const cached = cesiumGeoJsonSnapshotCache.get(sourceId);
      if (
        directData !== undefined &&
        typeof directData === "object" &&
        directData !== null &&
        cached &&
        cached.rawRef === directData
      ) {
        if (cesiumGeoJsonActiveUrl.has(sourceId)) {
          forgetCesiumGeoJson(sourceId);
        }
        geojson = cached.data;
      } else {
        const serialized = readSerializedSource();
        if (
          serialized?.data !== undefined &&
          typeof serialized.data === "object" &&
          serialized.data !== null &&
          cached &&
          cached.rawRef === serialized.data
        ) {
          if (cesiumGeoJsonActiveUrl.has(sourceId)) {
            forgetCesiumGeoJson(sourceId);
          }
          geojson = cached.data;
        } else {
          const facadeData = normalizeGeoJsonObject(serialized?.data);
          if (facadeData) {
            if (cesiumGeoJsonActiveUrl.has(sourceId)) {
              forgetCesiumGeoJson(sourceId);
            }
            const refKey =
              directData !== undefined && typeof directData === "object" && directData !== null
                ? directData
                : serialized?.data;
            const signature = JSON.stringify(facadeData);
            if (cached && cached.signature === signature) {
              cached.rawRef = refKey;
              geojson = cached.data;
            } else {
              cesiumGeoJsonSnapshotCache.set(sourceId, {
                rawRef: refKey,
                signature,
                data: facadeData,
              });
              geojson = facadeData;
            }
          } else {
            const urlCandidate =
              typeof serialized?.data === "string"
                ? serialized.data
                : typeof spec.data === "string"
                  ? spec.data
                  : "";
            if (urlCandidate && isSafeSourceUrl(urlCandidate)) {
              const key = `${sourceId}|${urlCandidate}`;
              if (cesiumGeoJsonActiveUrl.get(sourceId) !== urlCandidate) {
                cesiumGeoJsonActiveUrl.set(sourceId, urlCandidate);
                cesiumGeoJsonGeneration.set(
                  sourceId,
                  (cesiumGeoJsonGeneration.get(sourceId) ?? 0) + 1,
                );
                clearCesiumGeoJsonEntries(sourceId, key);
              }
              const urlCached = cesiumGeoJsonCache.get(key);
              if (urlCached) {
                geojson = urlCached;
              } else {
                ensureCesiumGeoJson(control, sourceId, urlCandidate);
              }
            }
          }
        }
      }
    }
    const filter = facade.getFilter?.(sourceId);
    const timeFilter = Array.isArray(filter) && filter.length > 0 ? filter : undefined;
    return {
      ...layer,
      ...(geojson ? { geojson } : {}),
      timeFilter,
    };
  }

  // Raster dock sources (XYZ, WMS, TiTiler COG): copy the resolved tile
  // template and raster metadata from the shadow source into `layer.source`
  // so CesiumLayerSync draws and updates each time step natively.
  const serialized = readSerializedSource();
  const nextSource: Record<string, unknown> = { type: "raster", sourceId };
  let nextMetadata = layer.metadata;
  if (serialized) {
    const tiles = Array.isArray(serialized.tiles)
      ? serialized.tiles.filter(
          (tile): tile is string => typeof tile === "string" && tile.length > 0,
        )
      : [];
    if (tiles.length > 0) nextSource.tiles = tiles;
    if (
      typeof serialized.tileSize === "number" &&
      Number.isFinite(serialized.tileSize) &&
      serialized.tileSize > 0
    ) {
      nextSource.tileSize = serialized.tileSize;
    }
    const serializedBounds = normalizeBounds(serialized.bounds);
    if (serializedBounds) {
      nextSource.bounds = serializedBounds;
      if (!layer.metadata.bounds) {
        nextMetadata = { ...layer.metadata, bounds: serializedBounds };
      }
    }
    if (typeof serialized.attribution === "string" && serialized.attribution) {
      nextSource.attribution = serialized.attribution;
    }
  }
  return {
    ...layer,
    source: nextSource,
    metadata: nextMetadata,
  };
}

function syncStoreLayers(control: TimeSliderControl | null): void {
  if (!control || timeSliderControl !== control || rewritingSources) return;
  enforceEngineSupport(control);
  const cesiumFacade = isCesiumHost(activeHost) ? resolveCesiumFacade(control, activeHost) : null;
  const activeIds = new Set<string>();
  for (const spec of control.getSources()) {
    if (!spec.id) continue;
    activeIds.add(spec.id);
    ensureSourceBounds(control, spec);
    const baseLayer = createStoreLayer(spec);
    const layer = cesiumFacade
      ? applyCesiumMirrorToStoreLayer(control, spec, baseLayer, cesiumFacade)
      : baseLayer;
    addOrUpdateStoreLayer(layer);
  }

  const store = useAppStore.getState();
  const staleIds = store.layers
    .filter(
      (layer) => layer.metadata.sourceKind === STORE_LAYER_SOURCE_KIND && !activeIds.has(layer.id),
    )
    .map((layer) => layer.id);
  for (const id of staleIds) {
    store.removeLayer(id);
    forgetSourceBounds(id);
    forgetCesiumGeoJson(id);
  }
}

// ----- Source extents --------------------------------------------------------
// The Layers panel's "Zoom to layer" fits `metadata.bounds`, and a dock source
// carries no extent of its own: the mirrored layer is external-native, so there
// is no MapLibre source with `bounds` to fall back on either, and the button did
// nothing. The dock resolves an extent for a COG when the layer is added
// (`spec.bounds`, from TiTiler); a mosaic's extent is only in its manifest, so
// it is fetched once per source, off the sync path.

/** Resolved WGS84 `[west, south, east, north]` extents, keyed by source id. */
const sourceBounds = new Map<string, [number, number, number, number]>();
/** Source ids whose lookup already ran, success or failure, so a source without
 * a recoverable extent is not re-fetched on every sync. */
const boundsAttempted = new Set<string>();
/** Bumped per source id whenever its cached extent is dropped. A manifest fetch
 * captures the generation it started under, so a lookup still in flight when the
 * source is removed cannot write its extent onto a *different* source that later
 * reuses the same id. */
const boundsGeneration = new Map<string, number>();

/** Narrows a value to a finite `[west, south, east, north]` extent. */
function normalizeBounds(value: unknown): [number, number, number, number] | null {
  return Array.isArray(value) && value.length === 4 && value.every((n) => Number.isFinite(n))
    ? (value as [number, number, number, number])
    : null;
}

/**
 * Makes a source's extent available to {@link createStoreLayer}, fetching it
 * when only the mosaic manifest knows it.
 *
 * Runs at most once per source id. The manifest fetch is deliberately not
 * awaited — sync is called from event handlers that must stay synchronous — so
 * it re-syncs on its own once the extent lands.
 *
 * @param control - The control the source belongs to.
 * @param spec - The dock source to resolve an extent for.
 */
function ensureSourceBounds(control: TimeSliderControl, spec: SourceSpec): void {
  const id = spec.id;
  // A declared extent is read straight off the spec by createStoreLayer, so it
  // is not cached: a cached copy would outlive a same-id replacement that
  // declares none (a re-run Planetary Computer stack) and zoom to the old one.
  if (!id || normalizeBounds((spec as { bounds?: unknown }).bounds)) return;
  if (boundsAttempted.has(id)) return;
  boundsAttempted.add(id);
  if (spec.type !== "mosaic") return;

  const generation = boundsGeneration.get(id) ?? 0;
  void (async () => {
    try {
      const url = await resolveUrl(spec.url, control.getCurrentDate());
      // Guard the fetch: an engine-rewritten COG also reports `type: "mosaic"`,
      // and parsing it as a manifest would download the whole GeoTIFF.
      if (isAuthoredCog(spec) || !usesMosaicManifest(spec, url)) return;
      const { loadMosaic } = await import("maplibre-gl-raster");
      const { bounds } = await loadMosaic(url);
      const extent = normalizeBounds([bounds.west, bounds.south, bounds.east, bounds.north]);
      // The control may have been rebuilt or torn down while the manifest was
      // in flight; re-syncing a dead control would resurrect its store layers.
      // The source may also have been removed and a different one added under
      // the same id, in which case this extent belongs to neither.
      if (!extent || timeSliderControl !== control) return;
      if ((boundsGeneration.get(id) ?? 0) !== generation) return;
      sourceBounds.set(id, extent);
      syncStoreLayers(control);
    } catch {
      // No extent for this source: "Zoom to layer" stays inert, exactly as
      // before. A missing or unreachable manifest for the current date is the
      // expected failure here and is not worth surfacing.
    }
  })();
}

/** Test seam for {@link ensureSourceBounds}. */
export function __ensureSourceBoundsForTests(control: TimeSliderControl, spec: SourceSpec): void {
  ensureSourceBounds(control, spec);
}

/** Drops a removed source's cached extent so a later source reusing the id
 * resolves its own, and invalidates any lookup still in flight for it. */
function forgetSourceBounds(id: string): void {
  sourceBounds.delete(id);
  boundsAttempted.delete(id);
  boundsGeneration.set(id, (boundsGeneration.get(id) ?? 0) + 1);
}

function addOrUpdateStoreLayer(layer: GeoLibreLayer): void {
  const store = useAppStore.getState();
  const existingLayer = store.layers.find((item) => item.id === layer.id);
  if (!existingLayer) {
    store.addLayer(layer);
    return;
  }

  if (!shouldUpdateStoreLayer(existingLayer, layer)) return;

  // Only sync identity/source/metadata (plus Cesium-mirrored GeoJSON data and
  // timeFilter); visibility and opacity are left to the user via the Layers
  // panel so a dock-side state change cannot clobber them.
  const patch: Partial<GeoLibreLayer> = {
    metadata: layer.metadata,
    name: layer.name,
    source: layer.source,
    type: layer.type,
  };
  if (layer.geojson !== undefined || existingLayer.geojson !== undefined) {
    patch.geojson = layer.geojson;
  }
  if (layer.timeFilter !== undefined || existingLayer.timeFilter !== undefined) {
    patch.timeFilter = layer.timeFilter;
  }
  store.updateLayer(layer.id, patch);
}

function shouldUpdateStoreLayer(existingLayer: GeoLibreLayer, nextLayer: GeoLibreLayer): boolean {
  return (
    existingLayer.type !== nextLayer.type ||
    existingLayer.name !== nextLayer.name ||
    existingLayer.geojson !== nextLayer.geojson ||
    JSON.stringify(existingLayer.timeFilter ?? null) !==
      JSON.stringify(nextLayer.timeFilter ?? null) ||
    JSON.stringify(existingLayer.metadata) !== JSON.stringify(nextLayer.metadata) ||
    JSON.stringify(existingLayer.source) !== JSON.stringify(nextLayer.source)
  );
}

/**
 * Mirrors one dock source into the store as an external-native layer.
 *
 * Exported so the metadata contract with the Layers panel can be asserted: the
 * `identifiable`/`pixelIdentify` pair is what decides whether the panel's
 * Identify icon is enabled and whether it reads pixels or queries features.
 *
 * @param spec - The dock source to mirror.
 * @returns The store layer representing it.
 */
export function createStoreLayer(spec: SourceSpec): GeoLibreLayer {
  const sourceId = spec.id as string;
  const layerType = spec.type === "geojson" ? "geojson" : "raster";
  // `referenceUrl` is for a source whose URL is a resolver function (one URL
  // per date): its owner names a stable remote reference instead, so the mirror
  // is still recognized as a hosted layer.
  const authoredUrl = ["url", "tiles", "baseUrl", "data", "referenceUrl"]
    .map((key) => {
      const value = key in spec ? spec[key as keyof SourceSpec] : undefined;
      return typeof value === "string" ? value.trim() : "";
    })
    .find(Boolean);
  // COG and mosaic sources carry real source values, so Identify reads their
  // bands at the timeline's current date (see time-slider-pixel-identify) the
  // same way it reads a COG added through Add Raster Layer. XYZ/WMS sources are
  // pre-rendered picture tiles with nothing to recover, and a GeoJSON source is
  // mirrored as a vector layer that identifies through the normal map query.
  const pixelIdentify = spec.type === "cog" || spec.type === "mosaic";
  // Whether the client-side raster pipeline (deck.gl, or the WASM tiler's own
  // source) draws this layer rather than MapLibre. `mosaic` is exactly that set:
  // a real mosaic, plus a COG on the `gpu`/`wasm` engine, which the library
  // reports as a mosaic because it renders it through the same adapter.
  //
  // Carried on the layer rather than read back from the control so the Style
  // panel can react to it: a saved project restores its mirrored layers before
  // the plugin creates its control, and asking the control during that window
  // answers "no" and offers MapLibre paint sliders that cannot work.
  const clientRenderedRaster = spec.type === "mosaic";
  // The source's own extent, when one has been resolved (see
  // `ensureSourceBounds`). Read from the cache rather than taken as an argument
  // so every sync rebuilds the same layer, keeping `shouldUpdateStoreLayer`
  // stable instead of flip-flopping the metadata.
  const bounds =
    normalizeBounds((spec as { bounds?: unknown }).bounds) ?? sourceBounds.get(sourceId);
  return {
    id: sourceId,
    name: spec.name ?? sourceId,
    type: layerType,
    source: { type: layerType, sourceId },
    visible: spec.visible !== false,
    opacity: spec.opacity ?? 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      externalNativeLayer: true,
      identifiable: pixelIdentify,
      ...(pixelIdentify ? { pixelIdentify: true } : {}),
      ...(clientRenderedRaster ? { clientRenderedRaster: true } : {}),
      // Feeds the Layers panel's "Zoom to layer", which has nothing else to fit
      // for an external-native layer.
      ...(bounds ? { bounds } : {}),
      nativeLayerIds: [sourceId],
      sourceId,
      sourceIds: [sourceId],
      sourceKind: STORE_LAYER_SOURCE_KIND,
      // The renderer is owned by the control, so `source` intentionally holds
      // only its native id. Keep the authored reference on the mirror as well:
      // share readiness otherwise mistakes this hosted temporal layer for a
      // local/query layer with no recipient-openable source. `originalUrl` is
      // already a recognized, credential-scrubbed reference field.
      ...(authoredUrl ? { originalUrl: authoredUrl } : {}),
    },
  };
}

function removeAllTimeSliderStoreLayers(): void {
  const store = useAppStore.getState();
  const ids = store.layers
    .filter((layer) => layer.metadata.sourceKind === STORE_LAYER_SOURCE_KIND)
    .map((layer) => layer.id);
  for (const id of ids) {
    store.removeLayer(id);
    forgetSourceBounds(id);
    forgetCesiumGeoJson(id);
  }
}

provideTimeSliderRuntime({
  getActiveTimeSliderControl,
  getMountedTimeSliderControl,
  applyTimeSliderConfig,
  reconcileTimelineRange: reconcileBoundLayers,
});

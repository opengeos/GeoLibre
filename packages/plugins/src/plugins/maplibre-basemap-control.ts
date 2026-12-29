import { BASEMAP_CONTROL_PLUGIN_ID } from "../plugin-ids";
export { BASEMAP_CONTROL_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import {
  basemapToCesiumImagery,
  getGoogleMapsApiKey,
  getMapboxAccessToken,
  getProtomapsApiKey,
  useAppStore,
} from "@geolibre/core";
import {
  BasemapControl,
  DEFAULT_BASEMAPS,
  type BasemapChangeEvent,
  type BasemapDefinition,
  type BasemapControlEventPayload,
  type BasemapControlOptions,
  type ManagedRasterBasemap,
} from "maplibre-gl-basemap-control";
import { createPluginTranslator, pluginDisplayTitle } from "../plugin-i18n";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { applyBasemapCatalogPolicy } from "./basemap-catalog-policy";
import { installBasemapThumbnails } from "./basemap-thumbnails";
import { mountMapControlInPanel, unmountMapControlFromPanel } from "./dockable-map-control";
import { getControlMap, isCesiumHost } from "./style-map";

const basemapEnv = (
  import.meta as ImportMeta & {
    env?: Record<string, string | undefined>;
  }
).env;

/** Merge build-time and runtime environment variables (runtime wins). */
function getRuntimeEnvironment(): Record<string, string | undefined> {
  if (typeof window === "undefined") return basemapEnv ?? {};
  // __GEOLIBRE_RUNTIME_ENV__ is declared globally in @geolibre/core.
  return {
    ...(basemapEnv ?? {}),
    ...(window.__GEOLIBRE_RUNTIME_ENV__ ?? {}),
  };
}

/**
 * Traffic-overlay provider credentials (added in maplibre-gl-basemap-control
 * 0.6.0) read from runtime environment variables (set in Settings → Environment
 * Variables), so users opt in with their own keys. Google Traffic reuses the
 * same VITE_GOOGLE_MAPS_API_KEY that the Street View plugin reads. Returns empty
 * strings when unset, which the control treats as "no key" (the overlay then
 * surfaces a "Get a … API key" error rather than loading tiles).
 */
function getTrafficOverlayCredentials(): {
  googleMapsApiKey: string;
  tomtomApiKey: string;
  hereApiKey: string;
} {
  const env = getRuntimeEnvironment();
  return {
    googleMapsApiKey: getGoogleMapsApiKey(env) || "",
    tomtomApiKey: env.VITE_TOMTOM_API_KEY?.trim() || "",
    hereApiKey: env.VITE_HERE_API_KEY?.trim() || "",
  };
}

/**
 * Amazon Location credentials from runtime env, or null when no key is set.
 * Unlike the always-applied traffic keys above, these are applied only when a
 * key is actually configured, for two reasons: the user's primary way to enter
 * an Amazon key is the panel's API keys view (#837), so an unrelated env change
 * must not clobber a key typed there; and the region is omitted when unset so
 * the control keeps its own default region rather than GeoLibre hardcoding one.
 */
function getAmazonCredentials(): {
  amazonApiKey: string;
  awsRegion?: string;
} | null {
  const env = getRuntimeEnvironment();
  const amazonApiKey = env.VITE_AMAZON_LOCATION_API_KEY?.trim() || "";
  if (!amazonApiKey) return null;
  const awsRegion = env.VITE_AMAZON_LOCATION_AWS_REGION?.trim() || undefined;
  return awsRegion ? { amazonApiKey, awsRegion } : { amazonApiKey };
}

/**
 * Protomaps and Stadia Maps keys (both added in maplibre-gl-basemap-control
 * 0.13.0) from runtime env, keyed by the option name the control expects.
 * Protomaps reuses the same `VITE_PROTOMAPS_API_KEY` that GeoLibre's own
 * Protomaps basemaps read, so one key serves both.
 *
 * Applied with the same "only when set" rule as {@link getAmazonCredentials}:
 * both providers are also enterable in the panel's API keys view, and Stadia
 * additionally allows keyless access from allowlisted domains, so pushing empty
 * strings would clobber a key typed there for no gain.
 */
function getStyleProviderCredentials(): {
  protomapsApiKey?: string;
  stadiaApiKey?: string;
  mapboxAccessToken?: string;
  tiandituApiKey?: string;
} {
  const env = getRuntimeEnvironment();
  const protomapsApiKey = getProtomapsApiKey(env);
  const stadiaApiKey = env.VITE_STADIA_API_KEY?.trim() || undefined;
  // Mapbox styles need the user's own access token. Same "only when set" rule as
  // the others: the panel's API keys view has a Mapbox field, so pushing an
  // empty string would clobber a token typed there.
  const mapboxAccessToken = getMapboxAccessToken(env);
  // Tianditu (added in maplibre-gl-basemap-control 0.14.0) is the only basemap
  // provider in the catalog reachable from mainland China that also aligns with
  // WGS84 data, so its key gets the same env route as every other provider
  // rather than being panel-only.
  const tiandituApiKey = env.VITE_TIANDITU_API_KEY?.trim() || undefined;
  return {
    ...(protomapsApiKey ? { protomapsApiKey } : {}),
    ...(stadiaApiKey ? { stadiaApiKey } : {}),
    ...(mapboxAccessToken ? { mapboxAccessToken } : {}),
    ...(tiandituApiKey ? { tiandituApiKey } : {}),
  };
}

/**
 * The control's credential inputs (the API keys view and the inline field shown
 * beside a missing-key error share these wrapper classes), each mapped to the
 * `app.credentials` name the value is saved under and the control option it
 * seeds. The control keeps a typed key only in memory and emits no event for it,
 * so GeoLibre watches the inputs to keep keys across panel closes and restarts.
 * The names are stored in users' keychains: renaming one orphans saved keys.
 */
export const PANEL_CREDENTIAL_FIELDS = [
  {
    className: "basemap-control-carto-key",
    name: "carto",
    option: "cartoApiKey",
  },
  {
    className: "basemap-control-maptiler-key",
    name: "maptiler",
    option: "mapTilerApiKey",
  },
  {
    className: "basemap-control-mapbox-token",
    name: "mapbox",
    option: "mapboxAccessToken",
  },
  {
    className: "basemap-control-protomaps-key",
    name: "protomaps",
    option: "protomapsApiKey",
  },
  {
    className: "basemap-control-stadia-key",
    name: "stadia",
    option: "stadiaApiKey",
  },
  {
    className: "basemap-control-tianditu-key",
    name: "tianditu",
    option: "tiandituApiKey",
  },
  {
    className: "basemap-control-tomtom-key",
    name: "tomtom",
    option: "tomtomApiKey",
  },
  { className: "basemap-control-here-key", name: "here", option: "hereApiKey" },
  {
    className: "basemap-control-google-key",
    name: "google",
    option: "googleMapsApiKey",
  },
  {
    className: "basemap-control-amazon-key",
    name: "amazon",
    option: "amazonApiKey",
  },
  {
    className: "basemap-control-aws-region",
    name: "aws-region",
    option: "awsRegion",
  },
] as const satisfies readonly {
  className: string;
  name: string;
  option: keyof BasemapControlOptions;
}[];

type PanelCredentialOption = (typeof PANEL_CREDENTIAL_FIELDS)[number]["option"];

/** Keys the user saved in the panel, keyed by control option; unset ones are omitted. */
function getSavedPanelCredentials(
  app: GeoLibreAppAPI,
): Partial<Record<PanelCredentialOption, string>> {
  const saved: Partial<Record<PanelCredentialOption, string>> = {};
  for (const field of PANEL_CREDENTIAL_FIELDS) {
    const value = app.credentials?.get(field.name).trim();
    if (value) saved[field.option] = value;
  }
  return saved;
}

/**
 * Save every edit to a credential input through `app.credentials`, so a key
 * typed in the panel survives closing it and restarting the app. Clearing the
 * field deletes the saved key, letting an env-configured one apply again.
 * Returns a disposer.
 */
function persistPanelCredentials(
  app: GeoLibreAppAPI,
  container: HTMLElement,
  onBeforePersist: (option: PanelCredentialOption, value: string) => void,
  onPersistResult: (persisted: boolean) => void,
): () => void {
  const handleInput = (event: Event) => {
    const input = event.target as HTMLInputElement | null;
    const wrapper = input?.parentElement;
    if (!input || !wrapper) return;
    const field = PANEL_CREDENTIAL_FIELDS.find((f) => wrapper.classList.contains(f.className));
    if (!field) return;
    const trimmed = input.value.trim();
    // Update the tracked control credentials before notifying the host, so a
    // synchronous runtime-env refresh triggered by `app.credentials.set` sees
    // the new value and skips rebuilding the input the user is typing into.
    onBeforePersist(field.option, trimmed);
    const persisted = app.credentials ? app.credentials.set(field.name, trimmed) : true;
    onPersistResult(persisted);
  };
  container.addEventListener("input", handleInput);
  return () => container.removeEventListener("input", handleInput);
}

const STORAGE_NOTE_CLASS = "basemap-control-settings-storage-note";

/**
 * Show where the Basemaps API keys view persists credentials (OS keychain on
 * Tauri, browser localStorage on the web, or session-only when a write fails).
 * The upstream control rebuilds the panel body when switching into the API
 * keys view, so this observes the panel container and updates the note in place.
 */
function attachCredentialStorageNote(
  app: GeoLibreAppAPI,
  container: HTMLElement,
): { dispose: () => void; setSessionOnly: (sessionOnly: boolean) => void } {
  if (!app.credentials) {
    return { dispose: () => {}, setSessionOnly: () => {} };
  }
  const t = createPluginTranslator(app, BASEMAP_CONTROL_PLUGIN_ID);
  let sessionOnly = false;
  const noteText = () => {
    const location = app.credentials?.location();
    if (location === "session") {
      return t(
        "apiKeysStorageSession",
        "Keys entered here are kept in memory for this page session only, never in browser storage or project files. They are cleared when the page session ends and must be re-entered next session.",
      );
    }
    if (sessionOnly) {
      return t(
        "apiKeysStorageSessionOnly",
        "Credential storage is unavailable; keys entered here will last only until this session closes.",
      );
    }
    return location === "keychain"
      ? t(
          "apiKeysStorageKeychain",
          "Keys entered here are saved in your system keychain, never in project files.",
        )
      : t(
          "apiKeysStorageBrowser",
          "Keys entered here are saved in this browser's local storage, never in project files. Scripts running on this site can read local storage.",
        );
  };
  const syncNote = () => {
    const intro = container.querySelector<HTMLElement>(".basemap-control-settings-intro");
    if (!intro) return;
    let note = container.querySelector<HTMLElement>(`.${STORAGE_NOTE_CLASS}`);
    const text = noteText();
    if (!note) {
      note = container.ownerDocument.createElement("p");
      note.className = STORAGE_NOTE_CLASS;
      note.textContent = text;
      intro.insertAdjacentElement("afterend", note);
    } else if (note.textContent !== text) {
      note.textContent = text;
    }
  };
  syncNote();
  const observer =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          syncNote();
        })
      : null;
  observer?.observe(container, { childList: true, subtree: true });
  // linkedom's click handler may not trigger a stubbed MutationObserver in
  // unit tests, so also re-check right after a view toggle click.
  const handleClick = () => syncNote();
  container.addEventListener("click", handleClick);
  const handleModeChange = () => syncNote();
  if (typeof window !== "undefined") {
    window.addEventListener("geolibre:credential-storage-mode-changed", handleModeChange);
  }
  const stopLocale = app.onLocaleChange?.(() => syncNote());
  return {
    dispose: () => {
      observer?.disconnect();
      container.removeEventListener("click", handleClick);
      if (typeof window !== "undefined") {
        window.removeEventListener("geolibre:credential-storage-mode-changed", handleModeChange);
      }
      stopLocale?.();
    },
    setSessionOnly: (next) => {
      if (sessionOnly === next) return;
      sessionOnly = next;
      syncNote();
    },
  };
}

const PANEL_ID = "basemaps-panel";
let unregisterPanel: (() => void) | null = null;
let removeRuntimeEnvListener: (() => void) | null = null;

/**
 * User-facing strings the panel cannot translate itself. Defaults are English;
 * the desktop shell pushes translated values via {@link setBasemapControlLabels}
 * since this package is framework-agnostic and has no direct access to
 * react-i18next.
 */
export interface BasemapControlLabels {
  /**
   * Builds the confirmation shown before a style basemap replaces the stacked
   * raster basemaps, given the style basemap name and how many will be removed
   * (always at least one).
   */
  confirmStyleReplace: (basemapName: string, count: number) => string;
}

let labels: BasemapControlLabels = {
  confirmStyleReplace: (basemapName, count) =>
    count === 1
      ? `Switching to "${basemapName}" replaces the whole map style and will remove the stacked basemap you added. Continue?`
      : `Switching to "${basemapName}" replaces the whole map style and will remove the ${count} stacked basemaps you added. Continue?`,
};

/** Override the panel strings (called from the app layer with translated text). */
export function setBasemapControlLabels(next: Partial<BasemapControlLabels>): void {
  labels = { ...labels, ...next };
}

let basemapControl: BasemapControl | null = null;
/**
 * Credentials currently held by the live `basemapControl` instance (from its
 * constructor options, runtime-env updates, or direct typing in the panel).
 * Comparing against this before invoking upstream `set*` methods prevents a
 * redundant `_renderContent()` rebuild that would destroy an active API-key
 * input and drop focus while the user types.
 */
let appliedControlCredentials: Partial<Record<PanelCredentialOption, string>> = {};
let thumbnails: ReturnType<typeof installBasemapThumbnails> | null = null;
// GeoLibre layer ids of registered raster basemaps, keyed by basemap id. In
// multiple mode several raster basemaps can be registered at once.
const registeredRasterLayers = new Map<string, string>();
// The most recent style-basemap swap and the background style URL it replaced,
// so a failed provider style (e.g. an Amazon Location basemap with an invalid
// API key) can roll the background back instead of leaving a blank map. The
// control restores the previous basemap itself when that was one of its own
// style basemaps, but it cannot know GeoLibre's background style when the
// previous basemap was a stacked raster, so GeoLibre keeps this fallback. See
// opengeos/GeoLibre#913.
let styleChangeFallback: { attemptedUrl: string; previousUrl: string } | null = null;

/**
 * The live BasemapControl instance while the plugin is active, or null when it
 * is deactivated. Mirrors getActiveTimeSliderControl; used by tests to assert
 * the panel state seeded on (re)activation.
 */
export function getActiveBasemapControl(): BasemapControl | null {
  return basemapControl;
}

export const maplibreBasemapControlPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-basemap-control"),

  activate: (app: GeoLibreAppAPI) => {
    if (!getControlMap(app) || !app.registerRightPanel || !app.openRightPanel) return false;
    unregisterPanel = app.registerRightPanel({
      id: PANEL_ID,
      title: pluginDisplayTitle(app, BASEMAP_CONTROL_PLUGIN_ID, "Basemaps"),
      dock: "replace-style",
      defaultWidth: 340,
      deactivatePluginOnClose: true,
      render: (container) => {
        const initialCredentials = getProviderCredentials(app);
        const control = new BasemapControl(getBasemapControlOptions(app, initialCredentials));
        control.on("basemapchange", (event) => {
          handleBasemapChange(app, event);
        });
        control.on("basemapremove", (event) => {
          handleBasemapRemove(app, event);
        });
        control.on("error", (event) => {
          handleBasemapError(app, event);
        });
        const unmount = mountMapControlInPanel(app, control, container, () =>
          app.closeRightPanel?.(PANEL_ID),
        );
        if (!unmount) return;
        const storageNote = attachCredentialStorageNote(app, container);
        appliedControlCredentials = { ...initialCredentials };
        const stopPersistingCredentials = persistPanelCredentials(
          app,
          container,
          (option, value) => {
            appliedControlCredentials[option] = value;
          },
          (persisted) => {
            storageNote.setSessionOnly(!persisted);
          },
        );
        basemapControl = control;
        addRuntimeEnvListener(app);
        // Re-link raster basemap layers restored from a reopened project (or kept
        // from a previous activation in this session) so that a later switch to a
        // style basemap or a removal can unregister them (the module state does not
        // survive a new session).
        relinkRestoredRasterBasemaps();
        thumbnails?.dispose();
        thumbnails = installBasemapThumbnails(control);
        // Seed the fresh control instance with every basemap already on the map —
        // the active style basemap plus any stacked rasters we just relinked — so
        // the reopened panel highlights them as active and a re-click on a stacked
        // raster removes it. Without the raster ids the new instance only knows the
        // style basemap and shows restored overlays as inactive. When rasters are
        // stacked the map is in overlay mode, so restore that too.
        const activeStyleId = getBasemapIdForStyleUrl(app.getActiveBasemap());
        const stackedRasterIds = [...registeredRasterLayers.keys()];
        const activeBasemapIds = [
          ...new Set(
            [activeStyleId, ...stackedRasterIds].filter(
              (id): id is string => typeof id === "string",
            ),
          ),
        ];
        control.setState({
          activeBasemapId: activeStyleId,
          activeBasemapIds,
          ...(stackedRasterIds.length > 0 ? { allowMultiple: true } : {}),
        });
        control.expand();
        return () => {
          storageNote.dispose();
          stopPersistingCredentials();
          releaseControl();
          unmount();
        };
      },
    });
    if (!app.openRightPanel(PANEL_ID)) {
      unregisterPanel();
      unregisterPanel = null;
      return false;
    }
  },
  deactivate: (app: GeoLibreAppAPI) => {
    releaseControl();
    app.closeRightPanel?.(PANEL_ID);
    unregisterPanel?.();
    unregisterPanel = null;
  },
};

/** Detach the live control from the docked panel and drop its module state. */
function releaseControl(): void {
  if (!basemapControl) return;
  cleanupRuntimeEnvListener();
  // Closing the control must not throw away the stacked raster basemaps the
  // user assembled — they are real layers in the Layers panel. Keep them in
  // the store and only drop the module-level link tracking; a later
  // reactivation relinks them from the store via relinkRestoredRasterBasemaps
  // (the same path a reopened project takes). See #1113 follow-up.
  registeredRasterLayers.clear();
  thumbnails?.dispose();
  thumbnails = null;
  unmountMapControlFromPanel(basemapControl);
  basemapControl = null;
  appliedControlCredentials = {};
  // Drop any pending style-failure fallback so a later reactivation cannot
  // act on it against a fresh control instance.
  styleChangeFallback = null;
}

/**
 * Catalog providers whose tiles are served from mainland China. A deployment
 * that disabled the regional basemaps (`basemaps.regional: false`) drops them
 * from this panel too, so the switch has no back door here.
 */
const MAINLAND_CHINA_PROVIDERS = new Set(["amap", "tencent", "tianditu"]);

/**
 * Drop the basemaps served from mainland China from a catalog.
 *
 * @param basemaps - A basemap catalog, normally the control's `DEFAULT_BASEMAPS`.
 * @returns The catalog without the Amap, Tencent and Tianditu entries.
 */
export function withoutMainlandChinaBasemaps(
  basemaps: readonly BasemapDefinition[],
): BasemapDefinition[] {
  return basemaps.filter((basemap) => !MAINLAND_CHINA_PROVIDERS.has(basemap.provider));
}

/**
 * Whether the Cesium globe can render a catalog basemap. Every raster tile
 * source renders directly as an imagery layer, and style entries render when
 * {@link basemapToCesiumImagery} translates their URL to a concrete imagery
 * analogue (OpenFreeMap and supported Protomaps flavors) rather than falling
 * back to `"default"`. Unsupported vector-only styles and `vector-overlay`
 * entries (such as `mapbox-traffic`) are excluded.
 */
export function isCesiumSupportedBasemap(basemap: BasemapDefinition): boolean {
  if (basemap.source.type === "raster") return true;
  if (basemap.source.type === "style" || basemap.source.type === "vector-style") {
    return basemapToCesiumImagery(basemap.source.url).kind !== "default";
  }
  return false;
}

/**
 * The basemap catalog options: the control's defaults (filtered to globe-safe
 * raster and translated style basemaps on Cesium), plus Mapbox Standard on the
 * Mapbox renderer, minus the mainland-China providers when the deployment
 * disabled regional basemaps.
 *
 * @param app - The host app API.
 * @returns The `basemaps` / `includeDefaultBasemaps` options for the control.
 */
function getBasemapCatalogOptions(
  app: GeoLibreAppAPI,
): Pick<BasemapControlOptions, "basemaps" | "includeDefaultBasemaps"> {
  const blockRegional = useAppStore.getState().regionalBasemapPolicy === "block";
  // Catalog policy: license/terms annotations, keyless
  // Google fallback removal, unreviewed/strict-offline filtering. The
  // control therefore always receives an explicit catalog.
  const base = applyBasemapCatalogPolicy(
    blockRegional ? withoutMainlandChinaBasemaps(DEFAULT_BASEMAPS) : DEFAULT_BASEMAPS,
  );
  const isCesium = isCesiumHost(app);
  if (isCesium) {
    return {
      includeDefaultBasemaps: false,
      basemaps: base.filter(isCesiumSupportedBasemap),
    };
  }
  const extra: BasemapDefinition[] = app.getMapboxMap?.()
    ? [
        {
          id: "mapbox-standard",
          name: "Mapbox Standard",
          provider: "mapbox",
          type: "style",
          source: {
            type: "style",
            url: "https://api.mapbox.com/styles/v1/mapbox/standard?access_token={api-key}",
          },
        },
      ]
    : [];
  return {
    includeDefaultBasemaps: false,
    basemaps: [...base, ...extra],
  };
}

function getBasemapControlOptions(
  app: GeoLibreAppAPI,
  credentials = getProviderCredentials(app),
): BasemapControlOptions {
  return {
    ...getBasemapCatalogOptions(app),
    collapsed: false,
    // Not used for layout (the dock owns placement); the control still reads it
    // when it builds its hidden toggle.
    position: "top-left",
    title: "Basemaps",
    // Provider basemaps that need a key (the Google/TomTom/HERE traffic overlays
    // and the Amazon Location styles) authenticate with the user's own
    // credentials, read from runtime env. Unset keys are harmless: the basemap
    // just reports a missing-key error instead of loading tiles. Amazon is
    // spread only when its key is set, so an unset key leaves the control's own
    // region default in place.
    ...credentials,
    // A style basemap (e.g. OpenFreeMap 3D) swaps the whole map style and so
    // discards every stacked raster basemap. In stack mode that silently wiped
    // a carefully assembled stack, so confirm before the rasters are lost. See
    // issue #551.
    confirmStyleReplace: ({ basemap, replacedBasemapIds }) => {
      const count = replacedBasemapIds.length;
      // Nothing stacked to lose: never prompt (and avoids a "remove 0" message).
      if (count === 0) return true;
      // Native dialog, matching the existing window.confirm usage in the shell.
      // In a sandboxed cross-origin iframe (e.g. the Jupyter embed) confirm is
      // suppressed and returns false, so the switch is simply blocked there.
      // That fails safe: the stacked basemaps are kept and nothing is lost.
      return window.confirm(labels.confirmStyleReplace(basemap.name, count));
    },
  };
}

/**
 * Every provider credential the control is seeded with: runtime env first, then
 * the keys the user saved in the panel, which win (as the Mapillary plugin's
 * pasted token beats its env default).
 */
function getProviderCredentials(app: GeoLibreAppAPI) {
  return {
    ...getTrafficOverlayCredentials(),
    ...(getAmazonCredentials() ?? {}),
    ...getStyleProviderCredentials(),
    ...getSavedPanelCredentials(app),
  };
}

/**
 * Push updated provider keys into the live control when the user edits their
 * runtime environment variables, so a newly entered key takes effect without
 * reopening the project. The control's setters re-resolve tile templates in
 * place, so the panel state (and any stacked basemaps) is preserved.
 */
function addRuntimeEnvListener(app: GeoLibreAppAPI): void {
  if (removeRuntimeEnvListener || typeof window === "undefined") return;

  const handleRuntimeEnvChange = () => {
    if (!basemapControl) return;
    // A key saved in the panel still wins over env (see getProviderCredentials).
    // Only invoke upstream setters when a value actually changed: every setter
    // calls `_renderContent()`, which rebuilds the panel DOM and drops focus
    // from an API-key input the user is actively typing into.
    const credentials = getProviderCredentials(app);
    if ((appliedControlCredentials.googleMapsApiKey ?? "") !== credentials.googleMapsApiKey) {
      appliedControlCredentials.googleMapsApiKey = credentials.googleMapsApiKey;
      basemapControl.setGoogleMapsApiKey(credentials.googleMapsApiKey);
    }
    if ((appliedControlCredentials.tomtomApiKey ?? "") !== credentials.tomtomApiKey) {
      appliedControlCredentials.tomtomApiKey = credentials.tomtomApiKey;
      basemapControl.setTomTomApiKey(credentials.tomtomApiKey);
    }
    if ((appliedControlCredentials.hereApiKey ?? "") !== credentials.hereApiKey) {
      appliedControlCredentials.hereApiKey = credentials.hereApiKey;
      basemapControl.setHereApiKey(credentials.hereApiKey);
    }
    // The rest are pushed only when set, so an unrelated env change never clears
    // a key typed in the panel this session. The Amazon region is left undefined
    // when unset, keeping the control's own default.
    if (
      credentials.amazonApiKey &&
      (appliedControlCredentials.amazonApiKey !== credentials.amazonApiKey ||
        appliedControlCredentials.awsRegion !== credentials.awsRegion)
    ) {
      appliedControlCredentials.amazonApiKey = credentials.amazonApiKey;
      appliedControlCredentials.awsRegion = credentials.awsRegion;
      basemapControl.setAmazonCredentials(credentials.amazonApiKey, credentials.awsRegion);
    }
    if (
      credentials.protomapsApiKey &&
      appliedControlCredentials.protomapsApiKey !== credentials.protomapsApiKey
    ) {
      appliedControlCredentials.protomapsApiKey = credentials.protomapsApiKey;
      basemapControl.setProtomapsApiKey(credentials.protomapsApiKey);
    }
    if (
      credentials.stadiaApiKey &&
      appliedControlCredentials.stadiaApiKey !== credentials.stadiaApiKey
    ) {
      appliedControlCredentials.stadiaApiKey = credentials.stadiaApiKey;
      basemapControl.setStadiaApiKey(credentials.stadiaApiKey);
    }
    if (
      credentials.mapboxAccessToken &&
      appliedControlCredentials.mapboxAccessToken !== credentials.mapboxAccessToken
    ) {
      appliedControlCredentials.mapboxAccessToken = credentials.mapboxAccessToken;
      basemapControl.setMapboxAccessToken(credentials.mapboxAccessToken);
    }
    if (
      credentials.tiandituApiKey &&
      appliedControlCredentials.tiandituApiKey !== credentials.tiandituApiKey
    ) {
      appliedControlCredentials.tiandituApiKey = credentials.tiandituApiKey;
      basemapControl.setTiandituApiKey(credentials.tiandituApiKey);
    }
  };

  const handleSessionCleared = () => {
    if (!basemapControl) return;
    // Re-sync every provider key including cleared (`""`) values so a bfcache
    // restore cannot keep using expired session-only keys held by the control.
    const credentials = getProviderCredentials(app);
    const nextGoogle = credentials.googleMapsApiKey ?? "";
    if ((appliedControlCredentials.googleMapsApiKey ?? "") !== nextGoogle) {
      appliedControlCredentials.googleMapsApiKey = nextGoogle;
      basemapControl.setGoogleMapsApiKey(nextGoogle);
    }
    const nextTomTom = credentials.tomtomApiKey ?? "";
    if ((appliedControlCredentials.tomtomApiKey ?? "") !== nextTomTom) {
      appliedControlCredentials.tomtomApiKey = nextTomTom;
      basemapControl.setTomTomApiKey(nextTomTom);
    }
    const nextHere = credentials.hereApiKey ?? "";
    if ((appliedControlCredentials.hereApiKey ?? "") !== nextHere) {
      appliedControlCredentials.hereApiKey = nextHere;
      basemapControl.setHereApiKey(nextHere);
    }
    const nextAmazon = credentials.amazonApiKey ?? "";
    if (
      (appliedControlCredentials.amazonApiKey ?? "") !== nextAmazon ||
      appliedControlCredentials.awsRegion !== credentials.awsRegion
    ) {
      appliedControlCredentials.amazonApiKey = nextAmazon;
      appliedControlCredentials.awsRegion = credentials.awsRegion;
      basemapControl.setAmazonCredentials(nextAmazon, credentials.awsRegion);
    }
    const nextProtomaps = credentials.protomapsApiKey ?? "";
    if ((appliedControlCredentials.protomapsApiKey ?? "") !== nextProtomaps) {
      appliedControlCredentials.protomapsApiKey = nextProtomaps;
      basemapControl.setProtomapsApiKey(nextProtomaps);
    }
    const nextStadia = credentials.stadiaApiKey ?? "";
    if ((appliedControlCredentials.stadiaApiKey ?? "") !== nextStadia) {
      appliedControlCredentials.stadiaApiKey = nextStadia;
      basemapControl.setStadiaApiKey(nextStadia);
    }
    const nextMapbox = credentials.mapboxAccessToken ?? "";
    if ((appliedControlCredentials.mapboxAccessToken ?? "") !== nextMapbox) {
      appliedControlCredentials.mapboxAccessToken = nextMapbox;
      basemapControl.setMapboxAccessToken(nextMapbox);
    }
    const nextTianditu = credentials.tiandituApiKey ?? "";
    if ((appliedControlCredentials.tiandituApiKey ?? "") !== nextTianditu) {
      appliedControlCredentials.tiandituApiKey = nextTianditu;
      basemapControl.setTiandituApiKey(nextTianditu);
    }
  };

  window.addEventListener("geolibre:runtime-env-change", handleRuntimeEnvChange);
  window.addEventListener("geolibre:session-credentials-cleared", handleSessionCleared);
  removeRuntimeEnvListener = () => {
    window.removeEventListener("geolibre:runtime-env-change", handleRuntimeEnvChange);
    window.removeEventListener("geolibre:session-credentials-cleared", handleSessionCleared);
  };
}

function cleanupRuntimeEnvListener(): void {
  removeRuntimeEnvListener?.();
  removeRuntimeEnvListener = null;
}

function handleBasemapChange(app: GeoLibreAppAPI, event: BasemapControlEventPayload): void {
  // Narrows the BasemapControlEventPayload union so event.basemap is accessible.
  if (event.type !== "basemapchange") return;
  // Any fresh user selection (a different style, or a raster overlay) supersedes
  // a pending style-failure fallback, so drop it here before the early returns
  // below. The control's own rollback carries `restored` and must keep it.
  if (!event.restored) styleChangeFallback = null;
  const { source } = event.basemap;
  if (source.type === "raster") {
    registerRasterBasemap(app, event.basemap, event);
    return;
  }
  // Only a style/vector-style basemap actually replaces the whole map style
  // (and so drops every managed raster overlay). Bail out on any other type
  // before touching the layer manager, so an unrecognized future source type
  // does not evict the raster overlays without replacing the style.
  if (source.type !== "style" && source.type !== "vector-style") return;
  thumbnails?.pause();
  // Provider style basemaps (Amazon Location, MapTiler, Mapbox, ...) carry a
  // templated source.url with `{api-key}`/`{aws-region}` placeholders that the
  // control substitutes from the user's credentials. Apply the resolved URL the
  // control reports rather than the raw template, which would otherwise reach
  // MapLibre unsubstituted and fail to load, blanking the map. Plain style
  // basemaps have no placeholders and report no resolvedStyleUrl, so fall back
  // to source.url. See opengeos/GeoLibre#913.
  const styleUrl = event.resolvedStyleUrl ?? source.url;
  // Remember the background to roll back to if this style fails to load, but not
  // for the control's own rollback event (which carries `restored`), so a failed
  // swap's fallback survives the rollback that follows it.
  if (!event.restored) {
    styleChangeFallback = {
      attemptedUrl: styleUrl,
      previousUrl: app.getActiveBasemap(),
    };
  }
  unregisterAllRasterBasemaps(app);
  app.setBasemap(styleUrl);
}

// Roll the background style back when a provider style basemap fails to load
// (e.g. an invalid API key 403s its tiles). The control restores the previous
// basemap itself when that was one of its own style basemaps; this backstop
// covers the case it cannot — when the replaced background was a GeoLibre style
// the control does not own (the user had a raster basemap stacked on top). Only
// acts when the failed style is still applied, so it never clobbers a newer
// successful change. See opengeos/GeoLibre#913.
function handleBasemapError(app: GeoLibreAppAPI, event: BasemapControlEventPayload): void {
  if (event.type !== "error") return;
  const fallback = styleChangeFallback;
  if (!fallback) return;
  styleChangeFallback = null;
  if (app.getActiveBasemap() !== fallback.attemptedUrl) return;
  if (fallback.previousUrl && fallback.previousUrl !== fallback.attemptedUrl) {
    app.setBasemap(fallback.previousUrl);
  }
}

function handleBasemapRemove(app: GeoLibreAppAPI, event: BasemapControlEventPayload): void {
  // Narrows the BasemapControlEventPayload union so event.basemap is accessible.
  if (event.type !== "basemapremove") return;
  const layerId = registeredRasterLayers.get(event.basemap.id);
  if (!layerId) return;
  app.unregisterExternalNativeLayer?.(layerId);
  registeredRasterLayers.delete(event.basemap.id);
}

function registerRasterBasemap(
  app: GeoLibreAppAPI,
  basemap: BasemapDefinition,
  event: BasemapChangeEvent,
): void {
  if (basemap.source.type !== "raster") return;
  const managedRaster = getManagedRaster(event, basemap);
  if (!managedRaster || !app.registerExternalNativeLayer) return;

  const layerId = `basemap-${basemap.id}`;
  // In replace mode the control keeps a single raster basemap, so drop any
  // other registered raster basemaps. In add mode they stack, so keep them; if
  // this basemap is already registered (a duplicate add event), there is
  // nothing to do.
  if (event.mode !== "add") {
    unregisterRasterBasemapsExcept(app, basemap.id);
  } else if (registeredRasterLayers.has(basemap.id)) {
    return;
  }

  // Keep the provider-resolved source so Mapbox, MapLibre and Cesium can
  // restore the adopted layer without requesting literal credential placeholders.
  const nativeSource = getControlMap(app)?.getStyle()?.sources[managedRaster.sourceId];
  app.registerExternalNativeLayer({
    id: layerId,
    name: basemap.name,
    type: "raster",
    source: {
      attribution: basemap.attribution,
      maxzoom: basemap.source.maxzoom,
      minzoom: basemap.source.minzoom,
      scheme: basemap.source.scheme,
      sourceId: managedRaster.sourceId,
      tileSize: basemap.source.tileSize ?? 256,
      tiles:
        nativeSource?.type === "raster" && nativeSource.tiles
          ? nativeSource.tiles
          : basemap.source.tiles,
      type: "raster",
    },
    nativeLayerIds: [managedRaster.layerId],
    sourceId: managedRaster.sourceId,
    sourceIds: [managedRaster.sourceId],
    beforeId: managedRaster.beforeId,
    metadata: {
      basemapId: basemap.id,
      basemapProvider: basemap.provider,
      category: basemap.category,
      externalNativeLayer: true,
      identifiable: false,
      sourceKind: "maplibre-basemap-control",
      // Tile URL template lives in metadata, not sourcePath, which is reserved
      // for local file paths (GeoJSON, FlatGeobuf, etc.).
      tileType: "raster",
      tileUrl: basemap.source.tiles.length > 0 ? basemap.source.tiles[0] : undefined,
    },
  });
  registeredRasterLayers.set(basemap.id, layerId);
}

function unregisterAllRasterBasemaps(app: GeoLibreAppAPI): void {
  for (const layerId of registeredRasterLayers.values()) {
    app.unregisterExternalNativeLayer?.(layerId);
  }
  registeredRasterLayers.clear();
}

function unregisterRasterBasemapsExcept(app: GeoLibreAppAPI, keepBasemapId: string): void {
  // Snapshot the entries so deleting from the Map mid-loop is safe.
  for (const [basemapId, layerId] of [...registeredRasterLayers.entries()]) {
    if (basemapId === keepBasemapId) continue;
    app.unregisterExternalNativeLayer?.(layerId);
    registeredRasterLayers.delete(basemapId);
  }
}

function relinkRestoredRasterBasemaps(): void {
  if (registeredRasterLayers.size > 0) return;
  const restored = useAppStore
    .getState()
    .layers.filter((layer) => layer.metadata?.sourceKind === "maplibre-basemap-control");
  for (const layer of restored) {
    const basemapId = layer.metadata?.basemapId;
    if (typeof basemapId === "string") {
      registeredRasterLayers.set(basemapId, layer.id);
    } else if (layer.id.startsWith("basemap-")) {
      // Fallback for projects saved before basemapId was stored in metadata.
      // The layer id is deterministic (`basemap-${basemap.id}`), so the
      // original basemap id can be recovered by stripping the prefix.
      registeredRasterLayers.set(layer.id.slice("basemap-".length), layer.id);
    }
  }
}

function getManagedRaster(
  event: BasemapChangeEvent,
  basemap: BasemapDefinition,
): ManagedRasterBasemap | null {
  if (event.managedRaster) {
    return event.managedRaster;
  }

  // Fallback for library versions that omit `managedRaster` on the event. These
  // ids must mirror the native source/layer ids maplibre-gl-basemap-control
  // creates: `${CONTROL_SOURCE_PREFIX}-${id}` for the source and the bare
  // `${id}` for the layer (CONTROL_LAYER_PREFIX is empty). Verified against
  // maplibre-gl-basemap-control@0.2.2.
  return {
    sourceId: `maplibre-basemap-control-source-${basemap.id}`,
    layerId: basemap.id,
    beforeId: normalizeBeforeId(event.state.beforeId),
  };
}

function normalizeBeforeId(value: string | undefined | null): string | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
  return trimmed;
}

function getBasemapIdForStyleUrl(url: string): string | undefined {
  // Match both native Mapbox URLs from older projects and resolved catalog URLs.
  const normalize = (value: string) =>
    value.split("?")[0].replace("mapbox://styles/", "https://api.mapbox.com/styles/v1/");
  if (normalize(url) === "https://api.mapbox.com/styles/v1/mapbox/standard")
    return "mapbox-standard";
  const match = DEFAULT_BASEMAPS.find(
    ({ source }) =>
      (source.type === "style" || source.type === "vector-style") &&
      normalize(source.url) === normalize(url),
  );
  if (match) return match.id;
  if (url === "https://tiles.openfreemap.org/styles/positron") {
    return "openfreemap-positron";
  }
  if (url === "https://tiles.openfreemap.org/styles/bright") {
    return "openfreemap-bright";
  }
  if (url === "https://tiles.openfreemap.org/styles/liberty") {
    return "openfreemap-liberty";
  }
  if (url === "https://tiles.openfreemap.org/styles/dark") {
    return "openfreemap-dark";
  }
  if (url === "https://tiles.openfreemap.org/styles/fiord") {
    return "openfreemap-fiord";
  }
  return undefined;
}

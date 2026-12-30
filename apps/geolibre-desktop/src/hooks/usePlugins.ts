import { BUILT_IN_PLUGINS } from "@geolibre/plugins/builtin-plugins";
import { builtInPluginMetadata } from "@geolibre/plugins/builtin-plugin-metadata";
import { configureHostPluginModule as configureBuiltInPluginModule } from "../lib/configure-plugin-module";
import { setOverpassEndpoint } from "@geolibre/plugins/osm-downloader-api";
import { useAppStore } from "@geolibre/core";
import { buildProjectEgressSnapshot } from "../lib/build-project-snapshot";
import { reserveBuiltInPluginIds } from "../lib/plugin-registry";
import { ensurePluginBlocklistLoaded, hasPluginBlocklistEntries } from "../lib/plugin-blocklist";
import {
  addRasterToMap,
  readRasterWindow,
  setRasterRenderEngine,
} from "@geolibre/plugins/maplibre-raster";
import {
  PluginManager,
  registerRightPanel,
  unregisterRightPanel,
  openRightPanel,
  collapseRightPanel,
  closeRightPanel,
  getActiveRightPanel,
  setActiveRightPanelDock,
  getActiveRightPanelDock,
  registerAssistantTool,
  registerAssistantToolSpec,
  registerAssistantGuidance,
  registerToolbarMenu,
  unregisterToolbarMenu,
  registerMenuContribution,
  unregisterMenuContribution,
  registerFileHandler,
  unregisterFileHandler,
  registerFloatingPanel,
  unregisterFloatingPanel,
  openFloatingPanel,
  closeFloatingPanel,
  getOpenFloatingPanels,
  isPluginEngineSupported,
  PluginApiIncompatibleError,
  assertPluginApiCompatible,
  checkPluginApiCompatibility,
  resolveHostPluginApiVersion,
  setLocalizedErrorTranslator,
} from "@geolibre/plugins/runtime";
import {
  openControlPanel as openPluginControlPanel,
  closeControlPanel as closePluginControlPanel,
  isControlPanelVisible as isPluginControlPanelVisible,
} from "@geolibre/plugins/control-panels";
import {
  closeOverviewMapPanel,
  isOverviewMapPanelVisible,
  openOverviewMapPanel,
} from "../lib/overview-map-control";
import {
  addZarrRasterLayer,
  queryZarrLayer,
  setZarrLayerSelector,
  setZarrLocalStoreProvider,
  addLidarLayerFromUrl,
  addLidarLayerFromBytes,
} from "@geolibre/plugins/component-helpers";
import {
  buildSelectorTimeBinding,
  registerTemporalLayer,
  unregisterTemporalLayer,
} from "@geolibre/plugins/temporal-layers";
import {
  getTimelineState,
  isTimeSliderIdle,
  setTimelinePlaying,
  setTimelineRange,
  clearTimelineRange,
  setTimelineGranularity,
  setTimelineTime,
  subscribeTimeline,
} from "@geolibre/plugins/time-slider-state";
import { setPluginDeckLayers } from "@geolibre/plugins/shared-deck-overlay";
import {
  TIME_SLIDER_PLUGIN_ID,
  SWIPE_PLUGIN_ID,
  DIRECTIONS_PLUGIN_ID,
  REVERSE_GEOCODE_PLUGIN_ID,
  EFFECTS_PLUGIN_ID,
  GEO_EDITOR_PLUGIN_ID,
  LAYER_CONTROL_PLUGIN_ID,
} from "@geolibre/plugins/plugin-ids";
import { type TemporalLayerAdapter, type EffectsSettings } from "@geolibre/plugins";
import {
  DEFAULT_EFFECTS_SETTINGS,
  normalizeEffectsSettings,
  effectsSettingsEqual,
} from "@geolibre/plugins/effects-settings";
import { registerSentinel2CompositeProtocol } from "@geolibre/plugins/sentinel2-composite";
import { registerStacRenderProtocol } from "@geolibre/plugins/stac-render";
import { getControlMap } from "@geolibre/plugins/style-map";
import { registerJaxaEarthProtocol } from "@geolibre/plugins/jaxa-earth-api";
import {
  getGeometryEditTargetLayerId,
  getLastGeometryEditEnd,
  subscribeGeometryEdit,
  startLayerGeometryEdit,
} from "@geolibre/plugins/geo-editor-state";
import { getDeploymentPolicy, readDeploymentEnvValue } from "../lib/deployment-env";
import type { DeploymentPolicy } from "../lib/deployment-policy";
import { useDeploymentPolicy, useDeploymentPolicyRevision } from "./useDeploymentPolicy";
import {
  evaluatePlugin,
  getDisabledBuiltInPluginIds,
  type PluginPolicyDenial,
} from "../lib/plugin-policy";
import { fetchPluginRegistryShared } from "../lib/plugin-registry";
import { bundleFromZipBytes, isExternalPluginManifest } from "../lib/plugin-archive-unpack";
import { getPrimaryCesiumControlHost, type CesiumEngine, type MapEngine } from "@geolibre/map";
import type {
  GeoLibreAppAPI,
  GeoLibreExternalPluginManifest,
  GeoLibreMapControlPosition,
  GeoLibrePlugin,
} from "@geolibre/plugins";
import { invoke } from "@tauri-apps/api/core";
import i18next from "i18next";
import { readFile } from "@tauri-apps/plugin-fs";
import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { bundledPluginManifestPaths } from "virtual:bundled-plugins";
import {
  assertBundleNotBlocklisted,
  installWebPluginArchive,
  isFilesystemPluginLoaded,
  listInstalledDesktopPlugins,
  listInstalledWebPlugins,
  loadExternalPlugins,
  reloadExternalUrlPlugin,
  uninstallDesktopPluginArchive,
  uninstallWebPlugin,
  unloadFilesystemPlugin,
  unloadPolicyDeniedExternalPlugins,
  unloadRemovedUrlPlugins,
  type HeldBackPluginBundle,
  type InstalledWebPlugin,
  PluginPolicyError,
} from "../lib/external-plugins";
import { appendDiagnostic } from "../lib/diagnostics";
import { notify } from "../lib/notify";
import {
  arcgisAuthErrorKey,
  arcgisLayerTokenProvider,
  getArcGISAccessToken,
  loadArcGISClientId,
  normalizeArcGISPortalUrl,
  signInToArcGIS,
  signOutOfArcGIS,
  useArcGISAuthStore,
} from "../lib/arcgis-oauth";
import { pickZarrDirectory, zarrDirectoryPickerSupported } from "../lib/zarr-directory-picker";
import { partitionProjectPluginManifestUrls } from "../lib/plugin-trust";
import i18n from "../i18n";
import { pluginCredentialHost } from "../lib/plugin-credentials";
import { startPluginMapRecording } from "../lib/plugin-map-recording";
import { setTimeSliderOpenedByBinding, shouldCloseTimeSliderDock } from "../lib/time-slider-dock";
import { mergeStringLists } from "../lib/string-lists";
import { saveBinaryFileWithFallback } from "../lib/tauri-io";
import { createAppAPI as buildAppAPI, isTauriRuntime, type AppApiHost } from "../lib/app-api";
import { useDesktopSettingsStore } from "./useDesktopSettings";
import { isPluginVisible } from "../lib/ui-profile";
import type { ActivatablePlugin } from "../lib/assistant/plugin-activation";
import { createSettleGate } from "../lib/settle-gate";
import { ensurePluginStylesLoaded } from "../lib/lazy-plugin-styles";
import { queryOvertureFeaturesDeferred } from "../lib/overture-query-deferred";

/** Records a plugin failure in the diagnostics panel without crashing the app. */
export function reportPluginError(pluginId: string, action: string, error: unknown): void {
  const normalized = error instanceof Error ? error : new Error(String(error));
  appendDiagnostic({
    category: "runtime",
    level: "error",
    message: `Plugin "${pluginId}" failed to ${action}: ${normalized.message}`,
    detail: normalized.stack,
    source: `plugin:${pluginId}`,
  });
}

const manager = new PluginManager();
manager.onBeforeActivate((pluginId) => {
  void ensurePluginStylesLoaded(pluginId);
});
manager.onActivationError((pluginId, error) => {
  reportPluginError(pluginId, "activate", error);
});

/**
 * Seeds the GeoLens plugin's default server URL from the deployment settings.
 * Called once at startup after deployment.json has been applied, not at import
 * time, because the policy is fetched while this module loads.
 */
export function initGeoLensDefaultUrl(): void {
  const configuredUrl = readDeploymentEnvValue("VITE_GEOLENS_DEFAULT_URL");
  configureBuiltInPluginModule("geolens", {
    "host:setGeoLensDefaultServerUrl": ({ setGeoLensDefaultServerUrl }) =>
      setGeoLensDefaultServerUrl(configuredUrl),
  });
}

/**
 * Seeds the OSM downloader's Overpass endpoint from the deployment settings
 * (`osm.overpassUrl`). Called at startup next to {@link initGeoLensDefaultUrl},
 * once deployment.json has been applied. Unset keeps the built-in default.
 */
export function initOverpassEndpoint(): void {
  setOverpassEndpoint(readDeploymentEnvValue("VITE_GEOLIBRE_OVERPASS_URL"));
}

/** Current registered plugin ids (built-in plus loaded external plugins). */
export function getRegisteredPluginIds(): string[] {
  return manager.list().map((plugin) => plugin.id);
}

const BUILT_IN_PLUGIN_ID_SET: ReadonlySet<string> = new Set(
  BUILT_IN_PLUGINS.map(({ metadata }) => metadata.id),
);

/**
 * Applies `plugins.disabledBuiltins` from the active deployment policy to the
 * shared plugin manager. Called once during startup (before the first render)
 * and again whenever a group deployment policy is applied or cleared.
 *
 * Only built-in plugin ids are honoured here; external plugins remain governed
 * by `plugins.blocked` and `plugins.allowed`.
 */
export function initBuiltInPluginPolicy(app?: GeoLibreAppAPI): void {
  const disabledIds = getDisabledBuiltInPluginIds(getDeploymentPolicy(), BUILT_IN_PLUGIN_ID_SET);
  manager.setDisabledPlugins(disabledIds, app);
  if (app && manager.isDisabled(LAYER_CONTROL_PLUGIN_ID)) {
    app.setBuiltInMapControlVisible("layer-control", false);
  }
}

for (const registration of BUILT_IN_PLUGINS) manager.registerLazy(registration);
reserveBuiltInPluginIds(BUILT_IN_PLUGINS.map(({ metadata }) => metadata.id));

/**
 * Built-in plugins a `?plugin=` deep link may not activate: they send what the
 * user clicks to a public third-party server, so they stay behind the one-time
 * consent notice the toolbar shows (see `useConsentGatedActions`).
 */
const CONSENT_GATED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  DIRECTIONS_PLUGIN_ID,
  REVERSE_GEOCODE_PLUGIN_ID,
]);

/** Ids of the built-in plugins a `?plugin=` deep link may activate. */
export const DEEP_LINKABLE_PLUGIN_IDS: readonly string[] = BUILT_IN_PLUGINS.map(
  ({ metadata }) => metadata.id,
).filter((id) => !CONSENT_GATED_PLUGIN_IDS.has(id));

// The Timelapse plugin records the map to a video blob but cannot depend on
// the app's Tauri I/O helpers, so the save step (native dialog under Tauri,
// download in the browser) is injected here once at startup.
configureBuiltInPluginModule("timelapse", {
  "host:setTimelapseVideoSaver": ({ setTimelapseVideoSaver }) =>
    setTimelapseVideoSaver((blob, { defaultName, extension, mimeType }) =>
      saveBinaryFileWithFallback(blob, {
        defaultName,
        filters: [{ name: "Video", extensions: [extension] }],
        browserTypes: [
          {
            description: "Video",
            accept: { [mimeType.split(";")[0]]: [`.${extension}`] },
          },
        ],
        mimeType,
      }),
    ),
});

// The point cloud annotator exports LAS files but cannot depend on the app's
// Tauri I/O helpers, so the binary save is injected here like the timelapse's.
configureBuiltInPluginModule("point-cloud-annotation", {
  "host:setPointCloudAnnotationFileSaver": ({ setPointCloudAnnotationFileSaver }) =>
    setPointCloudAnnotationFileSaver((bytes, { defaultName, extension, mimeType, description }) =>
      saveBinaryFileWithFallback(bytes, {
        defaultName,
        filters: [{ name: description, extensions: [extension] }],
        browserTypes: [{ description, accept: { [mimeType]: [`.${extension}`] } }],
        mimeType,
      }),
    ),
});

// The point cloud annotator pre-labels with Whitebox LiDAR classifiers run by
// the in-browser WASM runner, which lives in the processing package the
// plugins package cannot import; loaded on first use to stay off startup.
configureBuiltInPluginModule("point-cloud-annotation", {
  "host:setPointCloudPrelabelRunner": ({ setPointCloudPrelabelRunner }) =>
    setPointCloudPrelabelRunner(async (toolId, parameters, las) => {
      const { runWhiteboxToolWasm } = await import("@geolibre/processing");
      const job = await runWhiteboxToolWasm({
        tool_id: toolId,
        parameters,
        layer_inputs: {
          input: { name: "input.las", kind: "lidar_in", bytes: las },
        },
        tool: {
          id: toolId,
          params: [
            { name: "input", kind: "lidar_in", required: true },
            { name: "output", kind: "lidar_out", required: true },
            ...Object.keys(parameters).map((name) => ({ name, kind: "string" })),
          ],
        },
      });
      const output = job.outputs.output;
      if (job.status !== "succeeded" || !(output instanceof Uint8Array)) {
        throw new Error(job.error || job.messages.slice(-1)[0] || `${toolId} failed`);
      }
      return output;
    }),
});

// The point cloud annotator writes a whole local file with its saved labels
// through the sidecar's /pointcloud job; the client lives in the processing
// package, loaded on first use.
configureBuiltInPluginModule("point-cloud-annotation", {
  "host:setPointCloudLabelWriter": ({ setPointCloudLabelWriter }) =>
    setPointCloudLabelWriter({
      available: async () => {
        const { fetchPointCloudStatus } = await import("@geolibre/processing");
        try {
          return (await fetchPointCloudStatus()).available;
        } catch {
          return false;
        }
      },
      write: async ({ inputPath, outputPath, labels, instances }) => {
        const { fetchConversionJob, runPointCloudApplyLabels } =
          await import("@geolibre/processing");
        let job = await runPointCloudApplyLabels({
          input_path: inputPath,
          output_path: outputPath,
          labels,
          instances,
        });
        // A long rewrite outlives a brief sidecar hiccup: retry a failed poll a
        // few times before giving up (the job keeps running on the server).
        let failures = 0;
        while (job.status === "pending" || job.status === "running") {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          try {
            job = await fetchConversionJob(job.id);
            failures = 0;
          } catch (error) {
            if (++failures >= 5) throw error;
          }
        }
        if (job.status !== "succeeded") {
          throw new Error(job.error || job.messages.slice(-1)[0] || "The point cloud job failed");
        }
        const result = (job.result ?? {}) as {
          points?: number;
          relabelled?: number;
          instanced?: number;
        };
        return {
          points: result.points ?? 0,
          relabelled: result.relabelled ?? 0,
          instanced: result.instanced ?? 0,
        };
      },
    }),
});

// The ArcGIS Portal plugin browses a signed-in portal. Sign-in lives in the
// app (lib/arcgis-oauth.ts), so the plugin shares the session Add Data uses.
configureBuiltInPluginModule("arcgis-portal", {
  "host:setArcGisPortalAuth": ({ setArcGisPortalAuth }) =>
    setArcGisPortalAuth({
      connections: () => Object.values(useArcGISAuthStore.getState().connections),
      subscribe: (listener) =>
        useArcGISAuthStore.subscribe((state, previous) => {
          if (state.connections !== previous.connections) listener();
        }),
      normalizePortalUrl: normalizeArcGISPortalUrl,
      clientId: loadArcGISClientId,
      signIn: (portalUrl, clientId) => signInToArcGIS({ portalUrl, clientId }),
      signOut: (portal) => signOutOfArcGIS(portal),
      getToken: getArcGISAccessToken,
      tokenProvider: (portal) => arcgisLayerTokenProvider(portal, (key) => i18n.t(key)),
      errorMessage: (error) => {
        const key = arcgisAuthErrorKey(error);
        return key ? i18n.t(key) : error instanceof Error ? error.message : String(error);
      },
    }),
});

// Errors that plugin library code throws for the UI (LocalizedError) translate
// themselves through this when they are raised.
setLocalizedErrorTranslator((key, defaultValue, params) =>
  (i18n.t as (key: string, options: Record<string, unknown>) => string)(key, {
    ...params,
    defaultValue,
  }),
);

// The Earthdata GIS plugin exports an ArcGIS service as a plain GeoTIFF but
// cannot re-encode it: ArcGIS has no COG output (`format=cog` falls back to
// PNG, and `format=tiff` returns a tiled file with no overviews), and the
// plugins package owns neither the COG encoder nor the app's file dialogs. Both
// are injected here once at startup, mirroring setTimelapseVideoSaver.
configureBuiltInPluginModule("earthdata-gis", {
  "host:setEarthdataCogSaver": ({ setEarthdataCogSaver }) =>
    setEarthdataCogSaver(async (geoTiffBytes, defaultName) => {
      // Imported on demand so the COG encoder's WASM is only fetched when a user
      // actually downloads one.
      const { convertGeoTiffToCog } = await import("@geolibre/processing");
      const cogBytes = await convertGeoTiffToCog(geoTiffBytes);
      const saved = await saveBinaryFileWithFallback(cogBytes, {
        defaultName,
        filters: [{ name: "Cloud Optimized GeoTIFF", extensions: ["tif"] }],
        browserTypes: [
          {
            description: "Cloud Optimized GeoTIFF",
            accept: { "image/tiff": [".tif"] },
          },
        ],
        mimeType: "image/tiff",
      });
      return saved !== null;
    }),
});

// The Satellite Embeddings plugin builds clipped GeoTIFFs in memory; saving
// them needs the app's file dialogs, injected the same way.
configureBuiltInPluginModule("satellite-embeddings", {
  "host:setSatelliteEmbeddingsFileSaver": ({ setSatelliteEmbeddingsFileSaver }) =>
    setSatelliteEmbeddingsFileSaver((blob, { defaultName, extension, mimeType, description }) =>
      saveBinaryFileWithFallback(blob, {
        defaultName,
        filters: [{ name: description, extensions: [extension] }],
        browserTypes: [{ description, accept: { [mimeType]: [`.${extension}`] } }],
        mimeType,
      }),
    ),
});

// Sentinel-2 Explorer composites are tiles of a MapLibre protocol; register it
// up front so a saved project's composite layers draw before the plugin opens.
registerSentinel2CompositeProtocol();
registerStacRenderProtocol();

// JAXA Earth layers are tiles of a MapLibre protocol too; the JAXA module
// itself loads on the first tile.
registerJaxaEarthProtocol();

// The Fields of the World plugin saves tile GeoParquet and GeoJSON files the
// same way.
configureBuiltInPluginModule("fields-of-the-world", {
  "host:setFieldsOfTheWorldFileSaver": ({ setFieldsOfTheWorldFileSaver }) =>
    setFieldsOfTheWorldFileSaver((blob, { defaultName, extension, mimeType, description }) =>
      saveBinaryFileWithFallback(blob, {
        defaultName,
        filters: [{ name: description, extensions: [extension] }],
        browserTypes: [{ description, accept: { [mimeType]: [`.${extension}`] } }],
        mimeType,
      }),
    ),
});

// The Ocean Data Platform plugin saves GeoJSON files the same way.
configureBuiltInPluginModule("ocean-data-platform", {
  "host:setOceanDataPlatformFileSaver": ({ setOceanDataPlatformFileSaver }) =>
    setOceanDataPlatformFileSaver((blob, { defaultName, extension, mimeType, description }) =>
      saveBinaryFileWithFallback(blob, {
        defaultName,
        filters: [{ name: description, extensions: [extension] }],
        browserTypes: [{ description, accept: { [mimeType]: [`.${extension}`] } }],
        mimeType,
      }),
    ),
});

// The Zarr panel can open a store from a folder on disk, but reading a folder
// needs a filesystem API the plugins package does not have, so the picker is
// injected here the same way. Registered only where a folder dialog exists (the
// desktop app, or a browser with the File System Access API); elsewhere the
// panel shows no Browse folder button rather than one that cannot deliver.
if (zarrDirectoryPickerSupported()) {
  setZarrLocalStoreProvider(pickZarrDirectory);
}

// Forget that a binding opened the Time Slider dock as soon as the plugin goes
// inactive by any route (#1512), so a later manual activation is not mistaken
// for a binding-opened one and closed out from under the user.
let timeSliderWasActive = false;
manager.subscribe(() => {
  const active = manager.isActive(TIME_SLIDER_PLUGIN_ID);
  if (active === timeSliderWasActive) return;
  timeSliderWasActive = active;
  if (!active) setTimeSliderOpenedByBinding(false);
});

let externalPluginsLoaded = false;
let externalPluginsLoadPromise: Promise<void> | null = null;
let externalPluginsLoadKey: string | null = null;
type ExternalPluginLoadIssueDisplay = {
  pluginId?: string;
  message: string;
  policyDenial?: PluginPolicyDenial;
};
let externalPluginLoadIssues = new Map<string, ExternalPluginLoadIssueDisplay>();
let externalPluginHeldBack = new Map<string, HeldBackPluginBundle>();
const externalPluginsListeners = new Set<() => void>();
const EMPTY_PLUGIN_MANIFEST_URLS: string[] = [];

// Closes once startup plugin activation has finished (the project restore and the
// `?plugin=` deep link, each after any `?url=` project), so a URL load that wants
// file handlers can wait for them. One absolute deadline covers the parts and any
// activation still pending: a stuck startup delays the first load by at most this
// long, and later loads not at all.
const PLUGIN_SETTLE_TIMEOUT_MS = 15_000;
const pluginActivationGate = createSettleGate(
  PLUGIN_SETTLE_TIMEOUT_MS,
  ["restore", "deepLink"],
  () => Promise.allSettled(manager.list().map((plugin) => manager.pendingActivation(plugin.id))),
);

/** Called once the project plugin restore (and its URL parameters) has finished. */
export function markPluginActivationSettled(): void {
  pluginActivationGate.settle("restore");
}

/** Called once the `?plugin=` deep link has activated its plugins, or when there is none. */
export function markPluginDeepLinkSettled(): void {
  pluginActivationGate.settle("deepLink");
}

/**
 * Resolves once external plugins have loaded and their startup activation has
 * settled, or at the deadline, so the handlers they register are visible.
 */
export function whenPluginsSettled(): Promise<void> {
  return pluginActivationGate.wait();
}

export function getPluginManager(): PluginManager {
  return manager;
}

export function getExternalPluginLoadIssues(): ReadonlyMap<string, ExternalPluginLoadIssueDisplay> {
  return externalPluginLoadIssues;
}

/** Bundles the SHA-256 pin held back, by manifest URL (see HeldBackPluginBundle). */
export function getExternalPluginHeldBack(): ReadonlyMap<string, HeldBackPluginBundle> {
  return externalPluginHeldBack;
}

export function subscribeToExternalPluginLoads(listener: () => void): () => void {
  // Shares the ready-state listener set so marketplace rows update for both
  // successful loads and per-plugin load issues.
  externalPluginsListeners.add(listener);
  return () => externalPluginsListeners.delete(listener);
}

// Upgrade an installed external plugin in place by re-fetching its manifest URL
// and re-registering the published version. Used by the marketplace's Update
// action.
export async function upgradeExternalPlugin(
  manifestUrl: string,
  mapControllerRef: RefObject<MapEngine | null>,
  expectedVersion?: string,
  expectedHash?: string,
): Promise<void> {
  // Never check an update against a blocklist that is still loading.
  await ensurePluginBlocklistLoaded();
  const policy = getDeploymentPolicy();
  const bundledManifestUrls = bundledPluginManifestUrls();
  const registryManifestUrls = await registryManifestUrlsForPolicy(
    policy,
    [manifestUrl],
    bundledManifestUrls,
  );
  const source = bundledManifestUrls.includes(manifestUrl)
    ? "bundled"
    : registryManifestUrls.includes(manifestUrl)
      ? "registry"
      : "manifest-url";
  await reloadExternalUrlPlugin(manager, manifestUrl, createAppAPI(mapControllerRef), {
    policy,
    source,
    expectedVersion,
    expectedHash,
  });
  // A held-back bundle that just loaded is no longer a failure.
  if (externalPluginHeldBack.has(manifestUrl) || externalPluginLoadIssues.has(manifestUrl)) {
    externalPluginHeldBack = new Map(externalPluginHeldBack);
    externalPluginHeldBack.delete(manifestUrl);
    externalPluginLoadIssues = new Map(externalPluginLoadIssues);
    externalPluginLoadIssues.delete(manifestUrl);
    notifyExternalPluginsListeners();
  }
}

// Install a plugin from a local `.zip` archive (desktop only). The Rust backend
// validates the archive and copies it into GeoLibre's app-data plugins
// directory so it persists across restarts; the plugins directory is then
// re-scanned so the new plugin loads without a reload. A reinstall of an
// already-loaded plugin id is unloaded first so the updated archive replaces it
// instead of being skipped by the loaded-source dedup. Returns the installed
// plugin id.
export async function installPluginArchive(
  sourcePath: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Installing plugin archives requires the desktop app.");
  }
  await ensurePluginBlocklistLoaded();
  const policy = getDeploymentPolicy();
  // Reject sideloading before even reading the selected archive, and reject its
  // manifest id before the install IPC can persist it in the app-data directory.
  const sideloadDecision = evaluatePlugin("", "zip", policy);
  if (policy?.plugins?.sideload === false && !sideloadDecision.allowed) {
    throw new PluginPolicyError(sourcePath, sideloadDecision);
  }
  const app = createAppAPI(mapControllerRef);
  if (
    policy?.plugins?.allowed !== undefined ||
    policy?.plugins?.blocked?.length ||
    hasPluginBlocklistEntries()
  ) {
    const bundle = await bundleFromZipBytes(sourcePath, await readFile(sourcePath));
    const decision = evaluatePlugin(bundle.manifest.id, "zip", policy);
    if (!decision.allowed) {
      throw new PluginPolicyError(sourcePath, decision);
    }
    // Refuse a blocklisted release before the install persists it.
    await assertBundleNotBlocklisted(bundle);
    // Refuse an API-incompatible archive before overwriting any existing install.
    assertPluginApiCompatible(bundle.manifest, resolveHostPluginApiVersion(app));
  } else {
    // Default path: ask Rust to read only `plugin.json` (avoiding a full-archive
    // JS read) and check API compatibility before overwriting any existing install.
    const manifest = await invoke<GeoLibreExternalPluginManifest>(
      "read_external_plugin_archive_manifest",
      { sourcePath },
    );
    // Rust passes on fields that only the web side checks, such as `assistant`.
    // The scan after the install would refuse a bad one, but only once the
    // archive has replaced a working copy.
    if (!isExternalPluginManifest(manifest)) {
      throw new Error(i18next.t("managePlugins.errorManifestInvalid"));
    }
    assertPluginApiCompatible(manifest, resolveHostPluginApiVersion(app));
  }
  const pluginId = await invoke<string>("install_external_plugin_archive", {
    sourcePath,
  });
  const wasActive = manager.isActive(pluginId);
  // The archive was overwritten in place for a reinstall; drop the loaded copy
  // so the forced re-scan re-registers the updated version under the same id.
  unloadFilesystemPlugin(manager, pluginId, app);
  const desktopSettings = useDesktopSettingsStore.getState().desktopSettings;
  await ensureExternalPluginsLoadedWithSettings(desktopSettings, app, {
    force: true,
  });
  // Unless a newer scan took over, a plugin that is still missing did not load.
  if (externalPluginsLoaded && !manager.list().some((plugin) => plugin.id === pluginId)) {
    const issue = [...externalPluginLoadIssues.values()].find((item) => item.pluginId === pluginId);
    const message = i18next.t("managePlugins.errorInstalledNotLoaded", { id: pluginId });
    throw new Error(issue ? `${message} ${issue.message}` : message);
  }
  if (wasActive && !manager.isActive(pluginId)) {
    try {
      await manager.activate(pluginId, app);
    } catch (error) {
      reportPluginError(pluginId, "activate", error);
    }
  }
  return pluginId;
}

// Install a plugin from an uploaded `.zip` in the browser (web build). The
// archive is unpacked and validated client-side, registered immediately, and
// persisted in IndexedDB so it reloads on the next visit. On desktop, use
// installPluginArchive instead (it copies the zip onto disk via the backend).
// Returns the installed plugin id.
export async function installPluginArchiveFromFile(
  fileName: string,
  bytes: Uint8Array,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<string> {
  const app = createAppAPI(mapControllerRef);
  const policy = getDeploymentPolicy();
  const pluginId = await installWebPluginArchive(manager, fileName, bytes, app, policy);
  if (policy?.plugins?.defaultActive?.includes(pluginId)) {
    // Re-enter the normal ready/restore cycle, just like a desktop archive
    // install, so defaults apply only when there is no saved project state.
    await ensureExternalPluginsLoadedWithSettings(
      useDesktopSettingsStore.getState().desktopSettings,
      app,
      { force: true },
    );
  }
  return pluginId;
}

// Uninstall a plugin that was installed from a `.zip` file (desktop or browser).
export async function uninstallPluginArchiveFromFile(
  pluginId: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<void> {
  const app = createAppAPI(mapControllerRef);
  if (isTauriRuntime()) {
    await uninstallDesktopPluginArchive(manager, pluginId, app);
    return;
  }
  await uninstallWebPlugin(manager, pluginId, app);
}

const archiveReloadInFlight = new Map<string, Promise<void>>();

// Hot-reload a plugin installed from a `.zip` file (desktop disk or browser IndexedDB)
// without restarting the app, preserving its active state.
export function reloadPluginArchiveFromFile(
  pluginId: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<void> {
  const previous = archiveReloadInFlight.get(pluginId) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(async () => {
      const app = createAppAPI(mapControllerRef);
      let wasActive = manager.isActive(pluginId);
      const desktopSettings = useDesktopSettingsStore.getState().desktopSettings;
      // Run the unload inside the serialized scan queue so any in-flight scan
      // settles before we drop the previous registration and re-read the archive.
      await ensureExternalPluginsLoadedWithSettings(desktopSettings, app, {
        force: true,
        beforeScan: () => {
          wasActive = manager.isActive(pluginId);
          unloadFilesystemPlugin(manager, pluginId, app);
        },
      });
      if (!isFilesystemPluginLoaded(pluginId)) {
        const shadowedByOther = manager.list().some((plugin) => plugin.id === pluginId);
        throw new Error(
          i18n.t(
            shadowedByOther ? "managePlugins.reloadConflict" : "managePlugins.reloadNotFound",
            {
              pluginId,
            },
          ),
        );
      }
      if (wasActive && !manager.isActive(pluginId)) {
        try {
          const activated = await manager.activate(pluginId, app);
          if (!activated) {
            throw new Error(i18n.t("managePlugins.reloadReactivateFailed", { pluginId }));
          }
        } catch (error) {
          reportPluginError(pluginId, "activate", error);
          throw error;
        }
      }
    });
  const tracked = run.finally(() => {
    if (archiveReloadInFlight.get(pluginId) === tracked) {
      archiveReloadInFlight.delete(pluginId);
    }
  });
  archiveReloadInFlight.set(pluginId, tracked);
  return tracked;
}

// List plugins installed from a `.zip` file (desktop app-data dir or browser IndexedDB).
export function listPluginArchivesFromFile(): Promise<InstalledWebPlugin[]> {
  return isTauriRuntime() ? listInstalledDesktopPlugins() : listInstalledWebPlugins();
}

/**
 * The `projectLoadCount` and the map (null if there was none yet) at which
 * `toggle` started each activation. The key is the promise `pendingActivation`
 * returns, which a plugin loses when it is switched off again.
 */
const toggledActivations = new WeakMap<Promise<boolean>, { project: number; map: unknown }>();

/**
 * The `projectLoadCount` whose plugins were restored last. Unlike
 * `projectGeneration`, a peer's edit in a shared session leaves it alone.
 */
let restoredProject: number | null = null;

/**
 * The plugins switched on or off before the open project's plugins were
 * restored, oldest choice first, with the `projectLoadCount` they belong to,
 * whether they were switched on, and the map they were switched on for. Saving
 * one right away would make the few plugins that are on so far the project's
 * whole list.
 */
const heldChoices = new Map<string, { project: number; on: boolean; map: unknown }>();

/** The control positions the user chose before the project's plugins were restored. */
const heldPositions = new Map<string, { project: number; position: GeoLibreMapControlPosition }>();

/** Whether the open project's plugins are on the map, so the live ones are its own. */
function projectPluginsRestored(): boolean {
  return restoredProject === useAppStore.getState().projectLoadCount;
}

/**
 * Notes for which project and map a plugin that is still loading was switched
 * on, so a restore in the meantime can keep it (see {@link unsavedPluginChoices}).
 *
 * @param id - The plugin that was just switched on.
 * @param appApi - The app API it was switched on with.
 * @returns The pending activation, or undefined when nothing is loading.
 */
function trackPendingChoice(
  id: string,
  appApi: ReturnType<typeof createAppAPI>,
): Promise<boolean> | undefined {
  const pending = manager.pendingActivation(id);
  if (pending) {
    const { projectLoadCount } = useAppStore.getState();
    toggledActivations.set(pending, { project: projectLoadCount, map: getControlMap(appApi) });
  }
  return pending;
}

/**
 * Saves a plugin that was switched on or off to the project, or holds the
 * choice until the project's own plugins are restored.
 *
 * @param id - The plugin.
 * @param before - The JSON of the plugin state before the choice.
 * @param map - The map the plugin was switched on for.
 */
function savePluginChoice(id: string, before: string, map: unknown): void {
  if (projectPluginsRestored()) {
    persistProjectPluginState(before);
  } else if (JSON.stringify(projectPluginStateSnapshot()) !== before) {
    const project = useAppStore.getState().projectLoadCount;
    // Delete first, so the newest choice comes last.
    heldChoices.delete(id);
    heldChoices.set(id, { project, on: manager.isActive(id), map });
  }
}

/**
 * Whether a plugin the user switched on before the first restore was put on a
 * map that has been replaced since. That restore has to put it on the new one.
 *
 * @param appApi - The app API of the primary map engine.
 * @returns Whether such a plugin is on.
 */
export function heldChoicesLostTheirMap(appApi: ReturnType<typeof createAppAPI>): boolean {
  const { projectLoadCount } = useAppStore.getState();
  const current = getControlMap(appApi);
  return [...heldChoices].some(
    ([id, { project, on, map }]) =>
      project === projectLoadCount && on && manager.isActive(id) && map !== null && map !== current,
  );
}

/**
 * The plugins the user switched on or off in the open project that the project
 * does not know about yet: those still loading, and those that settled before
 * the project's plugins were restored. A restore has to be told to keep them.
 * One still loading whose map was replaced is left out: it may have started on
 * the old map. So is one that was switched on and then displaced by a newer
 * choice of its exclusive group: passed on, it would count as switched off, and
 * a project that lists it could not fall back to it if the newer one fails.
 *
 * @param appApi - The app API of the primary map engine.
 * @returns The ids of those plugins.
 */
export function unsavedPluginChoices(appApi: ReturnType<typeof createAppAPI>): string[] {
  const { projectLoadCount } = useAppStore.getState();
  const map = getControlMap(appApi);
  const held = [...heldChoices].flatMap(([id, { project, on }]) =>
    project === projectLoadCount && on === manager.isActive(id) ? [id] : [],
  );
  const loading = manager.list().flatMap(({ id }) => {
    const pending = manager.pendingActivation(id);
    const choice = pending && toggledActivations.get(pending);
    if (choice?.project !== projectLoadCount) return [];
    return choice.map === null || choice.map === map ? [id] : [];
  });
  return [...new Set([...held, ...loading])];
}

/**
 * Notes that the open project's plugins are restored, and saves the choices
 * that waited for it together with them. Control positions are set again, since
 * the restore moved the controls.
 *
 * @param appApi - The app API the plugins were restored with.
 * @param choices - What {@link unsavedPluginChoices} gave before the restore.
 * @param loading - Those of them that were switched on and still loading.
 */
export function savePluginChoicesAfterRestore(
  appApi: ReturnType<typeof createAppAPI>,
  choices: readonly string[],
  loading: readonly string[],
): void {
  const { projectLoadCount, setProjectPlugins } = useAppStore.getState();
  restoredProject = projectLoadCount;
  const waiting = [...heldChoices.values(), ...heldPositions.values()].some(
    ({ project }) => project === projectLoadCount,
  );
  for (const [id, { project, position }] of heldPositions) {
    if (project !== projectLoadCount) continue;
    try {
      manager.setMapControlPosition(id, appApi, position);
    } catch (error) {
      reportPluginError(id, "reposition", error);
    }
  }
  const timeSlider = heldChoices.get(TIME_SLIDER_PLUGIN_ID);
  heldChoices.clear();
  heldPositions.clear();
  if (
    timeSlider?.project === projectLoadCount &&
    timeSlider.on &&
    !manager.isActive(TIME_SLIDER_PLUGIN_ID) &&
    !isTimeSliderIdle()
  ) {
    // A binding opened it, and the map was replaced while its code was loading.
    openTimeSliderForBinding(appApi);
  }
  if (waiting) setProjectPlugins(projectPluginStateSnapshot());
  // A replaced map takes down every plugin, also one that was already loading
  // for the new map.
  for (const id of loading) {
    if (!manager.isActive(id)) switchOnAgain(id, appApi);
  }
  // The project can list Layer Swipe and have a split view. A swipe the user
  // just chose closes the split view instead.
  if (!choices.includes(SWIPE_PLUGIN_ID)) closeSwipeInSplitView(appApi);
}

/** Switches on a plugin that the restore dropped while it was loading, and saves it. */
function switchOnAgain(id: string, appApi: ReturnType<typeof createAppAPI>): void {
  const { projectLoadCount } = useAppStore.getState();
  const before = JSON.stringify(projectPluginStateSnapshot());
  const activate = async () => {
    const activation = manager.activate(id, appApi);
    void trackPendingChoice(id, appApi);
    return activation;
  };
  void activate()
    .then((activated) => {
      if (!activated || useAppStore.getState().projectLoadCount !== projectLoadCount) return;
      if (id === SWIPE_PLUGIN_ID) collapseGridForSwipe();
      savePluginChoice(id, before, getControlMap(appApi));
    })
    .catch((error: unknown) => reportPluginError(id, "activate", error));
}

/** Makes a split view one map again, since Layer Swipe was switched on. */
function collapseGridForSwipe(): void {
  const { mapLayout, setMapGrid } = useAppStore.getState();
  if (mapLayout.rows * mapLayout.cols > 1) setMapGrid(1, 1);
}

/** Switches off Layer Swipe if the map is split, and saves that. */
function closeSwipeInSplitView(appApi: ReturnType<typeof createAppAPI>): void {
  const { rows, cols } = useAppStore.getState().mapLayout;
  if (rows * cols <= 1 || !manager.isActive(SWIPE_PLUGIN_ID)) return;
  // Deactivate via the manager and persist, mirroring usePluginRegistry's
  // toggle so the project records swipe as off and a stray throw from the
  // imperative control can't escape React.
  const before = JSON.stringify(projectPluginStateSnapshot());
  try {
    manager.toggle(SWIPE_PLUGIN_ID, appApi);
  } catch (error) {
    reportPluginError(SWIPE_PLUGIN_ID, "toggle", error);
    return;
  }
  persistProjectPluginState(before);
}

export function usePluginRegistry() {
  const effectsPreviewApp = useRef<ReturnType<typeof createAppAPI> | null>(null);
  useSyncExternalStore(
    (listener) => manager.subscribe(listener),
    () => manager.getVersion(),
    () => manager.getVersion(),
  );

  return {
    plugins: manager.list(),
    isActive: (id: string) => manager.isActive(id),
    isDisabled: (id: string) => manager.isDisabled(id),
    getMapControlPosition: (id: string) => manager.getMapControlPosition(id),
    getProjectState: () => manager.getProjectState(),
    toggle: (id: string, appApi: ReturnType<typeof createAppAPI>) => {
      if (manager.isDisabled(id)) return;
      const before = JSON.stringify(projectPluginStateSnapshot());
      // Layer Swipe and split view are mutually exclusive comparison modes:
      // stacking the swipe slider over a multi-pane grid fragments the
      // workspace (#844). The reverse direction (entering split view turns
      // swipe off) is handled by useSwipeSplitViewExclusivity.
      const turnsSwipeOn = id === SWIPE_PLUGIN_ID && !manager.isActive(id);
      let map: unknown = null;
      const persistSettledToggle = () => {
        if (turnsSwipeOn && manager.isActive(id)) collapseGridForSwipe();
        savePluginChoice(id, before, map ?? getControlMap(appApi));
      };
      // Plugin controls are imperative MapLibre code, so a throw here escapes
      // React's error boundaries. Contain it so one bad plugin can't break the
      // toggle handler — surface it in diagnostics instead. Return without
      // persisting so a half-applied failure is not written to the project.
      try {
        map = getControlMap(appApi);
        manager.toggle(id, appApi);
        const project = useAppStore.getState().projectLoadCount;
        const pending = trackPendingChoice(id, appApi);
        if (pending) {
          // Wait for the actual mount before changing the layout or saving its
          // settings. A failed or cancelled lazy import leaves the grid intact,
          // and a project opened in the meantime does not get the choice.
          void pending
            .then((activated) => {
              if (activated && useAppStore.getState().projectLoadCount === project) {
                persistSettledToggle();
              }
            })
            .catch((error: unknown) => reportPluginError(id, "toggle", error));
          return;
        }
      } catch (error) {
        // Known limitation: if toggle throws after a partial mutation (e.g. the
        // control attached but a later step failed), the in-memory PluginManager
        // state may be inconsistent. Project persistence is protected by the
        // early return below; in-memory state is not rolled back.
        reportPluginError(id, "toggle", error);
        if (error instanceof PluginApiIncompatibleError) {
          notify.error(error.message);
        }
        return;
      }
      persistSettledToggle();
    },
    setMapControlPosition: (
      id: string,
      appApi: ReturnType<typeof createAppAPI>,
      position: GeoLibreMapControlPosition,
    ) => {
      const before = JSON.stringify(projectPluginStateSnapshot());
      try {
        manager.setMapControlPosition(id, appApi, position);
      } catch (error) {
        reportPluginError(id, "reposition", error);
        return;
      }
      if (!projectPluginsRestored()) {
        // The restore moves the control to the project's place, or its default.
        const project = useAppStore.getState().projectLoadCount;
        heldPositions.set(id, { project, position });
        return;
      }
      persistProjectPluginState(before);
    },
    getEffectsSettings: () =>
      normalizeEffectsSettings(
        manager
          .list()
          .find(({ id }) => id === EFFECTS_PLUGIN_ID)
          ?.getProjectState?.(),
      ),
    // Live preview: push the appearance change straight to the engine for an
    // instant redraw, but do NOT persist. A color-picker drag or slider scrub
    // fires this every frame. Reuse its app API until commit, and keep
    // persistence out to avoid marking the
    // project dirty and sweeping Zustand subscribers on every pixel of movement.
    previewEffectsSettings: (next: Partial<EffectsSettings>) => {
      if (manager.isDisabled(EFFECTS_PLUGIN_ID)) return;
      // Contained like toggle/reposition: setEffectsSettings drives imperative
      // canvas code (engine.applySettings) that can throw and escape React's
      // error boundaries; surface it in diagnostics instead of crashing.
      try {
        const plugin = manager.list().find(({ id }) => id === EFFECTS_PLUGIN_ID);
        if (!plugin?.applyProjectState)
          throw new Error("The effects settings provider is unavailable.");
        const settings = normalizeEffectsSettings({
          ...normalizeEffectsSettings(plugin.getProjectState?.()),
          ...next,
        });
        plugin.applyProjectState(
          (effectsPreviewApp.current ??= createAppAPI()),
          effectsSettingsEqual(settings, DEFAULT_EFFECTS_SETTINGS) ? undefined : settings,
        );
      } catch (error) {
        reportPluginError(EFFECTS_PLUGIN_ID, "preview-effects", error);
      }
    },
    // Commit: called once when an edit gesture ends (slider release, color
    // input blur, reset, or the submenu closing). Persists only when the
    // appearance actually differs from what the project already holds, so a
    // no-op gesture does not flag the project dirty.
    commitEffectsSettings: () => {
      if (manager.isDisabled(EFFECTS_PLUGIN_ID)) return;
      try {
        const storedSettings = useAppStore.getState().projectPlugins?.settings?.[EFFECTS_PLUGIN_ID];
        const currentSettings = manager
          .list()
          .find(({ id }) => id === EFFECTS_PLUGIN_ID)
          ?.getProjectState?.();
        if (JSON.stringify(storedSettings ?? null) === JSON.stringify(currentSettings ?? null)) {
          return;
        }
        useAppStore.getState().setProjectPlugins(projectPluginStateSnapshot());
      } catch (error) {
        reportPluginError(EFFECTS_PLUGIN_ID, "commit-effects", error);
      } finally {
        effectsPreviewApp.current = null;
      }
    },
  };
}

// Built-in plugins are registered at module load so the toolbar can render
// plugin menu items on the first pass. This hook additionally kicks off the
// external plugin scan and reports whether it has finished.
export function useExternalPluginsReady(mapControllerRef: RefObject<MapEngine | null>): boolean {
  // Narrow subscription: only re-scan when plugin manifest URLs, plugin
  // directories, or the active deployment policy change.
  const pluginManifestUrls = useDesktopSettingsStore(
    (state) => state.desktopSettings.pluginManifestUrls,
  );
  const additionalPluginDirectories = useDesktopSettingsStore(
    (state) => state.desktopSettings.additionalPluginDirectories,
  );
  const deploymentPolicyRevision = useDeploymentPolicyRevision();

  useEffect(() => {
    // mapControllerRef is a stable ref object, so it is intentionally not a
    // dependency; createAppAPI dereferences .current lazily.
    //
    // Project-supplied plugin URLs are intentionally NOT loaded here: the scan
    // only ever fetches/imports the user's installed URLs (desktop settings) and
    // the bundled drop-ins. Untrusted project URLs are surfaced by
    // useProjectPluginTrust and only reach this scan after the user trusts them
    // (which adds them to desktopSettings and re-runs this effect). See #1062.
    const appApi = createAppAPI(mapControllerRef);
    initBuiltInPluginPolicy(appApi);
    const desktopSettings = useDesktopSettingsStore.getState().desktopSettings;
    void ensureExternalPluginsLoadedWithSettings(desktopSettings, appApi, {
      cancelPending: true,
    });
  }, [pluginManifestUrls, additionalPluginDirectories, deploymentPolicyRevision, mapControllerRef]);

  return useSyncExternalStore(
    (listener) => {
      externalPluginsListeners.add(listener);
      return () => externalPluginsListeners.delete(listener);
    },
    () => externalPluginsLoaded,
    () => externalPluginsLoaded,
  );
}

export interface ProjectPluginTrustState {
  /**
   * Project-supplied plugin manifest URLs awaiting the user's trust decision.
   * Empty when the opened project references no untrusted plugins (its URLs are
   * already installed or bundled), which is the common case for a user's own
   * saved projects.
   */
  pendingUrls: string[];
  /**
   * Trust every pending URL: add it to the persisted desktop settings so it is
   * installed like any marketplace/manual plugin. This re-runs the external
   * plugin scan (via useExternalPluginsReady's settings dependency), which is
   * what actually fetches and imports the now-trusted plugins.
   */
  trust: () => void;
  /** Dismiss the prompt for this session without loading or persisting anything. */
  dismiss: () => void;
}

/**
 * Gate the plugin manifest URLs carried inside an opened project behind an
 * explicit user trust decision (#1062).
 *
 * When a project is opened, its `plugins.manifestUrls` are compared against the
 * user's installed URLs and the bundled drop-ins. Any URL that is neither is
 * "untrusted" and is surfaced here so the shell can show a trust prompt before
 * the plugin's code is ever fetched or imported. Trusting persists the URLs to
 * desktop settings (which loads them); dismissing loads nothing and persists
 * nothing. A per-session dismissed set keeps a declined URL from re-prompting
 * on every render or when another project references the same URL.
 */
export function useProjectPluginTrust(): ProjectPluginTrustState {
  const projectManifestUrls = useAppStore(
    (state) => state.projectPlugins?.manifestUrls ?? EMPTY_PLUGIN_MANIFEST_URLS,
  );
  const trustedManifestUrls = useDesktopSettingsStore(
    (state) => state.desktopSettings.pluginManifestUrls,
  );
  const [dismissedUrls, setDismissedUrls] = useState<ReadonlySet<string>>(() => new Set());
  const policy = useDeploymentPolicy();

  const pendingUrls = useMemo(() => {
    const { untrusted } = partitionProjectPluginManifestUrls(
      projectManifestUrls,
      trustedManifestUrls,
      bundledPluginManifestUrls(),
      policy,
    );
    return untrusted.filter((url) => !dismissedUrls.has(url));
  }, [projectManifestUrls, trustedManifestUrls, dismissedUrls, policy]);

  const trust = useCallback(() => {
    if (getDeploymentPolicy()?.plugins?.sideload === false || pendingUrls.length === 0) return;
    const current = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...current,
      pluginManifestUrls: mergeStringLists(current.pluginManifestUrls, pendingUrls),
    });
  }, [pendingUrls]);

  const dismiss = useCallback(() => {
    if (pendingUrls.length === 0) return;
    setDismissedUrls((previous) => {
      const next = new Set(previous);
      for (const url of pendingUrls) next.add(url);
      return next;
    });
  }, [pendingUrls]);

  return { pendingUrls, trust, dismiss };
}

/**
 * Enforces mutual exclusivity between Layer Swipe and split view (#844). The two
 * are competing comparison tools: overlaying the swipe slider on a multi-pane
 * grid fragments the workspace, so whenever the grid becomes multi-pane the
 * Layer Swipe control is deactivated. The reverse direction (activating swipe
 * collapses the grid to a single map) lives in `usePluginRegistry().toggle`.
 *
 * Mounted once near the app root so it covers every way into split view — the
 * View menu, loading a project, or a plugin — not just the toolbar item.
 */
export function useSwipeSplitViewExclusivity(mapControllerRef: RefObject<MapEngine | null>): void {
  const paneCount = useAppStore((state) => state.mapLayout.rows * state.mapLayout.cols);

  useEffect(() => {
    if (paneCount > 1) closeSwipeInSplitView(createAppAPI(mapControllerRef));
  }, [paneCount, mapControllerRef]);
}

// Manifest URLs for plugins baked into the build under public/plugins/<id>/.
// Resolved against the app origin and base so they fetch same-origin on both
// the web build and the desktop build (which serves the same frontend from
// tauri://localhost, allowed by `connect-src 'self'`). These are injected at
// load time rather than stored in Settings, so a baked-in plugin always loads
// and cannot be removed by the user. The URL loader skips the scheme allow-list
// applied to user/project URLs, so the desktop tauri:// origin is accepted.
export function bundledPluginManifestUrls(): string[] {
  if (typeof window === "undefined") return [];
  // Resolve against a base that always ends in "/" so a non-trailing-slash
  // BASE_URL (e.g. "/geolibre") cannot mangle the path into "/geolibreplugins".
  const base = import.meta.env.BASE_URL.endsWith("/")
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  return bundledPluginManifestPaths.map(
    (path) => new URL(path, new URL(base, window.location.href)).href,
  );
}

/**
 * Installed URL settings do not retain their marketplace origin. Under a
 * no-sideload policy, reclassify them against the current registry rather than
 * treating a past user trust decision as deployment approval. Bundled URLs
 * need no registry lookup; a failed lookup leaves all other URLs unapproved.
 */
async function registryManifestUrlsForPolicy(
  policy: DeploymentPolicy | null,
  manifestUrls: readonly string[],
  bundledManifestUrls: readonly string[],
): Promise<string[]> {
  if (
    policy?.plugins?.sideload !== false ||
    !manifestUrls.some((url) => !bundledManifestUrls.includes(url))
  ) {
    return [];
  }
  try {
    const registry = await fetchPluginRegistryShared();
    return registry.entries
      .filter((entry) => evaluatePlugin(entry.id, "registry", policy).allowed)
      .map((entry) => entry.manifestUrl);
  } catch (error) {
    console.warn("Could not classify installed plugins against the deployment registry.", error);
    return [];
  }
}

// Serializes every invocation of `ensureExternalPluginsLoadedWithSettings`
// BEFORE any async blocklist or registry fetches so concurrent calls cannot
// resolve out of order and overwrite each other's loadKey / loaded state.
let externalPluginsCallQueue: Promise<void> = Promise.resolve();
let activeExternalPluginsScanAbort: AbortController | null = null;

function ensureExternalPluginsLoadedWithSettings(
  desktopSettings: ReturnType<typeof useDesktopSettingsStore.getState>["desktopSettings"],
  app: ReturnType<typeof createAppAPI>,
  options?: { force?: boolean; cancelPending?: boolean; beforeScan?: () => void },
): Promise<void> {
  if (options?.cancelPending) {
    // Abort any stalled manifest/asset fetch from an earlier scan so policy
    // reconciliation (including unloading newly denied plugins) cannot be blocked.
    activeExternalPluginsScanAbort?.abort();
  }
  const run = externalPluginsCallQueue.then(() =>
    runEnsureExternalPluginsLoadedWithSettings(desktopSettings, app, options),
  );
  externalPluginsCallQueue = run.catch(() => {});
  return run;
}

async function runEnsureExternalPluginsLoadedWithSettings(
  desktopSettings: ReturnType<typeof useDesktopSettingsStore.getState>["desktopSettings"],
  app: ReturnType<typeof createAppAPI>,
  options?: { force?: boolean; cancelPending?: boolean; beforeScan?: () => void },
): Promise<void> {
  options?.beforeScan?.();
  // Create and register the abort controller before any async preamble awaits
  // so a policy change arriving during blocklist or registry fetches aborts
  // this scan immediately instead of letting it proceed with a stale policy.
  const scanAbort = new AbortController();
  activeExternalPluginsScanAbort = scanAbort;
  try {
    // Only the user's installed URLs (desktop settings) and the bundled drop-ins
    // are auto-loaded. Project-supplied URLs are deliberately excluded here so
    // opening a project never fetches or imports third-party plugin code; they
    // reach this scan only after the user trusts them, at which point they are in
    // desktopSettings.pluginManifestUrls (see useProjectPluginTrust / #1062).
    // The registry's blocklist must be in place before any plugin code loads.
    await ensurePluginBlocklistLoaded();
    if (scanAbort.signal.aborted) return;
    const bundledManifestUrls = bundledPluginManifestUrls();
    const policy = getDeploymentPolicy();
    const additionalPluginDirectories =
      policy?.plugins?.sideload === false ? [] : desktopSettings.additionalPluginDirectories;
    const pluginManifestUrls = mergeStringLists(
      bundledManifestUrls,
      desktopSettings.pluginManifestUrls,
    );
    const registryManifestUrls = await registryManifestUrlsForPolicy(
      policy,
      desktopSettings.pluginManifestUrls,
      bundledManifestUrls,
    );
    if (scanAbort.signal.aborted) return;
    const eligibleManifestUrls =
      policy?.plugins?.sideload === false
        ? pluginManifestUrls.filter(
            (url) => bundledManifestUrls.includes(url) || registryManifestUrls.includes(url),
          )
        : pluginManifestUrls;
    const loadKey = JSON.stringify({
      additionalPluginDirectories,
      configuredPluginDirectories: desktopSettings.additionalPluginDirectories,
      pluginManifestUrls,
      eligibleManifestUrls,
      policy: policy?.plugins,
    });
    // `force` re-scans even when the merged settings are unchanged. Installing a
    // zip writes a new archive into the app-data plugins directory without
    // touching the settings that make up loadKey, so the cache-key short-circuits
    // below would otherwise skip loading the freshly installed plugin.
    if (!options?.force && externalPluginsLoaded && externalPluginsLoadKey === loadKey) {
      return;
    }
    if (!options?.force && externalPluginsLoadPromise && externalPluginsLoadKey === loadKey) {
      return await externalPluginsLoadPromise;
    }

    externalPluginLoadIssues = new Map();
    externalPluginHeldBack = new Map();
    notifyExternalPluginsListeners();
    setExternalPluginsLoaded(false);
    externalPluginsLoadKey = loadKey;
    // Serialize scans: loadExternalPlugins reads and writes module-level state
    // (the loaded-plugin map) across awaits, so two in-flight scans could both
    // pass the dedup check and double-register the same plugin. Waiting for the
    // previous scan (which never rejects) keeps at most one scan running.
    const previousLoad = externalPluginsLoadPromise ?? Promise.resolve();
    const loadPromise = previousLoad
      .then(() => {
        if (scanAbort.signal.aborted) {
          return {
            pluginsDirectories: [],
            pluginSources: [],
            loadedPluginIds: [],
            issues: [],
          };
        }
        // Remove uninstalled or no-longer-registry-approved URLs after the
        // previous scan settles, including forced scans. Keep installed URLs'
        // integrity pins so temporary denial cannot silently trust changed code.
        const unloaded = [
          ...unloadRemovedUrlPlugins(manager, eligibleManifestUrls, app, pluginManifestUrls),
          ...unloadPolicyDeniedExternalPlugins(manager, policy, app, {
            bundledManifestUrls,
            registryManifestUrls,
          }),
        ];
        if (unloaded.length) {
          console.info(`Unloaded external GeoLibre plugins: ${unloaded.join(", ")}`);
        }
        return loadExternalPlugins(
          manager,
          additionalPluginDirectories,
          pluginManifestUrls,
          // Only manifests fetched from the bundled drop-in URLs may use
          // activeByDefault (they are baked into the build, hence trusted).
          {
            bundledManifestUrls,
            policy,
            registryManifestUrls,
            configuredPluginDirectories: desktopSettings.additionalPluginDirectories,
            signal: scanAbort.signal,
          },
        );
      })
      .then((result) => {
        if (scanAbort.signal.aborted) return;
        externalPluginLoadIssues = new Map(
          result.issues.map((issue) => [
            issue.sourceUrl ?? issue.archiveName,
            {
              pluginId: issue.pluginId,
              message: issue.message,
              ...(issue.policyDenial ? { policyDenial: issue.policyDenial } : {}),
            },
          ]),
        );
        externalPluginHeldBack = new Map(
          result.issues.flatMap((issue) =>
            issue.heldBack && issue.sourceUrl ? [[issue.sourceUrl, issue.heldBack] as const] : [],
          ),
        );
        notifyExternalPluginsListeners();
        if (result.loadedPluginIds.length) {
          console.info(
            `Loaded external GeoLibre plugins from ${result.pluginSources.join(
              ", ",
            )}: ${result.loadedPluginIds.join(", ")}`,
          );
        }
        for (const issue of result.issues) {
          console.warn(`Skipped external plugin archive '${issue.archiveName}': ${issue.message}`);
        }
      })
      .catch((error) => {
        console.warn("Could not load external GeoLibre plugins.", error);
      })
      .finally(() => {
        if (activeExternalPluginsScanAbort === scanAbort) {
          activeExternalPluginsScanAbort = null;
        }
        // Always release our own promise slot when this scan settles so no
        // completed promise is left behind, even if aborted or superseded.
        if (externalPluginsLoadPromise === loadPromise) {
          externalPluginsLoadPromise = null;
        }
        // A settings or policy change can abort this scan or start a newer load
        // (even under the same loadKey). Never mark plugins ready for an aborted
        // scan or while a replacement scan is still in flight.
        if (
          scanAbort.signal.aborted ||
          externalPluginsLoadKey !== loadKey ||
          externalPluginsLoadPromise !== null
        ) {
          return;
        }
        setExternalPluginsLoaded(true);
      });

    externalPluginsLoadPromise = loadPromise;
    await loadPromise;
  } finally {
    if (activeExternalPluginsScanAbort === scanAbort) {
      activeExternalPluginsScanAbort = null;
    }
  }
}
/**
 * Bind a layer's internal time dimension to the Time Slider: persist the
 * binding on the layer's metadata (mirroring how a vector layer's `TimeBinding`
 * is stored, so it survives a project round-trip) and open the dock if it is not
 * already showing.
 *
 * Shared by the Layers panel's "Bind to Time Slider" action and the plugin API's
 * `registerTemporalLayer(..., { bind: true })`, so both write the same thing.
 *
 * @param layerId - The store layer to bind.
 * @param adapter - Its temporal adapter, whose time values set the timeline range.
 * @param mapControllerRef - Used to build the app API when activating the dock.
 * @returns True when the layer was bound; false when its time axis holds no
 *   usable timestamp, or the layer is gone.
 */
export function bindTemporalLayer(
  layerId: string,
  adapter: TemporalLayerAdapter,
  mapControllerRef?: RefObject<MapEngine | null>,
): boolean {
  const binding = buildSelectorTimeBinding(adapter.dimension ?? "time", adapter.getTimeValues(), {
    granularity: adapter.granularity,
    displayUnits: adapter.displayUnits,
  });
  if (!binding) return false;
  const store = useAppStore.getState();
  const layer = store.layers.find((item) => item.id === layerId);
  if (!layer) return false;
  store.updateLayer(layerId, {
    metadata: { ...layer.metadata, timeBinding: binding },
    // A selector binding replaces whatever was on the layer before. Drop any
    // transient filter a previous vector binding left behind, or it would keep
    // hiding features alongside the adapter (matching what the vector bind
    // dialog does when it commits).
    timeFilter: undefined,
  });
  activateTimeSliderForBinding(mapControllerRef);
  return true;
}

/**
 * Open the Time Slider dock because a layer was just bound to it, and remember
 * that the binding is what opened it so {@link useTimeSliderAutoClose} may close
 * it again when the last binding goes away (#1512).
 *
 * A no-op when the dock is already showing — including when the user opened it
 * themselves, which deliberately leaves the "opened by a binding" flag false so
 * their dock is never taken away underneath them.
 *
 * Call this **after** the binding has been written to the layer's metadata, so
 * the dock adopts it on activation.
 *
 * @param mapControllerRef - Used to build the app API for activation.
 */
export function activateTimeSliderForBinding(mapControllerRef?: RefObject<MapEngine | null>): void {
  if (manager.isActive(TIME_SLIDER_PLUGIN_ID)) return;
  openTimeSliderForBinding(createAppAPI(mapControllerRef));
}

function openTimeSliderForBinding(app: ReturnType<typeof createAppAPI>): void {
  const before = JSON.stringify(projectPluginStateSnapshot());
  try {
    void manager.activate(TIME_SLIDER_PLUGIN_ID, app);
    void trackPendingChoice(TIME_SLIDER_PLUGIN_ID, app);
  } catch (error) {
    // Plugin controls are imperative MapLibre code, so a throw here would escape
    // React's error boundaries. Contain it, exactly as usePluginRegistry.toggle
    // does, and leave the project state unwritten.
    reportPluginError(TIME_SLIDER_PLUGIN_ID, "toggle", error);
    return;
  }
  setTimeSliderOpenedByBinding(manager.isActive(TIME_SLIDER_PLUGIN_ID));
  savePluginChoice(TIME_SLIDER_PLUGIN_ID, before, getControlMap(app));
}

/**
 * Close a binding-opened Time Slider once it has nothing left to drive (#1512).
 *
 * `activatePlugin` / `registerTemporalLayer({ bind: true })` open the dock when
 * the first temporal layer appears, but nothing closed it again when the last
 * one went away by a route other than the Layers panel's explicit "Unbind"
 * action — removing the bound layer, or a plugin swapping a temporal dataset for
 * a single-period one. The dock then lingered over the map, implying a timeline
 * no layer has.
 *
 * Only a dock opened *by* a binding is closed; one the user opened from the
 * Plugins menu stays put. `isTimeSliderIdle` additionally keeps it open while
 * the dock's own raster sources or a KML `<TimeSpan>` overlay remain, since the
 * dock is the only way to reach those.
 *
 * Mounted once near the app root so it covers every way a binding can
 * disappear, not just the Layers panel.
 */
export function useTimeSliderAutoClose(mapControllerRef: RefObject<MapEngine | null>): void {
  useEffect(() => {
    // Subscribed rather than selected from the store so no component re-renders
    // on every layer edit just to run this check.
    const check = () => {
      if (!shouldCloseTimeSliderDock(manager.isActive(TIME_SLIDER_PLUGIN_ID), isTimeSliderIdle)) {
        return;
      }
      const before = JSON.stringify(projectPluginStateSnapshot());
      try {
        // Deactivating prunes the dock's own store layers, which re-enters this
        // subscription; those passes find the dock already idle-and-closing and
        // the plugin's own deactivate is a no-op once its control is gone.
        manager.deactivate(TIME_SLIDER_PLUGIN_ID, createAppAPI(mapControllerRef));
      } catch (error) {
        reportPluginError(TIME_SLIDER_PLUGIN_ID, "toggle", error);
        return;
      }
      persistProjectPluginState(before);
    };
    check();
    return useAppStore.subscribe(check);
  }, [mapControllerRef]);
}

/**
 * The real {@link AppApiHost}: the shared plugin manager, the
 * `@geolibre/plugins` UI registries and raster/Zarr services, and the Cesium
 * engine hooks.
 */
const appApiHost: AppApiHost = {
  openControlPanel: (app, id, options) => {
    if (id === "minimap") {
      openOverviewMapPanel(options as Parameters<typeof openOverviewMapPanel>[0]);
      return;
    }
    openPluginControlPanel(app, id, options);
  },
  closeControlPanel: (app, id) => {
    if (id === "minimap") {
      closeOverviewMapPanel();
      return;
    }
    closePluginControlPanel(app, id);
  },
  isControlPanelVisible: (id) =>
    id === "minimap" ? isOverviewMapPanelVisible() : isPluginControlPanelVisible(id),
  plugins: manager,
  projectPluginStateSnapshot,
  // Nothing is mounted by it, so it does not matter for which map it was made.
  savePluginChoice: (pluginId, before) => savePluginChoice(pluginId, before, null),
  reportPluginError,
  bindTemporalLayer,
  buildProjectSnapshot: buildProjectEgressSnapshot,
  credentials: pluginCredentialHost,
  i18n,
  getCesiumScene: (engine) =>
    // eslint-disable-next-line local/no-renderer-kind-checks -- reaches that engine's own handle
    engine?.kind === "cesium" &&
    "getCesiumScene" in engine &&
    typeof engine.getCesiumScene === "function"
      ? (engine as CesiumEngine).getCesiumScene()
      : null,
  getPrimaryCesiumControlHost,
  addRasterToMap,
  readRasterWindow,
  setRasterRenderEngine,
  addZarrRasterLayer,
  queryZarrLayer,
  setZarrLayerSelector,
  registerTemporalLayer,
  unregisterTemporalLayer,
  getTimelineState,
  onTimelineChange: subscribeTimeline,
  setTimelineTime,
  setTimelinePlaying,
  setTimelineRange,
  clearTimelineRange,
  setTimelineGranularity,
  setPluginDeckLayers,
  startPluginMapRecording,
  queryOvertureFeatures: queryOvertureFeaturesDeferred,
  registerRightPanel,
  unregisterRightPanel,
  openRightPanel,
  collapseRightPanel,
  closeRightPanel,
  getActiveRightPanel,
  setActiveRightPanelDock,
  getActiveRightPanelDock,
  registerAssistantTool,
  registerAssistantToolSpec,
  registerAssistantGuidance,
  registerToolbarMenu,
  unregisterToolbarMenu,
  registerMenuContribution,
  unregisterMenuContribution,
  registerFileHandler,
  unregisterFileHandler,
  registerFloatingPanel,
  unregisterFloatingPanel,
  openFloatingPanel,
  closeFloatingPanel,
  getOpenFloatingPanels,
  getGeometryEditTargetLayerId,
  getLastGeometryEditEnd,
  subscribeGeometryEdit,
  isPluginEngineSupported,
  maplibreGeoEditorPlugin: builtInPluginMetadata(GEO_EDITOR_PLUGIN_ID),
  startLayerGeometryEdit,
  addLidarLayerFromUrl,
  addLidarLayerFromBytes,
};

/**
 * Builds the plugin API (`GeoLibreAppAPI`) against the app's real host
 * services. The implementation lives in `lib/app-api.ts`.
 *
 * @param mapControllerRef - The primary map engine, if any.
 * @returns The host's plugin API object.
 */
export function createAppAPI(
  mapControllerRef?: RefObject<MapEngine | null>,
): ReturnType<typeof buildAppAPI> {
  return buildAppAPI(mapControllerRef, appApiHost);
}

function setExternalPluginsLoaded(loaded: boolean): void {
  if (externalPluginsLoaded === loaded) return;
  externalPluginsLoaded = loaded;
  notifyExternalPluginsListeners();
}

function notifyExternalPluginsListeners(): void {
  for (const listener of externalPluginsListeners) listener();
}
// The manager's getProjectState always returns an empty manifestUrls list,
// so the before/after snapshots both graft on the store's real list to keep
// the no-change comparison meaningful.
function projectPluginStateSnapshot() {
  return {
    ...manager.getProjectState(),
    manifestUrls: useAppStore.getState().projectPlugins?.manifestUrls ?? EMPTY_PLUGIN_MANIFEST_URLS,
  };
}

/**
 * Activates a plugin named by a `?plugin=` deep link and records it in the
 * project's plugin state, so a later map re-init (a basemap or renderer swap)
 * restores it instead of closing it. The write does not mark the project dirty:
 * opening a link is not an edit.
 *
 * @param pluginId - The id of a registered plugin.
 * @param mapControllerRef - The primary map engine.
 * @returns Whether the plugin is active afterwards.
 */
export async function activateDeepLinkedPlugin(
  pluginId: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<boolean> {
  const activated = await manager.activate(pluginId, createAppAPI(mapControllerRef));
  if (!activated || !manager.isActive(pluginId)) return false;
  const nextState = projectPluginStateSnapshot();
  if (JSON.stringify(nextState) !== JSON.stringify(useAppStore.getState().projectPlugins)) {
    useAppStore.getState().setProjectPlugins(nextState, false);
  }
  return true;
}

/**
 * The installed plugins the AI Assistant may turn on: off, declaring assistant
 * tools, supported by the current renderer, and not hidden by the UI profile
 * (the same plugins the Plugins menu offers).
 *
 * @returns Each such plugin with its assistant description.
 */
export function listAssistantActivatablePlugins(): ActivatablePlugin[] {
  const renderer = useAppStore.getState().primaryRenderer;
  const { uiProfile } = useDesktopSettingsStore.getState().desktopSettings;
  return manager.list().flatMap((plugin) =>
    plugin.assistant &&
    !manager.isDisabled(plugin.id) &&
    !manager.isActive(plugin.id) &&
    isPluginEngineSupported(plugin, renderer) &&
    checkPluginApiCompatibility(plugin, resolveHostPluginApiVersion()).compatible &&
    isPluginVisible(uiProfile, plugin.id)
      ? [
          {
            id: plugin.id,
            name: plugin.name,
            description: plugin.assistant.description.trim(),
          },
        ]
      : [],
  );
}

/**
 * Turns a plugin on for the AI Assistant, as the Plugins menu does: a throw is
 * contained in diagnostics, and the project records the plugin as on.
 *
 * @param pluginId - The id of a plugin from {@link listAssistantActivatablePlugins}.
 * @param mapControllerRef - The primary map engine.
 * @returns Whether the plugin is on afterwards.
 */
export async function activatePluginForAssistant(
  pluginId: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<boolean> {
  if (manager.isActive(pluginId)) return true;
  const before = JSON.stringify(projectPluginStateSnapshot());
  const app = createAppAPI(mapControllerRef);
  let map: unknown = null;
  const project = useAppStore.getState().projectLoadCount;
  try {
    map = getControlMap(app);
    const activation = manager.activate(pluginId, app);
    void trackPendingChoice(pluginId, app);
    // A restore on a new map can drop this activation and start another one.
    const activated = (await activation) || (await manager.pendingActivation(pluginId));
    if (!activated || !manager.isActive(pluginId)) return false;
  } catch (error) {
    reportPluginError(pluginId, "activate", error);
    return false;
  }
  // A project opened in the meantime does not get the choice.
  if (useAppStore.getState().projectLoadCount === project) {
    savePluginChoice(pluginId, before, map ?? getControlMap(app));
  }
  return true;
}

/**
 * Turns a plugin off for Live MCP, as the Plugins menu does: a throw is
 * contained in diagnostics, and the project records the plugin as off.
 *
 * @param pluginId - The id of an installed plugin.
 * @param mapControllerRef - The primary map engine.
 * @returns Whether the plugin is still on afterwards.
 */
export async function deactivatePluginForLiveMcp(
  pluginId: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<boolean> {
  const before = JSON.stringify(projectPluginStateSnapshot());
  const app = createAppAPI(mapControllerRef);
  const project = useAppStore.getState().projectLoadCount;
  try {
    await manager.deactivate(pluginId, app);
  } catch (error) {
    reportPluginError(pluginId, "deactivate", error);
  }
  if (useAppStore.getState().projectLoadCount === project) {
    savePluginChoice(pluginId, before, getControlMap(app));
  }
  return manager.isActive(pluginId);
}

/**
 * Saves the live plugin state to the open project, unless it did not change or
 * the project's plugins are not restored yet: the live ones are then still the
 * previous project's, such as when one of them closes because this one opened.
 *
 * @param previousJson - The JSON of the plugin state before the change.
 */
function persistProjectPluginState(previousJson: string): void {
  if (!projectPluginsRestored()) return;
  const nextState = projectPluginStateSnapshot();
  if (JSON.stringify(nextState) === previousJson) return;
  useAppStore.getState().setProjectPlugins(nextState);
}

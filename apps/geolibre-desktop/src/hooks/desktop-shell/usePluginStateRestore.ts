import { PluginOperationSupersededError } from "@geolibre/plugins/runtime";
import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { nextSourceReloadRevision, setExternalDeckLayerOrderHandler } from "@geolibre/map";
import {
  applyRasterLayerOrder,
  clearAllDeferredRasterLayerIds,
  restoreRasterLayers,
} from "@geolibre/plugins/maplibre-raster";
import {
  applyStacSearchLayerOrder,
  restoreArcgisZarrLayers,
  restoreZarrLayers,
  restoreLidarLayers,
  restoreSplattingLayers,
} from "@geolibre/plugins/component-helpers";
import {
  DECK_VIZ_PLUGIN_ID,
  DIRECTIONS_PLUGIN_ID,
  EFFECTS_PLUGIN_ID,
  LAYER_CONTROL_PLUGIN_ID,
  REVERSE_GEOCODE_PLUGIN_ID,
} from "@geolibre/plugins/plugin-ids";
import {
  sunPanelStore,
  routeAnimationPanelStore,
  flightSimulatorPanelStore,
  godsEyeViewRuntime,
} from "../../lib/plugin-panel-stores";
import { restoreArcGISViewportLayers } from "@geolibre/plugins/arcgis-layer";
import { restoreDeckViz } from "@geolibre/plugins/deckgl-viz/overlay";
import { restoreDirections, reverseGeocodeRuntime } from "@geolibre/plugins/map-mode-state";
import { peekBuiltInPluginModule } from "@geolibre/plugins/builtin-plugins";
import { restorePlanetaryComputerLayers } from "@geolibre/plugins/maplibre-planetary-computer";
import { probeArcgisI3sLayers } from "@geolibre/plugins/arcgis-i3s-tiles";
import { restoreThreeDTilesLayers } from "@geolibre/plugins/maplibre-3d-tiles";
import { restoreVectorLayers } from "@geolibre/plugins/maplibre-vector";
import i18next from "i18next";
import { useEffect, useRef, useState, type RefObject } from "react";
import { notify } from "../../lib/notify";
import {
  dismissLocalArchiveReauthPrompt,
  extractProjectLocalPaths,
  findUnauthorizedProjectLocalPaths,
  promptReauthorizeLocalPaths,
  promptRetryLocalArchiveScopeCheck,
} from "../../lib/local-archive-reauth";
import { isTauri } from "../../lib/is-tauri";
import {
  rewriteLayerLocalPaths,
  takePendingLocalRelocation,
  type LocalPathRelocation,
} from "../../lib/file-io/project-local-references";
import { promptRelocateLocalFiles } from "../../lib/file-io/relocate-local-files";
import { localPathExists } from "../../lib/file-io/local-fs";
import { startupActivationSettled } from "../../lib/settle-gate";
import { restoreLocalFileLayers } from "../../lib/restore-local-layers";
import { restoreRemoteGeoJsonLayers } from "../../lib/restore-remote-geojson-layers";
import { hasReverseGeocodeConsent } from "../../lib/reverse-geocode-consent";
import {
  createAppAPI,
  getPluginManager,
  markPluginActivationSettled,
  reportPluginError,
  savePluginChoicesAfterRestore,
  unsavedPluginChoices,
} from "../usePlugins";

/** Saved point clouds that could not be reloaded vanish from the map otherwise. */
function notifyLidarRestoreFailed(error: unknown): void {
  console.warn("[lidar] failed to restore saved point clouds", error);
  notify.warning(i18next.t("notifications.lidarRestoreFailed"), {
    dedupeKey: "restore-lidar",
  });
}

interface PluginStateRestoreOptions {
  mapControllerRef: RefObject<MapEngine | null>;
  enforceViewerPlugins: () => void;
  externalPluginsReady: boolean;
  mapReadyGeneration: number;
  projectGeneration: number;
  /** Whether a `?url=` project (if the link has one) has finished loading. */
  projectUrlSettled: boolean;
}

/**
 * Restores the project's plugin state onto the map after a project load or map
 * (re)initialisation, and snapshots live plugin state before a renderer swap.
 *
 * @param options - The map engine, the viewer guard, and the generations that
 *   trigger a restore.
 */
export function usePluginStateRestore({
  mapControllerRef,
  enforceViewerPlugins,
  externalPluginsReady,
  mapReadyGeneration,
  projectGeneration,
  projectUrlSettled,
}: PluginStateRestoreOptions): number | null {
  const [restoredGeneration, setRestoredGeneration] = useState<number | null>(null);
  // Startup activation counts as settled only for the restore that follows the
  // `?url=` project, not the one for the empty project before it, since that
  // project's plugins are what a URL load's file handlers may come from.
  useEffect(() => {
    if (
      startupActivationSettled({
        projectUrlSettled,
        restoredGeneration,
        projectGeneration,
      })
    ) {
      markPluginActivationSettled();
    }
  }, [projectUrlSettled, restoredGeneration, projectGeneration]);
  // A renderer swap restores the plugins from the store's projectPlugins, which
  // is only refreshed when a plugin is toggled or moved, so it would roll every
  // plugin back to how it was then (a Time Slider stack added since came back
  // empty). Refresh it the moment the renderer changes: this store subscriber
  // runs synchronously inside setPrimaryRenderer, before React unmounts the old
  // map, so every plugin still reports its live state from a live control.
  // The project generation whose plugin state has been restored onto a map. A
  // swap before that restore must not snapshot the manager, which still holds
  // the previous project's plugins. Likewise the renderer they were restored
  // onto: a second swap before the new map's restore would read plugins whose
  // controls are already gone.
  const restoredPluginGeneration = useRef<number | null>(null);
  const restoredPluginRenderer = useRef<string | null>(null);
  // The map engine the plugins were last restored onto.
  const restoredPluginEngine = useRef<MapEngine | null>(null);
  useEffect(
    () =>
      useAppStore.subscribe((state, previous) => {
        if (
          state.primaryRenderer === previous.primaryRenderer ||
          // A project load brings its own plugin state; never overwrite it.
          state.projectGeneration !== previous.projectGeneration ||
          state.projectPlugins !== previous.projectPlugins ||
          restoredPluginGeneration.current !== state.projectGeneration ||
          restoredPluginRenderer.current !== previous.primaryRenderer
        )
          return;
        try {
          const manager = getPluginManager();
          const stored = state.projectPlugins;
          const live = manager.getProjectState(stored);
          // A plugin still registering (an external one loading) is not in
          // the live snapshot yet; keep what the project stored for it.
          const registered = new Set(manager.list().map((plugin) => plugin.id));
          const unregistered = (id: string) => !registered.has(id);
          const keep = <T>(record: Record<string, T> | undefined) =>
            Object.fromEntries(Object.entries(record ?? {}).filter(([id]) => unregistered(id)));
          const next = {
            ...live,
            // Keep every stored activation: a toggle already writes a
            // deliberate deactivation to the store, so an id still stored but
            // not live is one that failed to mount (or has not registered)
            // and should be retried on the new map.
            activePluginIds: [
              ...new Set([...live.activePluginIds, ...(stored?.activePluginIds ?? [])]),
            ],
            mapControlPositions: {
              ...keep(stored?.mapControlPositions),
              ...live.mapControlPositions,
            },
            settings: { ...keep(stored?.settings), ...live.settings },
            manifestUrls: stored?.manifestUrls ?? [],
          };
          if (JSON.stringify(next) === JSON.stringify(stored)) return;
          state.setProjectPlugins(next, false);
        } catch (error) {
          console.warn("[GeoLibre] Could not snapshot plugin state for the renderer swap", error);
          notify.warning(i18next.t("notifications.pluginSnapshotFailed"), {
            dedupeKey: "plugin-state-snapshot",
          });
        }
      }),
    [],
  );

  useEffect(() => {
    let current = true;
    setRestoredGeneration(null);
    // Restoration should run only when a project is loaded (projectGeneration)
    // or the map is reinitialised (mapReadyGeneration), not on every
    // incremental plugin write-back. projectPlugins is read from the store
    // snapshot at call time so it is always current without being a dependency.
    // Restore compatible plugins for either renderer. Native MapLibre layer
    // producers remain below their own capability gate.
    const engine = mapControllerRef.current;
    if (!externalPluginsReady || !mapReadyGeneration || !engine) return;
    const appAPI = createAppAPI(mapControllerRef);
    const pluginManager = getPluginManager();
    const sameEngine = restoredPluginEngine.current === engine;
    // A basemap change reports the same map ready again: not a project load.
    const styleReloaded = sameEngine && restoredPluginGeneration.current === projectGeneration;
    pluginManager.restoreProjectState(useAppStore.getState().projectPlugins, appAPI, {
      mapReplaced: restoredPluginEngine.current !== null && !sameEngine,
      styleReloaded,
      keepChoices: unsavedPluginChoices(appAPI),
    });
    // MapController.init mounts the on-map layer control by default, so hide it
    // explicitly when policy disables the layer-control built-in plugin.
    if (pluginManager.isDisabled(LAYER_CONTROL_PLUGIN_ID)) {
      appAPI.setBuiltInMapControlVisible("layer-control", false);
    }
    // This device's consent applies on every renderer, before a lazy activation
    // can attach a map-click listener and before renderer-specific restores.
    if (pluginManager.isActive(REVERSE_GEOCODE_PLUGIN_ID) && !hasReverseGeocodeConsent()) {
      pluginManager.deactivate(REVERSE_GEOCODE_PLUGIN_ID, appAPI);
    }
    restoredPluginEngine.current = engine;
    restoredPluginGeneration.current = projectGeneration;
    restoredPluginRenderer.current = useAppStore.getState().primaryRenderer;
    // Immediately after the restore, so a project that persisted the geo-editor
    // as active cannot re-arm editing inside a read-only viewer embed.
    enforceViewerPlugins();
    const search = window.location.search;
    void pluginManager
      .handleUrlParameters(new URLSearchParams(search), appAPI, `${projectGeneration}:${search}`)
      // `handleUrlParameters` activates plugins asynchronously, so it can land
      // after the synchronous pass above. No blocked plugin registers a URL
      // handler today, but "every activation path is covered" is the whole
      // point of the guard, so re-assert it once this settles rather than
      // leaving the next one to notice.
      .catch(console.error)
      .finally(() => {
        enforceViewerPlugins();
        if (current) setRestoredGeneration(projectGeneration);
      });
    // effects engine drives Cesium's sky box and atmosphere, the sun simulation
    // its lighting and clock, the flight simulator its camera. They rebind the
    // same way on both — a renderer swap rebuilds the engine, so the host
    // re-attaches them exactly as it does after a MapLibre re-init.
    //
    // Missing appearance settings reset this project's look before preparation.
    // The lazy proxy retains later previews while the implementation loads.
    // When Atmospheric Effects is disabled by policy (`plugins.disabledBuiltins`),
    // skip restoring it altogether so the lazy effects chunk and star catalog
    // stay off the startup path (leaving Cesium's native default sky untouched).
    if (!pluginManager.isDisabled(EFFECTS_PLUGIN_ID)) {
      const effectsPlugin = pluginManager.list().find(({ id }) => id === EFFECTS_PLUGIN_ID);
      if (
        !(styleReloaded && pluginManager.isActive(EFFECTS_PLUGIN_ID)) &&
        useAppStore.getState().projectPlugins?.settings?.[EFFECTS_PLUGIN_ID] === undefined
      )
        effectsPlugin?.applyProjectState?.(appAPI, undefined);
      // Even an inactive effects plugin must turn off Cesium's default sky.
      // Prepare the current project scope before reattaching either engine.
      void pluginManager
        .runPluginHelper(EFFECTS_PLUGIN_ID, appAPI, (_implementation, preparedApp) => {
          const module = peekBuiltInPluginModule("effects");
          if (!module) throw new Error("Prepared effects implementation is unavailable.");
          module.restoreEffects(
            preparedApp,
            pluginManager.isActive(EFFECTS_PLUGIN_ID),
            effectsPlugin?.getProjectState?.(),
          );
        })
        .catch((error: unknown) => {
          if (error instanceof PluginOperationSupersededError) return;
          reportPluginError(EFFECTS_PLUGIN_ID, "restore", error);
        });
    }
    // Not before the reset above, or it would save the previous project's look.
    savePluginChoicesAfterRestore();
    // The sun simulation reads/writes native map layers, so it must re-bind to
    // the (possibly new) map instance after a map re-init or basemap change.
    // Reattach only — it must NOT derive open/closed state here, which would
    // reset a locally-opened panel on an unrelated basemap swap or remote edit.
    // Project loads open/close it via the plugin's applyProjectState (invoked by
    // restoreProjectState above).
    sunPanelStore.runtime.reattach(appAPI);
    // The flight simulator holds a reference to the live map (and suspends its
    // interaction handlers while flying), so rebind it after a map re-init too.
    flightSimulatorPanelStore.runtime.reattach(appAPI);
    // VectorControl has a Cesium bridge and must restore on either engine.
    restoreVectorLayers(appAPI);
    // Engines that host the deck.gl overlay without a MapLibre map restore these
    // here; MapLibre restores them on the native path below.
    if (engine.capabilities.deckOverlay && !engine.capabilities.nativeMapInstance) {
      restoreThreeDTilesLayers(appAPI);
      void restoreLidarLayers(appAPI, { keepCamera: true }).catch(notifyLidarRestoreFailed);
    }
    // Same contract for the shared deck.gl overlay: re-attach it to the current
    // map and re-render any deckgl-viz layers a restored project carries. It
    // binds to either 2D engine (`getMap()` or `getMapboxMap()`), so it sits
    // above the native-map gate below; on Cesium the plugin manager has
    // already deactivated the plugin and this only clears its layers.
    restoreDeckViz(appAPI, pluginManager.isActive(DECK_VIZ_PLUGIN_ID));
    // The route animation owns native marker/trail layers, so rebind it to the
    // (possibly new) map after a re-init/basemap swap without deriving
    // open/closed state (project loads handle that via applyProjectState). It
    // binds to either 2D engine through getStyleMap, so it sits above the
    // native-map gate like the deck.gl overlay; on Cesium the plugin manager
    // has already deactivated it and this only detaches the engine.
    routeAnimationPanelStore.runtime.reattach(appAPI);
    // God's Eye View holds the Cesium handle it pushes its CZML feeds at, so it
    // has to rebind after a renderer swap too. It sits above the native-map gate
    // because the handle it wants is the globe's, which that gate excludes.
    // Reattach only — the per-feed toggles come from its applyProjectState.
    godsEyeViewRuntime.reattach(appAPI);
    // ArcGIS scene layers: read each one's layer document once, on any engine.
    // The 2D overlay probes as it mounts, but the globe draws scene layers
    // itself and has no other reader for the Building sublayer tree and base
    // elevation it uses (#3374).
    probeArcgisI3sLayers();
    // Rebind the directions tool to the (possibly new) map or Cesium control
    // facade after a re-init/swap, since restoreProjectState skips an
    // already-active plugin.
    restoreDirections(appAPI, pluginManager.isActive(DIRECTIONS_PLUGIN_ID));
    // Check whether any local files in this project lack Tauri scope access
    // BEFORE running `restoreLocalFileLayers` / `restoreRasterLayers`, so
    // unauthorized layers stay intact in the store until the user grants folder
    // access via the re-authorization prompt instead of being dropped immediately.
    const restoreLocalAndRasters = (
      skipPaths?: ReadonlySet<string>,
      onScopeDenied?: (paths: string[]) => void,
    ) => {
      if (!current) return;
      restoreRasterLayers(appAPI, {
        ...(skipPaths ? { skipPaths } : {}),
        ...(onScopeDenied ? { onScopeDenied } : {}),
      });
      void restoreLocalFileLayers(skipPaths ? { skipPaths } : undefined);
    };
    const runWithLocalReauthGate = () => {
      const layers = useAppStore.getState().layers;
      const projectLocalPaths = extractProjectLocalPaths(layers);
      // Files the project opener found at neither their recorded nor their
      // relative location. Their layers are kept out of the
      // first restore pass, which would otherwise drop them as unreadable, and
      // a "Locate folder…" prompt repoints them.
      const pendingRelocation = takePendingLocalRelocation(useAppStore.getState().projectPath);
      const relocationMissing = new Set(pendingRelocation?.missing ?? []);
      // Single per-project pending set so runtime scope denials (e.g. symlinked
      // TIFFs rejected on read) merge into earlier unresolved paths rather than
      // replacing the active prompt and stranding them.
      const pendingReauthPaths = new Set<string>();
      const getPendingReauthPaths = (): string[] => {
        const activeLocalPaths = new Set(extractProjectLocalPaths(useAppStore.getState().layers));
        for (const existing of [...pendingReauthPaths]) {
          if (!activeLocalPaths.has(existing)) pendingReauthPaths.delete(existing);
        }
        return [...pendingReauthPaths];
      };
      const reauthOptions = {
        isCancelled: () => !current,
        getPendingPaths: getPendingReauthPaths,
        onRestartPending: (restartPaths: string[]) => {
          for (const path of restartPaths) pendingReauthPaths.delete(path);
        },
      };
      const handleRuntimeScopeDenied = (deniedPaths: string[]) => {
        if (!current || deniedPaths.length === 0) return;
        const activeLocalPaths = new Set(extractProjectLocalPaths(useAppStore.getState().layers));
        for (const existing of [...pendingReauthPaths]) {
          if (!activeLocalPaths.has(existing)) pendingReauthPaths.delete(existing);
        }
        for (const path of deniedPaths) {
          if (activeLocalPaths.has(path)) pendingReauthPaths.add(path);
        }
        if (pendingReauthPaths.size > 0) {
          promptReauthorizeLocalPaths(
            [...pendingReauthPaths],
            handleAuthorizedPaths,
            reauthOptions,
          );
        }
      };
      const handleAuthorizedPaths = (authorizedPaths: string[]) => {
        if (!current || authorizedPaths.length === 0) return;
        const authorizedSet = new Set(authorizedPaths);
        for (const path of authorizedSet) {
          pendingReauthPaths.delete(path);
        }
        // Replay only layers backed by the newly authorized paths so
        // already-restored layers are never re-run unnecessarily, and retain
        // the denial callback in case a canonical target changes before read.
        void restoreLocalFileLayers({ onlyPaths: authorizedSet });
        restoreRasterLayers(appAPI, {
          onlyPaths: authorizedSet,
          onScopeDenied: handleRuntimeScopeDenied,
        });
        const currentLayers = useAppStore.getState().layers;
        // Signal `MapController.syncLayers` via the store (rather than mutating
        // MapLibre directly) to reload tile sources (e.g. `mbtiles://`,
        // `local-pmtiles://`, `local-vector://`) whose tile requests failed
        // before authorization.
        for (const layer of currentLayers) {
          if (!extractProjectLocalPaths([layer]).some((p) => authorizedSet.has(p))) continue;
          const hasTiles =
            Array.isArray(layer.source?.tiles) &&
            layer.source.tiles.some((t): t is string => typeof t === "string" && t.length > 0);
          const hasUrl = typeof layer.source?.url === "string" && layer.source.url.length > 0;
          if (!hasTiles && !hasUrl) continue;
          const nextRev = nextSourceReloadRevision(layer.metadata.sourceReloadRevision);
          useAppStore.getState().updateLayer(layer.id, {
            metadata: { ...layer.metadata, sourceReloadRevision: nextRev },
          });
        }
        const hasAuthorizedVector = currentLayers.some(
          (layer) =>
            layer.type !== "lidar" &&
            layer.type !== "cog" &&
            extractProjectLocalPaths([layer]).some((p) => authorizedSet.has(p)),
        );
        if (hasAuthorizedVector) {
          // `restoreVectorLayers` skips already-loaded and in-flight layer IDs.
          restoreVectorLayers(appAPI);
        }
        const hasAuthorizedLidar = currentLayers.some(
          (layer) =>
            layer.type === "lidar" &&
            extractProjectLocalPaths([layer]).some((p) => authorizedSet.has(p)),
        );
        if (hasAuthorizedLidar) {
          // `restoreLidarLayers` skips already-loaded and pending point clouds.
          void restoreLidarLayers(appAPI, { keepCamera: true }).catch(notifyLidarRestoreFailed);
        }
      };
      const handleRelocated = (relocations: LocalPathRelocation[]) => {
        if (!current || relocations.length === 0) return;
        const mapping = new Map(relocations.map((item) => [item.from, item.to]));
        for (const layer of useAppStore.getState().layers) {
          const rewritten = rewriteLayerLocalPaths(layer, mapping);
          if (rewritten === layer) continue;
          useAppStore.getState().updateLayer(layer.id, {
            sourcePath: rewritten.sourcePath,
            source: rewritten.source,
            metadata: rewritten.metadata,
          });
        }
        for (const item of relocations) relocationMissing.delete(item.from);
        handleAuthorizedPaths(relocations.map((item) => item.to));
      };
      if (pendingRelocation && relocationMissing.size > 0) {
        promptRelocateLocalFiles(
          [...relocationMissing],
          pendingRelocation.references,
          handleRelocated,
          { isCancelled: () => !current, exists: localPathExists },
        );
      }
      if (!isTauri() || projectLocalPaths.length === 0) {
        restoreLocalAndRasters(undefined, isTauri() ? handleRuntimeScopeDenied : undefined);
        return;
      }
      void findUnauthorizedProjectLocalPaths(layers)
        .then((unauthorized) => {
          if (!current) return;
          for (const path of unauthorized) pendingReauthPaths.add(path);
          if (unauthorized.length > 0) {
            promptReauthorizeLocalPaths(
              getPendingReauthPaths(),
              handleAuthorizedPaths,
              reauthOptions,
            );
          }
          const skipSet = new Set([...unauthorized, ...relocationMissing]);
          restoreLocalAndRasters(skipSet.size > 0 ? skipSet : undefined, handleRuntimeScopeDenied);
        })
        .catch((error: unknown) => {
          console.warn("[GeoLibre] Could not verify local archive scope authorization", error);
          for (const path of projectLocalPaths) pendingReauthPaths.add(path);
          // Keep unchecked local rasters deferred and offer a retry-check
          // prompt while continuing to restore remote rasters normally.
          restoreLocalAndRasters(new Set(projectLocalPaths), handleRuntimeScopeDenied);
          promptRetryLocalArchiveScopeCheck(layers, handleAuthorizedPaths, reauthOptions);
        });
    };
    if (!engine.capabilities.nativeMapInstance) {
      // Safe for every non-nativeMapInstance engine: Mapbox replays via its
      // raster control, while ArcGIS and Cesium hit `drawsCogNatively` ->
      // `restoreNativeRasterFiles`, which ONLY populates `localBytesUrl` for
      // local file COGs (never touching remote URL COGs or mounting a MapLibre
      // raster control).
      runWithLocalReauthGate();
      // Both draw Zarr from the layer record, so only the Time Slider binding
      // needs restoring (opengeos/GeoLibre#2261). Mapbox hosts the MapLibre
      // Zarr control, so its saved layers are re-added through it.
      if (engine.capabilities.nativeZarr) restoreArcgisZarrLayers();
      else void restoreZarrLayers(appAPI);
      void restoreRemoteGeoJsonLayers();
      // Same cleanup as the native path: this branch also starts an async
      // handleUrlParameters above, so an older completion must not publish its
      // generation after a newer restore has started.
      return () => {
        current = false;
        dismissLocalArchiveReauthPrompt();
        clearAllDeferredRasterLayerIds();
      };
    }
    restoreThreeDTilesLayers(appAPI);
    runWithLocalReauthGate();
    restorePlanetaryComputerLayers(appAPI);
    // Re-draw saved Zarr layers. Like a COG or a point cloud, a `zarr` layer
    // restores into the store as an inert record: the Zarr control draws it,
    // not layer sync, so without this it shows in the panel and paints nothing.
    void restoreZarrLayers(appAPI);
    // Re-bind saved ArcGIS feature layers to the viewport. Without this a
    // reopened project's layer stays frozen on the extent it was saved with.
    restoreArcGISViewportLayers(appAPI);
    // Re-stream saved LiDAR (COPC) point clouds. A `lidar-url` layer restores
    // into the store as inert metadata; the point cloud is loaded by the LiDAR
    // control, not the store, so without this the layer shows in the panel but
    // renders nothing. `keepCamera` holds the project's saved view instead of
    // flying to each cloud.
    void restoreLidarLayers(appAPI, { keepCamera: true }).catch(notifyLidarRestoreFailed);
    // Same for saved Gaussian splats and 3D models (`splatting-url`): the
    // splatting control draws them, so reload them through it.
    void restoreSplattingLayers(appAPI).catch((error: unknown) => {
      console.warn("[splatting] failed to restore saved layers", error);
      notify.warning(i18next.t("notifications.splattingRestoreFailed"), {
        dedupeKey: "restore-splatting",
      });
    });
    // Fetch plain GeoJSON layers that reference their data by URL (#3508).
    void restoreRemoteGeoJsonLayers();
    // Let layer-sync push the store-derived beforeId into the control that owns
    // each deck.gl COG raster so it interleaves with vector layers instead of
    // always drawing on top. Two controls render such layers: the raster
    // control and the STAC Search control (#1718). The STAC one claims only its
    // own layer ids, so ask it first and fall through for everything else.
    setExternalDeckLayerOrderHandler((layerId, beforeId) => {
      if (applyStacSearchLayerOrder(layerId, beforeId)) return;
      applyRasterLayerOrder(layerId, beforeId);
    });
    // Consent was checked before the renderer-specific branches above; rebind
    // only a provider that has already loaded and survived that guard.
    reverseGeocodeRuntime.restore(appAPI, pluginManager.isActive(REVERSE_GEOCODE_PLUGIN_ID));
    return () => {
      current = false;
      dismissLocalArchiveReauthPrompt();
      clearAllDeferredRasterLayerIds();
    };
  }, [
    enforceViewerPlugins,
    externalPluginsReady,
    mapReadyGeneration,
    projectGeneration,
    mapControllerRef,
  ]);
  return restoredGeneration;
}

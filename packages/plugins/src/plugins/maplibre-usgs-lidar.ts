/// <reference path="../maplibre-gl-usgs-lidar.d.ts" />
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import {
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type MapProjection,
  useAppStore,
} from "@geolibre/core";
import type { UsgsLidarControl, UsgsLidarControlOptions } from "maplibre-gl-usgs-lidar";
import { pluginDisplayTitle } from "../plugin-i18n";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { mountMapControlInPanel, unmountMapControlFromPanel } from "./dockable-map-control";
import { getControlMap } from "./style-map";
import { bindUsgsLidarLayerSync } from "./usgs-lidar-layer-sync";
import { installUsgsLidarServiceFetch } from "./usgs-lidar-fetch";

const PANEL_ID = "usgs-lidar-panel";

// The deck.gl point-cloud overlay only renders correctly under the Mercator
// projection: the streaming loader's viewport math breaks under GeoLibre's
// default Globe projection, so the cloud is invisible at the dataset extent and
// only appears once zoomed in close. Force Mercator while the plugin is active
// and restore the user's previous projection on deactivate.
function forceMercatorProjection(): MapProjection | null {
  const store = useAppStore.getState();
  const { map } = store.preferences;
  if (map.projection === "mercator") return null;
  const projectionToRestore = map.projection;
  store.setPreferences({
    ...store.preferences,
    map: { ...map, projection: "mercator" },
  });
  return projectionToRestore;
}

function restoreProjection(projectionToRestore: MapProjection | null): void {
  if (projectionToRestore === null) return;
  const previous = projectionToRestore;
  const store = useAppStore.getState();
  const { map } = store.preferences;
  // Only restore if we are still in the Mercator projection we forced; if the
  // user changed it manually in the meantime, leave their choice alone.
  if (map.projection !== "mercator") return;
  store.setPreferences({
    ...store.preferences,
    map: { ...map, projection: previous },
  });
}

// USGS 3DEP Elevation Index (WMS) showing where 3DEP LiDAR point clouds exist,
// added as a store layer alongside the control so users can see coverage before
// searching. Hidden once zoomed past the survey overview, where the point cloud
// itself takes over.
const DEP_INDEX_LAYER_ID = "usgs-lidar-3dep-index";
const DEP_INDEX_SOURCE_ID = "usgs-lidar-3dep-index-source";
// LAYERS=23 is the 3DEP LiDAR (point-cloud) coverage footprint layer in the
// USGS 3DEPElevationIndex WMS. If USGS re-orders the service this silently shows
// the wrong coverage; verify the index against the service's GetCapabilities:
// https://index.nationalmap.gov/arcgis/services/3DEPElevationIndex/MapServer/WMSServer?SERVICE=WMS&REQUEST=GetCapabilities
const DEP_INDEX_TILE_URL =
  "https://index.nationalmap.gov/arcgis/services/3DEPElevationIndex/MapServer/WMSServer?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&FORMAT=image/png&TRANSPARENT=true&LAYERS=23&SRS=EPSG:3857&STYLES=&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}";

function addDepIndexLayer(): void {
  const store = useAppStore.getState();
  if (store.layers.some((layer) => layer.id === DEP_INDEX_LAYER_ID)) return;
  const layer: GeoLibreLayer = {
    id: DEP_INDEX_LAYER_ID,
    name: "3DEP LiDAR Coverage",
    type: "raster",
    source: {
      type: "raster",
      sourceId: DEP_INDEX_SOURCE_ID,
      tiles: [DEP_INDEX_TILE_URL],
      tileSize: 256,
    },
    visible: true,
    opacity: 0.7,
    style: { ...DEFAULT_LAYER_STYLE, maxZoom: 10 },
    metadata: {
      externalNativeLayer: true,
      identifiable: false,
      nativeLayerIds: [DEP_INDEX_LAYER_ID],
      sourceId: DEP_INDEX_SOURCE_ID,
      sourceIds: [DEP_INDEX_SOURCE_ID],
      tileUrl: DEP_INDEX_TILE_URL,
    },
    sourcePath: DEP_INDEX_TILE_URL,
  };
  store.addLayer(layer);
}

function removeDepIndexLayer(): void {
  useAppStore.getState().removeLayer(DEP_INDEX_LAYER_ID);
}

const USGS_LIDAR_OPTIONS = {
  // Not used for layout (the dock owns placement); the control still reads it
  // for its hidden toggle and the internal LidarControl it registers.
  position: "top-left",
  title: "USGS LiDAR",
  collapsed: false,
  panelWidth: 380,
  maxHeight: 600,
  // Forward render settings to the internal LidarControl. `copcLoadingMode:
  // "dynamic"` streams viewport-appropriate octree levels so the cloud stays
  // visible when zoomed out to the dataset extent; the default "full" mode only
  // renders once zoomed in close.
  lidarControlOptions: {
    pointSize: 2,
    colorScheme: "elevation",
    copcLoadingMode: "dynamic",
    // Match the deleted standalone plugin and the Components LidarControl: keep
    // the point cloud non-pickable so deck.gl doesn't register hover/click
    // handlers on every tile (avoids interaction jank and stray tooltips).
    pickable: false,
  },
} satisfies UsgsLidarControlOptions;

/**
 * Whether the plugin runs on the Cesium globe, where the deck.gl overlay the
 * control renders through has no map to attach to and the store rows are drawn
 * by the globe's own point-cloud renderer instead.
 *
 * @param app - The host app API.
 * @returns True on the globe.
 */
function onGlobe(app: GeoLibreAppAPI): boolean {
  // This runs synchronously in `activate`, before the dynamic `@geolibre/map`
  // import on the globe path can resolve, so `rendererCapabilities` (a value
  // export of that root, which this package only type-imports statically) is
  // not available here; the kind is read directly.
  // eslint-disable-next-line local/no-renderer-kind-checks -- runs before the lazy map import that would carry the capability lookup
  return app.getMapRenderer?.() === "cesium";
}

/**
 * The check for which store rows the active map draws itself, for
 * {@link bindUsgsLidarLayerSync}'s `drawsRow`: the globe's own
 * `isCesiumSupportedLayerType`, fetched lazily with the map package's heavy
 * root entry, or `undefined` off the globe, where the control's overlay draws.
 *
 * @param app - The host app API.
 * @param importMap - Loads `@geolibre/map` (injectable for tests).
 * @returns The row check, or `undefined` off the globe.
 */
export async function loadDrawsRow(
  app: GeoLibreAppAPI,
  importMap: () => Promise<{
    isCesiumSupportedLayerType: (layer: GeoLibreLayer) => boolean;
  }> = () => import("@geolibre/map"),
): Promise<((layer: GeoLibreLayer) => boolean) | undefined> {
  if (!onGlobe(app)) return undefined;
  return (await importMap()).isCesiumSupportedLayerType;
}

type UsgsLidarModule = Pick<
  typeof import("maplibre-gl-usgs-lidar"),
  "UsgsLidarControl" | "UsgsLidarLayerAdapter"
>;

/**
 * Standalone USGS 3DEP LiDAR plugin. Wraps the same `UsgsLidarControl` that the
 * Components plugin surfaces via its `usgsLidar` default control, hosting its
 * panel in GeoLibre's dockable side panel (listed under Plugins > Web Services).
 */
export function createMaplibreUsgsLidarPlugin(
  loadControl: () => Promise<UsgsLidarModule> = () => import("maplibre-gl-usgs-lidar"),
): GeoLibrePlugin {
  let projectionToRestore: MapProjection | null = null;
  let usgsLidarControl: UsgsLidarControl | null = null;
  let stopLayerSync: (() => void) | null = null;
  let unregisterPanel: (() => void) | null = null;
  let restoreServiceFetch: (() => void) | null = null;
  let pluginActive = false;
  let cleanupInProgress = false;
  let activationGeneration = 0;

  /**
   * Tear down every side effect, even when one host callback fails. References
   * are cleared before callbacks so a panel-close-triggered deactivate is safe.
   */
  const cleanup = (app: GeoLibreAppAPI, closePanel = true): void => {
    if (cleanupInProgress) return;
    cleanupInProgress = true;
    let firstError: unknown;
    try {
      pluginActive = false;
      activationGeneration += 1;
      const restoreFetch = restoreServiceFetch;
      restoreServiceFetch = null;
      const previousProjection = projectionToRestore;
      projectionToRestore = null;
      const stopSync = stopLayerSync;
      stopLayerSync = null;
      const control = usgsLidarControl;
      usgsLidarControl = null;
      const unregister = unregisterPanel;
      unregisterPanel = null;

      const attempt = (operation: () => void): void => {
        try {
          operation();
        } catch (error) {
          firstError ??= error;
        }
      };
      attempt(() => restoreFetch?.());
      attempt(() => restoreProjection(previousProjection));
      attempt(removeDepIndexLayer);
      attempt(() => stopSync?.());
      attempt(() => {
        if (control) unmountMapControlFromPanel(control);
      });
      if (closePanel) attempt(() => app.closeRightPanel?.(PANEL_ID));
      attempt(() => unregister?.());
    } finally {
      cleanupInProgress = false;
    }
    if (firstError !== undefined) throw firstError;
  };

  return {
    ...builtInPluginProperties("maplibre-gl-usgs-lidar"),

    // The point clouds stream through a deck.gl overlay (`lidar-url` layers are
    // plugin-owned on Mapbox) and the 3DEP coverage index is a raster tile
    // layer the engine adopts under its native ids. On the Cesium globe the
    // control runs on the host's facade map: its search footprints become
    // ground-clamped entities, and each loaded cloud's store row (a COPC or EPT
    // URL) is decoded and drawn by the globe's own point-cloud renderer.

    activate: (app: GeoLibreAppAPI) => {
      if (!getControlMap(app) || !app.registerRightPanel || !app.openRightPanel) return false;
      try {
        // A repeated activate must not drop the saved projection or leak the
        // previous panel registration and fetch route: undo it first.
        if (pluginActive) cleanup(app, false);
        pluginActive = true;
        const generation = ++activationGeneration;
        restoreServiceFetch = installUsgsLidarServiceFetch(app.nativeFetch);

        // Apply the side effects up front: the plugin manager marks the plugin
        // active as soon as activate returns, so deactivate is always reachable to
        // undo them, and the control below loads asynchronously.
        // The globe draws the clouds itself (see bindUsgsLidarLayerSync), and
        // Mercator there would morph it into its 2D scene mode.
        if (!onGlobe(app)) projectionToRestore = forceMercatorProjection();
        addDepIndexLayer();

        unregisterPanel = app.registerRightPanel({
          id: PANEL_ID,
          title: pluginDisplayTitle(app, "maplibre-gl-usgs-lidar", "USGS LiDAR"),
          dock: "replace-style",
          defaultWidth: 380,
          deactivatePluginOnClose: true,
          render: (container) => {
            let unmount: (() => void) | null = null;
            let ownSync: (() => void) | null = null;
            let ownControl: UsgsLidarControl | null = null;
            let disposed = false;
            // Defer the heavy deck.gl/loaders.gl dependency tree until the user
            // first enables the viewer, so it stays out of the startup bundle.
            // On the globe, also load the check for which rows it draws itself.
            void Promise.all([loadControl(), loadDrawsRow(app)])
              .then(
                ([
                  { UsgsLidarControl: UsgsLidarControlClass, UsgsLidarLayerAdapter },
                  drawsRow,
                ]) => {
                  if (disposed || !pluginActive || generation !== activationGeneration) return;
                  const control = new UsgsLidarControlClass(USGS_LIDAR_OPTIONS);
                  // No onMountFailure close: it would deactivate the plugin before
                  // the throw below reaches .catch, which would then skip its log.
                  const mounted = mountMapControlInPanel(app, control, container);
                  // Route a failed mount through .catch, which logs and cleans up.
                  if (!mounted)
                    throw new Error("USGS LiDAR control could not be mounted in the panel");
                  usgsLidarControl = control;
                  ownControl = control;
                  unmount = mounted;
                  // List each loaded point cloud in the Layers panel.
                  // On the globe the rows are what draws: it decodes each row's
                  // COPC/EPT URL as a point cloud of its own.
                  ownSync = bindUsgsLidarLayerSync(control, new UsgsLidarLayerAdapter(control), {
                    drawsRow,
                  });
                  stopLayerSync = ownSync;
                  control.expand();
                },
              )
              .catch((error: unknown) => {
                if (disposed || !pluginActive || generation !== activationGeneration) return;
                console.error("[maplibre-usgs-lidar] failed to load control:", error);
                // Clean up directly: closeRightPanel is optional and may throw, so
                // it cannot be the sole route to lifecycle teardown.
                try {
                  cleanup(app);
                } catch (cleanupError) {
                  console.error("[maplibre-usgs-lidar] failed to clean up control:", cleanupError);
                }
              });
            return () => {
              disposed = true;
              // Touch only what this render created: a later activation may
              // already own the shared references, and cleanup() may already
              // have stopped this render's sync and cleared them.
              if (ownSync && stopLayerSync === ownSync) {
                stopLayerSync = null;
                ownSync();
              }
              ownSync = null;
              if (ownControl && usgsLidarControl === ownControl) usgsLidarControl = null;
              ownControl = null;
              unmount?.();
              unmount = null;
            };
          },
        });
        if (!app.openRightPanel(PANEL_ID)) {
          cleanup(app, false);
          return false;
        }
      } catch (error) {
        try {
          cleanup(app);
        } catch {
          // Preserve the activation error after attempting every rollback.
        }
        throw error;
      }
    },
    deactivate: (app: GeoLibreAppAPI) => cleanup(app),
  };
}

export const maplibreUsgsLidarPlugin = createMaplibreUsgsLidarPlugin();

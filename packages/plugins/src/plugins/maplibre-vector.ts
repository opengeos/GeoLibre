import {
  DUCKDB_VECTOR_FEATURE_WARN_COUNT,
  DUCKDB_VECTOR_ROUTE_BYTES,
  effectiveLayerRenderState,
  getSpatialExtensionPath,
  hasPathTraversal,
  isImdfZipBlob,
  probeImdfZipUrl,
  shouldZoomToNewLayers,
  useAppStore,
} from "@geolibre/core";
import type { GeoLibreLayer, ImdfUrlProbe, LayerGroup } from "@geolibre/core";
// Imported from the `/errors` subpath, a standalone entry point holding just
// these helpers. The package root re-exports VectorControl, so importing from
// there would statically pull the control's module graph in and undo the
// deliberate lazy `import("maplibre-gl-vector")` in getVectorControlClass.
import { isVectorLayerSelectionCancelled } from "maplibre-gl-vector/errors";
import type {
  VectorControl,
  VectorControlEventHandler,
  VectorLayerInfo,
  VectorLayerOptions,
  VectorSampleDataset,
} from "maplibre-gl-vector";
import type {
  GeoLibreAppAPI,
  GeoLibreMapControlPosition,
  GeoLibrePickedVectorFile,
} from "../types";
import {
  adoptVectorControlLayers,
  isAdoptableVectorInfo,
  isAdoptedVectorLayer,
  isEmbeddableLocalVectorLayer,
  isVectorControlStoreLayer,
  needsAdoptedVectorReplay,
  rememberControlVectorRenderState,
  resetVectorStoreSyncSuspension,
  resumeVectorStoreSync,
  savedVectorState,
  suspendVectorStoreSync,
  syncVectorLayersToStore,
  unwireVectorStoreSync,
  wireVectorStoreSync,
} from "./vector-layer-sync";
import { bridgeVectorControlToStore, exceedsCesiumVectorLimit } from "./vector-cesium-bridge";
import { applyInitialVectorStyles, groupVectorContainerImports } from "./vector-container-group";
import { readableStacLayerHref } from "./stac-signing";
import { focusPanel, restorePanelFocus } from "./panel-focus";
import type { FeatureCollection } from "geojson";

const vectorControlPosition: GeoLibreMapControlPosition = "top-left";
const VECTOR_PANEL_CLASS = "geolibre-vector-panel";

// Extensions the desktop restore will re-read from a path persisted in a
// project file. Generous enough for every format the Add Vector Layer panel
// loads (the spatial extension's GDAL readers), but a guard so a hand-edited
// project cannot point `sourcePath` at an arbitrary file on disk. Matched
// case-insensitively against the end of the path. Keep this in sync with
// `VECTOR_FILE_DIALOG_EXTENSIONS` in the desktop app's `file-io/paths.ts` (the
// package boundary prevents sharing the list): a format loadable through the
// picker but missing here would be dropped on reopen.
const RESTORABLE_VECTOR_PATH =
  /\.(geojson|json|gpkg|geoparquet|parquet|fgb|flatgeobuf|csv|tsv|kml|kmz|gml|gpx|dxf|tab|shp|zip)$/i;

// Generic, non-loading watermark for the URL input. The real demonstration
// links live in SAMPLE_VECTOR_DATASETS below, so the input no longer ships
// prefilled with a live URL (see opengeos/GeoLibre#661).
const VECTOR_URL_PLACEHOLDER = "https://example.com/data.geojson";

// One-click sample datasets shown under the URL input. Edit this list to
// offer different (or more) demonstration layers; loading is opt-in, so an
// empty list simply hides the row. URLs must be CORS-enabled to load in the
// browser build; source.coop sends `Access-Control-Allow-Origin: *`.
const SAMPLE_VECTOR_DATASETS: VectorSampleDataset[] = [
  {
    label: "Countries",
    url: "https://data.source.coop/giswqs/opengeos/countries.parquet",
  },
  {
    label: "US cities",
    url: "https://data.source.coop/giswqs/opengeos/us_cities.geojson",
  },
  {
    label: "World cities",
    url: "https://data.source.coop/giswqs/opengeos/world_cities.geojson",
  },
  {
    label: "Las Vegas buildings",
    url: "https://data.source.coop/giswqs/opengeos/las-vegas-buildings.geojson",
  },
  {
    // OpenStreetMap indoor mapping (rooms and corridors with a `level`), for
    // 3D indoor views (#3341). Data © OpenStreetMap contributors, ODbL.
    label: "Berlin Hbf indoor (OSM)",
    url: "https://data.source.coop/giswqs/opengeos/berlin-hbf-indoor.geojson",
  },
  {
    // Apple's IMDF sample venue (MIT licensed), opened by GeoLibre's IMDF
    // importer as stacked, floor-picker-linked layers (#3341).
    label: "Dinoseum indoor venue (IMDF)",
    url: "https://data.source.coop/giswqs/opengeos/Dinoseum.zip",
  },
  {
    label: "H3 building counts",
    url: "https://data.source.coop/giswqs/opengeos/building_count_h3.parquet",
  },
];

// This type mirrors an undocumented private member of VectorControl from
// maplibre-gl-vector (verified against v0.5.1). Access is optional (?.) so a
// rename in a future release degrades to a no-op rather than a crash --
// re-verify this name AND the .vector-control-close selector in
// wireVectorCloseButton when bumping the dependency.
type VectorControlInternals = {
  _panel?: HTMLElement;
};

type VectorControlConstructor = typeof VectorControl;

let vectorControlClassPromise: Promise<VectorControlConstructor> | null = null;
let vectorControl: VectorControl | null = null;
let vectorControlMounted = false;
let openPanelTimeout: number | null = null;
let restorePanelExpandTimeout: number | null = null;
/**
 * The `projectGeneration` in which the user last opened the panel, or null once
 * it is closed. A restore pass for that same project (the map finishing its
 * first style load, a basemap swap) must not apply the project's saved panel
 * state over the user's newer choice: opening Add Data → Vector Layer before
 * the basemap loaded used to show the panel and then hide it again (#2895).
 */
let panelOpenedInGeneration: number | null = null;
/**
 * Layer ids with an `addData` replay in flight, from project restore or from
 * replayVectorControlLayerById.
 *
 * `control.getLayer(id)` cannot serve as the guard on its own: the control only
 * registers a layer once its data has loaded, so during that window an id looks
 * absent to everyone. A refresh tick landing mid-restore would then re-add a
 * layer restore is already loading, costing a redundant download and a
 * duplicate-id throw. Claiming the id for the whole replay closes that window.
 */
const replayingLayerIds = new Set<string>();
const replayAdoptionGuards = new Map<string, () => boolean>();

/**
 * Layers whose replay failed (a download error, an unreadable source). They are
 * kept in the project rather than pruned by the closing sync: a feed that was
 * briefly unreachable must not cost the user their layers.
 *
 * Module-scoped for the same reason `replayingLayerIds` is. Overlapping restore
 * passes divide the layers between them — the claim above makes each id the
 * property of exactly one pass — but every pass ends with its own
 * `syncVectorLayersToStore`, and the *last* one to run has the final say, since
 * the suspension counter only clears once all of them have resumed. A call-local
 * set would leave that final sync knowing only its own pass's failures and
 * pruning its sibling's, which is precisely the loss this restore path exists to
 * prevent.
 */
const failedLayerIds = new Set<string>();

/**
 * Claims `id` for the duration of a replay so nothing else re-adds the same
 * layer while it loads.
 *
 * @param id - The layer id being replayed.
 * @param replay - The in-flight replay promise.
 * @returns The same promise, with the claim released once it settles.
 */
function trackReplay(id: string, replay: Promise<unknown>): Promise<unknown> {
  replayingLayerIds.add(id);
  // A fresh attempt supersedes any earlier verdict for this id, so a refresh
  // that succeeds clears the mark a previous failure left behind. Only this
  // replay's own onError can put it back.
  failedLayerIds.delete(id);
  return replay.finally(() => replayingLayerIds.delete(id));
}
/** One KML/KMZ file handed to the host importer. */
export interface KmlFileImport {
  file: File;
  /**
   * Absolute filesystem path, when the host picked or dropped the file
   * natively. It lets the importer re-read the archive later (a Super-Overlay's
   * tile pyramid is not embedded in the project), so pass it whenever known.
   */
  sourcePath?: string;
}

export type KmlFileImportHandler = (files: KmlFileImport[]) => void | Promise<void>;

let kmlFileImportHandler: KmlFileImportHandler | null = null;

/**
 * Let the host app handle KML/KMZ constructs that are not vector datasets
 * (GroundOverlay, Model, and Super-Overlay) before the vector control sends
 * them to DuckDB/GDAL.
 */
export function setKmlFileImportHandler(handler: KmlFileImportHandler | null): void {
  kmlFileImportHandler = handler;
}

/**
 * Opens the maplibre-gl-vector panel, mounting the control on first use.
 * Replaces the former Add Vector Layer dialog: the panel loads GeoJSON,
 * GeoPackage, Shapefile, GeoParquet, FlatGeobuf, CSV, and other
 * GDAL-readable formats from URLs or local files (drag-and-drop), renders
 * large datasets as DuckDB-generated dynamic tiles, and edits per-layer
 * styles.
 *
 * @param app - The GeoLibre app API.
 */
export function openVectorLayerPanel(app: GeoLibreAppAPI): void {
  const openedInGeneration = useAppStore.getState().projectGeneration;
  void (async () => {
    const control = await ensureVectorControl(app);
    if (!control) return;
    // Recorded only once the control exists, so a failed open never makes a
    // later restore skip the project's saved panel state.
    panelOpenedInGeneration = openedInGeneration;
    // Defer by one task so the control finishes its mount cycle before the
    // panel is shown and expanded, matching the other standalone panels
    // (Earth Engine, 3D Tiles, raster); expanding in the same task as
    // addControl can measure the panel before MapLibre has laid the
    // control out. Tracked so close/teardown can cancel it before it runs
    // against a torn-down control.
    if (openPanelTimeout !== null) window.clearTimeout(openPanelTimeout);
    openPanelTimeout = window.setTimeout(() => {
      openPanelTimeout = null;
      // The IIFE's catch cannot see exceptions thrown in this later task.
      try {
        showVectorControl(control);
        control.expand();
        // Idempotent (guarded by a dataset flag / null checks): retried on
        // every open so the panel chrome stays wired even if a future
        // upstream release builds the panel DOM lazily on first expand.
        wireVectorCloseButton(control);
        applyVectorPanelClass(control);
        wireDesktopFilePicker(control, app);
        wireKmlFileImporter(control);
        // Take keyboard focus off the menu trigger and into the panel (#2895).
        focusPanel((control as unknown as VectorControlInternals)._panel, VECTOR_CLOSE_SELECTOR);
      } catch (error) {
        console.error("[GeoLibre] Failed to open the vector layer panel", error);
      }
    }, 0);
  })().catch((error) => {
    console.error("[GeoLibre] Failed to open the vector layer panel", error);
  });
}

export function closeVectorLayerPanel(app: GeoLibreAppAPI): void {
  panelOpenedInGeneration = null;
  if (openPanelTimeout !== null) {
    window.clearTimeout(openPanelTimeout);
    openPanelTimeout = null;
  }
  if (restorePanelExpandTimeout !== null) {
    window.clearTimeout(restorePanelExpandTimeout);
    restorePanelExpandTimeout = null;
  }

  if (vectorControl && vectorControlMounted) {
    app.removeMapControl(vectorControl);
    return;
  }

  unwireVectorStoreSync();
  resetVectorStoreSyncSuspension();
  replayAdoptionGuards.clear();
  vectorControl = null;
  vectorControlMounted = false;
}

/**
 * Re-fetches a URL-backed Add Vector Layer layer in place through the
 * control's reloadLayer API, preserving the layer id. Returns the refreshed
 * layer info, or undefined when the control singleton is null (not yet
 * created or already removed) or the layer id is unknown to the control.
 *
 * @param id - The store/control layer id.
 * @returns The refreshed layer info, or undefined.
 */
export async function reloadVectorControlLayer(id: string): Promise<VectorLayerInfo | undefined> {
  if (!vectorControl) return undefined;
  return vectorControl.reloadLayer(id);
}

/** Read complete source features for an imported vector layer, including tiled layers. */
export async function getVectorLayerGeoJSON(id: string): Promise<FeatureCollection | null> {
  return vectorControl?.getLayerGeoJSON(id) ?? null;
}

/**
 * Reads one Add Vector Layer attribute without materializing tiled geometry.
 *
 * @param id The store/control layer id.
 * @param property The attribute field name.
 * @returns Non-null field values, or null when the control cannot read them.
 */
export async function getVectorLayerPropertyValues(
  id: string,
  property: string,
): Promise<unknown[] | null> {
  return vectorControl?.getLayerPropertyValues(id, property) ?? null;
}

/**
 * Replays URL-backed vector layers from the loaded project into the
 * control and drops control layers the project does not contain. Called by
 * the desktop shell whenever a project is loaded or the map is
 * reinitialised, mirroring restoreRasterLayers. Local-file layers cannot
 * be reloaded from a saved project, so their panel entries are removed
 * with a notice.
 *
 * @param app - The GeoLibre app API.
 */
export function restoreVectorLayers(app: GeoLibreAppAPI): void {
  // Adopted layers ride along: one saved by URL or path has no features until
  // the control reads them again, and adoption then hands them back.
  const hasVectorLayers = useAppStore.getState().layers.some(needsVectorControlReplay);
  if (!hasVectorLayers && !vectorControl) return;

  void (async () => {
    const control = await ensureVectorControl(app);
    if (!control) return;

    // Re-read the store after the await: the project may have changed while
    // the control class was loading.
    const storeLayerIds = new Set(
      useAppStore
        .getState()
        .layers.filter(needsVectorControlReplay)
        .map((layer) => layer.id),
    );

    const pending: Promise<unknown>[] = [];
    const panelCollapsed = vectorPanelCollapsedFromLayers(useAppStore.getState().layers);
    // Unlike maplibre-gl-raster (whose addRaster registers the raster
    // synchronously before loading), VectorControl.addData only adds a
    // layer to its list after the data has loaded, so each layeradded
    // event fires while OTHER restores may still be loading. Syncing on
    // one of those events would diff a partially restored control list
    // against the full project and prune layers still in flight; the
    // suspension is therefore held across the whole async window and
    // lifted by the Promise.allSettled pass below.
    suspendVectorStoreSync();
    let resumed = false;
    const resumeOnce = () => {
      if (resumed) return;
      resumed = true;
      resumeVectorStoreSync();
    };
    try {
      // Isolated so a DOM error from the panel-state restore cannot abort
      // the layer replay below.
      try {
        // The user opened the panel after this project loaded, so their choice
        // is newer than the saved state; leave the panel as they left it.
        if (panelOpenedInGeneration !== useAppStore.getState().projectGeneration) {
          applyRestoredVectorPanelState(control, panelCollapsed);
        }
      } catch (error) {
        console.error("[GeoLibre] Failed to restore vector panel state", error);
      }

      for (const info of control.getLayers()) {
        if (!storeLayerIds.has(info.id)) control.removeLayer(info.id);
      }

      const restoredGroups = new Map(
        useAppStore.getState().layerGroups.map((group) => [group.id, group] as const),
      );
      for (const layer of useAppStore.getState().layers) {
        if (!needsVectorControlReplay(layer)) continue;
        // Project loading can invoke this restore pass more than once before
        // the first pass finishes. addData does not expose the layer through
        // getLayer until its async ingest completes, so getLayer alone lets the
        // second pass replay the same id and race the first when adding its
        // MapLibre source ("Source ... already exists"). The shared claim also
        // blocks refresh replays for the same in-flight id.
        if (control.getLayer(layer.id) || replayingLayerIds.has(layer.id)) continue;

        const url =
          typeof layer.source.url === "string" && layer.source.url ? layer.source.url : undefined;
        if (url) {
          pending.push(
            trackReplay(
              layer.id,
              readableStacLayerHref(layer, url).then((href) =>
                replayVectorLayer(control, layer, href, restoredGroups, {
                  onError: () => failedLayerIds.add(layer.id),
                }),
              ),
            ),
          );
          continue;
        }

        // A desktop host persisted the absolute path the file was read from, so
        // re-read it from disk and replay the same render/style state. (A
        // browser-picked file has no path and so no flag.)
        const localPath =
          layer.metadata.localFileReloadable === true &&
          typeof layer.sourcePath === "string" &&
          layer.sourcePath.trim() &&
          // The path comes from the (possibly hand-edited) project file, so
          // only re-read recognized vector extensions, and reject `..`
          // traversal: a crafted project must not coax the desktop app into
          // reading an arbitrary file (e.g. /etc/passwd, ~/.ssh/id_rsa) off
          // disk. The host's filesystem scope is the real boundary; this is
          // cheap defense-in-depth.
          RESTORABLE_VECTOR_PATH.test(layer.sourcePath) &&
          !hasPathTraversal(layer.sourcePath)
            ? layer.sourcePath
            : undefined;
        if (localPath && app.readLocalVectorFile) {
          pending.push(
            trackReplay(
              layer.id,
              app
                .readLocalVectorFile(localPath)
                .then((file) => {
                  if (!file) {
                    // The file moved or was deleted since the project was saved.
                    console.info(
                      `[GeoLibre] Vector layer "${layer.name}" could not be re-read from "${localPath}"; removing it.`,
                    );
                    useAppStore.getState().removeLayer(layer.id);
                    return undefined;
                  }
                  const source = file.nativeData
                    ? nativeGeoJsonFile(file.file, file.nativeData)
                    : file.file;
                  return replayVectorLayer(control, layer, source, restoredGroups, {
                    companionFiles: file.nativeData ? undefined : file.companionFiles,
                    localPath,
                    // The file was read, so the layer's source still exists and
                    // the failure was in the load. Preserve it like the URL and
                    // embedded branches; reopening the project re-reads the same
                    // path and can succeed.
                    onError: () => failedLayerIds.add(layer.id),
                  });
                })
                // Only a failed read reaches here: replayVectorLayer settles its
                // own rejection. A file that cannot be read is genuinely gone,
                // which is the one case that still drops the layer.
                .catch((error) => {
                  console.error(`[GeoLibre] Failed to read vector layer "${layer.name}"`, error);
                  useAppStore.getState().removeLayer(layer.id);
                }),
            ),
          );
          continue;
        }

        // The web Save flow can embed a local file's features in the project.
        // Replay them directly (re-ingesting tiles when that was the render
        // mode); the restored layer becomes data-backed and re-embeds on the
        // next save.
        const embedded =
          readEmbeddedVectorGeoJSON(layer.geojson) ??
          readEmbeddedVectorGeoJSON(layer.metadata.embeddedGeoJSON);
        if (embedded) {
          pending.push(
            trackReplay(
              layer.id,
              replayVectorLayer(control, layer, embedded, restoredGroups, {
                onError: () => failedLayerIds.add(layer.id),
              }),
            ),
          );
          continue;
        }

        // No URL and no re-readable local path (a browser-picked file, or a
        // desktop file whose path was not persisted): it cannot be restored.
        // Console-only on purpose: the plugin layer has no toast/notification
        // API today. Surface this through an in-app notification once one is
        // exposed to plugins.
        console.info(
          `[GeoLibre] Vector layer "${layer.name}" came from a local file and cannot be restored from the saved project.`,
        );
        // removeLayer fires the store subscriber synchronously; the
        // suspension guard keeps it from echoing back at the control.
        useAppStore.getState().removeLayer(layer.id);
      }
    } catch (error) {
      resumeOnce();
      throw error;
    }

    // The deferred panel expand in applyRestoredVectorPanelState fires its
    // expand event while the suspension is still held, so this final pass
    // (after the suspension lifts) settles the panel state and every layer
    // that either loaded or failed.
    void Promise.allSettled(pending).then(() => {
      resumeOnce();
      window.setTimeout(() => {
        // A control torn down mid-restore (map reinitialisation) must not
        // let this stale callback rewrite layers owned by its successor.
        if (control !== vectorControl) return;
        syncVectorLayersToStore(control, { preserveLayerIds: failedLayerIds });
        // The set outlives this call now, so drop ids the store no longer knows
        // about (a project closed, a layer the user deleted). Preserving a
        // stale id is harmless to the sync, but keeping it forever is a leak.
        const liveIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
        for (const id of failedLayerIds) {
          if (!liveIds.has(id)) failedLayerIds.delete(id);
        }
      }, 0);
    });
  })().catch((error) => {
    console.error("[GeoLibre] Failed to restore vector layers", error);
  });
}

/**
 * Whether a store layer's data has to come from the vector control: a
 * control-drawn layer, or an adopted one saved without its features.
 *
 * @param layer - A store layer.
 * @returns True when restore or refresh must replay it through the control.
 */
function needsVectorControlReplay(layer: GeoLibreLayer): boolean {
  return isVectorControlStoreLayer(layer) || needsAdoptedVectorReplay(layer);
}

/**
 * Replays one saved Add Vector Layer layer into the control, preserving its
 * id, name, visibility, opacity, and persisted render/style state. The source
 * is a URL (URL-backed layers), a File re-read from disk (desktop local-file
 * layers), or an embedded FeatureCollection (web). `options.localPath` is
 * forwarded as `sourcePath` so a re-read file keeps its absolute path and stays
 * reloadable on the next reopen, and `options.companionFiles` carries a
 * shapefile's sidecars. Errors are logged, not thrown, so one failed layer
 * never aborts the others.
 *
 * @param control - The vector control to add the layer to.
 * @param layer - The saved store layer being restored.
 * @param source - The URL, File, or FeatureCollection to load the data from.
 * @param groups - Restored groups used to compute the layer's effective state.
 * @param options - The shapefile sidecars and/or absolute path of a File source,
 *   plus an optional `onError` hook so a caller can record which layers failed
 *   without losing the "never rejects" contract this function's callers rely on.
 * @returns A promise that settles when the layer has loaded or failed.
 */
export function replayVectorLayer(
  control: VectorControl,
  layer: GeoLibreLayer,
  source: string | File | FeatureCollection,
  groups: ReadonlyMap<string, LayerGroup>,
  options: {
    companionFiles?: File[];
    localPath?: string;
    onError?: (error: unknown) => void;
  } = {},
): Promise<unknown> {
  const effective = effectiveLayerRenderState(layer, groups);
  const replayState = savedVectorState(layer);
  // Embedded data and desktop-native reads are already materialized as
  // GeoJSON, even when they came from a GeoPackage or another source format.
  // The effective replay format must follow the data being passed to addData,
  // not the original file format retained in the project metadata.
  if (
    typeof source !== "string" &&
    (source.type === "FeatureCollection" ||
      (source instanceof File &&
        (source.type === "application/geo+json" || /\.geojson$/i.test(source.name))))
  ) {
    replayState.format = "geojson";
  }
  // Record the folded values before addData so its first layer event is treated
  // as a restore echo rather than as an edit to the child's own state.
  rememberControlVectorRenderState(layer.id, effective);
  return control
    .addData(source, {
      ...replayState,
      ...(options.companionFiles?.length ? { companionFiles: options.companionFiles } : {}),
      ...(options.localPath ? { sourcePath: options.localPath } : {}),
      fitBounds: false,
      id: layer.id,
      name: layer.name,
      opacity: effective.opacity,
      visible: effective.visible,
    })
    .catch((error) => {
      console.error(`[GeoLibre] Failed to restore vector layer "${layer.name}"`, error);
      options.onError?.(error);
    });
}

/**
 * Re-adds a saved vector layer the control does not currently hold, so a layer
 * whose restore failed can be recovered without the user rebuilding it.
 *
 * Restore keeps such a layer in the project (see
 * {@link syncVectorLayersToStore}'s `preserveLayerIds`) but the control has no
 * record of it, which is why {@link reloadVectorControlLayer} returns undefined
 * for it. The layer panel's refresh (the button and the auto-refresh tick)
 * falls through to this, so the next successful fetch brings the layer back.
 * The same path refreshes an adopted layer, which the control never holds.
 *
 * URL-backed only. A local-file layer needs the host's filesystem reader, which
 * lives with the restore path rather than in this module, and an embedded-source
 * layer never reaches here: refresh is gated on `isVectorControlRefreshLayer`,
 * which requires an HTTP URL. Such a layer is still preserved by restore, it
 * just has nothing to re-fetch.
 *
 * @param id - The store layer id to replay.
 * @returns The replayed layer info, or undefined when the control is
 *   unavailable, the layer is unknown, already present, already being replayed,
 *   or has no URL.
 */
export async function replayVectorControlLayerById(
  id: string,
  options: { canCommit?: () => boolean } = {},
): Promise<VectorLayerInfo | undefined> {
  const control = vectorControl;
  if (!control) return undefined;
  // Already held by the control: reloadLayer is the right call, not a re-add
  // (which would throw on the duplicate id).
  if (control.getLayer(id)) return undefined;
  // The getLayer check above cannot hold across the await below, because addData
  // only registers the layer once its data has loaded. Two concurrent calls for
  // one id would both pass it and the second would throw on the duplicate id, so
  // the id is claimed for the whole replay.
  if (replayingLayerIds.has(id)) return undefined;

  const state = useAppStore.getState();
  const layer = state.layers.find((candidate) => candidate.id === id);
  // An adopted layer is never in the control, so refreshing one always lands
  // here: the replay re-fetches the URL and adoption swaps the new features in.
  if (!layer || !(isVectorControlStoreLayer(layer) || isAdoptedVectorLayer(layer))) {
    return undefined;
  }

  const url = typeof layer.source.url === "string" && layer.source.url ? layer.source.url : null;
  if (!url) return undefined;

  const wasAdopted = isAdoptedVectorLayer(layer);
  const groups = new Map(state.layerGroups.map((group) => [group.id, group] as const));
  // Held across the replay for the same reason restore holds it: addData only
  // registers the layer once loaded, so an intermediate sync would diff a
  // control that does not yet have it and prune it right back out.
  replayingLayerIds.add(id);
  if (options.canCommit) replayAdoptionGuards.set(id, options.canCommit);
  suspendVectorStoreSync();
  let abortedByGuard = false;
  try {
    await replayVectorLayer(control, layer, await readableStacLayerHref(layer, url), groups);
    if (control === vectorControl && options.canCommit && !options.canCommit()) {
      abortedByGuard = true;
      replayAdoptionGuards.delete(id);
      // Only adopted layers use the control as a temporary reload vehicle; a
      // non-adopted externalNativeLayer stays owned by the control.
      if (wasAdopted && control.getLayer(id)) control.removeLayer(id);
    }
  } catch (error) {
    replayAdoptionGuards.delete(id);
    throw error;
  } finally {
    resumeVectorStoreSync();
    replayingLayerIds.delete(id);
  }
  // A control torn down mid-replay or a refresh rejected by the commit guard
  // must not overwrite store state or trigger adoption.
  if (control !== vectorControl || abortedByGuard) {
    replayAdoptionGuards.delete(id);
    return undefined;
  }
  // Additive only. Recovering one layer says nothing about the others: the rest
  // of a multi-layer container may still be waiting for their own replay, and
  // the plain diff would read their absence from the control as a removal and
  // delete them, which is the very loss this recovery path exists to undo.
  const controlIds = new Set(control.getLayers().map((info) => info.id));
  const stillMissing = new Set(
    useAppStore
      .getState()
      .layers.filter((candidate) => isVectorControlStoreLayer(candidate))
      .map((candidate) => candidate.id)
      .filter((candidateId) => !controlIds.has(candidateId)),
  );
  syncVectorLayersToStore(control, { preserveLayerIds: stillMissing });
  const replayed = control.getLayer(id);
  if (!replayed) {
    replayAdoptionGuards.delete(id);
    return undefined;
  }
  if (wasAdopted && isAdoptableVectorInfo(replayed)) {
    const adopted = await adoptVectorControlLayers(control, {
      skip: (candidateId) => candidateId !== id,
      canAdopt: () => {
        const guard = replayAdoptionGuards.get(id);
        replayAdoptionGuards.delete(id);
        return guard ? guard() : true;
      },
    });
    replayAdoptionGuards.delete(id);
    // Only report success to the refresh caller after adoption actually committed.
    return adopted.includes(id) ? replayed : undefined;
  }
  replayAdoptionGuards.delete(id);
  return replayed;
}

/**
 * Keeps unsaved local-file layers across a control teardown. A browser-picked
 * file has no URL or path to replay from and is only embedded on save, so
 * without this a renderer switch that recreates the control would drop it.
 * The departing control still holds the data: read it into `layer.geojson`,
 * which restoreVectorLayers replays first. Bounded like the Cesium bridge's
 * export; an oversize or streamed layer is left to the restore path's own
 * "cannot be restored" message.
 *
 * @param control - The control about to be removed.
 */
export async function preserveUnsavedVectorLayers(
  control: Pick<VectorControl, "getLayer" | "getLayerGeoJSON">,
): Promise<void> {
  const unsaved = useAppStore
    .getState()
    .layers.filter(
      (layer) =>
        isEmbeddableLocalVectorLayer(layer) &&
        layer.metadata.localFileReloadable !== true &&
        !readEmbeddedVectorGeoJSON(layer.geojson) &&
        !readEmbeddedVectorGeoJSON(layer.metadata.embeddedGeoJSON),
    );
  await Promise.all(
    unsaved.map(async (layer) => {
      const info = control.getLayer(layer.id);
      if (!info || exceedsCesiumVectorLimit(info)) return;
      try {
        const geojson = await control.getLayerGeoJSON(layer.id);
        if (geojson && Array.isArray(geojson.features)) {
          useAppStore.getState().updateLayer(layer.id, { geojson });
        }
      } catch (error) {
        console.error(
          `[GeoLibre] Could not keep vector layer "${layer.name}" for the new map`,
          error,
        );
      }
    }),
  );
}

/**
 * Materializes the features of every embeddable local-file Add Vector Layer
 * layer as GeoJSON, so the web Save flow can offer to embed them in the saved
 * project (a browser-picked local file is otherwise lost on reopen, since the
 * browser exposes no path to re-read). Desktop path-backed and URL-backed
 * layers are skipped: they restore without embedding. Layers whose data cannot
 * be read back (e.g. a streamed GeoParquet) are omitted.
 *
 * @param layers - The current store layers.
 * @returns A map from layer id to its features, for layers worth embedding.
 */
export async function materializeEmbeddableVectorLayers(
  layers: GeoLibreLayer[],
): Promise<Map<string, FeatureCollection>> {
  const result = new Map<string, FeatureCollection>();
  // The control is created on project load (restoreVectorLayers) and on first
  // panel open, so it exists whenever embeddable layers do; the null guard is
  // just for a save issued before any vector layer has been touched, where
  // there is nothing to embed anyway.
  const control = vectorControl;
  if (!control) return result;
  // Materialize the layers concurrently: each getLayerGeoJSON may query DuckDB,
  // so serial awaits would add up for a project with several embeddable layers.
  const entries = await Promise.allSettled(
    layers.filter(isEmbeddableLocalVectorLayer).map(async (layer) => {
      const collection = await control.getLayerGeoJSON(layer.id);
      // Embed any readable collection, including an empty one: a layer loaded
      // from an empty file is still valid project state that would otherwise
      // be dropped on reopen. null means the data is not held locally.
      return collection && Array.isArray(collection.features)
        ? ([layer.id, collection] as const)
        : null;
    }),
  );
  for (const entry of entries) {
    if (entry.status === "fulfilled" && entry.value) {
      result.set(entry.value[0], entry.value[1]);
    } else if (entry.status === "rejected") {
      console.error("[GeoLibre] Could not read data for a vector layer to embed it", entry.reason);
    }
  }
  return result;
}

// Upper bound on a restored embedded layer's feature count. The data is the
// user's own (they chose to embed it on save, behind a size warning), and the
// whole project was already parsed into memory before restore runs, so this is
// a sanity guard against a hand-crafted project allocating an absurd number of
// map features, not a tight size cap. Generous: a real embedded dataset stays
// well under it.
const MAX_EMBEDDED_FEATURES = 5_000_000;

/**
 * Validates the `embeddedGeoJSON` read from a (possibly hand-edited) project
 * file: a FeatureCollection with a features array within {@link
 * MAX_EMBEDDED_FEATURES}. Returns it when well-formed, else null so a malformed
 * or pathological value is skipped rather than crashing restore.
 *
 * @param value - The raw `metadata.embeddedGeoJSON` value.
 * @returns The FeatureCollection, or null.
 */
function readEmbeddedVectorGeoJSON(value: unknown): FeatureCollection | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { type?: unknown; features?: unknown };
  if (candidate.type !== "FeatureCollection") return null;
  if (!Array.isArray(candidate.features)) return null;
  if (candidate.features.length > MAX_EMBEDDED_FEATURES) {
    console.warn(
      `[GeoLibre] Ignoring embedded vector data with ${candidate.features.length} features (over the ${MAX_EMBEDDED_FEATURES} limit).`,
    );
    return null;
  }
  return value as FeatureCollection;
}

async function ensureVectorControl(app: GeoLibreAppAPI): Promise<VectorControl | null> {
  const VectorControlClass = await getVectorControlClass();

  // MapLibre's teardown can detach controls without invoking their onRemove.
  // Recreate a detached panel so a renderer switch cannot reuse its old map.
  const detached = vectorControl;
  if (vectorControlMounted && detached && !detached.getContainer()?.isConnected) {
    try {
      await preserveUnsavedVectorLayers(detached);
      // Re-check after the await: a concurrent call may have torn it down.
      if (vectorControl === detached) detached.onRemove();
    } catch (error) {
      console.warn("[GeoLibre] Failed to tear down the detached vector control", error);
    }
  }
  vectorControl ??= createVectorControl(VectorControlClass, app);

  if (!vectorControlMounted) {
    const added = app.addMapControl(vectorControl, vectorControlPosition);
    if (!added) {
      unwireVectorStoreSync();
      vectorControl = null;
      return null;
    }
    vectorControlMounted = true;
    // The control mounts hidden: project restore must not surface a map
    // button the user never asked for. openVectorLayerPanel shows it.
    hideVectorControl(vectorControl);
    wireVectorCloseButton(vectorControl);
    applyVectorPanelClass(vectorControl);
    wireDesktopFilePicker(vectorControl, app);
  }

  return vectorControl;
}

/**
 * Loads a remote vector dataset through the Add Vector Layer control, without
 * opening its panel.
 *
 * This is the programmatic door onto everything the panel can already read —
 * GeoParquet, GeoJSON, FlatGeobuf, GeoPackage, CSV, and the other GDAL-readable
 * formats — including the DuckDB-WASM conversion, the dynamic-tile render path
 * for large datasets, and the existing store sync that puts the result in the
 * Layers panel and the project file. Callers that discover a vector URL
 * elsewhere in the UI (the Source Cooperative browser, say) should come through
 * here rather than re-implementing any of that.
 *
 * The control mounts hidden (see {@link ensureVectorControl}), so this adds a
 * layer without surfacing a map button the user did not ask for.
 *
 * @param app - The GeoLibre app API.
 * @param url - An http(s) URL to a vector dataset.
 * @param options - Display name, fitBounds, explicit format, ...
 * @returns The created layer ids, or null when the control is unavailable.
 */
export async function addVectorLayersFromUrl(
  app: GeoLibreAppAPI,
  url: string,
  options: VectorLayerOptions = {},
): Promise<string[] | null> {
  const control = await ensureVectorControl(app);
  if (!control) return null;
  return addVectorLayersThroughControl(control, url, options);
}

/** Layer ID and display name created by {@link addVectorFileLayersToMap}. */
export interface AddedVectorFileLayer {
  id: string;
  name: string;
}

/**
 * Import a local container with the control's layer picker and rendering path,
 * returning the exact IDs and names of layers created by this import.
 */
export async function addVectorFileLayersToMap(
  app: GeoLibreAppAPI,
  file: File,
  options: VectorLayerOptions = {},
): Promise<AddedVectorFileLayer[]> {
  const control = await ensureVectorControl(app);
  if (!control) throw new Error("The vector control is unavailable.");
  const id = crypto.randomUUID();
  try {
    await control.addData(file, { ...options, id });
  } catch (error) {
    // Roll back any layers already added for this container before a later table
    // failed, so a partial multi-table import never remains without its CRS record.
    for (const partial of control
      .getLayers()
      .filter((layer) => layer.id === id || layer.id.startsWith(`${id}-`))) {
      try {
        control.removeLayer(partial.id);
      } catch {
        // Best-effort cleanup of partial layers.
      }
      useAppStore.getState().removeLayer(partial.id);
    }
    if (isVectorLayerSelectionCancelled(error)) return [];
    throw error;
  }
  return control
    .getLayers()
    .filter((layer) => layer.id === id || layer.id.startsWith(`${id}-`))
    .map((layer) => ({ id: layer.id, name: layer.name }));
}

/** Remove previously added vector-control layers (e.g. if a project switched mid-import). */
export async function removeVectorFileLayersFromMap(
  app: GeoLibreAppAPI,
  layerIds: readonly string[],
): Promise<void> {
  if (layerIds.length === 0) return;
  const control = await ensureVectorControl(app).catch(() => null);
  for (const layerId of layerIds) {
    try {
      control?.removeLayer(layerId);
    } catch {
      // Best-effort removal from control.
    }
    useAppStore.getState().removeLayer(layerId);
  }
}

/** Import a local container with the control's layer picker and rendering path. */
export async function addVectorFileToMap(
  app: GeoLibreAppAPI,
  file: File,
  options: VectorLayerOptions = {},
): Promise<number> {
  return (await addVectorFileLayersToMap(app, file, options)).length;
}

/** The subset of VectorControl used to add a remote dataset (eases testing). */
export type VectorUrlSink = Pick<VectorControl, "addData" | "getLayers">;

/**
 * Adds one remote dataset through a control and reports the layer ids it
 * created.
 *
 * `addData` resolves with a single layer while a multi-layer container adds
 * several, so the created ids are read as a before/after diff of
 * `getLayers()`. A load that overlaps another one -- two "Add" clicks in the
 * STAC panel, a Hugging Face add while a large GeoParquet is still
 * downloading -- would otherwise pick up the other load's layers as well, and
 * a caller that tags what it added (the STAC panel writes an asset-access
 * record onto every returned id) would stamp one dataset's identity onto
 * another's layer. Only layers the control recorded against this url count as
 * ours: the control echoes a url source back unchanged (`describeSource`
 * stores the string it was handed). Were that ever to stop holding, the new
 * layers are reported anyway rather than an add that succeeded being called a
 * failure.
 *
 * @param control - The vector control (or anything with `addData`/`getLayers`).
 * @param url - An http(s) URL to a vector dataset.
 * @param options - Display name, fitBounds, explicit format, ...
 * @returns The ids of the layers this call created.
 */
export async function addVectorLayersThroughControl(
  control: VectorUrlSink,
  url: string,
  options: VectorLayerOptions = {},
): Promise<string[]> {
  const previousIds = new Set(control.getLayers().map((layer) => layer.id));
  await control.addData(url, options);
  const created = control.getLayers().filter((layer) => !previousIds.has(layer.id));
  const fromThisUrl = created.filter(
    (layer) => layer.source.kind === "url" && layer.source.url === url,
  );
  return (fromThisUrl.length ? fromThisUrl : created).map((layer) => layer.id);
}

/**
 * Loads a remote vector dataset and reports whether the control was available.
 *
 * @param app - The GeoLibre app API.
 * @param url - An http(s) URL to a vector dataset.
 * @param options - Display name, fitBounds, explicit format, ...
 * @returns True when the control accepted the layer.
 */
export async function addVectorLayerFromUrl(
  app: GeoLibreAppAPI,
  url: string,
  options: VectorLayerOptions = {},
): Promise<boolean> {
  return (await addVectorLayersFromUrl(app, url, options)) !== null;
}

function getVectorControlClass(): Promise<VectorControlConstructor> {
  // Defer the maplibre-gl-vector import until the user first opens the
  // panel or a project restores a vector layer (DuckDB-WASM itself is
  // lazy-loaded by the control on first non-GeoJSON load).
  vectorControlClassPromise ??= import("maplibre-gl-vector").then(
    (module) => module.VectorControl,
    (error: unknown) => {
      // Do not cache the rejection: a transient failure (e.g. the dev
      // server restarting) would otherwise make every later open re-throw
      // until the page reloads.
      vectorControlClassPromise = null;
      throw error;
    },
  );
  return vectorControlClassPromise;
}

function createVectorControl(
  VectorControlClass: VectorControlConstructor,
  app: GeoLibreAppAPI,
): VectorControl {
  const control = new VectorControlClass({
    className: "geolibre-vector-control",
    collapsed: true,
    panelWidth: 380,
    title: "Add Vector Layer",
    // Empty input with a generic watermark; the sample datasets below are
    // the explicit, opt-in way to load a demonstration layer.
    urlPlaceholder: VECTOR_URL_PLACEHOLDER,
    sampleData: SAMPLE_VECTOR_DATASETS,
    // Let the user resize the dialog from its bottom corners.
    resizable: true,
    // The panel doubles as the Add Vector Layer dialog, so it stays open
    // until the user closes it; clicking the map must not collapse it.
    closeOnOutsideClick: false,
    // The control's own attribute popup defaults to on upstream, so a click on
    // a feature opened its unstyled table alongside whatever the layer's Popup
    // design says. GeoLibre owns feature popups (the Style panel's Popup
    // section, issue #2113), so the picker is opt-in here: the panel's Popup
    // checkbox starts clear and per-layer `picker` still turns it on.
    enablePicker: false,
    // Desktop routes arbitrary remote datasets through its guarded native
    // downloader, bypassing WebView CORS. The browser build leaves this unset.
    ...(app.fetchVectorUrl ? { urlLoader: app.fetchVectorUrl } : {}),
    // Skip the remote spatial-extension install in offline/sandboxed
    // environments when a local extension path is configured.
    spatialExtensionPath: getSpatialExtensionPath(),
    // Switch to the tiled path at the same numbers the drag-and-drop loaders
    // use to switch to DuckDB (`duckdb-vector-guard.ts`). The control's own
    // defaults are 25 MB / 50k, so without this the same file behaves
    // differently depending on whether it was dropped on the map or added
    // through this panel, and no single limit could be documented.
    autoThreshold: {
      featureCount: DUCKDB_VECTOR_FEATURE_WARN_COUNT,
      byteSize: DUCKDB_VECTOR_ROUTE_BYTES,
    },
  });

  if (["cesium", "mapbox", "arcgis"].includes(app.getMapRenderer?.() ?? ""))
    bridgeVectorControlToStore(control, app);

  for (const event of ["layeradded", "layerremoved", "layerupdated"] as const) {
    control.on(event, () => syncVectorLayersToStore(control));
  }
  // syncVectorLayersToStore re-reads getState().collapsed when these fire.
  // Safe: expand()/collapse() delegate to toggle(), which flips
  // _state.collapsed BEFORE emitting the event (verified against v0.5.1) --
  // re-verify that ordering when bumping the dependency.
  const panelStateSyncHandler: VectorControlEventHandler = () => syncVectorLayersToStore(control);
  control.on("expand", panelStateSyncHandler);
  control.on("collapse", panelStateSyncHandler);
  groupVectorContainerImports(
    control,
    (name, ids) => useAppStore.getState().addLayerGroup(name, ids),
    // Every add, not only containers: a single layer gets its palette color too.
    // Relies on the store already holding the new layers when addData
    // resolves: the `layeradded` handler above syncs them synchronously.
    applyInitialVectorStyles,
  );
  // After the container grouping above, so its addData wrapper runs inside this
  // one and a container's tables are grouped before they are adopted.
  wireVectorAdoption(control);
  // Outermost: an IMDF zip URL never reaches the control at all.
  wireImdfUrlImports(control);
  wireVectorStoreSync(control);
  patchVectorControlOnRemove(control, panelStateSyncHandler);
  defaultVectorFitToPreference(control);

  return control;
}

/**
 * Makes the control's "fit to the new layer" default follow the project's
 * Map Preferences instead of the upstream `true`.
 *
 * The control's own panel calls `control.addData` without `fitBounds`, so the
 * instance method is wrapped; a caller that passes `fitBounds` explicitly
 * (project restore passes `false`) is left alone.
 *
 * @param control - The vector control whose `addData` is wrapped.
 */
function defaultVectorFitToPreference(control: VectorControl): void {
  const addData = control.addData.bind(control);
  control.addData = (source, options) =>
    addData(source, {
      ...options,
      fitBounds: options?.fitBounds ?? shouldZoomToNewLayers(),
    });
}

/**
 * Adopts the control's small GeoJSON-mode layers into GeoLibre once they have
 * loaded, so a layer added through Add Vector Layer gets the same Style panel
 * as a drag-and-drop one (opengeos/GeoLibre#2715). See
 * {@link adoptVectorControlLayers} for what stays with the control.
 *
 * Every load goes through `addData` (the panel's own inputs, a dropped
 * container, a URL add, a project restore), so wrapping it catches them all.
 * Adoption waits for the load to settle, and runs a task later, for two
 * reasons: a container import groups its tables when its `addData` resolves,
 * and callers such as {@link addVectorFileToMap} count the new layers in the
 * control right after awaiting it. The layer events cover the remaining ways a
 * layer becomes adoptable, such as a render-mode switch in the panel.
 *
 * @param control - The vector control to wire.
 */
function wireVectorAdoption(control: VectorControl): void {
  // Ids of loads still in flight. A container's tables are `${id}-<table>`, so
  // they are held back by prefix until their own load settles.
  const loading = new Set<string>();
  const isLoading = (id: string) => {
    if (replayingLayerIds.has(id)) return true;
    for (const prefix of loading) {
      if (id === prefix || id.startsWith(`${prefix}-`)) return true;
    }
    return false;
  };
  let timer: number | null = null;
  const schedule = () => {
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      // A control torn down since (a renderer switch) has no layers to hand over.
      if (control !== vectorControl) return;
      void adoptVectorControlLayers(control, {
        skip: isLoading,
        canAdopt: (layer) => {
          const guard = replayAdoptionGuards.get(layer.id);
          replayAdoptionGuards.delete(layer.id);
          return guard ? guard() : true;
        },
      });
    }, 0);
  };

  const addData = control.addData.bind(control);
  control.addData = async (source, options: VectorLayerOptions = {}) => {
    const id = options.id ?? crypto.randomUUID();
    loading.add(id);
    try {
      return await addData(source, { ...options, id });
    } finally {
      loading.delete(id);
      schedule();
    }
  };
  control.on("layeradded", schedule);
  control.on("layerupdated", schedule);
}

function patchVectorControlOnRemove(
  control: VectorControl,
  panelStateSyncHandler: VectorControlEventHandler,
): void {
  const originalOnRemove = control.onRemove.bind(control);
  control.onRemove = () => {
    try {
      originalOnRemove();
    } finally {
      // In a finally block (without a return, so an exception from the
      // upstream teardown still propagates) because skipping this cleanup
      // would leave the module pointing at a removed control until reload.
      if (vectorControl === control) {
        // Symmetric with unwireVectorStoreSync below: a removed control
        // must not keep syncing panel state if a stale reference toggles
        // it.
        control.off("expand", panelStateSyncHandler);
        control.off("collapse", panelStateSyncHandler);
        if (openPanelTimeout !== null) {
          window.clearTimeout(openPanelTimeout);
          openPanelTimeout = null;
        }
        if (restorePanelExpandTimeout !== null) {
          window.clearTimeout(restorePanelExpandTimeout);
          restorePanelExpandTimeout = null;
        }
        unwireVectorStoreSync();
        // A control torn down mid-restore must not leave its successor
        // permanently suppressing store sync events.
        resetVectorStoreSyncSuspension();
        // Store layers are intentionally NOT pruned here: the control is
        // removed on map reinitialisation, where they must survive so
        // restoreVectorLayers can replay them into the successor control.
        vectorControl = null;
        vectorControlMounted = false;
      }
    }
  };
}

function showVectorControl(control: VectorControl): void {
  const container = control.getContainer();
  if (container) container.style.display = "";
}

function hideVectorControl(control: VectorControl): void {
  control.collapse();
  const container = control.getContainer();
  if (container) container.style.display = "none";
}

function applyRestoredVectorPanelState(control: VectorControl, panelCollapsed: boolean): void {
  // A restore queued by an earlier project load must not fire after this
  // one has applied a different panel state to the same control, and a
  // pending openVectorLayerPanel defer must not re-show a panel the
  // restored project keeps collapsed.
  if (openPanelTimeout !== null) {
    window.clearTimeout(openPanelTimeout);
    openPanelTimeout = null;
  }
  if (restorePanelExpandTimeout !== null) {
    window.clearTimeout(restorePanelExpandTimeout);
    restorePanelExpandTimeout = null;
  }

  if (panelCollapsed) {
    hideVectorControl(control);
    return;
  }

  showVectorControl(control);
  // Defer the expand like openVectorLayerPanel does: on a first-mount
  // restore this runs in the same task as addControl, and expanding before
  // MapLibre has laid the control out can measure the panel at zero size.
  restorePanelExpandTimeout = window.setTimeout(() => {
    restorePanelExpandTimeout = null;
    // A control torn down before this task runs (map reinitialisation)
    // must not expand or fire panel-state syncs against its successor.
    if (control !== vectorControl) return;
    try {
      control.expand();
      wireVectorCloseButton(control);
      applyVectorPanelClass(control);
    } catch (error) {
      console.error("[GeoLibre] Failed to restore vector panel state", error);
    }
  }, 0);
}

function vectorPanelCollapsedFromLayers(
  layers: ReturnType<typeof useAppStore.getState>["layers"],
): boolean {
  const panelCollapsed = layers.find(
    (layer) =>
      isVectorControlStoreLayer(layer) && typeof layer.metadata.panelCollapsed === "boolean",
  )?.metadata.panelCollapsed;
  // Projects without this UI state stay collapsed so loading a vector
  // project does not unexpectedly open the Add Data panel.
  return typeof panelCollapsed === "boolean" ? panelCollapsed : true;
}

// The upstream stylesheet themes the panel from prefers-color-scheme (the
// OS setting), while GeoLibre themes from the .dark class on <html>. The
// app maps the panel's --vc-* custom properties onto its own theme tokens
// under this class (see index.css), so the panel follows the app theme.
function applyVectorPanelClass(control: VectorControl): void {
  const internals = control as unknown as VectorControlInternals;
  internals._panel?.classList.add(VECTOR_PANEL_CLASS);
}

const VECTOR_CLOSE_SELECTOR = ".vector-control-close";

// The upstream close button only collapses the panel, leaving the map
// button visible. Hide the whole control too so closing the panel restores
// the pre-open map, like dismissing the dialog it replaces. Loaded layers
// keep rendering; the layer panel still manages them.
function wireVectorCloseButton(control: VectorControl): void {
  const panel = (control as unknown as VectorControlInternals)._panel;
  const closeButton = panel?.querySelector<HTMLElement>(VECTOR_CLOSE_SELECTOR);
  if (!closeButton || closeButton.dataset.geolibreCloseWired === "true") {
    return;
  }
  closeButton.dataset.geolibreCloseWired = "true";
  closeButton.addEventListener("click", () => {
    panelOpenedInGeneration = null;
    restorePanelFocus(panel);
    hideVectorControl(control);
  });
}

// On desktop the host can read a chosen `.shp`'s sidecar files from the same
// directory, so a loose `.shp` loads without the user selecting every component
// (.shx, .dbf, .prj, ...). The upstream panel's file input yields sandboxed File
// objects with no filesystem path, so intercept its click and route through the
// host's native picker (which returns the sidecars via companionFiles), then
// hand the result back to the panel so the layer stays panel-managed. No-op on
// the web, where `pickVectorFilesWithSidecars` is absent and the native input is
// the only way to read files. The selector mirrors the upstream panel's file
// input (verified against v0.5.1) -- re-verify when bumping the dependency.
function wireDesktopFilePicker(control: VectorControl, app: GeoLibreAppAPI): void {
  const pickFiles = app.pickVectorFilesWithSidecars;
  if (!pickFiles) return;
  const panel = (control as unknown as VectorControlInternals)._panel;
  const fileInput = panel?.querySelector<HTMLInputElement>('input[type="file"]');
  if (!fileInput || fileInput.dataset.geolibreDesktopPickerWired === "true") {
    return;
  }
  fileInput.dataset.geolibreDesktopPickerWired = "true";
  fileInput.addEventListener("click", (event) => {
    // Suppress the sandboxed picker (no path) in favor of the host dialog. Also
    // covers the "click to browse" drop zone, which delegates to this input.
    event.preventDefault();
    void (async () => {
      try {
        const picked = await pickFiles();
        // This handler preempts the native input's `change` event entirely, so
        // a KML/KMZ-only selection has to be routed to the host importer here
        // too — `wireKmlFileImporter` never sees a desktop pick.
        const selection = picked.map(({ file, sourcePath }) => ({ file, sourcePath }));
        if (await routeKmlFileSelection(selection)) return;
        // IMDF zips go to the host importer one by one; the rest of the
        // selection (shapefile zips, other formats) loads as before.
        const rest = new Set((await routeImdfFileSelection(selection)).map(({ file }) => file));
        if (rest.size === 0) return;
        await addPickedVectorFiles(
          control,
          picked.filter(({ file }) => rest.has(file)),
        );
      } catch (error) {
        console.error("[GeoLibre] Failed to load vector files from the desktop picker", error);
      }
    })();
  });
}

/** Whether a selected file is named like a zip. */
function isZipFileName(file: File): boolean {
  return /\.zip$/i.test(file.name);
}

/**
 * Hand the IMDF zips of a selection to the host importer (which builds each
 * venue's stacked, floor-picker-linked layers) and return the rest, which the
 * vector control loads as before. Only each zip's central directory is read
 * to decide (see `isImdfZipBlob` in `@geolibre/core`). Without a host importer
 * everything is returned.
 *
 * @param files - The selected files.
 * @returns The files that are not IMDF archives, in selection order.
 */
export async function routeImdfFileSelection(
  files: readonly KmlFileImport[],
): Promise<KmlFileImport[]> {
  if (!kmlFileImportHandler) return [...files];
  const imdf: KmlFileImport[] = [];
  const rest: KmlFileImport[] = [];
  for (const entry of files) {
    if (isZipFileName(entry.file) && (await isImdfZipBlob(entry.file))) imdf.push(entry);
    else rest.push(entry);
  }
  if (imdf.length > 0) {
    try {
      await kmlFileImportHandler(imdf);
    } catch (error) {
      // The host importer reports its own failures; the rest still loads.
      console.error("[GeoLibre] Failed to import the IMDF archive", error);
    }
  }
  return rest;
}

/** Whether a URL's path names a `.zip` (ignoring the query and fragment). */
function isZipUrl(source: string): boolean {
  try {
    return /\.zip$/i.test(new URL(source).pathname);
  } catch {
    return false;
  }
}

/**
 * Route an IMDF zip loaded by URL (the panel's Load button or its sample menu)
 * to the host importer instead of the vector control, which would read it as
 * a zipped shapefile. Any other URL, a zip that is not IMDF, or a zip that
 * cannot be fetched is passed to the control unchanged, so its own error
 * reporting still applies. A restore replay (an explicit `id`) is never IMDF,
 * since IMDF layers are store layers, and is passed straight through.
 *
 * @param control - The vector control whose `addData` is wrapped.
 */
export function wireImdfUrlImports(control: Pick<VectorControl, "addData">): void {
  const addData = control.addData.bind(control);
  control.addData = async (source, options = {}) => {
    if (typeof source !== "string" || options.id || !kmlFileImportHandler || !isZipUrl(source)) {
      return addData(source, options);
    }
    // Range requests read only the zip's central directory. On a host that
    // ignores Range, a non-IMDF zip of up to 32 MB is downloaded by the probe
    // and again by the control (see probeImdfZipUrl).
    let probe: ImdfUrlProbe;
    try {
      probe = await probeImdfZipUrl(source);
    } catch {
      return addData(source, options);
    }
    if (!probe.imdf) return addData(source, options);
    let bytes = probe.bytes;
    if (!bytes) {
      // A network failure here still falls back to the control, as the probe does.
      const body = await fetch(source)
        .then((response) => (response.ok ? response.arrayBuffer() : null))
        .catch(() => null);
      if (!body) return addData(source, options);
      bytes = new Uint8Array(body);
    }
    const rawName = new URL(source).pathname.split("/").pop() || "venue.zip";
    let name = rawName;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      // A malformed escape keeps the raw name; the import still proceeds.
    }
    await kmlFileImportHandler([
      { file: new File([bytes as BlobPart], name, { type: "application/zip" }) },
    ]);
    // The layers are store layers, not the control's: there is no control
    // layer to report. The panel ignores the value; the URL helpers read the
    // control's layer list instead.
    return { id: "", name } as unknown as Awaited<ReturnType<VectorControl["addData"]>>;
  };
}

/** Whether every selected file is a KML/KMZ (and there is at least one). */
export function isKmlFileSelection(files: readonly KmlFileImport[]): boolean {
  return files.length > 0 && files.every(({ file }) => /\.(?:kml|kmz)$/i.test(file.name));
}

/**
 * Hands a KML/KMZ-only selection to the host importer, which loads the
 * constructs the vector control cannot (GroundOverlay, Model, Super-Overlay).
 * Returns whether the selection was consumed; a mixed or non-KML selection (or
 * no registered handler) is left to the vector control.
 */
export async function routeKmlFileSelection(files: readonly KmlFileImport[]): Promise<boolean> {
  if (!kmlFileImportHandler || !isKmlFileSelection(files)) return false;
  await kmlFileImportHandler([...files]);
  return true;
}

function wireKmlFileImporter(control: VectorControl): void {
  const panel = (control as unknown as VectorControlInternals)._panel;
  const fileInput = panel?.querySelector<HTMLInputElement>('input[type="file"]');
  if (!fileInput || fileInput.dataset.geolibreKmlImporterWired === "true") return;
  fileInput.dataset.geolibreKmlImporterWired = "true";
  // `change` events this listener re-dispatched after taking the IMDF zips
  // out of a selection; they go on to the KML check and the control.
  const redispatched = new WeakSet<Event>();
  /** Hand the remaining files back to the control through its own `change` handling. */
  const redispatch = (rest: File[], all: number) => {
    if (rest.length === 0) {
      fileInput.value = "";
      return;
    }
    if (rest.length < all) {
      try {
        const transfer = new DataTransfer();
        for (const file of rest) transfer.items.add(file);
        fileInput.files = transfer.files;
      } catch {
        // No DataTransfer (an old engine): load the rest directly instead.
        fileInput.value = "";
        void addPickedVectorFiles(
          control,
          rest.map((file) => ({ file, companionFiles: [] })),
        ).catch((error) => console.error("[GeoLibre] Failed to load the selected files", error));
        return;
      }
    }
    const next = new Event("change", { bubbles: true });
    redispatched.add(next);
    fileInput.dispatchEvent(next);
  };
  fileInput.addEventListener(
    "change",
    (event) => {
      // A browser File has no filesystem path, so no `sourcePath` here.
      const files = Array.from(fileInput.files ?? [], (file) => ({ file }));
      if (
        !redispatched.has(event) &&
        kmlFileImportHandler &&
        files.some(({ file }) => isZipFileName(file))
      ) {
        // Whether a zip is IMDF takes an async read (of its central directory
        // only), so hold the event back, then hand every non-IMDF file to the
        // control's own change handling, untouched.
        event.stopImmediatePropagation();
        void routeImdfFileSelection(files).then((rest) =>
          redispatch(
            rest.map(({ file }) => file),
            files.length,
          ),
        );
        return;
      }
      if (!kmlFileImportHandler || !isKmlFileSelection(files)) return;
      // Capture-phase interception keeps the vector control from reporting
      // "Dataset does not contain any layers" for overlay-only documents.
      event.stopImmediatePropagation();
      fileInput.value = "";
      void routeKmlFileSelection(files);
    },
    true,
  );
}

/** The subset of VectorControl used to load picked files (eases testing). */
export type VectorDataSink = Pick<VectorControl, "addData">;

/**
 * Loads files picked through {@link GeoLibreAppAPI.pickVectorFilesWithSidecars}
 * into a vector control, passing a shapefile's sidecars as `companionFiles` so a
 * loose `.shp` loads as a single layer. Each file is added independently; an
 * empty list (e.g. a cancelled dialog) loads nothing.
 *
 * A multi-layer container (a GeoPackage with several feature tables) opens the
 * control's layer picker. Dismissing it rejects that file's load as a
 * cancellation, which is skipped here rather than aborting the files behind it:
 * declining one container must not silently drop the rest of the selection.
 *
 * @param control - The vector control (or anything with `addData`).
 * @param picked - The picked files (empty when the dialog was cancelled).
 */
function attachPickedCrsMetadata(
  id: string,
  crsTransform?: GeoLibrePickedVectorFile["crsTransform"],
  crsTransformByTable?: GeoLibrePickedVectorFile["crsTransformByTable"],
): void {
  if (!crsTransform && !crsTransformByTable) return;
  const store = useAppStore.getState();
  for (const layer of store.layers) {
    if (layer.id !== id && !layer.id.startsWith(`${id}-`)) continue;
    let matched = crsTransform;
    if (crsTransformByTable) {
      const sourceEntry =
        typeof layer.metadata.sourceEntry === "string"
          ? layer.metadata.sourceEntry.toLowerCase()
          : undefined;
      matched =
        (sourceEntry ? crsTransformByTable[sourceEntry] : undefined) ??
        crsTransformByTable[layer.name.toLowerCase()];
    }
    if (matched) {
      store.updateLayer(layer.id, {
        metadata: { ...layer.metadata, crsTransform: matched },
      });
    }
  }
}

export async function addPickedVectorFiles(
  control: VectorDataSink,
  picked: GeoLibrePickedVectorFile[],
): Promise<void> {
  for (const {
    file,
    companionFiles,
    sourcePath,
    nativeData,
    crsTransform,
    sourceLayers,
    crsTransformByTable,
  } of picked) {
    const source = nativeData ? nativeGeoJsonFile(file, nativeData) : file;
    const id = crsTransform || crsTransformByTable ? crypto.randomUUID() : undefined;
    try {
      await control.addData(source, {
        ...(id ? { id } : {}),
        ...(nativeData ? { name: file.name } : {}),
        ...(!nativeData && companionFiles.length > 0 ? { companionFiles } : {}),
        ...(!nativeData && sourceLayers ? { sourceLayers } : {}),
        ...(sourcePath ? { sourcePath } : {}),
      });
      if (id) {
        attachPickedCrsMetadata(id, crsTransform, crsTransformByTable);
      }
    } catch (error) {
      // Keep the approved CRS record on any tables a failed multi-table
      // container import already placed before throwing.
      if (id) {
        attachPickedCrsMetadata(id, crsTransform, crsTransformByTable);
      }
      // A real load failure still propagates (the caller logs it, and the
      // control already surfaced it through its 'error' event).
      if (!isVectorLayerSelectionCancelled(error)) throw error;
    }
  }
}

function nativeGeoJsonFile(file: File, data: FeatureCollection): File {
  return new File([JSON.stringify(data)], `${fileBaseName(file.name)}.geojson`, {
    type: "application/geo+json",
  });
}

function fileBaseName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "vector";
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const fileName = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  return fileName.replace(/\.[^.]+$/, "") || "vector";
}

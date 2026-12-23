// The LiDAR point-cloud control, its store sync and project restore.
// Split out of maplibre-components.ts (opengeos/GeoLibre#2633).

import {
  DEFAULT_LAYER_STYLE,
  explainS3ReadError,
  type GeoLibreLayer,
  resolveReadableUrl,
  unsignedSourceUrl,
  useAppStore,
} from "@geolibre/core";
import type { LidarControl, LidarLayerAdapter } from "maplibre-gl-components";
import type { LidarControlEventHandler, PointCloudInfo } from "maplibre-gl-lidar";
import type { GeoLibreAppAPI, GeoLibreMapControlPosition } from "../../types";
import {
  acquireMercatorProjectionLock,
  ensureMercatorProjection,
  releaseMercatorProjectionLock,
} from "../map-projection-utils";
import {
  LIDAR_TILES_METADATA_KEY,
  type LidarTile,
  lidarTilesOf,
  mapWithLimit,
  TILE_SIGNING_CONCURRENCY,
  reportLidarTileFailure,
  watchLidarTileOpens,
} from "../lidar-tiles";
import {
  getComponentsConstructors,
  type LidarControlConstructor,
  type LidarLayerAdapterConstructor,
} from "./constructors";
import { LocalizedError } from "../../localized-error";
import { refreshLidarMeasureMirror, setLidarControlReader } from "./lidar-measure-link";
import { layerNameFromUrl, resolveDocumentTheme } from "./shared";

/**
 * `metadata.sourceKind` marking the LiDAR point-cloud layers this plugin adds. Exported so the Layer Library's
 * restore dispatch keys off the same value this plugin writes rather than a
 * hand-typed copy (issue #1520).
 */
export const LIDAR_SOURCE_KIND = "lidar-url";

const lidarControlPosition: GeoLibreMapControlPosition = "top-left";

const LIDAR_SAMPLE_URL = "https://s3.amazonaws.com/hobu-lidar/autzen-classified.copc.laz";

/** A USGS 3DEP Entwine Point Tile dataset, for trying the EPT path. */
const LIDAR_EPT_SAMPLE_URL =
  "https://s3-us-west-2.amazonaws.com/usgs-lidar-public/USGS_LPC_IL_4County_Cook_2017_LAS_2019/ept.json";

const LIDAR_OPTIONS = {
  title: "Add LiDAR layer",
  collapsed: false,
  className: "geolibre-lidar-layer-control",
  panelWidth: 365,
  // Omit maxHeight so the panel (maplibre-gl-lidar >= 0.16.2) sizes to its
  // content, grows up to the available vertical space within the map, and
  // exposes its two bottom-corner resize handles, matching the upstream
  // default. A fixed cap left empty space below a long panel on tall screens
  // and suppressed the resize handles.
  pointSize: 2,
  colorScheme: "elevation",
  pickable: false,
  autoZoom: true,
  // Empty input; the sample point cloud is the explicit, opt-in way to load
  // one (replaces the former seedLidarDefaultUrl DOM injection).
  sampleData: [
    { label: "Autzen", url: LIDAR_SAMPLE_URL },
    { label: "Cook County, IL (EPT)", url: LIDAR_EPT_SAMPLE_URL },
  ],
  // The panel doubles as the Add LiDAR Layer dialog, so it stays open until
  // the user closes it; clicking the map must not collapse it.
  closeOnOutsideClick: false,
  // GeoLibre owns the address bar and the camera: it keeps `lat`/`lon`/`zoom`
  // in the web address and restores point clouds from the project
  // (restoreLidarLayers). Left on, the control's onAdd read those host
  // parameters as one of its own flat share links, which parse with pitch 0,
  // bearing 0 and terrain off, so opening a 3D project with a LiDAR layer
  // jumped the camera flat and turned its terrain off. Its share links would
  // not open in GeoLibre either (`?url=` is the project URL here), so the
  // panel's Share button goes too.
  restoreFromUrl: false,
  shareUrl: false,
} satisfies ConstructorParameters<LidarControlConstructor>[0];

let lidarControl: LidarControl | null = null;
let lidarLayerAdapter: LidarLayerAdapter | null = null;
let lidarControlMounted = false;
let lidarStoreUnsubscribe: (() => void) | null = null;
setLidarControlReader(() => lidarControl);

// Re-streaming saved LiDAR layers on project open. The store only holds a
// `lidar-url` layer's metadata; the point cloud itself is loaded by the LiDAR
// control, not the store, so a reopened project shows the layer in the panel
// but renders nothing until we ask the control to stream it again (see
// restoreLidarLayers). Because loadPointCloud assigns a fresh id, each entry
// carries the saved layer's desired state so the load handler can reattach the
// loaded cloud to the saved layer instead of adding a duplicate. The map is
// keyed by source URL and holds a FIFO queue per URL, so two saved layers that
// point at the same COPC file both restore (one entry consumed per load event).
interface PendingLidarRestore {
  layerId: string;
  name: string;
  visible: boolean;
  opacity: number;
  style: GeoLibreLayer["style"];
  groupId: string | undefined;
  beforeLayerId: string | null;
  /** A tile set's list, to keep on the reloaded layer. */
  tiles?: LidarTile[];
}
const pendingLidarRestores = new Map<string, PendingLidarRestore[]>();
// The currently-running restoreLidarLayers() call, if any — a promise rather
// than a boolean so a concurrent caller can wait for it and retry instead of
// bailing out and silently dropping its own layer. See restoreLidarLayers.
let lidarRestoreInFlightPromise: Promise<void> | null = null;
let lidarThemeObserver: MutationObserver | null = null;

/**
 * The mounted LiDAR control, or null before the LiDAR panel first opens. Read
 * by the point cloud annotator, which edits the control's loaded points.
 *
 * @returns The current LiDAR control singleton.
 */
export function getLidarControl(): LidarControl | null {
  return lidarControl;
}

export function openLidarLayerPanel(app: GeoLibreAppAPI): void {
  void openStandaloneLidarControl(app);
}

/**
 * Stream a remote LAS/LAZ/COPC file (or an EPT `ept.json`) into the shared
 * LiDAR control without revealing its panel, as the `?data=` deep link does.
 * The control's `load` handler adds the store layer, so this resolves once the
 * layer exists.
 *
 * @param app - The GeoLibre app API.
 * @param url - The point cloud URL.
 * @param options - `fit: false` keeps the camera still, for a batch the caller frames.
 * @returns The store layer id of the loaded point cloud, or null when the LiDAR
 *   control could not be mounted.
 * @throws When `url` is not an HTTP(S) URL, or the point cloud fails to load.
 */
export async function addLidarLayerFromUrl(
  app: GeoLibreAppAPI,
  url: string,
  options: { fit?: boolean } = {},
): Promise<string | null> {
  let protocol: string | null = null;
  try {
    protocol = new URL(url).protocol;
  } catch {
    // Reported below with the same message as a non-web scheme.
  }
  if (protocol !== "https:" && protocol !== "http:" && protocol !== "s3:") {
    throw new Error(
      app.translate?.("addData.lidar.errorUrl", "Enter a valid HTTP or HTTPS LiDAR URL.") ??
        "Enter a valid HTTP or HTTPS LiDAR URL.",
    );
  }
  // `s3://` and private-bucket URLs stream through a presigned URL; the store
  // layer keeps `url` (see createLidarStoreLayer).
  const readableUrl = await resolveReadableUrl(url);
  const load = async () => {
    const opened = await openStandaloneLidarControl(app, { reveal: false });
    if (!opened || !lidarControl) return null;
    const info = await lidarControl.loadPointCloud(readableUrl);
    // maplibre-gl-lidar emits `load` synchronously before loadPointCloud
    // resolves, so the load handler has already added the store layer. Fail
    // loudly if an upgrade breaks that, rather than hand back a dangling id.
    if (!useAppStore.getState().layers.some((layer) => layer.id === info.id)) {
      throw new Error(`The LiDAR control did not create a layer for ${url}.`);
    }
    return info.id;
  };
  try {
    return await ((options.fit ?? true) ? load() : withLidarAutoZoomSuppressed(app, load));
  } catch (error) {
    // A bucket whose CORS rules block this origin fails as "Failed to fetch".
    throw await explainS3ReadError(url, error, app.translate);
  }
}

/**
 * A tile address the control can read. A tile set reads web addresses only, so an address the
 * desktop app signs natively (`geolibre-s3://`, for keyed S3 on macOS and Linux) would have every
 * tile left out and the set fail as having none to use; say why instead.
 */
function webTileAddress(href: string): string {
  if (/^https?:\/\//i.test(href)) return href;
  throw new LocalizedError(
    "lidarTileSet.errors.needsWebAddress",
    "A point cloud tile set can only read tiles at web (http or https) addresses, not {{address}}.",
    // The scheme alone, or a bare path without its query, so a signature never reaches the text.
    {
      address: /^[a-z][a-z0-9+.-]+:/i.test(href)
        ? `${href.slice(0, href.indexOf(":"))}://`
        : href.split(/[?#]/)[0],
    },
  );
}

/**
 * The tiles with addresses the control can read: `s3://` and private buckets are signed. A tile
 * whose catalog already gave a read address (`readHref`) is read from that, which is still passed
 * through the S3 signer since a catalog returns an `s3://` or private bucket address unchanged.
 */
function readableTiles(
  tiles: readonly (LidarTile & { readHref?: string })[],
): Promise<LidarTile[]> {
  return mapWithLimit(tiles, TILE_SIGNING_CONCURRENCY, async ({ href, bbox, readHref }) => ({
    href: webTileAddress(await resolveReadableUrl(readHref ?? href)),
    bbox,
  }));
}

/**
 * Load many COPC or EPT files into the shared LiDAR control as one layer. The control opens only
 * the tiles in view, from a close enough zoom, and draws the footprints of the rest.
 *
 * @param app - The GeoLibre app API.
 * @param tiles - Each tile's box, the address saved with the project (`href`), and, when reading it
 *   needs a signature, the signed address (`readHref`), which is not saved.
 * @param options - `name` is the layer's name, `fit: false` keeps the camera still, and `signal`
 *   stops the load; a set that finished loading after the abort is removed again.
 * @returns The store layer id, or null when the LiDAR control could not be mounted.
 * @throws When the list has no usable tile, or with the signal's reason once it is aborted.
 */
export async function addLidarTileSetLayer(
  app: GeoLibreAppAPI,
  tiles: readonly (LidarTile & { readHref?: string })[],
  options: { name: string; fit?: boolean; signal?: AbortSignal },
): Promise<string | null> {
  const { signal, name } = options;
  const readable = await readableTiles(tiles);
  const load = async () => {
    const opened = await openStandaloneLidarControl(app, { reveal: false });
    signal?.throwIfAborted();
    if (!opened || !lidarControl) return null;
    const info = await lidarControl.loadPointCloudTileSet(readable, { name });
    const store = useAppStore.getState();
    const layer = store.layers.find((item) => item.id === info.id);
    if (signal?.aborted) {
      if (layer) store.removeLayer(info.id);
      signal.throwIfAborted();
    }
    if (!layer) throw new Error(`The LiDAR control did not create a layer for ${name}.`);
    store.updateLayer(info.id, {
      metadata: {
        ...layer.metadata,
        // As for a single cloud, a presigned address is saved as the object it signs.
        [LIDAR_TILES_METADATA_KEY]: tiles.map(({ href, bbox }) => ({
          href: unsignedSourceUrl(href),
          bbox,
        })),
      },
    });
    return info.id;
  };
  return (options.fit ?? true) ? load() : withLidarAutoZoomSuppressed(app, load);
}

/**
 * Load a point cloud held in memory (a Whitebox LiDAR tool's output) into the
 * shared LiDAR control without revealing its panel. `fileName`'s extension
 * picks the loader, so a `.copc.laz` name streams the cloud by octree node.
 * The bytes stay reachable through the layer's `metadata.localBytesUrl` (see
 * {@link retainLocalPointCloudBytes}), so the layer can be exported or fed to
 * another tool.
 *
 * @param app - The GeoLibre app API.
 * @param bytes - The LAS/LAZ/COPC file bytes, or a dropped file.
 * @param options - `name` is the layer's display name, `fileName` the file
 *   name the loader sees, and `fit: false` keeps the camera still. `signal`,
 *   when given, is checked before the control opens, before the cloud loads
 *   and once it has loaded; a cloud that finished loading after the abort is
 *   removed again, so a caller whose project was replaced adds nothing.
 * @returns The store layer id of the loaded point cloud, or null when the LiDAR
 *   control could not be mounted.
 * @throws When the point cloud fails to load, or with the signal's reason once
 *   it is aborted.
 */
export async function addLidarLayerFromBytes(
  app: GeoLibreAppAPI,
  bytes: Uint8Array | File,
  options: { name: string; fileName: string; fit?: boolean; signal?: AbortSignal },
): Promise<string | null> {
  const { signal } = options;
  signal?.throwIfAborted();
  // A dropped File loads as-is, so a large COPC streams without being copied.
  const file =
    bytes instanceof File && bytes.name === options.fileName
      ? bytes
      : new File([bytes as BlobPart], options.fileName);
  const load = async () => {
    const opened = await openStandaloneLidarControl(app, { reveal: false });
    signal?.throwIfAborted();
    if (!opened || !lidarControl) return null;
    const info = await lidarControl.loadPointCloud(file);
    const store = useAppStore.getState();
    if (signal?.aborted) {
      // The control listed the cloud as a layer of whatever project is open
      // now; take it back out (the store sync unloads it from the control).
      // A cloud the store never listed is unloaded from the control directly.
      if (store.layers.some((layer) => layer.id === info.id)) store.removeLayer(info.id);
      else if (hasLidarPointCloud(info.id)) lidarLayerAdapter?.removeLayer(info.id);
      signal.throwIfAborted();
    }
    if (!store.layers.some((layer) => layer.id === info.id)) {
      throw new Error(`The LiDAR control did not create a layer for ${options.fileName}.`);
    }
    store.updateLayer(info.id, { name: options.name });
    return info.id;
  };
  return (options.fit ?? true) ? load() : withLidarAutoZoomSuppressed(app, load);
}

/**
 * Keep the bytes of every point cloud loaded from a `File` or `ArrayBuffer`
 * (a tool output, or a file picked in the LiDAR panel) reachable as a blob URL
 * on the layer's `metadata.localBytesUrl`. maplibre-gl-lidar reports such a
 * cloud's source only as `"file"`, so without this the layer could not be
 * exported or used as a Whitebox tool input. The project format drops
 * `localBytesUrl` on save, as it does for File-loaded rasters. Like theirs,
 * the URL is never revoked: removing a layer can be undone, and the restored
 * record must still reach its bytes.
 *
 * @param control - The LiDAR control whose loads to watch.
 */
function retainLocalPointCloudBytes(control: LidarControl): void {
  const loadPointCloud = control.loadPointCloud.bind(control);
  // The panel's file picker calls `this.loadPointCloud(file)`, so an instance
  // override covers it as well as addLidarLayerFromBytes.
  control.loadPointCloud = async (...args: Parameters<LidarControl["loadPointCloud"]>) => {
    const info = await loadPointCloud(...args);
    const [source] = args;
    if (typeof source !== "string") {
      const store = useAppStore.getState();
      const layer = store.layers.find((item) => item.id === info.id);
      if (layer && !layer.metadata.localBytesUrl) {
        const blob = source instanceof Blob ? source : new Blob([source]);
        store.updateLayer(layer.id, {
          metadata: { ...layer.metadata, localBytesUrl: URL.createObjectURL(blob) },
        });
      }
    }
    return info;
  };
}

/** Safety net for {@link waitForPendingLidarRestores}: how long to wait for
 * queued restores to settle before giving up regardless. */
const PENDING_LIDAR_RESTORE_TIMEOUT_MS = 60_000;

/** Resolves once every currently-queued {@link pendingLidarRestores} entry has
 * been consumed by a `load` (or dropped by a `loaderror`) — i.e. once every
 * `restoreLidarLayers` call in flight has actually finished loading its point
 * cloud, not just issued the request. Falls back to a fixed timeout so a
 * leaked entry (a load that never fires either event) cannot wedge a caller
 * forever. */
function waitForPendingLidarRestores(): Promise<void> {
  if (pendingLidarRestores.size === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (
        pendingLidarRestores.size === 0 ||
        Date.now() - start > PENDING_LIDAR_RESTORE_TIMEOUT_MS
      ) {
        resolve();
        return;
      }
      setTimeout(check, 250);
    };
    check();
  });
}

// Nesting guard for withLidarAutoZoomSuppressed: two overlapping callers (e.g.
// clicking "Add to map" on two different tiles before the first one settles)
// must not stomp on each other's snapshot of the pre-suppression value. Only
// the first caller in (depth 0 -> 1) records what autoZoom was, and only the
// last caller out (depth 1 -> 0) restores it — see that function for the bug
// this fixes.
let lidarAutoZoomSuppressionDepth = 0;
let lidarAutoZoomOriginalValue = true;

/**
 * Runs `fn` with the shared LiDAR control's `autoZoom` temporarily disabled,
 * so a point cloud loaded through `fn` does not fly the camera to it.
 * `autoZoom` is a constructor-only option with no public runtime setter, so
 * this reaches into the control's private `_options` the same way
 * maplibre-gl-lidar's own `restoreFromUrl` does internally when it needs to
 * load several point clouds without flying to each one in turn. If a future
 * upgrade removes that private field, the cast below quietly no-ops (runs
 * `fn` unsuppressed) instead of throwing — see docs/maintenance.md for the
 * other upstream internals this app already mirrors by hand.
 *
 * `fn` (via `restoreLidarLayers`) only awaits the request being *issued*, not
 * the point cloud finishing loading, so this also waits for every restore
 * queued during `fn` to actually finish before re-enabling autoZoom —
 * otherwise a still-loading point cloud (typical for a bulk "add several
 * tiles" action, where the earliest ones load before the loop even finishes
 * issuing the rest) fires its `load` event, and hence its fly-to, after
 * autoZoom was already switched back on.
 *
 * Calls can overlap (two "Add to map" clicks in quick succession each run
 * this independently), so a plain snapshot/restore of `options.autoZoom`
 * would corrupt the shared value: whichever call happened to finish last
 * would stomp the flag with *its own* snapshot, which — if that snapshot was
 * taken while another call had already forced it to `false` — could leave
 * autoZoom stuck disabled for the rest of the session (or, in the opposite
 * ordering, re-enable it while a sibling call's point cloud is still
 * loading). The depth counter above fixes this: only the outermost call
 * captures and restores the real original value.
 */
export async function withLidarAutoZoomSuppressed<T>(
  app: GeoLibreAppAPI,
  fn: () => Promise<T>,
): Promise<T> {
  await openStandaloneLidarControl(app, { reveal: false });
  const options = (lidarControl as unknown as { _options?: { autoZoom?: boolean } } | null)
    ?._options;
  if (!options || !("autoZoom" in options)) return fn();
  if (lidarAutoZoomSuppressionDepth === 0) {
    lidarAutoZoomOriginalValue = options.autoZoom ?? true;
  }
  lidarAutoZoomSuppressionDepth++;
  options.autoZoom = false;
  try {
    const result = await fn();
    await waitForPendingLidarRestores();
    return result;
  } finally {
    lidarAutoZoomSuppressionDepth = Math.max(0, lidarAutoZoomSuppressionDepth - 1);
    if (lidarAutoZoomSuppressionDepth === 0) {
      options.autoZoom = lidarAutoZoomOriginalValue;
    }
  }
}

async function openStandaloneLidarControl(
  app: GeoLibreAppAPI,
  options: { reveal?: boolean } = {},
): Promise<boolean> {
  // `reveal` shows and expands the panel (the default, for the Add LiDAR Layer
  // menu action). Project restore mounts the control only to re-stream saved
  // clouds, so it passes `reveal: false` to keep the panel out of the user's
  // way; a freshly created control is hidden so it does not pop open on load.
  const reveal = options.reveal ?? true;
  if (
    // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
    app.getMapRenderer?.() === "arcgis" &&
    !(await import("../arcgis-deck/control-adapter")).installArcgisDeckControls(app)
  )
    return false;
  const { LidarControl: LidarControlClass, LidarLayerAdapter: LidarLayerAdapterClass } =
    await getComponentsConstructors();

  const created = !lidarControl;
  lidarControl ??= createLidarControl(LidarControlClass, LidarLayerAdapterClass, app);

  if (!lidarControlMounted) {
    const added = app.addMapControl(lidarControl, lidarControlPosition);
    if (!added) {
      lidarControl = null;
      return false;
    }
    lidarControlMounted = true;
  }

  // engine-audit-allow: arcgis-null-map: only 2D maps need this projection guard; null is a no-op.
  ensureMercatorProjection(app.getMap?.() ?? app.getMapboxMap?.());
  startLidarThemeSync();
  refreshLidarMeasureMirror(app);

  setTimeout(() => {
    if (reveal) {
      showLidarControl(lidarControl);
      lidarControl?.expand();
    } else if (created) {
      lidarControl?.collapse();
      hideLidarControl(lidarControl);
    }
  }, 0);
  return true;
}

/**
 * Read the source URL of a `lidar-url` layer, preferring the dedicated
 * `sourcePath` and falling back to `source.url`.
 */
function lidarLayerUrl(layer: GeoLibreLayer): string | null {
  if (typeof layer.sourcePath === "string" && layer.sourcePath) {
    return layer.sourcePath;
  }
  const url = (layer.source as { url?: unknown }).url;
  return typeof url === "string" && url ? url : null;
}

/** The store's LiDAR layers that are neither loaded nor queued to load. */
function pendingLidarRestoreLayers(): GeoLibreLayer[] {
  return useAppStore
    .getState()
    .layers.filter(
      (layer) =>
        isLidarControlLayer(layer) &&
        !hasLidarPointCloud(layer.id) &&
        !isLidarRestorePending(layer),
    );
}

/** Whether a restore is already queued or in flight for this specific layer. */
function isLidarRestorePending(layer: GeoLibreLayer): boolean {
  for (const queue of pendingLidarRestores.values()) {
    if (queue.some((pending) => pending.layerId === layer.id)) return true;
  }
  return false;
}

/**
 * Re-stream the point clouds for any restored `lidar-url` layers that are not
 * yet loaded into the LiDAR control (e.g. after opening a saved project). The
 * store only holds the layer metadata, so without this the layer appears in the
 * Layers panel but renders nothing. The loaded cloud is reattached to the saved
 * layer in {@link createLidarLoadHandler}, preserving its visibility, opacity,
 * style, name, and position.
 *
 * Concurrent callers (e.g. two "Add to map" clicks in quick succession) must
 * not silently drop each other's layer: if a restore is already running, this
 * waits for it to finish and then re-runs itself, so a layer added to the
 * store after the first run's `pending` snapshot was taken still gets picked
 * up on the retry instead of `addTileToMap` reporting it as added while it
 * never actually streams.
 *
 * Args:
 *   app: The GeoLibre app API.
 *   options: `keepCamera` streams the clouds without the control flying the
 *     camera to each one. Reopening a project (or re-initializing the map)
 *     passes it so the saved view, pitch and bearing included, survives the
 *     restore; adding a new layer leaves it off and flies to the data.
 *
 * Returns:
 *   Resolves once every load is issued, or with `keepCamera` once they finish.
 */
export async function restoreLidarLayers(
  app: GeoLibreAppAPI,
  options: { keepCamera?: boolean } = {},
): Promise<void> {
  if (options.keepCamera) {
    // Check first so a project without LiDAR never mounts the control.
    if (pendingLidarRestoreLayers().length === 0) return;
    return withLidarAutoZoomSuppressed(app, () => restoreLidarLayers(app));
  }
  if (lidarRestoreInFlightPromise) {
    await lidarRestoreInFlightPromise.catch(() => {});
    return restoreLidarLayers(app);
  }

  const pending = pendingLidarRestoreLayers();
  if (pending.length === 0) return;

  const run = (async () => {
    const opened = await openStandaloneLidarControl(app, { reveal: false });
    if (!opened || !lidarControl) return;
    // The deck.gl point-cloud overlay only renders under the Mercator
    // projection (the streaming loader's viewport math breaks under the default
    // globe), matching the USGS LiDAR plugin and the other deck.gl controls.
    // engine-audit-allow: arcgis-null-map: only 2D maps need this projection guard; null is a no-op.
    ensureMercatorProjection(app.getMap?.() ?? app.getMapboxMap?.());

    for (const layer of pending) {
      // A tile set is reloaded from its list, and the control reports its name as the source.
      const tiles = lidarTilesOf(layer.metadata);
      const url = tiles ? layer.name : lidarLayerUrl(layer);
      if (!url) continue;
      // Re-check against the live store: a layer may have been removed, already
      // loaded, or queued while the control was loading asynchronously.
      const current = useAppStore.getState().layers;
      const index = current.findIndex((item) => item.id === layer.id);
      if (index === -1) continue;
      if (hasLidarPointCloud(layer.id) || isLidarRestorePending(layer)) continue;

      const entry: PendingLidarRestore = {
        layerId: layer.id,
        name: layer.name,
        visible: layer.visible,
        opacity: layer.opacity,
        style: layer.style,
        groupId: layer.groupId,
        beforeLayerId: current[index + 1]?.id ?? null,
        ...(tiles ? { tiles } : {}),
      };
      // A saved `s3://` (or private-bucket) URL is signed again; the queue is
      // keyed by the URL the control reports back, which is the signed one.
      const control: LidarControl | null = lidarControl;
      if (!control) return;
      let readableUrl = url;
      let readable: LidarTile[] | null = tiles;
      try {
        if (tiles) readable = await readableTiles(tiles);
        else readableUrl = await resolveReadableUrl(url);
      } catch (error) {
        console.warn("[lidar] could not sign point cloud URL", url, error);
        // A tile set handed its unsigned list would fail every tile, so it is skipped instead.
        if (tiles) continue;
      }
      // Signing awaited: the control may have been torn down or replaced (a
      // renderer swap), and the layer removed, in the meantime.
      if (lidarControl !== control) return;
      if (!useAppStore.getState().layers.some((item) => item.id === layer.id)) continue;
      const queue = pendingLidarRestores.get(readableUrl);
      if (queue) queue.push(entry);
      else pendingLidarRestores.set(readableUrl, [entry]);
      const loading = readable
        ? control.loadPointCloudTileSet(readable, { name: url })
        : control.loadPointCloud(readableUrl);
      loading.catch((error: unknown) => {
        // Drop only this layer's entry so a sibling restore for the same URL is
        // not lost; clean up the map key once its queue empties.
        const remaining = pendingLidarRestores.get(readableUrl);
        if (remaining) {
          const at = remaining.indexOf(entry);
          if (at !== -1) remaining.splice(at, 1);
          if (remaining.length === 0) pendingLidarRestores.delete(readableUrl);
        }
        console.warn("[lidar] failed to restore point cloud", url, error);
      });
    }
  })();

  lidarRestoreInFlightPromise = run;
  try {
    await run;
  } finally {
    if (lidarRestoreInFlightPromise === run) lidarRestoreInFlightPromise = null;
  }
}

type LidarDisplayState = Pick<
  ReturnType<LidarControl["getState"]>,
  "pointSize" | "opacity" | "colorScheme" | "colormap" | "colorRange" | "usePercentile" | "pickable"
>;

/**
 * Put the LiDAR control's panel-wide display settings back to how the control
 * started, and drop its point picking UI.
 *
 * Color By, the colormap, point size, filters and picking are settings of the
 * one shared control, not of a layer, and a project does not save them. Left
 * alone they carried over into the next opened project, so its restored cloud
 * drew with the previous project's Classification coloring, and a Point Info
 * card from the previous cloud stayed on screen (picking off hides it).
 *
 * @param control - The mounted LiDAR control.
 * @param defaults - The control's display state captured when it was created.
 */
function resetLidarControlDisplay(control: LidarControl, defaults: LidarDisplayState): void {
  control.setPointSize(defaults.pointSize);
  // Panel-wide: newly streamed clouds inherit it, and a saved layer at
  // opacity 1 never sets its own, so a leftover 0 would hide the next cloud.
  control.setOpacity(defaults.opacity);
  control.setColorScheme(defaults.colorScheme);
  // After the color scheme: switching it can swap the colormap and range.
  control.setColormap(defaults.colormap);
  control.setColorRange({ ...defaults.colorRange });
  control.setUsePercentile(defaults.usePercentile);
  // The panel's Elevation Filter checkbox and slider are not synced from
  // state, so untick the box the way a user would; its change handler clears
  // the range and hides the slider. clearElevationRange covers a control
  // whose panel has not been built.
  const elevationFilter = control
    .getPanelElement()
    ?.querySelector<HTMLInputElement>("#lidar-elevation-filter-checkbox");
  if (elevationFilter?.checked) {
    elevationFilter.checked = false;
    elevationFilter.dispatchEvent(new Event("change"));
  }
  control.clearElevationRange();
  control.showAllClassifications();
  // Turning picking off also hides a Point Info card left over from a hover.
  control.setPickable(defaults.pickable);
}

function createLidarControl(
  LidarControlClass: LidarControlConstructor,
  LidarLayerAdapterClass: LidarLayerAdapterConstructor,
  app: GeoLibreAppAPI,
): LidarControl {
  // Force the LiDAR panel to follow the in-app light/dark theme rather than the
  // system prefers-color-scheme (which can differ), matching how the panel is
  // kept in sync by startLidarThemeSync below.
  const control = new LidarControlClass({
    ...LIDAR_OPTIONS,
    theme: resolveDocumentTheme(),
  });
  const initialState = control.getState();
  const displayDefaults: LidarDisplayState = {
    pointSize: initialState.pointSize,
    opacity: initialState.opacity,
    colorScheme: initialState.colorScheme,
    colormap: initialState.colormap,
    colorRange: { ...initialState.colorRange },
    usePercentile: initialState.usePercentile,
    pickable: initialState.pickable,
  };
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks the engine's own adapter
  if (app.getMapRenderer?.() === "arcgis") {
    // The SDK owns terrain; do not install the plugin's MapLibre DEM source.
    control.setTerrain = (enabled: boolean) => {
      app.setTerrainEnabled?.(enabled);
    };
    control.getTerrain = () => app.isTerrainEnabled?.() ?? false;
  }
  retainLocalPointCloudBytes(control);
  watchLidarTileOpens(control, (setId, failed) => {
    const layer = useAppStore.getState().layers.find((item) => item.id === setId);
    if (!layer) return;
    const total = control.getState().pointClouds.find((cloud) => cloud.id === setId)?.tileCount;
    reportLidarTileFailure({
      layerId: setId,
      layerName: layer.name,
      failed,
      ...(total !== undefined ? { total } : {}),
    });
  });
  lidarLayerAdapter = new LidarLayerAdapterClass(control);
  const onUnload = createLidarUnloadHandler();
  const onLoad = createLidarLoadHandler();
  const handleLoad: LidarControlEventHandler = (event) => {
    acquireMercatorProjectionLock("lidar", app);
    onLoad(event);
  };
  const onRemove = control.onRemove.bind(control);
  control.onRemove = () => {
    // Mapbox destroys controls when switching engines. Drop singleton handles
    // so project restoration streams onto the new map, not the removed one.
    lidarStoreUnsubscribe?.();
    lidarStoreUnsubscribe = null;
    stopLidarThemeSync();
    pendingLidarRestores.clear();
    lidarRestoreInFlightPromise = null;
    // Stopping a renderer emits unload for every streamed cloud. Preserve
    // project records during teardown so the next engine can restore them.
    control.off("unload", onUnload);
    // A restore still streaming into this control must not land as a fresh
    // layer once its queue entry is gone: the saved record stays in the store
    // and the next engine's restoreLidarLayers re-streams it under its own id.
    control.off("load", handleLoad);
    onRemove();
    releaseMercatorProjectionLock("lidar", app);
    if (lidarControl === control) {
      lidarControl = null;
      lidarControlMounted = false;
      lidarLayerAdapter = null;
    }
    // The overlay the measure mirror was drawing into is gone with the control.
    refreshLidarMeasureMirror(app);
  };
  control.on("collapse", () => hideLidarControl(control));
  control.on("load", handleLoad);
  control.on("unload", onUnload);
  lidarStoreUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    // Opening (or starting) a project brings its own layers; the panel's
    // display settings and picking UI belong to the project being left.
    // loadProject/newProject bump the generation in the same update that
    // replaces the layers. A collaboration session also bumps it on its own,
    // after each peer snapshot, to re-run plugin restore; that is not a new
    // project, so it must keep the user's panel settings.
    // Applied after the loop below so departing clouds are removed before the
    // reset recolors whatever is still loaded.
    const projectOpened =
      state.projectGeneration !== previous.projectGeneration && state.layers !== previous.layers;
    if (state.layers === previous.layers) return;
    if (state.layers.some(isLidarControlLayer)) acquireMercatorProjectionLock("lidar", app);
    else releaseMercatorProjectionLock("lidar", app);
    const currentById = new Map(state.layers.map((layer) => [layer.id, layer]));

    for (const layer of previous.layers) {
      if (!isLidarControlLayer(layer)) continue;

      const currentLayer = currentById.get(layer.id);
      if (!currentLayer) {
        if (hasLidarPointCloud(layer.id)) {
          lidarLayerAdapter?.removeLayer(layer.id);
        }
        continue;
      }

      if (!isLidarControlLayer(currentLayer)) continue;

      if (currentLayer.visible !== layer.visible) {
        lidarLayerAdapter?.setVisibility(currentLayer.id, currentLayer.visible);
      }

      if (currentLayer.opacity !== layer.opacity) {
        lidarLayerAdapter?.setOpacity(currentLayer.id, currentLayer.opacity);
      }
    }
    if (projectOpened && lidarControl) {
      resetLidarControlDisplay(lidarControl, displayDefaults);
      // The panel-wide opacity reset clears every cloud's own opacity, and a
      // cloud the new project keeps (same layer id, e.g. reopening the same
      // file) is not re-streamed, so re-apply its saved opacity.
      for (const layer of state.layers) {
        if (isLidarControlLayer(layer) && hasLidarPointCloud(layer.id) && layer.opacity !== 1) {
          lidarLayerAdapter?.setOpacity(layer.id, layer.opacity);
        }
      }
    }
  });
  return control;
}

/**
 * Keep the LiDAR panel theme in sync with the in-app light/dark toggle by
 * observing the `class` attribute of the document element, so the panel follows
 * the app theme rather than the system prefers-color-scheme.
 */
function startLidarThemeSync(): void {
  if (
    lidarThemeObserver ||
    typeof MutationObserver === "undefined" ||
    typeof document === "undefined"
  ) {
    return;
  }
  let lastTheme = resolveDocumentTheme();
  lidarThemeObserver = new MutationObserver(() => {
    const next = resolveDocumentTheme();
    if (next === lastTheme) return;
    lastTheme = next;
    lidarControl?.setTheme(next);
  });
  lidarThemeObserver.observe(document.documentElement, {
    attributeFilter: ["class"],
  });
}

function stopLidarThemeSync(): void {
  lidarThemeObserver?.disconnect();
  lidarThemeObserver = null;
}

export function teardownLidarControl(app: GeoLibreAppAPI): void {
  stopLidarThemeSync();
  // Clear restore bookkeeping so a teardown mid-restore (project reload, map
  // re-init) cannot strand the in-flight guard and block later restores.
  pendingLidarRestores.clear();
  lidarRestoreInFlightPromise = null;
  lidarStoreUnsubscribe?.();
  lidarStoreUnsubscribe = null;
  lidarLayerAdapter?.destroy();
  lidarLayerAdapter = null;
  if (lidarControl && lidarControlMounted) {
    app.removeMapControl(lidarControl);
  }
  lidarControl = null;
  lidarControlMounted = false;
}

function createLidarLoadHandler(): LidarControlEventHandler {
  return (event) => {
    if (!event.pointCloud || !("source" in event.pointCloud)) return;

    const store = useAppStore.getState();
    const layer = createLidarStoreLayer(event.pointCloud);

    // Project restore: this load was triggered to re-stream a saved layer (see
    // restoreLidarLayers). loadPointCloud assigns a fresh id, so swap the inert
    // placeholder (saved id) for the loaded layer in place, carrying over the
    // saved visibility, opacity, style, name, and position.
    const restoreKey = typeof event.pointCloud.source === "string" ? event.pointCloud.source : null;
    const restoreQueue = restoreKey ? pendingLidarRestores.get(restoreKey) : undefined;
    const restore = restoreQueue?.shift();
    if (restore && restoreKey) {
      if (restoreQueue && restoreQueue.length === 0) {
        pendingLidarRestores.delete(restoreKey);
      }
      const restored: GeoLibreLayer = {
        ...layer,
        name: restore.name || layer.name,
        visible: restore.visible,
        opacity: restore.opacity,
        style: restore.style,
        ...(restore.groupId ? { groupId: restore.groupId } : {}),
        ...(restore.tiles
          ? { metadata: { ...layer.metadata, [LIDAR_TILES_METADATA_KEY]: restore.tiles } }
          : {}),
      };
      if (
        restore.layerId !== restored.id &&
        store.layers.some((item) => item.id === restore.layerId)
      ) {
        store.removeLayer(restore.layerId);
      }
      const beforeLayerId =
        restore.beforeLayerId &&
        useAppStore.getState().layers.some((item) => item.id === restore.beforeLayerId)
          ? restore.beforeLayerId
          : null;
      store.addLayer(restored, beforeLayerId);
      if (!restored.visible) {
        lidarLayerAdapter?.setVisibility(restored.id, false);
      }
      if (restored.opacity !== 1) {
        lidarLayerAdapter?.setOpacity(restored.id, restored.opacity);
      }
      return;
    }

    if (store.layers.some((item) => item.id === layer.id)) {
      store.updateLayer(layer.id, {
        metadata: layer.metadata,
        opacity: layer.opacity,
        source: layer.source,
        visible: layer.visible,
      });
      return;
    }
    store.addLayer(layer);
  };
}

function createLidarUnloadHandler(): LidarControlEventHandler {
  return (event) => {
    const pointCloudId = event.pointCloud?.id;
    if (!pointCloudId) return;

    const store = useAppStore.getState();
    const layer = store.layers.find((item) => item.id === pointCloudId);
    if (layer && isLidarControlLayer(layer)) {
      store.removeLayer(pointCloudId);
    }
  };
}

function createLidarStoreLayer(pointCloud: PointCloudInfo): GeoLibreLayer {
  // A presigned S3 URL maps back to the unsigned URL it was minted for, so a
  // saved project never carries a signature.
  const sourceUrl =
    typeof pointCloud.source === "string"
      ? unsignedSourceUrl(pointCloud.source)
      : pointCloud.source;
  // A tile set given as a list or a local file has no address: its source is just its name.
  const url =
    pointCloud.tileCount !== undefined && pointCloud.source === pointCloud.name
      ? undefined
      : sourceUrl;
  return {
    id: pointCloud.id,
    name: pointCloud.name || layerNameFromUrl(sourceUrl, pointCloud.id),
    type: "lidar",
    source: {
      bounds: [
        pointCloud.bounds.minX,
        pointCloud.bounds.minY,
        pointCloud.bounds.maxX,
        pointCloud.bounds.maxY,
      ],
      sourceId: pointCloud.id,
      type: "lidar",
      ...(url ? { url } : {}),
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      customLayerType: "lidar",
      externalNativeLayer: true,
      hasClassification: pointCloud.hasClassification,
      hasIntensity: pointCloud.hasIntensity,
      hasRGB: pointCloud.hasRGB,
      identifiable: false,
      pointCount: pointCloud.pointCount,
      sourceId: pointCloud.id,
      sourceKind: LIDAR_SOURCE_KIND,
      wkt: pointCloud.wkt,
    },
    ...(url ? { sourcePath: url } : {}),
  };
}

function isLidarControlLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "lidar" &&
    layer.metadata.sourceKind === LIDAR_SOURCE_KIND &&
    layer.metadata.externalNativeLayer === true
  );
}

function hideLidarControl(control: LidarControl | null): void {
  const container = control?.getContainer();
  if (container) container.style.display = "none";
}

function showLidarControl(control: LidarControl | null): void {
  const container = control?.getContainer();
  if (container) container.style.display = "";
  // Restored clouds can update state while the toggle is hidden. Recompute
  // panel placement after showing it, even if expand() would be a no-op.
  control?.setState({});
}

function hasLidarPointCloud(id: string): boolean {
  return lidarControl?.getPointClouds().some((pointCloud) => pointCloud.id === id) ?? false;
}

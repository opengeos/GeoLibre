// Client-side vector tiling for large local vector layers.
//
// Above a feature-count threshold (see `shouldUseTiledRendering` in
// `@geolibre/core`), a local GeoJSON layer is rendered through vector tiles
// generated in-browser rather than one in-memory geojson source pushed via
// `setData`. We build a `GeoJSONVT` index (or a `Supercluster` index for
// clustered point layers — both ship in `@maplibre/geojson-vt`, the same engine
// MapLibre uses internally), encode requested tiles to MVT with `vt-pbf`, and
// serve them through a custom MapLibre protocol — mirroring the pmtiles/mbtiles
// `type:"vector"` pattern already used in `layer-sync.ts`.
//
// The index build and the tile encoding run on a Web Worker
// (geojson-vt.worker.ts): both are single tasks proportional to the layer, and
// on the main thread they froze the UI for most of a second after a large load
// (#2869). The layer's features cross to the worker in chunks with a yield
// between posts, so the copy is many short tasks; encoded tiles come back as
// transferred buffers. Where there is no Worker (node, tests) or it fails to
// start, the same code runs inline as before.

import { addProtocol, config, type RequestParameters } from "maplibre-gl";
import {
  buildTileIndex,
  buildTileIndexFromBinary,
  encodeTile,
  TILE_WORKER_CHUNK_FEATURES,
  type GeoJsonVtSourceOptions,
  type TileIndex,
  type TileWorkerMessage,
  type TileWorkerRequest,
} from "./geojson-vt-index";
import { isGeoArrowBatch, type GeoArrowBatch } from "@geolibre/core/worker-safe";

export { TILE_MAX_ZOOM, TILE_SOURCE_LAYER, type GeoJsonVtSourceOptions } from "./geojson-vt-index";

/** Custom protocol scheme handled by {@link ensureGeoJsonVtProtocol}. */
export const GEOJSONVT_PROTOCOL = "geolibre-gjvt";

interface RegistryEntry {
  /** The layer this index draws. */
  layerId: string;
  /** Reference to the geojson last indexed — used to detect data changes. */
  geojsonRef?: GeoJSON.FeatureCollection;
  /** Reference to the GeoArrow batch last indexed — used to detect data changes. */
  batchRef?: GeoArrowBatch;
  cluster: boolean;
  clusterRadius: number;
  clusterMaxZoom: number;
  /**
   * The index, when this thread holds it: built inline (no worker), or built
   * lazily here after the worker failed. Null while the worker holds it.
   */
  index: TileIndex | null;
  /** Settles once the worker has been sent everything it needs to build. */
  posted: Promise<void> | null;
  /** The maps/owners that draw from this index, with the name in their tile URLs. */
  owners: Map<object, string>;
}

const DEFAULT_OWNER = {};

// Keyed by index id, which worker messages carry: the layer's id, plus a suffix
// for a further index of the same layer. A layer has more than one while its maps
// draw different data, as split-view panes that each cluster their own filtered
// points do. Tile URLs name the map instead, so they outlive the index: Layer
// Swipe copies the main map's source once and must keep getting tiles after an
// edit has moved that map to a new index. Module-level rather than on the Zustand
// record because tile indexes are large, non-serializable objects that must not
// enter app state or be written to `.geolibre.json`.
const registry = new Map<string, RegistryEntry>();

/** The index a map draws a layer from, with its id. */
function indexOfMap(layerId: string, owner: object): [string, RegistryEntry] | undefined {
  return [...registry].find(([, entry]) => entry.layerId === layerId && entry.owners.has(owner));
}

/** The index that the tile URLs with this name are served from, with its id. */
function indexNamed(urlName: string): [string, RegistryEntry] | undefined {
  return [...registry].find(([, entry]) => [...entry.owners.values()].includes(urlName));
}

/** The layer's id, or the first numbered variant of it that is free. */
function freeName(layerId: string, isTaken: (name: string) => boolean): string {
  let name = layerId;
  for (let number = 2; isTaken(name); number += 1) name = `${layerId}#${number}`;
  return name;
}

/**
 * Resolve on a later task. `scheduler.yield` where it exists; otherwise a
 * MessageChannel round trip, which unlike `setTimeout(0)` is not clamped to
 * 4 ms once nested, so yielding after each of a hundred chunks stays cheap.
 * (Same helper as `@geolibre/processing`'s vector-tool-runner.ts.)
 */
function yieldToEventLoop(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === "function") return scheduler.yield();
  if (typeof MessageChannel === "function") {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The main thread's side of the tiling worker: sends layers to be indexed and
 * turns tile requests into promises of encoded bytes.
 *
 * Once the worker fails (its module did not load, it crashed, or a layer could
 * not be cloned to it) every pending and later request resolves `null`, which
 * tells the caller to tile that layer on this thread instead.
 */
export class TileWorkerHost {
  private failed = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, (data: ArrayBuffer | null) => void>();
  private readonly worker: Worker;
  private readonly onFailed: () => void;

  /**
   * @param worker The tiling worker (geojson-vt.worker.ts or a test double).
   * @param onFailed Called once if the worker fails.
   */
  constructor(worker: Worker, onFailed: () => void = () => {}) {
    this.worker = worker;
    this.onFailed = onFailed;
    worker.addEventListener("message", (event: MessageEvent<TileWorkerMessage>) => {
      const message = event.data;
      const resolve = this.pending.get(message.requestId);
      this.pending.delete(message.requestId);
      resolve?.(message.data);
    });
    worker.addEventListener("error", () => this.fail());
    worker.addEventListener("messageerror", () => this.fail());
  }

  /**
   * Stop using the worker: terminate it and settle every pending request with
   * `null`. `notify` reports an actual failure (not a deliberate shutdown).
   */
  private fail(notify = true): void {
    if (this.failed) return;
    this.failed = true;
    this.worker.terminate();
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
    if (notify) this.onFailed();
  }

  /** Post a request; a message that cannot be cloned fails the worker. */
  private post(request: TileWorkerRequest): boolean {
    if (this.failed) return false;
    try {
      this.worker.postMessage(request);
      return true;
    } catch {
      this.fail();
      return false;
    }
  }

  /**
   * Send a layer's features to be indexed, a chunk per task.
   *
   * @param layerId The layer's id.
   * @param generation Distinguishes this build from an earlier or later one of
   *   the same layer, whose chunks may interleave with it.
   * @param geojson The features to index.
   * @param options Clustering configuration.
   * @param isCurrent Whether this build is still the layer's latest; a
   *   superseded build stops posting.
   * @returns Settles once everything is posted (or the build was abandoned).
   */
  async build(
    layerId: string,
    generation: number,
    geojson: GeoJSON.FeatureCollection,
    options: GeoJsonVtSourceOptions,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (!this.post({ type: "begin", layerId, generation, options })) return;
    const { features } = geojson;
    for (let start = 0; start < features.length; start += TILE_WORKER_CHUNK_FEATURES) {
      const chunk = features.slice(start, start + TILE_WORKER_CHUNK_FEATURES);
      if (!this.post({ type: "features", layerId, generation, features: chunk })) return;
      // Each post serializes its chunk on this thread; yield so the copy is
      // many short tasks rather than one long one.
      await yieldToEventLoop();
      if (!isCurrent()) return;
    }
    this.post({ type: "build", layerId, generation });
  }

  /**
   * Send a {@link GeoArrowBatch} to the tiling worker.
   *
   * Columnar batches (`batch.columns` without row-oriented `batch.properties`)
   * are posted in a single binary message via structured cloning (deliberately
   * without a transfer list so typed arrays held in `VectorDatasetRegistry` or
   * inline fallback storage are not detached on the main thread). Legacy batches
   * carrying `batch.properties` send geometry buffers first and then clone row
   * properties/IDs in yielding chunks.
   */
  async buildBinary(
    layerId: string,
    generation: number,
    batch: GeoArrowBatch,
    options: GeoJsonVtSourceOptions,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (!isCurrent()) return;
    if (batch.columns && !batch.properties && !batch.featureIds) {
      this.post({ type: "binary", layerId, generation, options, batch });
      return;
    }
    const { properties, featureIds, ...geometry } = batch;
    if (!this.post({ type: "binary-begin", layerId, generation, options, batch: geometry })) return;
    if (properties || featureIds) {
      for (let start = 0; start < batch.featureCount; start += TILE_WORKER_CHUNK_FEATURES) {
        if (
          !this.post({
            type: "binary-properties",
            layerId,
            generation,
            properties: properties?.slice(start, start + TILE_WORKER_CHUNK_FEATURES),
            featureIds: featureIds?.slice(start, start + TILE_WORKER_CHUNK_FEATURES),
          })
        )
          return;
        await yieldToEventLoop();
        if (!isCurrent()) return;
      }
    }
    this.post({ type: "build", layerId, generation });
  }

  /**
   * Ask the worker for one encoded tile.
   *
   * @returns The tile's bytes (empty when the tile holds nothing or the request
   *   was aborted), or `null` when the worker has failed.
   */
  requestTile(
    layerId: string,
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<ArrayBuffer | null> {
    if (this.failed) return Promise.resolve(null);
    const requestId = this.nextRequestId++;
    return new Promise((resolve) => {
      const onAbort = () => {
        if (!this.pending.delete(requestId)) return;
        this.post({ type: "cancel", requestId });
        resolve(new ArrayBuffer(0));
      };
      this.pending.set(requestId, (data) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(data);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.post({ type: "tile", requestId, layerId, z, x, y });
    });
  }

  /** Drop a layer's index in the worker. */
  drop(layerId: string): void {
    this.post({ type: "drop", layerId });
  }

  /** Stop the worker. Pending requests resolve `null` (tile inline). */
  terminate(): void {
    this.fail(false);
  }
}

/** Creates the tiling worker, or returns null where workers cannot run. */
export type GeoJsonVtWorkerFactory = () => Worker | null;

let workerFactory: GeoJsonVtWorkerFactory | null = null;
let tileWorker: TileWorkerHost | null = null;
/** Set once a worker could not be used; later layers tile inline. */
let tileWorkerUnavailable = false;
let buildGeneration = 0;

/**
 * Install how the tiling worker is created. Until a factory is installed,
 * layers tile on the main thread. The app installs one from
 * geojson-vt-worker-factory.ts (imported by this package's app entry); the
 * published headless build has no worker file to point at, so it never does.
 *
 * @param factory Creates the worker, or null to tile inline from now on.
 */
export function setGeoJsonVtWorkerFactory(factory: GeoJsonVtWorkerFactory | null): void {
  workerFactory = factory;
}

/** The tiling worker, spawned on first use; null where workers cannot run. */
function getTileWorker(): TileWorkerHost | null {
  if (tileWorker) return tileWorker;
  if (tileWorkerUnavailable || !workerFactory) return null;
  try {
    const worker = workerFactory();
    if (!worker) return null;
    const host: TileWorkerHost = new TileWorkerHost(worker, () => {
      if (tileWorker === host) tileWorker = null;
      tileWorkerUnavailable = true;
    });
    tileWorker = host;
  } catch {
    tileWorkerUnavailable = true;
  }
  return tileWorker;
}

/**
 * Terminate the tiling worker and forget that one ever failed, so the next
 * large layer spawns a fresh one. The registered layers re-tile on this thread
 * until they are re-registered. For teardown and tests.
 */
export function disposeGeoJsonVtWorker(): void {
  tileWorker?.terminate();
  tileWorker = null;
  tileWorkerUnavailable = false;
}

/**
 * Build (or rebuild) the tile index backing a layer's vector source on one map.
 *
 * Builds only when no index of the layer has this GeoJSON object (the store
 * replaces it on edits) and clustering configuration; maps that draw the same
 * data share one. The build itself runs on the tiling worker where there is
 * one: this returns at once, and tile requests for the layer wait until the
 * worker has the new data.
 *
 * @param layerId - The owning layer's id.
 * @param data - The full feature collection to index.
 * @param options - Clustering configuration for point layers.
 * @param owner - The map that draws the layer.
 * @returns `true` when the map has to add its source again to evict cached tiles;
 *   `false` when it can keep it.
 */
export function registerGeoJsonVtSource(
  layerId: string,
  data: GeoJSON.FeatureCollection | GeoArrowBatch,
  options: GeoJsonVtSourceOptions,
  owner: object = DEFAULT_OWNER,
): boolean {
  const isBinary = isGeoArrowBatch(data);
  const [currentId, current] = indexOfMap(layerId, owner) ?? [];
  const urlName = current?.owners.get(owner) ?? freeName(layerId, (name) => !!indexNamed(name));
  for (const [id, entry] of registry) {
    if (
      entry.layerId !== layerId ||
      (isBinary ? entry.batchRef !== data : entry.geojsonRef !== data) ||
      entry.cluster !== options.cluster ||
      entry.clusterRadius !== options.clusterRadius ||
      entry.clusterMaxZoom !== options.clusterMaxZoom
    )
      continue;
    if (id === currentId) return false;
    entry.owners.set(owner, urlName);
    if (currentId !== undefined) releaseIndex(currentId, owner);
    return currentId !== undefined;
  }

  // Replace the index this map used, unless another map still draws from it.
  const indexId =
    currentId !== undefined && current?.owners.size === 1
      ? currentId
      : freeName(layerId, (id) => registry.has(id));

  const worker = getTileWorker();
  const entry: RegistryEntry = {
    layerId,
    ...(isBinary ? { batchRef: data } : { geojsonRef: data }),
    ...options,
    index: null,
    posted: null,
    owners: new Map([[owner, urlName]]),
  };
  if (!worker) {
    entry.index = isBinary
      ? buildTileIndexFromBinary(data, options)
      : buildTileIndex(data, options);
  }
  registry.set(indexId, entry);
  if (currentId !== undefined && currentId !== indexId) releaseIndex(currentId, owner);
  if (!worker) return true;
  const generation = ++buildGeneration;
  entry.posted = isBinary
    ? worker.buildBinary(
        indexId,
        generation,
        data,
        {
          cluster: options.cluster,
          clusterRadius: options.clusterRadius,
          clusterMaxZoom: options.clusterMaxZoom,
        },
        () => registry.get(indexId) === entry,
      )
    : worker.build(
        indexId,
        generation,
        data,
        {
          cluster: options.cluster,
          clusterRadius: options.clusterRadius,
          clusterMaxZoom: options.clusterMaxZoom,
        },
        () => registry.get(indexId) === entry,
      );
  return true;
}

/** Drop a layer's tile indexes (or release one map's reference in split-pane mode). */
export function unregisterGeoJsonVtSource(layerId: string, owner?: object): void {
  for (const [indexId, entry] of registry) {
    if (entry.layerId === layerId && (owner === undefined || entry.owners.has(owner))) {
      releaseIndex(indexId, owner);
    }
  }
}

/** Release one map's hold on an index (or every map's), dropping it once unused. */
function releaseIndex(indexId: string, owner?: object): void {
  const existing = registry.get(indexId);
  if (!existing) return;
  if (owner !== undefined) {
    existing.owners.delete(owner);
    if (existing.owners.size > 0) return;
  }
  registry.delete(indexId);
  if (!tileWorker) return;
  if (registry.size === 0) {
    // Nothing left to tile: free the worker and the copies it holds.
    const host = tileWorker;
    tileWorker = null;
    host.terminate();
  } else {
    tileWorker.drop(indexId);
  }
}

/** Release every GeoJSON-VT source owned by a map being destroyed. */
export function unregisterAllGeoJsonVtSourcesForOwner(owner: object): void {
  for (const [indexId, entry] of registry) {
    if (entry.owners.has(owner)) releaseIndex(indexId, owner);
  }
}

/** Whether a tile index is currently registered for this layer. */
export function hasGeoJsonVtSource(layerId: string): boolean {
  return [...registry.values()].some((entry) => entry.layerId === layerId);
}

/**
 * The `tiles` template for a layer's vector source on one map. It stays the same
 * for as long as the map draws the layer.
 */
export function geojsonVtTileUrl(layerId: string, owner: object = DEFAULT_OWNER): string {
  const urlName = indexOfMap(layerId, owner)?.[1].owners.get(owner) ?? layerId;
  return `${GEOJSONVT_PROTOCOL}://${encodeURIComponent(urlName)}/{z}/{x}/{y}`;
}

/**
 * Register the custom protocol once. Re-registers after `setStyle()` clears
 * MapLibre's protocol table, detected via its live `REGISTERED_PROTOCOLS`
 * (mirrors the pmtiles protocol handling in `layer-sync.ts`).
 */
export function ensureGeoJsonVtProtocol(): void {
  const registered = (config as { REGISTERED_PROTOCOLS?: Record<string, unknown> })
    .REGISTERED_PROTOCOLS?.[GEOJSONVT_PROTOCOL];
  if (registered) return;
  addProtocol(GEOJSONVT_PROTOCOL, geojsonVtProtocolHandler);
}

async function geojsonVtProtocolHandler(
  params: RequestParameters,
  abortController?: AbortController,
): Promise<{ data: ArrayBuffer }> {
  const empty = { data: new ArrayBuffer(0) };
  const request = parseTileUrl(params.url);
  if (!request) return empty;
  const { urlName, z, x, y } = request;
  const [indexId, entry] = indexNamed(urlName) ?? [];
  if (indexId === undefined || !entry) return empty;
  const signal = abortController?.signal;
  // Whether the address still leads here: an edit may have moved this map to a
  // new index while other maps keep the old one.
  const isCurrent = () => indexNamed(urlName)?.[1] === entry;

  const worker = tileWorker;
  if (!entry.index && entry.posted && worker) {
    // Wait for the layer's features to reach the worker, so the tile is cut
    // from this build rather than an earlier one.
    await entry.posted;
    if (signal?.aborted || !isCurrent()) return empty;
    const data = await worker.requestTile(indexId, z, x, y, signal);
    // If the layer was removed or replaced while the tile was in flight (e.g.
    // unregisterGeoJsonVtSource terminated the worker, or a new registration
    // superseded this entry), discard stale worker data and do not fall back to
    // building a synchronous index on the main thread for the stale entry.
    if (!isCurrent()) return empty;
    if (data) return { data };
    // The worker failed while the entry is still live: tile here from now on.
  }

  // MapLibre cancels tiles scrolled off-screen; skip the CPU-heavy encode when
  // the request was already aborted or the entry is no longer active.
  if (signal?.aborted || !isCurrent()) return empty;
  entry.index ??= entry.batchRef
    ? buildTileIndexFromBinary(entry.batchRef, entry)
    : entry.geojsonRef
      ? buildTileIndex(entry.geojsonRef, entry)
      : null;
  if (!entry.index) return empty;
  return { data: encodeTile(entry.index, z, x, y) };
}

// Parse `geolibre-gjvt://<urlName>/<z>/<x>/<y>`, or null when malformed.
function parseTileUrl(url: string): { urlName: string; z: number; x: number; y: number } | null {
  const path = url.slice(`${GEOJSONVT_PROTOCOL}://`.length);
  const slash = path.indexOf("/");
  if (slash < 0) return null;
  let urlName: string;
  try {
    urlName = decodeURIComponent(path.slice(0, slash));
  } catch {
    return null;
  }
  const [z, x, y] = path
    .slice(slash + 1)
    .split("/")
    .map(Number);
  if (!Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { urlName, z, x, y };
}

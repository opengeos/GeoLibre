/**
 * The tile list of a point cloud tile set: many COPC or EPT files drawn as one layer.
 *
 * The LiDAR control holds the list only while it runs, so the layer keeps a copy in its metadata
 * for a saved project to load it again. Kept apart from the control so it can be tested.
 */

/** Where a tile set layer keeps its tile list. */
export const LIDAR_TILES_METADATA_KEY = "lidarTiles";

/** One tile: an unsigned address and its WGS84 box. */
export interface LidarTile {
  href: string;
  bbox: [number, number, number, number];
}

function isTile(value: unknown): value is LidarTile {
  if (typeof value !== "object" || value === null) return false;
  const { href, bbox } = value as { href?: unknown; bbox?: unknown };
  return (
    typeof href === "string" &&
    /^(https?|s3):\/\//i.test(href) &&
    Array.isArray(bbox) &&
    bbox.length === 4 &&
    bbox.every((edge) => typeof edge === "number" && Number.isFinite(edge))
  );
}

/**
 * The tile list a layer keeps, rebuilt from the checked fields only since a project file can
 * hold anything.
 *
 * @param metadata - A layer's metadata.
 * @returns The tiles, or null when the layer is not a tile set or its list is not valid.
 */
export function lidarTilesOf(metadata: Record<string, unknown>): LidarTile[] | null {
  const value = metadata[LIDAR_TILES_METADATA_KEY];
  if (!Array.isArray(value) || !value.length || !value.every(isTile)) return null;
  return value.map(({ href, bbox }) => ({ href, bbox: [...bbox] as LidarTile["bbox"] }));
}

/** How many tile addresses are signed at once: a catalog signs each address in its own request. */
export const TILE_SIGNING_CONCURRENCY = 8;

/**
 * Map each value through an async function, running at most `limit` at a time, and keep the
 * order. The first rejection rejects the whole call, as `Promise.all` would, and no further
 * value is started after it.
 *
 * @param values - The values to map.
 * @param limit - Most calls in flight at once.
 * @param map - The async function.
 * @returns The results, in the order of `values`.
 */
export async function mapWithLimit<T, R>(
  values: readonly T[],
  limit: number,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < values.length) {
      const index = next++;
      try {
        results[index] = await map(values[index]);
      } catch (error) {
        next = values.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

/** The tiles of one tile set layer that could not be opened, so far. */
export interface LidarTileFailure {
  layerId: string;
  layerName: string;
  failed: number;
  /** How many tiles the set has; unknown when the control does not say. */
  total?: number;
}

const failureListeners = new Set<(failure: LidarTileFailure) => void>();

/**
 * Hear about tiles that could not be opened. They open as the map reaches them, long after the
 * layer was added, so the load that added it cannot report them.
 *
 * @param listener - Called once for each tile that fails, with the layer's running count.
 * @returns A function that stops listening.
 */
export function onLidarTileFailure(listener: (failure: LidarTileFailure) => void): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

/** Passes a failure to every {@link onLidarTileFailure} listener. */
export function reportLidarTileFailure(failure: LidarTileFailure): void {
  for (const listener of failureListeners) listener(failure);
}

type OpenTile = (setId: string, tileId: string, tile: { url: string }, ...rest: never[]) => unknown;

/**
 * Watch a LiDAR control open the tiles of its sets. Its `loaderror` event names neither the set
 * nor the tile, so this wraps the private `_openTile`; see docs/maintenance.md. A control without
 * that method is left alone.
 *
 * @param control - The LiDAR control.
 * @param onFailure - Called with the set's id and how many of its tiles are failing. A tile that
 *   fails again is not counted again, and one that later opens is dropped from the count.
 */
export function watchLidarTileOpens(
  control: object,
  onFailure: (setId: string, failed: number) => void,
): void {
  const internals = control as { _openTile?: OpenTile };
  const openTile = internals._openTile;
  if (typeof openTile !== "function") return;
  const failedBySet = new Map<string, Set<string>>();
  // The library's own `_openTile` is async, so wrapping it in an async function changes nothing
  // for its caller, which only reads the promise.
  internals._openTile = async (setId, tileId, tile, ...rest) => {
    // A tile is told apart by its address; one that is missing falls back to its id.
    const key = (tile as { url?: string } | undefined)?.url ?? tileId;
    try {
      const result = await openTile.call(control, setId, tileId, tile, ...rest);
      // A tile that opens on a later try no longer counts toward the next report.
      failedBySet.get(setId)?.delete(key);
      return result;
    } catch (error) {
      const failed = failedBySet.get(setId) ?? new Set<string>();
      failedBySet.set(setId, failed);
      if (!failed.has(key)) {
        failed.add(key);
        try {
          onFailure(setId, failed.size);
        } catch (listenerError) {
          // A broken listener must not replace the tile's own error, which the control handles.
          console.warn("[lidar] tile failure listener threw", listenerError);
        }
      }
      // The control still handles the failure: it gives the slot to the next tile.
      throw error;
    }
  };
}

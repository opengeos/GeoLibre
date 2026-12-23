/**
 * Choosing the point cloud of each STAC item when several results are loaded together.
 *
 * COPC and EPT clouds load together as one tile set layer; a plain LAS/LAZ file cannot stream by
 * viewport, so it loads as its own layer. This picks which asset of each item to stream and how.
 * Kept apart from the panel so it can be tested.
 */
import { assetFormat, type StacAsset, type StacItem } from "./stac-api";

/** Most clouds one action loads on their own: each streams separately, so this stays small. */
export const MAX_POINT_CLOUDS = 10;

/** Most tiles in one tile set: only those in view are opened, so this can be large. */
export const MAX_POINT_CLOUD_TILES = 500;

/** One item's cloud: the asset to stream. */
export interface ItemPointCloud {
  item: StacItem;
  key: string;
  asset: StacAsset;
}

/**
 * How well suited an asset is to streaming: 0 for COPC (range reads of a single file), 1 for an
 * Entwine Point Tile root, 2 for a plain LAS/LAZ file that has to be read whole.
 */
function streamingRank(asset: StacAsset): number {
  const type = (asset.type ?? "").toLowerCase();
  if (type.includes("copc") || /\.copc\.laz($|\?)/i.test(asset.href)) return 0;
  if (/\/ept\.json($|\?)/i.test(asset.href)) return 1;
  return 2;
}

/**
 * The point cloud asset of an item, preferring COPC over EPT over plain LAS/LAZ.
 *
 * @param item - A STAC item.
 * @returns The best cloud asset with its key, or undefined when the item has none the panel can load.
 */
export function pointCloudOf(item: StacItem): ItemPointCloud | undefined {
  let best: ItemPointCloud | undefined;
  for (const [key, asset] of Object.entries(item.assets ?? {})) {
    if (!asset?.href || assetFormat(asset) !== "pointcloud") continue;
    if (!best || streamingRank(asset) < streamingRank(best.asset)) best = { item, key, asset };
  }
  return best;
}

/**
 * The clouds a set of results would load, in the order given, and whether some were left out.
 *
 * @param items - The results, best first.
 * @param limit - Most clouds to take.
 * @returns The chosen clouds, and how many more there were beyond the limit.
 */
export function pointCloudsOf(
  items: readonly StacItem[],
  limit = MAX_POINT_CLOUDS,
): { clouds: ItemPointCloud[]; skipped: number } {
  const all = items.flatMap((item) => pointCloudOf(item) ?? []);
  return { clouds: all.slice(0, limit), skipped: Math.max(0, all.length - limit) };
}

/** Whether the LiDAR control can put a cloud in a tile set, going by its address. */
function isTileSource(href: string): boolean {
  return (
    /^(https?|s3):\/\//i.test(href) && (/\.copc\./i.test(href) || /\/ept\.json($|\?)/i.test(href))
  );
}

/** How a set of results loads. */
export interface PointCloudPlan {
  /** Clouds that load together as one tile set; none, or at least two. */
  tiles: (ItemPointCloud & { bbox: [number, number, number, number] })[];
  /** Clouds that load as layers of their own. */
  singles: ItemPointCloud[];
  /** Clouds left out by the limits. */
  skipped: number;
}

/**
 * Splits the clouds of a set of results into one tile set and the layers that stand alone.
 *
 * @param items - The results, best first.
 * @param bboxOf - An item's WGS84 box; a tile set needs one for every tile.
 * @param tileLimit - Most tiles in the set; saving a file lifts it, as nothing is opened.
 * @returns What to load.
 */
export function planPointClouds(
  items: readonly StacItem[],
  bboxOf: (item: StacItem) => [number, number, number, number] | null | undefined,
  tileLimit = MAX_POINT_CLOUD_TILES,
): PointCloudPlan {
  // `at` is the cloud's place in the results, so a lone tile goes back where it was.
  const tiles: (PointCloudPlan["tiles"][number] & { at: number })[] = [];
  let singles: (ItemPointCloud & { at: number })[] = [];
  items.forEach((item, at) => {
    const cloud = pointCloudOf(item);
    if (!cloud) return;
    const bbox = bboxOf(item);
    if (bbox && isTileSource(cloud.asset.href)) tiles.push({ ...cloud, bbox, at });
    else singles.push({ ...cloud, at });
  });
  // One tile is not a set.
  if (tiles.length < 2) {
    const lone = tiles.splice(0).map(({ bbox: _bbox, ...cloud }) => cloud);
    singles = [...lone, ...singles].sort((a, b) => a.at - b.at);
  }
  const bare = <T extends { at: number }>({ at: _at, ...rest }: T): Omit<T, "at"> => rest;
  return {
    tiles: tiles.slice(0, tileLimit).map(bare),
    singles: singles.slice(0, MAX_POINT_CLOUDS).map(bare),
    skipped: Math.max(0, tiles.length - tileLimit) + Math.max(0, singles.length - MAX_POINT_CLOUDS),
  };
}

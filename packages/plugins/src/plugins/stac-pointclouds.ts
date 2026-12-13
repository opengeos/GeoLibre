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
 * @returns What to load.
 */
export function planPointClouds(
  items: readonly StacItem[],
  bboxOf: (item: StacItem) => [number, number, number, number] | null | undefined,
): PointCloudPlan {
  const tiles: PointCloudPlan["tiles"] = [];
  let singles: ItemPointCloud[] = [];
  for (const item of items) {
    const cloud = pointCloudOf(item);
    if (!cloud) continue;
    const bbox = bboxOf(item);
    if (bbox && isTileSource(cloud.asset.href)) tiles.push({ ...cloud, bbox });
    else singles.push(cloud);
  }
  // One tile is not a set.
  if (tiles.length < 2) singles = [...tiles.splice(0), ...singles];
  return {
    tiles: tiles.slice(0, MAX_POINT_CLOUD_TILES),
    singles: singles.slice(0, MAX_POINT_CLOUDS),
    skipped:
      Math.max(0, tiles.length - MAX_POINT_CLOUD_TILES) +
      Math.max(0, singles.length - MAX_POINT_CLOUDS),
  };
}

/**
 * A virtual mosaic of search results: one asset of each, drawn as it is, as one raster layer.
 *
 * This is for tiled products such as orthoimagery and elevation models, whose files are neighbours
 * and need no band arithmetic. The raster control opens each file only while it is in view.
 */
import { isMosaicTileHref, type RasterMosaicManifest } from "./raster-mosaic-manifest";
import { assetFormat, type StacAsset, type StacItem } from "./stac-api";

/** Most tiles whose values are sampled to set a single-band mosaic's range. */
const MAX_SAMPLED_TILES = 16;
/** Largest image read for a sample; a file with no small overview is left out. */
const MAX_SAMPLE_PIXELS = 4_000_000;

/** Whether an asset can be a mosaic tile. */
function isTile(asset: StacAsset | undefined): asset is StacAsset {
  return !!asset && isMosaicTileHref(asset.href) && assetFormat(asset) === "cog";
}

/**
 * The asset keys that give at least two distinct files a mosaic can list.
 *
 * @param items - The results.
 * @param bboxOf - An item's WGS84 box; an item without one cannot be listed.
 * @param usable - Rules out assets the mosaic cannot read, such as ones needing a signed address.
 * @returns The keys, in the order first seen.
 */
export function virtualMosaicKeys(
  items: readonly StacItem[],
  bboxOf: (item: StacItem) => [number, number, number, number] | null | undefined,
  usable: (item: StacItem, asset: StacAsset) => boolean = () => true,
): string[] {
  const files = new Map<string, Set<string>>();
  for (const item of items) {
    if (!bboxOf(item)) continue;
    for (const [key, asset] of Object.entries(item.assets ?? {})) {
      if (!isTile(asset) || !usable(item, asset)) continue;
      const hrefs = files.get(key) ?? new Set<string>();
      hrefs.add(asset.href);
      files.set(key, hrefs);
    }
  }
  return [...files].filter(([, hrefs]) => hrefs.size > 1).map(([key]) => key);
}

/**
 * The tile list of one asset across the results.
 *
 * @param items - The results.
 * @param key - The asset to take from each.
 * @param bboxOf - An item's WGS84 box; an item without one is left out.
 * @param usable - As for {@link virtualMosaicKeys}.
 * @returns The list, one tile per distinct file.
 */
export function virtualMosaicManifest(
  items: readonly StacItem[],
  key: string,
  bboxOf: (item: StacItem) => [number, number, number, number] | null | undefined,
  usable: (item: StacItem, asset: StacAsset) => boolean = () => true,
): RasterMosaicManifest {
  const seen = new Set<string>();
  const features: RasterMosaicManifest["features"] = [];
  for (const item of items) {
    const asset = item.assets?.[key];
    const bbox = bboxOf(item);
    if (!bbox || !isTile(asset) || !usable(item, asset) || seen.has(asset.href)) continue;
    seen.add(asset.href);
    features.push({ type: "Feature", id: item.id, bbox, assets: { data: { href: asset.href } } });
  }
  return { type: "FeatureCollection", features };
}

/** How a mosaic is first drawn. The whole mosaic shares it, so tile edges do not step. */
export interface MosaicStyle {
  mode: "rgb" | "single";
  bands: number[];
  rescale: [number, number][];
  colormap?: string;
}

/**
 * The lowest and highest real values of a set of samples.
 *
 * @param samples - Arrays of cell values.
 * @param nodata - The value that marks an empty cell, if the files declare one.
 * @returns The range, or null when there is nothing to measure or every value is the same.
 */
export function valueRange(
  samples: Iterable<ArrayLike<number>>,
  nodata: number | null = null,
): [number, number] | null {
  let min = Infinity;
  let max = -Infinity;
  for (const values of samples) {
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (!Number.isFinite(value) || value === nodata) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  return max > min ? [min, max] : null;
}

/**
 * The lowest and highest of several ranges.
 *
 * @param ranges - Ranges, some of which may be missing.
 * @returns The range that holds them all, or null when none is given.
 */
export function joinRanges(ranges: readonly ([number, number] | null)[]): [number, number] | null {
  const given = ranges.filter((range): range is [number, number] => range !== null);
  if (!given.length) return null;
  return [Math.min(...given.map(([low]) => low)), Math.max(...given.map(([, high]) => high))];
}

/** Up to {@link MAX_SAMPLED_TILES} of the files, spread evenly through the list. */
function spread(hrefs: readonly string[]): string[] {
  const step = Math.max(1, hrefs.length / MAX_SAMPLED_TILES);
  const picked: string[] = [];
  for (let at = 0; at < hrefs.length; at += step) picked.push(hrefs[Math.floor(at)]);
  return picked;
}

/**
 * Chooses how to draw a mosaic from its files: 8-bit imagery at its full range, and a single band
 * of anything else (an elevation model) as a color ramp over the range of a sample of the tiles.
 *
 * @param manifest - The tile list.
 * @param signal - Cancels the reads.
 * @returns The style, or null to leave the raster control's own choice.
 */
export async function virtualMosaicStyle(
  manifest: RasterMosaicManifest,
  signal?: AbortSignal,
): Promise<MosaicStyle | null> {
  const { fromUrl } = await import("geotiff");
  const hrefs = manifest.features.map((feature) => feature.assets.data.href);
  try {
    const first = await (await fromUrl(hrefs[0], {}, signal)).getImage();
    const bands = first.getSamplesPerPixel();
    const eightBit = first.getBitsPerSample() === 8 && first.getSampleFormat() === 1;
    if (eightBit && bands >= 3) {
      return {
        mode: "rgb",
        bands: [1, 2, 3],
        rescale: [
          [0, 255],
          [0, 255],
          [0, 255],
        ],
      };
    }
    // An 8-bit single band may be a classified raster with its own color table.
    if (bands !== 1 || eightBit) return null;
    const ranges = await Promise.all(
      spread(hrefs).map(async (href) => {
        try {
          const tiff = await fromUrl(href, {}, signal);
          // Each file says for itself which value means no data.
          const nodata = (await tiff.getImage(0)).getGDALNoData();
          // The last image is the smallest overview.
          const image = await tiff.getImage((await tiff.getImageCount()) - 1);
          if (image.getWidth() * image.getHeight() > MAX_SAMPLE_PIXELS) return null;
          const [values] = (await image.readRasters({ samples: [0], signal })) as unknown as [
            ArrayLike<number>,
          ];
          return valueRange([values], nodata);
        } catch {
          return null;
        }
      }),
    );
    const range = joinRanges(ranges);
    return range ? { mode: "single", bands: [1], rescale: [range], colormap: "viridis" } : null;
  } catch {
    // The add itself reports a file that cannot be read.
    return null;
  }
}

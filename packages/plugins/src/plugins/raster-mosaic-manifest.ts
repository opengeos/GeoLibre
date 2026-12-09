/**
 * The tile list of a virtual mosaic: many COGs the raster control draws as one layer.
 *
 * The control reads such a list from a `.json` file holding a STAC item collection. A list built
 * from search results exists only in memory, so it is kept on the layer's metadata, where it is
 * saved with the project and turned back into a file on reopening. Pure: no DOM, no network.
 */

/** Metadata key a virtual mosaic layer keeps its tile list under. */
export const RASTER_MOSAIC_METADATA_KEY = "rasterMosaic";

/** One tile: where it is and the COG that holds it. */
export interface RasterMosaicFeature {
  type: "Feature";
  id: string;
  bbox: [number, number, number, number];
  assets: { data: { href: string } };
}

export interface RasterMosaicManifest {
  type: "FeatureCollection";
  features: RasterMosaicFeature[];
}

/** Whether a tile address may be listed: plain HTTP(S) only, as a project file is untrusted. */
export function isMosaicTileHref(href: unknown): href is string {
  return typeof href === "string" && /^https?:\/\//i.test(href);
}

function isFeature(value: unknown): value is RasterMosaicFeature {
  const feature = value as Partial<RasterMosaicFeature> | null | undefined;
  return (
    Array.isArray(feature?.bbox) &&
    feature.bbox.length === 4 &&
    feature.bbox.every(Number.isFinite) &&
    isMosaicTileHref(feature.assets?.data?.href)
  );
}

/**
 * Reads a layer's saved tile list.
 *
 * @param metadata - A layer's metadata, possibly from a project file.
 * @returns The list, or null when the layer has none or it is not usable.
 */
export function rasterMosaicOf(
  metadata: Record<string, unknown> | undefined,
): RasterMosaicManifest | null {
  const value = metadata?.[RASTER_MOSAIC_METADATA_KEY] as
    | Partial<RasterMosaicManifest>
    | null
    | undefined;
  if (value?.type !== "FeatureCollection" || !Array.isArray(value.features)) return null;
  if (!value.features.length || !value.features.every(isFeature)) return null;
  // Rebuilt, not passed through: the raster control reads other asset names before `data`, and
  // a project file could use one to name an address the checks above never saw.
  return {
    type: "FeatureCollection",
    features: value.features.map((feature) => ({
      type: "Feature",
      id: String(feature.id),
      bbox: [...feature.bbox] as RasterMosaicFeature["bbox"],
      assets: { data: { href: feature.assets.data.href } },
    })),
  };
}

/** The file the raster control opens a tile list from. Its `.json` name marks it as a mosaic. */
export function rasterMosaicFile(manifest: RasterMosaicManifest): File {
  return new File([JSON.stringify(manifest)], "mosaic.json", { type: "application/json" });
}

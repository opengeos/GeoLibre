import { type GeoLibreLayer, withoutProcessingOutputMetadata } from "@geolibre/core";
import {
  EMBEDDED_RASTER_KEY,
  limitEmbeddedProjectRasters,
  withoutEmbeddedProjectRaster,
} from "@geolibre/plugins/raster-layer-sync";

/** A local GeoTIFF encoded for one save, and the session URL it was read from. */
export interface EncodedRaster {
  bytesUrl: string;
  encoded: string;
}

/**
 * Attach newly encoded GeoTIFFs to the layers that still show the same source.
 * A tool output stops being marked as temporary, since the file now holds it.
 */
export function attachProjectRasters(
  layers: readonly GeoLibreLayer[],
  liveLayers: readonly GeoLibreLayer[],
  rasters: ReadonlyMap<string, EncodedRaster>,
): GeoLibreLayer[] {
  const live = new Map(liveLayers.map((layer) => [layer.id, layer]));
  return layers.map((layer) => {
    const raster = rasters.get(layer.id);
    if (
      !raster ||
      live.get(layer.id)?.metadata.localBytesUrl !== raster.bytesUrl ||
      layer.metadata[EMBEDDED_RASTER_KEY] === raster.encoded
    ) {
      return layer;
    }
    const metadata = withoutProcessingOutputMetadata(layer.metadata);
    return { ...layer, metadata: { ...metadata, [EMBEDDED_RASTER_KEY]: raster.encoded } };
  });
}

/**
 * Build the layers a project file is written with.
 *
 * @param layers - The layers about to be saved.
 * @param liveLayers - The store's current layers.
 * @param rasters - GeoTIFFs encoded for this save, by layer id.
 * @param withoutRasters - The user chose to leave raster data out. This also
 *   drops GeoTIFFs that an earlier save embedded.
 * @returns The layers, with embedded GeoTIFFs within the per-project budget.
 */
export function projectRasterLayersForSave(
  layers: readonly GeoLibreLayer[],
  liveLayers: readonly GeoLibreLayer[],
  rasters: ReadonlyMap<string, EncodedRaster>,
  withoutRasters = false,
): GeoLibreLayer[] {
  return withoutRasters
    ? layers.map(withoutEmbeddedProjectRaster)
    : limitEmbeddedProjectRasters(attachProjectRasters(layers, liveLayers, rasters));
}

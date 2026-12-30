import type { GeoLibreLayer } from "@geolibre/core";
import { isSelectorTimeBinding } from "@geolibre/plugins/temporal-layers";

/**
 * Whether this layer can have a pixel time series: the store mirror of a raster
 * Time Slider source, or a data cube (Zarr) stepped through its own time
 * dimension. Apart from `PixelTimeSeriesControl`, as the shell asks before
 * loading it.
 */
export function isPixelTimeSeriesLayer(layer: GeoLibreLayer): boolean {
  return (
    (layer.metadata.sourceKind === "time-slider" && layer.type === "raster") ||
    isSelectorTimeBinding(layer.metadata.timeBinding)
  );
}

import type { GeoLibreLayer } from "@geolibre/core";
import { isSelectorTimeBinding } from "@geolibre/plugins/temporal-layers";

/**
 * Whether this layer can have a pixel time series: the store mirror of a raster
 * Time Slider source, or a data cube (Zarr) stepped through its own time
 * dimension. The shell uses it to decide when to load `PixelTimeSeriesControl`,
 * and the control uses it for its own check.
 */
export function isPixelTimeSeriesLayer(layer: GeoLibreLayer): boolean {
  return (
    (layer.metadata.sourceKind === "time-slider" && layer.type === "raster") ||
    isSelectorTimeBinding(layer.metadata.timeBinding)
  );
}

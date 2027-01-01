/**
 * OGC standardized rendering scale denominator (0.28mm pixel) at MapLibre zoom 0,
 * where the world is one 512px tile. The well-known 559082264 belongs to the 256px
 * tile grid GeoServer and most tile services count levels in, whose level 1 is
 * MapLibre's zoom 0. Scale halves with each zoom level, so
 * `denominator = SCALE_AT_ZOOM_0 / 2**zoom`. Used to translate GeoLibre's zoom
 * window into SLD `Min`/`MaxScaleDenominator` and back.
 */
export const OGC_SCALE_DENOMINATOR_AT_ZOOM_0 = 279541132.014359;

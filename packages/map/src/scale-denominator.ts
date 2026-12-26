/**
 * OGC standardized rendering scale denominator at MapLibre/Web-Mercator zoom 0
 * (a 256px tile, 0.28mm pixel). Scale halves with each zoom level, so
 * `denominator = SCALE_AT_ZOOM_0 / 2**zoom`. Used to translate GeoLibre's zoom
 * window into SLD `Min`/`MaxScaleDenominator` and back. This is the value QGIS
 * and GeoServer use, so the exported scale bounds line up with those tools.
 */
export const OGC_SCALE_DENOMINATOR_AT_ZOOM_0 = 559082264.028717;

import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { buildMapboxStyle, type MapboxStyleExportResult } from "./mapbox-style-export";
import { GEO_LIBRE_FILL_PATTERN_METADATA } from "./query-style-fill-pattern";
import { geoLibreStyleSourceName } from "./query-style-source-name";
export { geoLibreStyleSourceName } from "./query-style-source-name";

/**
 * Build a compact GeoLibre query-param style. Unlike the general Mapbox export,
 * this document does not embed features: `?data=` supplies them. Every render
 * layer points at the data filename stem used by the ZIP style dispatcher.
 */
export function buildGeoLibreQueryStyle(
  layer: GeoLibreLayer,
  geojson: FeatureCollection,
): MapboxStyleExportResult {
  // The generic exporter cannot carry generated sprites. This format restores
  // the pattern from metadata instead, so only suppress that specific downgrade.
  const result = buildMapboxStyle(
    { ...layer, style: { ...layer.style, fillPattern: "none" } },
    geojson,
    { largeFeatureCount: Number.POSITIVE_INFINITY },
  );
  const sourceName = geoLibreStyleSourceName(layer);
  const oldSource = Object.keys(result.style.sources)[0];
  return {
    warnings: result.warnings,
    style: {
      ...result.style,
      name: `${layer.name} — GeoLibre URL style`,
      sources: {
        [sourceName]: {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        },
      },
      layers: result.style.layers.map((styleLayer) => ({
        ...styleLayer,
        ...("source" in styleLayer && styleLayer.source === oldSource
          ? { source: sourceName }
          : {}),
        ...(styleLayer.type === "fill"
          ? {
              metadata: {
                [GEO_LIBRE_FILL_PATTERN_METADATA]: {
                  version: 1,
                  fillPattern: layer.style.fillPattern ?? DEFAULT_LAYER_STYLE.fillPattern,
                  fillPatternColor:
                    layer.style.fillPatternColor ?? DEFAULT_LAYER_STYLE.fillPatternColor,
                  fillPatternSvg: layer.style.fillPatternSvg ?? DEFAULT_LAYER_STYLE.fillPatternSvg,
                },
              },
            }
          : {}),
      })),
    },
  };
}

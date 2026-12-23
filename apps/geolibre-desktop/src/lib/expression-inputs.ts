import {
  getLayerFieldNames,
  getLayerSampleFeatures,
  type ExpressionVariable,
  type GeoArrowBatch,
} from "@geolibre/core";
import { OGC_SCALE_DENOMINATOR_AT_ZOOM_0 } from "@geolibre/map";
import type { Feature, FeatureCollection } from "geojson";

/**
 * Shared inputs for the Expression Builder's entry points (Style panel,
 * Select by Expression, the Popup designer): the attribute field list for a
 * layer and the standard `@` variable set, extracted from StylePanel so every
 * expression dialog offers the same fields and variables, and the features
 * the Popup designer previews an expression on.
 */

function getMetadataFieldNames(metadata: Record<string, unknown>): string[] {
  const fieldValues = [
    metadata.fields,
    metadata.columns,
    metadata.properties,
    metadata.attributeFields,
  ];
  const names = new Set<string>();

  for (const value of fieldValues) {
    if (!Array.isArray(value)) continue;
    for (const field of value) {
      if (typeof field === "string") {
        names.add(field);
        continue;
      }
      if (field && typeof field === "object" && "name" in field && typeof field.name === "string") {
        names.add(field.name);
      }
    }
  }

  return Array.from(names);
}

export function getAttributePropertyNames(layer: {
  geojson?: {
    features?: Array<{
      properties?: Record<string, unknown> | null;
    }>;
  };
  datasetId?: string;
  geoarrow?: GeoArrowBatch;
  metadata: Record<string, unknown>;
}): string[] {
  const names = new Set<string>();

  if (layer.geojson?.features) {
    for (const feature of layer.geojson.features) {
      for (const key of Object.keys(feature.properties ?? {})) {
        names.add(key);
      }
    }
  } else if (layer.datasetId || layer.geoarrow) {
    for (const key of getLayerFieldNames({
      datasetId: layer.datasetId,
      geoarrow: layer.geoarrow,
    })) {
      names.add(key);
    }
  }

  for (const key of getMetadataFieldNames(layer.metadata)) {
    names.add(key);
  }

  return Array.from(names).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
  );
}

/**
 * How many leading features the Expression Builder is handed from a layer that
 * keeps its features out of the store.
 */
const PREVIEW_SAMPLE_SIZE = 500;

/**
 * The features an Expression Builder previews an expression against and reads
 * the value types for its field badges from.
 *
 * A layer with its features in the store hands them over as they are. A layer
 * that keeps them out of the store (a large import, held as a GeoArrow batch)
 * has no such list, and building one would copy the whole dataset to preview
 * one feature at a time, so the builder gets a leading sample of it instead.
 *
 * @param layer - The layer handles the features are read through.
 * @returns Every feature of a layer held in the store, else a leading sample.
 */
export function getExpressionPreviewFeatures(layer: {
  geojson?: FeatureCollection;
  datasetId?: string;
  geoarrow?: GeoArrowBatch;
}): Feature[] {
  return (
    layer.geojson?.features ??
    // A sampled feature may have no geometry. The builder evaluates such a
    // feature like any other; only the GeoJSON types rule it out.
    (getLayerSampleFeatures(layer, PREVIEW_SAMPLE_SIZE) as Feature[])
  );
}

/**
 * The standard `@` variable set every Expression Builder entry point offers,
 * with values snapshotted from the caller's current state. `centerLat` feeds
 * the `@map_scale` approximation (96 dpi Web Mercator at the map center).
 */
export function standardExpressionVariables(options: {
  projectName: string;
  layerName: string;
  featureCount: number;
  zoom: number;
  centerLat: number;
}): ExpressionVariable[] {
  const mapScaleDenominator = Math.round(
    (OGC_SCALE_DENOMINATOR_AT_ZOOM_0 / Math.pow(2, options.zoom)) *
      Math.cos((options.centerLat * Math.PI) / 180),
  );
  return [
    { token: "@project_name", value: options.projectName },
    { token: "@layer_name", value: options.layerName },
    { token: "@feature_count", value: options.featureCount },
    { token: "@map_zoom", value: Math.round(options.zoom * 100) / 100 },
    { token: "@map_scale", value: mapScaleDenominator },
  ];
}

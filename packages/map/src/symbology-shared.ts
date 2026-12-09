import {
  DEFAULT_LAYER_STYLE,
  isGeoArrowBatch,
  type GeoArrowBatch,
  type GeoArrowColumn,
  type LayerStyle,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { GEOMAN_SHAPE_PROPERTY, TEXT_MARKER_SHAPE } from "./label-style";

// Symbology decisions shared by MapLibre's layer-sync and the Mapbox compiler.
// Kept free of any renderer import so the Mapbox bundle never pulls in
// maplibre-gl.

/**
 * Return the first zoom where a zoom-stepped extrusion becomes non-flat.
 * A zero-height fill-extrusion is still triangulated as 3D geometry by
 * MapLibre and can produce large tile-boundary shards on the globe. Callers
 * use this cutoff to render an ordinary fill below it instead.
 */
export function flatExtrusionCutoff(style: LayerStyle): number | null {
  if (!style.extrusionAdvancedStyleEnabled || !style.extrusionHeightExpression) return null;
  try {
    const expression: unknown = JSON.parse(style.extrusionHeightExpression);
    if (
      Array.isArray(expression) &&
      expression[0] === "step" &&
      Array.isArray(expression[1]) &&
      expression[1][0] === "zoom" &&
      expression[2] === 0 &&
      typeof expression[3] === "number" &&
      Number.isFinite(expression[3])
    ) {
      return Math.min(
        DEFAULT_LAYER_STYLE.maxZoom,
        Math.max(DEFAULT_LAYER_STYLE.minZoom, expression[3]),
      );
    }
  } catch {
    // Invalid expressions are handled by the existing style-expression path.
  }
  return null;
}

// syncs can fire rapidly (e.g. dragging an opacity slider), and this is an O(n)
// scan that the tiled path now runs against 50k+ feature collections. Memoize by
// collection reference — the store replaces the object on every mutation.
const textMarkerCache = new WeakMap<FeatureCollection | GeoArrowBatch, boolean>();

function columnContainsString(column: GeoArrowColumn, target: string): boolean {
  switch (column.kind) {
    case "dict-string": {
      const code = column.dictionary.indexOf(target);
      if (code === -1) return false;
      const { codes, nulls } = column;
      for (let i = 0; i < codes.length; i++) {
        if (codes[i] !== code) continue;
        if (!nulls || (nulls[i >> 3] & (1 << (i & 7))) !== 0) return true;
      }
      return false;
    }
    case "string":
    case "json":
      return column.values.includes(target);
    default:
      return false;
  }
}

// Keep this predicate aligned with textMarkerFilter: any text-marker-shaped
// point routes to the symbol layer, even with empty text, so features are
// never excluded from the circle layer without a matching symbol entry.
export function hasTextMarkerFeatures(
  collection: FeatureCollection | GeoArrowBatch | undefined,
): boolean {
  if (!collection) return false;
  const cached = textMarkerCache.get(collection);
  if (cached !== undefined) return cached;
  const result = isGeoArrowBatch(collection)
    ? computeGeoArrowHasTextMarkerFeatures(collection)
    : computeHasTextMarkerFeatures(collection);
  textMarkerCache.set(collection, result);
  return result;
}

function computeGeoArrowHasTextMarkerFeatures(batch: GeoArrowBatch): boolean {
  if (batch.geometryType !== "Point" && batch.geometryType !== "MultiPoint") {
    return false;
  }
  if (batch.columns) {
    const { names, columns } = batch.columns;
    for (let i = 0; i < names.length; i++) {
      if (names[i] !== GEOMAN_SHAPE_PROPERTY && names[i] !== "shape") continue;
      if (columnContainsString(columns[i], TEXT_MARKER_SHAPE)) return true;
    }
    return false;
  }
  if (batch.properties) {
    return batch.properties.some(
      (properties) =>
        properties != null &&
        (properties[GEOMAN_SHAPE_PROPERTY] === TEXT_MARKER_SHAPE ||
          properties.shape === TEXT_MARKER_SHAPE),
    );
  }
  return false;
}

function computeHasTextMarkerFeatures(collection: FeatureCollection): boolean {
  return collection.features.some((feature) => {
    if (feature.geometry?.type !== "Point" && feature.geometry?.type !== "MultiPoint") {
      return false;
    }
    const properties = feature.properties;
    if (!properties) return false;
    return (
      properties[GEOMAN_SHAPE_PROPERTY] === TEXT_MARKER_SHAPE ||
      properties.shape === TEXT_MARKER_SHAPE
    );
  });
}

import { isDuckDBQueryLayer, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { getDuckDBLayerRows } from "@geolibre/plugins/maplibre-duckdb";
import { useMemo } from "react";
import { coerceNumericStringRows, type ChartRow } from "../lib/attribute-charts";
import {
  computeGeometryBBox,
  resolveFeatureHighlightId,
  type SpatialChartRow,
} from "../lib/dashboard-brush";

export interface LayerChartData {
  /** Attribute rows for charting, with optional featureId and 2D bbox for extent filtering. */
  rows: SpatialChartRow[];
  /** Distinct property keys discovered across the rows, in first-seen order. */
  columns: string[];
  /** The layer's display name (empty when the layer is missing). */
  layerName: string;
  /** True when the layer exists and exposes attribute rows we can chart. */
  hasData: boolean;
}

const EMPTY: LayerChartData = {
  rows: [],
  columns: [],
  layerName: "",
  hasData: false,
};

/**
 * Whether a layer exposes the attribute rows a chart widget needs: a
 * GeoJSON-backed vector layer or a DuckDB query layer. Tile/service/raster
 * layers have no per-feature attributes to chart.
 */
export function isChartableLayer(layer: GeoLibreLayer | null | undefined): boolean {
  return Boolean(layer && (isDuckDBQueryLayer(layer) || layer.geojson));
}

export function buildLayerChartData(layer: GeoLibreLayer | null): LayerChartData {
  if (!layer) return EMPTY;
  // Mirror the attribute table's two row sources: DuckDB query layers fetch
  // their rows from the plugin's cache, every other vector layer reads its
  // features straight off `layer.geojson`.
  const duckDb = isDuckDBQueryLayer(layer);
  const duckRows = duckDb ? getDuckDBLayerRows(layer.id) : null;
  const rawFeatures = duckDb ? null : (layer.geojson?.features ?? []);
  const sourceRows: ChartRow[] = duckRows
    ? duckRows.map((row) => ({ properties: row.properties }))
    : rawFeatures!.map((feature) => ({
        properties: (feature.properties ?? {}) as Record<string, unknown>,
      }));
  const coerced = coerceNumericStringRows(sourceRows);
  const rows: SpatialChartRow[] = rawFeatures
    ? coerced.map((row, index) => ({
        properties: row.properties,
        featureId: resolveFeatureHighlightId(rawFeatures[index], index),
        bbox: computeGeometryBBox(rawFeatures[index]?.geometry),
      }))
    : coerced.map((row, index) => {
        const duckRow = duckRows?.[index] as
          | {
              id?: string | number;
              bbox?: readonly [number, number, number, number] | null;
              geometry?: import("geojson").Geometry | null;
            }
          | undefined;
        return {
          properties: row.properties,
          featureId:
            duckRow?.id !== undefined && duckRow?.id !== null ? String(duckRow.id) : String(index),
          bbox: duckRow?.bbox ?? computeGeometryBBox(duckRow?.geometry),
        };
      });

  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row.properties)) keys.add(key);
  }

  return {
    rows,
    columns: Array.from(keys),
    layerName: layer.name,
    // Require actual rows, not just a chartable layer type: a DuckDB layer whose
    // query cache is still empty has no rows yet, and the widget should show its
    // own "no data" fallback rather than an empty chart.
    hasData: isChartableLayer(layer) && rows.length > 0,
  };
}

/**
 * Resolve a layer id to the rows, columns, and name a chart widget uses.
 * Recomputes when the layer record changes (e.g. attribute edits replace
 * `layer.geojson`). DuckDB query rows come from the plugin cache and are read
 * once per layer-identity change, matching the attribute table's behavior.
 *
 * @param layerId The layer to chart, or null for an empty result.
 * @returns The layer's chart data, or an empty result when it is missing or has
 *   no chartable attributes.
 */
export function useLayerChartData(layerId: string | null): LayerChartData {
  const layer = useAppStore((s) =>
    layerId ? (s.layers.find((l) => l.id === layerId) ?? null) : null,
  );
  return useMemo(() => buildLayerChartData(layer), [layer]);
}

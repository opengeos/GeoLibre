import { isDuckDBQueryLayer, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { getDuckDBLayerRows } from "@geolibre/plugins/maplibre-duckdb";
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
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

interface ChartableLayerDataSource {
  id: string;
  geojson: GeoLibreLayer["geojson"];
  isDuckDb: boolean;
}

interface LayerChartRows {
  rows: SpatialChartRow[];
  columns: string[];
  hasData: boolean;
}

const EMPTY_ROWS: LayerChartRows = {
  rows: [],
  columns: [],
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

function buildLayerChartRows(source: ChartableLayerDataSource | null): LayerChartRows {
  if (!source) return EMPTY_ROWS;
  // Mirror the attribute table's two row sources: DuckDB query layers fetch
  // their rows from the plugin's cache, every other vector layer reads its
  // features straight off `layer.geojson`.
  const duckRows = source.isDuckDb ? getDuckDBLayerRows(source.id) : null;
  const rawFeatures = source.isDuckDb ? null : (source.geojson?.features ?? []);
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
        const duckRow = duckRows?.[index];
        return {
          properties: row.properties,
          featureId: duckRow?.featureId ?? String(index),
        };
      });

  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row.properties)) keys.add(key);
  }

  return {
    rows,
    columns: Array.from(keys),
    // Require actual rows, not just a chartable layer type: a DuckDB layer whose
    // query cache is still empty has no rows yet, and the widget should show its
    // own "no data" fallback rather than an empty chart.
    hasData: Boolean((source.isDuckDb || source.geojson) && rows.length > 0),
  };
}

export function buildLayerChartData(layer: GeoLibreLayer | null): LayerChartData {
  if (!layer) return EMPTY;
  const rowData = buildLayerChartRows({
    id: layer.id,
    geojson: layer.geojson,
    isDuckDb: isDuckDBQueryLayer(layer),
  });
  return {
    ...rowData,
    layerName: layer.name,
  };
}

/**
 * Resolve a layer id to the rows, columns, and name a chart widget uses.
 * Subscribes only to data-relevant layer fields so changes to style, opacity,
 * visibility, or order do not re-render callers or rebuild chart rows. Name
 * changes stay reactive without rebuilding `rows` or `columns`. DuckDB query
 * rows come from the plugin cache and are read once per layer-identity change,
 * matching the attribute table's behavior.
 *
 * @param layerId The layer to chart, or null for an empty result.
 * @returns The layer's chart data, or an empty result when it is missing or has
 *   no chartable attributes.
 */
export function useLayerChartData(layerId: string | null): LayerChartData {
  const layerSlice = useAppStore(
    useShallow((s) => {
      if (!layerId) return null;
      const found = s.layers.find((l) => l.id === layerId);
      if (!found) return null;
      return {
        id: found.id,
        name: found.name,
        geojson: found.geojson,
        isDuckDb: isDuckDBQueryLayer(found),
      };
    }),
  );

  const id = layerSlice?.id;
  const geojson = layerSlice?.geojson;
  const isDuckDb = layerSlice?.isDuckDb ?? false;
  const layerName = layerSlice?.name ?? "";

  // DuckDB query layers store rows in the plugin cache and signal in-place
  // edits or query refreshes via `geolibre:duckdb-layer-updated` rather than
  // replacing `layer.geojson`. Advance a local revision only for data updates
  // targeting this layer so style-only updates still skip row rebuilds.
  const [duckDbRevision, setDuckDbRevision] = useState(0);
  useEffect(() => {
    if (!isDuckDb || id === undefined || typeof window === "undefined") return;
    const onDuckDbUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ layerId?: string }>).detail;
      if (!detail?.layerId || detail.layerId === id) {
        setDuckDbRevision((rev) => rev + 1);
      }
    };
    window.addEventListener("geolibre:duckdb-layer-updated", onDuckDbUpdated);
    return () => {
      window.removeEventListener("geolibre:duckdb-layer-updated", onDuckDbUpdated);
    };
  }, [id, isDuckDb]);

  const rowData = useMemo(() => {
    if (id === undefined) return EMPTY_ROWS;
    // `duckDbRevision` invalidates the memo when the DuckDB row cache mutates.
    void duckDbRevision;
    return buildLayerChartRows({ id, geojson, isDuckDb });
  }, [id, geojson, isDuckDb, duckDbRevision]);

  return useMemo(() => {
    if (id === undefined) return EMPTY;
    return {
      ...rowData,
      layerName,
    };
  }, [id, rowData, layerName]);
}

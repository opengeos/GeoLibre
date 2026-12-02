import { shouldZoomToNewLayers, useAppStore } from "@geolibre/core";
import type { RefObject } from "react";
import type { MapEngine } from "@geolibre/map";
import { abortReason, untilAborted } from "./abortable";
import { createBaseLayer } from "../components/layout/add-data/helpers";
import {
  DEFAULT_ICEBERG_ROW_LIMIT,
  clampIcebergRowLimit,
  icebergLayerMetadata,
  icebergNameFromLocation,
  type IcebergLayerConfig,
} from "./iceberg";

/** Options for the plugin `addIcebergLayer` method. */
export interface PluginIcebergLayerOptions {
  name?: string;
  rowLimit?: number;
  zoomTo?: boolean;
  signal?: AbortSignal;
}

/**
 * Add an Iceberg table, addressed by its metadata JSON URL, as a GeoJSON snapshot layer through
 * the same loader and layer shape as Add Data → Iceberg (table mode), so it reloads, saves and
 * restores like one the user added.
 *
 * @returns The new layer's id.
 * @throws When the URL is not http(s), or the table cannot be read or has no geometry column.
 */
export async function addPluginIcebergLayer(
  mapControllerRef: RefObject<MapEngine | null> | undefined,
  url: string,
  options: PluginIcebergLayerOptions = {}
): Promise<string> {
  const location = typeof url === "string" ? url.trim() : "";
  if (!/^https?:\/\//i.test(location)) {
    throw new Error(
      "addIcebergLayer: the table location must be an http(s) URL."
    );
  }
  // Nothing to load for a caller that has already given up.
  if (options.signal?.aborted) throw abortReason(options.signal);
  const tableName = icebergNameFromLocation(location);
  const config: IcebergLayerConfig = {
    mode: "table",
    location,
    table: { name: tableName },
    rowLimit: clampIcebergRowLimit(
      options.rowLimit ?? DEFAULT_ICEBERG_ROW_LIMIT
    ),
  };
  // DuckDB-WASM stays out of the initial chunk until a table is actually added.
  const { loadIcebergTable } = await import("./iceberg-loader");
  // The load cannot be interrupted, so it is raced: an aborted caller settles at once, and a
  // load that finishes afterwards is dropped below instead of adding a layer nobody waits for.
  const result = await untilAborted(loadIcebergTable(config), options.signal);
  if (options.signal?.aborted) throw abortReason(options.signal);
  const layer = {
    ...createBaseLayer(
      options.name?.trim() || tableName,
      "geojson",
      { type: "geojson", service: "iceberg" },
      {
        ...icebergLayerMetadata(config),
        featureCount: result.featureCount,
        icebergTotalRows: result.totalRows,
        icebergTruncated: result.truncated,
      },
      { geojson: result.geojson }
    ),
    geojson: result.geojson,
  };
  useAppStore.getState().addLayer(layer);
  if ((options.zoomTo ?? true) && shouldZoomToNewLayers()) {
    mapControllerRef?.current?.fitLayer(layer);
  }
  return layer.id;
}

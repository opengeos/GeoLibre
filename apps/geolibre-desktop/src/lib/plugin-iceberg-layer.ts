import { shouldZoomToNewLayers, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { GeoLibreIcebergLayerOptions } from "@geolibre/plugins";
import type { RefObject } from "react";
import { createIcebergGeoJsonLayer } from "../components/layout/add-data/helpers";
import { abortReason, untilAborted } from "./abortable";
import {
  DEFAULT_ICEBERG_ROW_LIMIT,
  clampIcebergRowLimit,
  icebergNameFromLocation,
  normalizeIcebergLocation,
  type IcebergLayerConfig,
} from "./iceberg";
import type { IcebergLoadResult } from "./iceberg-loader";

/** The Iceberg reader, injected so tests can run without DuckDB-WASM. */
export interface IcebergLayerHost {
  loadIcebergTable: (config: IcebergLayerConfig) => Promise<IcebergLoadResult>;
}

/** DuckDB-WASM stays out of the initial chunk until a table is actually added. */
const loadDefaultHost = (): Promise<IcebergLayerHost> => import("./iceberg-loader");

/**
 * Add an Iceberg table, addressed by its metadata JSON URL, as a GeoJSON snapshot layer through
 * the same loader and layer shape as Add Data → Iceberg (table mode), so it reloads, saves and
 * restores like one the user added.
 *
 * @param mapControllerRef The primary map engine, used to fit the new layer.
 * @param url The table's metadata JSON, an http(s) URL.
 * @param options Layer name, row limit, whether to zoom, and an abort signal.
 * @param loadHost Supplies the Iceberg reader; tests pass a fake.
 * @returns The new layer's id.
 * @throws When the URL is not http(s), the signal aborts, or the table cannot be read or has no
 *   geometry column.
 */
export async function addPluginIcebergLayer(
  mapControllerRef: RefObject<MapEngine | null> | undefined,
  url: string,
  options: GeoLibreIcebergLayerOptions | null = {},
  loadHost: () => Promise<IcebergLayerHost> = loadDefaultHost,
): Promise<string> {
  // A JS plugin is not held to the types: treat a null `options` as none, and reject a non-string
  // name with a message that says which option is wrong instead of a TypeError from `.trim()`.
  options ??= {};
  if (options.name !== undefined && typeof options.name !== "string") {
    throw new Error("addIcebergLayer: options.name must be a string.");
  }
  const location = normalizeIcebergLocation(typeof url === "string" ? url : "");
  if (!/^https?:\/\//i.test(location)) {
    throw new Error("addIcebergLayer: the table location must be an http(s) URL.");
  }
  // Nothing to load for a caller that has already given up.
  if (options.signal?.aborted) throw abortReason(options.signal);
  const tableName = icebergNameFromLocation(location);
  const config: IcebergLayerConfig = {
    mode: "table",
    location,
    table: { name: tableName },
    rowLimit: clampIcebergRowLimit(options.rowLimit ?? DEFAULT_ICEBERG_ROW_LIMIT),
  };
  const { loadIcebergTable } = await loadHost();
  // The first call waits on a lazy import, long enough for the caller to give up. Starting the
  // scan anyway would run it to completion in the background and hold up the serialized queue.
  if (options.signal?.aborted) throw abortReason(options.signal);
  // The load cannot be interrupted, so it is raced: an aborted caller settles at once, and a
  // load that finishes afterwards is dropped below instead of adding a layer nobody waits for.
  const result = await untilAborted(loadIcebergTable(config), options.signal);
  if (options.signal?.aborted) throw abortReason(options.signal);
  const layer = createIcebergGeoJsonLayer(options.name?.trim() || tableName, config, result);
  useAppStore.getState().addLayer(layer);
  // An explicit `zoomTo` wins over the project preference; the preference only fills the gap.
  if (options.zoomTo ?? shouldZoomToNewLayers()) {
    mapControllerRef?.current?.fitLayer(layer);
  }
  return layer.id;
}

import { isArcGISWritableLayer } from "@geolibre/plugins/arcgis-layer";
import type { ParseKeys, TFunction } from "i18next";
import {
  NETCDF_IMAGE_SOURCE_KIND,
  parseCrsTransformMetadata,
  redactConfigurationCredentials,
  validateLayerRefreshIntervalSeconds,
  type CrsTransformMetadataRecord,
} from "@geolibre/core";
import type { GeoLibreLayer } from "@geolibre/core";
import { rasterExportUrl } from "../../../lib/raster-export";
import type { RasterInfo } from "../../../lib/raster-info";
import { IS_MAS_BUILD } from "../../../lib/build-flags";
import { isTauri } from "../../../lib/is-tauri";
import { isDesktopRuntime } from "../../../lib/is-mobile";
import { isGeojsonSourcePath } from "../../../lib/file-io/paths";
import { getNetcdfLayerState } from "../../../lib/netcdf-image-symbology";
import { DATA_SOURCE_CATALOG, type DataSourceCatalogEntry } from "../../../lib/ui-profile";
import type { AddDataKind } from "../../layout/add-data/types";
import { KIND_I18N_KEY } from "../../layout/add-data/constants";

export const BACKGROUND_SELECTION_ID = "__geolibre-background__";

export const REFRESH_INTERVAL_OPTIONS: ReadonlyArray<{
  labelKey: ParseKeys;
  intervalMs: number;
}> = [
  { labelKey: "layers.refreshIntervals.off", intervalMs: 0 },
  { labelKey: "layers.refreshIntervals.s15", intervalMs: 15_000 },
  { labelKey: "layers.refreshIntervals.s30", intervalMs: 30_000 },
  { labelKey: "layers.refreshIntervals.m1", intervalMs: 60_000 },
  { labelKey: "layers.refreshIntervals.m5", intervalMs: 5 * 60_000 },
  { labelKey: "layers.refreshIntervals.m15", intervalMs: 15 * 60_000 },
];
export const CUSTOM_REFRESH_INTERVAL_VALUE = "custom";
export const REFRESH_STATUS_DURATION_MS = 4_000;
/** How often the durable "Last synced …" labels are recomputed. */
export const SYNC_CLOCK_TICK_MS = 60_000;

/**
 * The Add Data sources a group's "Add data to group" submenu can offer, in Add
 * Data menu order. `openAddData` scopes the layers a source creates to a group,
 * so only the sources the Add Data *dialog* owns qualify — `KIND_I18N_KEY` is
 * keyed by `AddDataKind`, so membership in it is that test. The rest of the
 * catalog (vector/raster file pickers, STAC, …) has no group-scoped open.
 * PMTiles, raster, and Zarr also use the dialog when ArcGIS is the primary renderer.
 */
export const ADD_DATA_DIALOG_SOURCES = DATA_SOURCE_CATALOG.filter(
  (entry): entry is DataSourceCatalogEntry & { id: AddDataKind } =>
    entry.id in KIND_I18N_KEY ||
    entry.id === "pmtiles" ||
    entry.id === "raster" ||
    entry.id === "zarr",
);

export type LayerRefreshStatus = {
  type: "refreshing" | "success" | "info" | "error" | "warning";
  message: string;
};

export type LayerRefreshTimer = {
  generation: number;
  intervalMs: number;
  timer: number;
};

/**
 * The short type tag shown at the end of a layer row.
 *
 * @param layer - The layer the row draws.
 * @param t - The translation function.
 * @returns The label, e.g. "vector" or "cog".
 */
export function layerTypeLabel(layer: GeoLibreLayer, t: TFunction): string {
  if (layer.metadata?.sourceKind === "maplibre-basemap-control") {
    return t("layers.typeBasemap");
  }
  if (layer.type === "geojson" || layer.type === "vector-tiles") {
    return "vector";
  }
  return layer.type;
}

function sourceUrlsFromLayer(layer: GeoLibreLayer): string[] {
  if (layer.type !== "video" || !Array.isArray(layer.source.urls)) {
    return [];
  }
  return layer.source.urls.filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
}

// Source formats whose in-place write-back the sidecar supports today. Kept in
// sync with the backend gate in `app/vector.py` (_WRITABLE_EXTENSIONS).
const WRITEBACK_EXTENSIONS = ["gpkg", "geojson", "json", "shp", "fgb", "parquet", "geoparquet"];

/**
 * Whether the layer is an editable SQL Server table with a usable primary key
 * (loaded via Add Data > SQL Server). The sidecar diffs features against the
 * table by that key on save.
 */
export function isMssqlEditableLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    layer.metadata.sourceKind === "mssql-table" &&
    typeof layer.metadata.mssqlTable === "string" &&
    typeof layer.metadata.mssqlPrimaryKey === "string" &&
    typeof layer.metadata.mssqlConnectionId === "string"
  );
}

/**
 * Whether the layer is an editable PostGIS table with a usable primary key
 * (loaded via Add Data > PostgreSQL in editable mode). The sidecar diffs the
 * features against the source table by that key on save.
 */
export function isPostgisEditableLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    layer.metadata.sourceKind === "postgis-table" &&
    typeof layer.metadata.postgisTable === "string" &&
    typeof layer.metadata.postgisPrimaryKey === "string"
  );
}

/**
 * Whether a layer's features were converted from a file in another format, so
 * writing them to its `sourcePath` would destroy that file: a CityJSON model is
 * a `.json` file that is not GeoJSON.
 */
export function isConvertedFromSource(layer: GeoLibreLayer): boolean {
  return layer.metadata.sourceKind === "cityjson";
}

/**
 * Whether the layer's edits can be committed back to its source: a
 * native GeoJSON file, a desktop-sidecar source, or an ArcGIS feature service.
 * GeoJSON writes use Rust and work in the native mobile apps too. Other local
 * formats and database tables need the desktop Python sidecar.
 * This answers only "is there a writable source": the layer's capabilities are
 * applied by the caller (`canWriteBack`), so a layer that allows creates or
 * deletes but not updates still offers the save.
 */
export function canWriteEditsToSource(layer: GeoLibreLayer): boolean {
  if (isConvertedFromSource(layer)) return false;
  if (isArcGISWritableLayer(layer)) return true;
  if (!isTauri() || layer.type !== "geojson") return false;
  // Retain the Mac App Store build's existing export-only local-source policy.
  if (IS_MAS_BUILD) return false;
  if (isPostgisEditableLayer(layer) || isMssqlEditableLayer(layer)) return isDesktopRuntime();
  const path = typeof layer.sourcePath === "string" ? layer.sourcePath.trim() : "";
  if (!path) return false;
  const ext = path.split(".").pop()?.toLowerCase();
  if (ext === "geojson" || ext === "json") return isGeojsonSourcePath(path);
  return isDesktopRuntime() && Boolean(ext && WRITEBACK_EXTENSIONS.includes(ext));
}

/**
 * Async state of the GeoTIFF header read that backs the raster section of the
 * metadata dialog. `layerId` scopes the state to the layer it was read for:
 * the dialog re-renders for a newly opened layer before the effect below can
 * restart the read, so without it the previous layer's header would show for a
 * frame under the new layer's name.
 */
export type RasterInfoState = { layerId: string } & (
  | { status: "loading" }
  | { status: "ready"; info: RasterInfo }
  | { status: "error" }
);

export interface ViewshedTerrainMetadata {
  elevationSourceIdentifier: string | null;
  elevationSourceUrlTemplate: string | null;
  terrainZoom: number | null;
  terrainTiles: { loaded: number; requested: number } | null;
  samplingResolutionMeters: { x: number; y: number } | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Format a terrain cell size without hiding useful sub-metre precision. */
export function formatViewshedResolutionMeters(
  value: number,
  locales?: Intl.LocalesArgument,
): string {
  return new Intl.NumberFormat(locales, { maximumSignificantDigits: 4 }).format(value);
}

/**
 * Read terrain provenance from a viewshed layer, retaining missing values so
 * the metadata dialog can label older saved results explicitly.
 *
 * @param layer - The layer whose metadata is shown.
 * @returns Terrain provenance for a viewshed, or null for another layer kind.
 */
export function viewshedTerrainMetadata(layer: GeoLibreLayer): ViewshedTerrainMetadata | null {
  const hasViewshedRecord =
    typeof layer.metadata.viewshed === "object" &&
    layer.metadata.viewshed !== null &&
    !Array.isArray(layer.metadata.viewshed);
  if (layer.metadata.sourceKind !== "viewshed" && !hasViewshedRecord) return null;
  const viewshed = asRecord(layer.metadata.viewshed);
  const source = asRecord(viewshed.elevationSource);
  const identifier = source.identifier;
  const urlTemplate = source.urlTemplate;
  const rawZoom = viewshed.terrainZoom;
  const tiles = asRecord(viewshed.terrainTiles);
  const loaded = tiles.loaded;
  const requested = tiles.requested;
  const resolution = asRecord(viewshed.samplingResolutionMeters);
  const x = resolution.x;
  const y = resolution.y;
  return {
    elevationSourceIdentifier:
      typeof identifier === "string" && identifier.trim() ? identifier : null,
    elevationSourceUrlTemplate:
      typeof urlTemplate === "string" && urlTemplate.trim()
        ? redactConfigurationCredentials(urlTemplate)
        : null,
    terrainZoom:
      typeof rawZoom === "number" && Number.isInteger(rawZoom) && rawZoom >= 0 ? rawZoom : null,
    terrainTiles:
      typeof loaded === "number" &&
      Number.isSafeInteger(loaded) &&
      loaded >= 0 &&
      typeof requested === "number" &&
      Number.isSafeInteger(requested) &&
      requested > 0 &&
      loaded <= requested
        ? { loaded, requested }
        : null,
    samplingResolutionMeters:
      typeof x === "number" &&
      Number.isFinite(x) &&
      x > 0 &&
      typeof y === "number" &&
      Number.isFinite(y) &&
      y > 0
        ? { x, y }
        : null,
  };
}

/**
 * Read CRS transformation operation details recorded when the layer was placed
 * (issue #4169), or null when no transformation metadata is present.
 *
 * @param layer - The layer whose metadata is shown.
 * @returns Parsed CRS transform details, or null.
 */
export function crsTransformMetadata(layer: GeoLibreLayer): CrsTransformMetadataRecord | null {
  return parseCrsTransformMetadata(layer.metadata);
}

/**
 * Whether a layer's metadata can be enriched with GeoTIFF header facts: a
 * raster layer whose bytes are reachable as a single file (a remote COG or a
 * retained local-bytes blob). Tile-template rasters have no such file.
 *
 * @param layer - The layer whose metadata dialog is open.
 * @returns A fetchable GeoTIFF URL, or null.
 */
export function rasterInfoUrl(layer: GeoLibreLayer): string | null {
  if (layer.type !== "cog" && layer.type !== "raster") return null;
  return rasterExportUrl(layer);
}

/**
 * Builds the JSON payload shown in the layer metadata dialog. Raster header
 * facts (CRS, pixel size, storage) lead when they have been read, since the
 * store metadata below them only knows the WGS84 bounds and band count.
 *
 * @param layer - The layer whose metadata is shown.
 * @param rasterInfo - GeoTIFF header facts, when read for this layer.
 * @returns The payload to serialize into the dialog.
 */
export function layerMetadataPayload(
  layer: GeoLibreLayer,
  rasterInfo?: RasterInfo | null,
): Record<string, unknown> {
  // The dialog offers Copy, so the payload is what a user pastes into an email
  // or a report: scrub credentials the way a saved project does (#2855). Each
  // part is scrubbed on its own, as the project pass does, so a `type` in the
  // metadata that reads as GeoJSON cannot make the whole payload skip redaction.
  const source = redactConfigurationCredentials(layerSourceSummary(layer));
  const sourceUrls = redactConfigurationCredentials(sourceUrlsFromLayer(layer));
  return {
    ...(rasterInfo ? { raster: rasterInfo } : {}),
    ...redactLayerMetadata(layer.metadata),
    layerName: layer.name,
    layerType: layer.type,
    ...(source ? { source } : {}),
    ...(sourceUrls.length > 0
      ? {
          sourceUrl: sourceUrls[0],
          ...(sourceUrls[1] ? { fallbackSourceUrl: sourceUrls[1] } : {}),
        }
      : {}),
    sourcePath: redactConfigurationCredentials(layer.sourcePath),
  };
}

/**
 * Scrub a layer's metadata for the Metadata dialog. The redaction pass copies a
 * GeoJSON-shaped object verbatim, and it recognizes one by a `type` of
 * `Feature`/`FeatureCollection`, so the top-level `type` is set aside first:
 * otherwise a metadata record that happens to carry such a `type` would skip
 * redaction entirely. Nested collections (`embeddedGeoJSON`) still copy as is.
 *
 * @param metadata - The layer's metadata.
 * @returns A redacted copy.
 */
function redactLayerMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const { type, ...rest } = metadata ?? {};
  return {
    ...(type !== undefined ? { type: redactConfigurationCredentials(type) } : {}),
    ...redactConfigurationCredentials(rest),
  };
}

/**
 * Layer types whose `source` describes a remote service or tile archive (the
 * service address and request fields), so the Metadata dialog shows it.
 * GeoJSON-like layers are left out: their source is the data itself, or the
 * `sourcePath` the payload already reports.
 */
const SOURCE_SUMMARY_LAYER_TYPES: ReadonlySet<GeoLibreLayer["type"]> = new Set([
  "wms",
  "wmts",
  "xyz",
  "vector-tiles",
  "arcgis",
  "pmtiles",
  "mbtiles",
  "raster",
  "cog",
  "zarr",
  "3d-tiles",
  "gaussian-splat",
  "lidar",
  "flatgeobuf",
  "geoparquet",
]);

/**
 * Source keys that may carry data rather than a description of where the data
 * lives: inlined payloads that would bury the service fields in the dialog.
 * An HTTP(S) URL under one of them is a reference and is kept; anything else
 * (an object, or inline text such as a stringified collection) is omitted.
 */
const SOURCE_SUMMARY_DATA_KEYS = new Set(["data", "geojson"]);

/** Source keys never shown: `kerchunkRefs` is a chunk reference map, not an address. */
const SOURCE_SUMMARY_OMITTED_KEYS = new Set(["kerchunkRefs"]);

/**
 * The part of a service or tile layer's `source` worth showing in its Metadata
 * dialog: the service address and the request fields (layers, styles, format,
 * version, CRS, ...) GeoLibre keeps to rebuild the layer. Credentials are
 * removed by the caller.
 *
 * @param layer - The layer whose source to summarize.
 * @returns The source fields, or null for a layer type without a service source.
 */
function layerSourceSummary(layer: GeoLibreLayer): Record<string, unknown> | null {
  if (!SOURCE_SUMMARY_LAYER_TYPES.has(layer.type)) return null;
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(layer.source ?? {})) {
    if (value === undefined) continue;
    if (SOURCE_SUMMARY_OMITTED_KEYS.has(key)) continue;
    if (
      SOURCE_SUMMARY_DATA_KEYS.has(key) &&
      (typeof value !== "string" || !/^https?:\/\//i.test(value))
    ) {
      continue;
    }
    summary[key] = value;
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

/**
 * The refresh-interval `<select>` value for an interval: the preset's own
 * value, or the custom sentinel when no preset matches.
 *
 * @param intervalMs - The configured interval in milliseconds.
 * @returns The option value to select.
 */
export function refreshIntervalOptionValue(intervalMs: number): string {
  if (REFRESH_INTERVAL_OPTIONS.some((option) => option.intervalMs === intervalMs)) {
    return String(intervalMs);
  }
  return CUSTOM_REFRESH_INTERVAL_VALUE;
}

/**
 * The custom-interval input text for an interval, in whole seconds.
 *
 * @param intervalMs - The configured interval in milliseconds.
 * @returns The seconds as text, or "" when the interval is off.
 */
export function customRefreshIntervalSeconds(intervalMs: number): string {
  if (intervalMs <= 0) return "";
  return String(Math.round(intervalMs / 1000));
}

/**
 * Parses the custom-interval input, requiring a whole number of seconds within
 * the supported `[MIN_REFRESH_INTERVAL_SECONDS, MAX_REFRESH_INTERVAL_SECONDS]` range.
 *
 * @param value - The typed number of seconds.
 * @returns The interval in milliseconds, or null when invalid or out of range.
 */
export function parseCustomRefreshIntervalMs(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const result = validateLayerRefreshIntervalSeconds(Number(trimmed));
  return result.ok ? result.intervalMs : null;
}

/**
 * Formats an ISO sync timestamp into a localized date/time string for status displays.
 *
 * @param iso - The ISO timestamp of the last sync.
 * @param locale - The UI locale.
 * @returns The localized timestamp, or `iso` when it cannot be parsed.
 */
export function formatSyncTimestamp(iso: string, locale: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

/**
 * Formats a sync timestamp relative to now ("2 minutes ago").
 *
 * @param iso - The ISO timestamp of the last sync.
 * @param locale - The UI locale.
 * @returns The localized relative time, or `iso` when it cannot be parsed.
 */
export function relativeSyncTime(iso: string, locale: string): string {
  const elapsedSeconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  if (!Number.isFinite(elapsedSeconds)) return iso;
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (Math.abs(elapsedSeconds) < 60) return formatter.format(elapsedSeconds, "second");
  const minutes = Math.round(elapsedSeconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}

/**
 * Whether Identify can answer for a layer through a plugin-registered native
 * layer (or, for a NetCDF grid, its retained in-memory values).
 *
 * @param layer - The layer whose row is drawn.
 * @returns True when a click on the map can identify this layer.
 */
export function hasNativeIdentifyLayers(layer: GeoLibreLayer): boolean {
  if (layer.metadata.identifiable === false) return false;

  // A NetCDF grid baked to pixels has no queryable features and no native layer
  // registered by a plugin, but its values are held in memory and read directly
  // by useNetcdfIdentify. Named here rather than given a synthetic
  // `nativeLayerIds`, which would make layer-sync treat it as plugin-owned and
  // stop drawing it. Gated on the grids actually being retained — a project
  // reload drops them — since offering Identify that answers nothing is worse
  // than not offering it. Deliberately the layer state rather than
  // `getNetcdfImageSource`, which is null for an RGB composite: that has no
  // colormap to re-apply but does have three channels a click can read.
  if (layer.metadata.sourceKind === NETCDF_IMAGE_SOURCE_KIND) {
    return getNetcdfLayerState(layer.id) !== null;
  }

  return Array.isArray(layer.metadata.nativeLayerIds) && layer.metadata.nativeLayerIds.length > 0;
}

/**
 * Pick the hint the empty Layers panel shows.
 *
 * The beginner hint points at Plugins → Basemaps and the Add data menu, so it
 * must not name a menu the deployment policy or the interface profile has
 * hidden (issue #3474): a hint that sends the user to a missing menu reads as
 * a bug.
 *
 * @param options - What the toolbar currently offers.
 * @param options.beginner - Whether the beginner interface profile is active.
 * @param options.canAddData - Whether the Add data menu is on the toolbar.
 * @param options.canAddBasemaps - Whether the Plugins menu is on the toolbar and
 *   lists the Basemaps plugin.
 * @returns The `layers.*` catalog key to render.
 */
export function emptyLayersHintKey({
  beginner,
  canAddData,
  canAddBasemaps,
}: {
  beginner: boolean;
  canAddData: boolean;
  canAddBasemaps: boolean;
}):
  | "layers.empty"
  | "layers.emptyBeginner"
  | "layers.emptyBeginnerBasemapsOnly"
  | "layers.emptyBeginnerDataOnly"
  | "layers.emptyNoAdd" {
  if (beginner) {
    if (canAddData && canAddBasemaps) return "layers.emptyBeginner";
    if (canAddBasemaps) return "layers.emptyBeginnerBasemapsOnly";
    if (canAddData) return "layers.emptyBeginnerDataOnly";
    return "layers.emptyNoAdd";
  }
  return canAddData ? "layers.empty" : "layers.emptyNoAdd";
}

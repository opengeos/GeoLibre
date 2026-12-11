/**
 * Turns a saved {@link ServiceLibraryEntry} (kind + field bag) into a map layer,
 * without the Add Data dialog. This is the shared core the dialog's web-service
 * sources and the Browser panel both build on:
 *
 * - **Pure layer builders** (`buildXyzLayer` / `buildWmsLayer` / `buildWmtsLayer`
 *   / `buildWfsGeoJsonLayer`) construct a {@link GeoLibreLayer} from resolved
 *   parameters. They have no React, network, or MapLibre dependencies, so the
 *   dialog sources call them from their submit handlers and they unit-test in
 *   isolation.
 * - **Field mappers** (`*FieldsToParams` / `wfsFieldsToRequest` /
 *   `arcgisFieldsToOptions`) translate a stored `ServiceFields` bag into those
 *   parameters, mirroring how each source's `applyFields` reads the same fields.
 * - **`applyServiceEntry`** is the imperative dispatcher the Browser panel calls:
 *   it maps the entry's fields, does any async resolution (XYZ short-URL,
 *   WFS GetFeature), and adds the resulting layer to the store. The heavy,
 *   browser-only dependencies (the XYZ MapLibre protocol, the ArcGIS plugin, the
 *   WFS fetch) are imported dynamically so this module's pure exports stay
 *   importable under Node for tests.
 */

import {
  shouldZoomToNewLayers,
  standardWebMercatorTileUrl,
  type GeoLibreLayer,
  type WmtsLayerConfig,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
// Type-only: erased at compile time, so importing it does not pull maplibre-gl
// (which `xyz-url` imports at runtime) into the pure builder surface.
import type { ArcGISLayerType, ArcGISSourceType } from "@geolibre/plugins";
import type { FeatureCollection } from "geojson";
import type { RefObject } from "react";
import { OGC_FEATURES_SOURCE_KIND } from "../../../lib/ogc-api-features";
import { isHttpWmsUrl } from "../../../lib/native-wms-url";
import { isTauri } from "../../../lib/tauri-io";
import type { ResolvedXyzTileUrl } from "../../../lib/xyz-url";
import {
  attributionForTileUrl,
  createBaseLayer,
  createWmsTileUrl,
  normalizeWmsCrs,
  normalizeWmsVersion,
  stripOgcOperationParams,
  usableWmsCrs,
  wmsVersionFromEndpoint,
} from "./helpers";
import {
  serviceFieldBoolean,
  serviceFieldString,
  type ServiceFields,
  type ServiceLibraryEntry,
} from "./service-library";

/**
 * Parses a tile-size field, falling back to the MapLibre default of 256 for a
 * non-numeric, zero, or negative value (a negative size would otherwise reach
 * the raster source unchecked, since `Number("-256")` is truthy).
 */
function toTileSize(value: string): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 256;
}

// --- XYZ -------------------------------------------------------------------

export interface XyzLayerParams {
  name: string;
  /** A tile URL already resolved by `xyz-url` (redirect-followed for shortUrl). */
  tileUrl: ResolvedXyzTileUrl;
  tileSize: string;
  shortUrl: boolean;
}

/**
 * Builds an XYZ raster tile layer from an already-resolved tile URL. The URL
 * resolution (and, for `shortUrl`, the MapLibre protocol registration) happens
 * in the caller so this stays pure; see {@link applyServiceEntry}'s xyz branch.
 *
 * @param params - The layer name, resolved tile URL, tile size, and shortUrl flag.
 * @returns The constructed XYZ layer.
 */
export function buildXyzLayer(params: XyzLayerParams): GeoLibreLayer {
  const { name, tileUrl, tileSize, shortUrl } = params;
  return createBaseLayer(
    name,
    "xyz",
    {
      type: "raster",
      ...(tileUrl.tilejson ?? {}),
      tiles: tileUrl.tilejson?.tiles ?? [tileUrl.renderUrl],
      tileSize: toTileSize(tileSize),
      url: tileUrl.originalUrl,
    },
    {
      originalUrl: shortUrl ? tileUrl.originalUrl : undefined,
      resolvedUrl: tileUrl.redirected ? tileUrl.url : undefined,
      sourceKind: "xyz-url",
      ...(tileUrl.tilejson ? { tilejsonUrl: tileUrl.originalUrl } : {}),
    },
  );
}

/** The XYZ fields needed to resolve a tile URL and build the layer. */
export interface XyzRequest {
  url: string;
  tileSize: string;
  shortUrl: boolean;
}

/** Reads the XYZ fields from a saved entry, mirroring `XyzSource.applyFields`. */
export function xyzFieldsToRequest(fields: ServiceFields): XyzRequest {
  return {
    url: serviceFieldString(fields, "url"),
    tileSize: serviceFieldString(fields, "tileSize", "256"),
    shortUrl: serviceFieldBoolean(fields, "shortUrl", false),
  };
}

// --- WMS -------------------------------------------------------------------

export interface WmsLayerParams {
  name: string;
  endpoint: string;
  layers: string;
  styles: string;
  format: string;
  transparent: boolean;
  tileSize: string;
  version: string;
  /** CRS of the requested tiles (default EPSG:3857); see {@link normalizeWmsCrs}. */
  crs?: string;
  /** False when the capabilities mark every requested layer `queryable="0"`. */
  queryable?: false;
}

/**
 * Builds a WMS raster layer whose tiles are a GetMap request template. Strips
 * any leftover OGC operation parameters from the endpoint and normalizes the
 * protocol version, matching `WmsSource`'s submit path exactly.
 *
 * @param params - The layer name and WMS request parameters.
 * @returns The constructed WMS layer.
 */
export function buildWmsLayer(params: WmsLayerParams): GeoLibreLayer {
  const endpoint = stripOgcOperationParams(params.endpoint.trim(), "WMS");
  const version = normalizeWmsVersion(params.version);
  const layers = params.layers.trim();
  const styles = params.styles.trim();
  const tileSize = toTileSize(params.tileSize);
  const crs = normalizeWmsCrs(params.crs || undefined, version);
  const tileUrl = createWmsTileUrl({
    endpoint,
    layers,
    styles,
    format: params.format,
    transparent: params.transparent,
    tileSize,
    version,
    crs,
  });
  const attribution = attributionForTileUrl(tileUrl);
  return createBaseLayer(
    params.name,
    "wms",
    {
      type: "raster",
      tiles: [tileUrl],
      tileSize,
      url: endpoint,
      layers,
      styles,
      format: params.format,
      transparent: params.transparent,
      version,
      crs,
      // Identify skips a layer that answers no GetFeatureInfo (#2887).
      ...(params.queryable === false ? { queryable: false } : {}),
      ...(attribution ? { attribution } : {}),
    },
    { service: "wms" },
  );
}

/** Reads the WMS fields from a saved entry, mirroring `WmsSource.applyFields`. */
export function wmsFieldsToParams(entry: ServiceLibraryEntry): WmsLayerParams {
  const { fields } = entry;
  const endpoint = serviceFieldString(fields, "endpoint");
  // A saved service predating the version field falls back to the endpoint's
  // own VERSION parameter (if any) rather than silently resetting to 1.1.1.
  const savedVersion = serviceFieldString(fields, "version");
  const detectedVersion = wmsVersionFromEndpoint(endpoint);
  return {
    name: entry.name,
    endpoint,
    layers: serviceFieldString(fields, "layers"),
    styles: serviceFieldString(fields, "styles"),
    format: serviceFieldString(fields, "format", "image/png"),
    transparent: serviceFieldBoolean(fields, "transparent", true),
    tileSize: serviceFieldString(fields, "tileSize", "256"),
    version: normalizeWmsVersion(savedVersion || detectedVersion || "1.1.1"),
    crs: serviceFieldString(fields, "crs"),
  };
}

// --- WMTS ------------------------------------------------------------------

export interface WmtsLayerParams {
  name: string;
  url: string;
  tileSize: string;
  /** Optional TileMatrixSet configuration parsed from WMTS GetCapabilities. */
  wmts?: WmtsLayerConfig;
}

/**
 * Builds a WMTS raster layer from either a GetCapabilities-discovered
 * {@link WmtsLayerConfig} or a manual tile URL template, matching `WmtsSource`.
 *
 * @param params - The layer name, tile URL template, tile size, and optional WMTS config.
 * @returns The constructed WMTS layer.
 */
export function buildWmtsLayer(params: WmtsLayerParams): GeoLibreLayer {
  const wmts = params.wmts;
  const directMercator = wmts ? standardWebMercatorTileUrl(wmts) : null;
  const url = (directMercator ?? wmts?.tileUrlTemplate ?? params.url).trim();
  const attribution = attributionForTileUrl(url);
  const tileSize = wmts?.tileWidth || toTileSize(params.tileSize);
  // For non-standard / custom-CRS WMTS configs (`directMercator === null`),
  // `source.wmts` is the authoritative tile configuration: MapLibre routes it
  // through `geolibre-wmts://` at sync time, ArcGIS uses `BaseTileLayer`, and
  // Cesium uses `WebMapTileServiceImageryProvider`. Avoid storing an unexpanded
  // `{TileMatrix}/{TileRow}/{TileCol}` URL in `source.tiles` where non-WMTS
  // readers might attempt direct `{z}/{x}/{y}` requests.
  const tiles = wmts ? (directMercator ? [directMercator] : []) : [url];
  return createBaseLayer(
    params.name,
    "wmts",
    {
      type: "raster",
      tiles,
      tileSize,
      url: wmts?.capabilitiesUrl ?? url,
      ...(attribution ? { attribution } : {}),
      ...(wmts
        ? {
            wmts,
            layer: wmts.layer,
            style: wmts.style,
            format: wmts.format,
            tileMatrixSetID: wmts.tileMatrixSetId,
            ...(wmts.wgs84Bbox ? { bounds: wmts.wgs84Bbox } : {}),
          }
        : {}),
    },
    {
      service: "wmts",
      ...(wmts
        ? {
            wmtsCrs: wmts.epsgCode ?? wmts.crs,
            wmtsTileMatrixSet: wmts.tileMatrixSetId,
            wmtsEncoding: wmts.requestEncoding,
          }
        : {}),
    },
  );
}

/** Reads the WMTS fields from a saved entry, mirroring `WmtsSource.applyFields`. */
export function wmtsFieldsToParams(entry: ServiceLibraryEntry): WmtsLayerParams {
  return {
    name: entry.name,
    url: serviceFieldString(entry.fields, "url"),
    tileSize: serviceFieldString(entry.fields, "tileSize", "256"),
  };
}

// --- WFS -------------------------------------------------------------------

/** A resolved WFS GetFeature request, ready for `fetchWfsGeoJson`. */
export interface WfsRequest {
  endpoint: string;
  typeName: string;
  version: string;
  outputFormat: string;
  srsName: string;
  maxFeatures: string | undefined;
}

/** Reads the WFS fields from a saved entry, mirroring `WfsSource`. */
export function wfsFieldsToRequest(entry: ServiceLibraryEntry): WfsRequest {
  const { fields } = entry;
  const maxFeatures = serviceFieldString(fields, "maxFeatures", "1000").trim();
  return {
    // Strip leftover operation params (a pasted GetCapabilities URL) so the
    // GetFeature request is not built with a conflicting duplicate REQUEST.
    endpoint: stripOgcOperationParams(serviceFieldString(fields, "endpoint").trim(), "WFS"),
    typeName: serviceFieldString(fields, "typeName").trim(),
    version: serviceFieldString(fields, "version", "2.0.0"),
    outputFormat: serviceFieldString(fields, "outputFormat", "application/json").trim(),
    srsName: serviceFieldString(fields, "srsName", "EPSG:4326").trim(),
    maxFeatures: maxFeatures || undefined,
  };
}

export interface WfsLayerParams {
  name: string;
  /** The GetFeature URL that actually returned GeoJSON (post output-format retry). */
  featureUrl: string;
  data: FeatureCollection;
  typeName: string;
  version: string;
  /** The output format that worked, which may differ from the requested one. */
  outputFormat: string;
  srsName: string;
  /** Layers built earlier in the same batch but not added to the store yet. */
  pendingLayers?: readonly GeoLibreLayer[];
}

/**
 * Builds a GeoJSON layer from fetched WFS GetFeature data, matching `WfsSource`'s
 * submit path (an embedded `geojson` collection and `sourcePath` alongside the
 * base record).
 *
 * @param params - The layer name, feature URL, fetched data, and WFS metadata.
 * @returns The constructed GeoJSON layer.
 */
export function buildWfsGeoJsonLayer(params: WfsLayerParams): GeoLibreLayer {
  return {
    ...createBaseLayer(
      params.name,
      "geojson",
      {
        type: "geojson",
        url: params.featureUrl,
        service: "wfs",
        typeName: params.typeName,
        version: params.version,
        outputFormat: params.outputFormat,
        srsName: params.srsName || undefined,
      },
      {
        featureCount: params.data.features.length,
        service: "wfs",
        sourceKind: "wfs-getfeature",
        typeName: params.typeName,
      },
      { geojson: params.data, pendingLayers: params.pendingLayers },
    ),
    geojson: params.data,
    sourcePath: params.featureUrl,
  };
}

// --- OGC API - Features ----------------------------------------------------

export interface OgcFeaturesLayerParams {
  name: string;
  /** The first page's `/items` request URL, replayed on refresh. */
  itemsUrl: string;
  data: FeatureCollection;
  baseUrl: string;
  collectionId: string;
  maxFeatures: number;
  bbox?: string;
  datetime?: string;
  extraQuery?: string;
  /** The server's `numberMatched`, when it advertised one. */
  numberMatched?: number;
  /** True when the collection holds more features than were loaded. */
  truncated: boolean;
  /** Layers built earlier in the same batch but not added to the store yet. */
  pendingLayers?: readonly GeoLibreLayer[];
}

/**
 * Builds a GeoJSON layer from fetched OGC API - Features items. The request
 * parameters are persisted alongside the data so a refresh can replay the same
 * paged walk rather than re-reading only the first page.
 *
 * @param params - The layer name, items URL, fetched data, and request metadata.
 * @returns The constructed GeoJSON layer.
 */
export function buildOgcFeaturesLayer(params: OgcFeaturesLayerParams): GeoLibreLayer {
  return {
    ...createBaseLayer(
      params.name,
      "geojson",
      {
        type: "geojson",
        url: params.itemsUrl,
        service: "ogc-features",
        baseUrl: params.baseUrl,
        collectionId: params.collectionId,
        maxFeatures: params.maxFeatures,
        bbox: params.bbox || undefined,
        datetime: params.datetime || undefined,
        extraQuery: params.extraQuery || undefined,
      },
      {
        featureCount: params.data.features.length,
        service: "ogc-features",
        sourceKind: OGC_FEATURES_SOURCE_KIND,
        collectionId: params.collectionId,
        ...(params.numberMatched !== undefined ? { numberMatched: params.numberMatched } : {}),
        truncated: params.truncated,
      },
      { geojson: params.data, pendingLayers: params.pendingLayers },
    ),
    geojson: params.data,
    sourcePath: params.itemsUrl,
  };
}

// --- ArcGIS ----------------------------------------------------------------

/**
 * The known ArcGIS layer types, as a runtime lookup.
 *
 * `@geolibre/plugins` exports the same list, but importing it here would be a
 * *runtime* import of that package (which loads maplibre-gl), and this module's
 * pure exports are deliberately importable under Node for the unit tests. The
 * `satisfies` clause is what keeps the two from drifting: adding a layer type to
 * the union without adding it here fails the type-check.
 */
const ARCGIS_LAYER_TYPE_KEYS = {
  feature: true,
  "vector-tile": true,
  "map-service": true,
  "image-service": true,
} satisfies Record<ArcGISLayerType, true>;

/** Narrows a stored `layerType` field, defaulting to the feature layer. */
function arcgisLayerTypeFromField(value: string): ArcGISLayerType {
  return value in ARCGIS_LAYER_TYPE_KEYS ? (value as ArcGISLayerType) : "feature";
}

export interface ArcGISOptions {
  name: string;
  layerType: ArcGISLayerType;
  sourceType: ArcGISSourceType;
  url: string | undefined;
  itemId: string | undefined;
  portalUrl: string | undefined;
  pageSize: number | undefined;
  maxFeatures: number | undefined;
  /** MapServer sublayer ids (`0,2,5`), for a `map-service` entry. */
  sublayers: string | undefined;
  /** Add each MapServer sublayer as its own layer in a group (`map-service`). */
  splitSublayers: boolean;
  /** ImageServer rendering rule JSON, for an `image-service` entry. */
  renderingRule: string | undefined;
}

/** Reads the ArcGIS fields from a saved entry, mirroring `ArcGISSource`. */
export function arcgisFieldsToOptions(entry: ServiceLibraryEntry): ArcGISOptions {
  const { fields } = entry;
  return {
    name: entry.name,
    layerType: arcgisLayerTypeFromField(serviceFieldString(fields, "layerType")),
    sourceType: serviceFieldString(fields, "sourceType") === "portal-item" ? "portal-item" : "url",
    url: serviceFieldString(fields, "url").trim() || undefined,
    itemId: serviceFieldString(fields, "itemId").trim() || undefined,
    portalUrl: serviceFieldString(fields, "portalUrl").trim() || undefined,
    pageSize: serviceFieldCount(fields, "pageSize"),
    maxFeatures: serviceFieldCount(fields, "maxFeatures"),
    sublayers: serviceFieldString(fields, "sublayers").trim() || undefined,
    splitSublayers: serviceFieldBoolean(fields, "splitSublayers", false),
    renderingRule: serviceFieldString(fields, "renderingRule").trim() || undefined,
  };
}

/**
 * Reads an optional whole-number field, mirroring `ArcGISSource`'s
 * `positiveCount`: blank/zero/unparseable all mean "use the default".
 */
function serviceFieldCount(fields: ServiceFields, key: string): number | undefined {
  const parsed = Number(serviceFieldString(fields, key).trim());
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
}

// --- Dispatcher ------------------------------------------------------------

export interface ApplyServiceDeps {
  /** Store action to add the built layer. */
  addLayer: (layer: GeoLibreLayer, beforeLayerId?: string | null) => void;
  /** Map controller ref, used for the ArcGIS plugin path and to fit new layers. */
  mapControllerRef: RefObject<MapEngine | null>;
  /** Insert-before layer id, or null/undefined for the top of the stack. */
  beforeLayerId?: string | null;
}

/**
 * Adds a saved service-library entry to the map as a layer, resolving async
 * work (XYZ short-URL redirect, WFS GetFeature fetch) and delegating ArcGIS to
 * its plugin. This is the single entry point the Browser panel calls to load a
 * saved service in one click; the Add Data dialog keeps its own form-driven
 * submit but shares the pure builders above.
 *
 * The validation guards below throw plain English messages rather than `t()`
 * strings so this module stays React/i18n-free and importable under Node for
 * the unit tests. That is a deliberate boundary: the UI caller (the Browser
 * panel) owns translation — it surfaces these by catching and remapping on the
 * error's kind, or by validating the entry with `t()` before calling. The
 * messages are developer-facing fallbacks, not the user-visible copy.
 *
 * @param entry - The saved service to load.
 * @param deps - The store add action, map controller ref, and insert position.
 * @throws If the entry is missing or has an invalid required field.
 */
export async function applyServiceEntry(
  entry: ServiceLibraryEntry,
  deps: ApplyServiceDeps,
): Promise<void> {
  const { addLayer, mapControllerRef, beforeLayerId = null } = deps;

  switch (entry.kind) {
    case "csw":
      throw new Error("CSW catalog connections must be opened before choosing a dataset.");
    case "xyz": {
      const request = xyzFieldsToRequest(entry.fields);
      if (!request.url.trim()) throw new Error("This service has no tile URL.");
      // xyz-url imports maplibre-gl at module load, so import it lazily to keep
      // this module's pure exports usable outside the browser (unit tests).
      const xyzUrl = await import("../../../lib/xyz-url");
      if (request.shortUrl) xyzUrl.registerXyzTileProtocol();
      const tileUrl = await xyzUrl.resolveXyzTileUrlTemplate(request.url);
      addLayer(
        buildXyzLayer({
          name: entry.name,
          tileUrl,
          tileSize: request.tileSize,
          shortUrl: request.shortUrl,
        }),
        beforeLayerId,
      );
      return;
    }
    case "wms": {
      const params = wmsFieldsToParams(entry);
      if (!params.endpoint.trim()) throw new Error("This service has no URL.");
      if (!params.layers.trim()) {
        throw new Error("This service has no layers.");
      }
      // Relative endpoints resolve against the app origin, which on the
      // desktop means the bundled app, not the deployment that hosts the
      // service; the native WMS tile protocol also requires an absolute URL.
      if (isTauri() && !isHttpWmsUrl(params.endpoint)) {
        throw new Error("The desktop app needs an absolute http(s) WMS endpoint.");
      }
      const { routeWmsLayerThroughNativeProtocol } = await import("../../../lib/xyz-url");
      // Only the desktop tile protocol reprojects a CRS other than EPSG:3857,
      // and only a code its EPSG tables can resolve; anything else keeps Web
      // Mercator, including every saved CRS in the web build.
      const { reprojectableWmsCrs } = await import("../../../lib/wms-projected");
      const crs = isTauri()
        ? await reprojectableWmsCrs(usableWmsCrs(params.crs, params.version))
        : undefined;
      const wmsParams = { ...params, crs };
      addLayer(routeWmsLayerThroughNativeProtocol(buildWmsLayer(wmsParams)), beforeLayerId);
      return;
    }
    case "wmts": {
      const params = wmtsFieldsToParams(entry);
      if (!params.url.trim()) throw new Error("This service has no tile URL.");
      addLayer(buildWmtsLayer(params), beforeLayerId);
      return;
    }
    case "arcgis": {
      const options = arcgisFieldsToOptions(entry);
      const { createAppAPI } = await import("../../../hooks/usePlugins");
      const { addArcGISLayer } = await import("@geolibre/plugins");
      await addArcGISLayer(createAppAPI(mapControllerRef), {
        beforeLayerId,
        itemId: options.itemId,
        layerType: options.layerType,
        maxFeatures: options.maxFeatures,
        name: options.name,
        pageSize: options.pageSize,
        portalUrl: options.portalUrl,
        renderingRule: options.renderingRule,
        sourceType: options.sourceType,
        splitSublayers: options.splitSublayers,
        sublayers: options.sublayers,
        // Tokens are never persisted to the service library, so none is sent.
        token: undefined,
        url: options.url,
      });
      return;
    }
    case "wfs": {
      const request = wfsFieldsToRequest(entry);
      if (!request.endpoint) throw new Error("This service has no URL.");
      if (!request.typeName) throw new Error("This service has no feature type.");
      // Mirror WfsSource.handleSubmit's remaining guards: the save path
      // (ServiceLibrarySection) only validates the entry name, so a saved WFS
      // entry can carry an empty output format or a non-numeric max features.
      if (!request.outputFormat) {
        throw new Error("This service has no output format.");
      }
      if (request.maxFeatures && !Number.isFinite(Number(request.maxFeatures))) {
        throw new Error("This service's max features value is not numeric.");
      }
      const { fetchWfsGeoJson } = await import("../../../lib/layer-refresh");
      const { data, url, outputFormat } = await fetchWfsGeoJson(
        {
          endpoint: request.endpoint,
          typeName: request.typeName,
          version: request.version,
          outputFormat: request.outputFormat,
          srsName: request.srsName,
          maxFeatures: request.maxFeatures,
        },
        { useWfsProxy: true },
      );
      const layer = buildWfsGeoJsonLayer({
        name: entry.name,
        featureUrl: url,
        data,
        typeName: request.typeName,
        version: request.version,
        outputFormat,
        srsName: request.srsName,
      });
      addLayer(layer, beforeLayerId);
      if (shouldZoomToNewLayers()) mapControllerRef.current?.fitLayer(layer);
      return;
    }
    default: {
      // Exhaustiveness guard: a new ServiceLibraryKind must add a branch here.
      const exhaustive: never = entry.kind;
      throw new Error(`Unsupported service kind: ${String(exhaustive)}`);
    }
  }
}

/**
 * Universal geospatial URL sniffer for the Quick Add Data Hub and Empty-Canvas
 * Launcher. Inspects pasted URLs purely client-side (zero outbound network
 * probes) and identifies the matching GeoLibre Add Data source kind, confidence,
 * and optional streaming protocol.
 */

import {
  isGooglePhotorealisticTilesetUrl,
  urlTokenParam,
  withoutUrlTokenParams,
} from "@geolibre/core";
import type { AddDataKind } from "../components/layout/add-data/types";
import { googleSheetsCsvUrl } from "./google-sheets";

/**
 * An Add Data source kind, or the id of an Add Data menu entry that opens its
 * own panel (the vector, STAC, LiDAR, 3D Tiles, Gaussian splat, glTF model,
 * NetCDF, OSM PBF and tile package panels).
 */
export type SniffedTargetKind =
  | AddDataKind
  | "vector"
  | "stac"
  | "lidar"
  | "3d-tiles"
  | "splatting"
  | "gltf-model"
  | "netcdf"
  | "osm-pbf"
  | "vtpk";

export interface SniffedUrlMatch {
  /** Target GeoLibre Add Data source kind, or the menu entry that opens its panel. */
  readonly kind: SniffedTargetKind;
  /** How specific the URL pattern match is. */
  readonly confidence: "high" | "medium";
  /**
   * The URL for the main target's form: the pasted URL, trimmed, unless the
   * rule cut it to fit that form, as the ArcGIS rule does.
   */
  readonly normalizedUrl: string;
  /**
   * The pasted URL, trimmed, when `normalizedUrl` was cut from it. The other
   * targets (`alternatives`) get this one, since their forms may need what
   * was cut, such as a token.
   */
  readonly pastedUrl?: string;
  /** Short machine-readable reason key for i18n display (`addDataHub.reason.<key>`). */
  readonly reasonKey:
    | "pmtiles"
    | "zarr"
    | "cog"
    | "wms"
    | "wmts"
    | "wfs"
    | "wcs"
    | "csw"
    | "arcgis"
    | "ogcFeatures"
    | "ogcCoverages"
    | "ogcVectorTiles"
    | "xyz"
    | "kml"
    | "czml"
    | "georss"
    | "stac"
    | "streamingWs"
    | "streamingSse"
    | "streamingMqtt"
    | "streamingSensorThings"
    | "vectorFile"
    | "delimitedText"
    | "googleSheets"
    | "gpx"
    | "video"
    | "pointCloud"
    | "threeDTiles"
    | "googlePhotorealistic"
    | "i3s"
    | "gaussianSplats"
    | "gltfModel"
    | "netcdf"
    | "osmPbf"
    | "tilePackage"
    | "cityjson";
  /** Suggested streaming protocol when `kind === "streaming"`. */
  readonly streamingProtocol?: "websocket" | "sse" | "mqtt" | "sensorthings";
  /** Alternative candidate kinds when a URL could reasonably match multiple sources. */
  readonly alternatives: readonly SniffedTargetKind[];
  /**
   * Something the user still needs to know, as a note shown under the URL
   * (`addDataHub.notice.<key>`), such as where a part of the pasted URL went.
   */
  readonly noticeKey?: "arcgisToken";
  /**
   * The token the ArcGIS rule took out of the pasted URL, decoded, for the
   * ArcGIS form's Authentication field. Set only with
   * `noticeKey: "arcgisToken"`.
   */
  readonly token?: string;
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

function hasExtension(pathname: string, extensions: readonly string[]): boolean {
  const lower = pathname.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext));
}

/**
 * True when `raw` looks like a supported geospatial URL (`http:`, `https:`,
 * `ws:`, or `wss:`). Rejects `javascript:`, `data:`, `file:`, and malformed
 * inputs.
 */
export function isSniffableDataUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_PROTOCOLS.has(parsed.protocol) && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const ARCGIS_SERVICE_TYPE = /^(MapServer|FeatureServer|ImageServer|VectorTileServer|SceneServer)$/i;

/**
 * Where an ArcGIS REST path names its service type: the last service-type
 * segment. A folder or service can be named like a type
 * (`…/services/MapServer/MapServer`), but the layers and operations under a
 * service never are.
 *
 * @param segments - The URL's path, split on `/`.
 * @returns The segment's index, or -1 when no segment is a service type.
 */
function arcgisServiceTypeIndex(segments: readonly string[]): number {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (ARCGIS_SERVICE_TYPE.test(segments[index])) return index;
  }
  return -1;
}

/**
 * A copy of a URL with its path cut after one of its segments and no fragment.
 * It copies the whole URL, not `origin` plus the path, so a `user:password@`
 * part survives. The query stays too, for the caller to keep or drop.
 *
 * @param parsed - The URL to cut.
 * @param lastSegment - The index of the last path segment to keep, in
 *   `parsed.pathname.split("/")`.
 * @returns The cut copy.
 */
function urlCutAfterSegment(parsed: URL, lastSegment: number): URL {
  const cutUrl = new URL(parsed.href);
  cutUrl.pathname = parsed.pathname
    .split("/")
    .slice(0, lastSegment + 1)
    .join("/");
  cutUrl.hash = "";
  return cutUrl;
}

/**
 * The bare service or layer root of an ArcGIS REST URL, the only form of URL
 * the ArcGIS form loads. A pasted URL can point past the root at an operation
 * (`…/FeatureServer/0/query?where=…`, `…/MapServer/export?bbox=…`,
 * `…/ImageServer/exportImage`) or carry a query (`?f=pjson`, `?token=…`), and
 * both are dropped. A `user:password@` part is kept. The form never reads a
 * pasted query: its loader drops a map or image service URL's query, token
 * included, and rejects a feature layer or vector tile URL that has one. The
 * form takes a token in its Authentication field instead, so the match carries
 * one there (`token`).
 *
 * @param parsed - The pasted URL.
 * @returns The root URL, or null when the URL is already a bare root, so it
 *   stays as pasted.
 */
function arcgisServiceRootUrl(parsed: URL): string | null {
  const segments = parsed.pathname.split("/");
  const service = arcgisServiceTypeIndex(segments);
  if (service === -1) return null;
  const root = /^\d+$/.test(segments[service + 1] ?? "") ? service + 1 : service;
  const pastRoot = segments.slice(root + 1).some(Boolean);
  if (!pastRoot && !/[?#]/.test(parsed.href)) return null;
  const rootUrl = urlCutAfterSegment(parsed, root);
  rootUrl.search = "";
  return rootUrl.href;
}

/**
 * The scene service, layer or sublayer an I3S URL points into, which is what
 * the 3D Tiles panel draws. A URL under `/rest/services` can point past it at a
 * node page, node or resource (`…/layers/0/nodepages/0`), which the panel would
 * take for a layer document. The query stays, since the panel reads a token
 * from it, and so does a `user:password@` part.
 *
 * @param parsed - The pasted URL.
 * @returns The cut URL, or null when the URL already ends at the service, a
 *   layer or a sublayer, so it stays as pasted.
 */
function i3sLayerRootUrl(parsed: URL): string | null {
  const segments = parsed.pathname.split("/");
  let root = arcgisServiceTypeIndex(segments);
  for (const name of ["layers", "sublayers"]) {
    if (segments[root + 1]?.toLowerCase() !== name || !/^\d+$/.test(segments[root + 2] ?? "")) {
      break;
    }
    root += 2;
  }
  if (!segments.slice(root + 1).some(Boolean)) return null;
  return urlCutAfterSegment(parsed, root).href;
}

function getParamCaseInsensitive(params: URLSearchParams, name: string): string {
  const lower = name.toLowerCase();
  for (const [key, value] of params.entries()) {
    if (key.toLowerCase() === lower) return value.toLowerCase();
  }
  return "";
}

/**
 * An ArcGIS REST match. The form reads a token only from its Authentication
 * field, so the hub moves one from the URL to that field, whether or not it
 * cuts the URL back to a root, and says so. The other targets still get the
 * URL as pasted, token included.
 *
 * @param parsed - The pasted URL.
 * @param trimmed - The pasted URL, trimmed.
 * @param confidence - `"medium"` for a `/rest/services` path that names
 *   neither a service type nor the default `arcgis` instance.
 * @returns The match.
 */
function arcgisMatch(
  parsed: URL,
  trimmed: string,
  confidence: SniffedUrlMatch["confidence"],
): SniffedUrlMatch {
  // A token with a value, read and dropped as ArcGIS reads one: its name in any
  // case or percent-encoding.
  const token = urlTokenParam(parsed);
  const withoutToken = token !== undefined ? withoutUrlTokenParams(parsed) : null;
  const normalizedUrl = arcgisServiceRootUrl(parsed) ?? withoutToken ?? trimmed;
  return {
    kind: "arcgis",
    confidence,
    normalizedUrl,
    ...(normalizedUrl !== trimmed ? { pastedUrl: trimmed } : {}),
    reasonKey: "arcgis",
    // A medium match takes the place of the final fallback, so it keeps that
    // fallback's OGC API Features choice.
    alternatives: confidence === "high" ? ["wms", "wfs"] : ["wms", "wfs", "ogc-features"],
    ...(token !== undefined ? { noticeKey: "arcgisToken" as const, token } : {}),
  };
}

/**
 * Sniff a user-pasted geospatial URL and return the best matching Add Data
 * target, or `null` if the string is not a valid `http(s)/ws(s)` URL.
 */
export function sniffDataUrl(raw: string): SniffedUrlMatch | null {
  const trimmed = raw.trim();
  if (!isSniffableDataUrl(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const fullLower = trimmed.toLowerCase();
  const serviceParam = getParamCaseInsensitive(parsed.searchParams, "service");
  const requestParam = getParamCaseInsensitive(parsed.searchParams, "request");

  // 1. Live WebSocket / MQTT streams
  if (protocol === "ws:" || protocol === "wss:") {
    const isMqtt =
      pathname.includes("/mqtt") ||
      parsed.hostname.toLowerCase().includes("mqtt") ||
      parsed.port === "8083" ||
      parsed.port === "8084" ||
      parsed.port === "8883" ||
      parsed.port === "9001";
    return {
      kind: "streaming",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: isMqtt ? "streamingMqtt" : "streamingWs",
      streamingProtocol: isMqtt ? "mqtt" : "websocket",
      alternatives: isMqtt ? ["streaming"] : [],
    };
  }

  // 2. XYZ / Slippy tile templates containing {z}/{x}/{y}, {-y} for a TMS row
  // flip, or a Bing-style {quadkey} (the same placeholders
  // `hasXyzTilePlaceholders` in xyz-url.ts accepts)
  let decodedUrl = fullLower;
  try {
    decodedUrl = decodeURIComponent(fullLower);
  } catch {
    // Malformed percent-escape (e.g. lone "%" or "%zz"): fall back to raw URL.
  }
  if (
    (decodedUrl.includes("{z}") &&
      decodedUrl.includes("{x}") &&
      (decodedUrl.includes("{y}") || decodedUrl.includes("{-y}"))) ||
    decodedUrl.includes("{quadkey}")
  ) {
    return {
      kind: "xyz",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "xyz",
      alternatives: ["ogc-vector-tiles"],
    };
  }

  // 3. OGC query-parameter services (WMS, WMTS, WFS, WCS, CSW)
  if (serviceParam === "wms") {
    return {
      kind: "wms",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "wms",
      alternatives: ["wmts"],
    };
  }
  if (serviceParam === "wmts") {
    return {
      kind: "wmts",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "wmts",
      alternatives: ["wms", "xyz"],
    };
  }
  if (serviceParam === "wfs") {
    return {
      kind: "wfs",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "wfs",
      alternatives: ["ogc-features"],
    };
  }
  if (serviceParam === "wcs") {
    return {
      kind: "wcs",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "wcs",
      alternatives: ["ogc-coverages"],
    };
  }
  if (serviceParam === "csw") {
    return {
      kind: "csw",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "csw",
      alternatives: ["stac"],
    };
  }

  // 3b. Google Sheets, whose rows are read as CSV whichever page of the sheet
  // the link opens. The form gets the link as pasted and finds the CSV itself.
  if (googleSheetsCsvUrl(trimmed)) {
    return {
      kind: "delimited-text",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "googleSheets",
      alternatives: [],
    };
  }

  // 4. Explicit file extensions (high confidence)
  if (hasExtension(pathname, [".pmtiles"])) {
    return {
      kind: "pmtiles",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "pmtiles",
      alternatives: ["xyz"],
    };
  }
  if (
    hasExtension(pathname, [".zarr", ".zmetadata"]) ||
    pathname.endsWith("/zarr.json") ||
    pathname.includes(".zarr/")
  ) {
    return {
      kind: "zarr",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "zarr",
      alternatives: ["raster"],
    };
  }
  if (hasExtension(pathname, [".tif", ".tiff", ".geotiff", ".cog"])) {
    return {
      kind: "raster",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "cog",
      alternatives: ["wcs"],
    };
  }
  if (hasExtension(pathname, [".kml", ".kmz"])) {
    return {
      kind: "kml",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "kml",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".czml"])) {
    return {
      kind: "czml",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "czml",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".gpx"])) {
    return {
      kind: "gpx",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "gpx",
      alternatives: ["vector"],
    };
  }
  if (hasExtension(pathname, [".csv", ".tsv"])) {
    return {
      kind: "delimited-text",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "delimitedText",
      alternatives: ["vector"],
    };
  }
  if (hasExtension(pathname, [".geojson", ".fgb", ".parquet", ".geoparquet", ".topojson"])) {
    return {
      kind: "vector",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "vectorFile",
      alternatives: ["ogc-features"],
    };
  }
  if (hasExtension(pathname, [".rss", ".atom"]) || pathname.includes("georss")) {
    return {
      kind: "georss",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "georss",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".mp4", ".webm", ".m3u8"])) {
    return {
      kind: "video",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "video",
      alternatives: [],
    };
  }

  // 4b. Formats that open in a panel of their own. Each panel loads a URL but
  // opens empty, so the hub copies the URL to the clipboard for pasting there.
  // LAS and LAZ download whole; COPC (`.copc.laz`), EPT and virtual point clouds (`.vpc`) stream.
  if (hasExtension(pathname, [".las", ".laz", ".vpc"]) || pathname.endsWith("/ept.json")) {
    return {
      kind: "lidar",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "pointCloud",
      alternatives: [],
    };
  }
  if (pathname.endsWith("/tileset.json")) {
    return {
      kind: "3d-tiles",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "threeDTiles",
      alternatives: [],
    };
  }
  // Google tiles and I3S scene layers load in the 3D Tiles panel too, though not
  // in every view (see `unsupportedDetectedUrlTitleKey`). Each has a reason key
  // of its own, for the label the hub shows.
  if (isGooglePhotorealisticTilesetUrl(trimmed)) {
    return {
      kind: "3d-tiles",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "googlePhotorealistic",
      alternatives: [],
    };
  }
  // The ArcGIS form has no scene layer type, so this precedes the ArcGIS REST
  // check below, which reuses the service type found here. A folder or service
  // named SceneServer doesn't count. Outside `/rest/services`, as that check
  // does for the other types, only a path that ends at the service or one of
  // its layers counts (`…/SceneServer`, `…/SceneServer/layers/0`), so another
  // API's `…/SceneServer/items.json` isn't taken for a scene service. A path
  // under `/rest/services` that goes past the service, a layer or a sublayer,
  // such as a node page, is cut back to it.
  const pathSegments = pathname.split("/");
  const serviceTypeIndex = arcgisServiceTypeIndex(pathSegments);
  if (
    pathSegments[serviceTypeIndex] === "sceneserver" &&
    (/\/rest\/services(\/|$)/.test(pathname) ||
      /\/sceneserver(\/layers\/\d+(\/sublayers\/\d+)?)?\/?$/.test(pathname))
  ) {
    const normalizedUrl = i3sLayerRootUrl(parsed) ?? trimmed;
    return {
      kind: "3d-tiles",
      confidence: "high",
      normalizedUrl,
      ...(normalizedUrl !== trimmed ? { pastedUrl: trimmed } : {}),
      reasonKey: "i3s",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".splat", ".spz", ".ply"])) {
    return {
      kind: "splatting",
      // A PLY file can also hold a mesh or a plain point cloud.
      confidence: pathname.endsWith(".ply") ? "medium" : "high",
      normalizedUrl: trimmed,
      reasonKey: "gaussianSplats",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".glb", ".gltf"])) {
    return {
      kind: "gltf-model",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "gltfModel",
      // The splat panel draws glTF assets too.
      alternatives: ["splatting"],
    };
  }
  // The NetCDF panel reads a URL to a NetCDF-4 file (`.nc4` by convention) or a
  // `.nc` one, which may be either that or classic NetCDF-3. A THREDDS server's
  // WMS endpoint for a dataset ends in its file name too
  // (`…/thredds/wms/…/sst.nc`), so both offer WMS, the guess such a URL got
  // before.
  if (hasExtension(pathname, [".nc4", ".nc"])) {
    return {
      kind: "netcdf",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "netcdf",
      alternatives: ["wms"],
    };
  }
  if (hasExtension(pathname, [".osm.pbf"])) {
    return {
      kind: "osm-pbf",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "osmPbf",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".vtpk", ".tpkx"])) {
    return {
      kind: "vtpk",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "tilePackage",
      alternatives: [],
    };
  }
  if (hasExtension(pathname, [".city.json", ".cityjson"])) {
    return {
      kind: "cityjson",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "cityjson",
      alternatives: [],
    };
  }
  // The vector panel reads both, but they are medium confidence: some
  // GeoPackages hold only raster tiles, which it can't read, and a zip can hold
  // anything, though a zipped Shapefile, which it reads, is the usual content.
  if (hasExtension(pathname, [".gpkg", ".zip"])) {
    return {
      kind: "vector",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "vectorFile",
      alternatives: [],
    };
  }

  // 5. ArcGIS REST services: a path that names a service type, or the REST root
  // of the default `arcgis` instance. Other instance names
  // (`/server/rest/services`, `/gis/rest/services`) are common too, but any API
  // can have a `/rest/services` path, so one that names no service type is only
  // a suggestion, made after the more specific rules below (11).
  if (
    /\/(mapserver|featureserver|imageserver|vectortileserver)(\/\d+)?\/?$/i.test(pathname) ||
    (/\/rest\/services(\/|$)/.test(pathname) &&
      (serviceTypeIndex !== -1 || /\/arcgis\/rest\/services(\/|$)/.test(pathname)))
  ) {
    return arcgisMatch(parsed, trimmed, "high");
  }

  // 6. OGC SensorThings API
  if (
    /\/v1\.[01]\/(observations|things|datastreams|locations|featuresofinterest)/i.test(pathname)
  ) {
    return {
      kind: "streaming",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "streamingSensorThings",
      streamingProtocol: "sensorthings",
      alternatives: ["ogc-features"],
    };
  }

  // 7. STAC catalogs & collections (match explicit STAC path/file/host forms without substring false positives like stackoverflow)
  if (
    /\/stac(-api)?(\/|$)/i.test(pathname) ||
    /\/stac\.json$/i.test(pathname) ||
    /(^|[.-])stac(api)?([.-]|$)/i.test(parsed.hostname) ||
    pathname.endsWith("/catalog.json") ||
    pathname.endsWith("/collection.json")
  ) {
    return {
      kind: "stac",
      confidence: "high",
      normalizedUrl: trimmed,
      reasonKey: "stac",
      alternatives: ["ogc-features"],
    };
  }

  // 8. OGC API endpoints (Tiles, Coverages, Features)
  if (/\/tiles(\/|$)/i.test(pathname) || pathname.endsWith("/tilejson.json")) {
    return {
      kind: "ogc-vector-tiles",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "ogcVectorTiles",
      alternatives: ["xyz", "pmtiles"],
    };
  }
  if (/\/coverage(\/|$)/i.test(pathname)) {
    return {
      kind: "ogc-coverages",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "ogcCoverages",
      alternatives: ["wcs", "raster"],
    };
  }
  if (/\/collections(\/|$)/i.test(pathname) || /\/items(\/|$)/i.test(pathname)) {
    return {
      kind: "ogc-features",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "ogcFeatures",
      alternatives: ["wfs", "stac"],
    };
  }

  // 8b. Generic SSE / event stream paths (evaluated after more specific STAC / OGC API paths)
  if (/\/(sse|events|eventstream|stream)(\/|$)/i.test(pathname)) {
    return {
      kind: "streaming",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "streamingSse",
      streamingProtocol: "sse",
      alternatives: ["ogc-features"],
    };
  }

  // 9. Path-based OGC classic services (specific service paths precede generic GetCapabilities)
  if (/\/wmts(\/|$)|wmtscapabilities\.xml$/i.test(pathname)) {
    return {
      kind: "wmts",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "wmts",
      alternatives: ["wms", "xyz"],
    };
  }
  if (/\/wms(\/|$)/i.test(pathname)) {
    return {
      kind: "wms",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "wms",
      alternatives: ["wmts", "wfs"],
    };
  }
  if (/\/wfs(\/|$)/i.test(pathname)) {
    return {
      kind: "wfs",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "wfs",
      alternatives: ["ogc-features"],
    };
  }
  if (/\/wcs(\/|$)/i.test(pathname)) {
    return {
      kind: "wcs",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "wcs",
      alternatives: ["ogc-coverages"],
    };
  }
  if (/\/csw(\/|$)/i.test(pathname)) {
    return {
      kind: "csw",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "csw",
      alternatives: ["stac"],
    };
  }
  if (requestParam === "getcapabilities") {
    return {
      kind: "wms",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "wms",
      alternatives: ["wmts", "wfs", "wcs"],
    };
  }

  // 10. Generic JSON endpoint fallback -> OGC API Features / Vector
  if (hasExtension(pathname, [".json"])) {
    return {
      kind: "vector",
      confidence: "medium",
      normalizedUrl: trimmed,
      reasonKey: "vectorFile",
      alternatives: ["ogc-features", "stac"],
    };
  }

  // 11. A `/rest/services` path under another instance name, which names no
  // service type, such as an ArcGIS services directory or folder (see 5).
  if (/\/rest\/services(\/|$)/.test(pathname)) {
    return arcgisMatch(parsed, trimmed, "medium");
  }

  // Fallback: OGC API / WMS / XYZ discovery
  return {
    kind: "wms",
    confidence: "medium",
    normalizedUrl: trimmed,
    reasonKey: "wms",
    alternatives: ["xyz", "ogc-features", "arcgis"],
  };
}

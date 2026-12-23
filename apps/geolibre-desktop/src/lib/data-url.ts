import { type GeoLibreLayer, unionLonLatExtents } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { AsyncUnzipInflate, strFromU8, Unzip, UnzipPassThrough, type UnzipFile } from "fflate";
import { isFileHandlerDataType } from "@geolibre/plugins/file-handler-registry";
import i18next from "i18next";
import { parseGpxLayer } from "./gpx";
import { proxyFeedRequestUrl } from "./feed-request";
import { kmlFileNameFromUrl, kmlImportFile } from "./kml-import-file";
import {
  type DataUrlFileHandlers,
  offerRemoteFileToHandlers,
  openRemoteFileWithHandler,
  STYLE_WITH_HANDLER_MESSAGE,
  waitForReady,
  type RemoteFileHandlerResult,
} from "./data-url-file-handlers";

/**
 * A `dataType` hint naming the format of a `data` URL that its path cannot
 * reveal, such as an extensionless API endpoint: the built-in `"lidar"`, or a
 * name a plugin file handler declares in its `dataTypes`. Any lower-case
 * `[a-z0-9-]` name parses; whether a handler declares it is decided at load time.
 */
export type DataTypeHint = string;

export interface DataUrlParameter {
  dataUrl: string;
  styleUrl: string | null;
  dataType: DataTypeHint | null;
}
const SERVICE_KINDS = new Set([
  "xyz",
  "wms",
  "wmts",
  "wfs",
  "wcs",
  "ogc-features",
  "ogc-coverages",
  "ogc-vector-tiles",
  "arcgis",
  // A Zarr store needs a variable and value range picked before it can draw,
  // so a link to one opens the Add Zarr dialog on the store URL.
  "zarr",
]);

export interface ServiceUrlParameter {
  kind: string;
  url: string;
  /** The requested layer: WMS `LAYERS`, WFS `typeName`, a tile source layer. */
  layer: string | null;
  /** A style document naming the source layers of a vector tileset. */
  styleUrl: string | null;
}

/** The service kinds addressed by a `{z}/{x}/{y}` tile template. */
const TILE_TEMPLATE_KINDS = new Set(["xyz", "wmts", "ogc-vector-tiles"]);

export function serviceUrlParameter(search: string): ServiceUrlParameter | null {
  const params = new URLSearchParams(search);
  const kind = params.get("add");
  const rawUrl = params.get("serviceUrl");
  // Only a tile template carries braces to restore. Rewriting them for every
  // kind would corrupt a WMS or ArcGIS URL whose query legitimately encodes a
  // brace, in a signed parameter or token, into one the server never sent.
  const parsed = httpUrl(rawUrl);
  const url =
    parsed && kind && TILE_TEMPLATE_KINDS.has(kind)
      ? parsed.replace(/%7B/gi, "{").replace(/%7D/gi, "}")
      : parsed;
  const styleUrl = httpUrl(params.get("serviceStyle"));
  if (!kind || !SERVICE_KINDS.has(kind)) return null;
  // A vector tileset whose style names its tiles inline is addable from that
  // style alone, since the source layers and the tile template both come out of
  // the same document. So a link carrying only a style is complete, and the
  // dialog opens with an empty tileset field rather than not opening at all.
  if (!url && !(kind === "ogc-vector-tiles" && styleUrl)) return null;
  return {
    kind,
    url: url ?? "",
    layer: params.get("serviceLayer")?.trim() || null,
    styleUrl,
  };
}
/** Vector formats a `?data=` link hands to the vector control by URL instead of downloading here. */
export type RemoteVectorFormat = "geoparquet" | "flatgeobuf";

/** The display name of each {@link RemoteVectorFormat}, for load errors. */
export const REMOTE_VECTOR_FORMAT_LABELS: Record<RemoteVectorFormat, string> = {
  geoparquet: "GeoParquet",
  flatgeobuf: "FlatGeobuf",
};

/**
 * The `dataType` hint naming a 3D Tiles tileset whose URL does not end in
 * `tileset.json`, such as a signed or extensionless tileset endpoint.
 */
export const THREE_D_TILES_DATA_TYPE = "3d-tiles";

export interface RemoteGeoJsonLayer {
  data: FeatureCollection;
  name: string;
  sourcePath: string;
}
export type RemoteData =
  | { kind: "cog"; name: string; url: string }
  | { kind: "pmtiles"; name: string; url: string }
  | { kind: "vector"; name: string; url: string; format: RemoteVectorFormat }
  /** A 3D Tiles tileset, drawn by the active engine's 3D Tiles layer. */
  | { kind: "3d-tiles"; name: string; url: string }
  | { kind: "lidar"; name: string; url: string }
  /** A KML/KMZ document, handed to the host KML importer the way a drop is. */
  | { kind: "kml"; name: string; file: File }
  | { kind: "geojson"; layers: RemoteGeoJsonLayer[] }
  /** A plugin file handler took the file; it adds its own layers. */
  | ({ kind: "handled" } & RemoteFileHandlerResult);

const MAX_ZIP_GEOJSON_BYTES = 250 * 1024 * 1024;

// A `?data=` link points at an arbitrary third-party endpoint, so the response
// is buffered whole before anything about it is known. Refuse an advertised
// length past this ceiling rather than letting a mis-aimed link fill the tab's
// memory. A server that sends no Content-Length (chunked REST responses) is
// still bounded afterwards by the per-entry ZIP caps.
const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;

/** Thrown when a ZIP's GeoJSON payload exceeds the import ceiling. */
export class ZipTooLargeError extends Error {
  constructor() {
    super("The ZIP's GeoJSON files are too large to import safely.");
    this.name = "ZipTooLargeError";
  }
}

function httpUrl(value: string | null): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The STAC catalog, API, or API collection a `?stac=` deep link asks the STAC Catalogs browser to
 * connect to, or null when the parameter is missing or not an http(s) URL.
 */
export function stacUrlParameter(search: string): string | null {
  return httpUrl(new URLSearchParams(search).get("stac"));
}

/** Read remote-layer deep links without claiming the project loader's `url` parameter. */
export function dataUrlParameters(search: string): DataUrlParameter[] | null {
  const params = new URLSearchParams(search);
  const styles = params.getAll("style");
  // Paired with `data` by position, like `style`; an empty or malformed value
  // leaves that entry to be classified from its URL. Whether a well-formed name
  // is known is decided at load time, once plugins have registered.
  const dataTypes = params.getAll("dataType");
  const entries = params
    .getAll("data")
    .map((value, index) => {
      const dataUrl = httpUrl(value);
      if (!dataUrl) return null;
      const hint = dataTypes[index]?.trim().toLowerCase() ?? "";
      if (hint && !isFileHandlerDataType(hint)) {
        console.warn(
          `[GeoLibre] Ignoring the malformed dataType "${hint}" in the ?data= link: ` +
            "use lower-case letters, digits and hyphens, at most 32 characters.",
        );
      }
      return {
        dataUrl,
        styleUrl: httpUrl(styles[index] ?? null),
        dataType: isFileHandlerDataType(hint) ? hint : null,
      };
    })
    .filter((entry): entry is DataUrlParameter => entry !== null);
  return entries.length ? entries : null;
}

export function remoteName(url: string): string {
  const segments = new URL(url).pathname.split("/");
  // An EPT dataset's entry file is always `ept.json`; its folder names it.
  const basename =
    (segments.at(-1)?.toLowerCase() === "ept.json" ? segments.at(-2) : segments.at(-1)) || "data";
  // A literal `%` in the path (`.../100%.tif`) makes decoding throw, which would
  // surface as a raw "URI malformed" instead of this file's own errors.
  let name: string;
  try {
    name = decodeURIComponent(basename);
  } catch {
    name = basename;
  }
  return (
    name
      .replace(/\.copc\.laz$/i, "")
      .replace(
        /\.(?:geojson|json|tiff?|cog|zip|pmtiles|geoparquet|parquet|fgb|flatgeobuf|gpx|las|laz|vpc|kml|kmz)$/i,
        "",
      ) || "data"
  );
}

/**
 * The file name a download carries, for handing it to a plugin file handler:
 * the `Content-Disposition` filename when there is one, else the last path
 * segment. Unlike {@link remoteName} the extension is kept, since a handler
 * filters by it.
 */
export function remoteFileName(url: string, disposition: string | null): string {
  const encoded = disposition?.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i)?.[1];
  const quoted = disposition
    ?.match(/filename\s*=\s*"((?:[^"\\]|\\.)*)"/i)?.[1]
    ?.replace(/\\(.)/g, "$1");
  const bare = disposition?.match(/filename\s*=\s*([^;"]+)/i)?.[1];
  const candidates = [encoded, quoted, bare, new URL(url).pathname.split("/").at(-1)];
  for (const raw of candidates) {
    let name = raw?.trim() ?? "";
    try {
      name = decodeURIComponent(name);
    } catch {
      // Keep the undecoded name, as remoteName does.
    }
    // A name is a base name: no directories, no control characters, and at
    // most 255 characters, keeping the end so the extension survives.
    name = name
      .split(/[\\/]/)
      .at(-1)!
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(-255);
    if (name) return name;
  }
  return "data";
}

function extension(url: string): string {
  return new URL(url).pathname.split(".").pop()?.toLowerCase() ?? "";
}

function parseFeatureCollection(text: string, source: string): FeatureCollection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${source} does not contain valid JSON.`, { cause: error });
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { type?: unknown }).type !== "FeatureCollection" ||
    !Array.isArray((parsed as { features?: unknown }).features)
  ) {
    throw new Error(`${source} is not a GeoJSON FeatureCollection.`);
  }
  return parsed as FeatureCollection;
}

async function fetchOk(url: string, signal: AbortSignal | undefined, fetchImpl: typeof fetch) {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      signal,
      headers: { Accept: "application/geo+json, application/json, application/zip, */*;q=0.8" },
    });
  } catch (error) {
    if (
      error instanceof DOMException &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    ) {
      throw error;
    }
    throw new Error(`Could not fetch ${url}. The server may be unreachable or blocking CORS.`, {
      cause: error,
    });
  }
  if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}.`);
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `${url} is too large to open from a URL (${Math.round(advertised / (1024 * 1024))} MB).`,
    );
  }
  return response;
}

/**
 * Buffer the response body, enforcing the ceiling as it streams so a server
 * that advertises no `Content-Length` (a chunked REST response, or one aimed at
 * exhausting the tab) is cut off at the limit rather than after the whole
 * payload has been read. Falls back to `arrayBuffer()` for a response with no
 * readable stream.
 */
export async function readCappedBytes(response: Response, url: string): Promise<Uint8Array> {
  const tooLarge = () => new Error(`${url} is too large to open from a URL.`);
  const body = response.body;
  if (!body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_DOWNLOAD_BYTES) throw tooLarge();
    return bytes;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return concatChunks(chunks, total);
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/**
 * Unzip the archive's GeoJSON members off the main thread, so a near-ceiling
 * archive does not freeze the UI while it inflates.
 *
 * The streaming API is used rather than `unzip()` so the ceiling is enforced on
 * the bytes as they are produced: an entry's declared `originalSize` is the
 * archive's own claim, and a hostile ZIP is free to understate it, so a check
 * made only once every entry is materialized would run after the memory it was
 * meant to prevent had already been allocated. The declared size is still
 * consulted first, as the cheap way to reject an honestly-large archive before
 * inflating anything.
 */
function unzipGeoJsonEntries(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    const entries: Record<string, Uint8Array> = {};
    const reading = new Set<UnzipFile>();
    let total = 0;
    let pending = 0;
    let pushed = false;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      // Stop the workers still inflating the other entries; without this they
      // keep producing the very bytes the ceiling just refused.
      for (const file of reading) file.terminate?.();
      reject(error);
    };
    const finishIfDone = () => {
      if (!settled && pushed && pending === 0) {
        settled = true;
        resolve(entries);
      }
    };

    const unzipper = new Unzip((file) => {
      if (file.name.endsWith("/") || !/\.(?:geojson|json)$/i.test(file.name)) return;
      const declared = file.originalSize ?? 0;
      if (declared > MAX_ZIP_GEOJSON_BYTES || total + declared > MAX_ZIP_GEOJSON_BYTES) {
        fail(new ZipTooLargeError());
        return;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      pending += 1;
      reading.add(file);
      file.ondata = (error, chunk, final) => {
        if (settled) return;
        if (error) {
          fail(error);
          return;
        }
        total += chunk.length;
        if (total > MAX_ZIP_GEOJSON_BYTES) {
          fail(new ZipTooLargeError());
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
        if (final) {
          reading.delete(file);
          entries[file.name] = concatChunks(chunks, size);
          pending -= 1;
          finishIfDone();
        }
      };
      file.start();
    });
    unzipper.register(AsyncUnzipInflate);
    unzipper.register(UnzipPassThrough);
    unzipper.push(bytes, true);
    pushed = true;
    finishIfDone();
  });
}

/**
 * Whether a URL names a 3D Tiles tileset. Its entry document is conventionally
 * `tileset.json`, which would otherwise be downloaded and refused as GeoJSON.
 */
export function isThreeDTilesUrl(url: string): boolean {
  return new URL(url).pathname.toLowerCase().endsWith("/tileset.json");
}

/** A tileset's entry file is always `tileset.json`, so its folder names it. */
function threeDTilesName(url: string): string {
  const segments = new URL(url).pathname.split("/").filter(Boolean);
  const folder = segments.at(-1)?.toLowerCase() === "tileset.json" ? segments.at(-2) : undefined;
  if (!folder) return remoteName(url);
  try {
    return decodeURIComponent(folder);
  } catch {
    return folder;
  }
}

/**
 * Whether a URL names a point cloud the LiDAR control streams itself: a LAS/LAZ
 * (including COPC) file, an Entwine Point Tile dataset's `ept.json`, or a
 * virtual point cloud (`.vpc`) that lists many COPC or EPT tiles.
 */
function isLidarUrl(url: string): boolean {
  const pathname = new URL(url).pathname.toLowerCase();
  return /\.(?:las|laz|vpc)$/.test(pathname) || pathname.endsWith("/ept.json");
}

/**
 * Whether maplibre-gl-lidar streams this URL by viewport rather than
 * downloading it whole. Mirrors the routing at the top of its (unexported)
 * `loadPointCloud`, string tests included; see docs/maintenance.md.
 */
export function isStreamedLidarUrl(url: string): boolean {
  return (
    url.endsWith("/ept.json") ||
    url.includes("/ept.json?") ||
    /\.copc\./i.test(url) ||
    /\.vpc(?:$|[?#])/i.test(url)
  );
}

/**
 * A point cloud the LiDAR control downloads whole bypasses `readCappedBytes`,
 * so ask for its size with a one-byte range request first and refuse one past
 * the same ceiling as any other `?data=` download. The probe only ever refuses
 * a load it knows would fail or is too large: `Range` forces a CORS preflight
 * that a plain download endpoint may reject, and maplibre-gl-lidar falls back
 * to a plain GET in that case, so a probe that cannot get through (or a server
 * that reports no size) lets the load go ahead, as the Add LiDAR Layer panel
 * would.
 */
async function checkLidarDownloadSize(
  url: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal, headers: { Range: "bytes=0-0" } });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return;
  }
  // A server that ignores the range answers with the whole file; stop it here.
  await response.body?.cancel().catch(() => {});
  // 416: the server rejects the range itself, which says nothing of the file.
  if (response.status === 416) return;
  if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}.`);
  const total = response.headers.get("content-range")?.match(/\/(\d+)\s*$/)?.[1];
  const size = total
    ? Number(total)
    : response.status === 200
      ? Number(response.headers.get("content-length"))
      : NaN;
  if (Number.isFinite(size) && size > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `${url} is too large to open from a URL (${Math.round(size / (1024 * 1024))} MB). ` +
        "Convert it to COPC so it can be streamed instead.",
    );
  }
}

/**
 * Whether a download is a KML or KMZ document: by the URL's extension, a
 * Google Earth media type, or a `.kml`/`.kmz` attachment name (an endpoint
 * without a suffix).
 *
 * @param ext - The URL path's lower-cased extension.
 * @param contentType - The lower-cased `Content-Type` header.
 * @param disposition - The lower-cased `Content-Disposition` header.
 * @returns True when the payload should go to the KML importer.
 */
export function isKmlDownload(ext: string, contentType: string, disposition: string): boolean {
  return (
    ext === "kml" ||
    ext === "kmz" ||
    contentType.includes("vnd.google-earth.km") ||
    /filename\*?=[^;]*\.km[lz](?:[;"']|$)/i.test(disposition)
  );
}

/**
 * Classify or fetch a supported data URL into startup-loadable layers. A
 * `dataType` hint overrides classification by the URL's path.
 */
export async function fetchRemoteData(
  url: string,
  options: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    dataType?: DataTypeHint | null;
    /**
     * Plugin file handlers to offer the download to. Left out, the load never
     * reaches a handler.
     */
    fileHandlers?: DataUrlFileHandlers;
    /** Whether a style accompanies the URL, which a plugin hint cannot take. */
    hasStyle?: boolean;
  } = {},
): Promise<RemoteData> {
  const { fileHandlers } = options;
  // A plugin's hint skips detection. `lidar` and `3d-tiles` are built in and
  // never reach a handler.
  let hinted: ReturnType<DataUrlFileHandlers["forDataType"]>;
  if (
    fileHandlers &&
    options.dataType &&
    options.dataType !== "lidar" &&
    options.dataType !== THREE_D_TILES_DATA_TYPE
  ) {
    await waitForReady(fileHandlers.ready, options.signal);
    hinted = fileHandlers.forDataType(options.dataType);
  }
  if (hinted) {
    // Before downloading anything: a plugin opens the file itself, so a style has nothing to apply to.
    if (options.hasStyle) throw new Error(STYLE_WITH_HANDLER_MESSAGE);
    const response = await fetchOk(url, options.signal, options.fetchImpl ?? fetch);
    const bytes = await readCappedBytes(response, url);
    const name = remoteFileName(url, response.headers.get("content-disposition"));
    return { kind: "handled", ...(await openRemoteFileWithHandler(hinted, name, bytes)) };
  }
  if (options.dataType === THREE_D_TILES_DATA_TYPE || isThreeDTilesUrl(url)) {
    return { kind: "3d-tiles", name: threeDTilesName(url), url };
  }
  if (options.dataType === "lidar" || isLidarUrl(url)) {
    if (!isStreamedLidarUrl(url)) {
      await checkLidarDownloadSize(url, options.signal, options.fetchImpl ?? fetch);
    }
    return { kind: "lidar", name: remoteName(url), url };
  }
  const ext = extension(url);
  if (["tif", "tiff", "cog"].includes(ext)) return { kind: "cog", name: remoteName(url), url };
  if (ext === "pmtiles") return { kind: "pmtiles", name: remoteName(url), url };
  if (ext === "parquet" || ext === "geoparquet") {
    return { kind: "vector", name: remoteName(url), url, format: "geoparquet" };
  }
  // FlatGeobuf uses the vector control, like GeoParquet.
  if (ext === "fgb" || ext === "flatgeobuf") {
    return { kind: "vector", name: remoteName(url), url, format: "flatgeobuf" };
  }
  if (ext === "gpx") {
    const response = await fetchOk(
      proxyFeedRequestUrl(url),
      options.signal,
      options.fetchImpl ?? fetch,
    );
    const bytes = await readCappedBytes(response, url);
    options.signal?.throwIfAborted();
    const parsed = parseGpxLayer(strFromU8(bytes));
    const groups = [
      { data: parsed.waypoints, key: "waypoints", fallback: "Waypoints" },
      { data: parsed.tracks, key: "tracks", fallback: "Tracks" },
      { data: parsed.routes, key: "routes", fallback: "Routes" },
    ];
    const layers = groups
      .filter((group) => group.data.features.length > 0)
      .map((group) => ({
        data: group.data,
        sourcePath: url,
        name:
          remoteName(url) +
          " " +
          i18next.t("addData.gpx." + group.key, { defaultValue: group.fallback }),
      }));
    if (!layers.length)
      throw new Error(
        i18next.t("addData.gpx.errorNotFound", {
          defaultValue: "The selected GPX layer types were not found.",
        }),
      );
    return { kind: "geojson", layers };
  }
  const response = await fetchOk(url, options.signal, options.fetchImpl ?? fetch);
  const bytes = await readCappedBytes(response, url);
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const disposition = response.headers.get("content-disposition")?.toLowerCase() ?? "";
  // REST export endpoints commonly have no filename suffix. Prefer their HTTP
  // metadata, then verify by the standard PKZIP signatures so a generic
  // `application/octet-stream` response still imports correctly.
  const zipSignature =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08));
  const isZip =
    ext === "zip" ||
    contentType.includes("zip") ||
    /filename\*?=[^;]*\.zip(?:[;"']|$)/i.test(disposition) ||
    zipSignature;
  if (isKmlDownload(ext, contentType, disposition)) {
    // A KMZ is a ZIP too, but of a KML document and its images, not of GeoJSON:
    // it goes to the host KML importer, as a dropped file does. Checked before
    // the plugin offer, which would rename it `.kmz.zip` for a `.zip` handler.
    const name = kmlFileNameFromUrl(url, bytes);
    return { kind: "kml", name: remoteName(url), file: kmlImportFile(name, bytes) };
  }
  if (fileHandlers) {
    await waitForReady(fileHandlers.ready, options.signal);
    const handlers = fileHandlers.list();
    if (handlers.length > 0) {
      let name = remoteFileName(url, response.headers.get("content-disposition"));
      // A file already known to be a zip matches `.zip` handlers whatever the URL calls it.
      if (isZip && !name.toLowerCase().endsWith(".zip")) name = `${name}.zip`;
      const result = await offerRemoteFileToHandlers(name, bytes, handlers);
      if (result.opened.length + result.failed.length > 0) return { kind: "handled", ...result };
    }
  }
  if (!isZip) {
    return {
      kind: "geojson",
      layers: [
        {
          data: parseFeatureCollection(strFromU8(bytes), url),
          name: remoteName(url),
          sourcePath: url,
        },
      ],
    };
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = await unzipGeoJsonEntries(bytes);
  } catch (error) {
    if (error instanceof ZipTooLargeError) throw error;
    throw new Error("The data URL is not a valid ZIP archive.", { cause: error });
  }
  const layers = Object.entries(entries).map(([name, contents]) => ({
    data: parseFeatureCollection(strFromU8(contents), name),
    name: name
      .split("/")
      .pop()!
      .replace(/\.(?:geojson|json)$/i, ""),
    sourcePath: `${url}#${name}`,
  }));
  if (!layers.length) throw new Error("The ZIP archive does not contain any GeoJSON files.");
  return { kind: "geojson", layers };
}

/**
 * Fetch one GeoJSON FeatureCollection from a URL, under the same download cap
 * and error wording as the Add Data URL loader.
 *
 * @param url - Absolute http(s) URL of the GeoJSON document.
 * @param options - Optional abort signal and fetch implementation (tests).
 * @returns The parsed FeatureCollection.
 * @throws When the request fails, the body is too large, or it is not a
 *   GeoJSON FeatureCollection.
 */
export async function fetchRemoteFeatureCollection(
  url: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<FeatureCollection> {
  const response = await fetchOk(url, options.signal, options.fetchImpl ?? fetch);
  const bytes = await readCappedBytes(response, url);
  const collection = parseFeatureCollection(strFromU8(bytes), url);
  // Stricter than the Add Data loaders, which keep their existing leniency:
  // this data goes straight into a layer with no import step to clean it.
  const features: unknown[] = collection.features;
  if (
    !features.every(
      (feature) =>
        typeof feature === "object" &&
        feature !== null &&
        (feature as { type?: unknown }).type === "Feature",
    )
  ) {
    throw new Error(`${url} is not a GeoJSON FeatureCollection.`);
  }
  return collection;
}

export async function fetchRemoteStyle(
  url: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<unknown> {
  const response = await fetchOk(url, options.signal, options.fetchImpl ?? fetch);
  // A `?style=` URL is as arbitrary as `?data=`, so it gets the same capped read
  // rather than buffering whatever the server chooses to stream.
  const text = strFromU8(await readCappedBytes(response, url));
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`The style at ${url} is not valid JSON.`, { cause: error });
  }
}

function styleSourceName(value: string): string {
  const basename = value.replaceAll("\\", "/").split("/").pop() ?? value;
  return basename
    .replace(/\.(?:geojson|json)$/i, "")
    .trim()
    .toLowerCase();
}

/**
 * Select the render layers intended for one file in a multi-GeoJSON archive.
 * A Mapbox layer whose `source` matches the GeoJSON filename stem is specific
 * to that file; layers without `source` are shared (labels/background rules,
 * or the backwards-compatible single-style form).
 */
export function mapboxStyleForDataLayer(style: unknown, layerName: string): unknown {
  if (!style || typeof style !== "object") return style;
  const document = style as { layers?: unknown };
  if (!Array.isArray(document.layers)) return style;
  const target = styleSourceName(layerName);
  const hasSourceSpecificLayers = document.layers.some((layer) =>
    Boolean(
      layer &&
      typeof layer === "object" &&
      typeof (layer as { source?: unknown }).source === "string",
    ),
  );
  if (!hasSourceSpecificLayers) return style;

  return {
    ...style,
    layers: document.layers.filter((layer) => {
      if (!layer || typeof layer !== "object") return true;
      const source = (layer as { source?: unknown }).source;
      return typeof source !== "string" || styleSourceName(source) === target;
    }),
  };
}

export interface RasterUrlStyle {
  mode?: "rgb" | "single" | "index";
  index?: string;
  bands?: number[];
  rescale?: [number, number][] | null;
  colormap?: string;
  reversed?: boolean;
  nodata?: number | "auto" | "off";
  opacity?: number;
  gamma?: number;
  stretch?: "linear" | "log" | "sqrt";
}

/** Validate a query-param raster style before passing it to maplibre-gl-raster. */
export function parseRasterUrlStyle(input: unknown): RasterUrlStyle {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("The remote raster style must be a JSON object.");
  }
  const candidate = input as Record<string, unknown>;
  const result: RasterUrlStyle = {};
  if (candidate.mode !== undefined) {
    if (candidate.mode !== "rgb" && candidate.mode !== "single" && candidate.mode !== "index")
      throw new Error("Raster style mode must be rgb, single, or index.");
    result.mode = candidate.mode;
  }
  if (candidate.index !== undefined) {
    if (typeof candidate.index !== "string" || !candidate.index.trim())
      throw new Error("Raster style index must be a non-empty string.");
    result.index = candidate.index;
  }
  if (candidate.bands !== undefined) {
    if (
      !Array.isArray(candidate.bands) ||
      !candidate.bands.length ||
      !candidate.bands.every(
        (band) => typeof band === "number" && Number.isInteger(band) && band > 0,
      )
    )
      throw new Error("Raster style bands must be positive integer band numbers.");
    result.bands = candidate.bands as number[];
  }
  if (candidate.rescale !== undefined) {
    if (candidate.rescale === null) result.rescale = null;
    else if (
      Array.isArray(candidate.rescale) &&
      candidate.rescale.length > 0 &&
      candidate.rescale.every(
        (range) =>
          Array.isArray(range) &&
          range.length === 2 &&
          range.every((value) => typeof value === "number" && Number.isFinite(value)),
      )
    )
      result.rescale = candidate.rescale as [number, number][];
    else throw new Error("Raster style rescale must be null or an array of [min, max] ranges.");
  }
  if (candidate.colormap !== undefined) {
    if (typeof candidate.colormap !== "string" || !candidate.colormap.trim())
      throw new Error("Raster style colormap must be a non-empty string.");
    result.colormap = candidate.colormap;
  }
  if (candidate.reversed !== undefined) {
    if (typeof candidate.reversed !== "boolean")
      throw new Error("Raster style reversed must be boolean.");
    result.reversed = candidate.reversed;
  }
  if (candidate.nodata !== undefined) {
    if (
      candidate.nodata !== "auto" &&
      candidate.nodata !== "off" &&
      !(typeof candidate.nodata === "number" && Number.isFinite(candidate.nodata))
    )
      throw new Error("Raster style nodata must be auto, off, or a finite number.");
    result.nodata = candidate.nodata as RasterUrlStyle["nodata"];
  }
  if (candidate.opacity !== undefined) {
    if (
      typeof candidate.opacity !== "number" ||
      !Number.isFinite(candidate.opacity) ||
      candidate.opacity < 0 ||
      candidate.opacity > 1
    )
      throw new Error("Raster style opacity must be between 0 and 1.");
    result.opacity = candidate.opacity;
  }
  if (candidate.gamma !== undefined) {
    if (
      typeof candidate.gamma !== "number" ||
      !Number.isFinite(candidate.gamma) ||
      candidate.gamma <= 0
    )
      throw new Error("Raster style gamma must be greater than zero.");
    result.gamma = candidate.gamma;
  }
  if (candidate.stretch !== undefined) {
    if (
      candidate.stretch !== "linear" &&
      candidate.stretch !== "log" &&
      candidate.stretch !== "sqrt"
    )
      throw new Error("Raster style stretch must be linear, log, or sqrt.");
    result.stretch = candidate.stretch;
  }
  if (Object.keys(result).length === 0) {
    throw new Error("The remote raster style does not contain any supported raster fields.");
  }
  return result;
}

/** The URL a `pmtiles://` protocol address reads, or the value unchanged. */
function withoutPmtilesScheme(value: unknown): unknown {
  return typeof value === "string" && value.startsWith("pmtiles://")
    ? value.slice("pmtiles://".length)
    : value;
}

/**
 * Whether a store layer records the given URL as the data it was loaded from.
 * A PMTiles layer records its archive behind the `pmtiles://` protocol, so the
 * scheme is ignored on both sides.
 *
 * @param layer - The store layer.
 * @param url - The URL the load used.
 * @returns True when the layer's source path or source URL names `url`.
 */
export function layerPointsAt(layer: Pick<GeoLibreLayer, "source" | "sourcePath">, url: string) {
  const target = withoutPmtilesScheme(url);
  if (withoutPmtilesScheme(layer.sourcePath) === target) return true;
  const source = layer.source as { url?: unknown };
  return withoutPmtilesScheme(source.url) === target;
}

/**
 * Loads every entry of a repeated `?data=` link in order, keeping the layers
 * of the entries that load when others fail, so one bad entry does not take
 * the rest of the link down. The batch rejects only when no entry produced a
 * layer (with the first error, the others still reported), or when the load
 * was aborted, which also takes back the layers already added.
 *
 * @param entries - The link's entries, in link order.
 * @param load - Loads one entry, resolving to the ids of the layers it added.
 * @param options.removeLayer - Removes one added layer (on abort).
 * @param options.onEntryError - Reports one failed entry.
 * @returns The ids of every layer the batch added.
 */
export async function loadDataUrlBatch<Entry>(
  entries: readonly Entry[],
  load: (entry: Entry) => Promise<string[]>,
  options: { removeLayer: (id: string) => void; onEntryError: (error: unknown) => void },
): Promise<string[]> {
  const layerIds: string[] = [];
  const errors: unknown[] = [];
  for (const entry of entries) {
    try {
      layerIds.push(...(await load(entry)));
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        for (const layerId of layerIds) options.removeLayer(layerId);
        throw error;
      }
      errors.push(error);
    }
  }
  if (errors.length > 0 && layerIds.length === 0) {
    // The first failure becomes the link's own error; the rest still show.
    for (const error of errors.slice(1)) options.onEntryError(error);
    throw errors[0];
  }
  for (const error of errors) options.onEntryError(error);
  return layerIds;
}

type Bounds = [number, number, number, number];

/**
 * The combined extent of the layers to frame, or `pending` while a COG among
 * them that is still in the store has not reported its extent yet.
 *
 * @param layers - The store's layers.
 * @param fitLayerIds - The ids to frame.
 * @param waitForAll - Whether a COG without an extent should hold the fit back.
 * @param boundsOf - A layer's extent, or null while it is unknown.
 * @returns The union of the known extents, null when none is known, or `pending`.
 */
export function dataUrlFitBounds(
  layers: readonly GeoLibreLayer[],
  fitLayerIds: readonly string[],
  waitForAll: boolean,
  boundsOf: (layer: GeoLibreLayer) => Bounds | null,
): Bounds | null | "pending" {
  const bounds: Bounds[] = [];
  for (const layer of layers) {
    if (!fitLayerIds.includes(layer.id)) continue;
    const box = boundsOf(layer);
    if (box) bounds.push(box);
    // Only a COG learns its extent after it is added (from its header, as it
    // first renders); any other layer without one never gets it, so it must
    // not hold the fit back. Nor does a COG that failed to load.
    else if (waitForAll && layer.type === "cog" && !layer.metadata.error) return "pending";
  }
  if (!bounds.length) return null;
  // Short way round the antimeridian, not a plain min/max (GeoLibre#3469).
  return unionLonLatExtents(bounds);
}

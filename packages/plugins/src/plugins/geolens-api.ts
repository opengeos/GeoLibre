/**
 * GeoLens (https://getgeolens.com) API client.
 *
 * GeoLens is a self-hosted spatial catalog + map builder (FastAPI + PostGIS)
 * that serves its datasets over open standards GeoLibre already speaks:
 *
 *  - **Search** — `GET /api/search/datasets/?q=…` returns an OGC-Records-shaped
 *    `FeatureCollection`, one feature per dataset, with `record_type`,
 *    `geometry_type`, `band_count`, and a bbox polygon. This is GeoLens's
 *    differentiator over plain OGC/STAC (fuzzy + optional semantic ranking).
 *  - **Vector tiles** — signed XYZ MVT at
 *    `/api/tiles/{table_path}/{z}/{x}/{y}.pbf?sig&exp&scope`. The `{table_path}`
 *    is `data.{table}` and doubles as the MVT source-layer name, where `{table}`
 *    is the scope minus any `:{partition}` suffix (see {@link tileTableName}).
 *    Tiles need a short-lived HMAC token from `/api/tiles/token/{dataset_id}/`
 *    — so a static URL is not enough; the caller must re-mint before
 *    `expires_in` elapses.
 *  - **OGC API Features** — `GET /api/collections/{id}/items` is a plain
 *    (paginated) GeoJSON `FeatureCollection`, the fallback for a full-feature
 *    load.
 *  - **STAC 1.0** — `/api/stac` catalog + `/api/stac/collections`, the natural
 *    path for raster/COG datasets.
 *  - **Feature editing** — `POST /api/datasets/{id}/features/` and
 *    `PUT`/`PATCH`/`DELETE /api/datasets/{id}/features/{gid}` write single
 *    features back to PostGIS. There is no bulk/transaction endpoint, so an
 *    edited layer is saved as one request per changed feature (see
 *    {@link applyFeatureEdits}). Writes always need credentials, and the
 *    deployment must have `enable_dataset_editing` on (see
 *    {@link fetchCapabilities}).
 *
 * This module is deliberately DOM-free and framework-free so it can be unit
 * tested under `node --test`; everything that touches the map or the document
 * lives in `maplibre-geolens.ts`. The `fetchImpl` is injected (mirrors
 * `SourceCoopFetch` in `source-coop-api.ts`) so tests need no real server.
 */

import { GEOMETRY_EDIT_FID_PROPERTY } from "./geo-editor-geometry";

/** How a dataset connects to the API, resolved from the base URL + optional key. */
export interface GeoLensClientOptions {
  /** Server root, e.g. `https://demo.getgeolens.com` (no trailing slash). */
  baseUrl: string;
  /** Optional API key, sent as `X-Api-Key` for private datasets. */
  apiKey?: string;
}

/** One dataset in a GeoLens catalog, normalized from a search feature. */
export interface GeoLensDataset {
  id: string;
  title: string;
  description: string;
  keywords: string[];
  /** Raw GeoLens type, e.g. `vector_dataset` / `raster_dataset`. */
  recordType: string | null;
  geometryType: string | null;
  bandCount: number | null;
  featureCount: number | null;
  license: string | null;
  /** `[minLon, minLat, maxLon, maxLat]`, or null when unknown. */
  bbox: [number, number, number, number] | null;
  /** Vector data → add as vector tiles / OGC Features. */
  isVector: boolean;
  /** Raster data → add via STAC / COG. */
  isRaster: boolean;
}

/** A short-lived, HMAC-signed, per-dataset vector-tile token. */
export interface GeoLensTileToken {
  /** `vector` or `raster`. */
  kind: string;
  sig: string;
  /** Absolute expiry, unix seconds. */
  exp: number;
  /**
   * The tile `scope` param, verbatim. It is the table name without the `data.`
   * prefix, and since GeoLens 1.20 may carry a `:{partition}` suffix that must
   * not reach the URL path (see {@link tileTableName}).
   */
  scope: string;
  /** Seconds until `exp` at mint time — schedule the refresh off this. */
  expiresIn: number;
}

/** A signed vector-tile template plus its MVT source-layer name. */
export interface GeoLensVectorTiles {
  /** `{z}/{x}/{y}` MVT template with the signature query appended. */
  tiles: string;
  /** MapLibre `source-layer`, i.e. `data.{table}` (the scope without a partition). */
  sourceLayer: string;
}

/**
 * A server-rendered raster-tile source (Titiler PNG). Unlike a vector token,
 * the raster token carries no signature or expiry: GeoLens authorizes each
 * `/raster-tiles/…png` request itself, so the URL needs no refresh. A public
 * dataset renders anonymously; a private one renders when the browser carries a
 * GeoLens session cookie or embed token for the same origin.
 *
 * An API-key-only private raster also renders: MapLibre issues the tile image
 * requests itself, so the key cannot ride along the way it does on this
 * module's fetch calls, and `maplibre-geolens.ts` instead attaches `X-Api-Key`
 * through MapLibre's `transformRequest` hook, scoped to exactly that raster's
 * tile-URL prefix (see `registerRasterApiKey` there).
 */
export interface GeoLensRasterTiles {
  /** Absolute `{z}/{x}/{y}.png` XYZ template. */
  tiles: string;
  /** `[minLon, minLat, maxLon, maxLat]`, or null when unknown. */
  bounds: [number, number, number, number] | null;
  minzoom: number;
  maxzoom: number;
  tileSize: number;
}

/** Minimal response shape, so tests can stub the network without a DOM. */
export interface GeoLensHttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** Minimal fetch shape. Mirrors `SourceCoopFetch` in `source-coop-api.ts`. */
export type GeoLensFetch = (
  url: string,
  init?: {
    /** Defaults to GET; the feature-editing calls set POST/PUT/PATCH/DELETE. */
    method?: string;
    headers?: Record<string, string>;
    /**
     * Request body: serialized JSON for the feature-editing and manifest calls,
     * or multipart form data for a file upload (the transport sets its boundary).
     */
    body?: string | FormData;
    signal?: AbortSignal;
  },
) => Promise<GeoLensHttpResponse>;

/** The platform `fetch`, narrowed to the subset of `Response` this client uses. */
const platformGeoLensFetch: GeoLensFetch = (url, init) =>
  fetch(url, init) as unknown as Promise<GeoLensHttpResponse>;

/**
 * The active default transport.
 *
 * Browser builds keep the platform `fetch`. The desktop host may replace this
 * with Tauri's native HTTP transport for the built-in GeoLens service, whose
 * origin allowlist cannot reliably cover every WebView origin.
 */
let geoLensFetch: GeoLensFetch = platformGeoLensFetch;

/** The default transport used by the plugin, resolved lazily for host overrides. */
export const defaultGeoLensFetch: GeoLensFetch = (url, init) => geoLensFetch(url, init);

/** Override the plugin's default transport (used by the desktop host and tests). */
export function setGeoLensFetch(fetchImpl: GeoLensFetch): void {
  geoLensFetch = fetchImpl;
}

/** Restore the platform-fetch transport (used to isolate tests). */
export function resetGeoLensFetch(): void {
  geoLensFetch = platformGeoLensFetch;
}

/**
 * Route the given hosts through a special transport and leave every other
 * GeoLens deployment on the fallback transport.
 */
export function createGeoLensHostFetch(
  nativeHosts: Iterable<string>,
  nativeFetch: GeoLensFetch,
  fallbackFetch: GeoLensFetch = platformGeoLensFetch,
): GeoLensFetch {
  const hosts = new Set(nativeHosts);
  return (url, init) => {
    let host: string | null = null;
    try {
      host = new URL(url).host;
    } catch {
      // The client validates HTTP(S) URLs before calling its transport.
    }
    return (host && hosts.has(host) ? nativeFetch : fallbackFetch)(url, init);
  };
}

/** Only http(s) URLs may ever reach the map or a token mint. */
const HTTP_URL_RE = /^https?:\/\//i;
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * Normalize a user-entered server URL: trim, default the scheme to https, and
 * drop a trailing slash so path joins never double up. Remote servers must use
 * HTTPS; HTTP is accepted only for loopback development. Returns "" for blank
 * or unsafe/invalid URLs.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const withScheme = EXPLICIT_SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (
      parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))
    ) {
      return "";
    }
  } catch {
    return "";
  }
  return withScheme.replace(/\/+$/, "");
}

/** Auth headers for a request — an API key becomes `X-Api-Key`. */
/** GeoLens accepts the API key in this header (it also honors `Authorization`). */
export const GEOLENS_API_KEY_HEADER = "X-Api-Key";

export function authHeaders(options: GeoLensClientOptions): Record<string, string> {
  const key = options.apiKey?.trim();
  return key ? { [GEOLENS_API_KEY_HEADER]: key } : {};
}

/**
 * The prefix of a tile URL template: everything before the first `{z}`/`{x}`/`{y}`
 * placeholder.
 *
 * Used as the match key when attaching credentials to MapLibre-issued raster
 * tile requests, so a key is scoped to the exact endpoint that produced it
 * rather than to a whole origin.
 */
export function tileUrlPrefix(template: string): string {
  const brace = template.indexOf("{");
  return brace === -1 ? template : template.slice(0, brace);
}

/** The store-layer fields needed to re-key restored GeoLens raster layers. */
export interface GeoLensRasterLayerLike {
  metadata?: Record<string, unknown> | null;
  source?: { tiles?: unknown } | null;
}

/**
 * Tile templates of GeoLens raster layers already on the map that belong to
 * `baseUrl`.
 *
 * API keys are held in memory only, so a restored project (or a
 * deactivate/reactivate cycle) leaves private raster layers in the store with
 * no registered credential, and the Add button is disabled for them because
 * they are already present. Re-registering these templates at connect time is
 * what lets the key the user just entered reach those layers' tile requests.
 */
export function rasterTemplatesForServer(
  layers: readonly GeoLensRasterLayerLike[],
  baseUrl: string,
): string[] {
  const out: string[] = [];
  for (const layer of layers) {
    const md = layer.metadata;
    if (!md || md.sourceKind !== "geolens-raster-tiles" || md.geolensBaseUrl !== baseUrl) {
      continue;
    }
    const tiles = layer.source?.tiles;
    const first = Array.isArray(tiles) ? tiles[0] : undefined;
    if (typeof first === "string" && first) out.push(first);
  }
  return out;
}

/**
 * Compute `[minLon, minLat, maxLon, maxLat]` from a GeoJSON geometry (GeoLens
 * search features carry a bbox polygon). Returns null when there are no finite
 * coordinates — a degenerate extent is worse than none, since `fitBounds`
 * would jump the camera somewhere meaningless.
 */
export function bboxFromGeometry(geometry: unknown): [number, number, number, number] | null {
  if (!geometry || typeof geometry !== "object") return null;
  const coords = (geometry as { coordinates?: unknown }).coordinates;
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      if (node.length >= 2 && typeof node[0] === "number" && typeof node[1] === "number") {
        const [lon, lat] = node as [number, number];
        if (Number.isFinite(lon) && Number.isFinite(lat)) {
          if (lon < minLon) minLon = lon;
          if (lat < minLat) minLat = lat;
          if (lon > maxLon) maxLon = lon;
          if (lat > maxLat) maxLat = lat;
        }
      } else {
        for (const child of node) walk(child);
      }
    }
  };
  walk(coords);
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) return null;
  return [minLon, minLat, maxLon, maxLat];
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Normalize one GeoLens search feature into a {@link GeoLensDataset}. A dataset
 * is treated as raster when GeoLens says so or when it reports bands; vector
 * otherwise (the common case, and the one the vector-tile path serves).
 */
export function parseDataset(feature: unknown): GeoLensDataset | null {
  if (!feature || typeof feature !== "object") return null;
  const f = feature as { id?: unknown; geometry?: unknown; properties?: unknown };
  const id = asString(f.id);
  if (!id) return null;
  const props = (f.properties ?? {}) as Record<string, unknown>;
  const recordType = asString(props.record_type);
  const geometryType = asString(props.geometry_type);
  const bandCount = asNumber(props.band_count);
  const keywords = Array.isArray(props.keywords)
    ? props.keywords.filter((k): k is string => typeof k === "string")
    : [];
  const isRaster = (recordType?.includes("raster") ?? false) || (bandCount ?? 0) > 0;
  const isVector = !isRaster;
  return {
    id,
    title: asString(props.title) ?? id,
    description: asString(props.description) ?? "",
    keywords,
    recordType,
    geometryType,
    bandCount,
    featureCount: asNumber(props.feature_count),
    license: asString(props.license),
    bbox: bboxFromGeometry(f.geometry),
    isVector,
    isRaster,
  };
}

async function getJson(
  url: string,
  options: GeoLensClientOptions,
  fetchImpl: GeoLensFetch,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!HTTP_URL_RE.test(url)) throw new Error("GeoLens URL must be http(s)");
  const res = await fetchImpl(url, { headers: authHeaders(options), signal });
  if (!res.ok) throw new Error(`GeoLens request failed (HTTP ${res.status})`);
  return res.json();
}

/**
 * Search a GeoLens catalog. A blank query lists the catalog. Returns normalized
 * datasets; the raw `FeatureCollection` shape is validated rather than trusted.
 */
export async function searchDatasets(
  options: GeoLensClientOptions,
  query: string,
  limit: number,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensDataset[]> {
  const params = new URLSearchParams();
  const q = query.trim();
  if (q) params.set("q", q);
  params.set("limit", String(limit));
  const url = `${options.baseUrl}/api/search/datasets/?${params.toString()}`;
  const body = await getJson(url, options, fetchImpl, signal);
  const features = (body as { features?: unknown }).features;
  if (!Array.isArray(features)) throw new Error("GeoLens search returned no features");
  return features.map(parseDataset).filter((d): d is GeoLensDataset => d !== null);
}

/**
 * Mint a signed vector-tile token for one dataset. Anonymous for public
 * datasets; an API key unlocks private ones. The returned {@link GeoLensTileToken}
 * carries `expiresIn` — the caller schedules a re-mint before it lapses.
 */
export async function mintTileToken(
  options: GeoLensClientOptions,
  datasetId: string,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensTileToken> {
  const url = `${options.baseUrl}/api/tiles/token/${encodeURIComponent(datasetId)}/`;
  const body = (await getJson(url, options, fetchImpl, signal)) as Record<string, unknown>;
  const sig = asString(body.sig);
  const scope = asString(body.scope);
  const exp = asNumber(body.exp);
  if (!sig || !scope || exp === null) {
    throw new Error("GeoLens tile token response was malformed");
  }
  return {
    kind: asString(body.kind) ?? "vector",
    sig,
    exp,
    scope,
    expiresIn: asNumber(body.expires_in) ?? 0,
  };
}

/**
 * Reduce a tile token's `scope` to the table name that belongs in the URL path.
 *
 * GeoLens 1.20 started partitioning dataset tables and mints scopes of the form
 * `{table}:{partition}` (e.g. `nyc_subway_lines_mta:p0`). The partition selector
 * belongs in the `scope` query parameter only: the path segment is a real
 * PostgreSQL identifier, and a `:` in it makes the tile service reject the
 * request with `400 Invalid table name`. The MVT layer the server emits is named
 * after the stripped table too, so the source-layer has to match.
 *
 * A pre-1.20 scope has no colon and passes through unchanged.
 *
 * @param scope - The `scope` value from a {@link GeoLensTileToken}.
 * @returns The table name without any partition suffix.
 */
export function tileTableName(scope: string): string {
  const colon = scope.indexOf(":");
  return colon === -1 ? scope : scope.slice(0, colon);
}

/**
 * Build the signed `{z}/{x}/{y}` MVT template and its source-layer from a token.
 * The `{z}/{x}/{y}` braces are MapLibre placeholders and stay literal; only the
 * query values are encoded. The path carries the bare table name (see
 * {@link tileTableName}) while `scope` keeps the token's value verbatim, since
 * that is what the signature was minted over.
 */
export function vectorTileTemplate(
  options: GeoLensClientOptions,
  token: GeoLensTileToken,
  columns?: Iterable<string>,
): GeoLensVectorTiles {
  const table = `data.${tileTableName(token.scope)}`;
  const params = new URLSearchParams({
    sig: token.sig,
    exp: String(token.exp),
    scope: token.scope,
  });
  const cols = columns ? normalizeTileColumns(columns) : [];
  if (cols.length > 0) params.set(GEOLENS_TILE_COLUMNS_PARAM, cols.join(","));
  return {
    tiles: `${options.baseUrl}/api/tiles/${table}/{z}/{x}/{y}.pbf?${params.toString()}`,
    sourceLayer: table,
  };
}

/**
 * Query parameter that opts individual attribute columns into the MVT.
 *
 * GeoLens projects **no** attribute columns below zoom 10 by default (its tile
 * service's `_DEFAULT_NO_ATTR_BELOW_ZOOM`) to bound tile size for wide tables,
 * so a dataset viewed at world/basin zoom hands MapLibre features whose
 * `properties` is `{}`. Everything that reads a tile layer's attributes off the
 * map — categorized/graduated styling, the Time Slider bind dialog, labels,
 * popups — then sees nothing to work with and reports the layer as having no
 * usable fields. `cols=` is the server's documented runtime opt-in: the listed
 * columns are unioned in at *every* zoom, and are validated server-side against
 * the dataset's real columns, so an unknown name is dropped rather than
 * erroring the tile.
 *
 * Signature validation ignores unknown/extra parameters, so this rides along
 * with a signed token the same way {@link GEOLENS_TILE_VERSION_PARAM} does.
 */
export const GEOLENS_TILE_COLUMNS_PARAM = "cols";

/**
 * Column names GeoLens accepts. Mirrors its `_COLUMN_NAME_RE`; the server drops
 * anything else, so filtering here keeps the cache key (and the URL) clean
 * rather than adding a defense.
 */
const TILE_COLUMN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Normalize column names for `cols=`: valid identifiers only, deduplicated and
 * sorted.
 *
 * The sort is not cosmetic. GeoLens keys its tile cache on the normalized
 * parameter (`parse_cols_param` sorts and dedupes there too), so `cols=a,b` and
 * `cols=b,a` are the same entry server-side while being two different URLs to
 * MapLibre and the browser cache — emitting a stable order keeps one tile to
 * one URL.
 *
 * @param names - Candidate column names, in any order.
 * @returns Sorted, deduplicated, valid column names.
 */
export function normalizeTileColumns(names: Iterable<string>): string[] {
  const valid = new Set<string>();
  for (const name of names) {
    if (typeof name !== "string") continue;
    const trimmed = name.trim();
    if (TILE_COLUMN_NAME_RE.test(trimmed)) valid.add(trimmed);
  }
  return [...valid].sort();
}

/**
 * Read the columns a signed tile template currently opts into, so a caller can
 * tell whether it needs restamping without rebuilding the URL.
 *
 * @param template - A tile template built by {@link vectorTileTemplate}.
 * @returns The normalized column names, or an empty array when there are none.
 */
export function tileColumnsOf(template: string): string[] {
  const split = template.indexOf("?");
  if (split === -1) return [];
  const raw = new URLSearchParams(template.slice(split + 1)).get(GEOLENS_TILE_COLUMNS_PARAM);
  return raw ? normalizeTileColumns(raw.split(",")) : [];
}

/**
 * Stamp (or clear) the `cols=` opt-in on an existing signed tile template,
 * leaving the signature and the literal `{z}/{x}/{y}` path placeholders alone.
 *
 * Used when the set of attributes a layer needs changes after it was added —
 * the user styles by an attribute, binds it to the Time Slider — so the tiles
 * can start carrying that column without re-minting the token.
 *
 * @param template - The current tile template.
 * @param columns - The columns to request; empty removes the parameter.
 * @returns The restamped template.
 */
export function withTileColumns(template: string, columns: Iterable<string>): string {
  const cols = normalizeTileColumns(columns);
  const split = template.indexOf("?");
  if (split === -1) {
    // Encoded through URLSearchParams like every other branch: the URL is the
    // tile cache key, so `cols` must serialize identically however it was added.
    return cols.length === 0
      ? template
      : `${template}?${new URLSearchParams({ [GEOLENS_TILE_COLUMNS_PARAM]: cols.join(",") })}`;
  }
  const params = new URLSearchParams(template.slice(split + 1));
  if (cols.length === 0) params.delete(GEOLENS_TILE_COLUMNS_PARAM);
  else params.set(GEOLENS_TILE_COLUMNS_PARAM, cols.join(","));
  const query = params.toString();
  return query ? `${template.slice(0, split)}?${query}` : template.slice(0, split);
}

/**
 * Query parameter used to force a re-fetch of already-cached tiles.
 *
 * GeoLens issues a **stable** tile token per time bucket: minting again inside
 * the same window returns an identical `sig` and `exp`, so a re-mint alone
 * cannot change the URL — and an unchanged URL is exactly what MapLibre and the
 * browser HTTP cache key on. Signature validation ignores unknown parameters
 * (verified: the same tile returns byte-identical content with and without
 * this one), so adding it is the way to say "fetch this again" after the data
 * behind the tiles has changed.
 */
export const GEOLENS_TILE_VERSION_PARAM = "_v";

/**
 * Stamp a version onto a signed tile template, replacing any previous one, so
 * the URL differs from whatever is cached. Only the query is touched: the
 * `{z}/{x}/{y}` placeholders live in the path and must stay literal.
 */
export function withTileVersion(template: string, version: number | string): string {
  const split = template.indexOf("?");
  if (split === -1) return `${template}?${GEOLENS_TILE_VERSION_PARAM}=${version}`;
  const params = new URLSearchParams(template.slice(split + 1));
  params.set(GEOLENS_TILE_VERSION_PARAM, String(version));
  return `${template.slice(0, split)}?${params.toString()}`;
}

function asBounds(value: unknown): [number, number, number, number] | null {
  if (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return value as [number, number, number, number];
  }
  return null;
}

/**
 * Resolve a raster dataset's server-rendered tile source. Hits the same token
 * endpoint as {@link mintTileToken}, but reads the raster shape: the response
 * carries a relative `tile_url` (the Titiler PNG path) plus bounds and a zoom
 * range. The `tile_url` is joined onto the base URL to give MapLibre an
 * absolute XYZ template. Throws when the dataset is not a raster tile source.
 */
export async function resolveRasterTiles(
  options: GeoLensClientOptions,
  datasetId: string,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensRasterTiles> {
  const url = `${options.baseUrl}/api/tiles/token/${encodeURIComponent(datasetId)}/`;
  const body = (await getJson(url, options, fetchImpl, signal)) as Record<string, unknown>;
  const tileUrl = asString(body.tile_url);
  if (asString(body.kind) !== "raster" || !tileUrl) {
    throw new Error("GeoLens dataset is not a raster tile source");
  }
  // `tile_url` is relative and keeps its literal {z}/{x}/{y} placeholders; a
  // plain join preserves them (they must not be URL-encoded).
  return {
    tiles: `${options.baseUrl}${tileUrl}`,
    bounds: asBounds(body.bounds),
    minzoom: asNumber(body.minzoom) ?? 0,
    maxzoom: asNumber(body.maxzoom) ?? 22,
    tileSize: asNumber(body.tile_size) ?? 256,
  };
}

/** OGC API Features items URL (one GeoJSON page) for a dataset. */
/**
 * A `[minLon, minLat, maxLon, maxLat]` extent to restrict a feature load to,
 * e.g. the current map view.
 */
export type GeoLensBbox = readonly [number, number, number, number];

/** Serialize a bbox for the OGC `bbox` query parameter, clamped to valid ranges. */
export function bboxParam(bbox: GeoLensBbox): string {
  const lon = (v: number): number => Math.min(180, Math.max(-180, v));
  const lat = (v: number): number => Math.min(90, Math.max(-90, v));
  return [lon(bbox[0]), lat(bbox[1]), lon(bbox[2]), lat(bbox[3])].join(",");
}

/**
 * OGC API Features items URL (one GeoJSON page) for a dataset, optionally
 * restricted to a bounding box.
 */
export function itemsUrl(
  options: GeoLensClientOptions,
  datasetId: string,
  limit: number,
  bbox?: GeoLensBbox,
): string {
  const query = `limit=${limit}${bbox ? `&bbox=${encodeURIComponent(bboxParam(bbox))}` : ""}`;
  return `${options.baseUrl}/api/collections/${encodeURIComponent(datasetId)}/items?${query}`;
}

/**
 * The known-safe items page size, used as the last rung of
 * {@link GEOLENS_PAGE_SIZE_LADDER}. GeoLens caps the `limit` query param and
 * **rejects** anything above the cap with HTTP 400 rather than clamping, and
 * the cap is not advertised anywhere a client can read, so the loader probes
 * downward instead of assuming.
 */
export const GEOLENS_PAGE_LIMIT = 100;

/**
 * Page sizes retried, in order, after a server rejects the full requested
 * limit with HTTP 400: GeoLens's OGC items cap (10,000), then the
 * conservative floor every deployment accepts.
 */
const GEOLENS_PAGE_SIZE_LADDER = [10_000, GEOLENS_PAGE_LIMIT];

/**
 * Load up to `limit` features, following OGC API Features `rel=next` links.
 *
 * With a `bbox` the server filters to that extent, so `limit` then caps how many
 * features *in view* are loaded rather than which arbitrary slice of the whole
 * dataset arrives first.
 *
 * The first request asks for all `limit` features at once, so a server whose
 * page cap allows it answers in a single round trip. A server that caps the
 * page size responds one of two ways: clamping servers return a shorter first
 * page plus a `next` link, which the pagination loop follows as usual; GeoLens
 * instead rejects the request with HTTP 400, in which case the loader retries
 * down {@link GEOLENS_PAGE_SIZE_LADDER} until a page size is accepted.
 */
export async function fetchDatasetFeatures(
  options: GeoLensClientOptions,
  datasetId: string,
  limit: number,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
  bbox?: GeoLensBbox,
): Promise<import("geojson").FeatureCollection> {
  if (!HTTP_URL_RE.test(options.baseUrl)) throw new Error("GeoLens URL must be http(s)");
  const base = new URL(options.baseUrl);
  const requested = Math.max(1, Math.floor(limit));
  const pageSizes = [requested, ...GEOLENS_PAGE_SIZE_LADDER.filter((n) => n < requested)];

  for (let attempt = 0; attempt < pageSizes.length; attempt++) {
    const features: import("geojson").Feature[] = [];
    const visited = new Set<string>();
    let nextUrl: string | null = itemsUrl(options, datasetId, pageSizes[attempt], bbox);
    let firstPage: Record<string, unknown> | null = null;
    let pageSizeRejected = false;

    while (nextUrl && features.length < requested && !visited.has(nextUrl)) {
      visited.add(nextUrl);
      const res = await fetchImpl(nextUrl, { headers: authHeaders(options), signal });
      if (!res.ok) {
        // Only a 400 on the *first* request means the page size was refused;
        // one mid-pagination is a real error and must surface, not silently
        // restart the whole download.
        if (res.status === 400 && firstPage === null && attempt < pageSizes.length - 1) {
          pageSizeRejected = true;
          break;
        }
        throw new Error(`GeoLens items request failed (HTTP ${res.status})`);
      }
      const body = (await res.json()) as Record<string, unknown>;
      if (!firstPage) firstPage = body;
      if (!Array.isArray(body.features)) {
        throw new Error("GeoLens items response contained no features");
      }
      // Appended one at a time, not spread: a page can hold more features than
      // the engine accepts as call arguments, and `push(...page)` would throw.
      for (const feature of body.features as import("geojson").Feature[]) {
        if (features.length >= requested) break;
        features.push(feature);
      }

      const links = Array.isArray(body.links) ? body.links : [];
      const next = links.find(
        (link): link is { rel: string; href: string } =>
          !!link &&
          typeof link === "object" &&
          (link as { rel?: unknown }).rel === "next" &&
          typeof (link as { href?: unknown }).href === "string",
      );
      if (next) {
        // A deployment behind a reverse proxy may advertise its *internal*
        // origin in link hrefs (datasets.geolibre.app returns
        // `http://localhost:8080/...` next links), so the href's path + query
        // are rebased onto the configured base URL rather than trusted
        // verbatim. This also keeps every paginated request (and its auth
        // header) on the origin the user connected to.
        const resolvedUrl: URL = new URL(next.href, nextUrl);
        nextUrl = `${base.origin}${resolvedUrl.pathname}${resolvedUrl.search}`;
      } else {
        nextUrl = null;
      }
    }

    if (pageSizeRejected) continue;
    return {
      ...(firstPage ?? {}),
      type: "FeatureCollection",
      features,
    } as import("geojson").FeatureCollection;
  }

  // Unreachable: the final ladder rung either returns or throws above.
  throw new Error("GeoLens items request failed");
}

/** A GeoLens request that got an HTTP error answer (as opposed to no answer). */
export class GeoLensHttpError extends Error {
  override readonly name = "GeoLensHttpError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Read one feature's current server version from the OGC API Features item
 * endpoint (`/api/collections/{id}/items/{gid}`), which serializes it exactly
 * as the items pages do.
 *
 * @returns The feature, or null when the server has no row with that gid.
 * @throws GeoLensHttpError on any other HTTP error; a fetch failure (no
 *   answer at all) propagates as thrown by `fetchImpl`.
 */
export async function fetchDatasetFeature(
  options: GeoLensClientOptions,
  datasetId: string,
  gid: GeoLensGid,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<import("geojson").Feature | null> {
  if (!HTTP_URL_RE.test(options.baseUrl)) throw new Error("GeoLens URL must be http(s)");
  const url = `${options.baseUrl}/api/collections/${encodeURIComponent(datasetId)}/items/${gid}`;
  const res = await fetchImpl(url, { headers: authHeaders(options), signal });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new GeoLensHttpError(`GeoLens item request failed (HTTP ${res.status})`, res.status);
  }
  const body = (await res.json()) as import("geojson").Feature & { links?: unknown };
  const { links: _links, ...feature } = body;
  return feature as import("geojson").Feature;
}

/**
 * The dataset's attribute (field) names, read from a single OGC API Features
 * item. GeoLens exposes no queryables endpoint, but a `limit=1` items request
 * carries a representative feature whose `properties` keys are the fields. Used
 * to populate a vector-tile layer's `metadata.fields` so the host Style panel's
 * attribute dropdowns (3D extrusion height, graduated/categorical color) work —
 * a vector-tile layer has no `geojson` features for the host to read them from.
 */
export async function fetchDatasetFields(
  options: GeoLensClientOptions,
  datasetId: string,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<string[]> {
  const res = await fetchImpl(itemsUrl(options, datasetId, 1), {
    headers: authHeaders(options),
    signal,
  });
  if (!res.ok) throw new Error(`GeoLens items request failed (HTTP ${res.status})`);
  const body = (await res.json()) as {
    features?: Array<{ properties?: Record<string, unknown> | null }>;
  };
  const properties = body.features?.[0]?.properties;
  return properties ? Object.keys(properties) : [];
}

/** The dataset's human-readable detail page on the GeoLens web UI. */
export function datasetPageUrl(options: GeoLensClientOptions, datasetId: string): string {
  return `${options.baseUrl}/datasets/${encodeURIComponent(datasetId)}`;
}

/**
 * Map a GeoLens `geometry_type` (e.g. `MULTIPOLYGON`, `LINESTRING`) to the
 * host's canonical `point | line | polygon` geometry kind, or null when it
 * can't be classified (mixed/unknown). Used to set a vector-tile layer's
 * `metadata.geometryType` so the host knows the geometry without local features.
 */
export function geometryKind(geometryType: string | null): "point" | "line" | "polygon" | null {
  const g = (geometryType ?? "").toUpperCase();
  if (g.includes("POINT")) return "point";
  if (g.includes("LINE")) return "line"; // LINESTRING / MULTILINESTRING
  if (g.includes("POLYGON")) return "polygon";
  return null;
}

// ---------------------------------------------------------------------------
// Feature editing (write-back).
// ---------------------------------------------------------------------------

/**
 * What a GeoLens deployment allows, read from its public settings.
 *
 * `datasetEditing` mirrors the server's `enable_dataset_editing` flag. It is
 * **off by default** (it is off on `datasets.geolibre.app` today), and when it
 * is off every write returns an error — so the UI reads this at connect time
 * and offers saving only when the server would accept it.
 */
export interface GeoLensCapabilities {
  datasetEditing: boolean;
}

/**
 * Read the server's public feature flags. The endpoint needs no credentials.
 *
 * A server that does not expose it (an older deployment, or a proxy that hides
 * `/api/settings`) is reported as "no editing" rather than optimistically
 * enabled: a disabled Save button is a far better failure than one that offers
 * to write and then fails per feature after the user has committed edits.
 */
export async function fetchCapabilities(
  options: GeoLensClientOptions,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensCapabilities> {
  try {
    const body = (await getJson(
      `${options.baseUrl}/api/settings/feature-flags/`,
      options,
      fetchImpl,
      signal,
    )) as Record<string, unknown>;
    return { datasetEditing: body.enable_dataset_editing === true };
  } catch {
    return { datasetEditing: false };
  }
}

/** The GeoLens row id of a feature (its `gid`), used in the per-feature paths. */
export type GeoLensGid = number;

/** A feature's server-side state at load time, keyed by `String(gid)`. */
export interface GeoLensBaselineEntry {
  geometry: import("geojson").Geometry | null;
  properties: Record<string, unknown>;
}

/** Snapshot of a dataset's features as loaded, for diffing on save. */
export type GeoLensFeatureBaseline = Map<string, GeoLensBaselineEntry>;

/**
 * What changed on one existing feature. GeoLens merges a PATCH into the row, so
 * anything left out here keeps the value the server has.
 */
export interface GeoLensFeatureUpdate {
  gid: GeoLensGid;
  /** The new geometry, when it changed. */
  geometry?: import("geojson").Geometry;
  /** Only the attributes that changed, with `null` for a cleared one. */
  properties?: Record<string, unknown>;
}

/** A feature that exists only locally, plus where it sits in the collection. */
export interface GeoLensFeatureCreate {
  /** Index in the edited collection, so the assigned gid can be written back. */
  index: number;
  geometry: import("geojson").Geometry;
  properties: Record<string, unknown>;
}

/** The complete set of writes that would bring the server in line with a layer. */
export interface GeoLensEditPlan {
  creates: GeoLensFeatureCreate[];
  updates: GeoLensFeatureUpdate[];
  deletes: GeoLensGid[];
}

/** Total number of requests a plan implies (drives the progress readout). */
export function editPlanSize(plan: GeoLensEditPlan): number {
  return plan.creates.length + plan.updates.length + plan.deletes.length;
}

/** True when a plan would write nothing. */
export function isEditPlanEmpty(plan: GeoLensEditPlan): boolean {
  return editPlanSize(plan) === 0;
}

/**
 * Editor-internal property keys that must never be written to the server:
 * Geoman's own `__gm_*` shape hints and the GeoEditor's transient feature-key
 * tag. Both can survive into a layer's `geojson` after an edit session.
 */
export function isInternalProperty(key: string): boolean {
  return key.startsWith("__gm_") || key === GEOMETRY_EDIT_FID_PROPERTY;
}

/** A feature's attributes with editor-internal keys removed. */
function cleanProperties(
  properties: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties ?? {})) {
    if (!isInternalProperty(key)) out[key] = value;
  }
  return out;
}

/**
 * The GeoLens `gid` a feature carries, or null when it has none (a feature the
 * user drew locally). GeoLens returns the row id as the GeoJSON `id` member, so
 * it survives `addGeoJsonLayer`, the attribute table, and the GeoEditor's
 * round-trip (which restores `feature.id` from its own tag on save).
 */
export function featureGid(feature: { id?: string | number | undefined }): GeoLensGid | null {
  const raw = feature.id;
  if (typeof raw === "number") return Number.isInteger(raw) ? raw : null;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : null;
}

/**
 * Snapshot the features of a freshly loaded dataset so a later save can tell
 * what the user actually changed. Only features carrying a `gid` are captured —
 * anything else does not exist on the server and is a create, not an update.
 *
 * Deep-cloned so that later in-place edits of the layer's geojson cannot drift
 * the baseline (which would make the diff miss those edits).
 */
export function captureFeatureBaseline(
  collection: import("geojson").FeatureCollection,
): GeoLensFeatureBaseline {
  const baseline: GeoLensFeatureBaseline = new Map();
  for (const feature of collection.features) {
    const gid = featureGid(feature);
    if (gid === null) continue;
    baseline.set(String(gid), {
      geometry: feature.geometry ? structuredClone(feature.geometry) : null,
      properties: cleanProperties(feature.properties),
    });
  }
  return baseline;
}

function canonicalGeometry(geometry: import("geojson").Geometry | null | undefined): string {
  if (!geometry) return "null";
  try {
    return JSON.stringify(geometry);
  } catch {
    return "null";
  }
}

/**
 * Keep the attributes of a server row that a layer's own copy of the feature
 * carries. A column added on the server after the layer was loaded is missing
 * from the copy, which must not read as the user having cleared it.
 *
 * @param properties The server row's attributes.
 * @param columns The names the layer's copy carries.
 * @returns The attributes both sides have.
 */
export function pickColumns(
  properties: Record<string, unknown> | null | undefined,
  columns: Iterable<string>,
): Record<string, unknown> {
  const known = new Set(columns);
  return Object.fromEntries(Object.entries(properties ?? {}).filter(([key]) => known.has(key)));
}

/**
 * The attributes that differ between two versions of a feature, as the values
 * to send: `null` for one that `next` no longer has. Undefined when none do.
 *
 * Keys holding `null` are treated as absent.
 *
 * A GeoLens row exposes every column, so a feature with nothing filled in comes
 * back as `{"id": null, "height": null}` — but a GeoEditor session returns it as
 * `{}`, because the editor drops null-valued keys on the round trip. Comparing
 * those literally makes **every** feature in such a dataset look edited the
 * moment the user opens the editor, and a 540-feature layer then issues 540
 * writes that set null columns to null (verified against the Las Vegas
 * Buildings demo dataset: geometry byte-identical, `{"id":null,…}` vs `{}`).
 *
 * Absent and null mean the same thing to the server here — both leave the
 * column NULL — so folding them together drops writes that could not change
 * anything. A key whose real value disappears still registers as a change,
 * which is the case that must not be masked.
 */
export function changedProperties(
  original: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const changed = [...new Set([...Object.keys(original), ...Object.keys(next)])]
    .filter((key) => JSON.stringify(original[key] ?? null) !== JSON.stringify(next[key] ?? null))
    .map((key) => [key, next[key] ?? null]);
  return changed.length > 0 ? Object.fromEntries(changed) : undefined;
}

/**
 * Diff a layer's current features against the baseline captured when it was
 * loaded, producing the writes that would reconcile the server with it.
 *
 * Identity comes from the `gid` in each feature's GeoJSON `id`:
 *
 *  - a feature whose gid is in the baseline is an **update** (skipped entirely
 *    when neither its geometry nor its attributes moved);
 *  - a feature with no gid — or with one the baseline never held, which is what
 *    a locally drawn feature ends up with — is a **create**;
 *  - a baseline gid that no current feature claims is a **delete**.
 *
 * A gid claimed twice (Geoman's copy/split duplicates `properties`, and the
 * GeoEditor hands the duplicate a fresh id, but a hand-built collection could
 * still repeat one) updates the server row once, from the first occurrence; the
 * rest are treated as creates, which is what a copied feature should be.
 */
export function diffFeatures(
  collection: import("geojson").FeatureCollection,
  baseline: GeoLensFeatureBaseline,
): GeoLensEditPlan {
  const plan: GeoLensEditPlan = { creates: [], updates: [], deletes: [] };
  const seen = new Set<string>();

  collection.features.forEach((feature, index) => {
    const properties = cleanProperties(feature.properties);
    const gid = featureGid(feature);
    const key = gid === null ? null : String(gid);
    const original = key !== null && !seen.has(key) ? baseline.get(key) : undefined;

    if (key !== null && original) {
      seen.add(key);
      const geometryChanged =
        canonicalGeometry(feature.geometry) !== canonicalGeometry(original.geometry);
      const update: GeoLensFeatureUpdate = { gid: gid as GeoLensGid };
      // GeoLens cannot take a row's geometry away, so losing it is not sent.
      if (geometryChanged && feature.geometry) update.geometry = feature.geometry;
      const changed = changedProperties(original.properties, properties);
      if (changed) update.properties = changed;
      if (update.geometry || update.properties) plan.updates.push(update);
      return;
    }

    // A create needs geometry: GeoLens rejects a feature without one, and there
    // is nothing meaningful to insert.
    if (!feature.geometry) return;
    plan.creates.push({ index, geometry: feature.geometry, properties });
  });

  for (const key of baseline.keys()) {
    if (!seen.has(key)) plan.deletes.push(Number(key));
  }

  return plan;
}

/** Path of one dataset's feature collection endpoint. */
function featuresUrl(options: GeoLensClientOptions, datasetId: string): string {
  return `${options.baseUrl}/api/datasets/${encodeURIComponent(datasetId)}/features/`;
}

/**
 * Turn a failed write into a message worth showing. GeoLens answers with an
 * RFC 7807 problem document, whose `detail` names the actual cause (a bad
 * geometry type, a column that does not exist, editing disabled); the status
 * code alone would hide all of that.
 */
async function writeError(res: GeoLensHttpResponse, fallback: string): Promise<Error> {
  let detail = "";
  try {
    const body = (await res.json()) as Record<string, unknown>;
    const candidate = body?.detail ?? body?.title;
    if (typeof candidate === "string") detail = candidate;
    // FastAPI validation errors carry a list of `{ loc, msg }` objects.
    else if (Array.isArray(candidate)) {
      detail = candidate
        .map((item) =>
          item && typeof item === "object" && typeof (item as { msg?: unknown }).msg === "string"
            ? (item as { msg: string }).msg
            : "",
        )
        .filter(Boolean)
        .slice(0, 3)
        .join("; ");
    }
    // GeoLens answers some refusals with `{ code, message }` (an API key whose
    // scope cannot write, edits refused on a view whose feature ids repeat).
    else if (
      candidate &&
      typeof candidate === "object" &&
      typeof (candidate as { message?: unknown }).message === "string"
    ) {
      detail = (candidate as { message: string }).message;
    }
  } catch {
    // A non-JSON error body (a proxy's HTML 502) leaves just the status.
  }
  return new GeoLensHttpError(
    detail ? `${fallback}: ${detail}` : `${fallback} (HTTP ${res.status})`,
    res.status,
  );
}

async function writeRequest(
  url: string,
  method: string,
  options: GeoLensClientOptions,
  body: unknown | undefined,
  fetchImpl: GeoLensFetch,
  signal: AbortSignal | undefined,
  fallback: string,
): Promise<GeoLensHttpResponse> {
  if (!HTTP_URL_RE.test(url)) throw new Error("GeoLens URL must be http(s)");
  const res = await fetchImpl(url, {
    method,
    headers: {
      ...authHeaders(options),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
  });
  if (!res.ok) throw await writeError(res, fallback);
  return res;
}

/**
 * Insert one feature. Returns the `gid` GeoLens assigned it, or null when the
 * response carries no usable id — the write still succeeded, but the caller
 * cannot link the local feature to its new row and must reload to edit it again.
 */
export async function createFeature(
  options: GeoLensClientOptions,
  datasetId: string,
  feature: { geometry: import("geojson").Geometry; properties: Record<string, unknown> },
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensGid | null> {
  const res = await writeRequest(
    featuresUrl(options, datasetId),
    "POST",
    options,
    { geometry: feature.geometry, properties: feature.properties },
    fetchImpl,
    signal,
    "Could not create feature",
  );
  try {
    const body = (await res.json()) as { id?: unknown; gid?: unknown };
    const raw = body?.id ?? body?.gid;
    return typeof raw === "number" && Number.isInteger(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Write one feature's changes back, leaving the rest of its row alone. */
export async function updateFeature(
  options: GeoLensClientOptions,
  datasetId: string,
  update: GeoLensFeatureUpdate,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<void> {
  await writeRequest(
    `${featuresUrl(options, datasetId)}${update.gid}`,
    "PATCH",
    options,
    { geometry: update.geometry, properties: update.properties },
    fetchImpl,
    signal,
    `Could not update feature ${update.gid}`,
  );
}

/** Delete one feature by its `gid`. */
export async function deleteFeature(
  options: GeoLensClientOptions,
  datasetId: string,
  gid: GeoLensGid,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<void> {
  await writeRequest(
    `${featuresUrl(options, datasetId)}${gid}`,
    "DELETE",
    options,
    undefined,
    fetchImpl,
    signal,
    `Could not delete feature ${gid}`,
  );
}

/** What actually happened when a plan was applied. */
export interface GeoLensEditResult {
  /** Newly inserted features: collection index → the gid GeoLens assigned. */
  created: Array<{ index: number; gid: GeoLensGid | null }>;
  updated: GeoLensGid[];
  deleted: GeoLensGid[];
  /** One message per failed write; the rest of the plan still ran. */
  errors: string[];
}

/**
 * Apply an edit plan, one request per changed feature.
 *
 * Requests are issued **sequentially**: GeoLens has no bulk or transactional
 * endpoint, so this is a stream of independent writes, and serializing them
 * keeps them off each other's row locks, makes `onProgress` meaningful, and
 * stops a large save from flooding a small self-hosted deployment.
 *
 * A failed write is recorded and the plan continues, so one rejected geometry
 * cannot strand the remaining edits — meaning a save can be **partially
 * applied**. That is why the caller re-baselines from what succeeded rather
 * than assuming the whole plan landed.
 *
 * Updates run before creates and deletes so that a feature that was both moved
 * and (elsewhere) deleted is written in the order the user would expect.
 */
export async function applyFeatureEdits(
  options: GeoLensClientOptions,
  datasetId: string,
  plan: GeoLensEditPlan,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<GeoLensEditResult> {
  const result: GeoLensEditResult = { created: [], updated: [], deleted: [], errors: [] };
  const total = editPlanSize(plan);
  let done = 0;
  const step = (): void => {
    done += 1;
    onProgress?.(done, total);
  };

  for (const update of plan.updates) {
    if (signal?.aborted) return result;
    try {
      await updateFeature(options, datasetId, update, fetchImpl, signal);
      result.updated.push(update.gid);
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
    step();
  }

  for (const create of plan.creates) {
    if (signal?.aborted) return result;
    try {
      const gid = await createFeature(options, datasetId, create, fetchImpl, signal);
      result.created.push({ index: create.index, gid });
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
    step();
  }

  for (const gid of plan.deletes) {
    if (signal?.aborted) return result;
    try {
      await deleteFeature(options, datasetId, gid, fetchImpl, signal);
      result.deleted.push(gid);
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
    step();
  }

  return result;
}

/** STAC 1.0 landing page URL. */
export function stacCatalogUrl(options: GeoLensClientOptions): string {
  return `${options.baseUrl}/api/stac`;
}

/** STAC collections URL. */
export function stacCollectionsUrl(options: GeoLensClientOptions): string {
  return `${options.baseUrl}/api/stac/collections`;
}

// ---------------------------------------------------------------------------
// Publishing (manifest version 2).
//
// GeoLens publishes datasets and maps by key through one endpoint,
// `POST /api/ingest/manifest/apply`. A vector layer travels as a staged upload
// (`POST /api/ingest/upload`, named in the manifest as `upload:<job_id>`), a
// remote COG by its URL. Datasets and the map go in one request; a map layer
// is written only once its dataset's ingest job completes (code A052 until
// then), so the caller polls the jobs and sends the map again. Republishing
// with the same keys updates the same datasets and map, and an unchanged
// upload answers `skip`. See `geolens-publish.ts` for the conversion.
// ---------------------------------------------------------------------------

/** The manifest format this client writes. */
export const GEOLENS_MANIFEST_VERSION = "2";

/** What `GET /api/capabilities` says about publishing to a deployment. */
export interface GeoLensPublishCapabilities {
  /** Highest manifest version the server accepts (0 when it does not say). */
  publishContract: number;
  /** Basemap ids a published map may name. */
  basemaps: { id: string; name: string }[];
  /** Upload size cap in bytes, or null when unknown. */
  maxFileSizeBytes: number | null;
  /** Publication intents in workflow order, e.g. `draft` ... `published`. */
  statusOrder: string[];
  /** Whether publishing needs metadata beyond a title. */
  requireMetadataForPublish: boolean;
  /** Whether public visibility is limited to admins. */
  restrictPublicVisibility: boolean;
  /** Whether the connection may upload (the key's account has `upload`). */
  canUpload: boolean;
  /** Groups the account may share with; empty on servers that don't list them. */
  groups: { id: string; name: string }[];
}

/** A number, or a numeric string, as a finite number; anything else is null. */
function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Read a deployment's publishing capabilities. Throws on an HTTP error, so a
 * server too old to answer reads as "cannot publish" rather than as defaults.
 */
export async function fetchPublishCapabilities(
  options: GeoLensClientOptions,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensPublishCapabilities> {
  const body = (await getJson(
    `${options.baseUrl}/api/capabilities`,
    options,
    fetchImpl,
    signal,
  )) as Record<string, unknown> | null;
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const root = record(body);
  const upload = record(root.upload);
  const flags = record(root.flags);
  const me = record(root.me);
  const named = (value: unknown): { id: string; name: string }[] =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const item = record(entry);
          return typeof item.id === "string" && item.id
            ? [{ id: item.id, name: typeof item.name === "string" ? item.name : item.id }]
            : [];
        })
      : [];
  const contract = finiteNumber(root.publish_contract);
  const maxBytes = finiteNumber(upload.max_file_size_bytes);
  return {
    publishContract: contract ?? 0,
    basemaps: named(root.basemaps),
    maxFileSizeBytes: maxBytes !== null && maxBytes > 0 ? maxBytes : null,
    statusOrder: stringList(root.status_order),
    requireMetadataForPublish: flags.require_metadata_for_publish === true,
    restrictPublicVisibility: flags.restrict_public_visibility === true,
    canUpload: stringList(me.permissions).includes("upload"),
    groups: named(me.groups),
  };
}

/** One coded message GeoLens attaches to a manifest entry or map. */
export interface GeoLensManifestMessage {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  fix?: string | null;
  /** The map layer key the message is about. */
  layer?: string | null;
}

/** A dataset source: a staged upload, or a URL the server fetches. */
export interface GeoLensManifestSource {
  type: "vector" | "raster_cog";
  uri: string;
  format?: string;
  /** `sha256:<hex>`; required on an `upload:` source. */
  checksum?: string;
}

export interface GeoLensManifestDataset {
  key: string;
  title: string;
  description?: string;
  sources: [GeoLensManifestSource];
  publication: { intent: string };
  visibility?: "private" | "internal" | "public";
  /** Share with exactly these group ids; left out, the current groups stay. */
  groups?: string[];
  /** Added to the dataset's keywords; GeoLens removes none. */
  metadata?: { tags: string[] };
}

export interface GeoLensManifestMapLayer {
  key: string;
  dataset_key?: string;
  dataset_id?: string;
  display_name?: string;
  visible: boolean;
  opacity: number;
  min_zoom?: number;
  max_zoom?: number;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
  filter?: unknown[];
  style_config?: Record<string, unknown>;
  label_config?: Record<string, unknown>;
  popup_config?: Record<string, unknown>;
  show_in_legend: boolean;
}

export interface GeoLensLossItem {
  path: string;
  kind: string;
  detail?: string;
}

export interface GeoLensManifestMap {
  key: string;
  name: string;
  /** Omitted, GeoLens keeps the description the map has. */
  description?: string;
  view?: { center: [number, number]; zoom: number; bearing: number; pitch: number };
  basemap_style?: string;
  visibility?: "private" | "internal" | "public";
  /** Share with exactly these group ids; left out, the current groups stay. */
  groups?: string[];
  loss_report?: { items: GeoLensLossItem[]; summary: Record<string, number> };
  layers: GeoLensManifestMapLayer[];
}

export interface GeoLensManifestRequest {
  manifest_version: typeof GEOLENS_MANIFEST_VERSION;
  dry_run: boolean;
  client: { id: string; version: string; app?: string; project?: string };
  catalog: { title: string };
  datasets: GeoLensManifestDataset[];
  maps?: GeoLensManifestMap[];
  /** When public is refused for an item, write it as internal (warning A020) instead of failing it. */
  public_fallback?: "internal";
}

export interface GeoLensManifestDatasetResult {
  datasetKey: string;
  action: "create" | "update" | "skip" | "blocked" | "error";
  jobId: string | null;
  datasetId: string | null;
  message: string;
  errors: string[];
  messages: GeoLensManifestMessage[];
  pageUrl: string | null;
}

export interface GeoLensManifestMapResult {
  mapKey: string;
  action: "create" | "update" | "skip" | "error";
  mapId: string | null;
  messages: GeoLensManifestMessage[];
  viewerUrl: string | null;
}

export interface GeoLensManifestResponse {
  accepted: boolean;
  dryRun: boolean;
  datasets: GeoLensManifestDatasetResult[];
  maps: GeoLensManifestMapResult[];
}

function parseMessages(value: unknown): GeoLensManifestMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.code !== "string" || typeof item.message !== "string") return [];
    const severity =
      item.severity === "error" || item.severity === "warning" ? item.severity : "info";
    return [
      {
        code: item.code,
        severity,
        message: item.message,
        fix: typeof item.fix === "string" ? item.fix : null,
        layer: typeof item.layer === "string" ? item.layer : null,
      },
    ];
  });
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** An absolute http(s) URL from a server answer, or null: only these become links. */
function httpUrl(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  try {
    const parsed = new URL(text);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Normalize a manifest apply answer, trusting none of its shape. */
export function parseManifestResponse(body: unknown): GeoLensManifestResponse {
  const root = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const datasets = Array.isArray(root.results)
    ? root.results.flatMap((entry): GeoLensManifestDatasetResult[] => {
        if (!entry || typeof entry !== "object") return [];
        const item = entry as Record<string, unknown>;
        const key = str(item.dataset_key);
        if (!key) return [];
        const action = ["create", "update", "skip", "blocked"].includes(item.action as string)
          ? (item.action as GeoLensManifestDatasetResult["action"])
          : "error";
        const links = (item.links && typeof item.links === "object" ? item.links : {}) as Record<
          string,
          unknown
        >;
        return [
          {
            datasetKey: key,
            action,
            jobId: str(item.job_id),
            datasetId: str(item.dataset_id),
            message: typeof item.message === "string" ? item.message : "",
            errors: stringList(item.errors),
            messages: parseMessages(item.messages),
            pageUrl: httpUrl(links.page),
          },
        ];
      })
    : [];
  const maps = Array.isArray(root.maps)
    ? root.maps.flatMap((entry): GeoLensManifestMapResult[] => {
        if (!entry || typeof entry !== "object") return [];
        const item = entry as Record<string, unknown>;
        const key = str(item.map_key);
        if (!key) return [];
        const action = ["create", "update", "skip"].includes(item.action as string)
          ? (item.action as GeoLensManifestMapResult["action"])
          : "error";
        const links = (item.links && typeof item.links === "object" ? item.links : {}) as Record<
          string,
          unknown
        >;
        return [
          {
            mapKey: key,
            action,
            mapId: str(item.map_id),
            messages: parseMessages(item.messages),
            viewerUrl: httpUrl(links.viewer),
          },
        ];
      })
    : [];
  return { accepted: root.accepted === true, dryRun: root.dry_run === true, datasets, maps };
}

/** Send a manifest to `POST /api/ingest/manifest/apply`. */
export async function applyManifest(
  options: GeoLensClientOptions,
  manifest: GeoLensManifestRequest,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensManifestResponse> {
  const res = await writeRequest(
    `${options.baseUrl}/api/ingest/manifest/apply`,
    "POST",
    options,
    manifest,
    fetchImpl,
    signal,
    "GeoLens publish failed",
  );
  return parseManifestResponse(await res.json());
}

/**
 * Stage one file for ingest (`POST /api/ingest/upload`) and return its job id,
 * which a manifest names as `upload:<job_id>`. Nothing is ingested until a
 * manifest (or the preview/commit flow) claims the upload.
 */
export async function uploadFile(
  options: GeoLensClientOptions,
  file: Blob,
  filename: string,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<string> {
  const url = `${options.baseUrl}/api/ingest/upload`;
  if (!HTTP_URL_RE.test(url)) throw new Error("GeoLens URL must be http(s)");
  const form = new FormData();
  form.append("file", file, filename);
  // No Content-Type header: the transport writes the multipart boundary.
  const res = await fetchImpl(url, {
    method: "POST",
    headers: authHeaders(options),
    body: form,
    signal,
  });
  if (!res.ok) throw await writeError(res, "GeoLens upload failed");
  const body = (await res.json()) as Record<string, unknown> | null;
  const jobId = str(body?.job_id);
  if (!jobId) throw new Error("GeoLens upload answered without a job id");
  return jobId;
}

/** An ingest job's state, from `GET /api/jobs/{job_id}`. */
export interface GeoLensJobStatus {
  status: "pending" | "running" | "complete" | "failed" | "cancelled" | "fanned_out";
  datasetId: string | null;
  errorMessage: string | null;
}

export async function fetchJobStatus(
  options: GeoLensClientOptions,
  jobId: string,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensJobStatus> {
  const body = (await getJson(
    `${options.baseUrl}/api/jobs/${encodeURIComponent(jobId)}`,
    options,
    fetchImpl,
    signal,
  )) as Record<string, unknown> | null;
  const status = str(body?.status);
  const known = ["pending", "running", "complete", "failed", "cancelled", "fanned_out"];
  // No status yet reads as still running; a status this client doesn't know
  // (a new server state) fails fast with its name rather than being polled
  // until the deadline.
  const unknown = status !== null && !known.includes(status);
  return {
    status: (status === null
      ? "running"
      : unknown
        ? "failed"
        : status) as GeoLensJobStatus["status"],
    datasetId: str(body?.dataset_id),
    errorMessage: unknown
      ? `the server reported an unknown job status "${status}"`
      : str(body?.error_message),
  };
}

/**
 * Cancel a staged upload the server no longer needs, which it asks for when a
 * manifest entry is unchanged (`skip`). Best effort: a failure leaves a pending
 * job the server expires on its own.
 */
export async function cancelJob(
  options: GeoLensClientOptions,
  jobId: string,
  fetchImpl: GeoLensFetch = defaultGeoLensFetch,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await writeRequest(
      `${options.baseUrl}/api/jobs/${encodeURIComponent(jobId)}/cancel`,
      "POST",
      options,
      undefined,
      fetchImpl,
      signal,
      "GeoLens cancel failed",
    );
  } catch {
    // Best effort, see above.
  }
}

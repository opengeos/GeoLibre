import type { Feature, Point, Polygon, Geometry } from "geojson";
import { isLocalUrl, localOnlyEnabled } from "./local-only";
import {
  geocodingApiKeyAccount,
  lookupProjectCredential,
  type ProjectCredentialLookup,
} from "./project-credential-lookup";
import { getRuntimeEnvironment } from "./runtime-env";
import type { GeocodingLocator } from "./types";

/**
 * Geocoding client and pure helpers shared by the batch-geocode dialog and the
 * reverse-geocode plugin.
 *
 * This module lives in `@geolibre/core` rather than `@geolibre/processing`
 * because `@geolibre/plugins` depends on core but not on processing, and the
 * reverse-geocode plugin needs the same client. The pure helpers (URL builders,
 * result mappers, pacing) carry no React or MapLibre dependency so they can be
 * unit-tested without a browser or network.
 *
 * Providers: geocoding is dispatched through a small {@link GeocodingProvider}
 * registry so alternatives to Nominatim (ArcGIS World Geocoder, CartoCiudad, Mapbox,
 * Pelias, Google, organization-hosted ArcGIS GeocodeServer locators) can be
 * selected per project. Each provider builds its own request
 * URLs and normalizes its response into a {@link GeocodeMatch} (forward) or a
 * {@link ReverseGeocodeDisplay} (reverse), so the dialog and plugin stay
 * provider-agnostic. Nominatim is the default.
 *
 * The 1 request/second throttle and the row cap are part of Nominatim's public
 * usage policy and are therefore applied ONLY to the default public host; a
 * self-hosted endpoint relaxes both, and keyed providers (Mapbox/ArcGIS/Google)
 * are paced by their own quotas, not by us.
 *
 * Browser fetch cannot set `User-Agent`/`Referer`, so the app is identified to
 * Nominatim via the optional `email` query parameter plus the automatically
 * sent `Referer`. The desktop build overrides this with a native (Tauri) fetch
 * via {@link setGeocodingFetch} — see the note there. See
 * docs/user-guide/data-integrations.md#geocoding.
 */

export const DEFAULT_FORWARD_GEOCODE_ENDPOINT = "https://nominatim.openstreetmap.org/search";
export const DEFAULT_REVERSE_GEOCODE_ENDPOINT = "https://nominatim.openstreetmap.org/reverse";

/** Host whose public usage policy (1 req/sec, bulk limits) we must respect. */
export const NOMINATIM_PUBLIC_HOST = "nominatim.openstreetmap.org";

/** Minimum spacing between requests to the public Nominatim endpoint. */
export const NOMINATIM_MIN_INTERVAL_MS = 1100;

/** Host of the free, unkeyed public CartoCiudad geocoder (IGN/CNIG). */
export const CARTOCIUDAD_PUBLIC_HOST = "cartociudad.es";

/**
 * Courtesy spacing (~5 req/sec) between requests to the public CartoCiudad
 * endpoint. Unlike {@link NOMINATIM_MIN_INTERVAL_MS} this is not a published
 * policy — IGN documents no rate limit — it is our own conservative default so
 * a large batch does not burst at a free public government service. See
 * {@link geocoderMinIntervalMs}.
 */
export const CARTOCIUDAD_MIN_INTERVAL_MS = 200;

/** Max rows a single batch run will geocode against the public endpoint. */
export const PUBLIC_GEOCODE_ROW_CAP = 1000;

/** Property keys added to each geocoded feature. */
export const GEOCODE_LAT_KEY = "geocode_lat";
export const GEOCODE_LON_KEY = "geocode_lon";
export const GEOCODE_DISPLAY_NAME_KEY = "geocode_display_name";
export const GEOCODE_SCORE_KEY = "geocode_importance";
/** Provider id that produced (or failed to produce) a match, when stamped. */
export const GEOCODE_PROVIDER_KEY = "geocode_provider";
/** Whether a row matched, when stamped. See {@link GeocodeStatus}. */
export const GEOCODE_STATUS_KEY = "geocode_status";
/** Prefix of a matched candidate's own attributes, when they are kept. */
export const GEOCODE_ATTRIBUTE_PREFIX = "geocode_attr_";

/** Identifier of a selectable geocoding backend. */
export type GeocodingProviderId =
  | "nominatim"
  | "pelias"
  | "arcgis"
  | "arcgis-locator"
  | "mapbox"
  | "mapricot"
  | "google"
  | "cartociudad"
  | "corestack"
  | "none";

/** The provider used when none is configured. */
export const DEFAULT_GEOCODING_PROVIDER_ID: GeocodingProviderId = "nominatim";

export interface GeocoderConfig {
  /** Restrict geocoding requests to local/loopback origins only. */
  localOnly?: boolean;
  /** Which backend to dispatch through. */
  providerId: GeocodingProviderId;
  /** Optional base URL (e.g. for `"corestack"` resolving to `/api/v2/search/`). */
  baseUrl?: string;
  /** Forward (address -> point) endpoint. */
  forwardEndpoint: string;
  /** Reverse (point -> address) endpoint. */
  reverseEndpoint: string;
  /** Contact email sent as the `email` query param to identify the client. */
  email?: string;
  /** API key / access token for providers that require one. */
  apiKey?: string;
  /** The selected locator, for the `arcgis-locator` provider. */
  locator?: GeocodingLocator;
}

/**
 * An error the geocoding service reported about the request itself, as opposed
 * to a network failure or a search with no matches. ArcGIS answers failures with
 * HTTP 200 and an `error` envelope, so `response.ok` alone would turn them into
 * an empty result. `code` is the service's own code (498/499 for a missing or
 * invalid token, 403 for insufficient permission).
 */
export class GeocoderServiceError extends Error {
  readonly code: number | undefined;
  /**
   * How long the service asked us to wait before trying again, in
   * milliseconds, from an HTTP `Retry-After` header. Undefined when it sent
   * none, or when the browser hid it: `Retry-After` is not a CORS-safelisted
   * header, so a cross-origin service has to expose it.
   */
  readonly retryAfterMs: number | undefined;

  constructor(message: string, code?: number, retryAfterMs?: number) {
    super(message);
    this.name = "GeocoderServiceError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }

  /** Whether the service asked for a token or rejected the one it got. */
  get isAuthError(): boolean {
    return this.code === 401 || this.code === 403 || this.code === 498 || this.code === 499;
  }

  /**
   * Whether the service refused the request for now rather than for good: HTTP
   * 429 (too many requests) or 503 (unavailable). The same request may succeed
   * after a pause (see {@link withGeocodeRetry}).
   */
  get isRetryable(): boolean {
    return this.code === 429 || this.code === 503;
  }
}

/** The configured geocoder does not support the requested operation. */
export class GeocoderUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeocoderUnsupportedError";
  }
}

/** Per-request options passed to a provider's forward URL builder. */
export interface ForwardRequestOptions {
  email?: string;
  limit?: number;
  /** A suggestion's key, so the locator resolves exactly that suggestion. */
  magicKey?: string;
  /** Ask for each candidate's own attributes (see {@link GeocodeMatch.attributes}). */
  attributes?: boolean;
  /**
   * Published input field values (`{ Address, City, Postal, ... }`) for a
   * multi-field ArcGIS GeocodeServer locator. When non-empty entries match
   * published `addressFields`, they are sent instead of the single search string.
   */
  structuredFields?: Record<string, string>;
  /**
   * Optional `[west, south, east, north]` geographic extent in degrees to
   * restrict forward search results when the provider supports spatial
   * filtering.
   */
  bounds?: GeocodeBbox;
  /** Optional latitude bias for proximity-aware gazetteers. */
  biasLat?: number;
  /** Optional longitude bias for proximity-aware gazetteers. */
  biasLon?: number;
  /** Optional map zoom hint for proximity-aware gazetteers. */
  zoom?: number;
  /** Optional `[west, south, east, north]` viewport extent for soft/hard local recall. */
  viewBbox?: GeocodeBbox;
  /** Optional search scope hint for CoRE Stack gazetteer (`auto`, `view`, `nearby`, `india`). */
  searchScope?: "auto" | "view" | "nearby" | "india";
  /** Treat passive UI admin hierarchy as a soft preference rather than a hard filter. */
  softScope?: boolean;
}

/** Per-request options passed to a provider's reverse URL builder. */
export interface ReverseRequestOptions {
  email?: string;
  zoom?: number;
}

/** Optional spatial/entity metadata returned by gazetteer providers like CoRE Stack. */
export interface GeocodeLocationCodes {
  olc?: string;
  digipin?: string;
  coreStackCode?: string;
  [key: string]: unknown;
}

/**
 * A normalized forward-geocoding match. Each provider maps its own response
 * shape onto this so {@link geocodeMatchToFeature} can build a point feature
 * without knowing which backend produced it. `score` is the provider's match
 * confidence/importance on its own scale (Nominatim importance 0..1, ArcGIS
 * 0..100, ...), or null when the provider reports none.
 */
export interface GeocodeMatch {
  lat: number;
  lon: number;
  displayName: string;
  score: number | null;
  /**
   * The candidate's own attributes, when the service returns them (an
   * organization locator's parcel or asset identifiers, address type, ...).
   * Empty values are left out.
   */
  attributes?: Record<string, string | number | boolean>;
  /**
   * The extent of the matched place as `[west, south, east, north]` in degrees,
   * when the service reports one (Nominatim `boundingbox`, a GeoJSON feature's
   * `bbox`, an ArcGIS candidate's `extent`, Google's `viewport`). A country or
   * state carries a large box and a street address a tiny one, so a caller can
   * frame the place instead of guessing a zoom. `west` greater than `east`
   * means the box crosses the antimeridian.
   */
  bbox?: GeocodeBbox;
  entityType?: string;
  entityId?: string;
  locationCodes?: GeocodeLocationCodes;
  olc?: string;
  digipin?: string;
  coreStackCode?: string;
  hierarchy?: unknown;
  matchMeta?: Record<string, unknown>;
  inView?: boolean;
  parseTrace?: unknown;
  polygon?: Polygon;
}

/** Alias of {@link GeocodeMatch} for gazetteer/search callers. */
export type GeocodeResult = GeocodeMatch;

/** A `[west, south, east, north]` extent in degrees. */
export type GeocodeBbox = [number, number, number, number];

/** Result of normalizing a raw map viewport extent for spatial search filtering. */
export type SearchBoundsStatus =
  | { kind: "valid"; bounds: GeocodeBbox }
  | { kind: "antimeridian"; bounds: GeocodeBbox }
  | { kind: "invalid" };

/** Round a bounding-box coordinate to 6 decimal places (~0.11 m at the equator). */
function roundBoundsCoord(value: number): number {
  return Number(value.toFixed(6));
}

/** Format a `[west, south, east, north]` box as `west,south,east,north`. */
function formatBoundsCsv([west, south, east, north]: GeocodeBbox): string {
  return [west, south, east, north].map((v) => String(roundBoundsCoord(v))).join(",");
}

/** Format a `[west, south, east, north]` box as an ArcGIS WGS 84 envelope JSON string. */
function formatArcGisSearchExtent([west, south, east, north]: GeocodeBbox): string {
  return JSON.stringify({
    xmin: roundBoundsCoord(west),
    ymin: roundBoundsCoord(south),
    xmax: roundBoundsCoord(east),
    ymax: roundBoundsCoord(north),
    spatialReference: { wkid: 4326 },
  });
}

/**
 * Normalize a raw map viewport `[west, south, east, north]` extent for spatial
 * search filtering.
 *
 * Handles unwrapped longitudes from repeated world copies (wrapping into
 * `[-180, 180]`), wide spans covering >= 360 degrees (clamping to
 * `[-180, 180]`), slight latitude overshoot (clamping to `[-90, 90]`), and
 * antimeridian crossings (reported as `kind: "antimeridian"` with RFC 7946
 * `west > east` so remote providers that reject inverted boxes do not fail or
 * invert the search area). Degenerate or non-finite inputs return
 * `{ kind: "invalid" }`.
 */
export function normalizeSearchBounds(
  raw: readonly number[] | null | undefined,
): SearchBoundsStatus {
  if (!raw || raw.length !== 4) return { kind: "invalid" };
  const [rawW, rawS, rawE, rawN] = raw;
  if (
    !Number.isFinite(rawW) ||
    !Number.isFinite(rawS) ||
    !Number.isFinite(rawE) ||
    !Number.isFinite(rawN)
  ) {
    return { kind: "invalid" };
  }
  const south = Math.max(-90, Math.min(90, rawS));
  const north = Math.max(-90, Math.min(90, rawN));
  if (south >= north || rawW === rawE) return { kind: "invalid" };

  if (rawW > rawE) {
    if (rawW >= -180 && rawW <= 180 && rawE >= -180 && rawE <= 180) {
      return { kind: "antimeridian", bounds: [rawW, south, rawE, north] };
    }
    return { kind: "invalid" };
  }

  const span = rawE - rawW;
  if (span >= 360) {
    return { kind: "valid", bounds: [-180, south, 180, north] };
  }
  if (rawW >= -180 && rawE <= 180) {
    return { kind: "valid", bounds: [rawW, south, rawE, north] };
  }
  const west = ((((rawW + 180) % 360) + 360) % 360) - 180;
  const unwrappedEast = west + span;
  if (unwrappedEast <= 180) {
    return { kind: "valid", bounds: [west, south, unwrappedEast, north] };
  }
  return { kind: "antimeridian", bounds: [west, south, unwrappedEast - 360, north] };
}

/** Split a longitude span (normal, unwrapped, or antimeridian-crossing) into 1 or 2 segments in `[-180, 180]`. */
function longitudeSegments(west: number, east: number): Array<[number, number]> {
  if (!Number.isFinite(west) || !Number.isFinite(east)) return [];
  if (west > east) {
    if (west >= -180 && west <= 180 && east >= -180 && east <= 180) {
      return [
        [west, 180],
        [-180, east],
      ];
    }
    return [];
  }
  const span = east - west;
  if (span >= 360) return [[-180, 180]];
  if (west >= -180 && east <= 180) return [[west, east]];
  const wrappedWest = ((((west + 180) % 360) + 360) % 360) - 180;
  const unwrappedEast = wrappedWest + span;
  if (unwrappedEast <= 180) return [[wrappedWest, unwrappedEast]];
  return [
    [wrappedWest, 180],
    [-180, unwrappedEast - 360],
  ];
}

/**
 * Whether two `[west, south, east, north]` geographic boxes intersect, handling
 * both point boxes (`west === east`, `south === north`) and antimeridian
 * crossings (RFC 7946 `west > east` or unwrapped `east > 180`).
 */
export function geocodeBboxesIntersect(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== 4 || b.length !== 4) return false;
  const [aW, aS, aE, aN] = a;
  const [bW, bS, bE, bN] = b;
  if (
    !Number.isFinite(aS) ||
    !Number.isFinite(aN) ||
    !Number.isFinite(bS) ||
    !Number.isFinite(bN) ||
    aS > aN ||
    bS > bN
  ) {
    return false;
  }
  if (aS > bN || bS > aN) return false;
  const aSegs = longitudeSegments(aW, aE);
  const bSegs = longitudeSegments(bW, bE);
  for (const [aw, ae] of aSegs) {
    for (const [bw, be] of bSegs) {
      if (aw <= be && bw <= ae) return true;
      // +180 and -180 represent the same meridian on Earth.
      if ((ae === 180 && bw === -180) || (be === 180 && aw === -180)) return true;
    }
  }
  return false;
}

/**
 * Whether a forward-geocode match intersects `bounds`. Uses the match's own
 * `bbox` when reported (so an area overlapping the viewport is kept even if its
 * centroid lies outside) and falls back to its point coordinates otherwise.
 */
export function isGeocodeMatchInBounds(match: GeocodeMatch, bounds: GeocodeBbox): boolean {
  if (match.bbox) {
    return geocodeBboxesIntersect(match.bbox, bounds);
  }
  return geocodeBboxesIntersect([match.lon, match.lat, match.lon, match.lat], bounds);
}

/**
 * Whether a raw coordinate is a number or a numeric-looking string
 * (Nominatim's form). `Number()` would also turn `null`, `true`, a blank string
 * or a one-element array into a coordinate, so those are rejected first.
 */
function isCoordinateValue(value: unknown): value is number | string {
  return typeof value === "number" || (typeof value === "string" && value.trim() !== "");
}

/**
 * Validate a west/south/east/north extent: every edge finite and on Earth,
 * south not above north. Returns null otherwise, so a malformed box falls back
 * to the match's point instead of sending the camera somewhere odd.
 *
 * @param west - Western longitude.
 * @param south - Southern latitude.
 * @param east - Eastern longitude.
 * @param north - Northern latitude.
 * @returns The extent, or null when it is not a usable one.
 */
export function normalizeGeocodeBbox(
  west: unknown,
  south: unknown,
  east: unknown,
  north: unknown,
): GeocodeBbox | null {
  if (![west, south, east, north].every(isCoordinateValue)) return null;
  const box = [Number(west), Number(south), Number(east), Number(north)] as GeocodeBbox;
  if (!box.every(Number.isFinite)) return null;
  const [w, s, e, n] = box;
  if (w < -180 || w > 180 || e < -180 || e > 180) return null;
  if (s < -90 || n > 90 || s > n) return null;
  return box;
}

/** A GeoJSON feature's own `bbox` member (`[west, south, east, north]`), or null. */
function geojsonFeatureBbox(feature: Record<string, unknown>): GeocodeBbox | null {
  const bbox = feature.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  return normalizeGeocodeBbox(bbox[0], bbox[1], bbox[2], bbox[3]);
}

/** A partial-text suggestion from a locator's `suggest` operation. */
export interface GeocodeSuggestion {
  /** The suggested place, as the locator words it. */
  text: string;
  /** Opaque key that `findAddressCandidates` resolves to this suggestion. */
  magicKey: string;
}

/**
 * A geocoding backend. Builds provider-specific request URLs and normalizes the
 * raw response into the shared {@link GeocodeMatch} / {@link ReverseGeocodeDisplay}
 * shapes. Implementations are pure (no fetch) so they unit-test without a
 * network; {@link geocodeForward}/{@link geocodeReverse} own the actual fetch.
 */
export interface GeocodingProvider {
  id: GeocodingProviderId;
  /** Human-readable name shown in the provider picker. */
  label: string;
  /** Whether forward (address -> point) geocoding is supported. */
  forward: boolean;
  /** Whether reverse (point -> address) geocoding is supported. */
  reverse: boolean;
  /**
   * Whether forward search supports strict spatial extent filtering via
   * `ForwardRequestOptions.bounds`. Providers that only bias results or take
   * no bounding box leave this false so the UI can show when the filter is not
   * applied.
   */
  supportsBoundsFilter: boolean;
  /**
   * Whether the provider's default configuration cannot work without an API
   * key / access token. Drives the "missing key" warning and disables the run.
   */
  requiresApiKey: boolean;
  /**
   * Whether the provider can use an API key at all, so the Settings UI shows a
   * key field. True for every keyed provider plus Pelias (the hosted
   * geocode.earth endpoint needs a key, a self-hosted instance does not).
   */
  acceptsApiKey: boolean;
  /**
   * Whether the provider's API blocks browser cross-origin requests, so it
   * needs a same-origin proxy to work in the webview. The UI surfaces a hint
   * when true. Only set for Google's Geocoding API today.
   */
  browserCorsRestricted?: boolean;
  /**
   * Whether the provider only works with its own default endpoints. Endpoint
   * overrides (which may be left over from another provider, or inherited from
   * the deployment) are then ignored and the Settings UI hides their fields.
   */
  fixedEndpoints?: boolean;
  /**
   * Page listing the data credits the provider's results carry. The Settings UI
   * links to it when set.
   */
  attributionUrl?: string;
  /** Default forward endpoint used when the project does not override it. */
  defaultForwardEndpoint: string;
  /** Default reverse endpoint used when the project does not override it. */
  defaultReverseEndpoint: string;
  buildForwardUrl(config: GeocoderConfig, query: string, options: ForwardRequestOptions): string;
  /** Optional header authentication, validated against the actual request URL. */
  requestHeaders?(config: GeocoderConfig, url: string): Record<string, string>;
  parseForward(data: unknown): GeocodeMatch[];
  buildReverseUrl(
    config: GeocoderConfig,
    lon: number,
    lat: number,
    options: ReverseRequestOptions,
  ): string;
  parseReverse(data: unknown): ReverseGeocodeDisplay | null;
}

/** A single Nominatim forward-geocoding result (jsonv2). */
export interface NominatimForwardResult {
  lat: string;
  lon: string;
  display_name?: string;
  importance?: number | string;
  /** `[south, north, west, east]` as strings. */
  boundingbox?: unknown;
  [key: string]: unknown;
}

/** A Nominatim reverse-geocoding result (jsonv2). */
export interface NominatimReverseResult {
  lat?: string;
  lon?: string;
  display_name?: string;
  address?: Record<string, string>;
  /** Present (e.g. "Unable to geocode") when no match was found. */
  error?: string;
  [key: string]: unknown;
}

/** A row queued for geocoding, paired with its source CSV row. */
export interface GeocodeRequest {
  /** Zero-based index among the parsed data rows. */
  index: number;
  /** The composed address string sent to the geocoder (or logged for structured requests). */
  address: string;
  /** The original CSV row, copied onto the output feature's properties. */
  row: Record<string, string>;
  /** Non-empty `{ locatorField: value }` pairs for structured multi-field geocoding. */
  structuredFields?: Record<string, string>;
}

/** A reverse-geocode result resolved to a display string plus address parts. */
export interface ReverseGeocodeDisplay {
  displayName: string;
  parts: Record<string, string>;
}

/** Whether a row matched during batch geocoding, stamped as {@link GEOCODE_STATUS_KEY}. */
export type GeocodeStatus = "matched" | "unmatched";

function coerceScore(value: number | string | undefined | null): number | null {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Append `base` to `existing`, suffixing `_2`, `_3`, ... if the key collides. */
function uniqueKey(base: string, existing: Record<string, unknown>): string {
  if (!(base in existing)) return base;
  let suffix = 2;
  while (`${base}_${suffix}` in existing) suffix += 1;
  return `${base}_${suffix}`;
}

/**
 * Coerce an address-parts record to `Record<string, string>`. Provider address
 * objects can carry numbers (ArcGIS `Score`/`X`/`Y`, Pelias coordinates), so
 * values are stringified rather than unsafely cast; null/undefined are dropped.
 */
function stringifyParts(obj: Record<string, unknown>): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    parts[key] = typeof value === "string" ? value : String(value);
  }
  return parts;
}

/** Read a string property off an unknown object, or undefined. */
function readString(obj: unknown, key: string): string | undefined {
  if (obj && typeof obj === "object" && key in obj) {
    const value = (obj as Record<string, unknown>)[key];
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

/** Build a Nominatim forward-geocoding URL (jsonv2, address details on). */
export function buildForwardGeocodeUrl(
  endpoint: string,
  query: string,
  options: { email?: string; limit?: number; bounds?: GeocodeBbox } = {},
): string {
  return buildRelativeOrAbsoluteUrl(endpoint, (url) => {
    url.searchParams.set("q", query);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("limit", String(options.limit ?? 1));
    if (options.email) url.searchParams.set("email", options.email);
    if (options.bounds) {
      const normalized = normalizeSearchBounds(options.bounds);
      if (normalized.kind === "valid") {
        url.searchParams.set("viewbox", formatBoundsCsv(normalized.bounds));
        url.searchParams.set("bounded", "1");
      }
    }
  });
}

/** Build a Nominatim reverse-geocoding URL (jsonv2, address details on). */
export function buildReverseGeocodeUrl(
  endpoint: string,
  lon: number,
  lat: number,
  options: { email?: string; zoom?: number } = {},
): string {
  return buildRelativeOrAbsoluteUrl(endpoint, (url) => {
    url.searchParams.set("lat", String(lat));
    url.searchParams.set("lon", String(lon));
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    if (options.zoom !== undefined) url.searchParams.set("zoom", String(options.zoom));
    if (options.email) url.searchParams.set("email", options.email);
  });
}

/** Map one Nominatim forward result onto a normalized match, or null. */
function nominatimForwardResultToMatch(result: NominatimForwardResult): GeocodeMatch | null {
  const lat = Number(result.lat);
  const lon = Number(result.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const box = Array.isArray(result.boundingbox) ? result.boundingbox : null;
  // Nominatim orders its box south, north, west, east.
  const bbox = box?.length === 4 ? normalizeGeocodeBbox(box[2], box[0], box[3], box[1]) : null;
  return {
    lat,
    lon,
    displayName: result.display_name ?? "",
    score: coerceScore(result.importance),
    ...(bbox ? { bbox } : {}),
  };
}

/**
 * Convert a normalized {@link GeocodeMatch} into a point Feature whose
 * properties carry the original CSV row plus `geocode_lat`/`geocode_lon`/
 * `geocode_display_name`/`geocode_importance`. The added keys are de-duplicated
 * against the original columns so an existing `geocode_lat` is not clobbered.
 * Geometry coordinates are `[lon, lat]`. Returns null when the match has no
 * finite coordinates.
 *
 * `extra.providerId`, when passed, also stamps `geocode_provider` and
 * `geocode_status: "matched"` (dropped when omitted, so the existing
 * `GeocodeDialog` call site keeps its current output unchanged).
 * `extra.attributes` also adds the candidate's own attributes, each under
 * {@link GEOCODE_ATTRIBUTE_PREFIX} plus its name.
 */
export function geocodeMatchToFeature(
  match: GeocodeMatch,
  originalRow: Record<string, string> = {},
  extra?: { providerId?: GeocodingProviderId; attributes?: boolean },
): Feature<Point> | null {
  if (!Number.isFinite(match.lat) || !Number.isFinite(match.lon)) return null;

  const properties: Record<string, unknown> = { ...originalRow };
  const added: Record<string, unknown> = {
    [GEOCODE_LAT_KEY]: match.lat,
    [GEOCODE_LON_KEY]: match.lon,
    [GEOCODE_DISPLAY_NAME_KEY]: match.displayName ?? "",
    [GEOCODE_SCORE_KEY]: match.score,
  };
  if (extra?.providerId) {
    added[GEOCODE_PROVIDER_KEY] = extra.providerId;
    added[GEOCODE_STATUS_KEY] = "matched" satisfies GeocodeStatus;
  }
  // The locator's own fields, prefixed so they never collide with the row's.
  if (extra?.attributes)
    for (const [key, value] of Object.entries(match.attributes ?? {}))
      added[`${GEOCODE_ATTRIBUTE_PREFIX}${key}`] = value;
  for (const [key, value] of Object.entries(added)) {
    properties[uniqueKey(key, properties)] = value;
  }

  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [match.lon, match.lat] },
    properties,
  };
}

/**
 * Build a null-geometry Feature for a CSV row that could not be geocoded, so
 * it is kept (not silently dropped) alongside the matched point features.
 * Mirrors the null-geometry shape {@link parseDelimitedTextLayer} already uses
 * for a non-spatial attribute table. Stamps `geocode_status: "unmatched"` and
 * `geocode_provider`, de-duplicated against the original columns the same way
 * {@link geocodeMatchToFeature} does.
 */
export function unmatchedGeocodeFeature(
  originalRow: Record<string, string>,
  providerId: GeocodingProviderId,
): Feature<null> {
  const properties: Record<string, unknown> = { ...originalRow };
  const added: Record<string, unknown> = {
    [GEOCODE_STATUS_KEY]: "unmatched" satisfies GeocodeStatus,
    [GEOCODE_PROVIDER_KEY]: providerId,
  };
  for (const [key, value] of Object.entries(added)) {
    properties[uniqueKey(key, properties)] = value;
  }

  return { type: "Feature", geometry: null, properties };
}

/**
 * Convert a Nominatim forward result into a point Feature. Retained as a thin
 * wrapper over {@link geocodeMatchToFeature} for callers and tests that work
 * directly with Nominatim results. Returns null when the result has no finite
 * coordinates.
 */
export function nominatimResultToFeature(
  result: NominatimForwardResult,
  originalRow: Record<string, string> = {},
): Feature<Point> | null {
  const match = nominatimForwardResultToMatch(result);
  return match ? geocodeMatchToFeature(match, originalRow) : null;
}

/**
 * Resolve a Nominatim reverse result to a display string and address parts, or
 * null when the point could not be reverse-geocoded.
 */
export function nominatimReverseResultToDisplay(
  result: NominatimReverseResult | null,
): ReverseGeocodeDisplay | null {
  if (!result || result.error) return null;
  const displayName = result.display_name?.trim();
  if (!displayName) return null;
  return { displayName, parts: result.address ?? {} };
}

// --- Provider implementations ----------------------------------------------

const nominatimProvider: GeocodingProvider = {
  id: "nominatim",
  label: "Nominatim (OpenStreetMap)",
  forward: true,
  reverse: true,
  supportsBoundsFilter: true,
  requiresApiKey: false,
  acceptsApiKey: false,
  defaultForwardEndpoint: DEFAULT_FORWARD_GEOCODE_ENDPOINT,
  defaultReverseEndpoint: DEFAULT_REVERSE_GEOCODE_ENDPOINT,
  buildForwardUrl: (config, query, options) =>
    buildForwardGeocodeUrl(config.forwardEndpoint, query, {
      email: options.email,
      limit: options.limit,
      bounds: options.bounds,
    }),
  parseForward: (data) =>
    Array.isArray(data)
      ? (data as NominatimForwardResult[])
          .map(nominatimForwardResultToMatch)
          .filter((m): m is GeocodeMatch => m !== null)
      : [],
  buildReverseUrl: (config, lon, lat, options) =>
    buildReverseGeocodeUrl(config.reverseEndpoint, lon, lat, {
      email: options.email,
      zoom: options.zoom,
    }),
  parseReverse: (data) =>
    nominatimReverseResultToDisplay(
      data && typeof data === "object" ? (data as NominatimReverseResult) : null,
    ),
};

/** Read a GeoJSON FeatureCollection's features array, or []. */
function geojsonFeatures(data: unknown): Record<string, unknown>[] {
  if (
    data &&
    typeof data === "object" &&
    Array.isArray((data as { features?: unknown }).features)
  ) {
    return (data as { features: unknown[] }).features.filter(
      (f): f is Record<string, unknown> => !!f && typeof f === "object",
    );
  }
  return [];
}

/** Pull `[lon, lat]` from a GeoJSON Point geometry, or null. */
function pointCoords(feature: Record<string, unknown>): [number, number] | null {
  const geometry = feature.geometry as { coordinates?: unknown } | undefined;
  const coords = geometry?.coordinates;
  if (Array.isArray(coords) && coords.length >= 2) {
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (Number.isFinite(lon) && Number.isFinite(lat)) return [lon, lat];
  }
  return null;
}

const peliasProvider: GeocodingProvider = {
  id: "pelias",
  label: "Pelias",
  forward: true,
  reverse: true,
  supportsBoundsFilter: true,
  // The default endpoint is hosted geocode.earth (key required), but a
  // self-hosted Pelias needs none, so the key is accepted yet not mandatory.
  requiresApiKey: false,
  acceptsApiKey: true,
  defaultForwardEndpoint: "https://api.geocode.earth/v1/search",
  defaultReverseEndpoint: "https://api.geocode.earth/v1/reverse",
  buildForwardUrl: (config, query, options) => {
    const url = new URL(config.forwardEndpoint);
    url.searchParams.set("text", query);
    if (options.limit) url.searchParams.set("size", String(options.limit));
    if (options.bounds) {
      const normalized = normalizeSearchBounds(options.bounds);
      if (normalized.kind === "valid") {
        const [west, south, east, north] = normalized.bounds;
        url.searchParams.set("boundary.rect.min_lon", String(roundBoundsCoord(west)));
        url.searchParams.set("boundary.rect.min_lat", String(roundBoundsCoord(south)));
        url.searchParams.set("boundary.rect.max_lon", String(roundBoundsCoord(east)));
        url.searchParams.set("boundary.rect.max_lat", String(roundBoundsCoord(north)));
      }
    }
    if (config.apiKey) url.searchParams.set("api_key", config.apiKey);
    return url.toString();
  },
  parseForward: (data) =>
    geojsonFeatures(data)
      .map((feature) => {
        const coords = pointCoords(feature);
        if (!coords) return null;
        const props = (feature.properties as Record<string, unknown>) ?? {};
        const bbox = geojsonFeatureBbox(feature);
        return {
          lon: coords[0],
          lat: coords[1],
          displayName: readString(props, "label") ?? "",
          score: coerceScore(props.confidence as number | undefined),
          ...(bbox ? { bbox } : {}),
        } satisfies GeocodeMatch;
      })
      .filter((m): m is GeocodeMatch => m !== null),
  buildReverseUrl: (config, lon, lat) => {
    const url = new URL(config.reverseEndpoint);
    url.searchParams.set("point.lat", String(lat));
    url.searchParams.set("point.lon", String(lon));
    if (config.apiKey) url.searchParams.set("api_key", config.apiKey);
    return url.toString();
  },
  parseReverse: (data) => {
    const feature = geojsonFeatures(data)[0];
    if (!feature) return null;
    const props = (feature.properties as Record<string, unknown>) ?? {};
    const displayName = readString(props, "label")?.trim();
    return displayName ? { displayName, parts: stringifyParts(props) } : null;
  },
};

const arcgisProvider: GeocodingProvider = {
  id: "arcgis",
  label: "ArcGIS World Geocoder",
  forward: true,
  reverse: true,
  supportsBoundsFilter: true,
  requiresApiKey: true,
  acceptsApiKey: true,
  defaultForwardEndpoint:
    "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates",
  defaultReverseEndpoint:
    "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/reverseGeocode",
  buildForwardUrl: (config, query, options) => {
    const url = new URL(config.forwardEndpoint);
    url.searchParams.set("SingleLine", query);
    url.searchParams.set("f", "json");
    url.searchParams.set("outFields", "Match_addr");
    if (options.limit) url.searchParams.set("maxLocations", String(options.limit));
    if (options.bounds) {
      const normalized = normalizeSearchBounds(options.bounds);
      if (normalized.kind === "valid") {
        url.searchParams.set("searchExtent", formatBoundsCsv(normalized.bounds));
      }
    }
    if (config.apiKey) url.searchParams.set("token", config.apiKey);
    return url.toString();
  },
  parseForward: parseArcGISCandidates,
  buildReverseUrl: (config, lon, lat) => {
    const url = new URL(config.reverseEndpoint);
    url.searchParams.set("location", `${lon},${lat}`);
    url.searchParams.set("f", "json");
    if (config.apiKey) url.searchParams.set("token", config.apiKey);
    return url.toString();
  },
  parseReverse: parseArcGISReverse,
};

// --- Organization-hosted ArcGIS GeocodeServer locators ----------------------

/** Spatial references ArcGIS reports for Web Mercator. */
const WEB_MERCATOR_WKIDS = new Set([102100, 102113, 3857, 900913]);
/** Earth radius of the Web Mercator sphere, in meters. */
const WEB_MERCATOR_RADIUS = 6378137;
/** The operations a pasted GeocodeServer URL may already end in. */
const LOCATOR_OPERATION = /\/(findAddressCandidates|reverseGeocode|suggest|geocodeAddresses)$/i;

/** The ArcGIS `error` envelope in a response body, as a {@link GeocoderServiceError}. */
function arcgisServiceError(data: unknown): GeocoderServiceError | null {
  const error = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
  if (!error || typeof error !== "object") return null;
  const code = Number((error as { code?: unknown }).code);
  const message = readString(error, "message") ?? "ArcGIS geocoding service error";
  return new GeocoderServiceError(message, Number.isFinite(code) ? code : undefined);
}

/** The well-known ID of an ArcGIS `spatialReference`, preferring `latestWkid`. */
function spatialReferenceWkid(spatialReference: unknown): number | null {
  if (!spatialReference || typeof spatialReference !== "object") return null;
  const sr = spatialReference as { wkid?: unknown; latestWkid?: unknown };
  const wkid = Number(sr.latestWkid ?? sr.wkid);
  return Number.isFinite(wkid) ? wkid : null;
}

/**
 * A candidate's position as longitude/latitude. Organization-hosted locators
 * often work in a projected system, and ArcGIS ignores an `outSR` it cannot
 * honor, so the reported spatial reference decides: geographic WGS 84 (or none,
 * the World Geocoder's default) is read as is, Web Mercator is unprojected, and
 * anything else is refused rather than plotted in the wrong place.
 *
 * @param x - The candidate's x coordinate.
 * @param y - The candidate's y coordinate.
 * @param wkid - The response's spatial reference, or null when it reports none.
 * @returns The position, or null when the coordinates are not finite or not on Earth.
 * @throws GeocoderServiceError When the coordinates are in an unsupported spatial reference.
 */
function arcgisCandidatePosition(
  x: number,
  y: number,
  wkid: number | null,
): { lon: number; lat: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let lon = x;
  let lat = y;
  if (wkid !== null && WEB_MERCATOR_WKIDS.has(wkid)) {
    lon = (x / WEB_MERCATOR_RADIUS) * (180 / Math.PI);
    lat = (2 * Math.atan(Math.exp(y / WEB_MERCATOR_RADIUS)) - Math.PI / 2) * (180 / Math.PI);
  } else if (wkid !== null && wkid !== 4326) {
    throw new GeocoderServiceError(
      `The geocoder returned coordinates in spatial reference ${wkid}, which GeoLibre cannot place on the map.`,
    );
  }
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null;
  return { lon, lat };
}

/**
 * A candidate's `extent` (`xmin`/`ymin`/`xmax`/`ymax`, in the response's
 * spatial reference) as a west/south/east/north box in degrees, or null when it
 * is missing, malformed, or in a spatial reference that cannot be unprojected.
 *
 * @param extent - The candidate's `extent` member.
 * @param wkid - The response's spatial reference, or null when it reports none.
 * @returns The extent in degrees, or null.
 */
function arcgisCandidateExtent(extent: unknown, wkid: number | null): GeocodeBbox | null {
  if (!extent || typeof extent !== "object") return null;
  const e = extent as { xmin?: unknown; ymin?: unknown; xmax?: unknown; ymax?: unknown };
  // Checked before `Number()`, which reads a null extent as a box at 0, 0.
  if (![e.xmin, e.ymin, e.xmax, e.ymax].every(isCoordinateValue)) return null;
  try {
    const sw = arcgisCandidatePosition(Number(e.xmin), Number(e.ymin), wkid);
    const ne = arcgisCandidatePosition(Number(e.xmax), Number(e.ymax), wkid);
    if (!sw || !ne) return null;
    return normalizeGeocodeBbox(sw.lon, sw.lat, ne.lon, ne.lat);
  } catch {
    // The candidate's own position already reports an unsupported reference.
    return null;
  }
}

/**
 * A candidate's attributes worth keeping: plain values that are not empty.
 * The shape and the location fields the match already carries are dropped.
 */
function candidateAttributes(
  value: unknown,
): Record<string, string | number | boolean> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (/^(shape|x|y|displayx|displayy|xmin|xmax|ymin|ymax)$/i.test(key)) continue;
    if (
      typeof entry === "string"
        ? entry.trim() === ""
        : typeof entry !== "number" && typeof entry !== "boolean"
    )
      continue;
    if (typeof entry === "number" && !Number.isFinite(entry)) continue;
    kept[key] = entry as string | number | boolean;
  }
  return Object.keys(kept).length ? kept : undefined;
}

/**
 * Normalize an ArcGIS `findAddressCandidates` response. Throws the service's
 * error envelope instead of reporting it as "no matches".
 *
 * @param data - The parsed response body.
 * @returns The candidates as normalized matches.
 */
function parseArcGISCandidates(data: unknown): GeocodeMatch[] {
  const error = arcgisServiceError(data);
  if (error) throw error;
  if (!data || typeof data !== "object") return [];
  const body = data as { candidates?: unknown; spatialReference?: unknown };
  if (!Array.isArray(body.candidates)) return [];
  const wkid = spatialReferenceWkid(body.spatialReference);
  return (body.candidates as Record<string, unknown>[])
    .map((candidate) => {
      const location = candidate.location as { x?: unknown; y?: unknown } | undefined;
      const position = arcgisCandidatePosition(Number(location?.x), Number(location?.y), wkid);
      if (!position) return null;
      const attributes = candidateAttributes(candidate.attributes);
      const bbox = arcgisCandidateExtent(candidate.extent, wkid);
      return {
        ...position,
        displayName: readString(candidate, "address") ?? "",
        score: coerceScore(candidate.score as number | undefined),
        ...(attributes ? { attributes } : {}),
        ...(bbox ? { bbox } : {}),
      } satisfies GeocodeMatch;
    })
    .filter((m): m is GeocodeMatch => m !== null);
}

/**
 * Whether an ArcGIS error envelope is the "Unable to find address" answer:
 * code 400 with that text in its message or (Enterprise) its details. Other
 * 400s, such as malformed parameters, are real failures.
 */
function isNoAddressError(data: unknown, error: GeocoderServiceError): boolean {
  if (error.code !== 400) return false;
  const envelope = (data as { error?: { details?: unknown } }).error;
  const details = Array.isArray(envelope?.details) ? envelope.details.join(" ") : "";
  return /unable to find address/i.test(`${error.message} ${details}`);
}

/**
 * Normalize an ArcGIS `reverseGeocode` response. "Unable to find address" comes
 * back as an `error` envelope with code 400, which is a valid empty answer
 * rather than a failure.
 *
 * @param data - The parsed response body.
 * @returns The address, or null when there is none.
 */
function parseArcGISReverse(data: unknown): ReverseGeocodeDisplay | null {
  const error = arcgisServiceError(data);
  if (error && !isNoAddressError(data, error)) throw error;
  const address =
    data && typeof data === "object" ? (data as { address?: unknown }).address : undefined;
  if (!address || typeof address !== "object") return null;
  const displayName = (
    readString(address, "LongLabel") ??
    readString(address, "Match_addr") ??
    readString(address, "Address")
  )?.trim();
  return displayName
    ? { displayName, parts: stringifyParts(address as Record<string, unknown>) }
    : null;
}

/**
 * The GeocodeServer base URL of a pasted locator URL: an operation suffix
 * (`/findAddressCandidates`, ...), the query string and any credentials are
 * dropped, so a token in a pasted URL is never stored.
 *
 * @param input - The URL as typed.
 * @returns The base URL ending in `/GeocodeServer`, or null when it is not one.
 */
export function normalizeArcGISLocatorUrl(input: string | undefined | null): string | null {
  let url: URL;
  try {
    url = new URL((input ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const path = url.pathname.replace(/\/+$/, "").replace(LOCATOR_OPERATION, "");
  if (!/\/GeocodeServer$/i.test(path)) return null;
  url.pathname = path;
  url.search = "";
  url.hash = "";
  url.username = "";
  url.password = "";
  return url.toString();
}

/**
 * Coerce a stored locator to a {@link GeocodingLocator}, or null when it has no
 * usable id or GeocodeServer URL. Used for project files and runtime env, so
 * anything unexpected is dropped rather than trusted.
 *
 * @param value - The stored value.
 * @returns The locator, or null.
 */
export function normalizeGeocodingLocator(value: unknown): GeocodingLocator | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  const url = normalizeArcGISLocatorUrl(
    typeof candidate.url === "string" ? candidate.url : undefined,
  );
  if (!id || !url) return null;
  const text = (key: string) =>
    typeof candidate[key] === "string" && (candidate[key] as string).trim()
      ? (candidate[key] as string).trim()
      : undefined;
  const flag = (key: string) =>
    typeof candidate[key] === "boolean" ? (candidate[key] as boolean) : undefined;
  const addressFields = Array.isArray(candidate.addressFields)
    ? candidate.addressFields.filter(
        (field): field is string => typeof field === "string" && field.trim() !== "",
      )
    : undefined;
  const locator: GeocodingLocator = { id, name: text("name") ?? id, url };
  const portalUrl = text("portalUrl");
  if (portalUrl) locator.portalUrl = portalUrl;
  const singleLineField = text("singleLineField");
  if (singleLineField) locator.singleLineField = singleLineField;
  if (addressFields?.length) locator.addressFields = addressFields;
  const reverse = flag("reverse");
  if (reverse !== undefined) locator.reverse = reverse;
  const suggest = flag("suggest");
  if (suggest !== undefined) locator.suggest = suggest;
  const searchField = text("searchField");
  if (searchField) locator.searchField = searchField;
  return locator;
}

/** What a GeocodeServer's `?f=json` metadata says it supports. */
export type ArcGISLocatorCapabilities = Required<Pick<GeocodingLocator, "reverse" | "suggest">> &
  Pick<GeocodingLocator, "singleLineField" | "addressFields">;

/**
 * Read a GeocodeServer's capabilities from its `?f=json` metadata. A service
 * that lists no `capabilities` (older ArcGIS Server) is taken to support
 * geocoding and reverse geocoding but not suggestions.
 *
 * @param data - The parsed metadata.
 * @returns The capabilities.
 * @throws GeocoderServiceError For an error envelope, or metadata that is not a
 *   GeocodeServer's.
 * @throws GeocoderUnsupportedError When the service does not geocode.
 */
export function parseArcGISLocatorInfo(data: unknown): ArcGISLocatorCapabilities {
  const error = arcgisServiceError(data);
  if (error) throw error;
  if (!data || typeof data !== "object") {
    throw new GeocoderServiceError("The service did not return GeocodeServer metadata.");
  }
  const info = data as Record<string, unknown>;
  const fieldName = (field: unknown) =>
    field && typeof field === "object" ? readString(field, "name")?.trim() || undefined : undefined;
  const addressFields = Array.isArray(info.addressFields)
    ? info.addressFields.map(fieldName).filter((name): name is string => !!name)
    : [];
  const singleLineField = fieldName(info.singleLineAddressField);
  if (!singleLineField && !addressFields.length) {
    throw new GeocoderServiceError("The service did not return GeocodeServer metadata.");
  }
  const listed =
    typeof info.capabilities === "string"
      ? new Set(info.capabilities.split(",").map((entry) => entry.trim().toLowerCase()))
      : null;
  if (listed && !listed.has("geocode")) {
    throw new GeocoderUnsupportedError("This locator does not support geocoding.");
  }
  return {
    singleLineField,
    addressFields: addressFields.length ? addressFields : undefined,
    reverse: listed ? listed.has("reversegeocode") : true,
    suggest: listed ? listed.has("suggest") : false,
  };
}

/**
 * ArcGIS REST `findAddressCandidates` protocol parameter names that a
 * structured input map must never overwrite.
 */
const RESERVED_ARCGIS_QUERY_PARAMS = new Set([
  "f",
  "outsr",
  "outfields",
  "magickey",
  "maxlocations",
  "searchextent",
  "token",
]);

/**
 * Published multi-field input names of a locator, deduplicated in published
 * order. Returns an empty array when the locator publishes zero or one
 * structured field (a single-field locator already works directly in one box).
 *
 * @param locator - The locator, if one is selected.
 * @returns The published structured input field names, or `[]`.
 */
export function arcgisLocatorStructuredFields(locator: GeocodingLocator | undefined): string[] {
  const fields = locator?.addressFields;
  if (!fields || fields.length <= 1) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of fields) {
    const field = raw.trim();
    if (!field || seen.has(field)) continue;
    if (RESERVED_ARCGIS_QUERY_PARAMS.has(field.toLowerCase())) continue;
    seen.add(field);
    unique.push(field);
  }
  return unique.length > 1 ? unique : [];
}

/**
 * Whether `locator` needs a field-by-field structured form for forward search:
 * it publishes multiple `addressFields`, has no `singleLineField`, and the user
 * has not chosen a specific published `searchField` for single-box search.
 *
 * @param locator - The locator, if one is selected.
 * @returns True when single-line search has no published field to target.
 */
export function arcgisLocatorRequiresStructuredInput(
  locator: GeocodingLocator | undefined,
): boolean {
  if (!locator) return false;
  if (locator.singleLineField) return false;
  const fields = arcgisLocatorStructuredFields(locator);
  if (fields.length <= 1) return false;
  if (locator.searchField && fields.includes(locator.searchField)) return false;
  return true;
}

/**
 * Keep only trimmed, non-empty values whose keys are published `addressFields`
 * of `locator` and not reserved ArcGIS query parameters.
 */
export function sanitizeArcGISStructuredFields(
  locator: GeocodingLocator,
  values: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!values || !locator.addressFields?.length) return {};
  const allowed = new Set(locator.addressFields.map((field) => field.trim()).filter(Boolean));
  const kept: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(values)) {
    const key = rawKey.trim();
    if (!key || !allowed.has(key) || RESERVED_ARCGIS_QUERY_PARAMS.has(key.toLowerCase())) continue;
    const value = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!value) continue;
    kept[key] = value;
  }
  return kept;
}

/**
 * The input field a single search string is sent in: the published field the
 * user chose for it, else the locator's single-line field, else its only
 * structured field (an asset ID locator often publishes just one), else
 * ArcGIS's conventional `SingleLine`.
 *
 * @param locator - The locator.
 * @returns The input field name.
 */
export function arcgisLocatorInputField(locator: GeocodingLocator): string {
  // The user's choice, while the service still publishes that field.
  const published = [locator.singleLineField, ...(locator.addressFields ?? [])];
  if (locator.searchField && published.includes(locator.searchField)) return locator.searchField;
  if (locator.singleLineField) return locator.singleLineField;
  if (locator.addressFields?.length === 1) return locator.addressFields[0];
  return "SingleLine";
}

/** The config's locator, or an error naming what is missing. */
function requireLocator(config: GeocoderConfig): GeocodingLocator {
  if (!config.locator) {
    throw new GeocoderUnsupportedError("No ArcGIS GeocodeServer locator is selected.");
  }
  return config.locator;
}

const arcgisLocatorProvider: GeocodingProvider = {
  id: "arcgis-locator",
  label: "ArcGIS GeocodeServer (organization)",
  forward: true,
  // Per locator: see geocoderSupportsReverse.
  reverse: true,
  supportsBoundsFilter: true,
  // A public locator needs no key; a secured one borrows a portal sign-in.
  requiresApiKey: false,
  acceptsApiKey: false,
  // Derived from the selected locator's URL by resolveGeocoderConfig.
  defaultForwardEndpoint: "",
  defaultReverseEndpoint: "",
  buildForwardUrl: (config, query, options) => {
    const locator = requireLocator(config);
    const url = new URL(config.forwardEndpoint || `${locator.url}/findAddressCandidates`);
    const structured = sanitizeArcGISStructuredFields(locator, options.structuredFields);
    const structuredEntries = Object.entries(structured);
    if (structuredEntries.length > 0) {
      for (const [field, value] of structuredEntries) {
        url.searchParams.set(field, value);
      }
    } else if (arcgisLocatorRequiresStructuredInput(locator)) {
      throw new GeocoderUnsupportedError(
        "This locator uses structured input fields. Use the structured search form or choose a search field in Settings → Geocoding.",
      );
    } else {
      url.searchParams.set(arcgisLocatorInputField(locator), query);
    }
    url.searchParams.set("f", "json");
    // Locators often work in a projected system; ask for WGS 84 and check the
    // spatial reference the response reports (see arcgisCandidatePosition).
    url.searchParams.set("outSR", "4326");
    // The candidate's own fields (parcel or asset IDs, address type, ...),
    // only when wanted: a locator can return dozens of them.
    if (options.attributes) url.searchParams.set("outFields", "*");
    if (options.magicKey && structuredEntries.length === 0) {
      url.searchParams.set("magicKey", options.magicKey);
    }
    if (options.bounds) {
      const normalized = normalizeSearchBounds(options.bounds);
      if (normalized.kind === "valid") {
        url.searchParams.set("searchExtent", formatArcGisSearchExtent(normalized.bounds));
      }
    }
    if (options.limit) url.searchParams.set("maxLocations", String(options.limit));
    return url.toString();
  },
  parseForward: parseArcGISCandidates,
  buildReverseUrl: (config, lon, lat) => {
    const locator = requireLocator(config);
    const url = new URL(config.reverseEndpoint || `${locator.url}/reverseGeocode`);
    url.searchParams.set(
      "location",
      JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }),
    );
    url.searchParams.set("outSR", "4326");
    url.searchParams.set("f", "json");
    return url.toString();
  },
  parseReverse: parseArcGISReverse,
};

const mapboxProvider: GeocodingProvider = {
  id: "mapbox",
  label: "Mapbox",
  forward: true,
  reverse: true,
  supportsBoundsFilter: true,
  requiresApiKey: true,
  acceptsApiKey: true,
  defaultForwardEndpoint: "https://api.mapbox.com/geocoding/v5/mapbox.places",
  defaultReverseEndpoint: "https://api.mapbox.com/geocoding/v5/mapbox.places",
  buildForwardUrl: (config, query, options) => {
    const base = config.forwardEndpoint.replace(/\/+$/, "");
    const url = new URL(`${base}/${encodeURIComponent(query)}.json`);
    if (options.limit) url.searchParams.set("limit", String(options.limit));
    if (options.bounds) {
      const normalized = normalizeSearchBounds(options.bounds);
      if (normalized.kind === "valid") {
        url.searchParams.set("bbox", formatBoundsCsv(normalized.bounds));
      }
    }
    if (config.apiKey) url.searchParams.set("access_token", config.apiKey);
    return url.toString();
  },
  parseForward: (data) =>
    geojsonFeatures(data)
      .map((feature) => {
        const center = feature.center as unknown;
        let coords: [number, number] | null = null;
        if (Array.isArray(center) && center.length >= 2) {
          const lon = Number(center[0]);
          const lat = Number(center[1]);
          if (Number.isFinite(lon) && Number.isFinite(lat)) coords = [lon, lat];
        }
        coords ??= pointCoords(feature);
        if (!coords) return null;
        const bbox = geojsonFeatureBbox(feature);
        return {
          lon: coords[0],
          lat: coords[1],
          displayName: readString(feature, "place_name") ?? "",
          score: coerceScore(feature.relevance as number | undefined),
          ...(bbox ? { bbox } : {}),
        } satisfies GeocodeMatch;
      })
      .filter((m): m is GeocodeMatch => m !== null),
  buildReverseUrl: (config, lon, lat) => {
    const base = config.reverseEndpoint.replace(/\/+$/, "");
    const url = new URL(`${base}/${lon},${lat}.json`);
    if (config.apiKey) url.searchParams.set("access_token", config.apiKey);
    return url.toString();
  },
  parseReverse: (data) => {
    const feature = geojsonFeatures(data)[0];
    if (!feature) return null;
    const displayName = readString(feature, "place_name")?.trim();
    return displayName
      ? {
          displayName,
          parts: stringifyParts((feature.properties as Record<string, unknown>) ?? {}),
        }
      : null;
  },
};

/**
 * Detect a Google Geocoding API error embedded in an HTTP 200 body. Google v3
 * returns REQUEST_DENIED / OVER_QUERY_LIMIT / INVALID_REQUEST and friends with
 * a 200 status and the failure only in the `status` field, so `response.ok`
 * alone would silently turn those into empty results. Returns null for OK and
 * ZERO_RESULTS (a successful empty match).
 */
function googleErrorMessage(data: unknown): string | null {
  const status = readString(data, "status");
  if (!status || status === "OK" || status === "ZERO_RESULTS") return null;
  const detail = readString(data, "error_message");
  return detail
    ? `Google geocoder error: ${status} - ${detail}`
    : `Google geocoder error: ${status}`;
}

const googleProvider: GeocodingProvider = {
  id: "google",
  label: "Google",
  forward: true,
  reverse: true,
  // Google Geocoding API `bounds` only biases ranking and does not restrict
  // results to the bounding box.
  supportsBoundsFilter: false,
  requiresApiKey: true,
  acceptsApiKey: true,
  browserCorsRestricted: true,
  defaultForwardEndpoint: "https://maps.googleapis.com/maps/api/geocode/json",
  defaultReverseEndpoint: "https://maps.googleapis.com/maps/api/geocode/json",
  // The Geocoding API has no result-count parameter, so the batch loop's
  // `limit` is intentionally not forwarded; only the top result is used.
  buildForwardUrl: (config, query) => {
    const url = new URL(config.forwardEndpoint);
    url.searchParams.set("address", query);
    if (config.apiKey) url.searchParams.set("key", config.apiKey);
    return url.toString();
  },
  parseForward: (data) => {
    const error = googleErrorMessage(data);
    if (error) throw new Error(error);
    return parseGoogleResults(data);
  },
  buildReverseUrl: (config, lon, lat) => {
    const url = new URL(config.reverseEndpoint);
    url.searchParams.set("latlng", `${lat},${lon}`);
    if (config.apiKey) url.searchParams.set("key", config.apiKey);
    return url.toString();
  },
  parseReverse: (data) => {
    const error = googleErrorMessage(data);
    if (error) throw new Error(error);
    const results =
      data && typeof data === "object" && Array.isArray((data as { results?: unknown }).results)
        ? ((data as { results: unknown[] }).results as Record<string, unknown>[])
        : [];
    const displayName = readString(results[0], "formatted_address")?.trim();
    return displayName ? { displayName, parts: {} } : null;
  },
};

/** Map a Google Geocoding API `results` array onto normalized matches. */
function parseGoogleResults(data: unknown): GeocodeMatch[] {
  const results =
    data && typeof data === "object" && Array.isArray((data as { results?: unknown }).results)
      ? ((data as { results: unknown[] }).results as Record<string, unknown>[])
      : [];
  return results
    .map((result): GeocodeMatch | null => {
      const geometry = result.geometry as { location?: unknown; viewport?: unknown } | undefined;
      const location = geometry?.location as { lat?: unknown; lng?: unknown } | undefined;
      const lat = Number(location?.lat);
      const lon = Number(location?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      // The recommended viewport for the result, which Google always returns.
      type Corner = { lat?: unknown; lng?: unknown } | undefined;
      const viewport = geometry?.viewport as { northeast?: Corner; southwest?: Corner } | undefined;
      const bbox = viewport
        ? normalizeGeocodeBbox(
            viewport.southwest?.lng,
            viewport.southwest?.lat,
            viewport.northeast?.lng,
            viewport.northeast?.lat,
          )
        : null;
      return {
        lat,
        lon,
        displayName: readString(result, "formatted_address") ?? "",
        score: null,
        ...(bbox ? { bbox } : {}),
      };
    })
    .filter((m): m is GeocodeMatch => m !== null);
}

// --- CartoCiudad (IGN/CNIG — Spanish national geocoder) -------------------

/**
 * A single CartoCiudad forward/reverse geocoding result. The API returns one
 * object (not an array) for both forward (`find`) and reverse (`reverseGeocode`)
 * lookups, even for an ambiguous query. `lat`/`lng` are top-level numbers.
 *
 * There is no in-body success flag or confidence signal to check. A query the
 * geocoder cannot match comes back as HTTP 204 with an empty body rather than
 * an object carrying a failure code, so {@link readGeocodeJson} turns it into
 * "no results" before a parser ever sees it. The `state`/`stateMsg` fields are
 * vestigial: IGN's own service docs record them as suppressed in the current
 * Elasticsearch-backed geocoder, which "cannot configure candidate output by
 * degree of match", so `state` is permanently 0 and `stateMsg` empty
 * (github.com/IDEESpain/Cartociudad). Neither is modeled here, and matches
 * carry `score: null` because the API exposes no ranking to map onto it.
 */
interface CartoCiudadResult {
  lat: number;
  lng: number;
  address?: string;
  type?: string;
  tip_via?: string;
  portalNumber?: number | string;
  postalCode?: string;
  poblacion?: string;
  muni?: string;
  province?: string;
  comunidadAutonoma?: string;
  refCatastral?: string;
  [key: string]: unknown;
}

/**
 * Read a CartoCiudad `lat`/`lng` field as a finite number, or null when the
 * field is absent, blank, or not numeric (`"NaN"` and `"invalid"` included).
 * Guarding the raw value matters because `Number(null)` is 0, which would turn
 * a coordinate-less response into a match in the Gulf of Guinea.
 */
function cartociudadCoordinate(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Validated WGS84 position for a result, or null when it carries none. */
function cartociudadCoords(r: CartoCiudadResult): { lat: number; lon: number } | null {
  const lat = cartociudadCoordinate(r.lat);
  const lon = cartociudadCoordinate(r.lng);
  if (lat === null || lon === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/** Default endpoints for the public CartoCiudad REST API (no auth required). */
const CARTOCIUDAD_FORWARD_ENDPOINT = "https://www.cartociudad.es/geocoder/api/geocoder/find";
const CARTOCIUDAD_REVERSE_ENDPOINT =
  "https://www.cartociudad.es/geocoder/api/geocoder/reverseGeocode";

/**
 * Build a human-readable display name from CartoCiudad address fields.
 * Format: "Tip Via Address Num, CP Poblacion (Province)"
 */
function cartociudadDisplayName(r: CartoCiudadResult): string {
  const parts: string[] = [];
  const streetParts = [r.tip_via, r.address]
    .filter((s) => s && String(s).trim())
    .map((s) => String(s).trim());
  if (streetParts.length) {
    let street = streetParts.join(" ");
    const portalNumber =
      r.portalNumber === undefined || r.portalNumber === null ? "" : String(r.portalNumber).trim();
    if (portalNumber) street += ` ${portalNumber}`;
    parts.push(street);
  }
  // `poblacion` is null on some results that still carry `muni` — a road
  // kilometre point such as "A-6 km 120" answers with muni "Espinosa de los
  // Caballeros" and no poblacion — so fall back to the municipality rather than
  // drop it from the display name. When both are present, `poblacion` wins as
  // the more specific locality.
  const localityName = [r.poblacion, r.muni].find((s) => s && String(s).trim());
  const locality = [r.postalCode, localityName]
    .filter((s) => s && String(s).trim())
    .map((s) => String(s).trim())
    .join(" ");
  if (locality) parts.push(locality);
  const province = r.province ? String(r.province).trim() : "";
  if (province) parts.push(`(${province})`);
  return parts.join(", ") || r.address || r.poblacion || r.muni || "";
}

const cartociudadProvider: GeocodingProvider = {
  id: "cartociudad",
  label: "CartoCiudad (IGN España)",
  forward: true,
  reverse: true,
  // CartoCiudad `/find` has no bounding-box or extent query parameter.
  supportsBoundsFilter: false,
  requiresApiKey: false,
  acceptsApiKey: false,
  defaultForwardEndpoint: CARTOCIUDAD_FORWARD_ENDPOINT,
  defaultReverseEndpoint: CARTOCIUDAD_REVERSE_ENDPOINT,
  buildForwardUrl: (config, query) => {
    const url = new URL(config.forwardEndpoint);
    url.searchParams.set("q", query);
    // `find` answers with one best result and has no result-count parameter, so
    // the batch loop's `limit` is intentionally not forwarded.
    return url.toString();
  },
  parseForward: (data) => {
    // `find` returns a single object, never an array — verified against the live
    // endpoint with an ambiguous query ("calle mayor"), which still answers with
    // one object rather than a candidate list.
    if (!data || typeof data !== "object" || Array.isArray(data)) return [];
    const r = data as CartoCiudadResult;
    const coords = cartociudadCoords(r);
    if (!coords) return [];
    const displayName = cartociudadDisplayName(r).trim();
    if (!displayName) return [];
    return [
      {
        lat: coords.lat,
        lon: coords.lon,
        displayName,
        score: null,
      },
    ];
  },
  buildReverseUrl: (config, lon, lat) => {
    const url = new URL(config.reverseEndpoint);
    url.searchParams.set("lat", String(lat));
    url.searchParams.set("lon", String(lon));
    return url.toString();
  },
  parseReverse: (data) => {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const r = data as CartoCiudadResult;
    if (!cartociudadCoords(r)) return null;
    const displayName = cartociudadDisplayName(r).trim();
    if (!displayName) return null;
    // Build a structured address-parts record from the rich CartoCiudad fields.
    const parts: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      type: r.type,
      tip_via: r.tip_via,
      address: r.address,
      portalNumber: r.portalNumber,
      postalCode: r.postalCode,
      poblacion: r.poblacion,
      muni: r.muni,
      province: r.province,
      comunidadAutonoma: r.comunidadAutonoma,
      refCatastral: r.refCatastral,
    })) {
      if (value !== undefined && value !== null && value !== "") parts[key] = String(value);
    }
    return { displayName, parts };
  },
};

const MAPRICOT_BASE = "https://api.mapricot.com/geocoding/v1";

function mapricotResults(data: unknown): Record<string, unknown>[] {
  if (!data || typeof data !== "object") return [];
  const results = (data as { results?: unknown }).results;
  if (!Array.isArray(results)) return [];
  return results.filter(
    (result): result is Record<string, unknown> =>
      !!result && typeof result === "object" && !Array.isArray(result),
  );
}

const mapricotProvider: GeocodingProvider = {
  id: "mapricot",
  label: "Mapricot",
  forward: true,
  reverse: true,
  // Mapricot `/search` only supports a `focus` bias point and country codes,
  // not a bounding-box filter.
  supportsBoundsFilter: false,
  requiresApiKey: true,
  acceptsApiKey: true,
  fixedEndpoints: true,
  attributionUrl: "https://mapricot.com/docs/attribution/",
  defaultForwardEndpoint: `${MAPRICOT_BASE}/search`,
  defaultReverseEndpoint: `${MAPRICOT_BASE}/reverse`,
  buildForwardUrl: (config, query, options) => {
    const url = new URL(config.forwardEndpoint);
    url.searchParams.set("q", query);
    url.searchParams.set("limit", String(options.limit ?? 1));
    return url.toString();
  },
  buildReverseUrl: (config, lon, lat) => {
    const url = new URL(config.reverseEndpoint);
    url.searchParams.set("lat", String(lat));
    url.searchParams.set("lon", String(lon));
    url.searchParams.set("limit", "1");
    return url.toString();
  },
  requestHeaders: (config, requestUrl) => {
    const url = new URL(requestUrl);
    // Do not send credentials to project-configured endpoints or redirectors.
    if (
      url.origin !== "https://api.mapricot.com" ||
      url.username ||
      url.password ||
      ![`${MAPRICOT_BASE}/search`, `${MAPRICOT_BASE}/reverse`].includes(
        `${url.origin}${url.pathname}`,
      )
    ) {
      throw new Error("Mapricot requires its official HTTPS geocoding endpoints.");
    }
    const key = config.apiKey?.trim();
    if (!key) throw new GeocoderServiceError("Mapricot requires an API key.", 401);
    if (nativeGeocodingFetch ? !key.startsWith("mapricot_sk_") : !key.startsWith("mapricot_pk_")) {
      throw new GeocoderServiceError(
        nativeGeocodingFetch
          ? "Mapricot desktop geocoding requires a server key."
          : "Mapricot web geocoding requires an origin-restricted browser key.",
        401,
      );
    }
    return { Authorization: `Bearer ${key}` };
  },
  parseForward: (data) =>
    mapricotResults(data).flatMap((result) => {
      const { lat, lon, label } = result;
      if (
        typeof lat !== "number" ||
        typeof lon !== "number" ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        Math.abs(lat) > 90 ||
        Math.abs(lon) > 180 ||
        typeof label !== "string" ||
        !label.trim()
      )
        return [];
      return [{ lat, lon, displayName: label, score: null }];
    }),
  parseReverse: (data) => {
    const result = mapricotResults(data)[0];
    if (!result) return null;
    const displayName = readString(result, "label")?.trim();
    if (!displayName) return null;
    const address = result.address;
    return {
      displayName,
      parts:
        address && typeof address === "object" && !Array.isArray(address)
          ? stringifyParts(address as Record<string, unknown>)
          : {},
    };
  },
};

// --- CoRE Stack / Custom Gazetteer (`/api/v2/search/`) --------------------

export const CORESTACK_DEFAULT_SEARCH_PATH = "/api/v2/search/";

/**
 * Normalize a CoRE Stack base URL or endpoint into a `/api/v2/search/` URL.
 * Accepts both root-relative paths (`/api/v2/search/`) and full origins
 * (`https://geoserver.core-stack.org` -> `https://geoserver.core-stack.org/api/v2/search/`).
 */
export function normalizeCoreStackSearchUrl(baseUrlOrEndpoint?: string | null): string {
  const trimmed = baseUrlOrEndpoint?.trim();
  if (!trimmed) return CORESTACK_DEFAULT_SEARCH_PATH;
  if (/\/api\/v2\/search\/?$/i.test(trimmed)) {
    return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  }
  if (/\/api\/v2\/search\?/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed.replace(/\/+$/, "")}/api/v2/search/`;
}

function buildRelativeOrAbsoluteUrl(endpoint: string, mutate: (url: URL) => void): string {
  const trimmed = endpoint.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    const url = new URL(trimmed, "http://geolibre.local");
    mutate(url);
    return `${url.pathname}${url.search}${url.hash}`;
  }
  const url = new URL(trimmed);
  mutate(url);
  return url.toString();
}

function parseBboxArray(value: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const nums = value.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  const [west, south, east, north] = nums;
  if (
    Math.abs(south) > 90 ||
    Math.abs(north) > 90 ||
    Math.abs(west) > 180 ||
    Math.abs(east) > 180
  ) {
    return undefined;
  }
  return [west, south, east, north];
}

function extractRingBbox(coords: unknown): [number, number, number, number] | undefined {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  const walk = (node: unknown) => {
    if (!Array.isArray(node)) return;
    if (
      node.length >= 2 &&
      typeof node[0] === "number" &&
      typeof node[1] === "number" &&
      Number.isFinite(node[0]) &&
      Number.isFinite(node[1])
    ) {
      minLon = Math.min(minLon, node[0]);
      maxLon = Math.max(maxLon, node[0]);
      minLat = Math.min(minLat, node[1]);
      maxLat = Math.max(maxLat, node[1]);
      return;
    }
    for (const child of node) walk(child);
  };
  walk(coords);
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) return undefined;
  return [minLon, minLat, maxLon, maxLat];
}

function parseCoreStackItem(raw: unknown, trace?: unknown): GeocodeMatch | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const props =
    record.properties && typeof record.properties === "object"
      ? (record.properties as Record<string, unknown>)
      : record;

  const bbox =
    parseBboxArray(record.bbox) ??
    parseBboxArray(props.bbox) ??
    (record.geometry && typeof record.geometry === "object"
      ? extractRingBbox((record.geometry as { coordinates?: unknown }).coordinates)
      : undefined);

  const center = Array.isArray(record.center)
    ? record.center
    : Array.isArray(props.center)
      ? props.center
      : undefined;
  const geomCoords = pointCoords(record);

  const rawLat =
    record.lat ??
    record.latitude ??
    props.lat ??
    props.latitude ??
    (center && center.length >= 2 ? center[1] : undefined) ??
    (geomCoords ? geomCoords[1] : undefined) ??
    (bbox ? (bbox[1] + bbox[3]) / 2 : undefined);
  const rawLon =
    record.lon ??
    record.lng ??
    record.longitude ??
    props.lon ??
    props.lng ??
    props.longitude ??
    (center && center.length >= 2 ? center[0] : undefined) ??
    (geomCoords ? geomCoords[0] : undefined) ??
    (bbox ? (bbox[0] + bbox[2]) / 2 : undefined);

  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return null;
  }

  const displayName =
    readString(record, "displayName") ??
    readString(record, "display_name") ??
    readString(props, "displayName") ??
    readString(props, "display_name") ??
    readString(props, "label") ??
    readString(props, "name") ??
    "";

  const meta = record.matchMeta ?? props.matchMeta ?? props.match_meta;
  const matchMeta =
    meta && typeof meta === "object" ? (meta as Record<string, unknown>) : undefined;
  const hierarchy = record.hierarchy ?? props.hierarchy;
  const parseTrace = record.parseTrace ?? props.parseTrace ?? props.parse_trace ?? trace;
  const score = coerceScore(
    (record.score ??
      props.score ??
      matchMeta?.score ??
      record.relevance ??
      props.relevance ??
      props.importance) as number | string | undefined,
  );

  const entityType =
    readString(record, "entityType") ??
    readString(record, "entity_type") ??
    readString(props, "entityType") ??
    readString(props, "entity_type");
  const entityId =
    readString(record, "entityId") ??
    readString(record, "entity_id") ??
    readString(props, "entityId") ??
    readString(props, "entity_id") ??
    readString(record, "id") ??
    readString(props, "id");

  const rawCodes =
    (record.locationCodes && typeof record.locationCodes === "object"
      ? (record.locationCodes as GeocodeLocationCodes)
      : undefined) ??
    (record.location_codes && typeof record.location_codes === "object"
      ? (record.location_codes as GeocodeLocationCodes)
      : undefined) ??
    (props.locationCodes && typeof props.locationCodes === "object"
      ? (props.locationCodes as GeocodeLocationCodes)
      : undefined) ??
    (props.location_codes && typeof props.location_codes === "object"
      ? (props.location_codes as GeocodeLocationCodes)
      : undefined);

  const topOlc = readString(record, "olc") ?? readString(props, "olc");
  const topDigipin = readString(record, "digipin") ?? readString(props, "digipin");
  const olc = topOlc ?? rawCodes?.olc;
  const digipin = topDigipin ?? rawCodes?.digipin;
  const coreStackCode =
    readString(record, "coreStackCode") ??
    readString(props, "coreStackCode") ??
    readString(props, "core_stack_code") ??
    readString(rawCodes, "coreStackCode");
  const locationCodes: GeocodeLocationCodes = {
    ...rawCodes,
    ...(olc && { olc }),
    ...(digipin && { digipin }),
    ...(coreStackCode && { coreStackCode }),
  };
  const geometry = record.geometry as Geometry | undefined;
  const rawInView = matchMeta?.in_view ?? matchMeta?.inView ?? record.in_view ?? record.inView;
  const inView = typeof rawInView === "boolean" ? rawInView : undefined;
  return {
    lat,
    lon,
    displayName,
    score,
    ...(geometry?.type === "Polygon" && { polygon: geometry }),
    ...(olc && { olc }),
    ...(digipin && { digipin }),
    ...(coreStackCode && { coreStackCode }),
    ...(hierarchy != null && { hierarchy }),
    ...(matchMeta && { matchMeta }),
    ...(inView !== undefined && { inView }),
    ...(parseTrace != null && { parseTrace }),
    ...(bbox ? { bbox } : {}),
    ...(entityType ? { entityType } : {}),
    ...(entityId ? { entityId } : {}),
    ...(Object.keys(locationCodes).length ? { locationCodes } : {}),
  };
}

const corestackProvider: GeocodingProvider = {
  id: "corestack",
  label: "CoRE Stack Gazetteer",
  forward: true,
  reverse: false,
  supportsBoundsFilter: true,
  requiresApiKey: false,
  acceptsApiKey: true,
  defaultForwardEndpoint: CORESTACK_DEFAULT_SEARCH_PATH,
  defaultReverseEndpoint: "",
  requestHeaders: (config): Record<string, string> =>
    config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
  buildForwardUrl: (config, query, options) => {
    const rawEndpoint = config.forwardEndpoint?.trim();
    const endpoint = rawEndpoint
      ? /^https?:\/\/[^/]+\/?$/i.test(rawEndpoint)
        ? normalizeCoreStackSearchUrl(rawEndpoint)
        : rawEndpoint
      : normalizeCoreStackSearchUrl(config.baseUrl);
    const effectiveBbox = options.viewBbox ?? options.bounds;
    const effectiveScope =
      options.searchScope ?? (options.bounds && !options.viewBbox ? "view" : undefined);
    return buildRelativeOrAbsoluteUrl(endpoint, (url) => {
      url.searchParams.set("q", query);
      if (options.limit) url.searchParams.set("limit", String(options.limit));
      if (
        effectiveScope !== "india" &&
        typeof options.biasLat === "number" &&
        Number.isFinite(options.biasLat) &&
        typeof options.biasLon === "number" &&
        Number.isFinite(options.biasLon)
      ) {
        url.searchParams.set("bias_lat", String(options.biasLat));
        url.searchParams.set("bias_lon", String(options.biasLon));
      }
      if (
        effectiveScope !== "india" &&
        typeof options.zoom === "number" &&
        Number.isFinite(options.zoom)
      ) {
        url.searchParams.set("zoom", String(Math.round(options.zoom * 100) / 100));
      }
      if (
        effectiveScope !== "india" &&
        Array.isArray(effectiveBbox) &&
        effectiveBbox.length === 4 &&
        effectiveBbox.every((v) => typeof v === "number" && Number.isFinite(v)) &&
        effectiveBbox[0] <= effectiveBbox[2] &&
        effectiveBbox[1] <= effectiveBbox[3]
      ) {
        url.searchParams.set(
          "view_bbox",
          effectiveBbox.map((v) => Number(v).toFixed(4)).join(","),
        );
      }
      if (effectiveScope && effectiveScope !== "auto") {
        url.searchParams.set("search_scope", effectiveScope);
      }
      if (options.softScope) {
        url.searchParams.set("soft_scope", "true");
      }
    });
  },
  parseForward: (data) => {
    if (!data || typeof data !== "object") return [];
    const obj = data as Record<string, unknown>;
    const container =
      obj.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : obj;
    const items =
      [container, container.results, container.items, container.hits, container.features].find(
        Array.isArray,
      ) ?? [];
    const trace =
      container.parseTrace ?? container.parse_trace ?? obj.parseTrace ?? obj.parse_trace;
    return items
      .map((item) => parseCoreStackItem(item, trace))
      .filter((m): m is GeocodeMatch => m !== null);
  },
  buildReverseUrl: () => "",
  parseReverse: () => null,
};

const noneProvider: GeocodingProvider = {
  id: "none",
  label: "None (offline)",
  forward: false,
  reverse: false,
  supportsBoundsFilter: false,
  requiresApiKey: false,
  acceptsApiKey: false,
  defaultForwardEndpoint: "",
  defaultReverseEndpoint: "",
  buildForwardUrl: () => "",
  buildReverseUrl: () => "",
  parseForward: () => [],
  parseReverse: () => null,
};

/** All selectable geocoding providers, Nominatim first (the default). */
export const GEOCODING_PROVIDERS: readonly GeocodingProvider[] = [
  nominatimProvider,
  peliasProvider,
  arcgisProvider,
  arcgisLocatorProvider,
  mapboxProvider,
  mapricotProvider,
  googleProvider,
  cartociudadProvider,
  corestackProvider,
  noneProvider,
];

const PROVIDERS_BY_ID = new Map<GeocodingProviderId, GeocodingProvider>(
  GEOCODING_PROVIDERS.map((provider) => [provider.id, provider]),
);

/** Coerce an arbitrary string to a known provider id, defaulting to Nominatim. */
export function normalizeGeocodingProviderId(
  value: string | undefined | null,
): GeocodingProviderId {
  const id = value?.trim() as GeocodingProviderId | undefined;
  return id && PROVIDERS_BY_ID.has(id) ? id : DEFAULT_GEOCODING_PROVIDER_ID;
}

/** Look up a provider by id, falling back to Nominatim for unknown ids. */
export function getGeocodingProvider(id: string | undefined | null): GeocodingProvider {
  return PROVIDERS_BY_ID.get(normalizeGeocodingProviderId(id)) ?? nominatimProvider;
}

/**
 * Resolve the geocoder configuration from runtime env, falling back to the
 * selected provider's default endpoints. `VITE_GEOCODER_PROVIDER` selects the
 * backend; `VITE_GEOCODER_ENDPOINT`/`VITE_GEOCODER_REVERSE_ENDPOINT` override
 * the endpoints (except for `arcgis-locator`, whose endpoints always come from
 * `VITE_GEOCODER_LOCATOR`); `VITE_GEOCODER_EMAIL` supplies the contact email; and
 * `VITE_GEOCODER_API_KEY` supplies the API key for keyed providers.
 */
export function getGeocoderConfig(): GeocoderConfig {
  const env = getRuntimeEnvironment();
  const provider = getGeocodingProvider(env.VITE_GEOCODER_PROVIDER);
  // The `arcgis-locator` provider's selected locator travels as JSON in
  // `VITE_GEOCODER_LOCATOR`, so the reverse-geocode plugin (which reads runtime
  // env, not the store) can build its requests.
  let locator: GeocodingLocator | undefined;
  if (provider.id === "arcgis-locator" && env.VITE_GEOCODER_LOCATOR) {
    try {
      locator = normalizeGeocodingLocator(JSON.parse(env.VITE_GEOCODER_LOCATOR)) ?? undefined;
    } catch {
      locator = undefined;
    }
  }
  const endpoints = locator ? locatorEndpoints(locator) : provider;
  // A locator's endpoints always come from its own URL: an override would send
  // its requests, and the portal token they may carry, somewhere else.
  const overrides = provider.id === "arcgis-locator" || provider.fixedEndpoints ? {} : env;
  const baseUrl = env.VITE_GEOCODER_BASE_URL?.trim() || undefined;
  const forwardEndpoint =
    overrides.VITE_GEOCODER_ENDPOINT?.trim() ||
    (provider.id === "corestack" && baseUrl
      ? normalizeCoreStackSearchUrl(baseUrl)
      : endpoints.defaultForwardEndpoint);
  return {
    providerId: provider.id,
    ...(env.VITE_GEOCODER_LOCAL_ONLY === "1" && { localOnly: true }),
    ...(baseUrl ? { baseUrl } : {}),
    forwardEndpoint,
    reverseEndpoint:
      overrides.VITE_GEOCODER_REVERSE_ENDPOINT?.trim() || endpoints.defaultReverseEndpoint,
    email: env.VITE_GEOCODER_EMAIL?.trim() || undefined,
    apiKey: env.VITE_GEOCODER_API_KEY?.trim() || undefined,
    ...(locator ? { locator } : {}),
  };
}

/** A locator's operation URLs, derived from its base GeocodeServer URL. */
function locatorEndpoints(locator: GeocodingLocator): {
  defaultForwardEndpoint: string;
  defaultReverseEndpoint: string;
} {
  return {
    defaultForwardEndpoint: `${locator.url}/findAddressCandidates`,
    defaultReverseEndpoint: `${locator.url}/reverseGeocode`,
  };
}

/**
 * The locator the `arcgis-locator` provider uses: the one `locatorId` names,
 * else the first configured.
 *
 * @param input - The geocoding preference.
 * @returns The locator, or undefined when none is configured.
 */
export function selectedGeocodingLocator(
  input: Pick<GeocodingPreferenceInput, "locators" | "locatorId">,
): GeocodingLocator | undefined {
  const locators = input.locators ?? [];
  return locators.find((locator) => locator.id === input.locatorId) ?? locators[0];
}

/** Whether project geocoding preferences inherit runtime environment defaults. */
export function inheritsGeocoderDefaults(prefs: GeocodingPreferenceInput): boolean {
  return (
    (!prefs.providerId || prefs.providerId === "nominatim") &&
    prefs.useRuntimeDefaults !== false &&
    !prefs.forwardEndpoint &&
    !prefs.reverseEndpoint &&
    !prefs.apiKeys?.nominatim
  );
}

/** Inputs to {@link resolveGeocoderConfig}, mirroring the project preference. */
export interface GeocodingPreferenceInput {
  useRuntimeDefaults?: boolean;
  localOnly?: boolean;
  providerId?: string;
  /** Per-provider API keys keyed by provider id. */
  apiKeys?: Record<string, string>;
  /** Optional base URL (used e.g. by `"corestack"` to resolve `/api/v2/search/`). */
  baseUrl?: string;
  /** Optional custom forward endpoint (else the provider default). */
  forwardEndpoint?: string;
  /** Optional custom reverse endpoint (else the provider default). */
  reverseEndpoint?: string;
  email?: string;
  /** Configured ArcGIS GeocodeServer locators. */
  locators?: GeocodingLocator[];
  /** The locator the `arcgis-locator` provider uses. */
  locatorId?: string;
}

/**
 * Whether `input` targets the built-in default endpoints for its provider.
 * Used to keep device-stored provider API keys from being sent to (or
 * overwritten by) custom endpoints configured in a loaded project.
 */
export function usesBuiltInGeocoderEndpoints(
  input: Pick<GeocodingPreferenceInput, "providerId" | "forwardEndpoint" | "reverseEndpoint">,
  providerIdOverride?: string,
): boolean {
  const provider = getGeocodingProvider(providerIdOverride ?? input.providerId);
  if (provider.id === "arcgis-locator") return false;
  if (provider.fixedEndpoints) return true;
  const forwardEndpoint = input.forwardEndpoint?.trim() || provider.defaultForwardEndpoint;
  const reverseEndpoint = input.reverseEndpoint?.trim() || provider.defaultReverseEndpoint;
  return (
    forwardEndpoint === provider.defaultForwardEndpoint &&
    reverseEndpoint === provider.defaultReverseEndpoint
  );
}

/**
 * Build a {@link GeocoderConfig} from structured project preferences. Used by
 * the geocode dialog so a per-run provider choice resolves the right endpoints
 * and API key without round-tripping through runtime env.
 */
export function resolveGeocoderConfig(
  input: GeocodingPreferenceInput,
  lookup: ProjectCredentialLookup = lookupProjectCredential,
): GeocoderConfig {
  const provider = getGeocodingProvider(input.providerId);
  if (provider.id === "arcgis-locator") {
    // A locator's endpoints come from its own URL; the project-wide overrides
    // belong to the built-in providers.
    const locator = selectedGeocodingLocator(input);
    const endpoints = locator ? locatorEndpoints(locator) : provider;
    return {
      providerId: provider.id,
      forwardEndpoint: endpoints.defaultForwardEndpoint,
      reverseEndpoint: endpoints.defaultReverseEndpoint,
      email: input.email?.trim() || undefined,
      ...(locator ? { locator } : {}),
    };
  }
  const overrides = provider.fixedEndpoints ? {} : input;
  const baseUrl = input.baseUrl?.trim() || undefined;
  const forwardEndpoint =
    overrides.forwardEndpoint?.trim() ||
    (provider.id === "corestack" && baseUrl
      ? normalizeCoreStackSearchUrl(baseUrl)
      : provider.defaultForwardEndpoint);
  const reverseEndpoint = overrides.reverseEndpoint?.trim() || provider.defaultReverseEndpoint;
  // Only fall back to a device-stored provider API key when requests target the
  // provider's built-in endpoints, so a loaded project with a custom endpoint
  // cannot exfiltrate the user's stored key to an arbitrary host. Inline keys
  // set directly on the project still apply to custom endpoints.
  const storedApiKey = usesBuiltInGeocoderEndpoints(input, provider.id)
    ? lookup(geocodingApiKeyAccount(provider.id))?.trim()
    : undefined;
  return {
    providerId: provider.id,
    ...(baseUrl ? { baseUrl } : {}),
    forwardEndpoint,
    reverseEndpoint,
    email: input.email?.trim() || undefined,
    ...(input.localOnly ? { localOnly: true } : {}),
    apiKey: input.apiKeys?.[provider.id]?.trim() || storedApiKey || undefined,
  };
}

/** Hostname of `endpoint`, or null when it does not parse as a URL. */
function geocoderHostname(endpoint: string): string | null {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return null;
  }
}

/** Whether `hostname` is the public CartoCiudad service or a subdomain of it. */
function isCartociudadHost(hostname: string | null): boolean {
  if (hostname === null) return false;
  return hostname === CARTOCIUDAD_PUBLIC_HOST || hostname.endsWith(`.${CARTOCIUDAD_PUBLIC_HOST}`);
}

/**
 * Whether requests to `endpoint` must be throttled AND row-capped. True for the
 * public Nominatim host (its usage policy applies) and, defensively, for any
 * endpoint that does not parse as a URL. Every other host (a self-hosted
 * Nominatim or a keyed provider) returns false.
 *
 * Note this is the *Nominatim policy* gate, not "is this host paced at all" —
 * see {@link geocoderMinIntervalMs}, which paces CartoCiudad more gently
 * without capping its row count.
 */
export function shouldThrottle(endpoint: string): boolean {
  const trimmed = endpoint.trim();
  if (trimmed.startsWith("/")) return false;
  const hostname = geocoderHostname(trimmed);
  return hostname === null || hostname === NOMINATIM_PUBLIC_HOST;
}

/**
 * The row cap to apply for `endpoint`: a finite cap for the public Nominatim
 * host, else Infinity. CartoCiudad is uncapped — IGN publishes no row limit and
 * its own bulk address geocoder processes up to 60,000 records per run, so a
 * cap here would be an invented constraint. It is still paced; see
 * {@link geocoderMinIntervalMs}.
 */
export function rowCap(endpoint: string): number {
  return shouldThrottle(endpoint) ? PUBLIC_GEOCODE_ROW_CAP : Number.POSITIVE_INFINITY;
}

/**
 * Minimum spacing (ms) between requests for `endpoint`. Gated on the hostname,
 * not the selected provider, so pointing any provider at the public Nominatim
 * host still honors its 1 req/sec policy.
 *
 * CartoCiudad gets a gentler pace of its own. IGN documents no rate limit for
 * the single-lookup `find`/`reverseGeocode` endpoints either way, so the honest
 * position is that unbounded bursting is unverified rather than sanctioned:
 * a large CSV run against a free public government service with zero spacing
 * risks getting the caller's IP throttled and degrading the service for
 * everyone. Nominatim's 1 req/sec is that provider's published policy and is
 * not borrowed here. Keyed providers and self-hosted endpoints are paced by
 * their own quotas, not by us.
 */
export function geocoderMinIntervalMs(endpoint: string): number {
  if (shouldThrottle(endpoint)) return NOMINATIM_MIN_INTERVAL_MS;
  return isCartociudadHost(geocoderHostname(endpoint)) ? CARTOCIUDAD_MIN_INTERVAL_MS : 0;
}

/** Hosted Pelias service that rejects keyless requests. */
const GEOCODE_EARTH_HOST_SUFFIX = "geocode.earth";

/**
 * Whether `config` cannot geocode without an API key. True for the keyed
 * providers (ArcGIS, Mapbox, Google) and for Pelias only when it targets the
 * hosted geocode.earth endpoint (a self-hosted Pelias needs no key). Drives the
 * batch dialog's "missing key" warning and disabled run.
 */
export function geocoderNeedsApiKey(config: GeocoderConfig): boolean {
  const provider = getGeocodingProvider(config.providerId);
  if (provider.requiresApiKey) return true;
  if (provider.id === "pelias") {
    try {
      const host = new URL(config.forwardEndpoint).hostname;
      return host === GEOCODE_EARTH_HOST_SUFFIX || host.endsWith(`.${GEOCODE_EARTH_HOST_SUFFIX}`);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Milliseconds to wait before starting the next request so consecutive
 * requests are spaced at least `intervalMs` apart, measured from the previous
 * request's start time (not its completion) so a slow network does not double
 * the wait. Returns 0 for the first request or when enough time has elapsed.
 */
export function nextDelayMs(lastStartedAt: number | null, now: number, intervalMs: number): number {
  if (lastStartedAt === null) return 0;
  return Math.max(0, intervalMs - (now - lastStartedAt));
}

/** Retries {@link withGeocodeRetry} makes after the first attempt, by default. */
const GEOCODE_RETRY_LIMIT = 4;
/** The first backoff step when the service sends no `Retry-After`; it doubles each retry. */
const GEOCODE_RETRY_BASE_MS = 2_000;
/** The longest single wait. A longer `Retry-After` ends the retries at once. */
const GEOCODE_RETRY_MAX_MS = 60_000;

/**
 * Parse an HTTP `Retry-After` value into milliseconds from `now`. The value is
 * either a whole number of seconds (`"120"`) or an HTTP date
 * (`"Wed, 21 Oct 2026 07:28:00 GMT"`). Returns 0 for a date already past, and
 * undefined for a missing or unreadable value.
 *
 * A date is measured against `now`. For a geocoder's response, that is the
 * response's own `Date` header when it can be read, so the wait follows the
 * service's clock. Otherwise it is this machine's clock, and a clock running
 * behind the service's adds its lag to the wait: a lag of more than a minute
 * makes {@link withGeocodeRetry} give up at once.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  // Every RFC 9110 HTTP-date format (IMF-fixdate, RFC 850, asctime) begins with
  // a weekday name, so reject non-HTTP strings ("1.5", "soon 3") that V8's
  // lenient Date.parse would otherwise accept.
  if (
    !/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)(?:,|\s)/i.test(
      trimmed,
    )
  ) {
    return undefined;
  }
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** One wait {@link withGeocodeRetry} is about to make, reported through `onRetry`. */
export interface GeocodeRetry {
  /** 1 for the first retry. */
  attempt: number;
  /** How long it waits before that retry. */
  delayMs: number;
  /** The refusal that caused it. */
  error: GeocoderServiceError;
}

/** Options for {@link withGeocodeRetry}. */
export interface GeocodeRetryOptions {
  /** Aborts a pending wait, which then rejects with an AbortError. */
  signal?: AbortSignal;
  /** Retries after the first attempt. Default 4. */
  retries?: number;
  /**
   * The shortest wait before a retry, so a short `Retry-After` cannot send it
   * sooner than the batch's own pacing allows. Default 0.
   */
  minDelayMs?: number;
  /** Called before each wait, so a batch can say why it paused. */
  onRetry?: (retry: GeocodeRetry) => void;
  /** The delay to use; tests pass a fake. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A number in [0, 1) for the jitter; tests pass a fixed one. */
  random?: () => number;
}

/**
 * Run a geocoding request, and retry it while the service refuses it for now
 * (HTTP 429 or 503, see {@link GeocoderServiceError.isRetryable}).
 *
 * Each retry waits as long as the service's `Retry-After` asks. Without one, it
 * waits 2, 4, 8 and then 16 seconds, each shortened at random by up to a
 * quarter. No wait is shorter than `minDelayMs`. The retries end, and the last
 * refusal is thrown, when they run out or when the service asks for a wait
 * longer than a minute. Any other error is thrown at once, as is an abort
 * during a wait.
 *
 * This is for batches, where a refused row would otherwise count as a miss.
 * An interactive search should fail fast instead.
 *
 * @param request - Makes one attempt. It is called again for each retry.
 * @param options - See {@link GeocodeRetryOptions}.
 * @returns What the first successful attempt returned.
 */
export async function withGeocodeRetry<T>(
  request: () => Promise<T>,
  options: GeocodeRetryOptions = {},
): Promise<T> {
  const retries = options.retries ?? GEOCODE_RETRY_LIMIT;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? abortableDelay;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof GeocoderServiceError) || !error.isRetryable || attempt > retries) {
        throw error;
      }
      if (error.retryAfterMs !== undefined && error.retryAfterMs > GEOCODE_RETRY_MAX_MS) {
        throw error;
      }
      const step = Math.min(GEOCODE_RETRY_BASE_MS * 2 ** (attempt - 1), GEOCODE_RETRY_MAX_MS);
      const delayMs = Math.max(
        options.minDelayMs ?? 0,
        error.retryAfterMs ?? Math.round(step * (1 - 0.25 * random())),
      );
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs, options.signal);
    }
  }
}

/** Where {@link runGeocodeBatch} stopped because the service kept refusing requests. */
export interface GeocodeBatchStop<R> {
  /** The refusal still coming after every retry. */
  error: GeocoderServiceError;
  /** The requests after the refused one, which were never sent. */
  notSent: R[];
}

/** Options for {@link runGeocodeBatch}. */
export interface GeocodeBatchOptions<R, T> {
  /** Cancels the batch: a pending wait rejects with an AbortError. */
  signal?: AbortSignal;
  /**
   * The shortest time between the starts of two requests, retries included.
   * See {@link geocoderMinIntervalMs}.
   */
  intervalMs: number;
  /** Called as each request is first sent, after its wait. `index` is its place in the batch. */
  onRequest?: (request: R, index: number) => void;
  /** Called before each retry waits, as in {@link GeocodeRetryOptions.onRetry}. */
  onRetry?: (retry: GeocodeRetry) => void;
  /** Called with what a request returned. */
  onResult: (request: R, result: T) => void;
  /**
   * Called when a request fails for good, for any reason but a cancel. That
   * includes an error `onResult` throws. The batch then goes on to the next
   * request, unless it stops (see {@link runGeocodeBatch}).
   */
  onError: (request: R, error: unknown) => void;
  /** The delay to use; tests pass a fake. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The clock the pacing reads, in milliseconds; tests pass a fake. */
  now?: () => number;
  /** A number in [0, 1) for the retry jitter; tests pass a fixed one. */
  random?: () => number;
}

/**
 * Geocode `requests` one at a time, the way the batch dialogs do.
 *
 * Each request starts at least `intervalMs` after the last attempt started,
 * retries included, so a retry never lets the next request go early. A refused
 * request is retried with {@link withGeocodeRetry}, never sooner than
 * `intervalMs`. A request that fails for good goes to `onError`, and the batch
 * moves on. The exception is a request the service is still refusing after
 * every retry: the service would refuse the rest too, so the batch stops there
 * and returns them unsent. A cancel rejects with an AbortError.
 *
 * @param requests - Sent in order.
 * @param send - Makes one attempt at a request; it is called again for each
 *   retry. Give it the batch's signal so a cancel also ends a request in flight.
 * @param options - See {@link GeocodeBatchOptions}.
 * @returns Null when the batch ran through every request, or the stop
 *   (see {@link GeocodeBatchStop}) where it stopped early.
 */
export async function runGeocodeBatch<R, T>(
  requests: readonly R[],
  send: (request: R) => Promise<T>,
  options: GeocodeBatchOptions<R, T>,
): Promise<GeocodeBatchStop<R> | null> {
  const { signal, intervalMs } = options;
  const sleep = options.sleep ?? abortableDelay;
  const now = options.now ?? (() => performance.now());
  let lastStartedAt: number | null = null;
  for (let i = 0; i < requests.length; i += 1) {
    throwIfAborted(signal);
    const request = requests[i]!;
    const wait = nextDelayMs(lastStartedAt, now(), intervalMs);
    if (wait > 0) await sleep(wait, signal);
    throwIfAborted(signal);
    options.onRequest?.(request, i);
    try {
      const result = await withGeocodeRetry(
        () => {
          throwIfAborted(signal);
          lastStartedAt = now();
          return send(request);
        },
        { signal, minDelayMs: intervalMs, onRetry: options.onRetry, sleep, random: options.random },
      );
      options.onResult(request, result);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      options.onError(request, error);
      if (error instanceof GeocoderServiceError && error.isRetryable && i + 1 < requests.length) {
        return { error, notSent: requests.slice(i + 1) };
      }
    }
  }
  throwIfAborted(signal);
  return null;
}

/** Reject with an AbortError when `signal` is already aborted. */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

/** A delay that rejects with an AbortError when `signal` fires. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Build geocoding requests from parsed CSV rows. The address for each row is
 * the selected columns trimmed and joined with ", " (so multi-part addresses
 * like street/city/country can be combined). Rows whose composed address is
 * empty are skipped.
 */
export function csvRowsToGeocodeRequests(
  rows: Record<string, string>[],
  addressColumns: string[],
): GeocodeRequest[] {
  const requests: GeocodeRequest[] = [];
  rows.forEach((row, index) => {
    const address = addressColumns
      .map((column) => (row[column] ?? "").trim())
      .filter(Boolean)
      .join(", ")
      .trim();
    if (!address) return;
    requests.push({ index, address, row });
  });
  return requests;
}

/** Normalize a column or locator field name for automatic matching. */
function normalizeFieldMatchKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Auto-map CSV columns to published ArcGIS locator `addressFields` by exact
 * case- and punctuation-insensitive name match. Unmatched fields are omitted.
 *
 * @param locatorFields - Published `addressFields` of the locator.
 * @param csvColumns - Column headers from the loaded CSV.
 * @returns A mapping of `{ [locatorField]: csvColumn }`.
 */
export function matchCsvColumnsToLocatorFields(
  locatorFields: readonly string[],
  csvColumns: readonly string[],
): Record<string, string> {
  const byNormalized = new Map<string, string>();
  for (const column of csvColumns) {
    const key = normalizeFieldMatchKey(column);
    if (key && !byNormalized.has(key)) byNormalized.set(key, column);
  }
  const mapping: Record<string, string> = {};
  for (const field of locatorFields) {
    const matched = byNormalized.get(normalizeFieldMatchKey(field));
    if (matched) mapping[field] = matched;
  }
  return mapping;
}

/**
 * Build structured geocoding requests from parsed CSV rows using a
 * `{ locatorField: csvColumn }` mapping. Rows where every mapped column is
 * blank are skipped.
 *
 * @param rows - Parsed CSV rows.
 * @param locatorFields - Ordered published `addressFields` of the locator.
 * @param columnByField - Which CSV column feeds each locator field.
 * @returns One request per non-empty row, carrying `structuredFields` and a
 *   human-readable `address` summary for progress logging.
 */
export function csvRowsToStructuredGeocodeRequests(
  rows: Record<string, string>[],
  locatorFields: readonly string[],
  columnByField: Readonly<Record<string, string>>,
): GeocodeRequest[] {
  const requests: GeocodeRequest[] = [];
  rows.forEach((row, index) => {
    const structuredFields: Record<string, string> = {};
    const parts: string[] = [];
    for (const field of locatorFields) {
      const column = Object.hasOwn(columnByField, field) ? columnByField[field] : "";
      if (!column) continue;
      const value = (Object.hasOwn(row, column) ? row[column] : "").trim();
      if (!value) continue;
      structuredFields[field] = value;
      parts.push(value);
    }
    if (parts.length === 0) return;
    requests.push({ index, address: parts.join(", "), row, structuredFields });
  });
  return requests;
}

/**
 * The fetch implementation used by {@link geocodeForward}/{@link geocodeReverse}.
 * Null means "use the global browser `fetch`" (the default for the web and
 * embedded builds).
 */
let geocodingFetch: typeof globalThis.fetch | null = null;
let nativeGeocodingFetch = false;

/**
 * Override the fetch used for geocoding requests, or pass null to restore the
 * global browser `fetch`.
 *
 * The desktop shell sets this to Tauri's native HTTP fetch so geocoding requests
 * are made from the Rust side, which:
 *   - bypasses the WebView's CORS enforcement. Public Nominatim's CDN
 *     intermittently omits the `Access-Control-Allow-Origin` header on cached
 *     responses, which the browser then rejects — surfacing to the user as
 *     "Search failed. Try again." (the symptom that failed Microsoft Store
 *     certification); and
 *   - can send a `User-Agent` identifying the app, as Nominatim's usage policy
 *     requires (browser fetch cannot set that header).
 *
 * Safe to call multiple times; only the most recent implementation is used.
 */
export function setGeocodingFetch(fetchImpl: typeof globalThis.fetch | null, native = false): void {
  geocodingFetch = fetchImpl;
  nativeGeocodingFetch = fetchImpl !== null && native;
}

/**
 * Resolves the access token for a secured locator, or undefined to send the
 * request without one. See {@link setGeocodingTokenProvider}.
 */
export type GeocodingTokenProvider = (locator: GeocodingLocator) => Promise<string | undefined>;

let geocodingTokenProvider: GeocodingTokenProvider | null = null;

/**
 * Register how a secured locator gets its token, or pass null to remove it.
 *
 * Core has no sign-in of its own: the app installs a provider that reuses its
 * ArcGIS portal sessions. It is only consulted for a locator that names a
 * `portalUrl`, and the provider decides whether that portal's token may be sent
 * to the locator's host, so a token is never forwarded to an unrelated server.
 *
 * @param provider - The token provider, or null.
 */
export function setGeocodingTokenProvider(provider: GeocodingTokenProvider | null): void {
  geocodingTokenProvider = provider;
}

/** The token to send with a request for `config`, when its locator is secured. */
async function locatorToken(config: GeocoderConfig): Promise<string | undefined> {
  const locator = config.providerId === "arcgis-locator" ? config.locator : undefined;
  if (!locator?.portalUrl || !geocodingTokenProvider) return undefined;
  return geocodingTokenProvider(locator);
}

/**
 * `url` with the locator's token added, when there is one. The token is only
 * attached to a request under the locator's own GeocodeServer URL, whatever
 * endpoint the config carries.
 *
 * @returns The URL, and whether a token was attached (such a request must not
 *   follow redirects, which could replay the token to another host).
 */
async function withLocatorToken(
  url: string,
  config: GeocoderConfig,
): Promise<{ url: string; token: boolean }> {
  const token = await locatorToken(config);
  if (!token) return { url, token: false };
  const withToken = new URL(url);
  const base = `${config.locator?.url}/`;
  if (!`${withToken.origin}${withToken.pathname}`.startsWith(base)) {
    throw new GeocoderServiceError(
      "The geocoding request does not go to the locator's own server, so its sign-in is not sent.",
    );
  }
  withToken.searchParams.set("token", token);
  return { url: withToken.toString(), token: true };
}

/**
 * Whether `config` can reverse-geocode: a locator only when its metadata
 * advertises `reverseGeocode` (unchecked locators are assumed to).
 *
 * @param config - The geocoder configuration.
 * @returns Whether reverse geocoding is available.
 */
export function geocoderSupportsReverse(config: GeocoderConfig): boolean {
  const provider = getGeocodingProvider(config.providerId);
  if (!provider.reverse) return false;
  return provider.id !== "arcgis-locator" || config.locator?.reverse !== false;
}

/**
 * Whether `config`'s provider supports strict spatial extent filtering for
 * forward search.
 *
 * @param config - The geocoder configuration.
 * @returns Whether forward search can be limited to a geographic bounding box.
 */
export function geocoderSupportsBoundsFilter(config: GeocoderConfig): boolean {
  return getGeocodingProvider(config.providerId).supportsBoundsFilter;
}

/**
 * Whether `config` offers suggestions while typing: a locator whose metadata
 * advertises `suggest`, searched through its single-line field (a suggestion
 * is a whole address, so it does not fit a structured field the user chose).
 *
 * @param config - The geocoder configuration.
 * @returns Whether {@link geocodeSuggest} can be used.
 */
export function geocoderSupportsSuggest(config: GeocoderConfig): boolean {
  const locator = config.providerId === "arcgis-locator" ? config.locator : undefined;
  if (!locator?.suggest || !locator.singleLineField) return false;
  return arcgisLocatorInputField(locator) === locator.singleLineField;
}

/**
 * Normalize an ArcGIS `suggest` response. Collection suggestions (a category
 * such as "Coffee shop") are dropped: they name many places, not one.
 *
 * @param data - The parsed response body.
 * @returns The suggestions.
 */
export function parseArcGISSuggestions(data: unknown): GeocodeSuggestion[] {
  const error = arcgisServiceError(data);
  if (error) throw error;
  const suggestions =
    data && typeof data === "object" ? (data as { suggestions?: unknown }).suggestions : undefined;
  if (!Array.isArray(suggestions)) return [];
  return suggestions.flatMap((entry) => {
    const text = readString(entry, "text")?.trim();
    const magicKey = readString(entry, "magicKey");
    const collection = (entry as { isCollection?: unknown } | null)?.isCollection === true;
    return text && magicKey && !collection ? [{ text, magicKey }] : [];
  });
}

/**
 * Ask the selected locator for suggestions that complete `text`. Resolve one
 * with {@link geocodeForward} and its `magicKey`.
 *
 * When `options.bounds` is supplied, `searchExtent` is forwarded to the
 * locator's `suggest` endpoint. Because ArcGIS `suggest` returns only
 * `{ text, magicKey }` without coordinates, spatial filtering during typing
 * depends on the locator honoring `searchExtent`; final coordinate-level bounds
 * verification runs when {@link geocodeForward} resolves the picked `magicKey`
 * with the same `bounds`.
 *
 * @param text - What the user has typed so far.
 * @param options - Abort signal, configuration, optional extent, and max suggestions.
 * @returns The suggestions.
 * @throws GeocoderUnsupportedError When the geocoder does not suggest.
 * @throws GeocoderServiceError For an HTTP or service error.
 */
export async function geocodeSuggest(
  text: string,
  options: {
    signal?: AbortSignal;
    config?: GeocoderConfig;
    limit?: number;
    bounds?: GeocodeBbox;
  } = {},
): Promise<GeocodeSuggestion[]> {
  const config = options.config ?? getGeocoderConfig();
  if (!geocoderSupportsSuggest(config)) {
    throw new GeocoderUnsupportedError("The selected geocoder does not offer suggestions.");
  }
  const url = new URL(`${requireLocator(config).url}/suggest`);
  url.searchParams.set("text", text);
  url.searchParams.set("f", "json");
  if (options.limit) url.searchParams.set("maxSuggestions", String(options.limit));
  if (options.bounds) {
    const normalized = normalizeSearchBounds(options.bounds);
    if (normalized.kind === "valid") {
      url.searchParams.set("searchExtent", formatArcGisSearchExtent(normalized.bounds));
    }
  }
  const request = await withLocatorToken(url.toString(), config);
  const response = await geocodeFetch()(request.url, {
    signal: options.signal,
    headers: { Accept: "application/json" },
    ...(request.token ? { redirect: "error" as const } : {}),
  });
  if (!response.ok) {
    throw httpStatusError(response);
  }
  return parseArcGISSuggestions(await readGeocodeJson(response));
}

/**
 * Fetch and read a GeocodeServer's capabilities. A secured service is asked
 * with `token`.
 *
 * @param url - The locator's GeocodeServer URL (normalized first).
 * @param options - An abort signal and an optional token.
 * @returns The capabilities.
 * @throws GeocoderServiceError For an HTTP or service error.
 */
export async function fetchArcGISLocatorInfo(
  url: string,
  options: { signal?: AbortSignal; token?: string } = {},
): Promise<ArcGISLocatorCapabilities> {
  const base = normalizeArcGISLocatorUrl(url);
  if (!base) throw new GeocoderServiceError("Not an ArcGIS GeocodeServer URL.");
  const request = new URL(base);
  request.searchParams.set("f", "json");
  if (options.token) request.searchParams.set("token", options.token);
  const response = await geocodeFetch()(request.toString(), {
    signal: options.signal,
    headers: { Accept: "application/json" },
    // A redirect would replay the token to wherever it points.
    ...(options.token ? { redirect: "error" as const } : {}),
  });
  if (!response.ok) {
    throw httpStatusError(response);
  }
  return parseArcGISLocatorInfo(await readGeocodeJson(response));
}

/** The active geocoding fetch: the injected override, else the global fetch. */
function geocodeFetch(): typeof globalThis.fetch {
  return geocodingFetch ?? fetch;
}

/** The error for a non-OK geocoder response, with any `Retry-After` it sent. */
function httpStatusError(response: Response): GeocoderServiceError {
  return new GeocoderServiceError(
    `Geocoder returned HTTP ${response.status}`,
    response.status,
    parseRetryAfterMs(response.headers.get("Retry-After"), responseSentAt(response)),
  );
}

/**
 * When the service sent `response`, from its `Date` header, so a `Retry-After`
 * date is measured against the service's clock rather than this machine's.
 * This machine's clock stands in when the header is missing, unreadable, or
 * hidden by the browser: like `Retry-After`, `Date` is not a CORS-safelisted
 * header.
 */
function responseSentAt(response: Response): number {
  const sentAt = Date.parse(response.headers.get("Date") ?? "");
  return Number.isNaN(sentAt) ? Date.now() : sentAt;
}

/**
 * Read a geocoder response body as JSON, treating an empty one as "no results".
 *
 * CartoCiudad answers an unmatched query with HTTP 204 and an empty body rather
 * than a JSON null (verified against the live `find` and `reverseGeocode`
 * endpoints). `response.ok` is true for 204, so parsing unconditionally would
 * throw a JSON syntax error and surface a nonsense address as "Search failed"
 * instead of "no match". Returning undefined lets each provider's parser report
 * no results the way it already does for a null body.
 */
async function readGeocodeJson(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (!text.trim()) return undefined;
  return JSON.parse(text) as unknown;
}

/**
 * Normalize a longitude into [-180, 180], or null when it is not finite.
 *
 * MapLibre reports `lngLat.lng` unwrapped once the map is zoomed out far enough
 * to show repeated world copies, so a click on a non-primary copy arrives as
 * e.g. 210 rather than -150. Rejecting those outright would silently drop a
 * legitimate reverse-geocode click for every provider, so wrap instead.
 *
 * An in-range longitude returns untouched: the modulo round-trip is not exact
 * in floating point (-3.7 comes back as -3.7000000000000455), and the common
 * case should not be perturbed to handle the rare one.
 */
function wrapLongitude(lon: number): number | null {
  if (!Number.isFinite(lon)) return null;
  if (lon >= -180 && lon <= 180) return lon;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * A Mapricot key must not be serialized into another provider's request URL.
 * Providers that take no key never send one, so a leftover key is harmless there.
 */
function assertGeocoderCredentialBinding(config: GeocoderConfig): void {
  const key = config.apiKey?.trim();
  if (
    config.providerId !== "mapricot" &&
    getGeocodingProvider(config.providerId).acceptsApiKey &&
    (key?.startsWith("mapricot_sk_") || key?.startsWith("mapricot_pk_"))
  ) {
    throw new GeocoderServiceError(
      "A Mapricot API key cannot be used with another geocoding provider.",
      401,
    );
  }
}

/**
 * Forward-geocode a single query through the configured provider, returning
 * normalized matches.
 */
export async function geocodeForward(
  query: string,
  options: {
    signal?: AbortSignal;
    config?: GeocoderConfig;
    limit?: number;
    /** A {@link GeocodeSuggestion}'s key, to resolve that suggestion. */
    magicKey?: string;
    /** Ask for each candidate's own attributes, where the provider supports it. */
    attributes?: boolean;
    /** Structured field values for an ArcGIS GeocodeServer locator. */
    structuredFields?: Record<string, string>;
    /** Optional `[west, south, east, north]` extent to limit search results. */
    bounds?: GeocodeBbox;
    /** Optional latitude bias for proximity-aware gazetteers. */
    biasLat?: number;
    /** Optional longitude bias for proximity-aware gazetteers. */
    biasLon?: number;
    /** Optional map zoom hint for proximity-aware gazetteers. */
    zoom?: number;
    /** Optional `[west, south, east, north]` viewport extent for soft/hard local recall. */
    viewBbox?: GeocodeBbox;
    /** Optional search scope hint for CoRE Stack gazetteer (`auto`, `view`, `nearby`, `india`). */
    searchScope?: "auto" | "view" | "nearby" | "india";
    /** Treat passive UI admin hierarchy as a soft preference rather than a hard filter. */
    softScope?: boolean;
  } = {},
): Promise<GeocodeMatch[]> {
  const config = options.config ?? getGeocoderConfig();
  assertGeocoderCredentialBinding(config);
  const provider = getGeocodingProvider(config.providerId);
  const local = localOnlyEnabled(config.localOnly);
  if (!provider.forward || (local && !isLocalUrl(config.forwardEndpoint))) return [];
  const normalizedBounds =
    provider.supportsBoundsFilter && options.bounds
      ? normalizeSearchBounds(options.bounds)
      : undefined;
  const activeBounds = normalizedBounds?.kind === "valid" ? normalizedBounds.bounds : undefined;
  const request = await withLocatorToken(
    provider.buildForwardUrl(config, query, {
      email: config.email,
      limit: options.limit,
      magicKey: options.magicKey,
      attributes: options.attributes,
      structuredFields: options.structuredFields,
      bounds: activeBounds,
      biasLat: options.biasLat,
      biasLon: options.biasLon,
      zoom: options.zoom,
      viewBbox: options.viewBbox,
      searchScope: options.searchScope,
      softScope: options.softScope,
    }),
    config,
  );
  if (local && !isLocalUrl(request.url)) return [];
  const authHeaders = provider.requestHeaders?.(config, request.url);
  const response = await geocodeFetch()(request.url, {
    signal: options.signal,
    headers: { Accept: "application/json", ...authHeaders },
    ...(local || request.token || authHeaders ? { redirect: "error" as const } : {}),
  });
  if (!response.ok) {
    throw httpStatusError(response);
  }
  const data: unknown = await readGeocodeJson(response);
  const matches = provider.parseForward(data);
  return activeBounds
    ? matches.filter((match) => isGeocodeMatchInBounds(match, activeBounds))
    : matches;
}

/**
 * Reverse-geocode a single point ([lon, lat]) through the configured provider,
 * returning a normalized display result or null when no address was found.
 */
export async function geocodeReverse(
  lon: number,
  lat: number,
  options: { signal?: AbortSignal; config?: GeocoderConfig; zoom?: number } = {},
): Promise<ReverseGeocodeDisplay | null> {
  const wrappedLon = wrapLongitude(lon);
  if (wrappedLon === null || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    return null;
  }
  const config = options.config ?? getGeocoderConfig();
  assertGeocoderCredentialBinding(config);
  const provider = getGeocodingProvider(config.providerId);
  const local = localOnlyEnabled(config.localOnly);
  if (provider.id === "none" || (local && (!provider.reverse || !isLocalUrl(config.reverseEndpoint)))) {
    return null;
  }
  if (!geocoderSupportsReverse(config)) {
    throw new GeocoderUnsupportedError("The selected geocoder does not support reverse geocoding.");
  }
  const request = await withLocatorToken(
    provider.buildReverseUrl(config, wrappedLon, lat, {
      email: config.email,
      zoom: options.zoom,
    }),
    config,
  );
  if (local && !isLocalUrl(request.url)) return null;
  const authHeaders = provider.requestHeaders?.(config, request.url);
  const response = await geocodeFetch()(request.url, {
    signal: options.signal,
    headers: { Accept: "application/json", ...authHeaders },
    ...(local || request.token || authHeaders ? { redirect: "error" as const } : {}),
  });
  if (!response.ok) {
    throw httpStatusError(response);
  }
  const data: unknown = await readGeocodeJson(response);
  return provider.parseReverse(data);
}

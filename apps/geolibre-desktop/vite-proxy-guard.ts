/**
 * SSRF guard for the Vite dev-server `__geolibre_*_proxy` binary proxies.
 *
 * Validates that a target URL is a public HTTP(S) address (not loopback,
 * private RFC-1918, link-local, metadata, or IPv6 ULA/loopback), resolves
 * DNS names and checks every returned address before connecting (with a
 * custom undici lookup that pins the connection to a validated address),
 * and follows redirects manually while re-validating each hop.
 *
 * Exported so `tests/` can import and exercise the guard without pulling in
 * the full vite.config.
 */

import { lookup as dnsLookupCallback } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

export const PROXY_MAX_REDIRECT_HOPS = 5;
export const PROXY_MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MB
export const PROXY_FETCH_TIMEOUT_MS = 30_000;

const CELESTRAK_TLE_BASE = "https://celestrak.org/NORAD/elements/gp.php";
const CELESTRAK_STARLINK_TLE_BASE = "https://celestrak.org/NORAD/elements/supplemental/sup-gp.php";
const CELESTRAK_CACHE_TTL_MS = 6 * 60 * 60_000;
const LAUNCH_LIBRARY_API_URL = "https://ll.thespacedevs.com/2.3.0/launches/";
const LAUNCH_LIBRARY_CACHE_TTL_MS = 15 * 60_000;
const AIRCRAFT_UPSTREAMS = {
  opensky: {
    url: "https://opensky-network.org/api/states/all",
    cacheTtlMs: 30_000,
    label: "OpenSky",
  },
  military: {
    url: "https://api.adsb.lol/v2/mil",
    cacheTtlMs: 15_000,
    label: "adsb.lol",
  },
} as const;
/** Exported so a test can hold it against the edge relay and the feed registry. */
export const TRANSIT_UPSTREAMS = {
  mbta: "https://cdn.mbta.com/realtime/VehiclePositions.pb",
  "capmetro-austin": "https://data.texas.gov/download/eiei-9rpf/application%2Foctet-stream",
  "metrotransit-msp": "https://svc.metrotransit.org/mtgtfs/vehiclepositions.pb",
  "hsl-helsinki": "https://realtime.hsl.fi/realtime/vehicle-positions/v2/hsl",
  "ovapi-nl": "https://gtfs.ovapi.nl/nl/vehiclePositions.pb",
  "translink-seq": "https://gtfsrt.api.translink.com.au/api/realtime/seq/VehiclePositions",
} as const;
const TRANSIT_CACHE_TTL_MS = 15_000;
const OVAPI_TRANSIT_CACHE_TTL_MS = 60_000;
const TRANSIT_MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Exported so a test can hold it against the edge relay. */
export const FIRMS_UPSTREAMS = {
  "noaa-20":
    "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_Global_24h.csv",
  "noaa-21":
    "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-21-viirs-c2/csv/J2_VIIRS_C2_Global_24h.csv",
  "suomi-npp":
    "https://firms.modaps.eosdis.nasa.gov/data/active_fire/suomi-npp-viirs-c2/csv/SUOMI_VIIRS_C2_Global_24h.csv",
} as const;
const FIRMS_CACHE_TTL_MS = 30 * 60_000;
const FIRMS_MAX_BODY_BYTES = 32 * 1024 * 1024;
const ADSBDB_AIRCRAFT_BASE = "https://api.adsbdb.com/v0/aircraft/";
const AUSTIN_CCTV_FRAME_BASE = "https://cctv.austinmobility.io/image/";
const CALGARY_CCTV_FRAME_BASE = "https://trafficcam.calgary.ca/loc";
const ONTARIO_CCTV_FRAME_BASE = "https://511on.ca/map/Cctv/";
const NSW_CCTV_FRAME_BASE = "https://webcams.transport.nsw.gov.au/livetraffic-webcams/cameras/";
const CALTRANS_CCTV_BASE = "https://cwwp2.dot.ca.gov/data/";
const NSW_CCTV_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CCTV_CATALOG_URLS = {
  ontario: "https://511on.ca/api/v2/get/cameras?format=json&lang=en",
  drivebc: "https://www.drivebc.ca/api/webcams/",
  nsw: "https://data.livetraffic.com/cameras/traffic-cam.json",
  "caltrans-3": `${CALTRANS_CCTV_BASE}d3/cctv/cctvStatusD03.json`,
  "caltrans-4": `${CALTRANS_CCTV_BASE}d4/cctv/cctvStatusD04.json`,
  "caltrans-7": `${CALTRANS_CCTV_BASE}d7/cctv/cctvStatusD07.json`,
  "caltrans-11": `${CALTRANS_CCTV_BASE}d11/cctv/cctvStatusD11.json`,
} as const;
const OVERPASS_EDGE_URL = "https://tiles.geolibre.app/overpass";
const OVERPASS_MAX_REQUEST_BYTES = 20_000;
const CELESTRAK_GROUPS = new Set([
  "stations",
  "visual",
  "gps-ops",
  "glo-ops",
  "galileo",
  "geo",
  "starlink",
]);
const celestrakCache = new Map<string, { body: Buffer; expiresAt: number }>();
let launchLibraryCache: { body: Buffer; expiresAt: number } | null = null;
const aircraftCaches = new Map<
  keyof typeof AIRCRAFT_UPSTREAMS,
  { body: Buffer; expiresAt: number }
>();
const transitCaches = new Map<string, { body: Buffer; expiresAt: number }>();
const firmsCaches = new Map<string, { body: Buffer; expiresAt: number }>();

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Returns an error message if `urlString` is not a safe public HTTP(S) URL,
 * or `null` when it is acceptable. This only inspects the literal hostname;
 * call {@link assertResolvedPublicHost} before connecting so DNS names that
 * resolve to private addresses are also refused.
 */
export function validatePublicUrl(urlString: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return "Malformed URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Only http/https URLs are allowed";
  }
  if (parsed.username || parsed.password) {
    return "URLs with credentials are not allowed";
  }
  // Non-default ports are remapped/ignored differently across runtimes; keep
  // the allowlist on the default http/https ports only.
  if (parsed.port !== "") {
    return `Blocked non-default port: ${parsed.port}`;
  }
  const hostname = parsed.hostname;
  const bare = stripIpv6Brackets(hostname);

  if (isPrivateHost(bare)) {
    return `Blocked private/reserved address: ${hostname}`;
  }
  return null;
}

/**
 * Throws if `urlString` is not a safe, publicly-routable HTTP(S) URL.
 */
export function assertPublicHttpUrl(urlString: string): void {
  const err = validatePublicUrl(urlString);
  if (err) throw new Error(err);
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isIpv4Literal(host: string): boolean {
  const parts = host.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p));
}

function isIpv6Literal(host: string): boolean {
  return host.includes(":");
}

/** True when `host` is a literal IPv4/IPv6 address (not a DNS name). */
export function isIpLiteral(host: string): boolean {
  const bare = stripIpv6Brackets(host);
  return isIpv4Literal(bare) || isIpv6Literal(bare);
}

export function isPrivateHost(host: string): boolean {
  const bare = stripIpv6Brackets(host);
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;

  if (isIpv4Literal(bare)) {
    const octets = bare.split(".").map(Number);
    // Fail closed: unclassifiable / out-of-range literals are treated as blocked.
    if (octets.some((o) => o > 255)) return true;
    return isPrivateIPv4(octets);
  }

  if (isIpv6Literal(bare)) {
    return isPrivateIPv6(bare);
  }

  if (bare === "metadata.google.internal") return true;

  return false;
}

function isPrivateIPv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 0) return true; // 0.0.0.0/8 "this" network
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && octets[2] === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && octets[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && octets[2] === 100) return true; // 198.51.100.0/24 documentation
  if (a === 203 && b === 0 && octets[2] === 113) return true; // 203.0.113.0/24 documentation
  if (a >= 224) return true; // 224.0.0.0+ multicast + reserved
  return false;
}

function isPrivateIPv6(addr: string): boolean {
  const lower = addr.toLowerCase();

  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(lower);
  if (mappedDotted) {
    return isPrivateIPv4(mappedDotted[1].split(".").map(Number));
  }

  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(lower);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateIPv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }

  if (lower === "::1") return true; // loopback
  if (lower === "::") return true; // unspecified

  // Link-local is fe80::/10 (first hextet 0xfe80–0xfebf), not merely "fe80:".
  const firstHextet = parseInt(lower.split(":")[0] || "", 16);
  if (Number.isFinite(firstHextet) && (firstHextet & 0xffc0) === 0xfe80) return true;

  // ULA fc00::/7
  if (Number.isFinite(firstHextet) && (firstHextet & 0xfe00) === 0xfc00) return true;

  return false;
}

/**
 * Resolve `hostname` (when it is a DNS name) and refuse if any returned
 * address is private/reserved. IP literals are checked synchronously.
 *
 * `lookup` is injectable so unit tests can cover the DNS branch offline.
 */
export async function assertResolvedPublicHost(
  hostname: string,
  lookup: typeof dnsLookup = dnsLookup,
): Promise<void> {
  const bare = stripIpv6Brackets(hostname);
  if (isIpLiteral(bare)) {
    if (isPrivateHost(bare)) {
      throw new Error(`Blocked private/reserved address: ${hostname}`);
    }
    return;
  }
  if (isPrivateHost(bare)) {
    throw new Error(`Blocked private/reserved address: ${hostname}`);
  }
  const results = await lookup(bare, { all: true, verbatim: true });
  if (results.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }
  for (const { address } of results) {
    if (isPrivateHost(address)) {
      throw new Error(`Blocked private/reserved address: ${hostname} → ${address}`);
    }
  }
}

/** One resolved address, as `dns.lookup(..., { all: true })` returns them. */
export type LookupAddress = { address: string; family: number };

/**
 * The reply a `net`/undici connector lookup accepts: the single-address form
 * `(err, address, family)`, or — when the caller asked for `all: true` — the
 * array form `(err, addresses)`.
 */
export type LookupReply = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * DNS lookup that validates every resolved address and only hands the connector
 * previously-checked public ones — closing the rebinding window between check
 * and connect. This is the authoritative SSRF gate for production fetches (no
 * separate pre-resolve).
 *
 * `resolve` is injectable so unit tests can cover it offline.
 *
 * @param hostname - The host being connected to.
 * @param options - The connector's lookup options; `all` selects the reply shape.
 * @param callback - Answered in whichever shape `options.all` asked for.
 * @param resolve - The DNS resolver to use; defaults to `dns.lookup`.
 */
export function guardedLookup(
  hostname: string,
  options: { all?: boolean } & Record<string, unknown>,
  callback: LookupReply,
  resolve: typeof dnsLookupCallback = dnsLookupCallback,
): void {
  // Always query in all-address mode so every candidate is validated, even when
  // the caller only asked for one -- the connector must not be able to downgrade
  // us to a single unchecked answer.
  //
  // The REPLY, though, has to match the shape the caller asked for. Node's
  // `net.Socket` enables `autoSelectFamily` by default (Node 20+), which makes
  // it pass `all: true` and then read `addresses[0].address` off the result.
  // Answering such a call with the 3-argument string form makes it index into a
  // string and fail with `ERR_INVALID_IP_ADDRESS: undefined`, which took every
  // dev-server raster/tile proxy fetch down with a 502.
  const wantsAll = options?.all === true;
  const fail = (message: string): void => {
    callback(Object.assign(new Error(message), { code: "ENOTFOUND" }), "", 4);
  };
  resolve(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    if (err) {
      callback(err as NodeJS.ErrnoException, "", 4);
      return;
    }
    const list = addresses as unknown as LookupAddress[];
    if (!Array.isArray(list) || list.length === 0) {
      fail(`DNS lookup returned no addresses for ${hostname}`);
      return;
    }
    for (const entry of list) {
      if (isPrivateHost(entry.address)) {
        fail(`Blocked private/reserved address: ${hostname} → ${entry.address}`);
        return;
      }
    }
    if (wantsAll) {
      // Every entry was validated above, so handing back the whole list keeps
      // the connection pinned to checked addresses.
      callback(null, list);
      return;
    }
    const chosen = list[0];
    callback(null, chosen.address, chosen.family);
  });
}

/** undici Agent that connects only through {@link guardedLookup}. */
const guardedDispatcher = new Agent({
  connect: {
    // undici types the reply as the single-address form only; `net` also accepts
    // (and with `all: true` requires) the array form that guardedLookup sends.
    lookup: guardedLookup as unknown as LookupFunction,
  },
});

function mergeAbortSignals(timeoutMs: number, caller?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!caller) return timeout;
  const any = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === "function") return any([timeout, caller]);
  return timeout;
}

/**
 * Fetch `targetUrl` with manual redirect following, a per-hop timeout, and
 * (by default) a dispatcher that pins connects to validated public addresses.
 *
 * DNS SSRF checks happen inside `guardedDispatcher.lookup` for production
 * fetches. Inject `fetchImpl` only for offline unit tests — that path still
 * runs {@link assertResolvedPublicHost} so a custom fetch cannot skip the
 * DNS-rebinding check.
 */
export async function fetchWithGuard(
  targetUrl: string,
  init: RequestInit = {},
  options: {
    timeoutMs?: number;
    /** Callers implementing method-aware redirect handling can request one hop. */
    followRedirects?: boolean;
    /** Test-only fetch substitute. Still resolves+validates the hostname. */
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    /** Test-only DNS override used with `fetchImpl`. */
    lookup?: typeof dnsLookup;
  } = {},
): Promise<Response> {
  assertPublicHttpUrl(targetUrl);
  const timeoutMs = options.timeoutMs ?? PROXY_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl;

  let current = targetUrl;
  for (let hop = 0; hop <= PROXY_MAX_REDIRECT_HOPS; hop++) {
    const { signal: callerSignal, ...rest } = init;
    const signal = mergeAbortSignals(timeoutMs, callerSignal ?? null);
    let response: Response;
    if (fetchImpl) {
      // No undici dispatcher on this path — resolve+validate before fetching.
      await assertResolvedPublicHost(new URL(current).hostname, options.lookup);
      response = await fetchImpl(current, {
        ...rest,
        signal,
        redirect: "manual",
      });
    } else {
      response = (await undiciFetch(current, {
        ...rest,
        signal,
        redirect: "manual",
        dispatcher: guardedDispatcher,
      })) as unknown as Response;
    }
    if (!REDIRECT_STATUSES.has(response.status) || options.followRedirects === false) {
      return response;
    }
    const location = response.headers.get("location");
    if (!location) return response;
    const next = new URL(location, current).toString();
    assertPublicHttpUrl(next);
    current = next;
  }
  throw new Error("Too many proxy redirects");
}

export class ProxyBodyLimitError extends Error {
  constructor() {
    super("Upstream response exceeds size limit");
  }
}

/**
 * Read an upstream body while enforcing {@link PROXY_MAX_BODY_BYTES}. Checks
 * Content-Length early when present and aborts mid-stream if the running
 * total exceeds the cap.
 */
export async function readBodyWithLimit(
  response: Response,
  maxBytes: number = PROXY_MAX_BODY_BYTES,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ProxyBodyLimitError();
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ProxyBodyLimitError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Fixed CelesTrak TLE relay for the development server.
 *
 * Unlike the generic proxy, this route identifies GeoLibre to CelesTrak and
 * caches each allowlisted group for six hours, matching CelesTrak's retrieval
 * guidance and the upstream God's Eye View server.
 */
export async function proxyCelestrakRequestGuarded(
  req: IncomingMessage,
  res: ServerResponse,
  proxyPath: string,
): Promise<void> {
  const requestUrl = new URL(req.url ?? "", `http://localhost${proxyPath}`);
  const group = decodeURIComponent(requestUrl.pathname.replace(/^\//, ""));
  if (!CELESTRAK_GROUPS.has(group)) {
    res.statusCode = 400;
    res.setHeader("content-type", "text/plain");
    res.end("Invalid CelesTrak group");
    return;
  }

  let entry = celestrakCache.get(group);
  if (!entry || entry.expiresAt <= Date.now()) {
    const starlink = group === "starlink";
    const upstream = new URL(starlink ? CELESTRAK_STARLINK_TLE_BASE : CELESTRAK_TLE_BASE);
    upstream.searchParams.set(starlink ? "FILE" : "GROUP", group);
    upstream.searchParams.set("FORMAT", "tle");
    const response = await fetchWithGuard(upstream.toString(), {
      headers: {
        accept: "text/plain",
        "user-agent": "GeoLibre-CelesTrak-Proxy/1.0 (+https://geolibre.org)",
      },
    });
    if (!response.ok) {
      res.statusCode = response.status;
      res.setHeader("content-type", "text/plain");
      res.end(`CelesTrak returned HTTP ${response.status}`);
      return;
    }
    const body = await readBodyWithLimit(response);
    if (!/^1 /m.test(body.toString("utf8"))) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end("CelesTrak returned no TLE records");
      return;
    }
    entry = { body, expiresAt: Date.now() + CELESTRAK_CACHE_TTL_MS };
    celestrakCache.set(group, entry);
  }

  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, max-age=21600");
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("content-length", String(entry.body.byteLength));
  res.end(entry.body);
}

/** Fixed, cached Launch Library 2 relay for local development. */
export async function proxyLaunchLibraryRequestGuarded(res: ServerResponse): Promise<void> {
  let entry = launchLibraryCache;
  if (!entry || entry.expiresAt <= Date.now()) {
    const now = new Date();
    const upstream = new URL(LAUNCH_LIBRARY_API_URL);
    upstream.searchParams.set("net__gte", new Date(now.getTime() - 30 * 86_400_000).toISOString());
    upstream.searchParams.set("net__lte", now.toISOString());
    upstream.searchParams.set("limit", "100");
    upstream.searchParams.set("mode", "detailed");
    const response = await fetchWithGuard(upstream.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": "GeoLibre-Launch-Library-Proxy/1.0 (+https://geolibre.org)",
      },
    });
    if (!response.ok) {
      res.statusCode = response.status;
      res.setHeader("content-type", "text/plain");
      res.end(`Launch Library 2 returned HTTP ${response.status}`);
      return;
    }
    const body = await readBodyWithLimit(response, 12 * 1024 * 1024);
    const parsed = JSON.parse(body.toString("utf8")) as { results?: unknown };
    if (!Array.isArray(parsed.results)) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end("Launch Library 2 returned a malformed response");
      return;
    }
    entry = { body, expiresAt: Date.now() + LAUNCH_LIBRARY_CACHE_TTL_MS };
    launchLibraryCache = entry;
  }

  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, max-age=900");
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(entry.body.byteLength));
  res.end(entry.body);
}

/** Fixed, short-lived aircraft feed relay for local development. */
export async function proxyAircraftRequestGuarded(
  kind: keyof typeof AIRCRAFT_UPSTREAMS,
  res: ServerResponse,
): Promise<void> {
  const config = AIRCRAFT_UPSTREAMS[kind];
  let entry = aircraftCaches.get(kind);
  if (!entry || entry.expiresAt <= Date.now()) {
    const response = await fetchWithGuard(config.url, {
      headers: {
        accept: "application/json",
        "user-agent": "GeoLibre-Aircraft-Proxy/1.0 (+https://geolibre.org)",
      },
    });
    if (!response.ok) {
      res.statusCode = response.status;
      res.setHeader("content-type", "text/plain");
      res.end(`${config.label} returned HTTP ${response.status}`);
      return;
    }
    const body = await readBodyWithLimit(response, 25 * 1024 * 1024);
    const parsed = JSON.parse(body.toString("utf8")) as {
      states?: unknown;
      ac?: unknown;
    };
    if (kind === "opensky" ? !Array.isArray(parsed.states) : !Array.isArray(parsed.ac)) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end(`${config.label} returned a malformed response`);
      return;
    }
    entry = { body, expiresAt: Date.now() + config.cacheTtlMs };
    aircraftCaches.set(kind, entry);
  }

  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", `public, max-age=${Math.floor(config.cacheTtlMs / 1000)}`);
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(entry.body.byteLength));
  res.end(entry.body);
}

/**
 * Fixed, bounded GTFS-Realtime relays for local development.
 *
 * Status codes mirror `handleTransitFeed` in the edge worker — 404 for an
 * unregistered provider, 502 for any upstream failure — so tooling that reads
 * them sees the same shape in dev and production.
 */
export async function proxyTransitRequestGuarded(
  feedId: string,
  res: ServerResponse,
): Promise<void> {
  if (!Object.hasOwn(TRANSIT_UPSTREAMS, feedId)) {
    res.statusCode = 404;
    res.setHeader("content-type", "text/plain");
    res.end("Unknown transit provider");
    return;
  }
  let entry = transitCaches.get(feedId);
  if (!entry || entry.expiresAt <= Date.now()) {
    const upstream = TRANSIT_UPSTREAMS[feedId as keyof typeof TRANSIT_UPSTREAMS];
    const response = await fetchWithGuard(upstream, {
      headers: {
        accept: "application/x-protobuf,application/octet-stream",
        "user-agent": "GeoLibre-Transit-Proxy/1.0 (+https://geolibre.org)",
      },
    });
    if (!response.ok) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end(`Transit provider returned HTTP ${response.status}`);
      return;
    }
    const body = await readBodyWithLimit(response, TRANSIT_MAX_BODY_BYTES);
    if (body.byteLength === 0) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end("Transit provider returned an empty response");
      return;
    }
    const cacheTtlMs = feedId === "ovapi-nl" ? OVAPI_TRANSIT_CACHE_TTL_MS : TRANSIT_CACHE_TTL_MS;
    entry = { body, expiresAt: Date.now() + cacheTtlMs };
    transitCaches.set(feedId, entry);
  }
  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader(
    "cache-control",
    feedId === "ovapi-nl" ? "public, max-age=60" : "public, max-age=15",
  );
  res.setHeader("content-type", "application/x-protobuf");
  res.setHeader("content-length", String(entry.body.byteLength));
  res.end(entry.body);
}

/**
 * Fixed, cached NASA FIRMS VIIRS relay for local development.
 *
 * Mirrors `handleFirmsFeed` in the edge worker: 404 for an unknown satellite,
 * 502 for an upstream failure or a body that is not FIRMS CSV.
 */
export async function proxyFirmsRequestGuarded(
  satellite: string,
  res: ServerResponse,
): Promise<void> {
  if (!Object.hasOwn(FIRMS_UPSTREAMS, satellite)) {
    res.statusCode = 404;
    res.setHeader("content-type", "text/plain");
    res.end("Unknown FIRMS satellite");
    return;
  }
  let entry = firmsCaches.get(satellite);
  if (!entry || entry.expiresAt <= Date.now()) {
    const upstream = FIRMS_UPSTREAMS[satellite as keyof typeof FIRMS_UPSTREAMS];
    const response = await fetchWithGuard(upstream, {
      headers: {
        accept: "text/csv",
        "user-agent": "GeoLibre-FIRMS-Proxy/1.0 (+https://geolibre.org)",
      },
    });
    if (!response.ok) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end(`NASA FIRMS returned HTTP ${response.status}`);
      return;
    }
    const body = await readBodyWithLimit(response, FIRMS_MAX_BODY_BYTES);
    const head = body.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
    if (!head.startsWith("latitude,longitude,")) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end("NASA FIRMS returned a malformed response");
      return;
    }
    entry = { body, expiresAt: Date.now() + FIRMS_CACHE_TTL_MS };
    firmsCaches.set(satellite, entry);
  }
  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, max-age=1800");
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-length", String(entry.body.byteLength));
  res.end(entry.body);
}

/** Normalize ADSBDB's ordinary not-found response so it stays out of diagnostics. */
export async function proxyAdsbdbAircraftRequestGuarded(
  icao: string,
  res: ServerResponse,
): Promise<void> {
  if (!/^[0-9a-f]{6}$/i.test(icao)) {
    res.statusCode = 400;
    res.end("Invalid ICAO code");
    return;
  }
  const response = await fetchWithGuard(`${ADSBDB_AIRCRAFT_BASE}${icao.toLowerCase()}`, {
    headers: { accept: "application/json" },
  });
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (response.status === 404) {
    res.statusCode = 200;
    res.setHeader("cache-control", "public, max-age=3600");
    res.end('{"response":{"aircraft":null}}');
    return;
  }
  const body = await readBodyWithLimit(response, 1024 * 1024);
  res.statusCode = response.status;
  res.setHeader("cache-control", response.ok ? "public, max-age=86400" : "no-store");
  res.setHeader("content-length", String(body.byteLength));
  res.end(body);
}

/** Fixed, bounded image relay for Austin's public traffic-camera snapshots. */
export async function proxyAustinCctvFrameRequestGuarded(
  frameId: string,
  res: ServerResponse,
): Promise<void> {
  if (!/^\d{1,4}$/.test(frameId)) {
    res.statusCode = 400;
    res.end("Invalid Austin camera id");
    return;
  }
  await proxyCctvFrameRequestGuarded(`${AUSTIN_CCTV_FRAME_BASE}${frameId}.jpg`, res);
}

/** Fixed, bounded image relay for Calgary's public traffic-camera snapshots. */
export async function proxyCalgaryCctvFrameRequestGuarded(
  frameId: string,
  res: ServerResponse,
): Promise<void> {
  if (!/^\d{1,4}$/.test(frameId)) {
    res.statusCode = 400;
    res.end("Invalid Calgary camera id");
    return;
  }
  await proxyCctvFrameRequestGuarded(`${CALGARY_CCTV_FRAME_BASE}${frameId}.jpg`, res);
}

/** Fixed, bounded image relay for Ontario 511's public traffic snapshots. */
export async function proxyOntarioCctvFrameRequestGuarded(
  frameId: string,
  res: ServerResponse,
): Promise<void> {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(frameId)) {
    res.statusCode = 400;
    res.end("Invalid Ontario camera id");
    return;
  }
  await proxyCctvFrameRequestGuarded(
    `${ONTARIO_CCTV_FRAME_BASE}${encodeURIComponent(frameId)}`,
    res,
  );
}

async function proxyCctvFrameRequestGuarded(
  upstream: string,
  res: ServerResponse,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  const response = await fetchWithGuard(upstream, {
    headers: { accept: "image/jpeg,image/*", ...extraHeaders },
  });
  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim() ?? "";
  if (!response.ok || !["image/jpeg", "image/png"].includes(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    res.statusCode = 502;
    res.end("CCTV frame request failed");
    return;
  }
  const body = await readBodyWithLimit(response, 5 * 1024 * 1024);
  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, max-age=30");
  res.setHeader("content-type", contentType);
  res.setHeader("content-length", String(body.byteLength));
  res.end(body);
}

/** Fixed image relay for NSW frames whose host rejects non-browser clients. */
export async function proxyNswCctvFrameRequestGuarded(
  frameId: string,
  res: ServerResponse,
): Promise<void> {
  if (!/^[a-z0-9_.&-]{1,100}\.(?:jpe?g)$/i.test(frameId)) {
    res.statusCode = 400;
    res.end("Invalid NSW camera id");
    return;
  }
  await proxyCctvFrameRequestGuarded(`${NSW_CCTV_FRAME_BASE}${encodeURIComponent(frameId)}`, res, {
    "user-agent": NSW_CCTV_USER_AGENT,
  });
}

/** Fixed, bounded image relay for Caltrans public traffic-camera snapshots. */
export async function proxyCaltransCctvFrameRequestGuarded(
  district: string,
  slug: string,
  res: ServerResponse,
): Promise<void> {
  if (!/^(?:3|4|7|11)$/.test(district) || !/^[a-z0-9-]{1,100}$/i.test(slug)) {
    res.statusCode = 400;
    res.end("Invalid Caltrans camera id");
    return;
  }
  await proxyCctvFrameRequestGuarded(
    `${CALTRANS_CCTV_BASE}d${district}/cctv/image/${slug}/${slug}.jpg`,
    res,
  );
}

/** Fixed, bounded JSON relay for public camera catalogs without browser CORS. */
export async function proxyCctvCatalogRequestGuarded(
  provider: string,
  res: ServerResponse,
): Promise<void> {
  if (!Object.hasOwn(CCTV_CATALOG_URLS, provider)) {
    res.statusCode = 400;
    res.end("Invalid CCTV catalog provider");
    return;
  }
  const url = CCTV_CATALOG_URLS[provider as keyof typeof CCTV_CATALOG_URLS];
  const response = await fetchWithGuard(url, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    res.statusCode = 502;
    res.end("CCTV catalog request failed");
    return;
  }
  const body = await readBodyWithLimit(response, 4 * 1024 * 1024);
  try {
    const payload = JSON.parse(body.toString("utf8")) as
      | { features?: unknown; data?: unknown }
      | unknown[];
    const features =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload.features : null;
    const valid =
      provider === "nsw"
        ? Array.isArray(features)
        : provider.startsWith("caltrans-")
          ? !Array.isArray(payload) && Array.isArray(payload.data)
          : Array.isArray(payload);
    if (!valid) throw new Error();
  } catch {
    res.statusCode = 502;
    res.end("CCTV catalog returned malformed JSON");
    return;
  }
  res.statusCode = 200;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, max-age=900");
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(body.byteLength));
  res.end(body);
}

/**
 * Same-origin Overpass relay for Vite development.
 *
 * A dev server may be opened through a LAN or Tailscale hostname that the
 * public edge relay deliberately does not trust as a browser Origin. Relay the
 * unchanged, bounded body server-side to that fixed endpoint; the edge worker
 * remains the authority that validates the restricted Overpass grammar.
 */
export async function proxyOverpassRequestGuarded(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("allow", "POST");
    res.end("Method Not Allowed");
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > OVERPASS_MAX_REQUEST_BYTES) {
      res.statusCode = 413;
      res.end("Payload Too Large");
      return;
    }
    chunks.push(bytes);
  }
  const body = Buffer.concat(chunks);
  const response = await fetchWithGuard(
    OVERPASS_EDGE_URL,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        // Do not forward a private-network Origin to the public edge gate.
        origin: "https://web.geolibre.app",
      },
      body,
    },
    { timeoutMs: 70_000 },
  );
  const responseBody = await readBodyWithLimit(response);
  res.statusCode = response.status;
  res.setHeader("content-type", response.headers.get("content-type") ?? "application/json");
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-length", String(responseBody.byteLength));
  res.end(responseBody);
}

/**
 * Hardened version of the Vite dev-server binary proxy handler. Validates the
 * target URL against SSRF rules (including DNS resolution), follows redirects
 * manually, and caps the response body size while streaming.
 */
export async function proxyBinaryRequestGuarded(
  req: IncomingMessage,
  res: ServerResponse,
  proxyPath: string,
  options: {
    forwardAccept?: boolean;
    forwardNoCache?: boolean;
    discardErrorBody?: boolean;
    maxBodyBytes?: number;
  } = {},
): Promise<void> {
  const requestUrl = new URL(req.url ?? "", `http://localhost${proxyPath}`);
  const target = requestUrl.searchParams.get("url");
  if (!target || !/^https?:\/\//i.test(target)) {
    res.statusCode = 400;
    res.setHeader("content-type", "text/plain");
    res.end("Missing or invalid target URL");
    return;
  }

  const urlErr = validatePublicUrl(target);
  if (urlErr) {
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain");
    res.end(urlErr);
    return;
  }

  const headers = new Headers();
  const range = req.headers.range;
  if (range) headers.set("range", range);
  const accept = req.headers.accept;
  if (options.forwardAccept && accept) headers.set("accept", accept);
  if (options.forwardNoCache) {
    const cacheControl = req.headers["cache-control"];
    const pragma = req.headers.pragma;
    if (
      (typeof cacheControl === "string" && /\bno-cache\b/i.test(cacheControl)) ||
      (typeof pragma === "string" && /\bno-cache\b/i.test(pragma))
    ) {
      headers.set("cache-control", "no-cache");
      headers.set("pragma", "no-cache");
    }
  }

  let response: Response;
  try {
    response = await fetchWithGuard(target, { headers });
  } catch (err) {
    // Do not echo err.message — resolved private IPs / undici connect details
    // would turn this proxy into an internal-network disclosure oracle.
    console.warn("[vite-proxy-guard] upstream fetch blocked or failed:", err);
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain");
    res.end("Upstream fetch failed");
    return;
  }

  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  if (options.discardErrorBody && !response.ok) {
    await response.body?.cancel().catch(() => {});
    res.statusCode = response.status;
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", contentType);
    res.setHeader("content-length", "0");
    res.end();
    return;
  }
  let body: Buffer;
  try {
    body = await readBodyWithLimit(response, options.maxBodyBytes);
  } catch (err) {
    console.warn("[vite-proxy-guard] upstream body rejected:", err);
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain");
    res.end("Upstream response exceeds size limit");
    return;
  }

  res.statusCode = response.status;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, max-age=3600");
  res.setHeader("content-type", contentType);
  if (options.forwardAccept) {
    res.setHeader("x-geolibre-final-url", response.url || target);
    res.setHeader("vary", "Accept");
  }
  for (const header of ["accept-ranges", "content-range"]) {
    const value = response.headers.get(header);
    if (value) res.setHeader(header, value);
  }
  res.setHeader("content-length", String(body.byteLength));
  res.end(body);
}

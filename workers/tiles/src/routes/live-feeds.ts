import {
  ADSB_LOL_MILITARY_UPSTREAM,
  ADSBDB_AIRCRAFT_UPSTREAM,
  fetchAllowlistedUpstream,
  FIRMS_UPSTREAMS,
  OPEN_SKY_STATES_UPSTREAM,
  TRANSIT_UPSTREAMS,
} from "../allowlisted-fetch";
import {
  coalesceSnapshot,
  coalesceStreamedResponse,
  responseSnapshot,
  snapshotToResponse,
} from "./coalesce";
import { canonicalCacheKey, CORS_HEADERS, isAllowedProxyOrigin } from "./shared";

const CELESTRAK_PATH = /^\/celestrak\/(stations|visual|gps-ops|glo-ops|galileo|geo|starlink)$/;
const CELESTRAK_UPSTREAM = "https://celestrak.org/NORAD/elements/gp.php";
const CELESTRAK_STARLINK_UPSTREAM = "https://celestrak.org/NORAD/elements/supplemental/sup-gp.php";
const CELESTRAK_CACHE_CONTROL = "public, max-age=21600";
const CELESTRAK_COALESCE_MAX_BYTES = 8 * 1024 * 1024;

const LAUNCH_LIBRARY_PATH = "/launch-library/recent";
const LAUNCH_LIBRARY_UPSTREAM = "https://ll.thespacedevs.com/2.3.0/launches/";
const LAUNCH_LIBRARY_CACHE_CONTROL = "public, max-age=900";

const OPEN_SKY_PATH = "/opensky/states";
const ADSB_LOL_MILITARY_PATH = "/adsb-lol/military";
const ADSBDB_AIRCRAFT_PATH = /^\/adsbdb\/aircraft\/([0-9a-fA-F]{6})$/;
const OPEN_SKY_CACHE_SECONDS = 30;
const ADSB_LOL_CACHE_SECONDS = 15;
const AIRCRAFT_FEED_MAX_BODY_BYTES = 16 * 1024 * 1024;

const TRANSIT_PATH = /^\/transit\/vehicles\/([a-z0-9][a-z0-9-]{1,63})$/;
const TRANSIT_MAX_BODY_BYTES = 8 * 1024 * 1024;
const TRANSIT_CACHE_SECONDS = 15;
const OVAPI_TRANSIT_CACHE_SECONDS = 60;

const FIRMS_PATH = /^\/firms\/viirs\/([a-z0-9][a-z0-9-]{1,31})$/;
const FIRMS_MAX_BODY_BYTES = 32 * 1024 * 1024;
const FIRMS_COALESCE_MAX_BYTES = 8 * 1024 * 1024;
const FIRMS_HEADER_PROBE_BYTES = 256;
const FIRMS_CACHE_SECONDS = 30 * 60;
const LIVE_FEED_UPSTREAM_TIMEOUT_MS = 30_000;
/** End-to-end timeout covering FIRMS header probing and streamed body delivery. */
export const FIRMS_STREAM_TIMEOUT_MS = LIVE_FEED_UPSTREAM_TIMEOUT_MS;

async function withFeedTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Live feed upstream timed out", "TimeoutError")),
    LIVE_FEED_UPSTREAM_TIMEOUT_MS,
  );
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function isFirmsCsv(body: Uint8Array): boolean {
  const head = new TextDecoder().decode(body.subarray(0, 256)).trimStart().toLowerCase();
  return head.startsWith("latitude,longitude,");
}

async function handleCelestrak(request: Request, group: string): Promise<Response> {
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) {
    return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
  }
  const starlink = group === "starlink";
  const upstream = new URL(starlink ? CELESTRAK_STARLINK_UPSTREAM : CELESTRAK_UPSTREAM);
  upstream.searchParams.set(starlink ? "FILE" : "GROUP", group);
  upstream.searchParams.set("FORMAT", "tle");
  return coalesceStreamedResponse(
    `celestrak:${group}`,
    async (signal) => {
      let originResponse: Response;
      try {
        originResponse = await fetchAllowlistedUpstream(upstream.toString(), {
          headers: {
            accept: "text/plain",
            "user-agent": "GeoLibre-CelesTrak-Proxy/1.0 (+https://geolibre.org)",
          },
          cf: { cacheEverything: true, cacheTtl: 21_600 },
          signal,
        });
      } catch {
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }
      const headers = new Headers(CORS_HEADERS);
      headers.set("content-type", "text/plain; charset=utf-8");
      headers.set("cache-control", originResponse.ok ? CELESTRAK_CACHE_CONTROL : "no-store");
      return new Response(originResponse.body, {
        status: originResponse.status,
        headers,
      });
    },
    {
      maxBytes: CELESTRAK_COALESCE_MAX_BYTES,
      onStreamError: () => new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS }),
    },
  );
}

async function handleLaunchLibrary(request: Request): Promise<Response> {
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) {
    return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
  }
  const now = new Date(Math.floor(Date.now() / 900_000) * 900_000);
  const upstream = new URL(LAUNCH_LIBRARY_UPSTREAM);
  upstream.searchParams.set("net__gte", new Date(now.getTime() - 30 * 86_400_000).toISOString());
  upstream.searchParams.set("net__lte", now.toISOString());
  upstream.searchParams.set("limit", "100");
  upstream.searchParams.set("mode", "detailed");
  const upstreamUrl = upstream.toString();
  return coalesceStreamedResponse(
    `launch-library:${upstreamUrl}`,
    async (signal) => {
      let originResponse: Response;
      try {
        originResponse = await fetchAllowlistedUpstream(upstreamUrl, {
          headers: {
            accept: "application/json",
            "user-agent": "GeoLibre-Launch-Library-Proxy/1.0 (+https://geolibre.org)",
          },
          cf: {
            cacheEverything: true,
            cacheTtlByStatus: { "200-299": 900, "300-599": -1 },
          },
          signal,
        });
      } catch {
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }
      const headers = new Headers(CORS_HEADERS);
      headers.set("content-type", "application/json; charset=utf-8");
      headers.set("cache-control", originResponse.ok ? LAUNCH_LIBRARY_CACHE_CONTROL : "no-store");
      return new Response(originResponse.body, {
        status: originResponse.status,
        headers,
      });
    },
    {
      onStreamError: () => new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS }),
    },
  );
}

async function handleAircraftFeed(
  request: Request,
  ctx: ExecutionContext,
  upstream: string,
  cacheSeconds: number,
  arrayKey: "states" | "ac",
): Promise<Response> {
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) {
    return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
  }
  const cacheKey = canonicalCacheKey(request);
  const cache = typeof caches === "undefined" ? null : caches.default;
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;
  return coalesceSnapshot(`live-feed:${cacheKey.url}`, (budget) =>
    withFeedTimeout(async (signal) => {
      let originResponse: Response;
      try {
        originResponse = await fetchAllowlistedUpstream(upstream, {
          headers: {
            accept: "application/json",
            "user-agent": "GeoLibre-Aircraft-Proxy/1.0 (+https://geolibre.org)",
          },
          signal,
        });
      } catch {
        return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      }
      const body = await budget.readResponseBytes(originResponse, AIRCRAFT_FEED_MAX_BODY_BYTES);
      if (!body) return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      if (originResponse.ok) {
        try {
          const payload = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
          if (!payload || typeof payload !== "object" || !Array.isArray(payload[arrayKey])) {
            throw new Error("Malformed aircraft feed");
          }
        } catch {
          return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
        }
      }
      const headers = new Headers(CORS_HEADERS);
      headers.set("content-type", "application/json; charset=utf-8");
      headers.set(
        "cache-control",
        originResponse.ok ? `public, max-age=${cacheSeconds}` : "no-store",
      );
      const snapshot = responseSnapshot(body, originResponse.status, headers);
      if (originResponse.ok && cache) {
        ctx.waitUntil?.(cache.put(cacheKey, snapshotToResponse(snapshot)));
      }
      return snapshot;
    }),
  );
}

async function handleAdsbdbAircraft(
  request: Request,
  ctx: ExecutionContext,
  icao: string,
): Promise<Response> {
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) {
    return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
  }
  const normalizedIcao = icao.toLowerCase();
  const cacheKey = canonicalCacheKey(request, `/adsbdb/aircraft/${normalizedIcao}`);
  const cache = typeof caches === "undefined" ? null : caches.default;
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;
  return coalesceSnapshot(`live-feed:${cacheKey.url}`, (budget) =>
    withFeedTimeout(async (signal) => {
      let originResponse: Response;
      try {
        originResponse = await fetchAllowlistedUpstream(
          `${ADSBDB_AIRCRAFT_UPSTREAM}${normalizedIcao}`,
          {
            headers: { accept: "application/json" },
            signal,
          },
        );
      } catch {
        return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      }
      const headers = new Headers(CORS_HEADERS);
      headers.set("content-type", "application/json; charset=utf-8");
      if (originResponse.status === 404) {
        await originResponse.body?.cancel().catch(() => undefined);
        headers.set("cache-control", "public, max-age=3600");
        const snapshot = responseSnapshot('{"response":{"aircraft":null}}', 200, headers);
        if (cache) ctx.waitUntil?.(cache.put(cacheKey, snapshotToResponse(snapshot)));
        return snapshot;
      }
      const body = await budget.readResponseBytes(originResponse, 1024 * 1024);
      if (!body) return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      if (originResponse.ok) {
        try {
          const payload = JSON.parse(new TextDecoder().decode(body)) as {
            response?: { aircraft?: unknown };
          };
          const aircraft = payload.response?.aircraft;
          if (!aircraft || typeof aircraft !== "object" || Array.isArray(aircraft)) {
            throw new Error("Malformed ADSBDB response");
          }
        } catch {
          return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
        }
      }
      headers.set("cache-control", originResponse.ok ? "public, max-age=86400" : "no-store");
      const snapshot = responseSnapshot(body, originResponse.status, headers);
      if (originResponse.ok && cache) {
        ctx.waitUntil?.(cache.put(cacheKey, snapshotToResponse(snapshot)));
      }
      return snapshot;
    }),
  );
}

async function handleTransitFeed(
  request: Request,
  ctx: ExecutionContext,
  feedId: string,
): Promise<Response> {
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) {
    return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
  }
  if (!Object.hasOwn(TRANSIT_UPSTREAMS, feedId)) {
    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  }
  const cacheKey = canonicalCacheKey(request);
  const cache = typeof caches === "undefined" ? null : caches.default;
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;
  const upstream = TRANSIT_UPSTREAMS[feedId as keyof typeof TRANSIT_UPSTREAMS];
  return coalesceSnapshot(`live-feed:${cacheKey.url}`, (budget) =>
    withFeedTimeout(async (signal) => {
      let originResponse: Response;
      try {
        originResponse = await fetchAllowlistedUpstream(upstream, {
          headers: {
            accept: "application/x-protobuf,application/octet-stream",
            "user-agent": "GeoLibre-Transit-Proxy/1.0 (+https://geolibre.org)",
          },
          signal,
        });
      } catch {
        return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      }
      if (!originResponse.ok) {
        await originResponse.body?.cancel().catch(() => undefined);
        return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      }
      const body = await budget.readResponseBytes(originResponse, TRANSIT_MAX_BODY_BYTES);
      if (!body || body.byteLength === 0) {
        return responseSnapshot("Bad Gateway", 502, CORS_HEADERS);
      }
      const headers = new Headers(CORS_HEADERS);
      headers.set("content-type", "application/x-protobuf");
      const cacheSeconds =
        feedId === "ovapi-nl" ? OVAPI_TRANSIT_CACHE_SECONDS : TRANSIT_CACHE_SECONDS;
      headers.set("cache-control", `public, max-age=${cacheSeconds}`);
      const snapshot = responseSnapshot(body, 200, headers);
      if (cache) ctx.waitUntil?.(cache.put(cacheKey, snapshotToResponse(snapshot)));
      return snapshot;
    }),
  );
}

async function handleFirmsFeed(
  request: Request,
  ctx: ExecutionContext,
  satellite: string,
): Promise<Response> {
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) {
    return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
  }
  if (!Object.hasOwn(FIRMS_UPSTREAMS, satellite)) {
    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  }
  const cacheKey = canonicalCacheKey(request);
  const cache = typeof caches === "undefined" ? null : caches.default;
  const cached = await cache?.match(cacheKey);
  if (cached) return cached;
  const upstream = FIRMS_UPSTREAMS[satellite as keyof typeof FIRMS_UPSTREAMS];
  return coalesceStreamedResponse(
    `live-feed:${cacheKey.url}`,
    async (signal) => {
      // Deadline covering upstream fetch and header-probe reads, then reset as a
      // per-chunk idle timeout during downstream streaming so slow clients can
      // finish reading large FIRMS CSVs while stalled upstreams still abort cleanly.
      const feedController = new AbortController();
      let feedTimer: ReturnType<typeof setTimeout> | null = null;
      let streamFinished = false;
      const clearFeedTimer = () => {
        if (feedTimer !== null) {
          clearTimeout(feedTimer);
          feedTimer = null;
        }
      };
      const combinedSignal = signal
        ? AbortSignal.any([signal, feedController.signal])
        : feedController.signal;
      const armFeedTimer = () => {
        clearFeedTimer();
        if (streamFinished || combinedSignal.aborted) return;
        feedTimer = setTimeout(() => {
          feedTimer = null;
          feedController.abort(new DOMException("FIRMS feed timed out", "TimeoutError"));
        }, FIRMS_STREAM_TIMEOUT_MS);
      };
      armFeedTimer();

      let originResponse: Response;
      try {
        originResponse = await fetchAllowlistedUpstream(upstream, {
          headers: {
            accept: "text/csv",
            "user-agent": "GeoLibre-FIRMS-Proxy/1.0 (+https://geolibre.org)",
          },
          signal: combinedSignal,
        });
      } catch {
        clearFeedTimer();
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }
      if (!originResponse.ok || !originResponse.body) {
        clearFeedTimer();
        await originResponse.body?.cancel().catch(() => undefined);
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }
      const declaredLength = Number(originResponse.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > FIRMS_MAX_BODY_BYTES) {
        clearFeedTimer();
        await originResponse.body.cancel().catch(() => undefined);
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }

      // Inspect only the first 256 bytes to verify the CSV header without
      // buffering an entire 32 MiB global fire file outside the isolate budget.
      const reader = originResponse.body.getReader();
      const readProbeChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
        if (combinedSignal.aborted) {
          return Promise.reject(
            combinedSignal.reason ?? new DOMException("FIRMS feed timed out", "TimeoutError"),
          );
        }
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            void reader.cancel(combinedSignal.reason).catch(() => undefined);
            reject(
              combinedSignal.reason ?? new DOMException("FIRMS feed timed out", "TimeoutError"),
            );
          };
          combinedSignal.addEventListener("abort", onAbort, { once: true });
          reader.read().then(
            (result) => {
              combinedSignal.removeEventListener("abort", onAbort);
              resolve(result);
            },
            (err) => {
              combinedSignal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
      };

      const prefixChunks: Array<Uint8Array | undefined> = [];
      let prefixBytes = 0;
      try {
        while (prefixBytes < FIRMS_HEADER_PROBE_BYTES) {
          const { done, value } = await readProbeChunk();
          if (done) break;
          prefixBytes += value.byteLength;
          if (prefixBytes > FIRMS_MAX_BODY_BYTES) {
            clearFeedTimer();
            await reader.cancel().catch(() => undefined);
            return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
          }
          prefixChunks.push(value);
        }
      } catch {
        clearFeedTimer();
        await reader.cancel().catch(() => undefined);
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }

      const probeLen = Math.min(prefixBytes, FIRMS_HEADER_PROBE_BYTES);
      const probe = new Uint8Array(probeLen);
      let probeOffset = 0;
      for (const chunk of prefixChunks) {
        if (!chunk || probeOffset >= probeLen) break;
        const take = Math.min(chunk.byteLength, probeLen - probeOffset);
        probe.set(chunk.subarray(0, take), probeOffset);
        probeOffset += take;
      }
      if (!isFirmsCsv(probe)) {
        clearFeedTimer();
        await reader.cancel().catch(() => undefined);
        return new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS });
      }

      let index = 0;
      let streamedBytes = prefixBytes;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const finishStream = () => {
        streamFinished = true;
        combinedSignal.removeEventListener("abort", onStreamAbort);
        clearFeedTimer();
      };
      const onStreamAbort = () => {
        streamFinished = true;
        clearFeedTimer();
        prefixChunks.fill(undefined);
        void reader.cancel(combinedSignal.reason).catch(() => undefined);
        try {
          streamController?.error(
            combinedSignal.reason ?? new DOMException("FIRMS feed timed out", "TimeoutError"),
          );
        } catch {
          // Stream already closed or errored.
        }
      };
      combinedSignal.addEventListener("abort", onStreamAbort, { once: true });
      // Header probe succeeded; disarm the timer until downstream pulls await
      // upstream `reader.read()` so a slow client pausing between reads is not
      // aborted while stalled upstream reads still time out cleanly.
      clearFeedTimer();

      const validatedStream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            streamController = controller;
            if (combinedSignal.aborted) {
              onStreamAbort();
            }
          },
          async pull(controller) {
            while (index < prefixChunks.length) {
              const chunk = prefixChunks[index];
              prefixChunks[index] = undefined;
              index += 1;
              if (chunk) {
                controller.enqueue(chunk);
                return;
              }
            }
            armFeedTimer();
            try {
              const { done, value } = await reader.read();
              clearFeedTimer();
              if (done) {
                finishStream();
                controller.close();
                return;
              }
              streamedBytes += value.byteLength;
              if (streamedBytes > FIRMS_MAX_BODY_BYTES) {
                finishStream();
                await reader.cancel().catch(() => undefined);
                controller.error(new RangeError("FIRMS feed exceeded maximum body size"));
                return;
              }
              controller.enqueue(value);
            } catch (err) {
              finishStream();
              if (!combinedSignal.aborted) {
                controller.error(err);
              }
            }
          },
          async cancel(reason) {
            finishStream();
            prefixChunks.fill(undefined);
            await reader.cancel(reason).catch(() => undefined);
          },
        },
        { highWaterMark: 0 },
      );

      const headers = new Headers(CORS_HEADERS);
      headers.set("content-type", "text/csv; charset=utf-8");
      headers.set("cache-control", `public, max-age=${FIRMS_CACHE_SECONDS}`);
      return new Response(validatedStream, { status: 200, headers });
    },
    {
      maxBytes: FIRMS_COALESCE_MAX_BYTES,
      onBuffered: (response) => {
        if (response.ok && cache) {
          ctx.waitUntil?.(cache.put(cacheKey, response).catch(() => undefined));
        }
      },
      onBypass: (response, reason) => {
        // Avoid cloning/teeing a stream into cache.put when the bypass happened
        // because the isolate buffer budget is already full.
        if (reason === "budget-full") return;
        if (response.ok && cache) {
          ctx.waitUntil?.(cache.put(cacheKey, response.clone()).catch(() => undefined));
        }
      },
      onStreamError: () => new Response("Bad Gateway", { status: 502, headers: CORS_HEADERS }),
    },
  );
}

/** Route live-feed proxy requests (CelesTrak, Launch Library, OpenSky, ADS-B, Transit, FIRMS). */
export function handleLiveFeedRoute(
  request: Request,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> | null {
  const celestrakMatch = CELESTRAK_PATH.exec(url.pathname);
  if (celestrakMatch) return handleCelestrak(request, celestrakMatch[1]);
  if (url.pathname === LAUNCH_LIBRARY_PATH) return handleLaunchLibrary(request);
  if (url.pathname === OPEN_SKY_PATH) {
    return handleAircraftFeed(
      request,
      ctx,
      OPEN_SKY_STATES_UPSTREAM,
      OPEN_SKY_CACHE_SECONDS,
      "states",
    );
  }
  if (url.pathname === ADSB_LOL_MILITARY_PATH) {
    return handleAircraftFeed(
      request,
      ctx,
      ADSB_LOL_MILITARY_UPSTREAM,
      ADSB_LOL_CACHE_SECONDS,
      "ac",
    );
  }
  const adsbdbMatch = ADSBDB_AIRCRAFT_PATH.exec(url.pathname);
  if (adsbdbMatch) return handleAdsbdbAircraft(request, ctx, adsbdbMatch[1]);
  const transitMatch = TRANSIT_PATH.exec(url.pathname);
  if (transitMatch) return handleTransitFeed(request, ctx, transitMatch[1]);
  const firmsMatch = FIRMS_PATH.exec(url.pathname);
  if (firmsMatch) return handleFirmsFeed(request, ctx, firmsMatch[1]);
  return null;
}

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildOsmDownloadQuery } from "../packages/plugins/src/plugins/osm-downloader-api";
import {
  DEFAULT_TILES_UPSTREAM_TIMEOUT_MS,
  fetchAllowlistedUpstream,
  ODP_TILE_UPSTREAM,
  OVERPASS_API_FALLBACK_UPSTREAM,
  OVERPASS_API_UPSTREAM,
} from "../workers/tiles/src/allowlisted-fetch";
import {
  clearEarthdataPresignedCache,
  EARTHDATA_UPSTREAM_TIMEOUT_MS,
  handleEarthdataDownload,
} from "../workers/tiles/src/earthdata";
import { rateLimitGroup, tilesWorker } from "../workers/tiles/src/index";
import {
  coalesce,
  coalesceSnapshot,
  coalesceStreamedResponse,
  DEFAULT_COALESCE_BODY_TIMEOUT_MS,
  inFlightCoalesceBytes,
  inFlightCoalesceCount,
  MAX_IN_FLIGHT_BUFFER_BYTES,
  releaseInFlightBytes,
  responseSnapshot,
  tryReserveInFlightBytes,
} from "../workers/tiles/src/routes/coalesce";
import { FIRMS_STREAM_TIMEOUT_MS } from "../workers/tiles/src/routes/live-feeds";
import { readResponseBytesWithLimit } from "../workers/tiles/src/routes/shared";
import { OVERPASS_UPSTREAM_TIMEOUT_MS } from "../workers/tiles/src/routes/overpass";
import { clearPmtilesLatestCache } from "../workers/tiles/src/routes/pmtiles";
import { proxyViewerRequest, VIEWER_UPSTREAM_TIMEOUT_MS } from "../workers/viewer/src/proxy";

const originalFetch = globalThis.fetch;
const originalCaches = (globalThis as { caches?: unknown }).caches;

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    writable: true,
    value: originalCaches,
  });
  clearEarthdataPresignedCache();
  clearPmtilesLatestCache();
});

interface MockCacheStore {
  matchUrls: string[];
  putUrls: string[];
  waitPromises: Promise<unknown>[];
  ctx: ExecutionContext;
}

function installMockEdgeCache(): MockCacheStore {
  const entries = new Map<
    string,
    { status: number; headers: [string, string][]; body: Uint8Array }
  >();
  const matchUrls: string[] = [];
  const putUrls: string[] = [];
  const waitPromises: Promise<unknown>[] = [];

  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    writable: true,
    value: {
      default: {
        async match(req: Request | string): Promise<Response | undefined> {
          const key = typeof req === "string" ? req : req.url;
          matchUrls.push(key);
          const stored = entries.get(key);
          if (!stored) return undefined;
          return new Response(stored.body, {
            status: stored.status,
            headers: new Headers(stored.headers),
          });
        },
        async put(req: Request | string, res: Response): Promise<void> {
          const key = typeof req === "string" ? req : req.url;
          putUrls.push(key);
          const body = new Uint8Array(await res.arrayBuffer());
          const headers: [string, string][] = [];
          res.headers.forEach((value, name) => headers.push([name, value]));
          entries.set(key, { status: res.status, headers, body });
        },
      },
    },
  });

  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      waitPromises.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  return { matchUrls, putUrls, waitPromises, ctx };
}

function cancellableStream(onCancel: () => void, chunk?: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (chunk) controller.enqueue(chunk);
    },
    cancel() {
      onCancel();
    },
  });
}

describe("tiles cache-key canonicalization", () => {
  it("strips arbitrary query params on live-feed, CCTV, and OPM tile cache keys", async () => {
    const store = installMockEdgeCache();
    let fetches = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetches += 1;
      const url = String(input);
      if (url.includes("opensky-network.org")) {
        return new Response('{"time":1,"states":[]}', { status: 200 });
      }
      if (url.includes("api.adsbdb.com")) {
        return new Response('{"response":{"aircraft":{"type":"B738"}}}', { status: 200 });
      }
      if (url.includes("cdn.mbta.com")) {
        return new Response(new Uint8Array([10, 2, 1, 2]), { status: 200 });
      }
      if (url.includes("firms.modaps")) {
        return new Response("latitude,longitude,frp\n1,2,3\n", { status: 200 });
      }
      if (url.includes("trafficcam.calgary.ca")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.includes("511on.ca/api/v2/get/cameras")) {
        return new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;

    const pairs: Array<[string, string, string]> = [
      [
        "https://tiles.geolibre.app/opensky/states?cb=1",
        "https://tiles.geolibre.app/opensky/states?cb=2&extra=true",
        "https://tiles.geolibre.app/opensky/states",
      ],
      [
        "https://tiles.geolibre.app/adsbdb/aircraft/AbC123?bust=1",
        "https://tiles.geolibre.app/adsbdb/aircraft/abc123?bust=2",
        "https://tiles.geolibre.app/adsbdb/aircraft/abc123",
      ],
      [
        "https://tiles.geolibre.app/transit/vehicles/mbta?foo=1",
        "https://tiles.geolibre.app/transit/vehicles/mbta?bar=2",
        "https://tiles.geolibre.app/transit/vehicles/mbta",
      ],
      [
        "https://tiles.geolibre.app/firms/viirs/noaa-20?foo=1",
        "https://tiles.geolibre.app/firms/viirs/noaa-20?bar=2",
        "https://tiles.geolibre.app/firms/viirs/noaa-20",
      ],
      [
        "https://tiles.geolibre.app/cctv/calgary/86.jpg?t=1",
        "https://tiles.geolibre.app/cctv/calgary/86.jpg?t=2",
        "https://tiles.geolibre.app/cctv/calgary/86.jpg",
      ],
      [
        "https://tiles.geolibre.app/cctv/catalog/ontario.json?t=1",
        "https://tiles.geolibre.app/cctv/catalog/ontario.json?t=2",
        "https://tiles.geolibre.app/cctv/catalog/ontario.json",
      ],
      [
        "https://tiles.geolibre.app/opm/mars-viking-mdim21/0/0/0.png?bust=1",
        "https://tiles.geolibre.app/opm/mars-viking-mdim21/0/0/0.png?bust=2",
        "https://tiles.geolibre.app/opm/mars-viking-mdim21/0/0/0.png",
      ],
    ];

    for (const [firstUrl, secondUrl, expectedCanonical] of pairs) {
      const before = fetches;
      const first = await tilesWorker.fetch(
        new Request(firstUrl, { headers: { origin: "http://localhost:5173" } }),
        {},
        store.ctx,
      );
      assert.equal(first.status, 200);
      await Promise.all(store.waitPromises);

      const second = await tilesWorker.fetch(
        new Request(secondUrl, { headers: { origin: "http://localhost:5173" } }),
        {},
        store.ctx,
      );
      assert.equal(second.status, 200);
      assert.equal(fetches, before + 1, `expected cache hit on ${secondUrl}`);
      assert.ok(
        store.putUrls.includes(expectedCanonical),
        `expected canonical put ${expectedCanonical}`,
      );
    }
    assert.ok(store.putUrls.every((url) => !url.includes("?")));
    assert.ok(store.matchUrls.every((url) => !url.includes("?")));
  });
});

describe("tiles rate-limit groups", () => {
  it("classifies live-feeds, cctv, and existing route groups accurately", () => {
    assert.equal(rateLimitGroup("/overpass"), "overpass");
    assert.equal(rateLimitGroup("/firms/viirs/noaa-20"), "firms");
    assert.equal(rateLimitGroup("/github-raw"), "github-raw");
    assert.equal(rateLimitGroup("/earthdata/download"), "earthdata");

    for (const path of [
      "/celestrak/starlink",
      "/launch-library/recent",
      "/opensky/states",
      "/adsb-lol/military",
      "/adsbdb/aircraft/abc123",
      "/transit/vehicles/mbta",
    ]) {
      assert.equal(rateLimitGroup(path), "live-feeds", `expected live-feeds for ${path}`);
    }

    for (const path of [
      "/cctv/calgary/86.jpg",
      "/cctv/austin/42.jpg",
      "/cctv/ontario/1456",
      "/cctv/nsw/cam.jpeg",
      "/cctv/caltrans/4/cam.jpg",
      "/cctv/catalog/ontario.json",
    ]) {
      assert.equal(rateLimitGroup(path), "cctv", `expected cctv for ${path}`);
    }

    assert.equal(rateLimitGroup("/opm/mars-viking-mdim21/0/0/0.png"), null);
    assert.equal(rateLimitGroup("/pmtiles/latest.pmtiles"), null);
    assert.equal(rateLimitGroup("/oam/meta"), null);
  });

  it("enforces TILES_RATE_LIMITER for live-feeds and cctv before fetching upstream", async () => {
    const keys: string[] = [];
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("ok");
    }) as typeof fetch;

    const env = {
      TILES_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          keys.push(key);
          return { success: false };
        },
      },
    };

    const liveRes = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/opensky/states", {
        headers: {
          origin: "http://localhost:5173",
          "CF-Connecting-IP": "198.51.100.10",
        },
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(liveRes.status, 429);
    assert.equal(liveRes.headers.get("retry-after"), "60");
    assert.equal(liveRes.headers.get("access-control-allow-origin"), "*");

    const cctvRes = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/cctv/calgary/86.jpg", {
        headers: {
          origin: "http://localhost:5173",
          "CF-Connecting-IP": "198.51.100.11",
        },
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(cctvRes.status, 429);
    assert.equal(cctvRes.headers.get("retry-after"), "60");
    assert.deepEqual(keys, ["live-feeds:198.51.100.10", "cctv:198.51.100.11"]);
    assert.equal(fetched, false);
  });
});

describe("discarded upstream body cancellation", () => {
  it("cancels upstream body when PMTiles origin ignores Range and returns 200", async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        cancellableStream(() => {
          cancelled = true;
        }),
        { status: 200 },
      )) as typeof fetch;

    const res = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/pmtiles/20260101.pmtiles", {
        headers: { range: "bytes=0-1023" },
      }),
      {},
      {} as ExecutionContext,
    );
    assert.equal(res.status, 502);
    assert.equal(cancelled, true);
  });

  it("cancels upstream body on non-OK or non-image CCTV responses and non-OK live feeds", async () => {
    const cases: Array<{ path: string; status: number; contentType: string }> = [
      { path: "/cctv/calgary/86.jpg", status: 503, contentType: "text/html" },
      { path: "/cctv/calgary/86.jpg", status: 200, contentType: "text/html" },
      { path: "/cctv/catalog/ontario.json", status: 500, contentType: "text/plain" },
      { path: "/transit/vehicles/mbta", status: 503, contentType: "text/plain" },
      { path: "/firms/viirs/noaa-20", status: 503, contentType: "text/plain" },
    ];

    for (const entry of cases) {
      let cancelled = false;
      globalThis.fetch = (async () =>
        new Response(
          cancellableStream(() => {
            cancelled = true;
          }),
          { status: entry.status, headers: { "content-type": entry.contentType } },
        )) as typeof fetch;

      const res = await tilesWorker.fetch(
        new Request(`https://tiles.geolibre.app${entry.path}`, {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      );
      assert.equal(res.status, 502, `expected 502 for ${entry.path}`);
      assert.equal(cancelled, true, `expected body cancelled for ${entry.path} (${entry.status})`);
    }
  });

  it("cancels redirect response bodies in viewer proxy on follow, block, and missing location", async () => {
    let followedCancelled = false;
    let calls = 0;
    const followFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          cancellableStream(() => {
            followedCancelled = true;
          }),
          { status: 302, headers: { location: "https://geolibre.app/demo/next" } },
        );
      }
      return new Response("ok", { status: 200 });
    };
    const ok = await proxyViewerRequest(
      new Request("https://viewer.geolibre.app/start"),
      followFetch,
    );
    assert.equal(ok.status, 200);
    assert.equal(followedCancelled, true);

    let blockedCancelled = false;
    const blockedFetch: typeof fetch = async () =>
      new Response(
        cancellableStream(() => {
          blockedCancelled = true;
        }),
        { status: 302, headers: { location: "https://evil.example/nope" } },
      );
    const blocked = await proxyViewerRequest(
      new Request("https://viewer.geolibre.app/start"),
      blockedFetch,
    );
    assert.equal(blocked.status, 502);
    assert.equal(blockedCancelled, true);

    let missingLocCancelled = false;
    const missingLocFetch: typeof fetch = async () =>
      new Response(
        cancellableStream(() => {
          missingLocCancelled = true;
        }),
        { status: 302 },
      );
    const missing = await proxyViewerRequest(
      new Request("https://viewer.geolibre.app/start"),
      missingLocFetch,
    );
    assert.equal(missing.status, 502);
    assert.equal(missingLocCancelled, true);
  });
});

describe("Overpass split timeout budget and fallback", () => {
  it("aborts a stalled primary at half the budget and succeeds on the fallback mirror", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const attempted: string[] = [];
    let primaryStarted!: () => void;
    const primaryWaiting = new Promise<void>((resolve) => {
      primaryStarted = resolve;
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      attempted.push(url);
      if (url === OVERPASS_API_UPSTREAM) {
        primaryStarted();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return new Response('{"elements":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const body =
      "data=" + encodeURIComponent(buildOsmDownloadQuery([0, 0, 1, 1], { preset: "roads" }));
    const pending = tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/overpass", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          origin: "https://geolibre.app",
        },
        body,
      }),
      {},
      {} as ExecutionContext,
    );

    await primaryWaiting;
    t.mock.timers.tick(Math.floor(OVERPASS_UPSTREAM_TIMEOUT_MS / 2));

    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("x-overpass-upstream"),
      new URL(OVERPASS_API_FALLBACK_UPSTREAM).host,
    );
    assert.deepEqual(attempted, [OVERPASS_API_UPSTREAM, OVERPASS_API_FALLBACK_UPSTREAM]);
    await res.text();
  });

  it("stops retrying fallback mirrors when the caller disconnects", async () => {
    const attempted: string[] = [];
    const caller = new AbortController();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      attempted.push(String(input));
      caller.abort();
      init?.signal?.throwIfAborted();
      throw new Error("Expected abort propagation");
    }) as typeof fetch;

    const body =
      "data=" + encodeURIComponent(buildOsmDownloadQuery([0, 0, 1, 1], { preset: "roads" }));
    const res = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/overpass", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          origin: "https://geolibre.app",
        },
        body,
        signal: caller.signal,
      }),
      {},
      {} as ExecutionContext,
    );

    assert.equal(res.status, 502);
    assert.deepEqual(attempted, [OVERPASS_API_UPSTREAM]);
  });
});

describe("default upstream fetch timeouts", () => {
  it("attaches a default header timeout in fetchAllowlistedUpstream without cutting off slow body reads", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let started!: () => void;
    const stalledWaiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stalled = fetchAllowlistedUpstream(
      `${ODP_TILE_UPSTREAM}0/0/0.pbf`,
      {},
      (_input, init) => {
        started();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Timed out", "AbortError")),
            { once: true },
          );
        });
      },
    );
    await stalledWaiting;
    t.mock.timers.tick(DEFAULT_TILES_UPSTREAM_TIMEOUT_MS);
    await assert.rejects(() => stalled, /Timed out/);

    let slowSignal: AbortSignal | undefined;
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const slowRes = await fetchAllowlistedUpstream(
      `${ODP_TILE_UPSTREAM}0/0/1.pbf`,
      {},
      async (_input, init) => {
        slowSignal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await bodyGate;
              if (slowSignal?.aborted) {
                controller.error(slowSignal.reason);
                return;
              }
              controller.enqueue(new TextEncoder().encode("slow-stream-ok"));
              controller.close();
            },
          }),
          { status: 200 },
        );
      },
    );
    assert.ok(slowSignal instanceof AbortSignal);
    // Advance past the header timeout after headers already arrived: the body
    // must keep streaming without being aborted.
    t.mock.timers.tick(DEFAULT_TILES_UPSTREAM_TIMEOUT_MS * 2);
    assert.equal(slowSignal.aborted, false);
    releaseBody();
    assert.equal(await slowRes.text(), "slow-stream-ok");
  });

  it("enforces timeout and caller cancellation in viewer proxy", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stalledFetch: typeof fetch = (_input, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Timed out", "AbortError")),
          { once: true },
        );
      });
    };

    const pending = proxyViewerRequest(
      new Request("https://viewer.geolibre.app/index.html"),
      stalledFetch,
    );
    await waiting;
    t.mock.timers.tick(VIEWER_UPSTREAM_TIMEOUT_MS);
    const timedOut = await pending;
    assert.equal(timedOut.status, 502);

    const caller = new AbortController();
    let seenAborted = false;
    const cancelled = await proxyViewerRequest(
      new Request("https://viewer.geolibre.app/index.html", { signal: caller.signal }),
      async (_input, init) => {
        caller.abort();
        seenAborted = init?.signal?.aborted ?? false;
        throw new DOMException("Aborted", "AbortError");
      },
    );
    assert.equal(seenAborted, true);
    assert.equal(cancelled.status, 502);
  });

  it("enforces default timeout in Earthdata download proxy", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const target = "https://data.nsidc.earthdatacloud.nasa.gov/test/granule.h5";
    const pending = handleEarthdataDownload(
      new Request(
        `https://tiles.geolibre.app/earthdata/download?url=${encodeURIComponent(target)}`,
        { headers: { authorization: "Bearer token" } },
      ),
      (_input, init) => {
        started();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Timed out", "AbortError")),
            { once: true },
          );
        });
      },
    );
    await waiting;
    t.mock.timers.tick(EARTHDATA_UPSTREAM_TIMEOUT_MS);
    const res = await pending;
    assert.equal(res.status, 502);
  });
});

describe("tiles singleflight request coalescing", () => {
  it("coalesces concurrent cold live-feed requests into one upstream fetch and one cache write", async () => {
    const store = installMockEdgeCache();
    let fetches = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    globalThis.fetch = (async () => {
      fetches += 1;
      await gate;
      return new Response('{"time":42,"states":[["abc123"]]}', { status: 200 });
    }) as typeof fetch;

    const requests = [1, 2, 3, 4, 5].map((n) =>
      tilesWorker.fetch(
        new Request(`https://tiles.geolibre.app/opensky/states?cb=${n}`, {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        store.ctx,
      ),
    );

    release();
    const responses = await Promise.all(requests);
    await Promise.all(store.waitPromises);

    assert.equal(fetches, 1);
    assert.equal(store.putUrls.length, 1);
    assert.equal(store.putUrls[0], "https://tiles.geolibre.app/opensky/states");
    for (const res of responses) {
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { time: 42, states: [["abc123"]] });
    }
    assert.equal(inFlightCoalesceCount(), 0);
  });

  it("coalesces concurrent cold OPM tiles and CCTV frames cleanly", async () => {
    let opmFetches = 0;
    let cctvFetches = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      await gate;
      if (url.includes("trafficcam.calgary.ca")) {
        cctvFetches += 1;
        return new Response(new Uint8Array([0xff, 0xd8, 0x01, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      opmFetches += 1;
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;

    const opmPending = [1, 2, 3].map(() =>
      tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/opm/mars-viking-mdim21/0/0/0.png"),
        {},
        {} as ExecutionContext,
      ),
    );
    const cctvPending = [1, 2, 3].map(() =>
      tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/cctv/calgary/86.jpg", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      ),
    );

    release();
    const opmResponses = await Promise.all(opmPending);
    const cctvResponses = await Promise.all(cctvPending);

    assert.equal(opmFetches, 1);
    assert.equal(cctvFetches, 1);
    for (const res of opmResponses) {
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([137, 80, 78, 71]));
    }
    for (const res of cctvResponses) {
      assert.deepEqual(
        new Uint8Array(await res.arrayBuffer()),
        new Uint8Array([0xff, 0xd8, 0x01, 0xd9]),
      );
    }
    assert.equal(inFlightCoalesceCount(), 0);
  });

  it("coalesces PMTiles requests per target+Range and deduplicates latest.pmtiles probes", async () => {
    let probeFetches = 0;
    const rangeFetches: string[] = [];
    let releaseProbes!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbes = resolve;
    });
    let releaseRanges!: () => void;
    const rangeGate = new Promise<void>((resolve) => {
      releaseRanges = resolve;
    });

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      if (range === "bytes=0-0") {
        probeFetches += 1;
        await probeGate;
        return new Response(new Uint8Array([0]), { status: 206 });
      }
      rangeFetches.push(range);
      await rangeGate;
      return new Response(`payload:${range}`, {
        status: 206,
        headers: { "content-range": `${range}/10000` },
      });
    }) as typeof fetch;

    const batch = [
      tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/pmtiles/latest.pmtiles", {
          headers: { range: "bytes=0-15" },
        }),
        {},
        {} as ExecutionContext,
      ),
      tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/pmtiles/latest.pmtiles", {
          headers: { range: "bytes=0-15" },
        }),
        {},
        {} as ExecutionContext,
      ),
      tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/pmtiles/latest.pmtiles", {
          headers: { range: "bytes=16-31" },
        }),
        {},
        {} as ExecutionContext,
      ),
    ];

    releaseProbes();
    releaseRanges();
    const [r1, r2, r3] = await Promise.all(batch);

    assert.equal(probeFetches, 1);
    assert.deepEqual(rangeFetches.sort(), ["bytes=0-15", "bytes=16-31"]);
    assert.equal(await r1.text(), "payload:bytes=0-15");
    assert.equal(await r2.text(), "payload:bytes=0-15");
    assert.equal(await r3.text(), "payload:bytes=16-31");
    assert.equal(inFlightCoalesceCount(), 0);
  });

  it("does not leave sticky failures after an upstream error", async () => {
    let attempt = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    globalThis.fetch = (async () => {
      attempt += 1;
      if (attempt === 1) {
        await firstGate;
        throw new TypeError("transient upstream failure");
      }
      return new Response('{"time":99,"states":[]}', { status: 200 });
    }) as typeof fetch;

    const wave1 = [1, 2, 3].map(() =>
      tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/opensky/states", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      ),
    );
    releaseFirst();
    const failed = await Promise.all(wave1);
    assert.equal(attempt, 1);
    for (const res of failed) {
      assert.equal(res.status, 502);
    }
    assert.equal(inFlightCoalesceCount(), 0);

    const recovered = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/opensky/states", {
        headers: { origin: "http://localhost:5173" },
      }),
      {},
      {} as ExecutionContext,
    );
    assert.equal(attempt, 2);
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { time: 99, states: [] });
    assert.equal(inFlightCoalesceCount(), 0);
  });

  it("bypasses buffering cleanly when a streamed response exceeds maxBytes and handles null-body statuses", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const largePayload = "0123456789abcdefghijklmnopqrstuvwxyzABCD";

    const producer = async () => {
      calls += 1;
      if (calls === 1) await gate;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const bytes = new TextEncoder().encode(largePayload);
            controller.enqueue(bytes.subarray(0, 10));
            controller.enqueue(bytes.subarray(10, 25));
            controller.enqueue(bytes.subarray(25));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    };

    const p1 = coalesceStreamedResponse("test:oversized", producer, { maxBytes: 16 });
    const p2 = coalesceStreamedResponse("test:oversized", producer, { maxBytes: 16 });
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(await r1.text(), largePayload);
    assert.equal(await r2.text(), largePayload);
    assert.equal(calls, 2);
    assert.equal(inFlightCoalesceCount(), 0);

    const notModified = await coalesceStreamedResponse(
      "test:304",
      async () => new Response(null, { status: 304, headers: { etag: '"v1"' } }),
    );
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("etag"), '"v1"');
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(inFlightCoalesceBytes(), 0);
  });

  it("enforces an isolate-wide aggregate buffer byte budget and releases reservations on settle and error", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let secondCalls = 0;

    // First distinct key reserves 20 bytes out of a 24-byte isolate budget.
    const first = coalesceStreamedResponse(
      "test:budget-1",
      async () => {
        await firstGate;
        return new Response("01234567890123456789", { status: 200 });
      },
      { maxBytes: 24, estimatedBytes: 20, budgetBytes: 24 },
    );
    assert.equal(inFlightCoalesceBytes(), 20);

    // Second distinct key asks for 10 bytes, which would exceed the 24-byte
    // aggregate budget, so both concurrent callers bypass buffering cleanly.
    const secondProducer = async () => {
      secondCalls += 1;
      return new Response("abcdefghij", { status: 200 });
    };
    const [s1, s2] = await Promise.all([
      coalesceStreamedResponse("test:budget-2", secondProducer, {
        maxBytes: 24,
        estimatedBytes: 10,
        budgetBytes: 24,
      }),
      coalesceStreamedResponse("test:budget-2", secondProducer, {
        maxBytes: 24,
        estimatedBytes: 10,
        budgetBytes: 24,
      }),
    ]);
    assert.equal(secondCalls, 2);
    assert.equal(await s1.text(), "abcdefghij");
    assert.equal(await s2.text(), "abcdefghij");
    assert.equal(inFlightCoalesceBytes(), 20);

    releaseFirst();
    const firstRes = await first;
    assert.equal(await firstRes.text(), "01234567890123456789");
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(inFlightCoalesceBytes(), 0);

    // Verify reservation is also released when a producer rejects.
    await assert.rejects(
      () =>
        coalesceStreamedResponse(
          "test:budget-error",
          async () => {
            throw new Error("boom");
          },
          { maxBytes: 24, estimatedBytes: 16, budgetBytes: 24 },
        ),
      /boom/,
    );
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(inFlightCoalesceBytes(), 0);
  });

  it("clears in-flight entries when a non-async producer throws synchronously", async () => {
    let calls = 0;
    const syncThrow = () => {
      calls += 1;
      if (calls === 1) throw new Error("sync boom");
      return Promise.resolve("ok");
    };
    await assert.rejects(() => coalesce("test:sync-throw", syncThrow), /sync boom/);
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(await coalesce("test:sync-throw", syncThrow), "ok");
    assert.equal(inFlightCoalesceCount(), 0);

    let streamedCalls = 0;
    const syncStreamThrow = () => {
      streamedCalls += 1;
      if (streamedCalls === 1) throw new Error("sync stream boom");
      return Promise.resolve(new Response("recovered", { status: 200 }));
    };
    await assert.rejects(
      () => coalesceStreamedResponse("test:sync-stream-throw", syncStreamThrow),
      /sync stream boom/,
    );
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(inFlightCoalesceBytes(), 0);
    const recovered = await coalesceStreamedResponse("test:sync-stream-throw", syncStreamThrow);
    assert.equal(await recovered.text(), "recovered");
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(inFlightCoalesceBytes(), 0);
  });

  it("enforces a body-read deadline on buffered coalesced routes without aborting bypassed streams", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let startedReading!: () => void;
    const reading = new Promise<void>((resolve) => {
      startedReading = resolve;
    });

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<rss>"));
          },
          pull(controller) {
            startedReading();
            signal?.addEventListener("abort", () => controller.error(signal.reason), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    }) as typeof fetch;

    const pendingA = tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/source-coop/feed", {
        headers: { origin: "http://localhost:5173" },
      }),
      {},
      {} as ExecutionContext,
    );
    const pendingB = tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/source-coop/feed", {
        headers: { origin: "http://localhost:5173" },
      }),
      {},
      {} as ExecutionContext,
    );
    await reading;
    t.mock.timers.tick(DEFAULT_COALESCE_BODY_TIMEOUT_MS);

    const [resA, resB] = await Promise.all([pendingA, pendingB]);
    assert.equal(resA.status, 502);
    assert.equal(resB.status, 502);
    assert.equal(inFlightCoalesceCount(), 0);
    assert.equal(inFlightCoalesceBytes(), 0);

    // Buffered live-feeds routes also enforce their own 30s body read deadline.
    let liveReadingStarted!: () => void;
    const liveReading = new Promise<void>((resolve) => {
      liveReadingStarted = resolve;
    });
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            liveReadingStarted();
            signal?.addEventListener("abort", () => controller.error(signal.reason), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const livePending = tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/opensky/states", {
        headers: { origin: "http://localhost:5173" },
      }),
      {},
      {} as ExecutionContext,
    );
    await liveReading;
    t.mock.timers.tick(DEFAULT_COALESCE_BODY_TIMEOUT_MS);
    assert.equal((await livePending).status, 502);
    assert.equal(inFlightCoalesceCount(), 0);
  });

  it("keeps retained bypass prefix bytes charged across multiple slow consumers until drained or cancelled", async () => {
    const encoder = new TextEncoder();
    const makeOversizedStream = () => {
      let step = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            step += 1;
            if (step === 1) controller.enqueue(encoder.encode("1234567890"));
            else if (step === 2) controller.enqueue(encoder.encode("abcdefghij"));
            else if (step === 3) controller.enqueue(encoder.encode("TAIL"));
            else controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    };

    // First oversized response reads 20 bytes (> maxBytes 16) before bypassing;
    // those 20 retained prefix bytes stay charged while the consumer has not read them.
    const slow1 = await coalesceStreamedResponse(
      "test:prefix-1",
      async () => makeOversizedStream(),
      { maxBytes: 16, budgetBytes: 24 },
    );
    assert.equal(inFlightCoalesceBytes(), 20);

    // While slow1 holds 20/24 bytes, a concurrent 10-byte key cannot fit in the
    // remaining 4-byte budget and bypasses coalescing cleanly.
    let secondCalls = 0;
    const secondProducer = async () => {
      secondCalls += 1;
      return new Response("0123456789", { status: 200 });
    };
    const [b1, b2] = await Promise.all([
      coalesceStreamedResponse("test:prefix-2", secondProducer, {
        maxBytes: 16,
        estimatedBytes: 10,
        budgetBytes: 24,
      }),
      coalesceStreamedResponse("test:prefix-2", secondProducer, {
        maxBytes: 16,
        estimatedBytes: 10,
        budgetBytes: 24,
      }),
    ]);
    assert.equal(secondCalls, 2);
    assert.equal(await b1.text(), "0123456789");
    assert.equal(await b2.text(), "0123456789");
    assert.equal(inFlightCoalesceBytes(), 20);

    // Draining slow1 incrementally releases all 20 retained prefix bytes.
    assert.equal(await slow1.text(), "1234567890abcdefghijTAIL");
    assert.equal(inFlightCoalesceBytes(), 0);

    // Cancelling an unread bypass prefix stream also immediately releases its bytes.
    const slowCancelled = await coalesceStreamedResponse(
      "test:prefix-cancel",
      async () => makeOversizedStream(),
      { maxBytes: 16, budgetBytes: 24 },
    );
    assert.equal(inFlightCoalesceBytes(), 20);
    await slowCancelled.body?.cancel();
    assert.equal(inFlightCoalesceBytes(), 0);
    assert.equal(inFlightCoalesceCount(), 0);
  });

  it("enables enable_request_signal in tiles, viewer, and ai-proxy wrangler configs", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const tilesWrangler = readFileSync(path.join(repoRoot, "workers/tiles/wrangler.toml"), "utf8");
    const viewerWrangler = readFileSync(
      path.join(repoRoot, "workers/viewer/wrangler.toml"),
      "utf8",
    );
    const aiProxyWrangler = JSON.parse(
      readFileSync(path.join(repoRoot, "workers/ai-proxy/wrangler.jsonc"), "utf8"),
    ) as { compatibility_flags?: string[] };

    assert.match(tilesWrangler, /enable_request_signal/);
    assert.match(viewerWrangler, /enable_request_signal/);
    assert.ok(aiProxyWrangler.compatibility_flags?.includes("enable_request_signal"));
  });

  it("switches POST to GET and drops body/content-type across 303/302 redirects", async () => {
    const seen: {
      url: string;
      method?: string;
      body?: BodyInit | null;
      contentType?: string | null;
    }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seen.push({
        url,
        method: init?.method,
        body: init?.body,
        contentType: headers.get("content-type"),
      });
      if (seen.length === 1) {
        return new Response(null, {
          status: 303,
          headers: { location: OVERPASS_API_FALLBACK_UPSTREAM },
        });
      }
      return new Response('{"elements":[]}', { status: 200 });
    };

    const res = await fetchAllowlistedUpstream(
      OVERPASS_API_UPSTREAM,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "data=test",
      },
      mockFetch,
    );
    assert.equal(res.status, 200);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[1].method, "GET");
    assert.equal(seen[1].body, undefined);
    assert.equal(seen[1].contentType, null);
  });

  it("charges coalesceSnapshot reads against the isolate budget and releases reservations", async () => {
    let observedInFlight = 0;
    const res = await coalesceSnapshot(
      "test:snap-budget",
      async (budget) => {
        const body = await budget.readResponseBytes(new Response("0123456789"), 64);
        observedInFlight = inFlightCoalesceBytes();
        return responseSnapshot(body, 200, {});
      },
      { budgetBytes: 64 },
    );
    assert.equal(observedInFlight, 10);
    assert.equal(await res.text(), "0123456789");
    assert.equal(inFlightCoalesceBytes(), 0);

    // Exhaust the budget so a concurrent snapshot read cancels the stream and returns null.
    assert.equal(tryReserveInFlightBytes(60, 64), true);
    let cancelled = false;
    try {
      const blocked = await coalesceSnapshot(
        "test:snap-budget-full",
        async (budget) => {
          const upstream = new Response(
            cancellableStream(() => {
              cancelled = true;
            }, new TextEncoder().encode("0123456789")),
            { status: 200 },
          );
          const body = await budget.readResponseBytes(upstream, 64);
          return responseSnapshot(body ? "ok" : "full", body ? 200 : 502, {});
        },
        { budgetBytes: 64 },
      );
      assert.equal(blocked.status, 502);
      assert.equal(cancelled, true);
      assert.equal(inFlightCoalesceBytes(), 60);
    } finally {
      releaseInFlightBytes(60);
    }
    assert.equal(inFlightCoalesceBytes(), 0);
  });

  it("avoids copying single-chunk bodies in readResponseBytesWithLimit", async () => {
    const chunk = new Uint8Array([1, 2, 3, 4]);
    const res = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      }),
    );
    const body = await readResponseBytesWithLimit(res, 1024);
    assert.equal(body, chunk);
  });

  it("streams large FIRMS CSVs after validating only the header without buffering past the coalesce cap and still caches via waitUntil", async () => {
    const store = installMockEdgeCache();
    const header = "latitude,longitude,bright_ti4\n";
    const row = "37.77,-122.41,310.5\n".repeat(4000); // ~80 KB per chunk
    const totalChunks = 110; // ~8.8 MB (> 8 MiB FIRMS_COALESCE_MAX_BYTES)
    const encoder = new TextEncoder();
    let fetches = 0;

    globalThis.fetch = (async () => {
      fetches += 1;
      let sentChunks = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sentChunks === 0) {
              sentChunks += 1;
              controller.enqueue(encoder.encode(header));
              return;
            }
            if (sentChunks <= totalChunks) {
              sentChunks += 1;
              controller.enqueue(encoder.encode(row));
              return;
            }
            controller.close();
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const response = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/firms/viirs/noaa-20?cb=1", {
        headers: { origin: "http://localhost:5173" },
      }),
      {},
      store.ctx,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
    const [text] = await Promise.all([response.text(), Promise.all(store.waitPromises)]);
    assert.ok(text.startsWith(header));
    assert.equal(text.length, header.length + row.length * totalChunks);
    assert.equal(fetches, 1);
    assert.deepEqual(store.putUrls, ["https://tiles.geolibre.app/firms/viirs/noaa-20"]);
    assert.equal(inFlightCoalesceBytes(), 0);
    assert.equal(inFlightCoalesceCount(), 0);

    // Subsequent request hits the edge cache populated from the bypassed stream.
    const cachedRes = await tilesWorker.fetch(
      new Request("https://tiles.geolibre.app/firms/viirs/noaa-20?cb=2", {
        headers: { origin: "http://localhost:5173" },
      }),
      {},
      store.ctx,
    );
    assert.equal(cachedRes.status, 200);
    assert.equal(fetches, 1);
    assert.equal((await cachedRes.text()).length, text.length);
  });

  it("enforces a deadline on stalled FIRMS header probes and bypassed streams when budget is full", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // Fill the isolate buffer budget so coalesceStreamedResponse takes the
    // upfront bypass path (calling producer(undefined)).
    assert.equal(tryReserveInFlightBytes(MAX_IN_FLIGHT_BUFFER_BYTES), true);
    try {
      // 1. Stalled header-probe read returns 502 at FIRMS_STREAM_TIMEOUT_MS.
      let probeStarted!: () => void;
      const probeReading = new Promise<void>((resolve) => {
        probeStarted = resolve;
      });
      let probeCancelled = false;
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                probeStarted();
                return new Promise(() => {});
              },
              cancel() {
                probeCancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200 },
        )) as typeof fetch;

      const probePending = tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/firms/viirs/noaa-20", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      );
      await probeReading;
      t.mock.timers.tick(FIRMS_STREAM_TIMEOUT_MS);
      const probeRes = await probePending;
      assert.equal(probeRes.status, 502);
      assert.equal(probeCancelled, true);

      // 2. Stalled mid-body stream after valid CSV header errors cleanly at FIRMS_STREAM_TIMEOUT_MS.
      let bodyStalled!: () => void;
      const bodyWaiting = new Promise<void>((resolve) => {
        bodyStalled = resolve;
      });
      let bodyCancelled = false;
      let chunkIndex = 0;
      const validHead = new TextEncoder().encode("latitude,longitude,frp\n" + "1,2,3\n".repeat(60));
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (chunkIndex === 0) {
                  chunkIndex += 1;
                  controller.enqueue(validHead);
                  return;
                }
                bodyStalled();
                return new Promise(() => {});
              },
              cancel() {
                bodyCancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200 },
        )) as typeof fetch;

      const streamRes = await tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/firms/viirs/noaa-21", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      );
      assert.equal(streamRes.status, 200);
      const readAll = streamRes.text();
      await bodyWaiting;
      t.mock.timers.tick(FIRMS_STREAM_TIMEOUT_MS);
      await assert.rejects(() => readAll, /FIRMS feed timed out/i);
      assert.equal(bodyCancelled, true);

      // 3. Slow FIRMS stream delivering chunks spaced under FIRMS_STREAM_TIMEOUT_MS
      // resets the per-chunk idle timeout and completes cleanly past one full window.
      let releaseChunk2!: () => void;
      const chunk2Gate = new Promise<void>((resolve) => {
        releaseChunk2 = resolve;
      });
      let releaseChunk3!: () => void;
      const chunk3Gate = new Promise<void>((resolve) => {
        releaseChunk3 = resolve;
      });
      let waitingForChunk2!: () => void;
      const chunk2Waiting = new Promise<void>((resolve) => {
        waitingForChunk2 = resolve;
      });
      let waitingForChunk3!: () => void;
      const chunk3Waiting = new Promise<void>((resolve) => {
        waitingForChunk3 = resolve;
      });
      let slowStep = 0;
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                slowStep += 1;
                if (slowStep === 1) {
                  controller.enqueue(validHead);
                  return;
                }
                if (slowStep === 2) {
                  waitingForChunk2();
                  await chunk2Gate;
                  controller.enqueue(new TextEncoder().encode("4,5,6\n"));
                  return;
                }
                if (slowStep === 3) {
                  waitingForChunk3();
                  await chunk3Gate;
                  controller.enqueue(new TextEncoder().encode("7,8,9\n"));
                  return;
                }
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200 },
        )) as typeof fetch;

      const slowRes = await tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/firms/viirs/noaa-20", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      );
      assert.equal(slowRes.status, 200);
      const slowTextP = slowRes.text();
      await chunk2Waiting;
      t.mock.timers.tick(Math.floor(FIRMS_STREAM_TIMEOUT_MS * 0.6));
      releaseChunk2();
      await chunk3Waiting;
      // Elapsed time is now 1.2x FIRMS_STREAM_TIMEOUT_MS, but each chunk arrived
      // within the per-chunk idle timeout so streaming must keep going.
      t.mock.timers.tick(Math.floor(FIRMS_STREAM_TIMEOUT_MS * 0.6));
      releaseChunk3();
      const slowText = await slowTextP;
      assert.ok(slowText.endsWith("4,5,6\n7,8,9\n"));

      // 3b. A downstream consumer pausing longer than FIRMS_STREAM_TIMEOUT_MS
      // between reads is not aborted because the timer only guards upstream reads.
      let pausedStep = 0;
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pausedStep += 1;
                if (pausedStep === 1) {
                  controller.enqueue(validHead);
                } else if (pausedStep === 2) {
                  controller.enqueue(new TextEncoder().encode("11,12,13\n"));
                } else {
                  controller.close();
                }
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200 },
        )) as typeof fetch;

      const pausedRes = await tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/firms/viirs/noaa-20", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        {} as ExecutionContext,
      );
      assert.equal(pausedRes.status, 200);
      const pausedReader = pausedRes.body!.getReader();
      const firstRead = await pausedReader.read();
      assert.equal(firstRead.done, false);
      // Pause consumer for >1x FIRMS_STREAM_TIMEOUT_MS before pulling next chunk.
      t.mock.timers.tick(FIRMS_STREAM_TIMEOUT_MS + 5_000);
      const secondRead = await pausedReader.read();
      assert.equal(secondRead.done, false);
      assert.equal(new TextDecoder().decode(secondRead.value), "11,12,13\n");
      const finalRead = await pausedReader.read();
      assert.equal(finalRead.done, true);

      // 4. Successful FIRMS bypass when isolate budget is full streams cleanly
      // and skips cache.put so no tee buffer is allocated under memory pressure.
      const store = installMockEdgeCache();
      globalThis.fetch = (async () =>
        new Response("latitude,longitude,frp\n10,20,30\n", { status: 200 })) as typeof fetch;
      const budgetBypassRes = await tilesWorker.fetch(
        new Request("https://tiles.geolibre.app/firms/viirs/suomi-npp", {
          headers: { origin: "http://localhost:5173" },
        }),
        {},
        store.ctx,
      );
      assert.equal(budgetBypassRes.status, 200);
      assert.equal(await budgetBypassRes.text(), "latitude,longitude,frp\n10,20,30\n");
      await Promise.all(store.waitPromises);
      assert.deepEqual(store.putUrls, []);
    } finally {
      t.mock.timers.reset();
      releaseInFlightBytes(MAX_IN_FLIGHT_BUFFER_BYTES);
    }
    assert.equal(inFlightCoalesceBytes(), 0);
  });

  it("reports budget-full when both maxBytes and budgetBytes are crossed simultaneously", async () => {
    const reasons: string[] = [];
    // Chunk of 30 bytes exceeds both maxBytes (16) and budgetBytes (24).
    const res = await coalesceStreamedResponse(
      "test:both-limits",
      async () => new Response("012345678901234567890123456789", { status: 200 }),
      {
        maxBytes: 16,
        budgetBytes: 24,
        onBypass: (_response, reason) => {
          reasons.push(reason);
        },
      },
    );
    assert.equal(await res.text(), "012345678901234567890123456789");
    assert.deepEqual(reasons, ["budget-full"]);
    assert.equal(inFlightCoalesceBytes(), 0);
  });
});

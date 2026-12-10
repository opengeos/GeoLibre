import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { handler as aiProxyWorker } from "../workers/ai-proxy/src/index";

Object.assign(crypto.subtle, {
  timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) =>
    timingSafeEqual(Buffer.from(a), Buffer.from(b)),
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createEnv() {
  return {
    ALLOWED_ORIGINS: "https://geolibre.app",
    ALLOWED_MODELS: "openai/gpt-5",
    DEFAULT_MODEL: "openai/gpt-5",
    GEOLIBRE_AI_PROXY_TOKEN: "test-instance-token",
    CLOUDFLARE_ACCOUNT_ID: "test-account",
    AI_GATEWAY_ID: "test-gateway",
    CF_AI_GATEWAY_TOKEN: "cf-gateway-token",
    MAX_BODY_BYTES: "1048576",
    MAX_OUTPUT_TOKENS: "4096",
    TAVILY_API_KEY: "tavily-key",
    JEV_API_KEY: "jev-key",
    SEARCH_MESSAGES_URL: "https://messages.example.test",
    SEARCH_MESSAGES_API_KEY: "messages-key",
    AI_RATE_LIMITER: { limit: async () => ({ success: true }) },
  } as unknown as Parameters<typeof aiProxyWorker.fetch>[1];
}

function makeRequest(path: string, body: unknown, signal?: AbortSignal): Request {
  return new Request(`https://ai.geolibre.test${path}`, {
    method: "POST",
    headers: {
      Origin: "https://geolibre.app",
      "X-GeoLibre-Instance-Token": "test-instance-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
}

describe("AI proxy request.signal cancellation on metered routes", () => {
  const routes: Array<{ name: string; path: string; body: unknown }> = [
    {
      name: "chat completions",
      path: "/v1/chat/completions",
      body: { messages: [{ role: "user", content: "hello" }] },
    },
    {
      name: "tavily search",
      path: "/tavily",
      body: { query: "wildfire impacts" },
    },
    {
      name: "systemone fast path",
      path: "/systemone",
      body: { state: { prompt: "zoom to Austin" }, questions: { nav: "navigation?" } },
    },
    {
      name: "messages search",
      path: "/search",
      body: { query: "flood extent" },
    },
  ];

  for (const route of routes) {
    it(`propagates client disconnect to upstream fetch on ${route.name} (${route.path})`, async () => {
      const caller = new AbortController();
      let upstreamSignalAborted = false;

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        assert.ok(signal instanceof AbortSignal, `expected AbortSignal on ${route.path}`);
        assert.equal(signal.aborted, false);
        caller.abort();
        upstreamSignalAborted = signal.aborted;
        signal.throwIfAborted();
        throw new Error("Expected upstream fetch signal to abort");
      }) as typeof fetch;

      const response = await aiProxyWorker.fetch(
        makeRequest(route.path, route.body, caller.signal),
        createEnv(),
      );

      assert.equal(upstreamSignalAborted, true);
      assert.equal(response.status, 499);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://geolibre.app");
    });
  }

  it("cancels upstream body read on /search when client disconnects mid-response", async () => {
    const caller = new AbortController();
    let started!: () => void;
    const bodyReading = new Promise<void>((resolve) => {
      started = resolve;
    });

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            started();
            signal?.addEventListener("abort", () => controller.error(signal.reason), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const pending = aiProxyWorker.fetch(
      makeRequest("/search", { query: "earthquake" }, caller.signal),
      createEnv(),
    );
    await bodyReading;
    caller.abort();
    const response = await pending;
    assert.equal(response.status, 499);
  });

  it("cancels discarded upstream error body on /search", async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 500, headers: { "Content-Type": "text/plain" } },
      )) as typeof fetch;

    const response = await aiProxyWorker.fetch(
      makeRequest("/search", { query: "earthquake" }),
      createEnv(),
    );
    assert.equal(response.status, 502);
    assert.equal(cancelled, true);
  });

  it("still returns 504 on upstream timeout when client stays connected", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Timed out", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;

    const pending = aiProxyWorker.fetch(
      makeRequest("/systemone", { state: { prompt: "hi" }, questions: { q: "yes?" } }),
      createEnv(),
    );
    await waiting;
    t.mock.timers.tick(10_000);

    const response = await pending;
    assert.equal(response.status, 504);
    assert.match(await response.text(), /timed out/i);
  });

  it("sends redirect: manual and rejects upstream 302 redirects with 502", async () => {
    let seenRedirect: RequestInit["redirect"] | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirect = init?.redirect;
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      });
    }) as typeof fetch;

    const response = await aiProxyWorker.fetch(
      makeRequest("/tavily", { query: "wildfire impacts" }),
      createEnv(),
    );
    assert.equal(seenRedirect, "manual");
    assert.equal(response.status, 502);
  });

  it("requires application/json Content-Type on POST routes and allows charset parameters", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    for (const route of routes) {
      const missingType = new Request(`https://ai.geolibre.test${route.path}`, {
        method: "POST",
        headers: {
          Origin: "https://geolibre.app",
          "X-GeoLibre-Instance-Token": "test-instance-token",
        },
        body: new TextEncoder().encode(JSON.stringify(route.body)),
      });
      assert.equal(
        missingType.headers.get("Content-Type"),
        null,
        `expected omitted Content-Type on ${route.path}`,
      );
      const resMissing = await aiProxyWorker.fetch(missingType, createEnv());
      assert.equal(resMissing.status, 415, `expected 415 without Content-Type on ${route.path}`);
      assert.equal(resMissing.headers.get("Access-Control-Allow-Origin"), "https://geolibre.app");

      const wrongType = new Request(`https://ai.geolibre.test${route.path}`, {
        method: "POST",
        headers: {
          Origin: "https://geolibre.app",
          "X-GeoLibre-Instance-Token": "test-instance-token",
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: JSON.stringify(route.body),
      });
      const resWrong = await aiProxyWorker.fetch(wrongType, createEnv());
      assert.equal(resWrong.status, 415, `expected 415 for text/plain on ${route.path}`);

      const withCharset = new Request(`https://ai.geolibre.test${route.path}`, {
        method: "POST",
        headers: {
          Origin: "https://geolibre.app",
          "X-GeoLibre-Instance-Token": "test-instance-token",
          "Content-Type": "Application/JSON; charset=utf-8",
        },
        body: JSON.stringify(route.body),
      });
      const resOk = await aiProxyWorker.fetch(withCharset, createEnv());
      assert.equal(resOk.status, 200, `expected 200 for JSON with charset on ${route.path}`);
    }
  });
});

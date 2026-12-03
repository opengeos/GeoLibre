import { act, render, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { createElement } from "react";
import { test } from "node:test";
import type { FunctionTool } from "@strands-agents/sdk";
const { useRuntimeEnvironmentVariables } =
  await import("../apps/geolibre-desktop/src/hooks/useRuntimeEnvironmentVariables");
const { createHostAssistantTools } =
  await import("../apps/geolibre-desktop/src/lib/assistant/tools");
const { webSearch } = await import("../apps/geolibre-desktop/src/lib/assistant/web-search");
function Runtime() {
  useRuntimeEnvironmentVariables();
  return null;
}
function configure(provider: string, key?: string) {
  const state = useAppStore.getState();
  useAppStore.setState({
    preferences: {
      ...state.preferences,
      environmentVariables: [
        { key: "GEOLIBRE_WEB_SEARCH_PROVIDER", value: provider, enabled: true, secret: false },
        ...(key ? [{ key: "SPECSTREAM_API_KEY", value: key, enabled: true, secret: true }] : []),
      ],
    },
  });
}
const search = () =>
  (
    createHostAssistantTools({ getMapController: () => null }).find(
      (tool) => tool.name === "web_search",
    ) as FunctionTool
  ).invoke({ query: "Landsat mission" });

test("saved Settings selection sends a fast SpecStream search and reads the data envelope", async () => {
  configure("specstream", "test-key");
  const mounted = render(createElement(Runtime));
  const calls: { url: URL; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
    return Response.json({
      data: {
        request_id: "req_1",
        query: "Landsat mission",
        sources: [
          {
            url: "https://example.org/landsat",
            title: "Landsat",
            snippet: "Earth observation since 1972.",
            published: "2026-11-30",
          },
          { url: null, title: "No URL", snippet: "Skipped" },
          { url: "https://example.org/hl", title: null, snippet: "", highlights: ["One.", "Two."] },
        ],
      },
    });
  };
  try {
    assert.deepEqual(await search(), {
      provider: "specstream",
      answer: null,
      results: [
        {
          title: "Landsat",
          url: "https://example.org/landsat",
          snippet: "Earth observation since 1972.",
          published: "2026-11-30",
        },
        { title: "https://example.org/hl", url: "https://example.org/hl", snippet: "One. Two." },
      ],
    });
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url.origin + url.pathname, "https://api.specstream.ai/v1/web-search");
    assert.equal(url.searchParams.get("q"), "Landsat mission");
    assert.equal(url.searchParams.get("speed"), "fast");
    assert.equal(url.searchParams.get("num"), "6");
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-key");
  } finally {
    mounted.unmount();
    Object.assign(window, { __GEOLIBRE_RUNTIME_ENV__: undefined });
  }
});

test("SpecStream errors are reported with the API message and do not fall back", async () => {
  configure("specstream", "bad-key");
  const mounted = render(createElement(Runtime));
  const calls: string[] = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return Response.json(
      { error: { code: "unauthorized", message: "Invalid API key." } },
      { status: 401 },
    );
  };
  try {
    const failed = (await search()) as { error: string; detail: string; results: unknown[] };
    assert.match(failed.error, /unavailable/);
    assert.equal(failed.detail, "SpecStream 401: Invalid API key.");
    assert.deepEqual(failed.results, []);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^https:\/\/api\.specstream\.ai\//);

    calls.length = 0;
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return new Response("bad gateway", { status: 502, statusText: "Bad Gateway" });
    };
    await assert.rejects(
      webSearch("Landsat", { GEOLIBRE_WEB_SEARCH_PROVIDER: "specstream", SPECSTREAM_API_KEY: "k" }),
      { message: "SpecStream 502 Bad Gateway" },
    );
    assert.equal(calls.length, 1);
  } finally {
    mounted.unmount();
    Object.assign(window, { __GEOLIBRE_RUNTIME_ENV__: undefined });
  }
});

test("missing key fails without a request; an unselected key keeps the existing order", async () => {
  const calls: string[] = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return Response.json({ results: [] });
  };
  await assert.rejects(webSearch("Landsat", { GEOLIBRE_WEB_SEARCH_PROVIDER: "specstream" }), {
    message: "SpecStream search requires SPECSTREAM_API_KEY.",
  });
  await assert.rejects(
    webSearch("Landsat", { GEOLIBRE_WEB_SEARCH_PROVIDER: " specstream ", SPECSTREAM_API_KEY: " " }),
    /requires SPECSTREAM_API_KEY/,
  );
  assert.deepEqual(calls, []);

  assert.equal((await webSearch("Landsat", { SPECSTREAM_API_KEY: "k" })).provider, "duckduckgo");
  assert.match(calls[0], /^https:\/\/api\.duckduckgo\.com\//);
  calls.length = 0;
  const both = { SPECSTREAM_API_KEY: "k", TAVILY_API_KEY: "t" };
  assert.equal((await webSearch("Landsat", both)).provider, "tavily");
  assert.deepEqual(calls, ["https://api.tavily.com/search"]);

  // Turning the selection off in Settings restores the keyless default.
  configure("specstream", "test-key");
  const mounted = render(createElement(Runtime));
  try {
    calls.length = 0;
    act(() => configure("", "test-key"));
    assert.equal(((await search()) as { provider: string }).provider, "duckduckgo");
    assert.match(calls[0], /^https:\/\/api\.duckduckgo\.com\//);
  } finally {
    mounted.unmount();
    Object.assign(window, { __GEOLIBRE_RUNTIME_ENV__: undefined });
  }
});

test("empty or malformed SpecStream payloads return no results", async () => {
  const env = { GEOLIBRE_WEB_SEARCH_PROVIDER: "specstream", SPECSTREAM_API_KEY: "k" };
  for (const payload of [
    {},
    { data: {} },
    { data: { sources: null } },
    { data: { sources: [{}, null, { url: 42 }] } },
    { data: { sources: "x" } },
  ]) {
    globalThis.fetch = async () => Response.json(payload);
    assert.deepEqual(await webSearch("Landsat", env), { provider: "specstream", results: [] });
  }
});

test("SpecStream search stops when cancelled on older WebViews", async () => {
  const original = { any: AbortSignal.any, timeout: AbortSignal.timeout };
  try {
    Object.assign(AbortSignal, { any: undefined, timeout: undefined });
    const env = { GEOLIBRE_WEB_SEARCH_PROVIDER: "specstream", SPECSTREAM_API_KEY: "k" };
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    globalThis.fetch = async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      started.resolve(signal);
      return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    };
    const pending = webSearch("Landsat", env, controller.signal);
    const active = await started.promise;
    assert.equal(active.aborted, false);
    controller.abort();
    assert.equal(active.aborted, true);
    await assert.rejects(pending, { name: "AbortError" });
  } finally {
    Object.assign(AbortSignal, original);
  }
});

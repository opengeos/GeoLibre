import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { geocodeForward, resolveGeocoderConfig, setGeocodingFetch } from "@geolibre/core";
import { installNativeGeocodingFetch } from "../apps/geolibre-desktop/src/lib/geocoding-fetch";

type ClientConfig = { url: string; headers: [string, string][]; maxRedirections?: number };

/** Stand in for the Rust side of `@tauri-apps/plugin-http`, answering with `status`. */
function mockNativeHttp(status: number, body: unknown): ClientConfig[] {
  const requests: ClientConfig[] = [];
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  let bodyRead = false;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (
        command: string,
        _args: unknown,
        options?: { headers: { "client-config": string } },
      ) => {
        if (command === "plugin:http|fetch") {
          requests.push(JSON.parse(decodeURIComponent(options!.headers["client-config"])));
          return 1;
        }
        if (command === "plugin:http|fetch_send") {
          return { status, statusText: "", url: requests.at(-1)!.url, headers: [], rid: 2 };
        }
        if (command === "plugin:http|fetch_read_body") {
          // Each chunk ends with a flag byte: 0 for data, 1 for end of stream.
          if (bodyRead) return [1];
          bodyRead = true;
          return [...bytes, 0];
        }
        return undefined;
      },
    },
  };
  return requests;
}

describe("installNativeGeocodingFetch", () => {
  const globals = globalThis as { window?: unknown };
  let previous: unknown;

  beforeEach(() => {
    previous = globals.window;
  });

  afterEach(() => {
    setGeocodingFetch(null);
    globals.window = previous;
  });

  const mapricot = resolveGeocoderConfig({
    providerId: "mapricot",
    apiKeys: { mapricot: "mapricot_sk_example" },
  });

  it("refuses a redirect on a request that carries a key", async () => {
    const requests = mockNativeHttp(302, {});
    await installNativeGeocodingFetch();
    await assert.rejects(geocodeForward("Portland", { config: mapricot }), /Redirect refused/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].maxRedirections, 0);
  });

  it("sends the key as a header and returns the results", async () => {
    const requests = mockNativeHttp(200, { results: [{ lat: 45.5, lon: -122.6, label: "Here" }] });
    await installNativeGeocodingFetch();
    const matches = await geocodeForward("Portland", { config: mapricot });
    assert.equal(matches[0]?.displayName, "Here");
    const headers = new Headers(requests[0].headers);
    assert.equal(headers.get("authorization"), "Bearer mapricot_sk_example");
    assert.doesNotMatch(requests[0].url, /mapricot_sk_/);
  });

  it("leaves redirects alone for requests without a credential", async () => {
    const requests = mockNativeHttp(200, []);
    await installNativeGeocodingFetch();
    await geocodeForward("Portland", {
      config: resolveGeocoderConfig({ providerId: "nominatim" }),
    });
    assert.equal(requests[0].maxRedirections, undefined);
  });

  it("routes Tianditu requests through the native HTTP client", async () => {
    const requests = mockNativeHttp(200, {
      status: "0",
      msg: "ok",
      location: { lon: "116.39127", lat: "39.90621", keyWord: "天安门", score: 100 },
    });
    await installNativeGeocodingFetch();
    const matches = await geocodeForward("天安门", {
      config: resolveGeocoderConfig({
        providerId: "tianditu",
        apiKeys: { tianditu: "tdt-native-key" },
      }),
    });
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.startsWith("https://api.tianditu.gov.cn/geocoder?"));
    assert.equal(matches[0]?.displayName, "天安门");
  });
});

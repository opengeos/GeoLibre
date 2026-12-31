import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { tilesWorker } from "../workers/tiles/src/index";
import { isAllowedTilesUpstreamUrl } from "../workers/tiles/src/allowlisted-fetch";

const originalFetch = globalThis.fetch;
const dashboard = "https://rapidmapping.emergency.copernicus.eu/backend/dashboard-api";
const archive = "https://mapping.emergency.copernicus.eu/activations";
const origin = "https://web.geolibre.app";

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function relay(path: string, init: RequestInit = {}, env = {}) {
  const request = new Request(`https://tiles.geolibre.app/cems/${path}`, {
    headers: { origin },
    ...init,
  });
  return tilesWorker.fetch(request, env, {} as ExecutionContext);
}

describe("Copernicus EMS metadata relay", () => {
  it("maps both catalogs and all three detail routes without forwarding credentials", async () => {
    const cases = [
      ["catalog", `${dashboard}/public-activations-info/?limit=100`],
      ["archive-catalog?offset=100&limit=50", `${archive}/api/activations/?limit=50&offset=100`],
      ["activation?code=emsr927", `${dashboard}/public-activations/?code=EMSR927`],
      ["archive-activation?code=EMSR927", `${archive}/api/activations/EMSR927/`],
      ["archive-page?code=EMSR927", `${archive}/EMSR927/`],
    ];
    for (const [path, expected] of cases) {
      const page = path.startsWith("archive-page");
      const body = page ? '<a href="product.zip">Download</a>' : '{"results":[]}';
      let requested = "";
      let options: RequestInit | undefined;
      globalThis.fetch = async (input, init) => {
        requested = String(input);
        options = init;
        return new Response(body, {
          headers: {
            "content-type": page ? "text/html; charset=utf-8" : "application/json",
            "set-cookie": "test=1",
          },
        });
      };
      const response = await relay(path, {
        headers: { origin, authorization: "Bearer example", cookie: "test=1" },
      });
      assert.equal(requested, expected);
      assert.equal(options?.redirect, "manual");
      assert.equal(new Headers(options?.headers).has("authorization"), false);
      assert.equal(new Headers(options?.headers).has("cookie"), false);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.equal(response.headers.get("cache-control"), "public, max-age=60");
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(
        response.headers.get("content-type"),
        page ? "text/plain; charset=utf-8" : "application/json",
      );
      assert.equal(await response.text(), body);
    }
  });

  it("rejects unexpected paths, parameters, origins and methods before fetching", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response();
    };
    for (const path of [
      "unknown",
      "catalog?limit=101",
      "catalog?offset=-1",
      "catalog?limit=1&limit=2",
      "archive-catalog?url=https://example.com",
      "activation",
      "activation?code=EMSR1&code=EMSR2",
      "archive-page?code=EMSR1%2Fother",
      "archive-activation?code=EMSR1&url=x",
    ])
      assert.equal((await relay(path)).status, 400, path);
    assert.equal((await relay("catalog", { headers: {} })).status, 403);
    assert.equal(
      (await relay("catalog", { headers: { origin: "https://example.org" } })).status,
      403,
    );
    assert.equal((await relay("catalog", { method: "POST" })).status, 405);
    assert.equal((await relay("catalog", { method: "OPTIONS" })).status, 204);
    const limited = await relay(
      "catalog",
      {},
      {
        TILES_RATE_LIMITER: {
          limit: async ({ key }: { key: string }) => ({ success: !key.startsWith("cems:") }),
        },
      },
    );
    assert.equal(limited.status, 429);
    assert.equal(calls, 0);
  });

  it("restricts archive paths and refuses redirects even to other allowed services", async () => {
    assert.equal(isAllowedTilesUpstreamUrl(`${archive}/admin/`), false);
    assert.equal(isAllowedTilesUpstreamUrl(`${archive}/api/activations/EMSR1/files/`), false);
    assert.equal(isAllowedTilesUpstreamUrl(`${dashboard}/private/`), false);
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.redirect("https://api.openaerialmap.org/meta");
    };
    assert.equal((await relay("catalog")).status, 502);
    assert.equal(calls, 1);
  });

  it("keeps upstream errors and unexpected content out of the cache", async () => {
    for (const [status, expected] of [
      [403, 403],
      [200, 502],
      [503, 503],
    ]) {
      globalThis.fetch = async () => new Response("<html>error</html>", { status });
      const response = await relay("activation?code=EMSR927");
      assert.equal(response.status, expected);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "");
    }
    globalThis.fetch = async () => {
      throw new Error("offline");
    };
    assert.equal((await relay("catalog")).status, 502);
  });
});

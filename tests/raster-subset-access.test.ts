import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import {
  createStacAssetAccess,
  STAC_ASSET_ACCESS_METADATA_KEY,
} from "@geolibre/plugins/stac-signing";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  rasterSubsetCogError,
  readableCogSubsetHref,
} from "../apps/geolibre-desktop/src/lib/raster-subset-access";

const CATALOG = "https://planetarycomputer.microsoft.com/api/stac/v1/";

function pcLayer(asset: string, sourceUrl = asset): GeoLibreLayer {
  const access = createStacAssetAccess(CATALOG, "io-lulc-annual-v02", asset);
  assert.ok(access);
  return {
    id: `subset-${asset}`,
    name: "Planetary Computer raster",
    type: "cog",
    source: { type: "raster", url: sourceUrl },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: { [STAC_ASSET_ACCESS_METADATA_KEY]: access },
  };
}

describe("Planetary Computer COG subset access", () => {
  it("signs an unsigned Planetary Computer STAC asset before extraction", async () => {
    const asset = "https://ai4edataeuwest.blob.core.windows.net/io-lulc/subset-unsigned.tif";
    const signed = `${asset}?sp=rl&sig=subset-fresh`;
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ href: signed, "msft:expiry": "2099-01-01T00:00:00Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      assert.equal(await readableCogSubsetHref(pcLayer(asset), asset), signed);
      assert.deepEqual(requests, [
        `https://planetarycomputer.microsoft.com/api/sas/v1/sign?href=${encodeURIComponent(asset)}`,
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("replaces an expired layer token and refreshes a near-expiry signature", async () => {
    const asset = "https://ai4edataeuwest.blob.core.windows.net/io-lulc/subset-expired.tif";
    const expired = `${asset}?sp=rl&se=2000-01-01T00%3A00%3A00Z&sig=expired`;
    const nearlyExpired = `${asset}?sp=rl&sig=nearly-expired`;
    const signed = `${asset}?sp=rl&sig=re-signed`;
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response(
        JSON.stringify(
          requests === 1
            ? {
                href: nearlyExpired,
                "msft:expiry": new Date(Date.now() + 1_000).toISOString(),
              }
            : { href: signed, "msft:expiry": "2099-01-01T00:00:00Z" },
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const layer = pcLayer(asset, expired);
      assert.equal(await readableCogSubsetHref(layer, expired), nearlyExpired);
      assert.equal(await readableCogSubsetHref(layer, expired), signed);
      assert.equal(requests, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reports an access refusal instead of a range-request problem", async () => {
    const asset = "https://ai4edataeuwest.blob.core.windows.net/io-lulc/subset-refused.tif";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("Conflict", { status: 409 })) as typeof fetch;
    try {
      await assert.rejects(
        readableCogSubsetHref(pcLayer(asset), asset).catch((error: unknown) => {
          throw rasterSubsetCogError(error);
        }),
        (error: Error) => {
          assert.match(error.message, /access .* refused/i);
          assert.match(error.message, /HTTP 409/);
          assert.doesNotMatch(error.message, /range requests/i);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("normalizes refusal statuses retained by the COG reader", () => {
    for (const status of [401, 403, 409]) {
      const error = rasterSubsetCogError(
        new Error(`The server must support HTTP range requests (HTTP status ${status})`),
      );
      assert.match(error.message, new RegExp(`refused \\(HTTP ${status}\\)`));
      assert.doesNotMatch(error.message, /range requests/i);
    }
  });
});

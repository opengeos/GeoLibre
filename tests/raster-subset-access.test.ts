import type { GeoLibreLayer } from "@geolibre/core";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, describe, it } from "node:test";
import { RasterAccessDeniedError } from "../apps/geolibre-desktop/src/lib/raster-access";
import { exportRasterLayer } from "../apps/geolibre-desktop/src/lib/raster-export";
import { extractRasterSubset } from "../apps/geolibre-desktop/src/lib/raster-subset-export";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import { setLocalizedErrorTranslator } from "@geolibre/plugins/localized-error";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** A Planetary Computer COG as the store holds it: unsigned, with its access details. */
function stacLayer(href: string): GeoLibreLayer {
  return {
    id: "l1",
    name: "dem",
    type: "cog",
    source: { type: "raster", url: href },
    visible: true,
    opacity: 1,
    style: {} as GeoLibreLayer["style"],
    metadata: {
      stacAssetAccess: {
        catalogUrl: "https://planetarycomputer.microsoft.com/api/stac/v1",
        collectionId: "cop-dem-glo-30",
        href,
      },
    },
  };
}

/** Answers signing requests with `sign`, and refuses every asset read with `status`. */
function refuseReads(status: number, sign: (href: string) => Response): string[] {
  const reads: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // The extractor fetches its own wasm, which Node cannot do for file: URLs.
    if (url.protocol === "file:") {
      return new Response(await readFile(url), { headers: { "Content-Type": "application/wasm" } });
    }
    if (url.hostname === "planetarycomputer.microsoft.com") {
      return sign(url.searchParams.get("href") ?? "");
    }
    reads.push(url.href);
    return new Response("", { status });
  }) as typeof fetch;
  return reads;
}

const signed = (href: string) =>
  Response.json({ href: `${href}?sig=fresh`, "msft:expiry": "2099-01-01T00:00:00Z" });
const bbox: [number, number, number, number] = [77.68, 13.18, 77.73, 13.22];
const denied = (status: number) => (error: unknown) =>
  error instanceof RasterAccessDeniedError && error.status === status;

describe("reading a protected STAC raster for export", () => {
  it("reads a subset from the signed URL and reports a refusal", async () => {
    const href = "https://example.blob.core.windows.net/dem/subset.tif";
    const reads = refuseReads(403, signed);
    // Uses the real extractor, so a change to its message fails here.
    await assert.rejects(extractRasterSubset(stacLayer(href), { bbox }), denied(403));
    assert.deepEqual(reads, [`${href}?sig=fresh`]);
  });

  it("reports refused access, not range support, when signing is unavailable", async () => {
    const href = "https://example.blob.core.windows.net/dem/unsignable.tif";
    const reads = refuseReads(409, () => new Response("", { status: 503 }));
    await assert.rejects(extractRasterSubset(stacLayer(href), { bbox }), denied(409));
    assert.deepEqual(reads, [href]);
  });

  it("keeps the range-support message for a server that lacks it", async () => {
    refuseReads(200, signed);
    const layer = stacLayer("https://example.com/plain.tif");
    await assert.rejects(extractRasterSubset(layer, { bbox }), /range requests/);
  });

  it("reads the whole file from the signed URL and reports a refusal", async () => {
    const href = "https://example.blob.core.windows.net/dem/whole.tif";
    const reads = refuseReads(403, signed);
    await assert.rejects(exportRasterLayer(stacLayer(href), "dem"), denied(403));
    assert.deepEqual(reads, [`${href}?sig=fresh`]);
  });

  it("translates the refusal from its catalog key", () => {
    setLocalizedErrorTranslator((key, _english, params) => `${key} ${params?.status}`);
    try {
      assert.equal(new RasterAccessDeniedError(409).message, "rasterSubset.errorAccessDenied 409");
    } finally {
      setLocalizedErrorTranslator(null);
    }
    const { englishTemplate } = new RasterAccessDeniedError(409);
    assert.equal(englishTemplate, en.rasterSubset.errorAccessDenied);
  });
});

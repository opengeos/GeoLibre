import type { GeoLibreLayer } from "@geolibre/core";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { CogBuilder, GeoTiffReader, initSync } from "geolibre-wasm";
import { extractRasterSubset } from "../apps/geolibre-desktop/src/lib/raster-subset-export";

const COG_URL = "https://cog.example.test/bands.tif";
const SIZE = 64;
const originalFetch = globalThis.fetch;

/** A small three-band COG near 0,0 whose band N holds N * 10 everywhere. */
function buildCog(): Uint8Array {
  initSync({
    module: readFileSync(
      new URL("../node_modules/geolibre-wasm/geolibre_wasm_bg.wasm", import.meta.url),
    ),
  });
  const builder = new CogBuilder(SIZE, SIZE, 3);
  builder.set_geo_transform([0, 0.01, 0, 0.64, 0, -0.01]);
  builder.set_epsg(4326);
  return builder.write_u8(
    Uint8Array.from({ length: SIZE * SIZE * 3 }, (_, i) => ((i % 3) + 1) * 10),
  );
}

const layer: GeoLibreLayer = {
  id: "l1",
  name: "bands",
  type: "cog",
  source: { type: "raster", url: COG_URL },
  visible: true,
  opacity: 1,
  style: {} as GeoLibreLayer["style"],
  metadata: {},
};

/** The value each band of the extracted subset holds. */
async function extractedBands(bands?: number[]): Promise<number[]> {
  const bytes = await extractRasterSubset(layer, { bbox: [0.1, 0.1, 0.3, 0.3], bands });
  const reader = new GeoTiffReader(bytes);
  return Array.from({ length: reader.bands }, (_, band) => {
    const values = new Set(reader.read_band_f64(band));
    assert.equal(values.size, 1, `band ${band + 1} mixes values`);
    return [...values][0];
  });
}

describe("extracting chosen bands of a COG", () => {
  before(() => {
    const cog = buildCog();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // The extractor fetches its own wasm, which Node cannot do for file: URLs.
      if (url.protocol === "file:") {
        const headers = { "Content-Type": "application/wasm" };
        return new Response(await readFile(url), { headers });
      }
      const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "");
      assert.ok(range, "expected a range request");
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), cog.length - 1);
      return new Response(cog.slice(start, end + 1), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end}/${cog.length}` },
      });
    }) as typeof fetch;
  });
  after(() => {
    globalThis.fetch = originalFetch;
  });

  it("writes every band when none are chosen", async () => {
    assert.deepEqual(await extractedBands(), [10, 20, 30]);
  });

  it("writes the chosen bands in the order given, repeats included", async () => {
    assert.deepEqual(await extractedBands([3, 1]), [30, 10]);
    assert.deepEqual(await extractedBands([3, 3]), [30, 30]);
  });

  it("names the bands available when one is out of range", async () => {
    await assert.rejects(extractedBands([4]), /band 4 out of range: the COG has 3 band/);
  });
});

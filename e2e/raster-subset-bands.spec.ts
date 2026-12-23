import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CogBuilder, GeoTiffReader, initSync } from "geolibre-wasm";
import { expect, test } from "./test";

const COG_URL = "https://cog.example.test/bands.tif";
const SIZE = 64;

/** A small three-band COG near 0,0 whose band N holds N * 10 everywhere. */
function buildCog(): Buffer {
  const wasm = join(__dirname, "../node_modules/geolibre-wasm/geolibre_wasm_bg.wasm");
  initSync({ module: readFileSync(wasm) });
  const builder = new CogBuilder(SIZE, SIZE, 3);
  builder.set_geo_transform([0, 0.01, 0, 0.64, 0, -0.01]);
  builder.set_epsg(4326);
  return Buffer.from(
    builder.write_u8(Uint8Array.from({ length: SIZE * SIZE * 3 }, (_, i) => ((i % 3) + 1) * 10)),
  );
}

test("extracts only the chosen bands of a COG", async ({ page }) => {
  const cog = buildCog();
  await page.route(COG_URL, (route) => {
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-expose-headers": "*",
      "accept-ranges": "bytes",
      "content-type": "image/tiff",
    };
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? "");
    if (!range) return route.fulfill({ status: 200, headers, body: cog });
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : cog.length - 1, cog.length - 1);
    return route.fulfill({
      status: 206,
      headers: { ...headers, "content-range": `bytes ${start}-${end}/${cog.length}` },
      body: cog.subarray(start, end + 1),
    });
  });
  await page.addInitScript(() => {
    // @ts-expect-error - removing the optional API selects the download fallback
    delete window.showSaveFilePicker;
  });
  await page.goto(`/?data=${encodeURIComponent(COG_URL)}`);

  const row = page.locator('[data-testid="layer-row"][data-layer-name="bands"]');
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.locator('button[aria-label="Layer actions"]').click();
  await page.getByRole("menuitem", { name: "Export" }).hover();
  await page.getByRole("menuitem", { name: "Extract subset…" }).click();

  const panel = page.getByTestId("raster-subset-panel");
  for (const [field, value] of Object.entries({ west: 0.1, south: 0.1, east: 0.3, north: 0.3 })) {
    await panel.locator(`#subset-${field}`).fill(String(value));
  }
  const extract = panel.getByRole("button", { name: "Extract & save" });

  await panel.getByLabel("Bands").fill("1.5");
  await extract.click();
  await expect(panel.getByRole("alert")).toContainText("Bands must be whole numbers");

  await panel.getByLabel("Bands").fill("3, 1");
  const downloadPromise = page.waitForEvent("download", { timeout: 60_000 });
  await extract.click();
  const reader = new GeoTiffReader(readFileSync(await (await downloadPromise).path()));
  expect(reader.bands).toBe(2);
  expect(new Set(reader.read_band_f64(0))).toEqual(new Set([30]));
  expect(new Set(reader.read_band_f64(1))).toEqual(new Set([10]));
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CogBuilder, initSync } from "geolibre-wasm";
import { expect, test } from "./test";

const SIZE = 64;

/** A small one-band COG near 0,0. */
function buildCog(): Buffer {
  const wasm = join(__dirname, "../node_modules/geolibre-wasm/geolibre_wasm_bg.wasm");
  initSync({ module: readFileSync(wasm) });
  const builder = new CogBuilder(SIZE, SIZE, 1);
  builder.set_geo_transform([0, 0.01, 0, 0.64, 0, -0.01]);
  builder.set_epsg(4326);
  return Buffer.from(builder.write_u8(Uint8Array.from({ length: SIZE * SIZE }, (_, i) => i % 250)));
}

// GeoLibre#4286: a raster opened from a local file could not be shown on a
// second pane, and opening the split view dropped it from the main map.
test("shows a local raster on both panes of a split view", async ({ page }) => {
  const failures: string[] = [];
  page.on("console", (message) => {
    if (/Failed to (restore|draw) raster/.test(message.text())) failures.push(message.text());
  });
  await page.goto("/");
  const canvas = page.locator("canvas.maplibregl-canvas").first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });

  const transfer = await page.evaluateHandle((base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "dem.tif", { type: "image/tiff" }));
    return data;
  }, buildCog().toString("base64"));
  for (const type of ["dragenter", "dragover", "drop"]) {
    await canvas.dispatchEvent(type, { dataTransfer: transfer });
  }
  await expect(page.getByTestId("layer-row")).toHaveCount(1, { timeout: 30_000 });
  await canvas.evaluate((element) => element.setAttribute("data-probe", "primary"));

  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitem", { name: "Split view" }).click();
  await page.getByRole("menuitemradio", { name: "Two columns" }).click();
  await expect(page.getByTestId("secondary-map-canvas")).toBeVisible();

  // The primary map was not remounted, so the raster's session URL still works.
  await expect(page.locator('canvas[data-probe="primary"]')).toHaveCount(1);
  // The pane drew the raster with a control of its own.
  await expect(page.getByTestId("secondary-map-canvas").locator(".mlr-control")).toHaveCount(1, {
    timeout: 30_000,
  });

  await page.getByRole("button", { name: "Layer visibility for map 2" }).click();
  const menu = page.getByRole("dialog", { name: "Layer visibility for map 2" });
  const toggle = menu.getByRole("checkbox", { name: /dem/ });
  await expect(toggle).toBeEnabled();
  await expect(menu.getByText("Main map only")).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(failures).toEqual([]);
});

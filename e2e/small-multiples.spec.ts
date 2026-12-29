import { expect, test, type Page } from "./test";
import { bindMapLibreMap, dropGeoJson, layerRow, waitForMap } from "./helpers";

/**
 * Small multiples: a layer split into one map per value of a field. The unit
 * tests cover the dialog and the store; this walks from the menu to the maps and
 * reads what each of them draws.
 */

const LAND_USES = ["Farm", "Forest", "Town"];

/** Where each land use has its square: side by side, two degrees apart. */
const middle = (index: number): [number, number] => [index * 2, 0];

const PARCELS_TEXT = JSON.stringify({
  type: "FeatureCollection",
  features: LAND_USES.map((use, index) => {
    const [x, y] = middle(index);
    return {
      type: "Feature",
      properties: { use },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [x - 0.5, y - 0.5],
            [x + 0.5, y - 0.5],
            [x + 0.5, y + 0.5],
            [x - 0.5, y + 0.5],
            [x - 0.5, y - 0.5],
          ],
        ],
      },
    };
  }),
});

/**
 * What a map of the grid draws in the middle of each square, "" for nothing, or
 * `null` while it is still loading.
 */
async function drawnUses(page: Page, map: number): Promise<string[] | null> {
  await bindMapLibreMap(page, `[data-testid="map-grid"] > :nth-child(${map}) .maplibregl-map`);
  return page.evaluate(
    (middles) => {
      const handle = window.__geolibreTestMap!;
      if (!handle.loaded() || handle.isMoving()) return null;
      return middles.map((lngLat) => {
        const { x, y } = handle.project(lngLat);
        const uses = handle.queryRenderedFeatures([x, y]).map((found) => found.properties?.use);
        return String(uses.find(Boolean) ?? "");
      });
    },
    LAND_USES.map((_, index) => middle(index)),
  );
}

test("splits a layer into one map per value", async ({ page }) => {
  await waitForMap(page);
  await dropGeoJson(page, "parcels", PARCELS_TEXT);
  await expect(layerRow(page, "parcels")).toBeVisible();

  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitem", { name: "Split view" }).click();
  await page.getByRole("menuitem", { name: "Small multiples…" }).click();
  const dialog = page.getByRole("dialog", { name: "Small multiples" });
  await dialog.getByRole("combobox", { name: "Field" }).selectOption("use");
  await dialog.getByRole("button", { name: "Show 4 maps" }).click();
  await expect(page.getByTestId("secondary-map-canvas")).toHaveCount(3);

  const titles = page.getByRole("textbox", { name: /^Label for map/ });
  await expect(titles).toHaveCount(4);
  for (const [index, expected] of [
    ["All values", LAND_USES],
    ["Farm", ["Farm", "", ""]],
    ["Forest", ["", "Forest", ""]],
    ["Town", ["", "", "Town"]],
  ].entries()) {
    const [title, uses] = expected;
    await expect(titles.nth(index)).toHaveAttribute("placeholder", title as string);
    await expect.poll(() => drawnUses(page, index + 1), { timeout: 30_000 }).toEqual(uses);
  }
});

import { expect, test, type Page } from "./test";
import { bindMapLibreMap, dropGeoJson, layerRow, waitForMap } from "./helpers";

/**
 * Rank in popups: a number field of a layer's popup says where the clicked
 * feature's value stands among the layer's features ("2nd highest of 5").
 * This walks the path the unit tests cover in pieces: the Style panel's
 * control, the setting it saves, and the click popup MapLibre opens for it.
 */

const RESIDENTS: Array<[name: string, residents: number]> = [
  ["Alder", 900],
  ["Birch", 4200],
  ["Cedar", 150],
  ["Dogwood", 2600],
  ["Elm", 75],
];

/** Where each made-up town's square starts, four degrees apart in a row. */
const west = (index: number) => -104 + index * 4;

/** Two-degree squares, so each town is an easy click target at zoom 4. */
const TOWNS_TEXT = JSON.stringify({
  type: "FeatureCollection",
  features: RESIDENTS.map(([name, residents], index) => ({
    type: "Feature",
    properties: { name, residents },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [west(index), 36],
          [west(index) + 2, 36],
          [west(index) + 2, 38],
          [west(index), 38],
          [west(index), 36],
        ],
      ],
    },
  })),
});

async function waitForMapSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const map = window.__geolibreTestMap;
    return Boolean(map && !map.isMoving() && !map.isZooming() && map.loaded());
  });
}

/** Click the middle of a town's square. */
async function clickTown(page: Page, name: string): Promise<void> {
  const index = RESIDENTS.findIndex(([town]) => town === name);
  const point = await page.evaluate(
    (target) => {
      const map = window.__geolibreTestMap!;
      const projected = map.project(target);
      const rect = map.getCanvas().getBoundingClientRect();
      return { x: rect.left + projected.x, y: rect.top + projected.y };
    },
    [west(index) + 1, 37] as [number, number],
  );
  await page.mouse.click(point.x, point.y);
}

test("ranks a number field among the layer's features in the click popup", async ({ page }) => {
  await waitForMap(page);
  await bindMapLibreMap(page);
  await dropGeoJson(page, "towns", TOWNS_TEXT);

  const towns = layerRow(page, "towns");
  await expect(towns).toBeVisible();

  // Design the popup in the Style panel: the town's name, then its residents
  // as a number ranked from the highest.
  await towns.getByRole("button", { name: "Open Style panel" }).click();
  const designer = page.getByTestId("popup-section");
  await designer.scrollIntoViewIfNeeded();
  await designer.getByLabel("Add a field…").selectOption("name");
  await designer.getByLabel("Add a field…").selectOption("residents");
  const residents = designer.getByTestId("popup-field-item").filter({ hasText: "residents" });
  // Only a number ranks, so the control arrives with the value type.
  await expect(residents.getByLabel("Rank in layer")).toHaveCount(0);
  await residents.getByLabel("Value type").selectOption("number");
  await residents.getByLabel("Rank in layer").selectOption("highest");

  // Arm Identify, then collapse both side panels so every town sits in the
  // open map area.
  await towns.getByRole("button", { name: "Identify features", exact: true }).click();
  await page.getByRole("button", { name: "Collapse style", exact: true }).click();
  await page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .getByRole("button", { name: "Collapse Layers", exact: true })
    .click();
  const dismissSummary = page.getByRole("button", { name: "Dismiss summary", exact: true });
  if (await dismissSummary.isVisible()) await dismissSummary.click();

  await page.evaluate(() => {
    window.__geolibreTestMap!.jumpTo({ center: [-95, 37], zoom: 4 });
  });
  await waitForMapSettled(page);

  const popup = page.locator(".maplibregl-popup.geolibre-identify-popup");
  const rank = popup.locator(".geolibre-popup-rank");
  const bar = popup.locator(".geolibre-popup-rank-bar > div");

  // Dogwood has the second most residents of the five towns.
  await clickTown(page, "Dogwood");
  await expect(popup).toContainText("Dogwood");
  await expect(rank).toHaveText("2nd highest of 5");
  // Four of the five towns have its residents or fewer.
  await expect(bar).toHaveAttribute("style", /width:\s*80(\.0)?%/);

  // The largest town is named as such, not as "1st".
  await clickTown(page, "Birch");
  await expect(popup).toContainText("Birch");
  await expect(rank).toHaveText("Highest of 5");

  await clickTown(page, "Elm");
  await expect(popup).toContainText("Elm");
  await expect(rank).toHaveText("5th highest of 5");
});

import { expect, test, type Page } from "./test";
import { bindMapLibreMap, dropGeoJson, layerRow, waitForMap } from "./helpers";

/**
 * Find similar features: pick one feature, and the panel lists the features
 * of its layer most like it by their attributes and selects them on the map.
 * This walks the path the unit tests cover in pieces: the Edit menu command,
 * the panel's list and controls, and the selection MapLibre highlights.
 */

type Town = [
  name: string,
  residents: number,
  area: number,
  founded: number,
  depth: number,
  kind: string,
];

/**
 * Made-up harbour towns in three sizes, one of them far larger than the rest.
 * Ivygarth is Hazelmouth's near twin: next to it on every number field.
 */
const TOWNS: Town[] = [
  ["Alderwick", 420, 2.4, 1812, 3.5, "fishing"],
  ["Birchmere", 610, 3.1, 1734, 6.0, "fishing"],
  ["Cedarholm", 380, 2.0, 1898, 3.2, "fishing"],
  ["Dogwoodby", 870, 4.6, 1751, 4.8, "ferry"],
  ["Elmstrand", 540, 2.9, 1925, 3.8, "fishing"],
  ["Firthorpe", 760, 3.9, 1845, 9.4, "fishing"],
  ["Gorsewell", 310, 1.8, 1689, 3.0, "fishing"],
  ["Hazelmouth", 6200, 14.5, 1842, 7.4, "ferry"],
  ["Ivygarth", 6050, 14.1, 1838, 7.2, "ferry"],
  ["Juniperlea", 4800, 11.8, 1926, 12.5, "ferry"],
  ["Kelpwick", 7900, 17.2, 1761, 8.3, "ferry"],
  ["Larchmoor", 5400, 13.0, 1833, 6.9, "cargo"],
  ["Maplefirth", 8600, 19.0, 1869, 4.1, "ferry"],
  ["Nettlewick", 4300, 10.6, 1719, 6.1, "fishing"],
  ["Oakstrand", 7100, 15.9, 1953, 14.9, "ferry"],
  ["Pinecroft", 42000, 48.0, 1904, 13.5, "cargo"],
  ["Quincewater", 58000, 61.0, 1821, 15.0, "cargo"],
  ["Rowanside", 36000, 43.5, 1797, 7.6, "cargo"],
  ["Sedgeport", 71000, 74.0, 1936, 16.4, "cargo"],
  ["Thistlebay", 49000, 54.0, 1812, 14.2, "ferry"],
  ["Umberfield", 88000, 89.0, 1948, 17.8, "cargo"],
  ["Vetchley", 33000, 40.0, 1849, 7.0, "cargo"],
  ["Willowgarth", 64000, 67.5, 1729, 15.7, "cargo"],
  ["Yarrowness", 2400000, 310.0, 1955, 21.0, "cargo"],
];

/** Six towns to a row, four degrees apart each way. */
const west = (index: number) => -106 + (index % 6) * 4;
const south = (index: number) => 42 - Math.floor(index / 6) * 4;

/** Two-degree squares, so each town is an easy click target at zoom 4. */
const TOWNS_TEXT = JSON.stringify({
  type: "FeatureCollection",
  features: TOWNS.map(([name, residents, area, founded, depth, kind], index) => ({
    type: "Feature",
    properties: { name, residents, "area km2": area, founded, depth_m: depth, kind },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [west(index), south(index)],
          [west(index) + 2, south(index)],
          [west(index) + 2, south(index) + 2],
          [west(index), south(index) + 2],
          [west(index), south(index)],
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
  const index = TOWNS.findIndex(([town]) => town === name);
  const point = await page.evaluate(
    (target) => {
      const map = window.__geolibreTestMap!;
      const projected = map.project(target);
      const rect = map.getCanvas().getBoundingClientRect();
      return { x: rect.left + projected.x, y: rect.top + projected.y };
    },
    [west(index) + 1, south(index) + 1] as [number, number],
  );
  await page.mouse.click(point.x, point.y);
}

/** The names of the towns the map draws as selected, in name order. */
async function highlightedTowns(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const map = window.__geolibreTestMap!;
    const drawn = map.queryRenderedFeatures(undefined, { layers: ["geolibre-highlight-fill"] });
    return [...new Set(drawn.map((feature) => String(feature.properties?.name)))].sort();
  });
}

test("lists a feature's closest matches and selects them on the map", async ({ page }) => {
  await waitForMap(page);
  await bindMapLibreMap(page);
  await dropGeoJson(page, "towns", TOWNS_TEXT);

  const towns = layerRow(page, "towns");
  await expect(towns).toBeVisible();

  // Arm Identify, then collapse the sidebar so every town sits in the open
  // map area beside the panel.
  await towns.getByRole("button", { name: "Identify features", exact: true }).click();
  await page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .getByRole("button", { name: "Collapse Layers", exact: true })
    .click();
  const dismissSummary = page.getByRole("button", { name: "Dismiss summary", exact: true });
  // The summary toast is optional and may render late: give it up to 2 s to
  // appear and dismiss it if it does, else carry on without it.
  await dismissSummary.click({ timeout: 2_000 }).catch(() => {});
  await page.evaluate(() => {
    window.__geolibreTestMap!.jumpTo({ center: [-102, 37], zoom: 4 });
  });
  await waitForMapSettled(page);

  // Pick a town on the map, then search from it.
  await clickTown(page, "Hazelmouth");
  await expect(page.locator(".maplibregl-popup.geolibre-identify-popup")).toContainText(
    "Hazelmouth",
  );
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("menuitem", { name: "Find similar features…" }).click();

  const panel = page.getByRole("dialog", { name: "Find similar features" });
  await expect(panel.getByTestId("similar-reference")).toHaveText("Hazelmouth");
  // The number fields are compared to begin with, the text field is not.
  await expect(panel.getByRole("checkbox", { name: /residents/ })).toBeChecked();
  await expect(panel.getByRole("checkbox", { name: /area km2/ })).toBeChecked();
  await expect(panel.getByRole("checkbox", { name: /kind/ })).not.toBeChecked();

  const matches = panel.getByTestId("similar-match");
  const names = panel.getByTestId("similar-match-name");
  // The mid-sized towns come first, and none of the small or large ones
  // crowd in. Firthorpe and Maplefirth are level, as are Juniperlea and
  // Rowanside, so each pair keeps the layer's order.
  await expect(names).toHaveText([
    "Ivygarth",
    "Larchmoor",
    "Vetchley",
    "Kelpwick",
    "Firthorpe",
    "Maplefirth",
    "Juniperlea",
    "Rowanside",
    "Oakstrand",
    "Pinecroft",
  ]);
  // Ivygarth is one place from Hazelmouth on each of the four fields, among
  // 24 towns: 1 - 1/23, which is 96%.
  await expect(panel.getByTestId("similar-match-share").first()).toHaveText("96%");
  await expect(panel).toContainText("Compared with 23 other features.");

  // The picked town and its ten matches are the selection the map draws.
  await expect(panel).toContainText("selected on the map");
  await expect
    .poll(() => highlightedTowns(page))
    .toEqual([
      "Firthorpe",
      "Hazelmouth",
      "Ivygarth",
      "Juniperlea",
      "Kelpwick",
      "Larchmoor",
      "Maplefirth",
      "Oakstrand",
      "Pinecroft",
      "Rowanside",
      "Vetchley",
    ]);

  // Counting the text field too moves the ferry towns up: Larchmoor, a cargo
  // port, gives second place to Kelpwick.
  await panel.getByRole("checkbox", { name: /kind/ }).check();
  await expect(names.first()).toHaveText("Ivygarth");
  await expect(names.nth(1)).toHaveText("Kelpwick");
  await panel.getByRole("checkbox", { name: /kind/ }).uncheck();
  await expect(names.nth(1)).toHaveText("Larchmoor");

  // Fewer results: the selection follows the list.
  await panel.getByLabel("Results to show").selectOption("5");
  await expect(matches).toHaveCount(5);
  await expect
    .poll(() => highlightedTowns(page))
    .toEqual(["Firthorpe", "Hazelmouth", "Ivygarth", "Kelpwick", "Larchmoor", "Vetchley"]);

  // Opening a match shows its score field by field, and moves the map to it.
  await matches
    .first()
    .getByRole("button", { name: /Ivygarth/ })
    .click();
  const details = matches.first().getByRole("table");
  await expect(details).toContainText("residents");
  await expect(details).toContainText("6050");
  await expect(details).toContainText("6200");
  await waitForMapSettled(page);
  const center = await page.evaluate(() => window.__geolibreTestMap!.getCenter().toArray());
  const ivygarth = TOWNS.findIndex(([town]) => town === "Ivygarth");
  expect(center[0]).toBeCloseTo(west(ivygarth) + 1, 1);
  expect(center[1]).toBeCloseTo(south(ivygarth) + 1, 0);

  // Search again from the match: it becomes the picked feature, and the town
  // it was found from is now its closest match.
  await matches.first().getByRole("button", { name: "Find features similar to this one" }).click();
  await expect(panel.getByTestId("similar-reference")).toHaveText("Ivygarth");
  await expect(names.first()).toHaveText("Hazelmouth");
});

import { expect, test, type Page } from "./test";
import { bindMapLibreMap, dropGeoJson, layerRow, waitForMap } from "./helpers";

/**
 * The popup designer on a large import. A dropped file of more than 50,000
 * features is too big to keep in the project store, so the layer holds its
 * features out of it and the Style panel has no feature list to read. The
 * designer still offers the layer's fields, previews an expression and ranks a
 * value, and a click on the map opens the popup that was designed.
 */

/** One more plot than a dropped layer may have and still keep them in the store. */
const PLOT_COUNT = 50_001;

/** Made-up plots a hundredth of a degree apart, in rows of 250. */
const COLUMNS = 250;

/** Where a plot sits, rounded so the file carries no floating-point tails. */
function plotLngLat(index: number): [number, number] {
  return [
    Number((-100 + (index % COLUMNS) * 0.01).toFixed(2)),
    Number((36 + Math.floor(index / COLUMNS) * 0.01).toFixed(2)),
  ];
}

/** Each plot scores its own index, so no two tie and a rank is easy to state. */
function plotsText(): string {
  return JSON.stringify({
    type: "FeatureCollection",
    features: Array.from({ length: PLOT_COUNT }, (_, index) => ({
      type: "Feature",
      properties: { name: `Plot ${index + 1}`, score: index },
      geometry: { type: "Point", coordinates: plotLngLat(index) },
    })),
  });
}

/** Eleven plots score higher than this one. */
const TARGET = PLOT_COUNT - 12;

async function waitForMapSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const map = window.__geolibreTestMap;
    return Boolean(map && !map.isMoving() && !map.isZooming() && map.loaded());
  });
}

/**
 * Put a plot at the middle of the map, close enough to click it alone.
 *
 * At zoom 13 the neighbouring plots are over a hundred pixels away. It is also
 * past zoom 12, up to which deck.gl draws a large layer on a globe view. The
 * software renderer this suite runs on puts those points off their true place
 * there: a pick at a plot finds nothing at zoom 11, and the plot one row over
 * at zoom 10. Real graphics hardware draws them in place at every zoom.
 */
async function showPlot(page: Page, index: number): Promise<void> {
  await page.evaluate((center) => {
    window.__geolibreTestMap!.jumpTo({ center, zoom: 13 });
  }, plotLngLat(index));
  await waitForMapSettled(page);
}

/** Click a plot's point. */
async function clickPlot(page: Page, index: number): Promise<void> {
  const point = await page.evaluate((target) => {
    const map = window.__geolibreTestMap!;
    const projected = map.project(target);
    const rect = map.getCanvas().getBoundingClientRect();
    return { x: rect.left + projected.x, y: rect.top + projected.y };
  }, plotLngLat(index));
  await page.mouse.click(point.x, point.y);
}

test("designs the popup of a layer too large to keep in the store", async ({ page }) => {
  // Reading, packing and drawing this many features takes a software renderer
  // a while, on top of the designer's own steps.
  test.setTimeout(240_000);

  await waitForMap(page);
  await bindMapLibreMap(page);
  await dropGeoJson(page, "plots", plotsText());

  const plots = layerRow(page, "plots");
  await expect(plots).toBeVisible({ timeout: 60_000 });

  // The drop leaves the map on the whole layer, where every redraw is of all
  // the plots and the panels below wait on each one. Go to the plot the test
  // clicks first, so that only a handful are in view while it works.
  await showPlot(page, TARGET);

  await plots.getByRole("button", { name: "Open Style panel" }).click();
  const designer = page.getByTestId("popup-section");
  await expect(designer).toBeVisible({ timeout: 60_000 });
  await designer.scrollIntoViewIfNeeded();

  // The title, written in the Expression Builder.
  await designer.getByRole("button", { name: "Open expression builder" }).first().click();
  const builder = page.getByRole("dialog", { name: "Expression builder" });
  await builder
    .getByLabel("Expression", { exact: true })
    .fill('["concat", ["get", "name"], " of ", ["to-string", "@feature_count"]]');
  // The preview steps through a leading sample of the layer, not all of it:
  // that is what says these features are held out of the store.
  const sampled = await builder.getByText(/^Feature 1 of \d+$/).textContent();
  const sampleSize = Number(sampled?.match(/\d+$/)?.[0]);
  expect(sampleSize).toBeGreaterThan(0);
  expect(sampleSize).toBeLessThan(PLOT_COUNT);
  await expect(
    builder.getByText(`The preview uses the first ${sampleSize} of 50,001 features.`),
  ).toBeVisible();
  // The count it writes into the expression is still the whole layer's.
  await expect(builder.getByText(`"Plot 1 of ${PLOT_COUNT}"`, { exact: true })).toBeVisible();
  await builder.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(builder).toHaveCount(0);

  // The score, as a number ranked from the highest.
  await designer.getByLabel("Add a field…").selectOption("score");
  const score = designer.getByTestId("popup-field-item").filter({ hasText: "score" });
  await score.getByLabel("Value type").selectOption("number");
  await score.getByLabel("Rank in layer").selectOption("highest");

  // Arm Identify, then collapse both side panels so the plot sits in the open
  // map area.
  await plots.getByRole("button", { name: "Identify features", exact: true }).click();
  await page.getByRole("button", { name: "Collapse style", exact: true }).click();
  await page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .getByRole("button", { name: "Collapse Layers", exact: true })
    .click();
  const dismissSummary = page.getByRole("button", { name: "Dismiss summary", exact: true });
  // The summary toast is optional and may render late: give it up to 2 s to
  // appear and dismiss it if it does, else carry on without it.
  await dismissSummary.click({ timeout: 2_000 }).catch(() => {});

  // Once more, now that the map has its full width back.
  await showPlot(page, TARGET);

  const popup = page.locator(".maplibregl-popup.geolibre-identify-popup");
  await clickPlot(page, TARGET);
  await expect(popup).toContainText(`Plot ${TARGET + 1} of ${PLOT_COUNT}`);
  await expect(popup.locator(".geolibre-popup-rank")).toHaveText("12th highest of 50,001");
});

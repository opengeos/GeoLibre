import { expect, test, type Page } from "./test";
import { bindMapLibreMap, dropGeoJson, layerRow, readFixture, waitForMap } from "./helpers";

/**
 * Discussion #3870: hover tooltips and click (Identify) popups must work
 * concurrently on the same layer. Users preview a feature with the hover
 * tooltip and click straight through for the full Identify popup, without
 * toggling Identify off and on between features.
 */

const TARGETS_TEXT = readFixture("identify-targets.geojson");
const WEST_TARGET: [number, number] = [-100, 37];
const EAST_TARGET: [number, number] = [-90, 37];

async function projectLngLat(page: Page, lngLat: [number, number]) {
  return page.evaluate((target) => {
    const map = window.__geolibreTestMap!;
    const projected = map.project(target);
    const rect = map.getCanvas().getBoundingClientRect();
    return { x: rect.left + projected.x, y: rect.top + projected.y };
  }, lngLat);
}

async function waitForMapSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const map = window.__geolibreTestMap;
    return Boolean(map && !map.isMoving() && !map.isZooming() && map.loaded());
  });
}

test("shows hover tooltips alongside Identify and replaces them with the popup on click", async ({
  page,
}) => {
  await waitForMap(page);
  await bindMapLibreMap(page);
  await dropGeoJson(page, "identify-targets", TARGETS_TEXT);

  const targets = layerRow(page, "identify-targets");
  await expect(targets).toBeVisible();

  // Enable hover tooltips and set the title field in the Style panel.
  await targets.getByRole("button", { name: "Open Style panel" }).click();
  const hoverToggle = page.getByTestId("popup-hover-toggle");
  await hoverToggle.scrollIntoViewIfNeeded();
  await hoverToggle.check();
  await page.getByLabel("Title field").selectOption("name");

  // Arm Identify on the same layer, then collapse both side panels so both
  // targets sit in the open map area.
  await targets.getByRole("button", { name: "Identify features", exact: true }).click();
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

  const hoverTooltip = page.locator(".maplibregl-popup.geolibre-hover-tooltip");
  const identifyPopup = page.locator(".maplibregl-popup.geolibre-identify-popup");

  // Hovering West while Identify is active shows its tooltip.
  const west = await projectLngLat(page, WEST_TARGET);
  await page.mouse.move(west.x, west.y);
  await expect(hoverTooltip).toBeVisible();
  await expect(hoverTooltip).toContainText("Target West");

  // Clicking West dismisses the hover tooltip and opens the Identify popup.
  await page.mouse.click(west.x, west.y);
  await expect(identifyPopup).toBeVisible();
  await expect(identifyPopup).toContainText("Target West");
  await expect(hoverTooltip).toHaveCount(0);

  // Hovering East while West's Identify popup is open previews East in a tooltip.
  const east = await projectLngLat(page, EAST_TARGET);
  await page.mouse.move(east.x, east.y);
  await expect(hoverTooltip).toBeVisible();
  await expect(hoverTooltip).toContainText("Target East");
  await expect(identifyPopup).toContainText("Target West");

  // Moving from a hovered feature onto the open Identify popup dismisses the tooltip.
  const popupBox = await identifyPopup.boundingBox();
  expect(popupBox).not.toBeNull();
  await page.mouse.move(popupBox!.x + popupBox!.width / 2, popupBox!.y + popupBox!.height / 2);
  await expect(hoverTooltip).toHaveCount(0);

  // Hovering East again and clicking replaces the tooltip with East's Identify popup.
  await page.mouse.move(east.x, east.y);
  await expect(hoverTooltip).toBeVisible();
  await expect(hoverTooltip).toContainText("Target East");
  await page.mouse.click(east.x, east.y);
  await expect(identifyPopup).toBeVisible();
  await expect(identifyPopup).toContainText("Target East");
  await expect(hoverTooltip).toHaveCount(0);
});

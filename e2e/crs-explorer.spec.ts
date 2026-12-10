import { expect, test, type Page } from "./test";
import { expectAccessible } from "./a11y";
import { waitForMap } from "./helpers";

/**
 * The CRS explorer, driven from a real field: Settings → Map → "Custom EPSG
 * code…". It checks what the unit tests cannot: that the globe button opens the
 * window from a field inside another dialog, that the registry loads on demand,
 * and that the choice lands in the field that opened the window.
 */

async function openMapSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Map preferences", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  await settings.getByRole("navigation").getByRole("button", { name: "Map", exact: true }).click();
  await settings.getByLabel("Map coordinate reference system").selectOption("custom");
}

const GLOBE = "Browse coordinate systems: Coordinate system of the map";

test("finds a system by place, shows its details and fills the field", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  // The registry data (about 700 kB) must not be fetched until the window opens: listen from the
  // start. The few-kB module with its code loads with the first form that has a CRS field, so only a big chunk counts.
  const registryRequests: string[] = [];
  page.on("response", async (response) => {
    if (!/crs-registry/.test(response.url())) return;
    // A redirect or a navigation mid-read has no body to measure.
    const body = await response.body().catch(() => null);
    if (body && body.length > 100_000) registryRequests.push(response.url());
  });

  await waitForMap(page);
  await openMapSettings(page);

  expect(registryRequests).toEqual([]);
  await page.getByRole("button", { name: GLOBE }).click();
  const explorer = page.getByRole("dialog", { name: "Coordinate system of the map" });
  await expect(explorer).toBeVisible();

  // Search by a word from the area of use, not from the name.
  await explorer.getByRole("combobox", { name: "Search coordinate systems" }).fill("bogota");
  const option = explorer.getByRole("option", { name: /MAGNA-SIRGAS \/ Colombia Bogota zone/ });
  await expect(option).toBeVisible();
  await expect.poll(() => registryRequests.length).toBeGreaterThan(0);

  // The details sheet: method, area of use and its box.
  await option.click();
  // The method also shows on each list row, so read it from the details sheet.
  await expect(explorer.locator("dl").getByText("Transverse Mercator")).toBeVisible();
  await expect(explorer.locator("dl").getByText(/W -75\.59°/)).toBeVisible();

  // The globe starts inside the window and fills its box (it is laid out after the map is built).
  const canvas = explorer
    .getByRole("group", { name: "Globe showing where the selected coordinate system applies" })
    .locator("canvas");
  await expect(canvas).toBeVisible();
  await expect.poll(async () => (await canvas.boundingBox())?.width ?? 0).toBeGreaterThan(150);
  await expectAccessible(page, "crs-explorer", testInfo);

  // The choice is applied by the window and lands in the field that opened it.
  await explorer.getByRole("button", { name: "Use EPSG:3116" }).click();
  await expect(explorer).toBeHidden();
  await expect(page.locator("#settings-map-crs-epsg")).toHaveValue("3116");
  await expect(page.getByText("MAGNA-SIRGAS / Colombia Bogota zone (EPSG:3116)")).toBeVisible();
});

test("keeps favorites and recents across openings", async ({ page }) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  await openMapSettings(page);

  await page.getByRole("button", { name: GLOBE }).click();
  const explorer = page.getByRole("dialog", { name: "Coordinate system of the map" });
  await explorer.getByRole("combobox", { name: "Search coordinate systems" }).fill("32618");
  await explorer.getByRole("option", { name: /UTM zone 18N/ }).click();
  // The details sheet's star is the one keyboard and screen-reader users reach.
  await explorer.getByRole("button", { name: "Add to favorites" }).click();
  await explorer.getByRole("button", { name: "Use EPSG:32618" }).click();
  await expect(explorer).toBeHidden();

  // Reopened, the Recent and Favorites filters each hold the system just starred and used.
  await page.getByRole("button", { name: GLOBE }).click();
  const reopened = page.getByRole("dialog", { name: "Coordinate system of the map" });
  await reopened.getByRole("button", { name: "Favorites", exact: true }).click();
  await expect(reopened.getByRole("option", { name: /WGS 84 \/ UTM zone 18N/ })).toHaveCount(1);
  await reopened.getByRole("button", { name: "Favorites", exact: true }).click();
  await reopened.getByRole("button", { name: "Recent", exact: true }).click();
  await expect(reopened.getByRole("option", { name: /WGS 84 \/ UTM zone 18N/ })).toHaveCount(1);

  const stored = await page.evaluate(() => ({
    favorites: localStorage.getItem("geolibre.crs.favorites"),
    recent: localStorage.getItem("geolibre.crs.recent"),
  }));
  expect(JSON.parse(stored.favorites ?? "[]")).toEqual(["EPSG:32618"]);
  expect(JSON.parse(stored.recent ?? "[]")).toEqual(["EPSG:32618"]);

  await reopened.getByRole("button", { name: "Clear recent" }).click();
  await expect(reopened.getByRole("option")).toHaveCount(0);
});

test("applies a complete typed code with Enter", async ({ page }) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  await openMapSettings(page);

  await page.getByRole("button", { name: GLOBE }).click();
  const explorer = page.getByRole("dialog", { name: "Coordinate system of the map" });
  const search = explorer.getByRole("combobox", { name: "Search coordinate systems" });
  await search.fill("epsg:3116");
  await search.press("Enter");
  await expect(explorer).toBeHidden();
  await expect(page.locator("#settings-map-crs-epsg")).toHaveValue("3116");

  // Applied, not only typed: it survives saving and reopening Settings.
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("button", { name: "Save settings" })
    .click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Map preferences", exact: true }).click();
  const reopened = page.getByRole("dialog", { name: "Settings" });
  await reopened.getByRole("navigation").getByRole("button", { name: "Map", exact: true }).click();
  await expect(reopened.getByLabel("Map coordinate reference system")).toHaveValue("custom");
  await expect(page.locator("#settings-map-crs-epsg")).toHaveValue("3116");
});

test("draws the area of use while the basemap tiles are still loading", async ({ page }) => {
  test.setTimeout(240_000);
  // A tile request that never answers: the map's `load` event waits for visible tiles.
  await page.route(/tile\.openstreetmap\.org/, () => {});
  await waitForMap(page);
  await openMapSettings(page);
  await page.getByRole("button", { name: GLOBE }).click();
  const explorer = page.getByRole("dialog", { name: "Coordinate system of the map" });
  await explorer.getByRole("combobox", { name: "Search coordinate systems" }).fill("3116");
  await explorer.getByRole("option", { name: /MAGNA-SIRGAS \/ Colombia Bogota zone/ }).click();
  const canvas = explorer
    .getByRole("group", { name: "Globe showing where the selected coordinate system applies" })
    .locator("canvas");
  await expect(canvas).toBeVisible();

  // The outline is #e11d48; look for it in a screenshot of the globe.
  const hasOutline = async (): Promise<boolean> => {
    const png = (await canvas.screenshot()).toString("base64");
    return page.evaluate(async (data) => {
      const bitmap = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${data}`)).blob(),
      );
      const surface = document.createElement("canvas");
      surface.width = bitmap.width;
      surface.height = bitmap.height;
      const context = surface.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, surface.width, surface.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 190 && pixels[i + 1] < 90 && pixels[i + 2] < 120) return true;
      }
      return false;
    }, png);
  };
  await expect.poll(hasOutline, { timeout: 15_000 }).toBe(true);
});

test("browses by type and by place without typing", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  await openMapSettings(page);
  await page.getByRole("button", { name: GLOBE }).click();
  const explorer = page.getByRole("dialog", { name: "Coordinate system of the map" });
  const tree = explorer.getByRole("tree");
  await expect(tree).toBeVisible();

  await tree.getByRole("treeitem", { name: /^By type/ }).click();
  await tree.getByRole("treeitem", { name: /^Projected/ }).click();
  await tree.getByRole("treeitem", { name: /^Transverse Mercator\s*\d+$/ }).click();
  // A branch of thousands of systems is windowed: only the rows in view are drawn.
  expect(await tree.getByRole("treeitem").count()).toBeLessThan(60);
  await expectAccessible(page, "crs-explorer-tree", testInfo);

  await tree.getByRole("treeitem", { name: /^Transverse Mercator\s*\d+$/ }).click();
  await tree.getByRole("treeitem", { name: /^By place/ }).click();
  // Clicking a group leaves focus in the search box, so the keyboard carries on
  // from there to a place and its systems.
  const search = explorer.getByRole("combobox", { name: "Search coordinate systems" });
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(explorer.getByRole("treeitem", { name: /EPSG:|ESRI:/ }).first()).toBeVisible();
  // A click on a system keeps it there too.
  await explorer
    .getByRole("treeitem", { name: /EPSG:|ESRI:/ })
    .first()
    .click();
  await expect(search).toBeFocused();
  // Also when a filter button had the focus: the keys must not stay on the button.
  await explorer.getByRole("button", { name: "All", exact: true }).click();
  await tree.getByRole("treeitem", { name: /EPSG:/ }).first().click();
  await expect(search).toBeFocused();
  // The star on a row hands the keys back too.
  await explorer.getByRole("button", { name: "All", exact: true }).focus();
  await tree.locator("button").first().click();
  await expect(search).toBeFocused();
  // On a short window the dialog scrolls the search box out of view. Taking the focus
  // back must not scroll to it, or the row leaves the pointer before the click lands.
  await page.setViewportSize({ width: 700, height: 420 });
  const closed = tree.locator(`[role="treeitem"][aria-expanded="false"]`).first();
  const target = explorer.locator(`[id="${await closed.getAttribute("id")}"]`);
  await explorer.getByRole("button", { name: "All", exact: true }).focus();
  await target.evaluate((row) => row.scrollIntoView({ block: "start" }));
  await expect(search).not.toBeInViewport();
  // A real press and release: locator.click() retries, which hides a row that moves.
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await expect(target).toHaveAttribute("aria-expanded", "true");
  await expect(search).toBeFocused();
});

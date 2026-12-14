import { expect, test, type Page } from "./test";
import { expectAccessible } from "./a11y";
import { bindMapLibreMap, dropGeoJson, layerRow, readFixture, waitForMap } from "./helpers";

/**
 * The axe sweep past the five screens `a11y.spec.ts` gates every pull request
 * on: the Add Data dialogs, the Vector and Raster panels' drop zones on hover
 * and drag-over, the Processing toolbox, the Style panel for a vector and a
 * raster layer, the Settings sections, the Project dialogs, Manage Plugins,
 * and an error toast (#2858). It runs nightly in `features`, because each
 * screen is a full-document scan over a WebGL app and together they would
 * more than double the per-commit a11y cost.
 *
 * Every network dependency is served by `page.route`, so a failure here is the
 * app's markup and not a flaky remote.
 */

const FIXTURE_TEXT = readFixture("smoke.geojson");

/** A 1x1 transparent PNG, served for every raster tile. */
const TILE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const TILE_HOST = "https://tiles.a11y.test";
const BROKEN_TILE_HOST = "https://broken-tiles.a11y.test";

/** Opens a toolbar menu and picks one of its items. */
async function openMenuItem(page: Page, menu: string, item: string): Promise<void> {
  await page.getByRole("button", { name: menu, exact: true }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

/** Closes the topmost dialog with Escape and waits for it to leave. */
async function closeDialog(page: Page, name: string): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name })).toHaveCount(0);
}

/**
 * Waits for the basemap style to finish loading. A map-control panel opened
 * before then (Add Data → Vector Layer) is hidden again as the style settles.
 */
async function waitForStyleLoaded(page: Page): Promise<void> {
  await bindMapLibreMap(page);
  await page.waitForFunction(() => window.__geolibreTestMap?.loaded(), undefined, {
    timeout: 60_000,
  });
}

/** Adds an XYZ raster layer through its Add Data dialog. */
async function addXyzLayer(page: Page, name: string, template: string): Promise<void> {
  await openMenuItem(page, "Add data", "XYZ layer");
  const dialog = page.getByRole("dialog", { name: "Add XYZ layer" });
  await dialog.getByRole("textbox", { name: "Layer name" }).fill(name);
  await dialog.getByRole("textbox", { name: "XYZ template or TileJSON URL" }).fill(template);
  await dialog.getByRole("button", { name: "Add layer" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(layerRow(page, name)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.route(`${TILE_HOST}/**`, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: TILE_PNG }),
  );
  await page.route(`${BROKEN_TILE_HOST}/**`, (route) =>
    route.fulfill({ status: 500, contentType: "text/plain", body: "tile server error" }),
  );
});

test("Add Data dialogs", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  await waitForStyleLoaded(page);

  // The vector and raster entries open map-control panels, not dialogs.
  await openMenuItem(page, "Add data", "Vector layer");
  await expect(page.locator(".geolibre-vector-panel")).toBeVisible();
  await expectAccessible(page, "add-vector-panel", testInfo);
  await page.locator(".geolibre-vector-panel").getByRole("button", { name: "Close panel" }).click();
  await expect(page.locator(".geolibre-vector-panel")).toBeHidden();

  await openMenuItem(page, "Add data", "Raster layer");
  await expect(page.locator(".geolibre-raster-panel")).toBeVisible();
  await expectAccessible(page, "add-raster-panel", testInfo);

  for (const [item, title] of [
    ["XYZ layer", "Add XYZ layer"],
    ["WMS layer", "Add WMS layer"],
    ["OGC API - Features", "Add OGC API - Features layer"],
  ] as const) {
    await openMenuItem(page, "Add data", item);
    await expect(page.getByRole("dialog", { name: title })).toBeVisible();
    await expectAccessible(page, `add-data-${item.toLowerCase().replace(/\W+/g, "-")}`, testInfo);
    await closeDialog(page, title);
  }
});

test("Add Data drop zones on hover and drag-over", async ({ page }, testInfo) => {
  // On hover and drag-over both panels color the drop zone's label with the
  // accent over a tint of that accent, which misses 4.5:1 in most themes, so
  // index.css keeps the label in the panel's text color. A maplibre-gl-vector
  // or maplibre-gl-raster bump that renames what it selects fails here (see
  // "drop-zone hover colors" in docs/maintenance.md). It scans the default
  // theme only, on purpose: the rules use the panel's text color in every
  // theme, and losing either rule, or its drag-over selector, already fails
  // the default theme's scans.
  test.setTimeout(240_000);
  // An error thrown by a handler the drag reaches leaves the class and the
  // scans intact, so collect uncaught page errors, from the first page load
  // on. collectPageProblems in e2e/helpers.ts would also fail this test on a
  // console error or a failed request unrelated to the drop zones; the smoke
  // test checks those.
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await waitForMap(page);
  await waitForStyleLoaded(page);

  // Soft, so a scan or step that fails first still reports the page errors
  // without them replacing its own failure.
  try {
    for (const [item, panelClass, zoneClass] of [
      ["Vector layer", "geolibre-vector-panel", "vector-control-dropzone"],
      ["Raster layer", "geolibre-raster-panel", "mlr-drop-zone"],
    ] as const) {
      await openMenuItem(page, "Add data", item);
      const panel = page.locator(`.${panelClass}`);
      const dropZone = panel.locator(`.${zoneClass}`);
      await expect(dropZone).toBeVisible();

      await dropZone.hover();
      await expectAccessible(page, `${zoneClass}-hover`, testInfo);

      // Off the drop zone first, so only the drag-over rule can recolor it. The
      // drag carries a DataTransfer, as a real one does: the event bubbles to
      // the shell's own drop handler, which reads it.
      const box = await panel.boundingBox();
      if (!box) throw new Error(`.${panelClass} has no layout box`);
      await page.mouse.move(box.x + 4, box.y + 4);
      await expect.poll(() => dropZone.evaluate((el) => el.matches(":hover"))).toBe(false);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      await dropZone.dispatchEvent("dragover", { dataTransfer });
      await expect(dropZone).toHaveClass(/(^|\s)dragover(\s|$)/);
      await expectAccessible(page, `${zoneClass}-dragover`, testInfo);

      await panel.getByRole("button", { name: "Close panel" }).click();
      await expect(panel).toBeHidden();
    }
  } finally {
    expect.soft(pageErrors, "uncaught page errors").toEqual([]);
  }
});

test("Processing toolbox", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  await dropGeoJson(page, "smoke", FIXTURE_TEXT);
  await expect(layerRow(page, "smoke")).toBeVisible();

  // A Vector tool opens the toolbox on that tool, with the layer picker shown.
  await page.getByRole("button", { name: "Processing", exact: true }).click();
  await page.getByRole("menuitem", { name: "Vector", exact: true }).click();
  await page.getByRole("menuitem", { name: "Geometry Processing", exact: true }).click();
  await page.getByRole("menuitem", { name: "Centroid Vector", exact: true }).click();
  const toolbox = page.getByRole("dialog", { name: "Whitebox toolbox" });
  await expect(toolbox.getByRole("heading", { name: "Centroid Vector" })).toBeVisible();
  await expectAccessible(page, "processing-vector-tool", testInfo);
  await closeDialog(page, "Whitebox toolbox");

  await openMenuItem(page, "Processing", "Whitebox toolbox");
  // "Search tools or describe a task" only when an AI endpoint is configured
  // (useWhiteboxSemanticSearch); CI builds have none, so match either label.
  await expect(toolbox.getByRole("textbox", { name: /^Search tools/ })).toBeVisible();
  await expectAccessible(page, "processing-whitebox-toolbox", testInfo);
});

test("Style panel for a vector and a raster layer", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  const stylePanel = page.getByRole("complementary", { name: "Layer style" });

  await dropGeoJson(page, "smoke", FIXTURE_TEXT);
  await layerRow(page, "smoke").getByRole("button", { name: "Open Style panel" }).click();
  // Smart auto-cartography styles the fixture's numeric `value` field as
  // graduated classes on drop, so the form has no single "Fill color" field;
  // wait for the panel itself, as the raster half below does.
  await expect(stylePanel.getByText("Style - smoke")).toBeVisible();
  await expectAccessible(page, "style-vector", testInfo);

  await addXyzLayer(page, "tiles", `${TILE_HOST}/{z}/{x}/{y}.png`);
  await layerRow(page, "tiles").getByRole("button", { name: "Open Style panel" }).click();
  await expect(stylePanel.getByText("Style - tiles")).toBeVisible();
  await expectAccessible(page, "style-raster", testInfo);
});

test("Settings sections", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  await openMenuItem(page, "Settings", "Map preferences");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const nav = dialog.getByRole("navigation");
  for (const section of [
    "Language",
    "Map",
    "Layout",
    "Appearance",
    "Interface",
    "Geocoding",
    "AI providers",
    "Environment",
    "Cloud storage",
    "Startup",
  ]) {
    await nav.getByRole("button", { name: section, exact: true }).click();
    await expectAccessible(page, `settings-${section}`, testInfo);
  }
});

test("Project dialogs: New Project, History, Print Layout", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  // Starter-project thumbnails are remote images; serve none so the scan
  // never waits on them (their alt text is what matters).
  await page.route("**/*.{png,jpg,jpeg,webp}", (route) =>
    route.request().url().startsWith(TILE_HOST) ? route.fallback() : route.abort(),
  );
  await waitForMap(page);

  await openMenuItem(page, "Project", "New…");
  const newProject = page.getByRole("dialog", { name: "New project" });
  await expect(newProject).toBeVisible();
  // The Examples section (#2884) starts collapsed; scan it open.
  const examples = newProject.getByRole("button", { name: "Examples" });
  await examples.click();
  await expect(examples).toHaveAttribute("aria-expanded", "true");
  await expectAccessible(page, "new-project", testInfo);
  await closeDialog(page, "New project");

  await openMenuItem(page, "Project", "History…");
  await expect(page.getByRole("dialog", { name: "Project history" })).toBeVisible();
  await expectAccessible(page, "project-history", testInfo);
  await closeDialog(page, "Project history");

  await openMenuItem(page, "Project", "Print layout…");
  await expect(page.getByRole("dialog", { name: "Print layout" })).toBeVisible();
  await expectAccessible(page, "print-layout", testInfo);
});

test("Manage plugins", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await page.route("https://plugins.geolibre.app/plugin-registry.json", (route) =>
    route.fulfill({
      json: [
        {
          id: "a11y-sample-plugin",
          name: "Sample Plugin",
          version: "1.0.0",
          manifestUrl: "https://example.com/a11y-sample-plugin/plugin.json",
          description: "A registry entry served by the accessibility test.",
          author: "GeoLibre",
          homepage: "https://example.com/a11y-sample-plugin",
          categories: ["Data"],
        },
      ],
    }),
  );
  await waitForMap(page);
  await openMenuItem(page, "Settings", "Manage plugins");
  const dialog = page.getByRole("dialog", { name: "Manage plugins" });
  await expect(dialog.getByRole("button", { name: "Install Sample Plugin" })).toBeVisible();
  await expectAccessible(page, "manage-plugins", testInfo);
});

test("error notification toast", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await waitForMap(page);
  // A tile server answering 500 is a map error the app reports as a toast.
  await addXyzLayer(page, "broken", `${BROKEN_TILE_HOST}/{z}/{x}/{y}.png`);
  const toast = page.locator('[data-testid="notification"][data-kind="error"]');
  await expect(toast).toBeVisible({ timeout: 30_000 });
  await expectAccessible(page, "error-toast", testInfo);
});

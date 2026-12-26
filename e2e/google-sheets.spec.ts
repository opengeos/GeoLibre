import { expect, test, type Page } from "./test";
import { bindMapLibreMap, layerRow, waitForMap } from "./helpers";

/**
 * Google Sheets: paste the link of a shared sheet into Add Data, get a layer
 * from its rows, and refresh it, by hand and on a timer, to see later edits.
 * This walks the path the unit tests cover in pieces, up to what MapLibre draws.
 *
 * Nothing here reaches Google: `serveSheet` gives the answers it would give.
 */

// As long as a real one, since the dialogs have to fit it.
const SHEET = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id-made-up-for-this-test-only0";
const LINK = `${SHEET}/edit?gid=42#gid=42`;
const LAYER = "Field stations - 2026";

/** A made-up sheet, which a test edits by changing its fields. */
interface Sheet {
  shared: boolean;
  columns: string[];
  rows: (string | number)[][];
  /** The addresses the app asked for. */
  requests: string[];
}

/** Answer the app's requests for `sheet` as Google does. */
async function serveSheet(page: Page, sheet: Sheet): Promise<void> {
  await page.route("https://docs.google.com/**", (route) => {
    sheet.requests.push(route.request().url());
    const cors = { "access-control-allow-origin": "*" };
    if (!sheet.shared) {
      // Google sends the browser to its sign-in page, which the app may not
      // read. This stand-in cannot be reached at all, which looks the same.
      const headers = { ...cors, location: "https://sign-in.invalid/" };
      return route.fulfill({ status: 302, headers });
    }
    return route.fulfill({
      headers: {
        ...cors,
        "access-control-expose-headers": "Content-Disposition",
        "content-type": "text/csv",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(LAYER)}.csv`,
      },
      body: [sheet.columns, ...sheet.rows].map((cells) => cells.join(",")).join("\n"),
    });
  });
}

/** Paste the sheet's link into the Add Data hub and open what it detects. */
async function pasteLink(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add data", exact: true }).click();
  await page.getByRole("menuitem", { name: "Quick add or paste URL…" }).click();
  const hub = page.getByRole("dialog", { name: "Add data or paste any URL" });
  await hub.getByRole("textbox").fill(LINK);
  await expect(hub.getByText("Google Sheet", { exact: true })).toBeVisible();
  await expect(hub.getByRole("textbox")).toBeInViewport({ ratio: 1 });
  await hub.getByRole("button", { name: "Open source" }).click();
}

/** The names of the stations drawn at these places, in the same order. */
function drawnAt(page: Page, places: [lon: number, lat: number][]): Promise<(string | null)[]> {
  return page.evaluate((lngLats) => {
    const map = window.__geolibreTestMap;
    if (!map || map.isMoving()) return [];
    return lngLats.map((lngLat) => {
      const { x, y } = map.project(lngLat);
      const station = map
        .queryRenderedFeatures([x, y])
        .find((feature) => typeof feature.properties?.station === "string");
      return (station?.properties?.station as string | undefined) ?? null;
    });
  }, places);
}

/** Choose an entry of the layer's actions menu. */
async function chooseAction(page: Page, name: string): Promise<void> {
  await layerRow(page, LAYER).getByRole("button", { name: "Layer actions" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

test("a shared sheet's link becomes a layer that follows edits to the sheet", async ({ page }) => {
  // The map redraws several times, which is slow with CI's software renderer.
  test.setTimeout(120_000);
  // With less motion the map jumps to the new layer instead of flying there.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const sheet: Sheet = {
    shared: true,
    columns: ["station", "lat", "lon", "level"],
    rows: [
      ["Harbour", 53.5, 9.5, 4],
      ["Bridge", 54.5, 11, 5],
      ["Lock", 52.5, 12.5, 6],
    ],
    requests: [],
  };
  await serveSheet(page, sheet);
  await waitForMap(page);

  await pasteLink(page);
  const form = page.getByRole("dialog", { name: "Add delimited text layer" });
  await expect(form.getByText("Retrieved 4 columns.")).toBeVisible();
  await expect(form.getByLabel("Delimited text URL")).toHaveValue(LINK);
  await form.getByRole("button", { name: "Add layer" }).click();
  await expect(layerRow(page, LAYER)).toBeVisible();
  await bindMapLibreMap(page);
  const places: [number, number][] = [
    [9.5, 53.5],
    [11, 54.5],
    [12.5, 52.5],
    [11, 53],
  ];
  await expect.poll(() => drawnAt(page, places)).toEqual(["Harbour", "Bridge", "Lock", null]);

  // By hand: one station has moved, and one is gone.
  sheet.rows = [
    ["Harbour", 53.5, 9.5, 4],
    ["Bridge", 53, 11, 5],
  ];
  await chooseAction(page, "Refresh");
  await expect.poll(() => drawnAt(page, places)).toEqual(["Harbour", null, null, "Bridge"]);

  // On a timer.
  await chooseAction(page, "Auto refresh");
  const settings = page.getByRole("dialog", { name: `${LAYER} auto refresh` });
  await settings.getByLabel("Interval", { exact: true }).selectOption({ label: "Custom" });
  await settings.getByLabel("Custom interval (seconds)").fill("1");
  await settings.getByRole("button", { name: "Apply" }).click();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  sheet.rows.push(["Lock", 52.5, 12.5, 6]);
  await expect.poll(() => drawnAt(page, places)).toEqual(["Harbour", null, "Lock", "Bridge"]);

  // A renamed column is reported, and the last rows stay on the map.
  sheet.columns[1] = "latitude";
  await expect(layerRow(page, LAYER)).toContainText("The source no longer has the column “lat”");
  expect(await drawnAt(page, places)).toEqual(["Harbour", null, "Lock", "Bridge"]);

  // Always the tab in the link, as CSV.
  expect([...new Set(sheet.requests)]).toEqual([`${SHEET}/export?format=csv&gid=42`]);
});

test("a sheet that is not shared says so, and can be read once it is", async ({ page }) => {
  const sheet: Sheet = {
    shared: false,
    columns: ["station", "lat", "lon"],
    rows: [["Harbour", 53.5, 9.5]],
    requests: [],
  };
  await serveSheet(page, sheet);
  await waitForMap(page);

  await pasteLink(page);
  const form = page.getByRole("dialog", { name: "Add delimited text layer" });
  await expect(form.getByText("Could not read this Google Sheet.")).toBeInViewport({ ratio: 1 });

  sheet.shared = true;
  await form.getByRole("button", { name: "Retrieve columns" }).click();
  await expect(form.getByText("Retrieved 3 columns.")).toBeVisible();
  await expect(form.getByText("Could not read this Google Sheet.")).toBeHidden();
});

import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "./test";
import { bindMapLibreMap, waitForMap, waitForMapLoaded } from "./helpers";

// `maplibre-stac.ts` builds its panel by hand and exports nothing to call, so the wiring between
// the catalog tree, the collection list and the search only exists here. An API is the half that
// has no tree at all: it answers item search itself, and offering a tree of its hierarchy would
// promise a way in that its endpoint does not honour.
const API = "https://api.stac.test/v1";
const PLANETARY_COMPUTER_API = "https://planetarycomputer.microsoft.com/api/stac/v1/";
const PRIVATE_PLANETARY_COMPUTER_COG =
  "https://ai4edataeuwest.blob.core.windows.net/private-cog/example.tif";

const COLLECTIONS = [
  {
    id: "sentinel-2",
    title: "Sentinel-2 L2A",
    extent: { spatial: { bbox: [[4, 50, 6, 52]] } },
  },
  {
    id: "landsat-9",
    title: "Landsat 9",
    extent: { spatial: { bbox: [[-114, 37, -109, 42]] } },
  },
];

function item(
  id: string,
  collection: string,
  assets: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "Feature",
    stac_version: "1.0.0",
    id,
    collection,
    bbox: [4, 50, 6, 52],
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [4, 50],
          [6, 50],
          [6, 52],
          [4, 52],
          [4, 50],
        ],
      ],
    },
    properties: { datetime: "2024-05-01T00:00:00Z" },
    assets,
    links: [],
  };
}

/** A STAC API that answers item search, and a hierarchy underneath it that must not be offered. */
async function serveApi(
  page: Page,
  searches: string[],
  assets: Record<string, unknown> = {},
): Promise<void> {
  await page.route("https://api.stac.test/**", async (route) => {
    const request = route.request();
    const url = request.url();
    const json = (body: unknown) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });

    if (url.endsWith("/collections")) return json({ collections: COLLECTIONS });
    if (url.includes("/search")) {
      const asked = request.postDataJSON() ?? {};
      searches.push(JSON.stringify(asked.collections ?? []));
      const collection = asked.collections?.[0] ?? "sentinel-2";
      return json({
        type: "FeatureCollection",
        features: [
          item(`${collection}-1`, collection, assets),
          item(`${collection}-2`, collection, assets),
        ],
        numberMatched: 2,
        links: [],
      });
    }
    return json({
      type: "Catalog",
      id: "api",
      title: "E2E STAC API",
      conformsTo: [
        "https://api.stacspec.org/v1.0.0/core",
        "https://api.stacspec.org/v1.0.0/item-search",
      ],
      links: [
        { rel: "data", href: `${API}/collections` },
        { rel: "search", href: `${API}/search`, method: "POST" },
        // An API may also advertise a hierarchy. It is not a way in: only the endpoint is.
        { rel: "child", href: `${API}/providers/ESA`, title: "ESA" },
      ],
    });
  });
}

test("asset options identify their format and whether they can be added", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches, {
    red: {
      href: "https://data.test/red.tif",
      type: "image/tiff",
      title: "Red Band",
    },
    boundaries: {
      href: "https://data.test/boundaries.geojson",
      type: "application/geo+json",
      title: "Boundaries",
    },
    tiles: {
      href: "https://data.test/tiles.pmtiles",
      type: "application/vnd.pmtiles",
      title: "Vector tiles",
    },
    data: {
      href: "https://data.test/data.parquet",
      type: "application/vnd.apache.parquet",
      title: "Dataset root",
    },
    metadata: { href: "https://data.test/metadata.bin", title: "Metadata" },
  });
  await waitForMap(page);
  await connect(page, API);

  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();

  // The card's "Assets" menu names itself and drops the asset list.
  const assets = page
    .getByRole("combobox")
    .filter({ hasText: /^Assets/ })
    .first();
  await expect(assets.getByRole("option")).toHaveText([
    "Assets",
    "Red Band — COG",
    "Boundaries — GeoJSON",
    "Vector tiles — PMTiles",
    "Dataset root — Parquet",
    "Metadata — Unknown format (not addable)",
  ]);
});

test("Planetary Computer COG assets are signed before raster reads", async ({ page }) => {
  const assetRequests: string[] = [];
  let signingRequests = 0;
  await page.route("https://planetarycomputer.microsoft.com/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

    if (url.pathname.endsWith("/api/sas/v1/sign")) {
      signingRequests += 1;
      expect(url.searchParams.get("href")).toBe(PRIVATE_PLANETARY_COMPUTER_COG);
      return json({
        href: `${PRIVATE_PLANETARY_COMPUTER_COG}?sp=r&sig=signed-for-test`,
        "msft:expiry": "2099-01-01T00:00:00Z",
      });
    }
    if (url.pathname.endsWith("/collections")) {
      return json({ collections: [{ id: "private-cog", title: "Private COG" }] });
    }
    if (url.pathname.endsWith("/search")) {
      return json({
        type: "FeatureCollection",
        features: [
          item("private-cog-1", "private-cog", {
            data: { href: PRIVATE_PLANETARY_COMPUTER_COG, type: "image/tiff" },
          }),
        ],
        numberMatched: 1,
        links: [],
      });
    }
    return json({
      type: "Catalog",
      id: "planetary-computer",
      title: "Planetary Computer",
      conformsTo: ["https://api.stacspec.org/v1.0.0/item-search"],
      links: [
        { rel: "data", href: `${PLANETARY_COMPUTER_API}collections` },
        { rel: "search", href: `${PLANETARY_COMPUTER_API}search`, method: "POST" },
      ],
    });
  });
  await page.route(`${PRIVATE_PLANETARY_COMPUTER_COG}**`, async (route) => {
    assetRequests.push(route.request().url());
    await route.fulfill({ status: 404, body: "fixture only checks the signed request" });
  });

  await waitForMap(page);
  await connect(page, PLANETARY_COMPUTER_API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page
    .locator("select")
    .filter({ has: page.locator('option[value="private-cog"]') })
    .selectOption("private-cog");
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByText(/Showing 1 of 1 items\./)).toBeVisible();
  // Choosing an asset from the "Assets" menu adds it straight away.
  await page
    .getByRole("combobox")
    .filter({ hasText: /^Assets/ })
    .first()
    .selectOption({ label: "data — COG" });

  await expect.poll(() => assetRequests.length).toBeGreaterThan(0);
  expect(signingRequests).toBe(1);
  const requestedAsset = new URL(assetRequests[0]);
  expect(requestedAsset.searchParams.get("sp")).toBe("r");
  expect(requestedAsset.searchParams.get("sig")).toBe("signed-for-test");
});

async function connect(page: Page, url: string): Promise<void> {
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("menuitem", { name: "Web services" }).click();
  await page.getByRole("menuitem", { name: "STAC catalogs" }).click();
  await page.getByPlaceholder("https://example.org/stac/").fill(url);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
}

test("an API is offered as a collection list, never as a tree", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  await waitForMap(page);
  await connect(page, API);

  await expect(page.getByText("E2E STAC API")).toBeVisible();
  const list = page.getByRole("listbox");
  await expect(list).toBeVisible();
  await expect(list.getByRole("option", { name: "Sentinel-2 L2A" })).toBeVisible();

  // The catalog advertises a child link; offering it would hand the user a branch this panel
  // cannot search, because the branch answers on its own endpoint rather than this one.
  await expect(page.getByRole("tree")).toBeHidden();
  await expect(page.getByRole("treeitem")).toHaveCount(0);
});

test("double-clicking a collection in the list searches it and moves the map", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  await waitForMap(page);
  await connect(page, API);

  await page.getByLabel("Limit search to the current map extent").uncheck();
  // The status bar's own reading of where the map is, so this asserts the view moved rather than
  // that some text somewhere changed.
  const view = async (): Promise<string> => {
    const text = (await page.locator("footer, [class*=status]").first().textContent()) ?? "";
    return /BBox:[^A-Z]*/.exec(text)?.[0] ?? "";
  };
  const bounds = async (): Promise<number[]> => {
    const text = (await page.locator("footer, [class*=status]").first().textContent()) ?? "";
    const found = /BBox: (-?[\d.]+), (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)/.exec(text);
    return found ? found.slice(1, 5).map(Number) : [];
  };
  const before = await view();
  const landsat = page.getByRole("option", { name: "Landsat 9" });
  await landsat.click();
  await landsat.dblclick();

  // The same gesture as in the tree, and it must reach the search on its own rather than leaving
  // the user to find the button.
  await expect(page.getByText(/Showing \d+ of \d+ items\./)).toBeVisible();
  expect(searches.at(-1)).toBe(JSON.stringify(["landsat-9"]));

  await expect.poll(async () => await view(), { timeout: 10_000 }).not.toBe(before);

  // Landsat's extent, not the items': the fixture returns items over Belgium precisely so a fit
  // to the results would fail this.
  const [west, south, east, north] = await bounds();
  expect(west).toBeLessThanOrEqual(-114);
  expect(east).toBeGreaterThanOrEqual(-109);
  expect(south).toBeLessThanOrEqual(37);
  expect(north).toBeGreaterThanOrEqual(42);
  expect(east - west).toBeLessThan(60);
});

test("connecting to an API after a static catalog clears the tree", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  await page.route("https://static.stac.test/**", async (route) => {
    // Clicking a collection reads it, so the child needs a document of its own — answering every
    // path with the catalog would nest a second copy of the same row under the first.
    const collection = route.request().url().includes("hazards");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        collection
          ? { type: "Collection", id: "hazards", links: [] }
          : {
              type: "Catalog",
              id: "static",
              title: "E2E Static",
              links: [
                {
                  rel: "child",
                  href: "./hazards/collection.json",
                  title: "Hazards",
                },
              ],
            },
      ),
    });
  });
  await waitForMap(page);
  await connect(page, "https://static.stac.test/catalog.json");

  const hazards = page.getByRole("treeitem", { name: "Hazards" });
  await expect(hazards).toBeVisible();
  await hazards.click();
  await expect(hazards).toHaveAttribute("aria-selected", "true");

  // A catalog the user has left must not leave its rows, or its selection, behind.
  await page.getByPlaceholder("https://example.org/stac/").fill(API);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByText("E2E STAC API")).toBeVisible();
  await expect(page.getByRole("tree")).toBeHidden();
  await expect(page.getByRole("treeitem")).toHaveCount(0);
});

test("Add rendering offers the combinations and indices an item has the bands for", async ({
  page,
}) => {
  const searches: string[] = [];
  const band = (name: string) => ({
    href: `https://data.test/${name}.tif`,
    type: "image/tiff",
    title: name,
    "eo:bands": [{ common_name: name }],
  });
  await serveApi(page, searches, {
    red: band("red"),
    green: band("green"),
    blue: band("blue"),
    nir: band("nir"),
  });
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );
  await waitForMap(page);
  await connect(page, API);

  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();

  // Only what red, green, blue and NIR can make: no SWIR combinations or indices.
  const rendering = page
    .getByRole("combobox")
    .filter({ hasText: /^Bands/ })
    .first();
  await expect(rendering.getByRole("option")).toHaveText([
    "Bands",
    "True color",
    "Color infrared (vegetation)",
    "NDVI (vegetation)",
    "NDWI (water, green/NIR)",
    "SAVI (soil-adjusted vegetation)",
    "EVI (enhanced vegetation)",
  ]);

  // Choosing one adds it straight away, as a layer named for the item and the rendering.
  await rendering.selectOption({ label: "NDVI (vegetation)" });
  const layers = page.getByRole("complementary", { name: "Layers" });
  await expect(layers.getByText(/NDVI \(vegetation\)/)).toBeVisible();
});

test("Mosaic results draws every result that has the bands as one layer", async ({ page }) => {
  const band = (name: string, scene: string) => ({
    href: `https://data.test/${scene}/${name}.tif`,
    type: "image/tiff",
    title: name,
    "eo:bands": [{ common_name: name }],
  });
  // Two results with the same bands, and a search that returns both of them.
  await page.route("https://api.stac.test/**", async (route) => {
    const url = route.request().url();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.endsWith("/collections")) return json({ collections: COLLECTIONS });
    if (url.includes("/search")) {
      const names = ["red", "green", "blue", "nir"];
      const assets = (scene: string) =>
        Object.fromEntries(names.map((name) => [name, band(name, scene)]));
      return json({
        type: "FeatureCollection",
        features: [
          item("scene-new", "sentinel-2", assets("new")),
          item("scene-skip", "sentinel-2", assets("skip")),
          item("scene-old", "sentinel-2", assets("old")),
        ],
        numberMatched: 3,
        links: [],
      });
    }
    return json({
      type: "Catalog",
      id: "api",
      title: "E2E STAC API",
      conformsTo: [
        "https://api.stacspec.org/v1.0.0/core",
        "https://api.stacspec.org/v1.0.0/item-search",
      ],
      links: [
        { rel: "data", href: `${API}/collections` },
        { rel: "search", href: `${API}/search`, method: "POST" },
      ],
    });
  });
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );
  await waitForMap(page);
  await connect(page, API);
  const mosaic = page.getByRole("combobox").filter({ hasText: /^Mosaic results/ });
  await expect(mosaic).toBeHidden();

  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByRole("checkbox", { name: "Select scene-new" })).toBeVisible();
  await expect(mosaic).toBeHidden();

  // One ticked result is nothing to combine; a second one is.
  await page.getByRole("checkbox", { name: "Select scene-new" }).check();
  await expect(mosaic).toBeHidden();
  await page.getByRole("checkbox", { name: "Select scene-old" }).check();

  // The files themselves can be mosaicked too, whatever their bands.
  await expect(mosaic.locator('optgroup[label="Files as they are"] option')).toHaveText([
    "red",
    "green",
    "blue",
    "nir",
  ]);

  await mosaic.selectOption({ label: "NDVI (vegetation)" });
  await expect(page.getByText(/Added a mosaic of 2 scenes/)).toBeVisible();
  const layers = page.getByRole("complementary", { name: "Layers" });
  await expect(layers.getByText(/Mosaic results: NDVI \(vegetation\) \(2\)/)).toBeVisible();

  // One layer: the first result on top, the second laid under it.
  const recipes = await liveRenderingRecipes(page);
  expect(recipes).toHaveLength(1);
  const [recipe] = recipes as Array<{ bands: Array<{ href: string }>; under: unknown[] }>;
  expect(recipe.bands.every((b) => b.href.includes("/new/"))).toBe(true);
  expect(recipe.under).toHaveLength(1);
  // The scene laid under it is the ticked one, not the one left out between them.
  const [below] = recipe.under as Array<{ bands: Array<{ href: string }> }>;
  expect(below.bands.every((b) => b.href.includes("/old/"))).toBe(true);
});

test("Load point clouds is offered for results with a cloud, and reports the ones that fail", async ({
  page,
}) => {
  const cloud = (id: string) => ({
    laz: {
      href: `https://data.test/${id}.laz`,
      type: "application/vnd.laszip",
      title: id,
    },
  });
  await page.route("https://api.stac.test/**", async (route) => {
    const url = route.request().url();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.endsWith("/collections")) return json({ collections: COLLECTIONS });
    if (url.includes("/search")) {
      return json({
        type: "FeatureCollection",
        features: [
          item("cloud-a", "sentinel-2", cloud("a")),
          item("cloud-b", "sentinel-2", cloud("b")),
          item("cloud-c", "sentinel-2", cloud("c")),
        ],
        numberMatched: 3,
        links: [],
      });
    }
    return json({
      type: "Catalog",
      id: "api",
      title: "E2E STAC API",
      conformsTo: [
        "https://api.stacspec.org/v1.0.0/core",
        "https://api.stacspec.org/v1.0.0/item-search",
      ],
      links: [
        { rel: "data", href: `${API}/collections` },
        { rel: "search", href: `${API}/search`, method: "POST" },
      ],
    });
  });
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );
  await waitForMap(page);
  await connect(page, API);
  const load = page.getByRole("button", { name: "Load point clouds" });
  await expect(load).toBeHidden();

  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByRole("checkbox", { name: "Select cloud-a" })).toBeVisible();
  await expect(load).toBeHidden();

  // Only the ticked results are tried.
  await page.getByRole("checkbox", { name: "Select cloud-a" }).check();
  await expect(load).toBeHidden();
  await page.getByRole("checkbox", { name: "Select cloud-c" }).check();

  // The files are not there, so nothing loads and the panel names what failed.
  await load.click();
  await expect(page.getByText(/Could not load: cloud-a, cloud-c/)).toBeVisible();
  await expect(load).toBeEnabled();
});

test("COPC results load as one tile set layer, or save as a .vpc", async ({ page }) => {
  // Without the save picker the app downloads the file, which the test can read.
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).showSaveFilePicker;
  });
  const cloud = (id: string) => ({
    copc: {
      href: `https://data.test/${id}.copc.laz`,
      type: "application/vnd.laszip+copc",
      title: id,
    },
  });
  await page.route("https://api.stac.test/**", async (route) => {
    const url = route.request().url();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.endsWith("/collections")) return json({ collections: COLLECTIONS });
    if (url.includes("/search")) {
      return json({
        type: "FeatureCollection",
        features: [
          item("cloud-a", "sentinel-2", cloud("a")),
          item("cloud-b", "sentinel-2", cloud("b")),
          item("cloud-c", "sentinel-2", cloud("c")),
        ],
        numberMatched: 3,
        links: [],
      });
    }
    return json({
      type: "Catalog",
      id: "api",
      title: "E2E STAC API",
      conformsTo: [
        "https://api.stacspec.org/v1.0.0/core",
        "https://api.stacspec.org/v1.0.0/item-search",
      ],
      links: [
        { rel: "data", href: `${API}/collections` },
        { rel: "search", href: `${API}/search`, method: "POST" },
      ],
    });
  });
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );
  await waitForMap(page);
  await connect(page, API);
  const load = page.getByRole("button", { name: "Load point clouds" });
  await expect(load).toBeHidden();

  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByRole("checkbox", { name: "Select cloud-a" })).toBeVisible();
  await expect(load).toBeHidden();

  await page.getByRole("checkbox", { name: "Select cloud-a" }).check();
  await page.getByRole("checkbox", { name: "Select cloud-c" }).check();

  // The same two results can be kept as a virtual point cloud file instead.
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save as .vpc" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("stac-point-clouds.vpc");
  const vpc = JSON.parse(await readFile((await saved.path()) ?? "", "utf8"));
  expect(vpc.type).toBe("FeatureCollection");
  expect(
    vpc.features.map((feature: { assets: { data: { href: string } } }) => feature.assets.data.href),
  ).toEqual(["https://data.test/a.copc.laz", "https://data.test/c.copc.laz"]);
  await expect(page.getByText("Saved a virtual point cloud of 2 tiles.")).toBeVisible();

  await load.click();
  await expect(page.getByText(/Added 2 point cloud tiles as one layer/)).toBeVisible();
  const layers = page.getByRole("complementary", { name: "Layers" });
  await expect(layers.getByText("STAC point clouds (2)")).toBeVisible();

  // The control paints the points, so the Style panel leads to its panel.
  await layers.getByRole("button", { name: /style/i }).first().click();
  await page.getByRole("button", { name: "Open LiDAR panel" }).click();
  await expect(page.getByText("Color By", { exact: true })).toBeVisible();

  // Tiles open only up close, long after the layer was added, so a failure is reported then.
  await waitForMapLoaded(page);
  await page.evaluate(() => window.__geolibreTestMap!.jumpTo({ center: [5, 51], zoom: 13 }));
  await expect(
    page.getByText("2 of 2 point cloud tiles in STAC point clouds (2) could not be opened."),
  ).toBeVisible();
});

test("Export script saves the search the panel describes", async ({ page }) => {
  // Without the save picker the app downloads the file, which the test can read.
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).showSaveFilePicker;
  });
  const searches: string[] = [];
  await serveApi(page, searches);
  await waitForMap(page);
  await connect(page, API);

  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("checkbox", { name: /Max cloud/ }).check();
  const menu = page.getByLabel(/Save this search as a script/);
  // The menu is in the results' bar: a search is exported once it has been seen to work.
  await expect(menu).toBeHidden();
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(menu).toBeVisible();
  const python = page.waitForEvent("download");
  await menu.selectOption("python");
  const script = await python;
  expect(script.suggestedFilename()).toBe("stac-search.py");
  const scriptPath = await script.path();
  expect(scriptPath).toBeTruthy();
  const text = await readFile(scriptPath as string, "utf8");
  expect(text).toContain("from pystac_client import Client");
  expect(text).toContain('CATALOG_URL = "https://api.stac.test/v1"');
  expect(text).toContain("max_items=");
  expect(text).toContain('filter_lang="cql2-json"');
  await expect(page.getByText("Saved the search as stac-search.py.")).toBeVisible();

  // A control changed after the search does not change what is exported: the results on screen
  // came from the search as it was.
  await page.getByRole("checkbox", { name: /Max cloud/ }).uncheck();
  const bash = page.waitForEvent("download");
  await menu.selectOption("bash");
  const shell = await bash;
  expect(shell.suggestedFilename()).toBe("stac-search.sh");
  const shellPath = await shell.path();
  expect(shellPath).toBeTruthy();
  expect(await readFile(shellPath as string, "utf8")).toContain("cql2-json");
});

test("the buffer and cloud cover limits are checkboxes that unlock a number", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  await waitForMap(page);
  await connect(page, API);

  for (const [name, fallback] of [
    [/Buffer points and lines/, "100"],
    [/Max cloud/, "10"],
  ] as const) {
    const check = page.getByRole("checkbox", { name });
    await expect(check).not.toBeChecked();
    const box = page.getByRole("spinbutton", { name });
    await expect(box).toBeDisabled();
    await expect(box).toHaveValue(fallback);
    await check.check();
    await expect(box).toBeEnabled();
  }
});

test("the sort order and the cloud cover limit share one row", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  await waitForMap(page);
  await connect(page, API);

  const sort = page.getByRole("combobox").filter({ hasText: "Server default" });
  const cloud = page.getByRole("checkbox", { name: /Max cloud/ });
  // The panel can be dragged narrow, and a row that only fits in a wide one is not one row.
  await sort.evaluate((select) => {
    select.closest("label")!.parentElement!.parentElement!.style.width = "300px";
  });
  const [sortBox, cloudBox] = await Promise.all([sort.boundingBox(), cloud.boundingBox()]);
  expect(sortBox).not.toBeNull();
  expect(cloudBox).not.toBeNull();
  // Side by side, cloud cover on the left: the checkbox sits inside the dropdown's vertical span.
  expect(cloudBox!.y).toBeGreaterThanOrEqual(sortBox!.y - 4);
  expect(cloudBox!.y).toBeLessThan(sortBox!.y + sortBox!.height);
  expect(sortBox!.x).toBeGreaterThan(cloudBox!.x + cloudBox!.width);
});

test("an item's Zoom, Assets, Bands and Download share one row, whatever the asset names", async ({
  page,
}) => {
  const searches: string[] = [];
  const band = (name: string, title: string) => ({
    href: `https://data.test/${name}.tif`,
    type: "image/tiff",
    title,
    "eo:bands": [{ common_name: name }],
  });
  await serveApi(page, searches, {
    red: band("red", "Aerosol optical thickness with a very long descriptive title (AOT)"),
    green: band("green", "Green"),
    blue: band("blue", "Blue"),
    nir: band("nir", "Near infrared, narrow band, 10 m"),
  });
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();

  const card = page.getByRole("button", { name: "Zoom", exact: true }).first().locator("..");
  const boxes = await Promise.all(
    [
      card.getByRole("button", { name: "Zoom", exact: true }),
      card.getByRole("combobox").filter({ hasText: /^Assets/ }),
      card.getByRole("combobox").filter({ hasText: /^Bands/ }),
      card.getByRole("combobox").filter({ hasText: /^Download/ }),
    ].map((control) => control.boundingBox()),
  );
  const panel = await card.boundingBox();
  for (const box of boxes) expect(box).not.toBeNull();
  const [zoom, ...menus] = boxes as NonNullable<(typeof boxes)[number]>[];
  for (const menu of menus) {
    // Same row as Zoom, and inside the card rather than spilling out of it.
    expect(Math.abs(menu.y - zoom.y)).toBeLessThan(8);
    expect(menu.x + menu.width).toBeLessThanOrEqual(panel!.x + panel!.width + 1);
  }
});

/**
 * The recipes of the STAC rendering sources on the live map, decoded from their tile URLs. This is
 * what the map is actually drawing from, as against what the store or the controls say.
 */
async function liveRenderingRecipes(page: Page): Promise<Array<Record<string, unknown>>> {
  await bindMapLibreMap(page);
  const urls = await page.evaluate(() => {
    const map = (window as unknown as { __geolibreTestMap?: { getStyle(): { sources: object } } })
      .__geolibreTestMap;
    const sources = Object.values(map?.getStyle().sources ?? {}) as Array<{ tiles?: string[] }>;
    return sources
      .flatMap((source) => source.tiles ?? [])
      .filter((url) => url.startsWith("stacrender://"));
  });
  return urls.map((url) => {
    const encoded = new URL(url.replace("{z}/{x}/{y}", "0/0/0")).searchParams.get("s");
    return JSON.parse(encoded ?? "{}") as Record<string, unknown>;
  });
}

test("a band rendering has the Edit raster style entry, and its style editor", async ({ page }) => {
  const searches: string[] = [];
  const band = (name: string) => ({
    href: `https://data.test/${name}.tif`,
    type: "image/tiff",
    title: name,
    "eo:bands": [{ common_name: name }],
  });
  await serveApi(page, searches, {
    red: band("red"),
    green: band("green"),
    blue: band("blue"),
    nir: band("nir"),
  });
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();

  const bands = page
    .getByRole("combobox")
    .filter({ hasText: /^Bands/ })
    .first();
  await bands.selectOption({ label: "NDVI (vegetation)" });
  const row = page.locator('[data-testid="layer-row"][data-layer-name$="NDVI (vegetation)"]');
  await expect(row).toBeVisible();

  // The same entry a COG layer has, opening a style editor made for this kind of layer.
  await row.locator('button[aria-label="Layer actions"]').click();
  await page.getByRole("menuitem", { name: "Edit raster style…" }).click();
  const editor = page.getByTestId("stac-rendering-style");
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel("Color ramp")).toHaveValue("BrBG");

  // An edit is kept: the ramp survives the editor being closed and opened again.
  await editor.getByLabel("Color ramp").selectOption("RdYlGn");
  await page.waitForTimeout(800);
  await editor
    .locator("xpath=ancestor::aside[1]")
    .getByRole("button", { name: /Collapse/ })
    .click();
  await expect(editor).toBeHidden();
  await row.locator('button[aria-label="Layer actions"]').click();
  await page.getByRole("menuitem", { name: "Edit raster style…" }).click();
  await expect(page.getByTestId("stac-rendering-style").getByLabel("Color ramp")).toHaveValue(
    "RdYlGn",
  );

  // The map itself is drawing from the edited recipe, not only the store and the controls.
  await expect
    .poll(async () => (await liveRenderingRecipes(page)).map((recipe) => recipe.style))
    .toEqual([{ ramp: "RdYlGn" }]);

  // An undo puts the map and the controls back, which the edit alone never had to do.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Undo/ }).click();
  await expect
    .poll(async () => (await liveRenderingRecipes(page)).map((recipe) => recipe.style))
    .toEqual([undefined]);
  await expect(page.getByTestId("stac-rendering-style").getByLabel("Color ramp")).toHaveValue(
    "BrBG",
  );
});

test("a colour composite's style editor offers brightness and gamma, not a ramp", async ({
  page,
}) => {
  const searches: string[] = [];
  const band = (name: string) => ({
    href: `https://data.test/${name}.tif`,
    type: "image/tiff",
    title: name,
    "eo:bands": [{ common_name: name }],
  });
  await serveApi(page, searches, { red: band("red"), green: band("green"), blue: band("blue") });
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  await page
    .getByRole("combobox")
    .filter({ hasText: /^Bands/ })
    .first()
    .selectOption({ label: "True color" });
  const row = page.locator('[data-testid="layer-row"][data-layer-name$="True color"]');
  await row.locator('button[aria-label="Layer actions"]').click();
  await page.getByRole("menuitem", { name: "Edit raster style…" }).click();
  const editor = page.getByTestId("stac-rendering-style");
  await expect(editor.getByText("Brightness")).toBeVisible();
  await expect(editor.getByText("Gamma")).toBeVisible();
  await expect(editor.getByLabel("Color ramp")).toHaveCount(0);
});

test("changing the sort order re-orders the results already on screen", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  // Registered after the fixture, so it answers first: three items, out of date order.
  await page.route("https://api.stac.test/**/search", (route) => {
    const dated = (id: string, datetime: string) => ({
      ...item(id, "sentinel-2"),
      properties: { datetime },
    });
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        type: "FeatureCollection",
        features: [
          dated("item-old", "2024-01-01T00:00:00Z"),
          dated("item-new", "2024-03-01T00:00:00Z"),
          dated("item-mid", "2024-02-01T00:00:00Z"),
        ],
        numberMatched: 3,
        links: [],
      }),
    });
  });
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  const order = async (): Promise<string[]> =>
    page.getByText(/^item-(old|mid|new)$/).allTextContents();
  await expect.poll(order).toEqual(["item-old", "item-new", "item-mid"]);

  const sort = page.getByRole("combobox", { name: /Sort by date/ });
  // No new search is made: the same results fall into the order asked for.
  await sort.selectOption({ label: "Newest first" });
  await expect.poll(order).toEqual(["item-new", "item-mid", "item-old"]);
  await sort.selectOption({ label: "Oldest first" });
  await expect.poll(order).toEqual(["item-old", "item-mid", "item-new"]);
  // And the server's own order comes back when asked for.
  await sort.selectOption({ label: "Server default" });
  await expect.poll(order).toEqual(["item-old", "item-new", "item-mid"]);
});

test("typing a bbox lets go of the search shape, and a cancelled draw resets its tool", async ({
  page,
}) => {
  const searches: string[] = [];
  await serveApi(page, searches);
  await waitForMap(page);
  await connect(page, API);

  // A point on the map becomes the search shape.
  await page.getByRole("button", { name: "Point", exact: true }).click();
  await page.locator(".maplibregl-canvas").click({ position: { x: 300, y: 300 } });
  await expect(page.getByText(/Searching within Point/)).toBeVisible();
  const clearShape = page.getByRole("button", { name: "Clear shape" });
  await expect(clearShape).toBeEnabled();

  // A bbox typed afterwards is what the user means now, so the shape does not silently win.
  await page.getByLabel(/Bounding box/).fill("0, 0, 1, 1");
  await expect(page.getByText("Search shape cleared.")).toBeVisible();
  await expect(clearShape).toBeDisabled();

  // A point draw cancelled by the bbox button, and a bbox draw begun after it, must not leave the
  // Point tool believing it is the one drawing: its next click starts a point, not switches off.
  const cursor = () =>
    page.locator(".maplibregl-canvas").evaluate((canvas) => (canvas as HTMLElement).style.cursor);
  await page.getByRole("button", { name: "Point", exact: true }).click();
  await expect.poll(cursor).toBe("crosshair");
  await page.getByRole("button", { name: "Draw bbox on map" }).click();
  await expect.poll(cursor).toBe("");
  await page.getByRole("button", { name: "Draw bbox on map" }).click();
  await expect(page.getByRole("button", { name: "Cancel drawing" })).toBeVisible();
  await page.getByRole("button", { name: "Point", exact: true }).click();
  await expect.poll(cursor).toBe("crosshair");

  // Enter in a field of the panel is for that field; it does not end the drawing.
  await page.getByLabel(/Bounding box/).focus();
  await page.keyboard.press("Enter");
  await expect.poll(cursor).toBe("crosshair");
  // And Enter with nothing drawn yet leaves it open too.
  await page.locator(".maplibregl-canvas").hover({ position: { x: 200, y: 200 } });
  await page.keyboard.press("Enter");
  await expect.poll(cursor).toBe("crosshair");
});

test("every menu on a result has a name of its own", async ({ page }) => {
  const searches: string[] = [];
  await serveApi(page, searches, {
    data: { href: "https://data.test/data.tif", type: "image/tiff", title: "Data" },
  });
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  // Named for what they do, not by whichever option happens to be selected.
  await expect(page.getByRole("combobox", { name: "Download" }).first()).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: /Add one of this item's assets/ }).first(),
  ).toBeVisible();
});

/** An API whose two results each hold their own copy of a file with the same name. */
async function serveTwoScenes(page: Page): Promise<void> {
  await serveApi(page, []);
  await page.route("https://api.stac.test/v1/search**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        type: "FeatureCollection",
        features: ["scene-a", "scene-b"].map((id) =>
          item(id, "sentinel-2", {
            data: { href: `https://data.test/${id}/shape.geojson`, type: "application/geo+json" },
          }),
        ),
        numberMatched: 2,
        links: [],
      }),
    }),
  );
  await page.route("https://data.test/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/geo+json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { from: route.request().url() },
            geometry: { type: "Point", coordinates: [5, 51] },
          },
        ],
      }),
    }),
  );
}

/** Searches the two scenes and returns once their cards are listed. */
async function searchTwoScenes(page: Page): Promise<void> {
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByRole("checkbox", { name: "Select scene-a" })).toBeVisible();
}

test("the results per page box sets how many a search asks for", async ({ page }) => {
  await serveApi(page, []);
  const limits: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/search") && request.method() === "POST")
      limits.push(request.postDataJSON()?.limit);
  });
  await waitForMap(page);
  await connect(page, API);
  const box = page.getByLabel("Results per page");
  await expect(box).toHaveValue("20");
  await page.getByLabel("Limit search to the current map extent").uncheck();

  await box.fill("50");
  await page.getByRole("button", { name: "Search items" }).click();
  await expect.poll(() => limits).toEqual([50]);

  // More than a server page may hold is brought down to the most allowed.
  await box.fill("500");
  await page.getByRole("button", { name: "Search items" }).click();
  await expect.poll(() => limits).toEqual([50, 100]);
  await expect(box).toHaveValue("100");
});

test("ticked results are added to the map together", async ({ page }) => {
  await serveTwoScenes(page);
  await searchTwoScenes(page);
  const addSelected = page.getByRole("combobox", {
    name: "Add one asset of every selected item to the map",
  });
  await expect(addSelected).toBeHidden();

  await page.getByRole("checkbox", { name: "Select scene-a" }).check();
  await expect(page.getByText("1 selected")).toBeVisible();
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await expect(page.getByRole("checkbox", { name: "Select scene-b" })).toBeChecked();
  await expect(page.getByText("2 selected")).toBeVisible();

  await addSelected.selectOption("data");
  await expect(page.getByText("Added 2 assets to the map.")).toBeVisible();

  // A new search starts with nothing ticked.
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByRole("checkbox", { name: "Select scene-a" })).not.toBeChecked();
  await expect(addSelected).toBeHidden();
});

test("ticked results download into a chosen folder under distinct names", async ({ page }) => {
  // A stand-in for the browser's folder picker that keeps what is written in the page.
  await page.addInitScript(() => {
    const files: Record<string, string> = {};
    Object.assign(window, {
      __downloaded: files,
      showDirectoryPicker: async () => ({
        name: "picked-folder",
        async getFileHandle(name: string, options?: { create?: boolean }) {
          if (!(name in files)) {
            if (!options?.create) throw new DOMException("missing", "NotFoundError");
            files[name] = "";
          }
          return {
            async createWritable() {
              let text = "";
              return {
                async write(data: Uint8Array) {
                  text += new TextDecoder().decode(data);
                },
                async close() {
                  files[name] = text;
                },
                async abort() {},
              };
            },
          };
        },
        async removeEntry(name: string) {
          delete files[name];
        },
      }),
    });
  });
  await serveTwoScenes(page);
  await searchTwoScenes(page);
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await page.getByRole("button", { name: "Download to folder…" }).click();
  await expect(page.getByText("Downloaded 2 files to picked-folder.")).toBeVisible();

  const files = await page.evaluate(
    () => (window as unknown as { __downloaded: Record<string, string> }).__downloaded,
  );
  expect(Object.keys(files).sort()).toEqual(["scene-a_shape.geojson", "scene-b_shape.geojson"]);
  expect(files["scene-b_shape.geojson"]).toContain("scene-b/shape.geojson");
});

test("a search with no results shows no selection bar", async ({ page }) => {
  await serveApi(page, []);
  await page.route("https://api.stac.test/v1/search**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        type: "FeatureCollection",
        features: [],
        numberMatched: 0,
        links: [],
      }),
    }),
  );
  await waitForMap(page);
  await connect(page, API);
  await page.getByLabel("Limit search to the current map extent").uncheck();
  await page.getByRole("button", { name: "Search items" }).click();
  await expect(page.getByText("No STAC items matched these filters.")).toBeVisible();
  await expect(page.getByText("Select all")).toBeHidden();
});

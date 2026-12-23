import { expect, test } from "./test";
import { bindMapLibreMap, waitForMapLoaded } from "./helpers";

/**
 * A virtual point cloud (`.vpc`) lists the COPC or EPT tiles of a dataset. Opening one by address
 * adds a single layer, and the tiles open only as the map reaches them.
 */
test("a .vpc link loads as one tile set layer and reports tiles that fail to open", async ({
  page,
}) => {
  const tile = (name: string, bbox: number[]) => ({
    type: "Feature",
    stac_version: "1.0.0",
    id: name,
    bbox,
    geometry: null,
    properties: { datetime: "2024-01-01T00:00:00Z" },
    links: [],
    assets: {
      data: { href: `https://data.test/${name}.copc.laz`, type: "application/vnd.laszip+copc" },
    },
  });
  await page.route("https://vpc.test/county.vpc", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        type: "FeatureCollection",
        features: [tile("a", [4.99, 50.99, 5.0, 51.0]), tile("b", [5.0, 51.0, 5.01, 51.01])],
      }),
    }),
  );
  await page.route("https://data.test/**", (route) =>
    route.fulfill({ status: 404, body: "fixture only" }),
  );

  await page.goto(`/?data=${encodeURIComponent("https://vpc.test/county.vpc")}`);
  await bindMapLibreMap(page);
  await waitForMapLoaded(page);
  const layers = page.getByRole("complementary", { name: "Layers" });
  await expect(layers.getByText("county.vpc", { exact: true })).toBeVisible({ timeout: 30_000 });

  await page.evaluate(() => window.__geolibreTestMap!.jumpTo({ center: [5, 51], zoom: 13 }));
  await expect(
    page.getByText("2 of 2 point cloud tiles in county.vpc could not be opened."),
  ).toBeVisible();
});

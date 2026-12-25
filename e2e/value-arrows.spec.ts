import { expect, test, type Page } from "./test";
import { dropGeoJson, layerRow, waitForMap, waitForMapLoaded } from "./helpers";

/**
 * Arrows sized by a value: each feature gets an arrow that is as long as its
 * value is large, and points by the value's sign or by a bearing field. The
 * unit tests check the style that reaches the map. This looks for the arrows in
 * the map's picture, because their images are only drawn once the map asks for
 * them, and compares them with the legend that says how long they are.
 */

const TOWNS = {
  Alder: { lng: -100, change: 100, from: 0 },
  Birch: { lng: -96, change: -50, from: 0 },
  Cedar: { lng: -92, change: 0, from: 90 },
};
const LAT = 37;

const TOWNS_TEXT = JSON.stringify({
  type: "FeatureCollection",
  features: Object.entries(TOWNS).map(([name, { lng, change, from }]) => ({
    type: "Feature",
    properties: { name, change, from },
    geometry: { type: "Point", coordinates: [lng, LAT] },
  })),
});

/** The default colors of a positive and a negative arrow. */
const POSITIVE = [37, 99, 235];
const NEGATIVE = [234, 88, 12];

/** How many pixels from a town a color reaches in a direction, up to 100. */
async function reach(
  page: Page,
  town: keyof typeof TOWNS,
  degrees: number,
  color: number[],
): Promise<number> {
  return page.evaluate(
    ({ position, degrees, color }) => {
      const map = window.__geolibreTestMap!;
      const canvas = map.getCanvas();
      const picture = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d")!;
      picture.drawImage(canvas, 0, 0);
      const scale = canvas.width / canvas.getBoundingClientRect().width;
      const start = map.project(position);
      const angle = (degrees * Math.PI) / 180;
      let farthest = 0;
      for (let distance = 1; distance <= 100; distance++) {
        // An arrow's tip is narrow, so look a pixel to each side of the line too.
        for (const side of [-1, 0, 1]) {
          const x = start.x + distance * Math.sin(angle) + side * Math.cos(angle);
          const y = start.y - distance * Math.cos(angle) + side * Math.sin(angle);
          const pixel = picture.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1);
          const difference = color.reduce(
            (sum, value, i) => sum + Math.abs(value - pixel.data[i]),
            0,
          );
          if (difference < 60) farthest = distance;
        }
      }
      return farthest;
    },
    { position: [TOWNS[town].lng, LAT] as [number, number], degrees, color },
  );
}

/** Waits for an arrow of a length. Its color stops a little short of the sharp tip. */
async function expectArrow(
  page: Page,
  town: keyof typeof TOWNS,
  degrees: number,
  color: number[],
  length: number,
): Promise<void> {
  const name = `${town}'s arrow at ${degrees} degrees`;
  await expect
    .poll(async () => Math.abs((await reach(page, town, degrees, color)) - (length - 2)), {
      message: name,
    })
    .toBeLessThanOrEqual(2);
}

test("draws an arrow by each feature's value, as long as the legend says", async ({ page }) => {
  await waitForMap(page);
  await waitForMapLoaded(page);
  // Without a basemap, only the layer changes the picture.
  await page.getByRole("button", { name: "Hide background", exact: true }).click();
  await dropGeoJson(page, "towns", TOWNS_TEXT);
  const towns = layerRow(page, "towns");
  await expect(towns).toBeVisible();
  await towns.getByRole("button", { name: "Open Style panel" }).click();
  await page.evaluate((center) => window.__geolibreTestMap!.jumpTo({ center, zoom: 4.5 }), [
    TOWNS.Birch.lng,
    LAT,
  ] as [number, number]);

  await page.getByLabel("Derived geometry", { exact: true }).selectOption("arrow");
  await page.getByLabel("Value field", { exact: true }).selectOption("change");
  // The field's largest value gets the longest arrow, 48 pixels.
  await expect(page.getByLabel("Longest at value", { exact: true })).toHaveValue("100");
  await expectArrow(page, "Alder", 60, POSITIVE, 48);
  await expectArrow(page, "Birch", -60, NEGATIVE, 24);
  for (const color of [POSITIVE, NEGATIVE]) {
    for (const degrees of [60, -60]) expect(await reach(page, "Cedar", degrees, color)).toBe(0);
  }

  await page.getByRole("button", { name: "Controls", exact: true }).click();
  await page.getByRole("menuitem", { name: "Legend", exact: true }).click();
  const legend = page.locator(".geolibre-legend-panel");
  await expect(legend).toContainText("change");
  const arrows = legend.locator("img");
  await expect(arrows).toHaveCount(4);
  const lengths = await arrows.evaluateAll((images) => images.map((image) => image.clientWidth));
  // As long as on the map, and a pixel of light edge at each end.
  expect(lengths).toEqual([50, 26, 26, 50]);

  // A larger scale shortens every arrow.
  await page.getByLabel("Longest at value", { exact: true }).fill("200");
  await expectArrow(page, "Alder", 60, POSITIVE, 24);

  // Birch's is negative, so it points away from where Alder's does.
  await page.getByLabel("Longest at value", { exact: true }).fill("100");
  await page.getByLabel("Direction", { exact: true }).selectOption("bearing");
  await page.getByLabel("Bearing field (degrees from north)", { exact: true }).selectOption("from");
  await expectArrow(page, "Alder", 0, POSITIVE, 48);
  await expectArrow(page, "Birch", 180, NEGATIVE, 24);
});

const PROJECT_PATH = "/hidden-towns.geolibre.json";

test("a click among arrows finds the nearest of their hidden points", async ({ page, baseURL }) => {
  const project = {
    version: "0.2.0",
    name: "Hidden towns",
    mapView: { center: [TOWNS.Birch.lng, LAT], zoom: 4.5, bearing: 0, pitch: 0 },
    layers: [
      {
        id: "towns",
        name: "towns",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: {
          fillOpacity: 0,
          strokeWidth: 0,
          // The towns are 129 pixels apart, so each one's circle reaches over the next one's.
          circleRadius: 100,
          geometryGenerator: "arrow",
          geometryGeneratorArrowProperty: "change",
          geometryGeneratorArrowMaxValue: 100,
        },
        metadata: {},
        geojson: JSON.parse(TOWNS_TEXT),
      },
    ],
  };
  await page.route(
    (url) => url.pathname === PROJECT_PATH,
    (route) => route.fulfill({ json: project }),
  );
  await waitForMap(page, `/?project=${baseURL}${PROJECT_PATH}`);
  await waitForMapLoaded(page);

  const popup = page.locator(".geolibre-identify-popup");
  for (const tool of [
    layerRow(page, "towns").getByRole("button", { name: "Identify features", exact: true }),
    page.getByRole("button", { name: "Identify visible layers", exact: true }),
  ]) {
    await tool.click();
    const alder = await page.evaluate(
      (position) => {
        const map = window.__geolibreTestMap!;
        const { left, top } = map.getCanvas().getBoundingClientRect();
        const { x, y } = map.project(position);
        return { x: left + x, y: top + y };
      },
      [TOWNS.Alder.lng, LAT] as [number, number],
    );
    // Birch's circle lies on top here, but Alder is nearer.
    await page.mouse.click(alder.x + 40, alder.y);
    await expect(popup).toContainText("Alder");
    await expect(popup).not.toContainText("Birch");
  }
});

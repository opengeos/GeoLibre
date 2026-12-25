import { expect, test, type Page } from "./test";
import { bindMapLibreMap } from "./helpers";

// The right side of a Layer Swipe is a second map, given a copy of the main
// map's style. A style names GeoLibre's own symbols but does not carry their
// images, so the second map has to draw them itself.

// Route by pathname so the ?project= page URL is not intercepted as JSON.
const PROJECT_PATH = "/swipe-symbols.geolibre.json";
const STYLE_PATH = "/swipe-symbols-style.json";

const STYLE = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#eef2f6" } }],
};

const town = (lng: number) => ({
  type: "Feature",
  properties: {},
  geometry: { type: "Point", coordinates: [lng, 5] },
});

const zone = (west: number) => ({
  type: "Feature",
  properties: {},
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [west, -6],
        [west + 4, -6],
        [west + 4, -2],
        [west, -2],
        [west, -6],
      ],
    ],
  },
});

const layer = (name: string, features: unknown[], style: Record<string, unknown>) => ({
  id: name.toLowerCase(),
  name,
  type: "geojson",
  source: { type: "geojson" },
  visible: true,
  opacity: 1,
  style,
  metadata: {},
  geojson: { type: "FeatureCollection", features },
});

/** One feature of each layer either side of the slider, with both layers on both sides. */
const project = (baseURL: string) => ({
  version: "0.2.0",
  name: "Swipe symbols",
  mapView: { center: [0, 0], zoom: 4, pitch: 0, bearing: 0 },
  basemapStyleUrl: `${baseURL}${STYLE_PATH}`,
  layers: [
    layer("Zones", [zone(-7), zone(3)], {
      geometryGenerator: "centroid",
      invertedFillEnabled: true,
      lineDecoration: "arrow",
    }),
    layer("Towns", [town(-5), town(5)], { markerEnabled: true, markerShape: "star" }),
  ],
  plugins: {
    activePluginIds: ["maplibre-gl-swipe"],
    settings: {
      "maplibre-gl-swipe": {
        leftLayers: ["towns", "zones"],
        rightLayers: ["towns", "zones"],
      },
    },
  },
});

/** How many features a style layer draws on the main map and on the second one. */
async function drawnOnBothMaps(page: Page, layerId: string): Promise<number[]> {
  return page.evaluate((id) => {
    const main = window.__geolibreTestMap as any;
    const swipe = main._controls.find(
      (control: any) => typeof control.getComparisonMap === "function",
    );
    return [main, swipe?.getComparisonMap()].map((map) =>
      map?.getLayer(id) ? map.queryRenderedFeatures({ layers: [id] }).length : -1,
    );
  }, layerId);
}

test("draws markers on both sides of the swipe and lists layers by name", async ({
  page,
  baseURL,
}) => {
  await page.route(
    (url) => url.pathname === STYLE_PATH,
    (route) => route.fulfill({ json: STYLE }),
  );
  await page.route(
    (url) => url.pathname === PROJECT_PATH,
    (route) => route.fulfill({ json: project(baseURL!) }),
  );
  // Not `waitForMap`, which expects one map canvas: the swipe adds a second.
  await page.goto(`/?project=${baseURL}${PROJECT_PATH}`);
  await bindMapLibreMap(page);

  await expect
    .poll(() => drawnOnBothMaps(page, "layer-towns-marker"), { timeout: 30_000 })
    .toEqual([2, 2]);

  // The panel lists every style layer, so the ones a style option adds beside a
  // layer's own (a mask, decorations, generated shapes) need a name as well.
  await page.getByRole("button", { name: "Expand Layer swipe", exact: true }).click();
  const rows = page.locator(".geolibre-docked-map-control .swipe-layer-list").first();
  await expect(rows.locator("label")).toHaveText([
    "Towns",
    "Zones Derived points",
    "Zones Line decorations",
    "Zones Lines",
    "Zones Inverted fill",
    "Background",
  ]);
});

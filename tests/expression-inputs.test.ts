import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as viteHooks from "./helpers/vite-hooks";

registerHooks(viteHooks);

const { standardExpressionVariables } =
  await import("../apps/geolibre-desktop/src/lib/expression-inputs");

test("@map_scale is the scale of the map at its zoom and latitude", () => {
  const mapScale = (zoom: number, centerLat: number) =>
    standardExpressionVariables({
      projectName: "",
      layerName: "",
      featureCount: 0,
      zoom,
      centerLat,
    }).find((variable) => variable.token === "@map_scale")?.value;

  // On the equator a pixel covers 78271.517 m at zoom 0, and it is 0.28 mm wide.
  assert.equal(mapScale(0, 0), 279541132);
  assert.equal(mapScale(10, 0), 272989);
  assert.equal(mapScale(10, 60), 136495);
});

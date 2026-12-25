import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import * as viteHooks from "./helpers/vite-hooks";

registerHooks(viteHooks);

describe("@geolibre/map lazy canvas loaders", () => {
  it("loads the Mapbox, ArcGIS and Cesium canvases on demand without eager barrel exports", async () => {
    const mapPackage = (await import("@geolibre/map")) as Record<string, unknown>;

    for (const omitted of [
      "MapboxCanvas",
      "ArcgisCanvas",
      "CesiumCanvas",
      "MapboxEngine",
      "ArcgisEngine",
      "CesiumEngine",
    ]) {
      assert.equal(omitted in mapPackage, false, `${omitted} should not be eagerly exported`);
    }

    const { loadMapboxCanvas, loadArcgisCanvas, loadCesiumCanvas } = await import("@geolibre/map");
    const [mapboxModule, arcgisModule, cesiumModule] = await Promise.all([
      loadMapboxCanvas(),
      loadArcgisCanvas(),
      loadCesiumCanvas(),
    ]);

    assert.equal(typeof mapboxModule.MapboxCanvas, "function");
    assert.equal(typeof arcgisModule.ArcgisCanvas, "function");
    // CesiumCanvas is wrapped in React.memo, which produces a React component object.
    assert.equal(typeof cesiumModule.CesiumCanvas, "object");
    assert.ok(cesiumModule.CesiumCanvas !== null);
  });
});

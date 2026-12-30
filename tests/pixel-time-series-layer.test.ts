import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPixelTimeSeriesLayer } from "../apps/geolibre-desktop/src/lib/pixel-time-series-layer";
import { geojsonLayer } from "./helpers/layer-fixtures";

// The shell loads the pixel time series tool once a layer passes this check.
describe("isPixelTimeSeriesLayer", () => {
  it("accepts the mirror of a raster Time Slider source", () => {
    const metadata = { sourceKind: "time-slider" };
    assert.equal(isPixelTimeSeriesLayer(geojsonLayer({ type: "raster", metadata })), true);
    assert.equal(isPixelTimeSeriesLayer(geojsonLayer({ type: "geojson", metadata })), false);
  });

  it("accepts a data cube bound to its own time dimension", () => {
    const timeBinding = { kind: "selector", dimension: "time", min: 0, max: 11 };
    assert.equal(
      isPixelTimeSeriesLayer(geojsonLayer({ type: "zarr", metadata: { timeBinding } })),
      true,
    );
  });

  it("leaves out other layers, filtered by time or not", () => {
    assert.equal(isPixelTimeSeriesLayer(geojsonLayer({ type: "raster", metadata: {} })), false);
    const timeBinding = { property: "date", min: 0, max: 11 };
    assert.equal(isPixelTimeSeriesLayer(geojsonLayer({ metadata: { timeBinding } })), false);
  });
});

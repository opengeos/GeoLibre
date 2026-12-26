import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  type GeoLibreLayer,
  getActiveMeanRadiusMeters,
  setActiveEllipsoidId,
} from "@geolibre/core";
import { computeCellAreasSqm } from "../apps/geolibre-desktop/src/lib/change-detection-workflow";
import { destinationPoint, distanceMeters } from "../apps/geolibre-desktop/src/lib/cogo";
import { gcpResidualsMeters } from "../apps/geolibre-desktop/src/lib/georeference";
import {
  measurePixelArea,
  pixelAreaSquareMeters,
  savedRasterAttributeTable,
  tablePixelAreaM2,
} from "../apps/geolibre-desktop/src/lib/raster-attribute-table";
import {
  briefingRadiusForViewport,
  radiusToBounds,
} from "../apps/geolibre-desktop/src/lib/spatial-briefing";

/** Metres per degree along a great circle of the Moon, whose radius is 1737.4 km. */
const MOON_DEGREE = (1_737_400 * Math.PI) / 180;

function near(actual: number | null, expected: number, tolerance = 0.003): void {
  assert.ok(
    actual !== null && Math.abs(actual / expected - 1) <= tolerance,
    `${actual} is not ${expected}`,
  );
}

describe("measurements on the Moon", () => {
  beforeEach(() => setActiveEllipsoidId("moon"));
  afterEach(() => setActiveEllipsoidId("earth"));

  it("places COGO legs at their length", () => {
    assert.equal(getActiveMeanRadiusMeters(), 1_737_400);
    const [lng, lat] = destinationPoint([10, 0], 0, 1000);
    near(lat, 1000 / MOON_DEGREE);
    assert.equal(lng, 10);
    near(distanceMeters([10, 0], [10, 1]), MOON_DEGREE);
  });

  it("measures control point residuals", () => {
    const fit = { a: 0.001, b: 0, c: 10, d: 0, e: -0.001, f: 50 };
    const { rms } = gcpResidualsMeters(fit, [{ px: 0, py: 0, lng: 10, lat: 50.001 }]);
    near(rms, MOON_DEGREE / 1000);
  });

  it("measures the pixels of a geographic raster, and keeps those of a projected one", () => {
    const pixel = { resX: 0.01, resY: 0.01, originY: 0.5, height: 100 };
    near(
      pixelAreaSquareMeters({ ...pixel, geoKeys: { GTModelTypeGeoKey: 2 } }),
      (0.01 * MOON_DEGREE) ** 2,
    );
    const projected = { ...pixel, resX: 30, resY: 30, geoKeys: { GTModelTypeGeoKey: 1 } };
    assert.equal(pixelAreaSquareMeters(projected), 900);
  });

  it("converts the pixel area of a stored table when the body changes", () => {
    const pixel = { resX: 0.01, resY: 0.01, originY: 0.5, height: 100 };
    const stored = (geoKeys: Record<string, unknown>) => {
      const rows = [{ value: 1, count: 3, label: "1", color: "#ff0000" }];
      const rasterAttributeTable = { band: 1, rows, ...measurePixelArea({ ...pixel, geoKeys }) };
      const layer = { metadata: { rasterAttributeTable } } as unknown as GeoLibreLayer;
      const table = savedRasterAttributeTable(layer);
      assert.ok(table);
      return table;
    };
    const geographic = stored({ GTModelTypeGeoKey: 2 });
    const projected = stored({ GTModelTypeGeoKey: 1 });
    near(tablePixelAreaM2(geographic), (0.01 * MOON_DEGREE) ** 2);
    setActiveEllipsoidId("earth");
    near(tablePixelAreaM2(geographic), 1_239_214);
    assert.equal(tablePixelAreaM2(projected), 0.0001);
    // A table saved before the body was recorded keeps its area.
    assert.equal(tablePixelAreaM2({ pixelAreaM2: 900 }), 900);
  });

  it("measures the cells of change detection", () => {
    near(computeCellAreasSqm([0, -0.5, 1, 0.5], 100, 100)[50], (0.01 * MOON_DEGREE) ** 2);
  });

  it("searches the whole radius around an explained area", () => {
    const [west, south, east, north] = radiusToBounds([10, 0], 1500);
    near(((north - south) / 2) * MOON_DEGREE, 1500);
    near(((east - west) / 2) * MOON_DEGREE, 1500);
    // 15% of the shorter side of the view.
    near(briefingRadiusForViewport([10, 0, 11, 1]), 0.15 * MOON_DEGREE);
    near(briefingRadiusForViewport(null, 10), (360 * MOON_DEGREE) / 2 ** 13, 0.005);
  });
});

it("keeps the measurements on Earth", () => {
  setActiveEllipsoidId("earth");
  near(distanceMeters([10, 0], [10, 1]), 111_195);
  near(computeCellAreasSqm([0, -0.5, 1, 0.5], 100, 100)[50], 1_230_907);
  assert.equal(briefingRadiusForViewport(null, 10), Math.round(40_000_000 / 2 ** 13));
  const [, south, , north] = radiusToBounds([10, 0], 1500);
  near(north - south, 3000 / 111_320);
});

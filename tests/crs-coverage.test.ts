import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  coverageCenter,
  coverageFeature,
  coverageIsDrawable,
  coverageFitBounds,
  coverageWidth,
} from "../apps/geolibre-desktop/src/lib/crs-coverage";

describe("coverageFeature", () => {
  it("closes the ring and follows meridians and parallels", () => {
    const feature = coverageFeature([-10, 0, 10, 8], 2);
    assert.equal(feature.geometry.type, "Polygon");
    const ring = (feature.geometry as GeoJSON.Polygon).coordinates[0];
    assert.deepEqual(ring[0], ring[ring.length - 1]);
    // Every vertex lies on an edge of the box: no corner-to-corner chord.
    for (const [lng, lat] of ring) {
      assert.ok(
        lng === -10 || lng === 10 || lat === 0 || lat === 8,
        `${lng},${lat} is off the box`,
      );
    }
    // A 20° edge at 2° spacing is densified.
    assert.ok(ring.length >= 4 * 4);
  });

  it("splits a box that crosses the antimeridian in two at 180°", () => {
    const feature = coverageFeature([170, -20, -170, -10], 5);
    assert.equal(feature.geometry.type, "MultiPolygon");
    const [east, west] = (feature.geometry as GeoJSON.MultiPolygon).coordinates;
    const lngs = (rings: number[][][]) => rings[0].map(([lng]) => lng);
    assert.equal(Math.min(...lngs(east)), 170);
    assert.equal(Math.max(...lngs(east)), 180);
    assert.equal(Math.min(...lngs(west)), -180);
    assert.equal(Math.max(...lngs(west)), -170);
  });

  it("handles a box with no width or height", () => {
    const ring = (coverageFeature([5, 5, 5, 5]).geometry as GeoJSON.Polygon).coordinates[0];
    assert.ok(ring.every(([lng, lat]) => lng === 5 && lat === 5));
  });
});

describe("coverage measures", () => {
  it("measures a crossing box the short way round", () => {
    assert.equal(coverageWidth([170, 0, -170, 1]), 20);
    assert.equal(coverageWidth([-10, 0, 10, 1]), 20);
  });

  it("gives a fit box that a map accepts across the antimeridian", () => {
    assert.deepEqual(coverageFitBounds([170, -20, -170, -10]), [
      [170, -20],
      [190, -10],
    ]);
    assert.deepEqual(coverageFitBounds([-10, 0, 10, 8]), [
      [-10, 0],
      [10, 8],
    ]);
  });

  it("centres a crossing box on the antimeridian", () => {
    assert.deepEqual(coverageCenter([170, -20, -170, -10]), [-180, -15]);
    assert.deepEqual(coverageCenter([-10, 0, 10, 8]), [0, 4]);
  });
});

describe("coverageFeature on bounds that are not whole numbers", () => {
  it("closes the ring exactly (EPSG:2040)", () => {
    const geometry = coverageFeature([-6, 4.92, -2.48, 10.46]).geometry;
    const ring = (geometry as { coordinates: number[][][] }).coordinates[0];
    assert.deepEqual(ring[0], ring[ring.length - 1]);
    assert.ok(ring.some(([lng, lat]) => lng === -6 && lat === 4.92));
  });
});

describe("coverageFeature step", () => {
  it("refuses a step that is not positive", () => {
    assert.throws(() => coverageFeature([0, 0, 1, 1], 0), RangeError);
    assert.throws(() => coverageFeature([0, 0, 1, 1], Number.NaN), RangeError);
  });
});

describe("coverageIsDrawable", () => {
  it("refuses a box wholly beyond the Web Mercator latitude limit", () => {
    assert.equal(coverageIsDrawable([-180, -90, 180, -88]), false); // EPSG:3293
    assert.equal(coverageIsDrawable([-180, 86, 180, 90]), false);
  });

  it("keeps a box that only reaches into the polar cap", () => {
    assert.equal(coverageIsDrawable([-180, 60, 180, 90]), true);
    assert.equal(coverageIsDrawable([-180, -90, 180, -60]), true);
    assert.equal(coverageIsDrawable([-75.59, -2.51, -72.58, 11.82]), true);
  });
});

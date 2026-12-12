import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeClassTransitionMatrix,
  computeSpectralChangeStats,
  extractChangePolygons,
} from "@geolibre/core";

describe("change-detection", () => {
  it("computes spectral delta stats, ignores NoData, and vectorizes connected change clusters", () => {
    // 4x2 grid: 2x2 gain block on the left, 1 isolated noise pixel, 1 Float32 NoData (-9999.9) pixel
    const before = new Float32Array([0.1, 0.1, 0.5, 0.5, 0.1, 0.1, 0.5, -9999.9]);
    const after = new Float32Array([0.6, 0.6, 0.5, 0.1, 0.6, 0.6, 0.5, 0.8]);

    const stats = computeSpectralChangeStats(before, after, {
      threshold: 0.2,
      nodata: -9999.9,
      cellAreaSqm: 100,
    });

    assert.equal(stats.validPixels, 7);
    assert.equal(stats.gainPixels, 4);
    assert.equal(stats.lossPixels, 1);
    assert.equal(stats.changedPixels, 5);
    assert.equal(stats.changedAreaSqm, 500);
    assert.ok(Number.isNaN(stats.delta[7]));

    // minClusterPixels = 2 keeps the 4-pixel gain cluster and drops the 1-pixel loss speck
    const polys = extractChangePolygons(stats.mask, stats.delta, 4, 2, [0, 0, 4, 2], {
      minClusterPixels: 2,
      cellAreaSqm: 100,
    });
    assert.equal(polys.features.length, 1);
    assert.equal(polys.features[0].properties?.direction, "gain");
    assert.equal(polys.features[0].properties?.pixels, 4);
    assert.deepEqual(polys.features[0].geometry.coordinates[0][0], [0, 0]);
    assert.deepEqual(polys.features[0].geometry.coordinates[0][2], [2, 2]);
  });

  it("computes discrete land-cover transition matrices", () => {
    const before = new Uint8Array([1, 1, 2, 2, 0]);
    const after = new Uint8Array([1, 3, 2, 1, 3]);
    const matrix = computeClassTransitionMatrix(before, after, {
      nodata: 0,
      cellAreaSqm: 900,
      classLabels: { 1: "Forest", 2: "Crop", 3: "Urban" },
    });

    assert.equal(matrix.validPixels, 4);
    assert.equal(matrix.changedPixels, 2);
    assert.equal(matrix.percentChanged, 50);
    const forestToUrban = matrix.transitions.find((t) => t.fromClass === 1 && t.toClass === 3);
    assert.ok(forestToUrban);
    assert.equal(forestToUrban.fromLabel, "Forest");
    assert.equal(forestToUrban.toLabel, "Urban");
    assert.equal(forestToUrban.areaSqm, 900);
  });
});

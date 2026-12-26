import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { latLonBoxArea } from "@geolibre/core";
import type { Feature, Polygon } from "geojson";
import {
  runClassTransitionAnalysis,
  runContinuousChangeDetection,
} from "../apps/geolibre-desktop/src/lib/change-detection-workflow";

type Box = [west: number, south: number, east: number, north: number];

function box([west, south, east, north]: Box, before: number, after: number): Feature<Polygon> {
  const ring = [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ];
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [ring] },
    properties: { before, after },
  };
}

const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual / expected - 1) < 1e-9, `${actual} is not ${expected}`);

describe("change detection areas", () => {
  // Two boxes of 10° x 10°. The one at 60° N is about half as large as the one at the equator.
  const south: Box = [0, 0, 10, 10];
  const north: Box = [0, 50, 10, 60];
  const features = [box(south, 1, 2), box(north, 5, 5)];
  const options = {
    beforeFeatures: features,
    afterFeatures: features,
    beforeField: "before",
    afterField: "after",
    gridSize: 60,
  };
  const southArea = latLonBoxArea(...south);
  const southShare = southArea / (southArea + latLonBoxArea(...north));

  it("measures changes at their own latitude", () => {
    const { stats, polygons } = runContinuousChangeDetection({ ...options, threshold: 0.5 });
    near(stats.changedAreaSqm, southArea);
    near(stats.percentChanged, southShare * 100);
    assert.equal(polygons.features.length, 1);
    near(polygons.features[0].properties?.areaSqm, southArea);
  });

  it("measures class transitions at their own latitude", () => {
    const { matrix } = runClassTransitionAnalysis(options);
    near(matrix.percentChanged, southShare * 100);
    assert.deepEqual(
      matrix.transitions.map((t) => [t.fromClass, t.toClass]),
      [
        [1, 2],
        [5, 5],
      ],
    );
    near(matrix.transitions[0].areaSqm, southArea);
    near(matrix.transitions[0].shareOfValid, southShare);
  });

  it("measures cells smaller than one square metre", () => {
    const plot: Box = [10, 45, 10.0001, 45.0001];
    const parking = [box(plot, 1, 2)];
    const { stats } = runContinuousChangeDetection({
      ...options,
      beforeFeatures: parking,
      afterFeatures: parking,
      threshold: 0.5,
    });
    near(stats.changedAreaSqm, latLonBoxArea(...plot));
  });
});

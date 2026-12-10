import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Geometry } from "geojson";
import { geometryContainsPoint } from "../packages/map/src/geometry-hit";

const square: Geometry = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
      [0, 0],
    ],
  ],
};

describe("geometryContainsPoint on polygon boundaries", () => {
  // A synchronous identify click landing exactly on a polygon edge must hit
  // the feature; ray casting alone uses a half-open rule and drops some edges.
  it("hits a click on the right edge", () => {
    assert.equal(geometryContainsPoint(square, [2, 1], 0), true);
  });

  it("hits a click on the top edge", () => {
    assert.equal(geometryContainsPoint(square, [1, 2], 0), true);
  });

  it("hits a click on a corner", () => {
    assert.equal(geometryContainsPoint(square, [2, 2], 0), true);
  });

  it("hits a click on a diagonal edge regardless of ring winding", () => {
    const ring: [number, number][] = [
      [-0.7, -0.7],
      [0.3, 0.3],
      [-0.7, 0.3],
      [-0.7, -0.7],
    ];
    const forward: Geometry = { type: "Polygon", coordinates: [ring] };
    const reversed: Geometry = { type: "Polygon", coordinates: [[...ring].reverse()] };
    assert.equal(geometryContainsPoint(forward, [0.1, 0.1], 0), true);
    assert.equal(geometryContainsPoint(reversed, [0.1, 0.1], 0), true);
  });

  it("still rejects points outside the polygon, even within point/line tolerance", () => {
    assert.equal(geometryContainsPoint(square, [3, 1], 0), false);
    assert.equal(geometryContainsPoint(square, [1, -0.2], 0), false);
    assert.equal(geometryContainsPoint(square, [2.01, 1], 0.02), false);
  });

  it("still rejects points inside a hole, even near a hole edge with tolerance", () => {
    const donut: Geometry = {
      type: "Polygon",
      coordinates: [
        square.coordinates[0],
        [
          [0.5, 0.5],
          [0.5, 1.5],
          [1.5, 1.5],
          [1.5, 0.5],
          [0.5, 0.5],
        ],
      ],
    };
    assert.equal(geometryContainsPoint(donut, [1, 1], 0), false);
    assert.equal(geometryContainsPoint(donut, [0.51, 1], 0.02), false);
    assert.equal(geometryContainsPoint(donut, [1.5, 1], 0), true);
  });
});

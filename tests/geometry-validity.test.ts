// Geometry validity checks during editing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import {
  createValidityChecker,
  MAX_CHECKED_RING_VERTICES,
  sameValidityReport,
  segmentIntersection,
  validateFeatureCollection,
  validateGeometry,
  validateRing,
} from "../packages/plugins/src/plugins/geo-editor-validity";
import {
  getGeometryValidityReport,
  provideGeoEditorRuntime,
  subscribeGeometryValidity,
} from "../packages/plugins/src/geo-editor-state";

const feature = (id: string, geometry: Feature["geometry"]): Feature => ({
  type: "Feature",
  id,
  properties: {},
  geometry,
});
const collection = (features: Feature[]): FeatureCollection => ({
  type: "FeatureCollection",
  features,
});

// A square around a city block and the same vertices as a bow-tie.
const SQUARE: Polygon = {
  type: "Polygon",
  coordinates: [
    [
      [42.55, 16.9],
      [42.56, 16.9],
      [42.56, 16.91],
      [42.55, 16.91],
      [42.55, 16.9],
    ],
  ],
};
const BOW_TIE: Polygon = {
  type: "Polygon",
  coordinates: [
    [
      [42.55, 16.9],
      [42.56, 16.91],
      [42.56, 16.9],
      [42.55, 16.91],
      [42.55, 16.9],
    ],
  ],
};

describe("geometry validity", () => {
  it("accepts valid points, lines and polygons", () => {
    assert.deepEqual(validateGeometry(SQUARE), []);
    assert.deepEqual(validateGeometry({ type: "Point", coordinates: [42.55, 16.9] }), []);
    assert.deepEqual(
      validateGeometry({
        type: "LineString",
        coordinates: [
          [42.55, 16.9],
          [42.56, 16.91],
        ],
      }),
      [],
    );
    // A self-crossing line is valid (not simple, but allowed).
    assert.deepEqual(
      validateGeometry({
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 1],
          [1, 0],
          [0, 1],
        ],
      }),
      [],
    );
    // Polygon with a proper hole; triangle (minimum ring).
    assert.deepEqual(
      validateGeometry({
        type: "Polygon",
        coordinates: [
          SQUARE.coordinates[0],
          [
            [42.552, 16.902],
            [42.552, 16.905],
            [42.555, 16.905],
            [42.555, 16.902],
            [42.552, 16.902],
          ],
        ],
      }),
      [],
    );
    assert.deepEqual(
      validateRing([
        [0, 0],
        [1, 0],
        [0, 1],
        [0, 0],
      ]),
      [],
    );
    assert.deepEqual(validateGeometry(null), []);
  });

  it("accepts XYZ and XYZM positions and rejects five numbers or non-numbers", () => {
    assert.deepEqual(
      validateGeometry({
        type: "LineString",
        coordinates: [
          [42.5, 16.9, 0, 0],
          [42.6, 16.95, 0, 1234.5],
        ],
      }),
      [],
    );
    assert.deepEqual(
      validateGeometry({
        type: "Polygon",
        coordinates: [
          [
            [0, 0, 1],
            [1, 0, 1],
            [1, 1, 1],
            [0, 1, 1],
            [0, 0, 1],
          ],
        ],
      }),
      [],
    );
    assert.equal(
      validateGeometry({ type: "Point", coordinates: [1, 2, 3, 4, 5] })[0]?.code,
      "invalid-coordinate",
    );
    assert.equal(
      validateGeometry({ type: "Point", coordinates: [1, Number.NaN] })[0]?.code,
      "invalid-coordinate",
    );
  });

  it("flags a self-intersecting (bow-tie) ring at the crossing point", () => {
    const issues = validateGeometry(BOW_TIE);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].code, "self-intersection");
    assert.equal(issues[0].ring, 0);
    assert.ok(Math.abs(issues[0].location![0] - 42.555) < 1e-9);
    assert.ok(Math.abs(issues[0].location![1] - 16.905) < 1e-9);
  });

  it("flags open rings, repeated vertices, spikes, touching vertices and too few points", () => {
    assert.deepEqual(
      validateRing([
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]).map((issue) => issue.code),
      ["ring-not-closed"],
    );
    assert.deepEqual(
      validateRing([
        [0, 0],
        [1, 0],
        [1, 0],
        [1, 1],
        [0, 1],
        [0, 0],
      ]).map((issue) => issue.code),
      ["duplicate-vertex"],
    );
    // Spike: the ring goes out along an edge and folds straight back.
    const spike = validateRing([
      [0, 0],
      [1, 0],
      [2, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ]);
    assert.ok(
      spike.some((issue) => issue.code === "self-intersection"),
      JSON.stringify(spike),
    );
    // A vertex touching a non-adjacent edge.
    const touch = validateRing([
      [0, 0],
      [2, 0],
      [2, 2],
      [1, 0],
      [0, 2],
      [0, 0],
    ]);
    assert.deepEqual(
      touch.map((issue) => [issue.code, issue.location]),
      [["self-intersection", [1, 0]]],
      "one problem per location, not one per edge pair that meets there",
    );
    assert.deepEqual(
      validateRing([
        [0, 0],
        [1, 1],
        [0, 0],
      ]).map((issue) => issue.code),
      ["too-few-points"],
    );
    assert.deepEqual(
      validateGeometry({
        type: "LineString",
        coordinates: [
          [0, 0],
          [0, 0],
        ],
      }).map((i) => i.code),
      ["too-few-points"],
    );
    assert.deepEqual(
      validateGeometry({ type: "Point", coordinates: [Number.NaN, 1] }).map((i) => i.code),
      ["invalid-coordinate"],
    );
  });

  it("flags a hole that crosses the shell and reports the part of a multipolygon", () => {
    const crossing = validateGeometry({
      type: "Polygon",
      coordinates: [
        SQUARE.coordinates[0],
        [
          [42.555, 16.905],
          [42.555, 16.92],
          [42.565, 16.92],
          [42.565, 16.905],
          [42.555, 16.905],
        ],
      ],
    });
    assert.deepEqual(
      crossing.map((issue) => issue.code),
      ["ring-crossing"],
    );
    const multi = validateGeometry({
      type: "MultiPolygon",
      coordinates: [SQUARE.coordinates, BOW_TIE.coordinates],
    });
    assert.equal(multi.length, 1);
    assert.equal(multi[0].part, 1);
  });

  it("intersects segments including touching and collinear cases", () => {
    assert.deepEqual(segmentIntersection([0, 0], [2, 2], [0, 2], [2, 0]), [1, 1]);
    assert.equal(segmentIntersection([0, 0], [1, 0], [0, 1], [1, 1]), null);
    assert.deepEqual(segmentIntersection([0, 0], [2, 0], [1, 0], [1, 1]), [1, 0]);
    assert.ok(segmentIntersection([0, 0], [2, 0], [1, 0], [3, 0]));
  });

  it("skips the quadratic passes above the vertex cap and counts the ring", () => {
    // A ring around a circle whose vertices 1 and 3 are swapped crosses itself.
    const crossed = (n: number): Polygon => {
      const ring: number[][] = [];
      for (let i = 0; i < n; i += 1) {
        const t = (2 * Math.PI * i) / n;
        ring.push([Math.cos(t), Math.sin(t)]);
      }
      [ring[1], ring[3]] = [ring[3], ring[1]];
      ring.push(ring[0]);
      return { type: "Polygon", coordinates: [ring] };
    };
    assert.equal(validateGeometry(crossed(50))[0]?.code, "self-intersection");
    const big = crossed(MAX_CHECKED_RING_VERTICES + 10);
    assert.deepEqual(validateGeometry(big), []);
    const report = validateFeatureCollection(collection([feature("big", big)]));
    assert.deepEqual(report.invalidFeatures, []);
    assert.equal(report.uncheckedRings, 1);
    assert.equal(
      validateFeatureCollection(collection([feature("small", crossed(50))])).uncheckedRings,
      0,
    );
    // The linear checks still run on a large ring.
    const open = structuredClone(big);
    open.coordinates[0].pop();
    assert.equal(validateGeometry(open)[0]?.code, "ring-not-closed");
  });

  it("re-validates only the features whose geometry changed", () => {
    const check = createValidityChecker();
    const bowTie: Polygon = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [2, 2],
          [2, 0],
          [0, 2],
          [0, 0],
        ],
      ],
    };
    const square: Polygon = {
      type: "Polygon",
      coordinates: [
        [
          [10, 10],
          [11, 10],
          [11, 11],
          [10, 11],
          [10, 10],
        ],
      ],
    };
    const first = check(collection([feature("a", bowTie), feature("b", square)]));
    assert.deepEqual(first.invalidFeatures, ["a"]);
    const again = check(collection([feature("a", bowTie), feature("b", square)]));
    assert.equal(again.issues[0], first.issues[0], "an unchanged feature keeps its issue objects");
    assert.ok(sameValidityReport(first, again));
    const edited = check(collection([feature("a", bowTie), feature("b", bowTie)]));
    assert.deepEqual(edited.invalidFeatures, ["a", "b"]);
    assert.equal(edited.issues[0], first.issues[0]);
    const removed = check(collection([feature("b", square)]));
    assert.deepEqual(removed.invalidFeatures, []);
    assert.equal(removed.checkedFeatures, 1);
    const cleared = check(null);
    assert.equal(cleared.checkedFeatures, 0);
    assert.equal(cleared.uncheckedRings, 0);
  });

  it("reports per feature and compares reports structurally", () => {
    const collection: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        feature("a", SQUARE),
        feature("b", BOW_TIE),
        { ...feature("c", BOW_TIE), id: undefined },
      ],
    };
    const report = validateFeatureCollection(collection);
    assert.equal(report.checkedFeatures, 3);
    assert.deepEqual(report.invalidFeatures, ["b", "2"]);
    assert.deepEqual(
      report.issues.map((issue) => [issue.featureKey, issue.code]),
      [
        ["b", "self-intersection"],
        ["2", "self-intersection"],
      ],
    );
    assert.ok(sameValidityReport(report, validateFeatureCollection(collection)));
    assert.ok(
      !sameValidityReport(
        report,
        validateFeatureCollection({ ...collection, features: [feature("a", SQUARE)] }),
      ),
    );
    assert.deepEqual(
      validateFeatureCollection({ type: "FeatureCollection", features: [] }).issues,
      [],
    );
  });

  it("surfaces the editor's report through the state proxy", () => {
    const report = validateFeatureCollection({
      type: "FeatureCollection",
      features: [feature("b", BOW_TIE)],
    });
    let validityListener: (() => void) | null = null;
    const runtime = {
      getGeometryEditTargetLayerId: () => null,
      getLastGeometryEditEnd: () => null,
      isGeoEditorUsingRightClick: () => false,
      subscribeGeometryEdit: () => () => {},
      getGeometryValidityReport: () => report,
      subscribeGeometryValidity: (listener: () => void) => {
        validityListener = listener;
        return () => {
          validityListener = null;
        };
      },
      startLayerGeometryEdit: async () => false,
      selectGeometryEditFeature: () => false,
      endLayerGeometryEdit: async () => {},
      isGeoEditorAvailableForImport: () => false,
      addFeatureToGeoEditor: async () => false,
      getGeoEditorFeatureCount: () => 0,
      hasViewImportBaseline: () => false,
      loadViewFeaturesIntoEditor: async () => {
        throw new Error("unused");
      },
      buildEditorSaveCollection: () => null,
    };
    let notified = 0;
    const unsubscribe = subscribeGeometryValidity(() => {
      notified += 1;
    });
    provideGeoEditorRuntime(runtime as unknown as Parameters<typeof provideGeoEditorRuntime>[0]);
    assert.equal(notified, 1);
    assert.equal(getGeometryValidityReport(), report);
    validityListener!();
    assert.equal(notified, 2);
    unsubscribe();
  });
});

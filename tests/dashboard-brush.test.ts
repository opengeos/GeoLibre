import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bboxIntersectsExtent,
  BLANK_CATEGORY_LABEL,
  collectBrushedFeatureIds,
  computeGeometryBBox,
  filterSpatialRows,
  resolveFeatureHighlightId,
  toGeoArrowBrushPredicates,
  type SpatialChartRow,
} from "../apps/geolibre-desktop/src/lib/dashboard-brush";

describe("dashboard-brush", () => {
  it("computes bounding boxes across GeoJSON geometry types", () => {
    assert.deepEqual(
      computeGeometryBBox({ type: "Point", coordinates: [-122.4, 37.8] }),
      [-122.4, 37.8, -122.4, 37.8],
    );
    assert.deepEqual(
      computeGeometryBBox({
        type: "Polygon",
        coordinates: [
          [
            [0, 10],
            [5, 10],
            [5, 20],
            [0, 20],
            [0, 10],
          ],
        ],
      }),
      [0, 10, 5, 20],
    );
    assert.equal(computeGeometryBBox(null), null);
  });

  it("handles standard and antimeridian-wrapping map viewport extents in both directions", () => {
    assert.equal(bboxIntersectsExtent([-122.5, 37.5, -122.3, 37.9], [-123, 37, -121, 38]), true);
    assert.equal(bboxIntersectsExtent([-74, 40, -73, 41], [-123, 37, -121, 38]), false);
    // Eastern unwrap [170, -20, 190, 20] covers +178 and -175
    assert.equal(bboxIntersectsExtent([178, 0, 179, 1], [170, -20, 190, 20]), true);
    assert.equal(bboxIntersectsExtent([-176, 0, -175, 1], [170, -20, 190, 20]), true);
    assert.equal(bboxIntersectsExtent([10, 0, 11, 1], [170, -20, 190, 20]), false);
    // Western unwrap [-190, -20, -170, 20] also covers +175 and -175!
    assert.equal(bboxIntersectsExtent([175, 0, 176, 1], [-190, -20, -170, 20]), true);
    assert.equal(bboxIntersectsExtent([-175, 0, -174, 1], [-190, -20, -170, 20]), true);
    assert.equal(bboxIntersectsExtent([10, 0, 11, 1], [-190, -20, -170, 20]), false);
    // +180 and -180 seam coordinates are treated equivalently
    assert.equal(bboxIntersectsExtent([180, 0, 180, 0], [-180, -5, -170, 5]), true);
  });

  it("composes viewport extent, category selections, blank bars, strict numeric range brushes, and half-open bins", () => {
    const rows: SpatialChartRow[] = [
      {
        featureId: "f1",
        bbox: [-122.4, 37.7, -122.4, 37.7],
        properties: { mag: 3.2, region: "CA" },
      },
      {
        featureId: "f2",
        bbox: [-122.2, 37.8, -122.2, 37.8],
        properties: { mag: 4.0, region: "CA" },
      },
      {
        featureId: "f3",
        bbox: [-122.2, 37.8, -122.2, 37.8],
        properties: { mag: 5.0, region: "CA" },
      },
      {
        featureId: "f4",
        bbox: [-122.3, 37.7, -122.3, 37.7],
        properties: { mag: null, region: "" },
      },
      {
        featureId: "f5",
        bbox: [-122.3, 37.7, -122.3, 37.7],
        properties: { mag: false, region: null },
      },
    ];

    // Half-open bin [3, 4) excludes mag === 4.0
    const halfOpen = filterSpatialRows(rows, {
      rangeBrushes: [{ field: "mag", min: 3.0, max: 4.0, inclusiveMax: false }],
    });
    assert.deepEqual(
      halfOpen.map((r) => r.featureId),
      ["f1"],
    );

    // Null / empty / boolean values must NOT pass a range containing 0
    const zeroRange = filterSpatialRows(rows, {
      rangeBrushes: [{ field: "mag", min: -1, max: 1 }],
    });
    assert.deepEqual(zeroRange, []);

    // Clicking the "(blank)" bar matches empty and null category rows
    const blankRows = filterSpatialRows(rows, {
      selections: [{ field: "region", values: [BLANK_CATEGORY_LABEL] }],
    });
    assert.deepEqual(
      blankRows.map((r) => r.featureId),
      ["f4", "f5"],
    );

    const ids = collectBrushedFeatureIds(rows, {
      extent: [-123, 37, -121, 38.5],
      rangeBrushes: [{ field: "mag", min: 4.0, max: 6.0 }],
    });
    assert.deepEqual(ids, ["f2", "f3"]);
  });

  it("preserves explicit empty-string feature IDs and converts brushes to GeoArrow predicates", () => {
    assert.equal(
      resolveFeatureHighlightId(
        { type: "Feature", id: "quake-42", geometry: null as never, properties: {} },
        0,
      ),
      "quake-42",
    );
    assert.equal(
      resolveFeatureHighlightId(
        { type: "Feature", id: "", geometry: null as never, properties: {} },
        3,
      ),
      "",
    );
    assert.equal(
      resolveFeatureHighlightId({ type: "Feature", geometry: null as never, properties: {} }, 7),
      "7",
    );

    const predicates = toGeoArrowBrushPredicates(
      [
        { kind: "range", layerId: "L1", field: "mag", min: 5, max: 2, inclusiveMax: false },
        { kind: "category", layerId: "L1", field: "type", values: ["earthquake"] },
        { kind: "range", layerId: "L2", field: "depth", min: 0, max: 10 },
      ],
      "L1",
      [-125, 32, -114, 42],
    );
    assert.equal(predicates.length, 3);
    assert.deepEqual(predicates[0], { kind: "bbox", bounds: [-125, 32, -114, 42] });
    assert.deepEqual(predicates[1], {
      kind: "range",
      field: "mag",
      min: 2,
      max: 5,
      inclusiveMax: false,
    });
    assert.deepEqual(predicates[2], { kind: "category", field: "type", values: ["earthquake"] });
  });
});

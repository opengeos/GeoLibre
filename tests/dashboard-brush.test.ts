import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bboxIntersectsExtent,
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

  it("handles standard and antimeridian-wrapping map viewport extents", () => {
    assert.equal(bboxIntersectsExtent([-122.5, 37.5, -122.3, 37.9], [-123, 37, -121, 38]), true);
    assert.equal(bboxIntersectsExtent([-74, 40, -73, 41], [-123, 37, -121, 38]), false);
    // Antimeridian unwrapped extent [170, -20, 190, 20] covers both +178 and -175
    assert.equal(bboxIntersectsExtent([178, 0, 179, 1], [170, -20, 190, 20]), true);
    assert.equal(bboxIntersectsExtent([-176, 0, -175, 1], [170, -20, 190, 20]), true);
    assert.equal(bboxIntersectsExtent([10, 0, 11, 1], [170, -20, 190, 20]), false);
  });

  it("composes viewport extent, category selections, and histogram range brushes", () => {
    const rows: SpatialChartRow[] = [
      {
        featureId: "f1",
        bbox: [-122.4, 37.7, -122.4, 37.7],
        properties: { mag: 3.2, region: "CA" },
      },
      {
        featureId: "f2",
        bbox: [-122.2, 37.8, -122.2, 37.8],
        properties: { mag: 5.1, region: "CA" },
      },
      {
        featureId: "f3",
        bbox: [-118.2, 34.0, -118.2, 34.0],
        properties: { mag: 5.5, region: "CA" },
      },
      {
        featureId: "f4",
        bbox: [-122.3, 37.7, -122.3, 37.7],
        properties: { mag: 5.8, region: "NV" },
      },
    ];

    const filtered = filterSpatialRows(rows, {
      extent: [-123, 37, -121, 38.5],
      selections: [{ field: "region", values: ["CA"] }],
      rangeBrushes: [{ field: "mag", min: 4.0, max: 6.0 }],
    });
    assert.deepEqual(
      filtered.map((r) => r.featureId),
      ["f2"],
    );

    const ids = collectBrushedFeatureIds(rows, {
      extent: [-123, 37, -121, 38.5],
      rangeBrushes: [{ field: "mag", min: 4.0, max: 6.0 }],
    });
    assert.deepEqual(ids, ["f2", "f4"]);
  });

  it("resolves stable feature highlight IDs and converts brushes to GeoArrow predicates", () => {
    assert.equal(
      resolveFeatureHighlightId(
        { type: "Feature", id: "quake-42", geometry: null as never, properties: {} },
        0,
      ),
      "quake-42",
    );
    assert.equal(
      resolveFeatureHighlightId({ type: "Feature", geometry: null as never, properties: {} }, 7),
      "7",
    );

    const predicates = toGeoArrowBrushPredicates(
      [
        { kind: "range", layerId: "L1", field: "mag", min: 5, max: 2 },
        { kind: "category", layerId: "L1", field: "type", values: ["earthquake"] },
        { kind: "range", layerId: "L2", field: "depth", min: 0, max: 10 },
      ],
      "L1",
      [-125, 32, -114, 42],
    );
    assert.equal(predicates.length, 3);
    assert.deepEqual(predicates[0], { kind: "bbox", bounds: [-125, 32, -114, 42] });
    assert.deepEqual(predicates[1], { kind: "range", field: "mag", min: 2, max: 5 });
    assert.deepEqual(predicates[2], { kind: "category", field: "type", values: ["earthquake"] });
  });
});

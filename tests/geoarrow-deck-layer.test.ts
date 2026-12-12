import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { featureCollectionToGeoArrow } from "@geolibre/core";
import {
  buildGeoArrowBinaryData,
  buildGeoArrowDeckLayerDescriptor,
  evaluateGeoArrowBrushMask,
  parseCssColorRgba,
} from "../packages/map/src/geoarrow-deck-layer";

describe("geoarrow-deck-layer", () => {
  it("parses hex and rgba CSS colors with optional opacity override", () => {
    assert.deepEqual(parseCssColorRgba("#f0a"), [255, 0, 170, 255]);
    assert.deepEqual(parseCssColorRgba("#3b82f6", 0.5), [59, 130, 246, 128]);
    assert.deepEqual(parseCssColorRgba("rgba(10, 20, 30, 0.5)"), [10, 20, 30, 128]);
  });

  it("shares batch.coordinates zero-copy for Points and applies graduated colors + filter mask", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-122.4, 37.7] },
            properties: { mag: 1.0, region: "west" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-73.9, 40.7] },
            properties: { mag: 5.0, region: "east" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [139.7, 35.6] },
            properties: { mag: 9.0, region: "asia" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const mask = evaluateGeoArrowBrushMask(batch, [
      { kind: "range", field: "mag", min: 2, max: 10 },
      { kind: "category", field: "region", values: ["east", "asia"] },
    ]);
    assert.deepEqual([...mask], [0, 1, 1]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("quakes-gpu", batch, {
      filterMask: mask,
      graduated: {
        field: "mag",
        stops: [
          { value: 1, color: "#0000ff" },
          { value: 9, color: "#ff0000" },
        ],
      },
      style: { fillOpacity: 1, circleRadius: 7 },
    });

    assert.equal(descriptor.layerType, "ScatterplotLayer");
    assert.equal(descriptor.opacity, 1);
    assert.equal(descriptor.data.kind, "points");
    // Zero-copy guarantee: same Float64Array reference as batch.coordinates!
    assert.equal(descriptor.data.attributes.getPosition.value, batch.coordinates);
    assert.equal(descriptor.data.length, 3);
    // Feature 0 is filtered out -> alpha 0
    assert.equal(descriptor.data.attributes.getFillColor.value[3], 0);
    // Feature 1 is halfway between blue (#0000ff) and red (#ff0000)
    assert.equal(descriptor.data.attributes.getFillColor.value[4], 128);
    assert.equal(descriptor.data.attributes.getFillColor.value[6], 128);
    assert.equal(descriptor.data.attributes.getFillColor.value[7], 255);
    // Feature 2 is full red
    assert.equal(descriptor.data.attributes.getFillColor.value[8], 255);
    assert.equal(descriptor.data.attributes.getFillColor.value[10], 0);
    assert.deepEqual([...descriptor.data.attributes.getFilterValue!.value], [0, 1, 1]);
  });

  it("rejects null, empty-string, and boolean values in numeric range predicates", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0, 0] },
            properties: { x: "0" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [1, 1] },
            properties: { x: null },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [2, 2] },
            properties: { x: "" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [3, 3] },
            properties: { x: false },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);
    const mask = evaluateGeoArrowBrushMask(batch, [{ kind: "range", field: "x", min: 0, max: 1 }]);
    assert.deepEqual([...mask], [1, 0, 0, 0]);
  });

  it("applies strokeOpacity and strokeWidthUnit to classified PathLayer descriptors", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [-5, 0],
                [5, 0],
              ],
            },
            properties: { kind: "highway" },
          },
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [10, 10],
                [11, 11],
              ],
            },
            properties: { kind: "trail" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    // Line crossing [-1, -1, 1, 1] with both vertices outside it must pass bbox overlap!
    const mask = evaluateGeoArrowBrushMask(batch, [{ kind: "bbox", bounds: [-1, -1, 1, 1] }]);
    assert.deepEqual([...mask], [1, 0]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("roads", batch, {
      categorized: {
        field: "kind",
        colors: { highway: "#ff0000", trail: "#00ff00" },
      },
      style: { fillOpacity: 0, strokeOpacity: 0.5, strokeWidth: 25, strokeWidthUnit: "meters" },
    });

    assert.equal(descriptor.layerType, "PathLayer");
    assert.equal(descriptor.widthUnits, "meters");
    assert.equal(descriptor.opacity, 1);
    assert.equal(descriptor.data.kind, "paths");
    assert.equal(descriptor.data.length, 2);
    assert.deepEqual([...descriptor.data.startIndices], [0, 2, 4]);
    assert.equal(descriptor.data.attributes.getPath.value, batch.coordinates);
    // Uses strokeOpacity (0.5 -> alpha 128), NOT fillOpacity (0)!
    assert.equal(descriptor.data.attributes.getColor.value[0], 255);
    assert.equal(descriptor.data.attributes.getColor.value[3], 128);
  });

  it("builds PolygonLayer binary holeIndices and evaluates antimeridian bbox masks", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [178, 0],
                  [179, 0],
                  [179, 1],
                  [178, 1],
                  [178, 0],
                ],
                [
                  [178.2, 0.2],
                  [178.8, 0.2],
                  [178.8, 0.8],
                  [178.2, 0.8],
                  [178.2, 0.2],
                ],
              ],
            },
            properties: { name: "fiji" },
          },
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 1],
                  [0, 0],
                ],
              ],
            },
            properties: { name: "gulf" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const mask = evaluateGeoArrowBrushMask(batch, [{ kind: "bbox", bounds: [175, -5, 185, 5] }]);
    assert.deepEqual([...mask], [1, 0]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("polys", batch, {
      filterMask: mask,
      style: { strokeWidth: 25, strokeWidthUnit: "meters" },
    });
    assert.equal(descriptor.layerType, "PolygonLayer");
    assert.equal(descriptor.lineWidthUnits, "meters");
    assert.equal(descriptor.data.kind, "polygons");
    assert.equal(descriptor.data.attributes.getLineWidth.value[0], 25);
    assert.equal(descriptor.data.length, 2);
    // First polygon has 2 rings (5 + 5 = 10 vertices) with hole starting at vertex 5; second has 1 ring
    assert.deepEqual([...descriptor.data.startIndices], [0, 10, 15]);
    assert.deepEqual([...descriptor.data.attributes.getPolygon.holeIndices], [5]);
    assert.deepEqual([...descriptor.data.ringIndices], [0, 5, 10, 15]);
    assert.equal(descriptor.data.attributes.getPolygon.value, batch.coordinates);
    assert.equal(buildGeoArrowBinaryData(batch).kind, "polygons");
  });
});

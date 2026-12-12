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

  it("builds PathLayer binary startIndices for LineString and MultiLineString batches", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0],
                [1, 1],
                [2, 0],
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

    const data = buildGeoArrowBinaryData(batch, {
      categorized: {
        field: "kind",
        colors: { highway: "#ff0000", trail: "#00ff00" },
      },
      style: { fillOpacity: 1, strokeWidth: 3 },
    });

    assert.equal(data.kind, "paths");
    assert.equal(data.length, 2);
    assert.deepEqual([...data.startIndices], [0, 3, 5]);
    assert.equal(data.attributes.getPath.value, batch.coordinates);
    // First 3 vertices belong to highway (red), next 2 to trail (green)
    assert.equal(data.attributes.getColor.value[0], 255);
    assert.equal(data.attributes.getColor.value[12], 0);
    assert.equal(data.attributes.getColor.value[13], 255);
  });

  it("builds SolidPolygonLayer indices preserving polygon holes and evaluates antimeridian bbox masks", () => {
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

    const mask = evaluateGeoArrowBrushMask(batch, [
      { kind: "bbox", bounds: [175, -5, 185, 5] },
    ]);
    assert.deepEqual([...mask], [1, 0]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("polys", batch, { filterMask: mask });
    assert.equal(descriptor.layerType, "SolidPolygonLayer");
    assert.equal(descriptor.data.kind, "polygons");
    assert.equal(descriptor.data.length, 2);
    // First polygon has 2 rings (5 + 5 = 10 vertices); second has 1 ring (5 vertices)
    assert.deepEqual([...descriptor.data.polygonIndices], [0, 10, 15]);
    assert.deepEqual([...descriptor.data.ringIndices], [0, 5, 10, 15]);
    assert.equal(descriptor.data.attributes.getPolygon.value, batch.coordinates);
  });
});

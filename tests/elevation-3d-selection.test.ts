import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildElevation3dLayers,
  identifyElevation3dObject,
} from "../packages/plugins/src/plugins/deckgl-viz/elevation";

describe("identify on 3D layers", () => {
  it("finds the source feature of a picked face", () => {
    const properties = { id: "b" };
    const layer = {
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: { id: "a" }, geometry: null },
          { type: "Feature", properties, geometry: null },
        ],
      },
    } as unknown as Parameters<typeof identifyElevation3dObject>[0];
    assert.deepEqual(identifyElevation3dObject(layer, { properties }), {
      featureId: "1",
      properties,
    });
    assert.equal(identifyElevation3dObject(layer, { position: [0, 0, 0] }), null);
  });
});

describe("selection on 3D layers", () => {
  const build = (geometries: unknown[], selected: string[]) => {
    const props: Record<string, unknown>[] = [];
    class FakeLayer {
      constructor(given: Record<string, unknown>) {
        props.push(given);
      }
    }
    const deck = { layers: { GeoJsonLayer: FakeLayer, IconLayer: FakeLayer } };
    const features = geometries.map((geometry, index) => ({
      type: "Feature",
      properties: { id: String(index) },
      geometry,
    }));
    const layer = {
      id: "l",
      type: "geojson",
      opacity: 1,
      metadata: {},
      geojson: { type: "FeatureCollection", features },
      style: { fillColor: "#000000", fillOpacity: 1, strokeColor: "#000000", strokeWidth: 1 },
    };
    buildElevation3dLayers(
      deck as unknown as Parameters<typeof buildElevation3dLayers>[0],
      layer as unknown as Parameters<typeof buildElevation3dLayers>[1],
      selected,
    );
    return { features, props: props[0] };
  };

  it("highlights only the selected feature", () => {
    const line = (z: number) => ({
      type: "LineString",
      coordinates: [
        [0, 0, z],
        [1, 1, z],
      ],
    });
    const { features, props } = build([line(1), line(2)], ["1"]);
    const fill = props.getFillColor as (feature: unknown) => number[];
    assert.deepEqual(fill(features[1]), [250, 204, 21, 255]);
    assert.deepEqual(fill(features[0]), [0, 0, 0, 255]);
  });

  it("keeps a point's feature, to identify and highlight it", () => {
    const point = (z: number) => ({ type: "Point", coordinates: [0, 0, z] });
    const { features, props } = build([point(1), point(2)], ["1"]);
    const data = props.data as { properties: unknown }[];
    assert.equal(data[1].properties, features[1].properties);
    const color = props.getColor as (datum: unknown) => number[];
    assert.deepEqual(color(data[1]), [250, 204, 21, 255]);
    assert.deepEqual(color(data[0]), [0, 0, 0, 255]);
  });
});

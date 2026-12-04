import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildElevation3dLayers,
  identifyElevation3dObject,
} from "../packages/plugins/src/plugins/deckgl-viz/elevation";

const build = (features: Record<string, unknown>[], selected: string[] = []) => {
  const props: Record<string, unknown>[] = [];
  class FakeLayer {
    constructor(given: Record<string, unknown>) {
      props.push(given);
    }
  }
  const deck = { layers: { GeoJsonLayer: FakeLayer, IconLayer: FakeLayer } };
  const layer = {
    id: "l",
    type: "geojson",
    opacity: 1,
    metadata: {},
    geojson: { type: "FeatureCollection", features },
    style: { fillColor: "#000000", fillOpacity: 1, strokeColor: "#000000", strokeWidth: 1 },
  } as unknown as Parameters<typeof identifyElevation3dObject>[0];
  buildElevation3dLayers(
    deck as unknown as Parameters<typeof buildElevation3dLayers>[0],
    layer,
    selected,
  );
  return { layer, props: props[0] };
};

const line = (z: number) => ({
  type: "LineString",
  coordinates: [
    [0, 0, z],
    [1, 1, z],
  ],
});
const point = (z: number) => ({ type: "Point", coordinates: [0, 0, z] });
const feature = (geometry: unknown, properties: unknown) => ({
  type: "Feature",
  properties,
  geometry,
});

describe("3D polygon faces", () => {
  it("triangulates each polygon in its own plane, so walls have area", () => {
    const wall = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0, 0],
          [1, 0, 0],
          [1, 0, 5],
          [0, 0, 0],
        ],
      ],
    };
    const { props } = build([feature(wall, {})]);
    assert.deepEqual(props._subLayerProps, { "polygons-fill": { _full3d: true } });
  });
});

describe("identify on 3D layers", () => {
  for (const [kind, geometry] of [
    ["line", line],
    ["point", point],
  ] as const) {
    it(`finds the source feature of a picked ${kind}`, () => {
      const features = [feature(geometry(1), { id: "a" }), feature(geometry(2), { id: "b" })];
      const { layer, props } = build(features);
      const drawn = (props.data as { features?: unknown[] }).features ?? (props.data as unknown[]);
      assert.deepEqual(identifyElevation3dObject(layer, drawn[1]), {
        featureId: "1",
        properties: { id: "b" },
        feature: features[1],
      });
    });

    it(`identifies and highlights a ${kind} without attributes`, () => {
      const features = [feature(geometry(1), null), feature(geometry(2), null)];
      const { layer, props } = build(features, ["1"]);
      const drawn = (props.data as { features?: unknown[] }).features ?? (props.data as unknown[]);
      assert.deepEqual(identifyElevation3dObject(layer, drawn[1]), {
        featureId: "1",
        properties: {},
        feature: features[1],
      });
      const color = (props.getFillColor ?? props.getColor) as (datum: unknown) => number[];
      assert.deepEqual(color(drawn[1]), [250, 204, 21, 255]);
      assert.deepEqual(color(drawn[0]), [0, 0, 0, 255]);
    });
  }

  it("ignores an object that is not a drawn feature", () => {
    const { layer } = build([feature(line(1), {})]);
    assert.equal(identifyElevation3dObject(layer, { position: [0, 0, 0] }), null);
    assert.equal(identifyElevation3dObject(layer, undefined), null);
  });
});

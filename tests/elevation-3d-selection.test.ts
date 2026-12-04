import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GeoJsonLayer } from "@deck.gl/layers";
import {
  buildElevation3dLayers,
  identifyElevation3dObject,
} from "../packages/plugins/src/plugins/deckgl-viz/elevation";

const build = (
  features: Record<string, unknown>[],
  selected: string[] = [],
  metadata: Record<string, unknown> = {},
) => {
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
    metadata,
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

/** The lifecycle steps deck.gl runs to build a composite layer's sublayers. */
interface DeckInternals {
  props: unknown;
  internalState: object;
  context: object;
  state: object;
  setState: (next: object) => void;
  initializeState: () => void;
  updateState: (params: object) => void;
  renderLayers: () => unknown;
}

interface DeckSublayer {
  id: string;
  props: { _full3d?: boolean };
}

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
  it("triangulates each city model face in its own plane, so walls have area", () => {
    const { props } = build([feature(wall, {})], [], { sourceKind: "cityjson" });
    // Built by deck.gl itself: it ignores a sublayer id it doesn't use.
    const layer = new GeoJsonLayer(props) as unknown as DeckInternals;
    layer.internalState = {};
    layer.state = {};
    layer.context = {};
    // No deck instance to schedule a redraw on.
    layer.setState = (next) => Object.assign(layer.state, next);
    layer.initializeState();
    layer.updateState({ props: layer.props, oldProps: {}, changeFlags: { dataChanged: true } });
    const fill = [layer.renderLayers()]
      .flat(Infinity)
      .find((sublayer) => (sublayer as DeckSublayer | null)?.id === "l-polygons-fill");
    assert.equal((fill as DeckSublayer | undefined)?.props._full3d, true);
  });

  it("keeps the XY triangulation for other layers, whose polygons may not be planar", () => {
    const { props } = build([feature(wall, {})]);
    assert.equal(props._subLayerProps, undefined);
  });
});

describe("shaded city model layers", () => {
  it("identifies and highlights the feature a picked face came from", () => {
    const face = (z: number) => [
      [
        [0, 0, z],
        [1, 0, z],
        [1, 1, z],
        [0, 0, z],
      ],
    ];
    const features = ["a", "b"].map((id) =>
      feature({ type: "MultiPolygon", coordinates: [face(1), face(2)] }, { id }),
    );
    const metadata = { sourceKind: "cityjson", shadeFaces: true };
    const { layer, props } = build(features, ["1"], metadata);
    const drawn = (props.data as { features: unknown[] }).features;
    assert.equal(drawn.length, 4);
    assert.deepEqual(identifyElevation3dObject(layer, drawn[3]), {
      featureId: "1",
      properties: { id: "b" },
      feature: features[1],
    });
    const fill = props.getFillColor as (item: unknown) => number[];
    assert.deepEqual(fill(drawn[3]), [250, 204, 21, 255]);
    assert.notDeepEqual(fill(drawn[0]), [250, 204, 21, 255]);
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

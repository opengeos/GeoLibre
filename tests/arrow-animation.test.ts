import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, type LayerStyle } from "@geolibre/core";
import { createExpression } from "@maplibre/maplibre-gl-style-spec";
import { setArrowAnimation } from "../packages/map/src/arrow-animation";
import { removeLayerFromMap, syncLayer } from "../packages/map/src/layer-sync";
import { arrowAnimationLayerId, generatorArrowLayerId } from "../packages/map/src/style-layer-ids";

type Spec = { id: string; layout?: Record<string, unknown>; [key: string]: unknown };

/** A map that keeps its layers in order, their layout, and its global state. */
function makeMap() {
  let layers: Spec[] = [];
  const sources = new Map<string, unknown>();
  const state = new Map<string, unknown>();
  const find = (id: string) => layers.find((layer) => layer.id === id);
  const place = (layer: Spec, beforeId?: string) => {
    layers = layers.filter((other) => other !== layer);
    const index = layers.findIndex(({ id }) => id === beforeId);
    layers.splice(index < 0 ? layers.length : index, 0, layer);
  };
  const map = {
    getSource: (id: string) => sources.has(id) && { setData: () => {} },
    addSource: (id: string, spec: unknown) => void sources.set(id, spec),
    removeSource: (id: string) => void sources.delete(id),
    getLayer: find,
    addLayer(layer: Spec, beforeId?: string) {
      assert.ok(!find(layer.id), `${layer.id} is there already`);
      place(layer, beforeId);
    },
    removeLayer(id: string) {
      assert.ok(find(id), `${id} is not there`);
      layers = layers.filter((layer) => layer.id !== id);
    },
    moveLayer: (id: string, beforeId?: string) => place(find(id)!, beforeId),
    getLayersOrder: () => layers.map(({ id }) => id),
    getStyle: () => ({ layers, sources: Object.fromEntries(sources) }),
    getFilter: (id: string) => find(id)?.filter,
    setFilter: () => {},
    setPaintProperty: () => {},
    setLayoutProperty(id: string, name: string, value: unknown) {
      const layer = find(id)!;
      layer.layout = { ...layer.layout, [name]: value };
    },
    setLayerZoomRange: () => {},
    setGlobalStateProperty: (name: string, value: unknown) => void state.set(name, value),
    once: () => {},
  };
  return {
    map: map as never,
    order: () => layers.map(({ id }) => id),
    /** What a change of the basemap does: a new style has none of the layers. */
    swapStyle() {
      layers = [];
      sources.clear();
    },
    /** How large the arrows are drawn on this map, or on another one with the same style. */
    arrowSize(layerId: string, onThisMap = true) {
      const size = find(generatorArrowLayerId(layerId))?.layout?.["icon-size"] ?? 1;
      const states = onThisMap ? Object.fromEntries(state) : {};
      const compiled = createExpression(size, "layers[0].layout.icon-size", null, states);
      assert.equal(compiled.result, "success");
      return compiled.result === "success" && compiled.value.evaluate({ zoom: 3 });
    },
  };
}

function arrowLayer(id: string, style: Partial<LayerStyle> = {}): GeoLibreLayer {
  return {
    id,
    name: "Wind",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: {
      ...DEFAULT_LAYER_STYLE,
      geometryGenerator: "arrow",
      geometryGeneratorArrowProperty: "speed",
      ...style,
    },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { speed: 5 },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    },
  };
}

const animation = (layerId: string) =>
  ({ id: arrowAnimationLayerId(layerId), type: "custom", render: () => {} }) as never;

describe("setArrowAnimation", () => {
  let fake: ReturnType<typeof makeMap>;
  const wind = ["layer-wind-circle", arrowAnimationLayerId("wind"), generatorArrowLayerId("wind")];

  beforeEach(() => {
    fake = makeMap();
    syncLayer(fake.map, arrowLayer("wind"));
  });

  it("draws an animation in place of the arrows, on its own map only", () => {
    const still = [wind[0], wind[2]];
    assert.deepEqual(fake.order(), still);
    setArrowAnimation(fake.map, "wind", animation("wind"));
    assert.deepEqual(fake.order(), wind);
    assert.equal(fake.arrowSize("wind"), 0);
    // A copy of the style, as in the second map of Layer Swipe, has no animation.
    assert.equal(fake.arrowSize("wind", false), 1);

    setArrowAnimation(fake.map, "wind", null);
    assert.deepEqual(fake.order(), still);
    assert.equal(fake.arrowSize("wind"), 1);
  });

  it("leaves the arrows of other layers alone", () => {
    syncLayer(fake.map, arrowLayer("current"));
    setArrowAnimation(fake.map, "wind", animation("wind"));
    assert.equal(fake.arrowSize("current"), 1);
    setArrowAnimation(fake.map, "current", animation("current"));
    setArrowAnimation(fake.map, "wind", null);
    assert.deepEqual([fake.arrowSize("wind"), fake.arrowSize("current")], [1, 0]);
  });

  it("keeps the animation beneath the arrows when the layer moves", () => {
    setArrowAnimation(fake.map, "wind", animation("wind"));
    syncLayer(fake.map, arrowLayer("current"));
    const current = fake.order().slice(3);
    assert.equal(current.length, 2);
    syncLayer(fake.map, arrowLayer("current"), wind[0]);
    assert.deepEqual(fake.order(), [...current, ...wind]);
    syncLayer(fake.map, arrowLayer("wind"), current[0]);
    assert.deepEqual(fake.order(), [...wind, ...current]);
  });

  it("puts the animation back once the arrows are there again", () => {
    setArrowAnimation(fake.map, "wind", animation("wind"));
    fake.swapStyle();
    syncLayer(fake.map, arrowLayer("wind"));
    assert.deepEqual(fake.order(), wind);
    assert.equal(fake.arrowSize("wind"), 0);

    // Without a field there is nothing to draw, still or moving.
    syncLayer(fake.map, arrowLayer("wind", { geometryGeneratorArrowProperty: "" }));
    assert.deepEqual(fake.order(), [wind[0]]);
    syncLayer(fake.map, arrowLayer("wind"));
    assert.deepEqual(fake.order(), wind);
  });

  it("waits for arrows that are not on the map yet", () => {
    setArrowAnimation(fake.map, "current", animation("current"));
    assert.equal(fake.order().length, 2);
    syncLayer(fake.map, arrowLayer("current"));
    assert.equal(fake.order()[3], arrowAnimationLayerId("current"));
  });

  it("goes with its layer", () => {
    setArrowAnimation(fake.map, "wind", animation("wind"));
    removeLayerFromMap(fake.map, "wind");
    assert.deepEqual(fake.order(), []);
  });
});

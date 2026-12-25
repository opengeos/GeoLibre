import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import type { Layer } from "@deck.gl/core";
import { GeoJsonLayer } from "@deck.gl/layers";
import type { MeasureControl } from "maplibre-gl-components";
import {
  MEASURE_FILL_COLOR,
  MEASURE_FILL_RGBA,
  MEASURE_LINE_COLOR,
  MEASURE_LINE_RGBA,
  loadMeasureMirrorLayer,
  measureMirrorLayer,
  syncLidarMeasureMirror,
  type MeasureMirrorMap,
  type MeasureMirrorOverlay,
} from "../packages/plugins/src/plugins/lidar-measure-mirror";

const SOURCE_ID = "measure-abc-source";

function lineFeature(): GeoJSON.Feature {
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    },
  };
}

/** Records the overlay calls in order, and which layers were overlay layers. */
function makeOverlay(): {
  overlay: MeasureMirrorOverlay;
  calls: string[];
  overlayIds: Set<string>;
} {
  const layers = new Map<string, Layer>();
  const calls: string[] = [];
  const overlayIds = new Set<string>();
  return {
    calls,
    overlayIds,
    overlay: {
      hasLayer: (id) => layers.has(id),
      addLayer: (id, layer, options) => {
        layers.set(id, layer);
        if (options?.overlay) overlayIds.add(id);
        calls.push(`add:${id}`);
      },
      removeLayer: (id) => {
        layers.delete(id);
        calls.push(`remove:${id}`);
      },
    },
  };
}

/**
 * How the two engines store what was last `setData`'d: mapbox-gl keeps the
 * value itself, maplibre-gl v6 wraps it. The mirror has to read both — reading
 * only one leaves it silently dead on the other engine.
 */
const SOURCE_SHAPES = {
  "mapbox-gl": (data: GeoJSON.FeatureCollection) => ({ _data: data }),
  "maplibre-gl": (data: GeoJSON.FeatureCollection) => ({ _data: { geojson: data } }),
} as const;

function makeMap(
  data: GeoJSON.FeatureCollection | null,
  shape: keyof typeof SOURCE_SHAPES = "maplibre-gl",
): {
  map: MeasureMirrorMap;
  emit: (event: "sourcedata" | "render", payload?: { sourceId?: string }) => void;
  emitSourceData: (sourceId: string) => void;
  setData: (next: GeoJSON.FeatureCollection | null) => void;
  listenerCount: () => number;
} {
  let current = data;
  const listeners = new Map<string, Set<(event: { sourceId?: string }) => void>>();
  const emit = (event: "sourcedata" | "render", payload: { sourceId?: string } = {}) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  return {
    map: {
      // Mirrors a MapLibre/Mapbox geojson source: the data is only readable
      // through the internal `_data` field the mirror reads.
      getSource: (id) => (id === SOURCE_ID && current ? SOURCE_SHAPES[shape](current) : undefined),
      on: (event, listener) => {
        const existing = listeners.get(event) ?? new Set();
        existing.add(listener);
        listeners.set(event, existing);
      },
      off: (event, listener) => listeners.get(event)?.delete(listener),
    },
    emit,
    emitSourceData: (sourceId) => emit("sourcedata", { sourceId }),
    setData: (next) => {
      current = next;
    },
    listenerCount: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
  };
}

function makeControl(sourceId: string | null = SOURCE_ID): {
  control: MeasureControl;
  emit: () => void;
  listenerCount: () => number;
} {
  const listeners = new Set<() => void>();
  const control = {
    getSourceId: () => sourceId ?? "",
    on: (_event: string, handler: () => void) => listeners.add(handler),
    off: (_event: string, handler: () => void) => listeners.delete(handler),
  };
  return {
    control: control as unknown as MeasureControl,
    emit: () => {
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

const collection = (features: GeoJSON.Feature[]): GeoJSON.FeatureCollection => ({
  type: "FeatureCollection",
  features,
});

// Must run first: once deck.gl's layer class is loaded it stays loaded.
describe("LiDAR measure mirror while deck.gl loads", () => {
  afterEach(() => syncLidarMeasureMirror({ map: null, overlay: null, control: null }));

  it("loads again after a failed load", async () => {
    let tries = 0;
    const offline = () => {
      tries += 1;
      return Promise.reject(new Error("offline"));
    };
    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      await loadMeasureMirrorLayer(offline);
      await loadMeasureMirrorLayer(offline);
    } finally {
      console.warn = warn;
    }
    assert.equal(tries, 2);
    assert.equal(warnings.length, 2);
  });

  it("draws once the layer is ready, and only into the current overlay", async () => {
    const closed = makeOverlay();
    const open = makeOverlay();
    const { map } = makeMap(collection([lineFeature()]));
    const { control } = makeControl();

    syncLidarMeasureMirror({ map, overlay: closed.overlay, control });
    syncLidarMeasureMirror({ map, overlay: open.overlay, control });
    assert.deepEqual(open.calls, []);

    await loadMeasureMirrorLayer();
    assert.deepEqual(open.calls, ["add:geolibre-measure-above-points"]);
    assert.deepEqual(closed.calls, []);
  });
});

describe("LiDAR measure mirror", () => {
  before(() => loadMeasureMirrorLayer());
  // The module holds the single attachment, so every test must hand it back.
  afterEach(() => syncLidarMeasureMirror({ map: null, overlay: null, control: null }));

  it("draws the measured geometry with the depth test off", () => {
    const layer = measureMirrorLayer(GeoJsonLayer, collection([lineFeature()]));
    assert.equal(
      (layer.props as { parameters?: { depthTest?: boolean } }).parameters?.depthTest,
      false,
      "the whole point is to ignore the point cloud's depth buffer",
    );
  });

  it("paints the mirror in the same colours as the MapLibre layers", () => {
    // The control gets the CSS strings, deck.gl the RGBA arrays; they have to
    // describe the same colour or the mirror would show as a second line.
    const hex = MEASURE_LINE_COLOR.replace("#", "");
    const fromHex = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
    assert.deepEqual(MEASURE_LINE_RGBA.slice(0, 3), fromHex);
    assert.equal(MEASURE_LINE_RGBA[3], 255);

    const rgba = MEASURE_FILL_COLOR.match(/[\d.]+/g)?.map(Number) ?? [];
    assert.deepEqual(MEASURE_FILL_RGBA.slice(0, 3), rgba.slice(0, 3));
    assert.equal(MEASURE_FILL_RGBA[3], Math.round((rgba[3] ?? 0) * 255));
  });

  it("mirrors the geometry into the overlay and follows later edits", () => {
    const { overlay, calls } = makeOverlay();
    const { map, emitSourceData } = makeMap(collection([lineFeature()]));
    const { control, emit } = makeControl();

    syncLidarMeasureMirror({ map, overlay, control });
    assert.deepEqual(calls, ["add:geolibre-measure-above-points"]);

    // A control event (a click that adds a vertex) redraws...
    emit();
    // ...and so does the source's own data event, which is all the rubber-band
    // preview fires as the cursor moves.
    emitSourceData(SOURCE_ID);
    assert.deepEqual(calls, [
      "add:geolibre-measure-above-points",
      "add:geolibre-measure-above-points",
      "add:geolibre-measure-above-points",
    ]);
  });

  it("is an overlay layer, so streamed chunks never cover it", () => {
    // The LiDAR overlay draws overlay layers after every point cloud chunk,
    // including ones added later; the mirror needs no per-frame re-append.
    const { overlay, overlayIds } = makeOverlay();
    const { map } = makeMap(collection([lineFeature()]));
    const { control } = makeControl();
    syncLidarMeasureMirror({ map, overlay, control });
    assert.deepEqual([...overlayIds], ["geolibre-measure-above-points"]);
  });

  for (const shape of Object.keys(SOURCE_SHAPES) as (keyof typeof SOURCE_SHAPES)[]) {
    it(`reads the geometry back from a ${shape} source`, () => {
      const { overlay, calls } = makeOverlay();
      const { map } = makeMap(collection([lineFeature()]), shape);
      const { control } = makeControl();

      syncLidarMeasureMirror({ map, overlay, control });
      assert.deepEqual(calls, ["add:geolibre-measure-above-points"]);
    });
  }

  it("keeps quiet about a source that holds nothing yet", () => {
    // The mirror attaches as soon as both panels are open, long before
    // anything is measured, so a source with no data is "not ready" — not the
    // private-field drift the warning exists for.
    const { overlay, calls } = makeOverlay();
    const { control } = makeControl();
    const map: MeasureMirrorMap = {
      // `{}` is a source before any data, `{ _data: { geojson: null } }` the
      // wrapper holding nothing — both are "not ready", not a shape mismatch.
      getSource: (id) => (id === SOURCE_ID ? { _data: { geojson: null } } : undefined),
      on: () => {},
      off: () => {},
    };

    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      syncLidarMeasureMirror({ map, overlay, control });
    } finally {
      console.warn = warn;
    }

    assert.deepEqual(warnings, []);
    assert.deepEqual(calls, []);
  });

  it("warns once when the source holds a shape it cannot read", () => {
    const { overlay } = makeOverlay();
    const { control } = makeControl();
    const map: MeasureMirrorMap = {
      getSource: (id) =>
        id === SOURCE_ID ? { _data: "https://example.com/data.geojson" } : undefined,
      on: () => {},
      off: () => {},
    };

    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      syncLidarMeasureMirror({ map, overlay, control });
      syncLidarMeasureMirror({ map, overlay, control });
    } finally {
      console.warn = warn;
    }

    assert.equal(warnings.length, 1);
  });

  it("ignores data events from other sources", () => {
    const { overlay, calls } = makeOverlay();
    const { map, emitSourceData } = makeMap(collection([lineFeature()]));
    const { control } = makeControl();

    syncLidarMeasureMirror({ map, overlay, control });
    calls.length = 0;
    emitSourceData("openmaptiles");
    assert.deepEqual(calls, []);
  });

  it("drops the mirror when the measurement is cleared", () => {
    const { overlay, calls } = makeOverlay();
    const { map, setData, emitSourceData } = makeMap(collection([lineFeature()]));
    const { control } = makeControl();

    syncLidarMeasureMirror({ map, overlay, control });
    setData(collection([]));
    calls.length = 0;
    emitSourceData(SOURCE_ID);
    assert.deepEqual(calls, ["remove:geolibre-measure-above-points"]);
  });

  it("detaches and clears up when either control goes away", () => {
    const { overlay, calls } = makeOverlay();
    const { map, listenerCount: mapListeners } = makeMap(collection([lineFeature()]));
    const { control, listenerCount: controlListeners } = makeControl();

    syncLidarMeasureMirror({ map, overlay, control });
    assert.equal(mapListeners(), 1, "sourcedata for edits");
    assert.ok(controlListeners() > 0);

    // The LiDAR panel closes: its overlay is gone, so the mirror must let go.
    syncLidarMeasureMirror({ map, overlay: null, control });
    assert.equal(mapListeners(), 0);
    assert.equal(controlListeners(), 0);
    assert.equal(calls.at(-1), "remove:geolibre-measure-above-points");
  });

  it("re-attaches to a new overlay after a renderer swap", () => {
    const first = makeOverlay();
    const second = makeOverlay();
    const { map } = makeMap(collection([lineFeature()]));
    const { control } = makeControl();

    syncLidarMeasureMirror({ map, overlay: first.overlay, control });
    syncLidarMeasureMirror({ map, overlay: second.overlay, control });
    assert.deepEqual(second.calls, ["add:geolibre-measure-above-points"]);
    assert.equal(first.calls.at(-1), "remove:geolibre-measure-above-points");
  });

  it("stays out of the way when the control exposes no source id", () => {
    const { overlay, calls } = makeOverlay();
    const { map, listenerCount } = makeMap(collection([lineFeature()]));
    const { control } = makeControl(null);

    syncLidarMeasureMirror({ map, overlay, control });
    assert.deepEqual(calls, []);
    assert.equal(listenerCount(), 0);
  });
});

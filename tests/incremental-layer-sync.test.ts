import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import {
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  deleteVectorDataset,
  type GeoLibreLayer,
} from "@geolibre/core";
import { MapController } from "../packages/map/src/map-controller";
import { moveLayer } from "../packages/map/src/layer-sync-common";
import { heatmapWeightMax } from "../packages/map/src/style-mapper";
import { syncLayer } from "../packages/map/src/layer-sync";

function makeFakeMap() {
  const sources = new Map<string, Record<string, unknown>>();
  const layers = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  const paint = new Map<string, Record<string, unknown>>();
  const layout = new Map<string, Record<string, unknown>>();
  const listeners = new Map<string, Set<() => void>>();
  const counts = {
    moveLayer: 0,
    getPaintProperty: 0,
    setPaintProperty: 0,
    addLayer: 0,
    getLayersOrder: 0,
    getStyle: 0,
  };

  const place = (id: string, beforeId?: string) => {
    const at = order.indexOf(id);
    if (at >= 0) order.splice(at, 1);
    const before = beforeId ? order.indexOf(beforeId) : -1;
    if (before >= 0) order.splice(before, 0, id);
    else order.push(id);
  };

  const map = {
    getSource: (id: string) => {
      const spec = sources.get(id);
      if (!spec) return undefined;
      return { ...spec, setData: () => {} };
    },
    addSource: (id: string, spec: Record<string, unknown>) => {
      sources.set(id, spec);
    },
    removeSource: (id: string) => {
      sources.delete(id);
    },
    getLayer: (id: string) => (layers.has(id) ? { id, ...layers.get(id) } : undefined),
    addLayer: (spec: Record<string, unknown>, beforeId?: string) => {
      counts.addLayer += 1;
      const id = spec.id as string;
      layers.set(id, spec);
      paint.set(id, { ...(spec.paint as Record<string, unknown> | undefined) });
      layout.set(id, { ...(spec.layout as Record<string, unknown> | undefined) });
      place(id, beforeId);
    },
    removeLayer: (id: string) => {
      layers.delete(id);
      const idx = order.indexOf(id);
      if (idx >= 0) order.splice(idx, 1);
    },
    moveLayer: (id: string, beforeId?: string) => {
      counts.moveLayer += 1;
      place(id, beforeId);
    },
    getFilter: (id: string) => layers.get(id)?.filter,
    setFilter: (id: string, filter: unknown) => {
      const spec = layers.get(id);
      if (spec) spec.filter = filter;
    },
    getPaintProperty: (id: string, key: string) => {
      counts.getPaintProperty += 1;
      return paint.get(id)?.[key];
    },
    setPaintProperty: (id: string, key: string, value: unknown) => {
      counts.setPaintProperty += 1;
      paint.get(id)![key] = value;
    },
    getLayoutProperty: (id: string, key: string) => layout.get(id)?.[key],
    setLayoutProperty: (id: string, key: string, value: unknown) => {
      layout.get(id)![key] = value;
    },
    setLayerZoomRange: (id: string, minzoom: number, maxzoom: number) => {
      const spec = layers.get(id);
      if (spec) Object.assign(spec, { minzoom, maxzoom });
    },
    getZoom: () => 5,
    getStyle: () => {
      counts.getStyle += 1;
      return {
        version: 8,
        layers: order.map((id) => ({ ...layers.get(id), id })),
        sources: Object.fromEntries(sources),
      };
    },
    getLayersOrder: () => {
      counts.getLayersOrder += 1;
      return [...order];
    },
    hasImage: () => false,
    on: (ev: string, fn: () => void) => {
      let set = listeners.get(ev);
      if (!set) listeners.set(ev, (set = new Set()));
      set.add(fn);
    },
    once: (ev: string, fn: () => void) => {
      const wrapped = () => {
        listeners.get(ev)?.delete(wrapped);
        fn();
      };
      let set = listeners.get(ev);
      if (!set) listeners.set(ev, (set = new Set()));
      set.add(wrapped);
    },
    off: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
    },
    fire: (ev: string) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn();
    },
    clearStyle: () => {
      sources.clear();
      layers.clear();
      order.length = 0;
      paint.clear();
      layout.clear();
    },
    triggerRepaint: () => {},
  };

  return { map, order, counts, layers };
}

function pointLayer(id: string, opacity = 1): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { weight: 10 },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    },
  };
}

class CountingMapController extends MapController {
  candidateStyleLayerReads = 0;

  protected override getCandidateStyleLayers(layer: GeoLibreLayer) {
    this.candidateStyleLayerReads += 1;
    return super.getCandidateStyleLayers(layer);
  }
}

describe("incremental MapLibre layer sync", () => {
  it("guards moveLayer against getLayersOrder to skip no-op moves", () => {
    const { map, order, counts } = makeFakeMap();
    map.addLayer({ id: "a", type: "circle" });
    map.addLayer({ id: "b", type: "circle" });
    map.addLayer({ id: "c", type: "circle" });
    assert.deepEqual(order, ["a", "b", "c"]);

    // Already in expected positions: zero moveLayer calls.
    moveLayer(map as never, "c");
    moveLayer(map as never, "b", "c");
    moveLayer(map as never, "a", "b");
    assert.equal(counts.moveLayer, 0);

    // Out of position: moves cleanly and updates order.
    moveLayer(map as never, "a");
    assert.equal(counts.moveLayer, 1);
    assert.deepEqual(order, ["b", "c", "a"]);

    moveLayer(map as never, "c", "b");
    assert.equal(counts.moveLayer, 2);
    assert.deepEqual(order, ["c", "b", "a"]);
  });

  it("skips unchanged layer references in MapController.syncLayers and still handles reorders and style reloads", () => {
    const { map, order, counts } = makeFakeMap();
    const controller = new MapController();
    (controller as unknown as { map: unknown; styleReady: boolean }).map = map;
    (controller as unknown as { map: unknown; styleReady: boolean }).styleReady = true;

    const a = pointLayer("a");
    const b = pointLayer("b");
    const c = pointLayer("c");
    const d = pointLayer("d");
    controller.syncLayers([a, b, c, d]);
    assert.deepEqual(order, [
      "layer-a-circle",
      "layer-b-circle",
      "layer-c-circle",
      "layer-d-circle",
    ]);

    // Syncing again with identical references does zero paint/move work.
    counts.moveLayer = 0;
    counts.getPaintProperty = 0;
    controller.syncLayers([a, b, c, d]);
    assert.equal(counts.moveLayer, 0);
    assert.equal(counts.getPaintProperty, 0);

    // Editing only layer `d` syncs only `d`, leaving `a`, `b`, `c` skipped.
    const dEdited = { ...d, opacity: 0.4 };
    controller.syncLayers([a, b, c, dEdited]);
    assert.equal(counts.moveLayer, 0, "d is already topmost so moveLayer is skipped");
    assert.ok(counts.getPaintProperty > 0 && counts.getPaintProperty < 20);

    // Block-swap reorder [a, b, c, dEdited] -> [c, dEdited, a, b] where both
    // (a -> b) and (c -> dEdited) keep the same beforeId must still stack accurately!
    controller.syncLayers([c, dEdited, a, b]);
    assert.deepEqual(order, [
      "layer-c-circle",
      "layer-d-circle",
      "layer-a-circle",
      "layer-b-circle",
    ]);

    // After a style reload wipes the map, identical references are re-added cleanly.
    map.clearStyle();
    counts.addLayer = 0;
    controller.syncLayers([c, dEdited, a, b]);
    assert.equal(counts.addLayer, 4);
    assert.deepEqual(order, [
      "layer-c-circle",
      "layer-d-circle",
      "layer-a-circle",
      "layer-b-circle",
    ]);
  });

  it("re-anchors lower unchanged layers when an upper layer moves via beforeId or an external moveLayer", () => {
    const { map, order } = makeFakeMap();
    const controller = new MapController();
    (controller as unknown as { map: unknown; styleReady: boolean }).map = map;
    (controller as unknown as { map: unknown; styleReady: boolean }).styleReady = true;

    map.addLayer({ id: "external-x", type: "background" });
    const a = pointLayer("a");
    const b = pointLayer("b");
    controller.syncLayers([a, b]);
    assert.deepEqual(order, ["external-x", "layer-a-circle", "layer-b-circle"]);

    // Move B before external-x while leaving A unchanged: A must follow beneath B.
    const bBelowX = { ...b, beforeId: "external-x" };
    controller.syncLayers([a, bBelowX]);
    assert.deepEqual(order, ["layer-a-circle", "layer-b-circle", "external-x"]);

    // External plugin reorders native layer A above external-x: next sync with
    // identical store references must still repair the native stack.
    map.moveLayer("layer-a-circle");
    assert.deepEqual(order, ["layer-b-circle", "external-x", "layer-a-circle"]);
    controller.syncLayers([a, bBelowX]);
    assert.deepEqual(order, ["layer-a-circle", "layer-b-circle", "external-x"]);
  });

  it("keeps sync ordering work linear in the number of logical layers", () => {
    const { map, counts } = makeFakeMap();
    const controller = new CountingMapController();
    (controller as unknown as { map: unknown; styleReady: boolean }).map = map;
    (controller as unknown as { map: unknown; styleReady: boolean }).styleReady = true;
    const layers = Array.from(
      { length: 24 },
      (_, index) =>
        ({
          ...pointLayer(`layer-${index}`),
          metadata: {
            controlOwnsPaint: true,
            customLayerType: "custom",
            externalNativeLayer: true,
            nativeLayerIds: [`pending-${index}`],
          },
        }) satisfies GeoLibreLayer,
    );

    controller.syncLayers(layers);
    controller.candidateStyleLayerReads = 0;
    counts.getLayersOrder = 0;
    counts.getStyle = 0;
    controller.syncLayers(layers);

    assert.ok(
      controller.candidateStyleLayerReads <= layers.length * 5,
      `candidate style-layer reads must stay linear, got ${controller.candidateStyleLayerReads}`,
    );
    assert.ok(
      counts.getLayersOrder <= layers.length + 1,
      `live order reads must stay linear, got ${counts.getLayersOrder}`,
    );
    assert.ok(counts.getStyle <= 3, `style reads must stay constant, got ${counts.getStyle}`);
  });

  it("preserves anchors across companions, pending and out-of-band native layers", () => {
    const { map, order } = makeFakeMap();
    const controller = new MapController();
    (controller as unknown as { map: unknown; styleReady: boolean }).map = map;
    (controller as unknown as { map: unknown; styleReady: boolean }).styleReady = true;

    map.addLayer({ id: "external-anchor", type: "background" });
    // A vector control may materialize these companions after the first store
    // sync and append them out of band, as in #1404. Put the marker below the
    // circle so the anchor must follow the live order rather than metadata order.
    map.addLayer({ id: "layer-kml-marker", type: "symbol" });
    map.addLayer({ id: "kml-circle", type: "circle" });
    const kml = {
      ...pointLayer("kml"),
      metadata: {
        controlOwnsPaint: true,
        externalNativeLayer: true,
        nativeLayerIds: ["kml-circle", "layer-kml-marker"],
        sourceKind: "maplibre-gl-vector",
      },
    } satisfies GeoLibreLayer;
    const pending = {
      ...pointLayer("pending"),
      metadata: {
        controlOwnsPaint: true,
        customLayerType: "custom",
        externalNativeLayer: true,
        nativeLayerIds: ["pending-fill"],
      },
    } satisfies GeoLibreLayer;
    const top = { ...pointLayer("top"), beforeId: "external-anchor" };

    const stack = [pointLayer("bottom"), kml, pending, top];
    controller.syncLayers(stack);

    const expectedOrder = [
      "layer-bottom-circle",
      "kml-circle",
      "layer-kml-marker",
      "layer-top-circle",
      "external-anchor",
    ];
    assert.deepEqual(order, expectedOrder);

    // Mapbox GL has no getLayersOrder(). Its getStyle().layers fallback must
    // observe and repair the same out-of-band native-layer movement.
    Object.assign(map, { getLayersOrder: undefined });
    map.moveLayer("kml-circle");
    controller.syncLayers(stack);
    assert.deepEqual(order, expectedOrder);
  });

  it("WeakMap-caches heatmapWeightMax and supports GeoArrowBatch inputs", () => {
    let propertyReads = 0;
    const features = [
      {
        type: "Feature" as const,
        properties: Object.defineProperty({}, "w", {
          enumerable: true,
          get() {
            propertyReads += 1;
            return 250;
          },
        }),
        geometry: { type: "Point" as const, coordinates: [0, 0] },
      },
    ];
    const fc: FeatureCollection = { type: "FeatureCollection", features };
    const style = {
      ...DEFAULT_LAYER_STYLE,
      pointRenderer: "heatmap" as const,
      heatmapWeightProperty: "w",
    };

    assert.equal(heatmapWeightMax(style, fc), 250);
    assert.equal(propertyReads, 1);
    // Second call with the same features array hits the WeakMap cache.
    assert.equal(heatmapWeightMax(style, fc), 250);
    assert.equal(propertyReads, 1);

    // Replacing the features array invalidates the cache.
    const fc2: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { w: 500 },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    };
    assert.equal(heatmapWeightMax(style, fc2), 500);

    // GeoArrowBatch columnar support (int32/float64/string/nulls).
    const arrowInput: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { pop: 1200, score: "42.5" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
        {
          type: "Feature",
          properties: { pop: null, score: "99.5" },
          geometry: { type: "Point", coordinates: [1, 1] },
        },
        {
          type: "Feature",
          properties: { pop: 8500, score: "10" },
          geometry: { type: "Point", coordinates: [2, 2] },
        },
      ],
    };
    const columnarBatch = featureCollectionToGeoArrow(arrowInput, { columnar: true });
    assert.ok(columnarBatch, "batch created");
    assert.equal(
      heatmapWeightMax({ ...DEFAULT_LAYER_STYLE, heatmapWeightProperty: "pop" }, columnarBatch),
      8500,
    );
    assert.equal(
      heatmapWeightMax({ ...DEFAULT_LAYER_STYLE, heatmapWeightProperty: "score" }, columnarBatch),
      99.5,
    );
    // Legacy non-columnar GeoArrowBatch with row `properties`.
    const rowBatch = featureCollectionToGeoArrow(arrowInput, { columnar: false });
    assert.ok(rowBatch);
    assert.equal(
      heatmapWeightMax({ ...DEFAULT_LAYER_STYLE, heatmapWeightProperty: "pop" }, rowBatch),
      8500,
    );

    // End-to-end syncLayer with a GeoArrow-backed heatmap layer scales weight by max.
    const datasetId = registerVectorDataset(columnarBatch);
    try {
      const { map, layers } = makeFakeMap();
      const layer: GeoLibreLayer = {
        id: "ga-heat",
        name: "GeoArrow Heat",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: {
          ...DEFAULT_LAYER_STYLE,
          pointRenderer: "heatmap",
          heatmapWeightProperty: "pop",
        },
        datasetId,
        metadata: {},
      };
      syncLayer(map as never, layer);
      const paint = layers.get("layer-ga-heat-heatmap")?.paint as Record<string, unknown>;
      assert.deepEqual(paint["heatmap-weight"], [
        "/",
        ["max", 0, ["to-number", ["get", "pop"], 0]],
        8500,
      ]);
    } finally {
      deleteVectorDataset(datasetId);
    }
  });
});

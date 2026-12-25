import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as maplibregl from "maplibre-gl";
import { EDGE_LENGTH_LAYER_ID, EDGE_LENGTH_SOURCE_ID } from "../packages/map/src/edge-lengths";
import {
  DEFAULT_LAYER_STYLE,
  DEFAULT_PROJECT_PREFERENCES,
  BLANK_BASEMAP,
  compileSymbolStack,
  setActiveEllipsoidId,
  type GeoLibreLayer,
  type LayerStyle,
} from "@geolibre/core";
import { loadGeometryBuffer } from "../packages/map/src/derived-geometry";
import {
  createMapController,
  defaultBlankBackgroundColor,
  geolocateControlFactory,
  MapController,
  storyScaledPaintValue,
} from "../packages/map/src/map-controller";
import {
  createPMTilesStoreLayer,
  pmtilesLineDecorationLayerId,
} from "../packages/map/src/pmtiles-layer";

// Internal shape of MapController we reach into to inject a fake map. The
// controller only ever constructs a real maplibregl.Map through init(), which
// needs a DOM + WebGL; assigning a stub map plus styleReady lets us drive
// syncLayers and the camera/identify helpers in plain Node.
interface MapControllerInternals {
  map: unknown;
  styleReady: boolean;
  layerIds: string[];
  syncedLayers: GeoLibreLayer[];
  basemapStyleUrl: string;
}

interface FakeMap {
  order: string[];
  sources: Map<string, Record<string, unknown>>;
  layers: Map<string, Record<string, unknown>>;
  calls: { method: string; args: unknown[] }[];
  setDataCalls: { id: string; data: unknown }[];
  queueRenderedFeatures: (features: unknown[]) => void;
  /** Move the camera without firing anything, as a jump before a sync would. */
  setZoom: (zoom: number) => void;
  /** Whether `isMoving()` reports a camera animation or gesture in flight. */
  setMoving: (moving: boolean) => void;
  /** Fire a map event at every handler the controller registered for it. */
  emit: (event: string, payload?: unknown) => void;
}

/**
 * Stateful fake MapLibre map. Tracks sources, style layers, and their render
 * order across sync passes so a test can assert what the controller adds,
 * removes, reorders, and repaints. `order` is bottom-to-top render order, the
 * same convention map.moveLayer(id, beforeId) uses (id is moved beneath
 * beforeId).
 */
function makeFakeMap(initialBasemapLayers: string[] = ["basemap-bg"]): {
  map: unknown;
  fake: FakeMap;
} {
  const sources = new Map<string, Record<string, unknown>>();
  const sourceHandles = new Map<string, Record<string, unknown>>();
  const layers = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  const calls: { method: string; args: unknown[] }[] = [];
  const setDataCalls: { id: string; data: unknown }[] = [];
  const images = new Set<string>();
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  let pendingRenderedFeatures: unknown[] = [];
  let zoom = 4;
  let moving = false;

  for (const id of initialBasemapLayers) {
    // Background layers participate in basemap visibility/opacity sync.
    layers.set(id, { id, type: "background", paint: {} });
    order.push(id);
  }

  const record =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
    };

  const insertBefore = (id: string, beforeId?: string) => {
    const existing = order.indexOf(id);
    if (existing !== -1) order.splice(existing, 1);
    const at = beforeId ? order.indexOf(beforeId) : -1;
    if (at === -1) order.push(id);
    else order.splice(at, 0, id);
  };

  const map = {
    stop: () => {},
    getStyle: () => ({
      layers: order.map((id) => ({ id, ...layers.get(id) })),
      sources: Object.fromEntries(sources),
    }),
    getLayersOrder: () => [...order],
    getSource: (id: string) => {
      if (!sources.has(id)) return undefined;
      if (!sourceHandles.has(id)) {
        sourceHandles.set(id, {
          type: (sources.get(id)?.type as string) ?? "geojson",
          bounds: sources.get(id)?.bounds,
          // Mirrors RasterTileSource.serialize(): a copy of the original
          // source spec, used by getLayerRasterSource.
          serialize: () => ({ ...sources.get(id) }),
          setData: (data: unknown) => {
            const spec = sources.get(id);
            if (spec) spec.data = data;
            setDataCalls.push({ id, data });
            calls.push({ method: "setData", args: [id, data] });
          },
        });
      }
      return sourceHandles.get(id);
    },
    addSource: (id: string, spec: Record<string, unknown>) => {
      sources.set(id, spec);
      calls.push({ method: "addSource", args: [id, spec] });
    },
    removeSource: (id: string) => {
      sources.delete(id);
      sourceHandles.delete(id);
      calls.push({ method: "removeSource", args: [id] });
    },
    getLayer: (id: string) => (layers.has(id) ? { id, ...layers.get(id) } : undefined),
    hasImage: (id: string) => images.has(id),
    listImages: () => [...images],
    addImage: (id: string) => images.add(id),
    removeImage: (id: string) => images.delete(id),
    addLayer: (spec: Record<string, unknown>, beforeId?: string) => {
      layers.set(spec.id as string, spec);
      insertBefore(spec.id as string, beforeId);
      calls.push({ method: "addLayer", args: [spec, beforeId] });
    },
    removeLayer: (id: string) => {
      layers.delete(id);
      const at = order.indexOf(id);
      if (at !== -1) order.splice(at, 1);
      calls.push({ method: "removeLayer", args: [id] });
    },
    moveLayer: (id: string, beforeId?: string) => {
      insertBefore(id, beforeId);
      calls.push({ method: "moveLayer", args: [id, beforeId] });
    },
    getFilter: (id: string) => layers.get(id)?.filter,
    setFilter: (id: string, filter: unknown) => {
      const spec = layers.get(id);
      if (spec) spec.filter = filter;
      calls.push({ method: "setFilter", args: [id, filter] });
    },
    setPaintProperty: (id: string, key: string, value: unknown) => {
      const spec = layers.get(id);
      if (spec) {
        const paint = (spec.paint as Record<string, unknown>) ?? {};
        paint[key] = value;
        spec.paint = paint;
      }
      calls.push({ method: "setPaintProperty", args: [id, key, value] });
    },
    getPaintProperty: (id: string, key: string) =>
      (layers.get(id)?.paint as Record<string, unknown> | undefined)?.[key],
    setLayoutProperty: (id: string, key: string, value: unknown) => {
      const spec = layers.get(id);
      if (spec) {
        const layout = (spec.layout as Record<string, unknown>) ?? {};
        layout[key] = value;
        spec.layout = layout;
      }
      calls.push({ method: "setLayoutProperty", args: [id, key, value] });
    },
    getLayoutProperty: (id: string, key: string) =>
      (layers.get(id)?.layout as Record<string, unknown> | undefined)?.[key],
    setLayerZoomRange: (id: string, minzoom: number, maxzoom: number) => {
      const spec = layers.get(id);
      if (spec) {
        spec.minzoom = minzoom;
        spec.maxzoom = maxzoom;
      }
      calls.push({ method: "setLayerZoomRange", args: [id, minzoom, maxzoom] });
    },
    // Camera + query helpers used by the controller's public methods.
    project: (lngLat: [number, number]) => ({ x: lngLat[0], y: lngLat[1] }),
    queryRenderedFeatures: (_point?: unknown, opts?: { layers?: string[] }) => {
      // Honor the layers filter the real map applies, and do NOT clear the
      // queue on read: identifyFeatures calls this once per synced layer, so
      // clearing here would starve every layer after the first.
      if (!opts?.layers) return pendingRenderedFeatures;
      return pendingRenderedFeatures.filter((feature) =>
        opts.layers?.includes((feature as { layer?: { id?: string } }).layer?.id ?? ""),
      );
    },
    getCenter: () => ({ lng: -100, lat: 40 }),
    getBounds: () => ({
      getWest: () => -120,
      getSouth: () => 30,
      getEast: () => -80,
      getNorth: () => 50,
    }),
    getZoom: () => zoom,
    triggerRepaint: () => {},
    getBearing: () => 0,
    getPitch: () => 0,
    getProjection: () => ({ type: "mercator" }),
    // A laid-out viewport, so the camera helpers that scale with the canvas
    // (the globe-safe fit ceiling) have a real size to work from.
    getCanvas: () => ({ clientWidth: 576, clientHeight: 648 }),
    jumpTo: record("jumpTo"),
    dragPan: { isActive: () => false },
    dragRotate: { isActive: () => false },
    // Preference setters. Real MapLibre clamps the camera inside several of
    // these; the fake only records them, so a test that cares about the camera
    // asserts on jumpTo.
    getMinZoom: () => 0,
    setMinZoom: record("setMinZoom"),
    setMaxZoom: record("setMaxZoom"),
    setMaxPitch: record("setMaxPitch"),
    setRenderWorldCopies: record("setRenderWorldCopies"),
    setMaxBounds: record("setMaxBounds"),
    setTransformConstrain: record("setTransformConstrain"),
    setProjection: record("setProjection"),
    isMoving: () => moving,
    loaded: () => true,
    areTilesLoaded: () => true,
    flyTo: record("flyTo"),
    fitBounds: record("fitBounds"),
    cameraForBounds: (...args: unknown[]) => {
      calls.push({ method: "cameraForBounds", args });
      return { center: { lng: 51.9, lat: 35.7 }, zoom: 8.5 };
    },
    addControl: record("addControl"),
    removeControl: record("removeControl"),
    once: (event: string, handler: (event: unknown) => void) => {
      const wrapped = (payload: unknown) => {
        handlers.get(event)?.delete(wrapped);
        handler(payload);
      };
      const existing = handlers.get(event) ?? new Set();
      existing.add(wrapped);
      handlers.set(event, existing);
    },
    on: (event: string, handler: (event: unknown) => void) => {
      const existing = handlers.get(event) ?? new Set();
      existing.add(handler);
      handlers.set(event, existing);
    },
    off: (event: string, handler: (event: unknown) => void) => {
      handlers.get(event)?.delete(handler);
    },
  };

  const fake: FakeMap = {
    order,
    sources,
    layers,
    calls,
    setDataCalls,
    queueRenderedFeatures: (features) => {
      pendingRenderedFeatures = features;
    },
    setZoom: (next) => {
      zoom = next;
    },
    setMoving: (next) => {
      moving = next;
    },
    emit: (event, payload = { type: event }) => {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
  };
  return { map, fake };
}

/** Inject a fake map and mark the style ready so syncLayers runs. */
function controllerWith(map: unknown): MapController {
  const controller = createMapController();
  const internal = controller as unknown as MapControllerInternals;
  internal.map = map;
  internal.styleReady = true;
  return controller;
}

function internals(controller: MapController): MapControllerInternals {
  return controller as unknown as MapControllerInternals;
}

function pointLayer(
  id: string,
  patch: Partial<GeoLibreLayer> = {},
  style: Partial<LayerStyle> = {},
): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE, ...style },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    },
    ...patch,
  };
}

function rasterLayer(id: string, patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "raster",
    source: { type: "raster", tiles: ["https://example.com/{z}/{x}/{y}.png"] },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...patch,
  };
}

// An Add Vector Layer entry: the maplibre-gl-vector control owns the paint and
// creates the native style layers itself, so the store layer only names them.
function controlVectorLayer(id: string, patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      controlOwnsPaint: true,
      customLayerType: "fill",
      externalNativeLayer: true,
      nativeLayerIds: [`${id}-fill`, `${id}-outline`],
      sourceIds: [`${id}-source`],
      sourceKind: "maplibre-gl-vector",
    },
    ...patch,
  };
}

const circleId = (id: string) => `layer-${id}-circle`;
const clusterId = (id: string) => `layer-${id}-cluster`;
const clusterCountId = (id: string) => `layer-${id}-cluster-count`;
const heatmapId = (id: string) => `layer-${id}-heatmap`;
const markerId = (id: string) => `layer-${id}-marker`;
const rasterId = (id: string) => `layer-${id}-raster`;
const srcId = (id: string) => `source-${id}`;

describe("MapController.syncLayers reconciliation", () => {
  it("keeps a lower raster beneath every companion of a mixed KML point layer", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const kml = pointLayer("kml", {
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {
              __geolibre_kml_icon_url:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
            },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            properties: {},
            geometry: { type: "Point", coordinates: [1, 1] },
          },
        ],
      },
    });

    controller.syncLayers([rasterLayer("imagery"), kml]);

    const imageryIndex = fake.order.indexOf(rasterId("imagery"));
    assert.ok(imageryIndex >= 0);
    assert.ok(imageryIndex < fake.order.indexOf(markerId("kml")));
    assert.ok(imageryIndex < fake.order.indexOf(circleId("kml")));
  });

  it("runs the initial sync once and restores layers after a style reload", () => {
    const { map, fake } = makeFakeMap();
    const listeners = new Map<string, Set<() => void>>();
    Object.assign(map as object, {
      on: (event: string, listener: () => void) => {
        const eventListeners = listeners.get(event) ?? new Set();
        eventListeners.add(listener);
        listeners.set(event, eventListeners);
      },
      once: (event: string, listener: () => void) => {
        const eventListeners = listeners.get(event) ?? new Set();
        eventListeners.add(listener);
        listeners.set(event, eventListeners);
      },
      off: (event: string, listener: () => void) => listeners.get(event)?.delete(listener),
    });
    const controller = createMapController();
    const internal = internals(controller);
    internal.map = map;

    controller.waitAndSyncLayers([pointLayer("a")]);
    internal.styleReady = true;
    for (const listener of [...(listeners.get("style.load") ?? [])]) listener();
    for (const listener of [...(listeners.get("load") ?? [])]) listener();

    assert.equal(fake.calls.filter((call) => call.method === "addSource").length, 1);

    const styleMap = map as {
      removeLayer: (id: string) => void;
      removeSource: (id: string) => void;
    };
    styleMap.removeLayer(circleId("a"));
    styleMap.removeSource(srcId("a"));
    for (const listener of [...(listeners.get("style.load") ?? [])]) listener();

    assert.equal(fake.calls.filter((call) => call.method === "addSource").length, 2);
  });

  it("does nothing until the style is ready", () => {
    const { map, fake } = makeFakeMap();
    const controller = createMapController();
    // Inject the map but leave styleReady false.
    (controller as unknown as MapControllerInternals).map = map;

    controller.syncLayers([pointLayer("a")]);

    assert.equal(fake.calls.length, 0);
    assert.deepEqual(internals(controller).layerIds, []);
  });

  it("adds a layer's source and style layer, tracking ids and snapshot", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    const a = pointLayer("a");
    controller.syncLayers([a]);

    assert.ok(fake.sources.has(srcId("a")));
    assert.ok(fake.layers.has(circleId("a")));
    assert.deepEqual(internals(controller).layerIds, ["a"]);
    assert.deepEqual(internals(controller).syncedLayers, [a]);
  });

  it("removes the native source and layers when a layer drops out", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a"), pointLayer("b")]);
    assert.ok(fake.layers.has(circleId("a")));
    assert.ok(fake.layers.has(circleId("b")));

    controller.syncLayers([pointLayer("b")]);

    assert.ok(!fake.layers.has(circleId("a")), "a's style layer removed");
    assert.ok(!fake.sources.has(srcId("a")), "a's source removed");
    assert.ok(fake.layers.has(circleId("b")), "b is kept");
    assert.deepEqual(internals(controller).layerIds, ["b"]);
  });

  it("reorders style layers when the layer order changes", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a"), pointLayer("b")]);
    const userOrder = () => fake.order.filter((id) => id !== "basemap-bg");
    // Initial: index 0 sits below index 1 (a beneath b).
    assert.deepEqual(userOrder(), [circleId("a"), circleId("b")]);

    controller.syncLayers([pointLayer("b"), pointLayer("a")]);

    assert.deepEqual(userOrder(), [circleId("b"), circleId("a")]);
    assert.ok(
      fake.calls.some((c) => c.method === "moveLayer"),
      "reorder is applied via moveLayer, not a teardown",
    );
  });

  it("keeps a lower heatmap beneath every companion of an upper clustered layer", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([
      pointLayer("heat", {}, { pointRenderer: "heatmap" }),
      pointLayer("clusters", {}, { pointRenderer: "cluster" }),
    ]);

    const userOrder = fake.order.filter((id) => id !== "basemap-bg");
    const heatIndex = userOrder.indexOf(heatmapId("heat"));
    assert.ok(heatIndex !== -1, "heatmap layer exists");
    assert.ok(heatIndex < userOrder.indexOf(clusterId("clusters")), "beneath cluster bubbles");
    assert.ok(heatIndex < userOrder.indexOf(clusterCountId("clusters")), "beneath cluster counts");
    assert.ok(heatIndex < userOrder.indexOf(circleId("clusters")), "beneath unclustered points");
  });

  it("restacks every layer in one pass when a control adds its style layers late", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    // Bottom to top: a raster underlay, an Add Vector Layer polygon layer, and a
    // point overlay, the shape of the shared project in opengeos/GeoLibre#1404.
    const layers = [rasterLayer("under"), controlVectorLayer("vec"), pointLayer("over")];
    const userOrder = () => fake.order.filter((id) => id !== "basemap-bg");

    controller.syncLayers(layers);
    // The control's data is still loading, so its native layers do not exist yet.
    assert.deepEqual(userOrder(), [rasterId("under"), circleId("over")]);

    // maplibre-gl-vector finishes loading and adds its layers on top of the
    // style; the store write that follows drives one more sync pass.
    const styled = map as unknown as {
      addLayer: (spec: Record<string, unknown>) => void;
    };
    styled.addLayer({ id: "vec-fill", type: "fill", paint: {} });
    styled.addLayer({ id: "vec-outline", type: "line", paint: {} });
    controller.syncLayers(layers);

    assert.deepEqual(userOrder(), [rasterId("under"), "vec-fill", "vec-outline", circleId("over")]);
  });

  it("updates data in place via setData rather than recreating the source", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a")]);
    const addSourceCalls = () =>
      fake.calls.filter((c) => c.method === "addSource" && c.args[0] === srcId("a")).length;
    assert.equal(addSourceCalls(), 1);

    const moved = pointLayer("a");
    moved.geojson = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [10, 10] },
        },
      ],
    };
    controller.syncLayers([moved]);

    assert.equal(addSourceCalls(), 1, "source is not re-added");
    assert.equal(fake.setDataCalls.length, 1, "data refreshed via setData");
    assert.equal(fake.setDataCalls[0].id, srcId("a"));
  });

  it("does not resend unchanged data or style values", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const layer = pointLayer("a");

    controller.syncLayers([layer]);
    const writes = fake.calls.filter((call) =>
      ["setData", "setPaintProperty", "setLayoutProperty"].includes(call.method),
    ).length;

    controller.syncLayers([layer]);

    assert.equal(fake.setDataCalls.length, 0);
    assert.equal(
      fake.calls.filter((call) =>
        ["setData", "setPaintProperty", "setLayoutProperty"].includes(call.method),
      ).length,
      writes,
    );
  });

  it("recreates the source when a layer-level change demands it (clustering)", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a")]);
    assert.equal(fake.sources.get(srcId("a"))?.cluster, undefined);

    controller.syncLayers([pointLayer("a", {}, { pointRenderer: "cluster", clusterRadius: 40 })]);

    assert.equal(fake.sources.get(srcId("a"))?.cluster, true);
    assert.ok(
      fake.calls.some((c) => c.method === "removeSource" && c.args[0] === srcId("a")),
      "clustered source recreated",
    );
  });

  it("filters inline point data before building clusters", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const layer = pointLayer(
      "filtered-clusters",
      { filterExpression: ["==", ["get", "continent"], "Europe"] },
      { pointRenderer: "cluster" },
    );
    layer.geojson = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { continent: "Europe" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
        {
          type: "Feature",
          properties: { continent: "Asia" },
          geometry: { type: "Point", coordinates: [100, 0] },
        },
      ],
    };

    controller.syncLayers([layer]);

    const data = fake.sources.get(srcId(layer.id))?.data as GeoJSON.FeatureCollection;
    assert.deepEqual(
      data.features.map((feature) => feature.properties?.continent),
      ["Europe"],
    );
  });

  it("reuses the clustered filter result and re-derives it when the filter changes", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const geojson: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { continent: "Europe" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
        {
          type: "Feature",
          properties: { continent: "Asia" },
          geometry: { type: "Point", coordinates: [100, 0] },
        },
      ],
    };
    const filteredBy = (continent: string) => {
      const layer = pointLayer(
        "cluster-cache",
        { filterExpression: ["==", ["get", "continent"], continent] },
        { pointRenderer: "cluster" },
      );
      layer.geojson = geojson;
      return layer;
    };
    const sourceData = () =>
      fake.sources.get(srcId("cluster-cache"))?.data as GeoJSON.FeatureCollection;
    const continents = () => sourceData().features.map((f) => f.properties?.continent);

    controller.syncLayers([filteredBy("Europe")]);
    const first = sourceData();
    controller.syncLayers([filteredBy("Europe")]);
    assert.equal(sourceData(), first, "an unchanged filter keeps a stable data reference");

    // Only the current filter is cached, so switching away and back must
    // re-derive the result rather than serve a stale or missing entry.
    controller.syncLayers([filteredBy("Asia")]);
    assert.deepEqual(continents(), ["Asia"]);
    controller.syncLayers([filteredBy("Europe")]);
    assert.deepEqual(continents(), ["Europe"]);
  });

  it("re-derives a zoom-dependent clustered filter as the camera moves", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const geojson: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "a" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
        {
          type: "Feature",
          properties: { name: "b" },
          geometry: { type: "Point", coordinates: [10, 0] },
        },
      ],
    };
    // MapLibre clusters at the source, so this filter is applied to the source
    // data rather than by the renderer: nothing re-evaluates it against the
    // live camera unless the controller resyncs.
    const layer = pointLayer(
      "zoom-clusters",
      { filterExpression: [">=", ["zoom"], 8] },
      { pointRenderer: "cluster" },
    );
    layer.geojson = geojson;
    const featureCount = () =>
      (fake.sources.get(srcId("zoom-clusters"))?.data as GeoJSON.FeatureCollection).features.length;

    fake.setZoom(4);
    controller.syncLayers([layer]);
    assert.equal(featureCount(), 0, "below the threshold the filter hides both points");

    fake.setZoom(10);
    fake.emit("zoomend");
    assert.equal(featureCount(), 2, "crossing the threshold brings them back");

    fake.setZoom(3);
    fake.emit("zoomend");
    assert.equal(featureCount(), 0, "and crossing back hides them again");
  });

  it("leaves no zoom listener behind for a filter that does not read the zoom", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const clustered = (patch: Partial<GeoLibreLayer>) => {
      const layer = pointLayer("plain-clusters", patch, { pointRenderer: "cluster" });
      layer.geojson = {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { keep: true },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
        ],
      };
      return layer;
    };

    controller.syncLayers([clustered({ filterExpression: ["==", ["get", "keep"], true] })]);
    const before = fake.calls.length;
    fake.emit("zoomend");
    assert.equal(fake.calls.length, before, "no resync for a zoom-independent filter");

    // Adding one attaches the listener; dropping it again detaches.
    controller.syncLayers([clustered({ filterExpression: [">=", ["zoom"], 8] })]);
    fake.setZoom(9);
    fake.emit("zoomend");
    assert.ok(fake.calls.length > before, "a zoom-dependent filter resyncs");

    controller.syncLayers([clustered({ filterExpression: ["==", ["get", "keep"], true] })]);
    const settled = fake.calls.length;
    fake.emit("zoomend");
    assert.equal(fake.calls.length, settled, "listener detached with the filter");
  });

  it("applies a restored layer filter once the vector control creates its layers", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const filterExpression = ["==", ["get", "CONTINENT"], "Europe"];
    const layer = controlVectorLayer("countries", { filterExpression });
    const fillId = "countries-fill";

    // Reopening a project: the store carries the saved layer, but the control
    // has not replayed the file yet, so its native layers are not on the map.
    controller.syncLayers([layer]);
    assert.equal(fake.layers.has(fillId), false, "control has not added its layers yet");
    assert.equal(
      fake.calls.some((call) => call.method === "setFilter"),
      false,
      "nothing to filter yet",
    );

    // The control finishes loading and adds them. It reproduces the saved store
    // layer exactly, so no store change follows to trigger another sync.
    fake.layers.set(fillId, { id: fillId, type: "fill", paint: {} });
    fake.layers.set("countries-outline", { id: "countries-outline", type: "line", paint: {} });
    fake.emit("styledata");

    const filterCalls = fake.calls.filter((call) => call.method === "setFilter");
    assert.deepEqual(
      filterCalls.map((call) => call.args),
      [
        [fillId, filterExpression],
        ["countries-outline", filterExpression],
      ],
      "the persisted filter reaches every layer the control created",
    );
  });

  it("waits for every native layer before resyncing pending filters", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const layer = controlVectorLayer("countries", {
      filterExpression: ["==", ["get", "CONTINENT"], "Europe"],
    });

    controller.syncLayers([layer]);
    // Only half the control's layers have arrived: a sync now would filter one
    // and leave the other unfiltered, so it must hold.
    fake.layers.set("countries-fill", { id: "countries-fill", type: "fill", paint: {} });
    fake.emit("styledata");
    assert.equal(
      fake.calls.some((call) => call.method === "setFilter"),
      false,
      "held until the layer set is complete",
    );

    fake.layers.set("countries-outline", { id: "countries-outline", type: "line", paint: {} });
    fake.emit("styledata");
    assert.equal(
      fake.calls.filter((call) => call.method === "setFilter").length,
      2,
      "both native layers filtered",
    );
  });

  it("attaches no pending-filter listener for an unfiltered control layer", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([controlVectorLayer("countries")]);
    const before = fake.calls.length;
    fake.layers.set("countries-fill", { id: "countries-fill", type: "fill", paint: {} });
    fake.emit("styledata");

    assert.equal(fake.calls.length, before, "no resync without a filter to apply");
  });

  it("applies a visibility toggle as a layout property", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a")]);
    controller.syncLayers([pointLayer("a", { visible: false })]);

    const vis = fake.calls.find(
      (c) =>
        c.method === "setLayoutProperty" &&
        c.args[0] === circleId("a") &&
        c.args[1] === "visibility",
    );
    assert.ok(vis, "visibility synced");
    assert.equal(vis.args[2], "none");
  });

  it("repaints when a layer's paint style changes", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a")]);
    const paintCallCount = () =>
      fake.calls.filter((c) => c.method === "setPaintProperty" && c.args[0] === circleId("a"))
        .length;
    const before = paintCallCount();

    controller.syncLayers([pointLayer("a", {}, { fillColor: "#ff0000" })]);

    assert.ok(paintCallCount() > before, "paint properties were updated");
  });

  it("tears down a layer's native state when it is replaced by a different id", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([pointLayer("a")]);
    assert.ok(fake.layers.has(circleId("a")));

    // Replacing the geojson layer with a raster layer under a new id drops the
    // old id, so its source and style layers are reconciled away.
    controller.syncLayers([rasterLayer("r")]);

    assert.ok(!fake.layers.has(circleId("a")), "geojson layers torn down");
    assert.ok(!fake.sources.has(srcId("a")), "geojson source torn down");
    assert.ok(fake.layers.has("layer-r-raster"), "raster layer added");
    assert.deepEqual(internals(controller).layerIds, ["r"]);
  });

  it("keeps line and point sketches visible beside extruded polygons", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const mixed = pointLayer("mixed", {
      style: { ...DEFAULT_LAYER_STYLE, extrusionEnabled: true },
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
          {
            type: "Feature",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0],
                [1, 1],
              ],
            },
          },
          {
            type: "Feature",
            properties: { height: 10 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
    });

    controller.syncLayers([mixed]);

    assert.ok(fake.layers.has("layer-mixed-extrusion"));
    assert.ok(fake.layers.has("layer-mixed-circle"));
    assert.deepEqual(fake.layers.get("layer-mixed-line")?.filter, [
      "match",
      ["geometry-type"],
      ["LineString", "MultiLineString"],
      true,
      false,
    ]);
  });

  it("renders zoom-gated extrusions as flat fills below their cutoff", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const layer = pointLayer("massing", {
      style: {
        ...DEFAULT_LAYER_STYLE,
        extrusionEnabled: true,
        extrusionAdvancedStyleEnabled: true,
        extrusionHeightExpression:
          '["step",["zoom"],0,12,["max",0,["to-number",["get","height"],0]]]',
      },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { height: 10 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      },
    });

    controller.syncLayers([layer]);

    assert.equal(fake.layers.get("layer-massing-fill")?.maxzoom, 12);
    assert.equal(fake.layers.get("layer-massing-extrusion")?.minzoom, 12);
  });
});

function vectorTileLayer(id: string, patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "vector-tiles",
    source: {
      type: "vector",
      tiles: ["https://example.com/{z}/{x}/{y}.pbf"],
      sourceLayer: "buildings",
      sourceLayers: ["buildings"],
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...patch,
  };
}

const POLYGON_GEOMETRY_FILTER = [
  "match",
  ["geometry-type"],
  ["Polygon", "MultiPolygon"],
  true,
  false,
];

describe("MapController.syncLayers vector-tile time filtering", () => {
  // A Time Slider window on a tile layer is a filter expression evaluated per
  // feature as each tile decodes, so binding needs no local copy of the data.
  const timeFilter = ["all", [">=", ["to-number", ["get", "year"]], 1950]];

  it("leaves the geometry filter alone when no time filter is set", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([vectorTileLayer("vt")]);

    assert.deepEqual(fake.layers.get("layer-vt-vector")?.filter, POLYGON_GEOMETRY_FILTER);
  });

  it("combines the time window with each sub-layer's geometry filter", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([vectorTileLayer("vt", { timeFilter })]);

    assert.deepEqual(fake.layers.get("layer-vt-vector")?.filter, [
      "all",
      POLYGON_GEOMETRY_FILTER,
      timeFilter,
    ]);
    assert.deepEqual(fake.layers.get("layer-vt-vector-line")?.filter, [
      "all",
      [
        "match",
        ["geometry-type"],
        ["LineString", "MultiLineString", "Polygon", "MultiPolygon"],
        true,
        false,
      ],
      timeFilter,
    ]);
    assert.deepEqual(fake.layers.get("layer-vt-vector-circle")?.filter, [
      "all",
      ["match", ["geometry-type"], ["Point", "MultiPoint"], true, false],
      timeFilter,
    ]);
  });

  it("combines a persistent expression filter with transient filters", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const filterExpression = ["==", ["get", "status"], "open"];

    controller.syncLayers([vectorTileLayer("vt", { timeFilter, filterExpression })]);

    assert.deepEqual(fake.layers.get("layer-vt-vector")?.filter, [
      "all",
      POLYGON_GEOMETRY_FILTER,
      timeFilter,
      filterExpression,
    ]);
  });

  it("applies the window to an extruded tile layer", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([
      vectorTileLayer("vt", {
        timeFilter,
        style: { ...DEFAULT_LAYER_STYLE, extrusionEnabled: true },
      }),
    ]);

    assert.deepEqual(fake.layers.get("layer-vt-vector-extrusion")?.filter, [
      "all",
      POLYGON_GEOMETRY_FILTER,
      timeFilter,
    ]);
  });

  it("drops the window again when the layer is unbound", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.syncLayers([vectorTileLayer("vt", { timeFilter })]);
    // Unbinding clears the transient filter; the next sync must restore the
    // bare geometry filter rather than leave the last window applied.
    controller.syncLayers([vectorTileLayer("vt", { timeFilter: undefined })]);

    assert.deepEqual(fake.layers.get("layer-vt-vector")?.filter, POLYGON_GEOMETRY_FILTER);
  });
});

describe("MapController basemap controls", () => {
  it("uses the light theme default when no DOM is available", () => {
    assert.equal(defaultBlankBackgroundColor(), "#ffffff");
    assert.equal(defaultBlankBackgroundColor(true), "#262626");
  });

  it("applies custom colors only to the Blank background", () => {
    const blankLayerId = "geolibre-blank-background";
    const { map, fake } = makeFakeMap([blankLayerId]);
    const controller = controllerWith(map);
    const internal = internals(controller);

    internal.basemapStyleUrl = BLANK_BASEMAP;
    controller.setBlankBackgroundColor("#123abc");
    assert.ok(
      fake.calls.some(
        (call) =>
          call.method === "setPaintProperty" &&
          call.args[0] === blankLayerId &&
          call.args[1] === "background-color" &&
          call.args[2] === "#123abc",
      ),
    );

    fake.calls.length = 0;
    internal.basemapStyleUrl = "geolibre://basemap/moon";
    controller.setBlankBackgroundColor("#ff0000");
    assert.equal(fake.calls.length, 0);
  });

  it("hides and shows basemap style layers", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a")]);

    controller.setBasemapVisible(false);

    // The initial sync already set visibility once; assert the latest call.
    const hidden = fake.calls.findLast(
      (c) =>
        c.method === "setLayoutProperty" &&
        c.args[0] === "basemap-bg" &&
        c.args[1] === "visibility",
    );
    assert.ok(hidden);
    assert.equal(hidden.args[2], "none");
  });

  it("excludes user style layers from the basemap layer set", () => {
    const { map } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a")]);

    const ids = controller.getBasemapStyleLayerIds();
    assert.ok(ids.includes("basemap-bg"));
    assert.ok(!ids.includes(circleId("a")), "user layers are not basemap layers");
  });

  it("claims a control's rebuilt render layer through its source (#1882)", () => {
    // maplibre-gl-vector rebuilds its point layers asynchronously on a
    // point-renderer change, so the store snapshot can still name the old
    // circle while the map already holds the replacement heatmap. Both read the
    // layer's own source, which is what identifies them as user data. Cover the
    // singular `sourceId` too: registrations use either shape.
    const sourceShapes = [
      { label: "sourceIds", source: { sourceIds: ["pts-source"] } },
      { label: "sourceId", source: { sourceId: "pts-source" } },
    ];
    for (const { label, source } of sourceShapes) {
      const { map, fake } = makeFakeMap();
      const controller = controllerWith(map);
      const layer = controlVectorLayer("pts");
      controller.syncLayers([
        {
          ...layer,
          metadata: { ...layer.metadata, sourceIds: undefined, ...source },
        },
      ]);
      fake.layers.set("pts-heatmap", {
        id: "pts-heatmap",
        type: "heatmap",
        source: "pts-source",
        paint: { "heatmap-opacity": 1 },
      });
      fake.order.push("pts-heatmap");

      assert.ok(!controller.getBasemapStyleLayerIds().includes("pts-heatmap"), label);

      controller.setBasemapVisible(false);
      controller.setBasemapOpacity(0.25);

      assert.ok(
        !fake.calls.some(
          (call) =>
            call.args[0] === "pts-heatmap" &&
            (call.method === "setLayoutProperty" || call.method === "setPaintProperty"),
        ),
        `the Background controls leave the rebuilt heatmap alone (${label})`,
      );
    }
  });

  it("keeps shapes derived from a layer independent from basemap visibility and opacity", async () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const styles: Partial<LayerStyle>[] = [
      { geometryGenerator: "arrow", geometryGeneratorArrowProperty: "change" },
      { geometryGenerator: "buffer" },
      { geometryGenerator: "centroid" },
      { invertedFillEnabled: true },
    ];
    const ring = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ];
    const geojson: GeoLibreLayer["geojson"] = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { change: 5 },
          geometry: { type: "Polygon", coordinates: [ring] },
        },
      ],
    };
    controller.syncLayers(
      styles.map((style, index) => pointLayer(`l${index}`, { geojson }, style)),
    );
    // Buffers are drawn once their code is loaded, with no change to the layers.
    assert.ok(!fake.layers.has("layer-l1-generator-fill"));
    assert.ok(controller.getRenderStatus().pending.includes("Buffer geometry"));
    await loadGeometryBuffer();
    await new Promise(setImmediate);
    assert.ok(!controller.getRenderStatus().pending.includes("Buffer geometry"));
    const derived = [...fake.layers.keys()].filter((id) => /-generator-|-inverted-/.test(id));
    assert.deepEqual(derived.sort(), [
      "layer-l0-generator-arrow",
      "layer-l1-generator-fill",
      "layer-l1-generator-line",
      "layer-l2-generator-circle",
      "layer-l3-inverted-fill",
    ]);
    fake.calls.length = 0;

    controller.setBasemapVisible(false);
    controller.setBasemapOpacity(0.25);

    assert.deepEqual(controller.getBasemapStyleLayerIds(), ["basemap-bg"]);
    assert.deepEqual(
      fake.calls.filter(
        ({ method, args }) =>
          derived.includes(args[0] as string) &&
          (method === "setLayoutProperty" || method === "setPaintProperty"),
      ),
      [],
    );
  });

  it("keeps KML marker symbols independent from basemap visibility and opacity", () => {
    for (const type of ["geojson", "vector-tiles"] as const) {
      const { map, fake } = makeFakeMap();
      const controller = controllerWith(map);
      controller.syncLayers([controlVectorLayer("kml", { type })]);
      fake.layers.set(markerId("kml"), {
        id: markerId("kml"),
        type: "symbol",
        paint: { "icon-opacity": 1 },
      });
      fake.order.push(markerId("kml"));

      assert.ok(!controller.getBasemapStyleLayerIds().includes(markerId("kml")));

      controller.setBasemapVisible(false);
      controller.setBasemapOpacity(0.25);

      assert.ok(
        !fake.calls.some(
          (call) =>
            call.args[0] === markerId("kml") &&
            (call.method === "setLayoutProperty" || call.method === "setPaintProperty"),
        ),
        `background controls do not update the ${type} KML marker symbol`,
      );
    }
  });

  it("scales basemap opacity from the layer's original paint value", () => {
    const { map, fake } = makeFakeMap();
    fake.layers.set("basemap-bg", {
      id: "basemap-bg",
      type: "background",
      paint: { "background-opacity": 0.8 },
    });
    const controller = controllerWith(map);

    controller.setBasemapOpacity(0.5);

    const set = fake.calls.find(
      (c) =>
        c.method === "setPaintProperty" &&
        c.args[0] === "basemap-bg" &&
        c.args[1] === "background-opacity",
    );
    assert.ok(set);
    assert.equal(set.args[2], 0.4);
  });

  // #3874: an opaque raster basemap above the vector basemap's fill-extrusion
  // layers covers them visually but not their depth, which clips later 3D
  // layers. The controller must hide those extrusions while the raster sits
  // above them, and bring them back once it does not.
  const basemapRaster = (id: string): GeoLibreLayer =>
    rasterLayer(id, {
      metadata: {
        sourceKind: "maplibre-basemap-control",
        externalNativeLayer: true,
        nativeLayerIds: [id],
        sourceIds: [`${id}-source`],
      },
    });

  const addStyleLayer = (fake: FakeMap, id: string, type: string, beforeId?: string) => {
    fake.layers.set(id, { id, type, paint: {}, layout: {} });
    if (beforeId) fake.order.splice(fake.order.indexOf(beforeId), 0, id);
    else fake.order.push(id);
  };

  const visibilityOf = (fake: FakeMap, id: string): unknown => {
    const layer = fake.layers.get(id);
    if (!layer) return undefined;
    const layout = layer.layout as { visibility?: unknown } | undefined;
    return layout?.visibility ?? "visible";
  };

  it("hides basemap extrusions under an opaque raster basemap", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);

    controller.syncLayers([basemapRaster("osm-standard")]);

    // No beforeId -> the raster lands on top of the extrusion.
    assert.deepEqual(fake.order, ["basemap-bg", "building-3d", "osm-standard"]);
    assert.equal(visibilityOf(fake, "building-3d"), "none");
    assert.equal(visibilityOf(fake, "basemap-bg"), "visible");
    assert.equal(visibilityOf(fake, "missing-layer"), undefined);
  });

  it("restores basemap extrusions when the raster basemap is removed", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);

    controller.syncLayers([basemapRaster("osm-standard")]);
    assert.equal(visibilityOf(fake, "building-3d"), "none");

    controller.syncLayers([]);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");
  });

  it("restores basemap extrusions when the raster basemap is hidden", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);

    const raster = basemapRaster("osm-standard");
    controller.syncLayers([raster]);
    assert.equal(visibilityOf(fake, "building-3d"), "none");

    controller.syncLayers([{ ...raster, visible: false }]);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");
  });

  it("keeps extrusions visible when the raster sits below them", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);
    const raster = basemapRaster("osm-standard");
    // Basemaps panel before_id -> the raster is inserted under the extrusion.
    raster.beforeId = "building-3d";

    controller.syncLayers([raster]);

    assert.ok(
      fake.order.indexOf("osm-standard") < fake.order.indexOf("building-3d"),
      "raster below extrusion",
    );
    assert.equal(visibilityOf(fake, "building-3d"), "visible");
  });

  it("keeps extrusions visible under a translucent raster basemap", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);
    const raster = basemapRaster("osm-standard");
    raster.opacity = 0.5;

    controller.syncLayers([raster]);

    assert.equal(visibilityOf(fake, "building-3d"), "visible");
  });

  it("updates extrusion occlusion when story playback fades the raster basemap", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);
    const raster = basemapRaster("osm-standard");

    controller.syncLayers([raster]);
    assert.equal(visibilityOf(fake, "building-3d"), "none");

    // Fading the raster out during story playback restores the buildings immediately.
    controller.setStoryLayerOpacity("osm-standard", 0);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");

    // A later sync while the story fade is active keeps buildings visible.
    controller.syncLayers([raster]);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");

    // Fading back to opaque (or restoring styles) hides the buildings again.
    controller.setStoryLayerOpacity("osm-standard", 1);
    assert.equal(visibilityOf(fake, "building-3d"), "none");

    controller.setStoryLayerOpacity("osm-standard", 0.4);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");
    controller.restoreLayerStyles();
    assert.equal(visibilityOf(fake, "building-3d"), "none");
  });

  it("ignores raster basemaps outside their zoom range and updates on zoom crossings", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);
    const raster = basemapRaster("osm-standard");
    raster.style = { ...raster.style, minZoom: 10, maxZoom: 16 };

    // Default fake zoom is 4 (below minZoom 10), so the raster does not render.
    controller.syncLayers([raster]);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");

    // Crossing into [10, 16) hides the extrusions.
    fake.setZoom(12);
    fake.emit("zoom");
    assert.equal(visibilityOf(fake, "building-3d"), "none");

    // Crossing past maxZoom (exclusive in MapLibre) restores them.
    fake.setZoom(16);
    fake.emit("zoom");
    assert.equal(visibilityOf(fake, "building-3d"), "visible");

    // Removing the raster detaches the zoom listener cleanly.
    controller.syncLayers([]);
    fake.setZoom(12);
    fake.emit("zoom");
    assert.equal(visibilityOf(fake, "building-3d"), "visible");
  });

  it("tracks the default maxZoom 24 boundary when zooming down from 24 to 23", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);

    // Default raster zoom range is [0, 24), so at zoom 24 it does not render.
    fake.setZoom(24);
    controller.syncLayers([basemapRaster("osm-standard")]);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");

    // Zooming down to 23 enters [0, 24) and hides the occluded extrusion.
    fake.setZoom(23);
    fake.emit("zoom");
    assert.equal(visibilityOf(fake, "building-3d"), "none");
  });

  // #781: with terrain on, MapLibre does not drape symbol, circle or heatmap
  // layers, so at high zoom the basemap's labels render through an opaque
  // raster above them. They must be hidden like the extrusions.
  it("hides basemap labels, circles and heatmaps under an opaque raster basemap", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "road-label", "symbol");
    addStyleLayer(fake, "poi-dot", "circle");
    addStyleLayer(fake, "poi-heat", "heatmap");
    addStyleLayer(fake, "water", "fill");
    const controller = controllerWith(map);
    const raster = basemapRaster("usgs-topo");

    controller.syncLayers([raster]);
    for (const id of ["road-label", "poi-dot", "poi-heat"]) {
      assert.equal(visibilityOf(fake, id), "none", `${id} hidden`);
    }
    // Draped types stay visible: the raster above covers them on terrain too.
    assert.equal(visibilityOf(fake, "water"), "visible");
    assert.equal(visibilityOf(fake, "basemap-bg"), "visible");

    controller.syncLayers([{ ...raster, opacity: 0.5 }]);
    for (const id of ["road-label", "poi-dot", "poi-heat"]) {
      assert.equal(visibilityOf(fake, id), "visible", `${id} restored`);
    }
  });

  it("keeps basemap labels above the raster basemap visible", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "road-label", "symbol");
    const controller = controllerWith(map);
    const raster = basemapRaster("usgs-topo");
    raster.beforeId = "road-label";

    controller.syncLayers([raster]);

    assert.ok(fake.order.indexOf("usgs-topo") < fake.order.indexOf("road-label"));
    assert.equal(visibilityOf(fake, "road-label"), "visible");
  });

  const waybackRaster = (id: string): GeoLibreLayer =>
    rasterLayer(id, {
      metadata: {
        sourceKind: "esri-wayback-persistent",
        externalNativeLayer: true,
        nativeLayerIds: [id],
        sourceIds: [`${id}-source`],
        waybackItemUrl:
          "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/10/{level}/{row}/{col}",
      },
    });

  const occludableBasemap = (): { fake: FakeMap; controller: MapController } => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    addStyleLayer(fake, "road-label", "symbol");
    return { fake, controller: controllerWith(map) };
  };

  const assertBasemapShown = (fake: FakeMap, message: string) => {
    assert.equal(visibilityOf(fake, "building-3d"), "visible", `${message}: building-3d`);
    assert.equal(visibilityOf(fake, "road-label"), "visible", `${message}: road-label`);
  };

  it("keeps the basemap visible under a translucent, hidden or lower Wayback raster", () => {
    {
      const { fake, controller } = occludableBasemap();
      controller.syncLayers([{ ...waybackRaster("wayback-2014"), opacity: 0.5 }]);
      assertBasemapShown(fake, "translucent");
    }
    {
      const { fake, controller } = occludableBasemap();
      controller.syncLayers([{ ...waybackRaster("wayback-2014"), visible: false }]);
      assertBasemapShown(fake, "hidden");
    }
    {
      const { fake, controller } = occludableBasemap();
      controller.syncLayers([{ ...waybackRaster("wayback-2014"), beforeId: "building-3d" }]);
      assert.ok(fake.order.indexOf("wayback-2014") < fake.order.indexOf("building-3d"));
      assertBasemapShown(fake, "below");
    }
  });

  it("updates Wayback occlusion when story playback fades the raster", () => {
    const { fake, controller } = occludableBasemap();
    controller.syncLayers([waybackRaster("wayback-2014")]);
    assert.equal(visibilityOf(fake, "road-label"), "none");

    controller.setStoryLayerOpacity("wayback-2014", 0.5, 0);
    assertBasemapShown(fake, "faded");

    controller.setStoryLayerOpacity("wayback-2014", 1, 0);
    assert.equal(visibilityOf(fake, "road-label"), "none");
  });

  it("keeps the basemap visible under an opaque raster with a blend mode", () => {
    for (const raster of [waybackRaster("wayback-2014"), basemapRaster("usgs-topo")]) {
      const { fake, controller } = occludableBasemap();
      controller.syncLayers([{ ...raster, style: { ...raster.style, blendMode: "multiply" } }]);
      assertBasemapShown(fake, `${raster.id} multiply`);
    }
  });

  it("counts an opaque Esri Wayback raster as covering the basemap", () => {
    const { fake, controller } = occludableBasemap();
    const wayback = waybackRaster("wayback-2014");

    controller.syncLayers([wayback]);
    assert.equal(fake.order.at(-1), "wayback-2014");
    assert.equal(visibilityOf(fake, "building-3d"), "none");
    assert.equal(visibilityOf(fake, "road-label"), "none");

    controller.syncLayers([{ ...wayback, visible: false }]);
    assert.equal(visibilityOf(fake, "building-3d"), "visible");
    assert.equal(visibilityOf(fake, "road-label"), "visible");
  });

  // The catalog's transparent overlays (labels, traffic, railways, trails)
  // arrive at opacity 1 like every other raster, but the style and its
  // buildings show through them, so they must not count as covers.
  const overlayRaster = (id: string, basemapProvider: string, category: string): GeoLibreLayer => {
    const raster = basemapRaster(id);
    return {
      ...raster,
      metadata: { ...raster.metadata, basemapId: id, basemapProvider, category },
    };
  };

  for (const [id, provider, category] of [
    ["carto-positron-only-labels", "carto", "Labels"],
    ["tomtom-traffic-flow-relative", "tomtom", "Traffic"],
    ["openrailwaymap", "openrailwaymap", "Transport"],
    ["waymarkedtrails-hiking", "waymarkedtrails", "Outdoor"],
  ] as const) {
    it(`keeps extrusions visible under the ${id} overlay at full opacity`, () => {
      const { map, fake } = makeFakeMap(["basemap-bg"]);
      addStyleLayer(fake, "building-3d", "fill-extrusion");
      const controller = controllerWith(map);

      controller.syncLayers([overlayRaster(id, provider, category)]);

      assert.deepEqual(fake.order, ["basemap-bg", "building-3d", id]);
      assert.equal(visibilityOf(fake, "building-3d"), "visible");
    });
  }

  it("still hides extrusions under an opaque raster stacked beneath an overlay", () => {
    const { map, fake } = makeFakeMap(["basemap-bg"]);
    addStyleLayer(fake, "building-3d", "fill-extrusion");
    const controller = controllerWith(map);

    controller.syncLayers([
      basemapRaster("osm-standard"),
      overlayRaster("openrailwaymap", "openrailwaymap", "Transport"),
    ]);

    assert.deepEqual(fake.order, ["basemap-bg", "building-3d", "osm-standard", "openrailwaymap"]);
    assert.equal(visibilityOf(fake, "building-3d"), "none");
  });
});

describe("MapController camera and query helpers", () => {
  // setActiveEllipsoidId writes a module-level singleton, so reset it here
  // rather than inline: an inline reset after an assertion never runs when that
  // assertion fails, silently leaving a non-Earth body active for later tests.
  afterEach(() => setActiveEllipsoidId("earth"));

  it("publishes geographic map clicks and removes the listener on cleanup", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const clicks: [number, number][] = [];
    const unsubscribe = controller.onMapClick((lngLat) => clicks.push(lngLat));

    fake.emit("click", { lngLat: { lng: -76.5, lat: 39.25 } });
    assert.deepEqual(clicks, [[-76.5, 39.25]]);

    unsubscribe();
    fake.emit("click", { lngLat: { lng: 10, lat: 20 } });
    assert.deepEqual(clicks, [[-76.5, 39.25]]);
  });

  // The defensive probe in readCameraAltitude exists precisely because a
  // MapLibre bump could drop or rename transform.getCameraAltitude; without
  // these cases that fallback was never exercised (the fake map has no
  // transform at all, so every other test hit the null path by accident).
  it("returns no camera altitude when MapLibre does not expose one", () => {
    const { map } = makeFakeMap();
    const controller = controllerWith(map);
    assert.equal(controller.readCameraAltitude(), null);
  });

  it("reads and body-scales the camera altitude when MapLibre exposes it", () => {
    const { map } = makeFakeMap();
    (map as { transform?: unknown }).transform = { getCameraAltitude: () => 8000 };
    const controller = controllerWith(map);
    setActiveEllipsoidId("earth");
    assert.equal(controller.readCameraAltitude(), 8000);

    // On a smaller body the Mercator-derived altitude must scale down.
    setActiveEllipsoidId("moon");
    const onMoon = controller.readCameraAltitude();
    assert.ok(onMoon !== null && onMoon < 3000, `expected a scaled altitude, got ${onMoon}`);
  });

  it("reads a 6.19 camera's projectedCamera when there is no transform", () => {
    const { map } = makeFakeMap();
    (map as { _camera?: unknown })._camera = {
      projectedCamera: {
        projection: "mercator",
        pitchInRadians: 0,
        cameraToCenterDistance: 1000,
        pixelsPerMeter: 1,
        elevation: 50,
      },
    };
    const controller = controllerWith(map);
    setActiveEllipsoidId("earth");
    assert.equal(controller.readCameraAltitude(), 1050);
  });

  it("returns no camera altitude when MapLibre throws", () => {
    const { map } = makeFakeMap();
    (map as { transform?: unknown }).transform = {
      getCameraAltitude: () => {
        throw new Error("degenerate transform");
      },
    };
    const controller = controllerWith(map);
    assert.equal(controller.readCameraAltitude(), null);
  });

  it("rescales a held altitude when only the body changes", () => {
    // The planet switcher changes the active body without moving the camera, so
    // the same MapLibre altitude must read differently for the new radius.
    const { map } = makeFakeMap();
    (map as { transform?: unknown }).transform = { getCameraAltitude: () => 10000 };
    const controller = controllerWith(map);
    setActiveEllipsoidId("earth");
    const onEarth = controller.readCameraAltitude();
    setActiveEllipsoidId("mars");
    const onMars = controller.readCameraAltitude();
    assert.ok(onEarth !== null && onMars !== null);
    assert.ok(onMars < onEarth, `Mars altitude should be smaller: ${onMars} vs ${onEarth}`);
  });

  it("reads the current view from the map", () => {
    const { map } = makeFakeMap();
    const controller = controllerWith(map);

    assert.deepEqual(controller.readView(), {
      center: [-100, 40],
      zoom: 4,
      bearing: 0,
      pitch: 0,
      bbox: [-120, 30, -80, 50],
    });
  });

  it("does not jumpTo while the user is dragging, so inertia can be grabbed", () => {
    const { map, fake } = makeFakeMap();
    (map as { dragPan: { isActive: () => boolean } }).dragPan = { isActive: () => true };
    const controller = controllerWith(map);

    controller.applyView({
      center: [12, 48],
      zoom: 6,
      bearing: 0,
      pitch: 0,
    });

    assert.ok(
      !fake.calls.some((c) => c.method === "jumpTo"),
      "jumpTo would Camera.stop() the in-progress drag",
    );
  });

  it("does not jumpTo while the user is rotating", () => {
    const { map, fake } = makeFakeMap();
    (map as { dragRotate: { isActive: () => boolean } }).dragRotate = {
      isActive: () => true,
    };
    const controller = controllerWith(map);

    controller.applyView({
      center: [12, 48],
      zoom: 6,
      bearing: 0,
      pitch: 0,
    });

    assert.ok(!fake.calls.some((c) => c.method === "jumpTo"));
  });

  it("jumps when the user is not dragging", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.applyView({
      center: [12, 48],
      zoom: 6,
      bearing: 0,
      pitch: 0,
    });

    const jump = fake.calls.find((c) => c.method === "jumpTo");
    assert.ok(jump);
    assert.deepEqual((jump.args[0] as { center: [number, number] }).center, [12, 48]);
  });

  // Issue #3083: the store's echo of the view the map wrote on moveend must
  // not jump, or it stops a camera move started in between.
  const storeView = (lng: number) => ({
    center: [lng, 0] as [number, number],
    zoom: 4,
    bearing: 0,
    pitch: 0,
  });

  it("does not jump to a store echo of the map's own view", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    const echo = storeView(1);
    controller.markStoreEcho(echo);
    controller.applyStoreView(echo);

    assert.ok(!fake.calls.some((c) => c.method === "jumpTo"));
  });

  it("skips each echo even when a later moveend overtook an earlier one", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    const a = storeView(1);
    const b = storeView(2);
    controller.markStoreEcho(a);
    controller.markStoreEcho(b);
    controller.applyStoreView(a);
    controller.applyStoreView(b);

    assert.ok(!fake.calls.some((c) => c.method === "jumpTo"));
  });

  it("jumps to a view set from outside even when it equals an echo", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    const echo = storeView(1);
    controller.markStoreEcho(echo);
    controller.markStoreEcho(storeView(2));
    controller.applyStoreView({ ...echo });

    assert.ok(fake.calls.some((c) => c.method === "jumpTo"));
  });

  it("skips an echo only once", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    const echo = storeView(1);
    controller.markStoreEcho(echo);
    controller.applyStoreView(echo);
    controller.applyStoreView(echo);

    assert.equal(fake.calls.filter((c) => c.method === "jumpTo").length, 1);
  });

  it("normalizes the projection to globe/mercator", () => {
    const { map } = makeFakeMap();
    const controller = controllerWith(map);
    assert.equal(controller.readProjection(), "mercator");
  });

  it("normalizes any non-mercator projection to globe", () => {
    const { map } = makeFakeMap();
    (map as { getProjection: () => unknown }).getProjection = () => ({
      type: "globe",
    });
    const controller = controllerWith(map);
    assert.equal(controller.readProjection(), "globe");
  });

  it("flies to a degenerate point box instead of fitting bounds", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.fitBounds([5, 5, 5, 5]);

    assert.ok(fake.calls.some((c) => c.method === "flyTo"));
    assert.ok(!fake.calls.some((c) => c.method === "fitBounds"));
  });

  it("rejects a non-finite bounds box", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.fitBounds([0, 0, Number.NaN, 1]);

    assert.equal(fake.calls.length, 0);
  });

  it("caps a world-spanning fit at the flat-map zoom so the data stays in frame", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    // A mostly-US point layer with a few records in Europe and Asia: the
    // globe camera would answer this 259°-wide box with zoom ~2, hiding every
    // feature behind the horizon.
    controller.fitBounds([-124.16, 16.53, 135.51, 51.58]);

    const fit = fake.calls.find((c) => c.method === "fitBounds");
    assert.ok(fit, "fits the bounds");
    const options = fit.args[1] as { maxZoom?: number };
    assert.ok(typeof options.maxZoom === "number");
    assert.ok(
      Math.abs(options.maxZoom - 0.4255) < 0.001,
      `expected the flat-map fit (~0.4255), got ${options.maxZoom}`,
    );
  });

  it("leaves an extent the globe can frame uncapped", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    // A city-sized box is nowhere near the hemisphere MapLibre's globe fit
    // mishandles, so no ceiling is imposed and the camera is left as it was.
    controller.fitBounds([-83.93, 35.94, -83.9, 35.97]);

    const fit = fake.calls.find((c) => c.method === "fitBounds");
    assert.ok(fit);
    assert.ok(!("maxZoom" in (fit.args[1] as object)));
  });

  it("omits the fit ceiling when the canvas has not been laid out", () => {
    const { map, fake } = makeFakeMap();
    (map as { getCanvas: () => unknown }).getCanvas = () => ({
      clientWidth: 0,
      clientHeight: 0,
    });
    const controller = controllerWith(map);

    controller.fitBounds([-124.16, 16.53, 135.51, 51.58]);

    const fit = fake.calls.find((c) => c.method === "fitBounds");
    assert.ok(fit);
    assert.ok(!("maxZoom" in (fit.args[1] as object)));
  });

  it("applies the fit ceiling before comparing against a layer's min render zoom", () => {
    const { map, fake } = makeFakeMap();
    // `cameraForBounds` shares the globe over-zoom, so the fake reports a
    // camera above the tile source's minzoom for a world-scale extent. Capped
    // at the flat-map fit the extent is well below it, and the layer must fly
    // to its minimum render zoom rather than fit to an empty viewport.
    (map as { cameraForBounds: unknown }).cameraForBounds = () => ({
      center: { lng: 0, lat: 0 },
      zoom: 2.36,
    });
    const controller = controllerWith(map);

    controller.fitLayer(
      pointLayer("global-tiles", {
        type: "vector-tiles",
        source: { type: "vector-tiles", minzoom: 2 },
        geojson: undefined,
        metadata: { bounds: [-180, -85, 180, 85] },
      }),
    );

    const flyTo = fake.calls.find((c) => c.method === "flyTo");
    assert.ok(flyTo, "flies to the layer's minimum render zoom");
    assert.equal((flyTo.args[0] as { zoom: number }).zoom, 2);
    assert.ok(!fake.calls.some((c) => c.method === "fitBounds"));
  });

  it("routes a layer fit through the globe-safe path", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.fitLayer(
      pointLayer("wide", {
        geojson: undefined,
        metadata: { bounds: [-124.16, 16.53, 135.51, 51.58] },
      }),
    );

    const fit = fake.calls.find((c) => c.method === "fitBounds");
    assert.ok(fit, "zoom-to-layer fits the bounds");
    assert.ok(typeof (fit.args[1] as { maxZoom?: number }).maxZoom === "number");
  });

  it("fits a bare vector tile template to its loaded features' extent", () => {
    const { map, fake } = makeFakeMap();
    (map as { querySourceFeatures: unknown }).querySourceFeatures = () => [
      {
        type: "Feature",
        properties: {},
        geometry: { type: "Point", coordinates: [-74.01, 40.71] },
      },
      {
        type: "Feature",
        properties: {},
        geometry: { type: "Point", coordinates: [-73.97, 40.76] },
      },
    ];
    (map as { getSource: unknown }).getSource = () => ({});
    const controller = controllerWith(map);
    const layer = pointLayer("xyz-tiles", {
      type: "vector-tiles",
      source: {
        type: "vector",
        tiles: ["https://example.com/{z}/{x}/{y}.pbf"],
        sourceLayer: "data.buildings",
      },
      geojson: undefined,
      metadata: {},
    });

    assert.equal(controller.fitLayer(layer), true);
    const fit = fake.calls.find((c) => c.method === "fitBounds");
    assert.ok(fit, "fits the loaded features");
    assert.deepEqual(fit.args[0], [
      [-74.01, 40.71],
      [-73.97, 40.76],
    ]);
  });

  it("reports a layer with no known extent instead of moving the camera", () => {
    const { map, fake } = makeFakeMap();
    // The source exists but has no features loaded yet.
    let queried = 0;
    (map as { querySourceFeatures: unknown }).querySourceFeatures = () => {
      queried += 1;
      return [];
    };
    (map as { getSource: unknown }).getSource = () => ({});
    const controller = controllerWith(map);
    const layer = pointLayer("xyz-tiles", {
      type: "vector-tiles",
      source: {
        type: "vector",
        tiles: ["https://example.com/{z}/{x}/{y}.pbf"],
        sourceLayer: "data.buildings",
      },
      geojson: undefined,
      metadata: {},
    });

    assert.equal(controller.fitLayer(layer), false);
    assert.ok(!fake.calls.some((c) => c.method === "fitBounds" || c.method === "flyTo"));
    assert.ok(queried > 0, "queried the loaded features before giving up");
  });

  it("frames a scenegraph model layer at a tilt so it is not edge-on", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.fitLayer(
      pointLayer("model", {
        type: "deckgl-viz",
        source: { type: "deckgl-viz" },
        geojson: undefined,
        metadata: {
          customLayerType: "scenegraph",
          bounds: [51.5, 35.3, 52.3, 36.1],
        },
      }),
    );

    const flyTo = fake.calls.find((c) => c.method === "flyTo");
    assert.ok(flyTo, "a scenegraph fit flies (with pitch) rather than fitBounds");
    assert.equal((flyTo.args[0] as { pitch: number }).pitch, 60);
    assert.ok(
      !fake.calls.some((c) => c.method === "fitBounds"),
      "does not also fit bounds top-down",
    );
  });

  it("identifies features across a synced layer's style layers", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a")]);

    fake.queueRenderedFeatures([
      {
        id: "f1",
        // The fake honors the layers filter the real map applies, so the
        // feature must report the style layer it was rendered in.
        layer: { id: circleId("a") },
        properties: { name: "Site" },
        geometry: { type: "Point", coordinates: [0, 0] },
      },
    ]);

    const hits = controller.identifyFeatures([0, 0]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].layerId, "a");
    assert.equal(hits[0].featureId, "f1");
    assert.deepEqual(hits[0].properties, { name: "Site" });
  });

  it("identifies the nearest of the points that do not show, not the one on top", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a")]);
    const paint = { "circle-opacity": 0, "circle-stroke-width": 0 };
    fake.queueRenderedFeatures(
      [3, 1].map((lng) => ({
        id: `at ${lng}`,
        layer: { id: circleId("a"), paint },
        properties: {},
        geometry: { type: "Point", coordinates: [lng, 0] },
      })),
    );
    const found = (lng: number) => controller.identifyFeatures([lng, 0]).map((f) => f.featureId);
    assert.deepEqual(found(0), ["at 1"]);
    assert.deepEqual(found(4), ["at 3"]);
  });

  it("restricts identify to the requested layer and skips others", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a"), pointLayer("b")]);

    // A feature rendered only in layer b must not surface when identify is
    // scoped to layer a — exercising the per-layer queryRenderedFeatures loop.
    fake.queueRenderedFeatures([
      {
        id: "fb",
        layer: { id: circleId("b") },
        properties: {},
        geometry: { type: "Point", coordinates: [0, 0] },
      },
    ]);

    assert.equal(controller.identifyFeatures([0, 0], "a").length, 0);
    assert.equal(controller.identifyFeatures([0, 0], "b").length, 1);
  });

  it("fades and restores PMTiles line decorations along with their archive", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const base = createPMTilesStoreLayer({
      id: "flow",
      name: "Flow",
      url: "https://example.org/flow.pmtiles",
      tileType: "vector",
      sourceLayers: ["streams"],
    });
    const layer = { ...base, style: { ...base.style, lineDecoration: "arrow" as const } };
    controller.syncLayers([layer]);
    const id = pmtilesLineDecorationLayerId(layer.id, "streams");
    assert.ok(fake.layers.has(id));
    fake.calls.length = 0;
    controller.setStoryLayerOpacity(layer.id, 0.25, 0);
    const writes = () =>
      fake.calls.filter(
        (call) =>
          call.method === "setPaintProperty" &&
          call.args[0] === id &&
          call.args[1] === "icon-opacity",
      );
    assert.equal(writes().at(-1)?.args[2], 0.25);
    controller.restoreLayerStyles();
    assert.equal(writes().at(-1)?.args[2], 1);
  });

  it("writes story opacity to the native paint property in place of the layer opacity", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a", {}, { fillOpacity: 0.5 })]);

    controller.setStoryLayerOpacity("a", 0.3);

    const op = fake.calls.find(
      (c) =>
        c.method === "setPaintProperty" &&
        c.args[0] === circleId("a") &&
        c.args[1] === "circle-opacity",
    );
    assert.ok(op);
    // The style's own 0.5 fill opacity times the chapter's 0.3.
    assert.equal(op.args[2], 0.15);
  });

  it("clamps story opacity into the 0-1 range", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a", {}, { fillOpacity: 1 })]);

    controller.setStoryLayerOpacity("a", 5);

    const op = fake.calls.find(
      (c) =>
        c.method === "setPaintProperty" &&
        c.args[0] === circleId("a") &&
        c.args[1] === "circle-opacity",
    );
    assert.ok(op);
    assert.equal(op.args[2], 1);
  });

  it("sets a paint transition when a duration is provided", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a")]);

    controller.setStoryLayerOpacity("a", 0.5, 500);

    const transition = fake.calls.find(
      (c) =>
        c.method === "setPaintProperty" &&
        c.args[0] === circleId("a") &&
        c.args[1] === "circle-opacity-transition",
    );
    assert.ok(transition, "transition property set");
    assert.deepEqual(transition.args[2], { duration: 500 });
  });
});

describe("MapController map preference camera clamp", () => {
  // applyMapPreferences re-applies the current camera so the new constraints
  // clamp it. That jump used to cancel whatever camera animation was running:
  // loading a LiDAR point cloud flips the projection preference (the deck.gl
  // mercator lock) from the `load` event fired right after the plugin starts
  // its own fitBounds, so the fly-to-the-data died where it started.
  const preferences = DEFAULT_PROJECT_PREFERENCES.map;

  it("clamps the camera immediately when nothing is animating", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    controller.applyMapPreferences(preferences);

    assert.equal(fake.calls.filter((call) => call.method === "jumpTo").length, 1);
  });

  it("defers the clamp to moveend while the camera is animating", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    fake.setMoving(true);

    controller.applyMapPreferences(preferences);
    assert.deepEqual(
      fake.calls.filter((call) => call.method === "jumpTo"),
      [],
      "a jump mid-animation would stop the animation",
    );

    // The constraints themselves still went in, so the animation's own target
    // cannot escape them while the clamp waits.
    for (const method of ["setMinZoom", "setMaxZoom", "setMaxPitch", "setMaxBounds"])
      assert.ok(
        fake.calls.some((call) => call.method === method),
        `expected ${method} to be applied`,
      );

    fake.setMoving(false);
    fake.emit("moveend");
    assert.equal(fake.calls.filter((call) => call.method === "jumpTo").length, 1);
  });

  it("queues one clamp however many preference changes land mid-animation", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    fake.setMoving(true);

    controller.applyMapPreferences(preferences);
    controller.applyMapPreferences({ ...preferences, maxPitch: 60 });
    controller.applyMapPreferences({ ...preferences, maxPitch: 45 });

    fake.setMoving(false);
    fake.emit("moveend");
    assert.equal(fake.calls.filter((call) => call.method === "jumpTo").length, 1);

    // And the next movement re-arms, rather than the flag latching on.
    fake.setMoving(true);
    controller.applyMapPreferences(preferences);
    fake.setMoving(false);
    fake.emit("moveend");
    assert.equal(fake.calls.filter((call) => call.method === "jumpTo").length, 2);
  });
});

describe("MapController built-in control positions", () => {
  it("returns the default position for a control", () => {
    const controller = createMapController();
    assert.equal(controller.getBuiltInControlPosition("navigation"), "top-right");
    assert.equal(controller.getBuiltInControlPosition("scale"), "bottom-left");
    // The Maptoolkit logo shares the bottom-left corner with the MapLibre logo.
    assert.equal(controller.getBuiltInControlPosition("maptoolkit-logo"), "bottom-left");
  });

  it("adds and removes the Maptoolkit logo control on toggle", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);

    const shown = controller.setBuiltInControlVisible("maptoolkit-logo", true);
    assert.equal(shown, true);
    const addCall = fake.calls.find((c) => c.method === "addControl");
    assert.ok(addCall, "the logo control is added to the map");
    assert.equal(addCall.args[1], "bottom-left");
    assert.equal(
      (addCall.args[0] as { constructor: { name: string } }).constructor.name,
      "MaptoolkitLogoControl",
    );

    controller.setBuiltInControlVisible("maptoolkit-logo", false);
    const removeCall = fake.calls.find((c) => c.method === "removeControl");
    assert.ok(removeCall, "the same logo control is removed from the map");
    assert.equal(removeCall.args[0], addCall.args[0]);
  });

  it("records a new position even when the control is hidden", () => {
    const { map } = makeFakeMap();
    const controller = controllerWith(map);

    // geolocate defaults to hidden, so setting its position just records it.
    // The visible-control reposition path tears down and re-creates a real
    // maplibregl control, whose constructor needs a DOM (`window`) that
    // `node --test` does not provide, so it cannot be exercised here; the
    // generic addControl/removeControl passthrough below covers the map calls.
    const ok = controller.setBuiltInControlPosition("geolocate", "bottom-right");

    assert.equal(ok, true);
    assert.equal(controller.getBuiltInControlPosition("geolocate"), "bottom-right");
  });

  it("passes a control through to the map and reports success", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const control = { onAdd: () => document?.createElement?.("div") };

    const added = controller.addControl(control as never, "bottom-left");

    assert.equal(added, true);
    const call = fake.calls.find((c) => c.method === "addControl");
    assert.ok(call);
    assert.deepEqual(call.args, [control, "bottom-left"]);
  });

  it("swallows errors when removing an already-removed control", () => {
    const { map } = makeFakeMap();
    (map as { removeControl: () => void }).removeControl = () => {
      throw new Error("control already removed");
    };
    const controller = controllerWith(map);

    // MapLibre throws if a control was already removed; the controller must
    // not propagate that.
    assert.doesNotThrow(() => controller.removeControl({} as never));
  });
});

// Internal surface used to drive the geolocate error handler in plain Node.
interface GeolocateInternals {
  map: unknown;
  geolocateControl: { handlers: Record<string, (e: unknown) => void> } | null;
  controlVisibility: Record<string, boolean>;
  addGeolocateControl(): boolean;
}

/** Minimal stand-in for maplibregl.GeolocateControl that records listeners. */
class FakeGeolocateControl {
  handlers: Record<string, (e: unknown) => void> = {};
  on(event: string, fn: (e: unknown) => void): void {
    this.handlers[event] = fn;
  }
  off(event: string, fn: (e: unknown) => void): void {
    if (this.handlers[event] === fn) delete this.handlers[event];
  }
}

/**
 * Replace the global `navigator` for a test; returns a restore function.
 * Pass `permissionState` of `null` to omit the Permissions API entirely, or a
 * `queryOverride` to control how `permissions.query()` resolves/throws.
 */
function stubNavigator(
  permissionState: string | null,
  queryOverride?: () => Promise<unknown>,
): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let value: unknown;
  if (queryOverride) value = { permissions: { query: queryOverride } };
  else if (permissionState === null) value = {};
  else value = { permissions: { query: async () => ({ state: permissionState }) } };
  Object.defineProperty(globalThis, "navigator", { value, configurable: true });
  return () => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };
}

/** Mount a fresh geolocate control on a controller backed by a fake map. */
function controllerWithGeolocate(): {
  controller: MapController;
  internal: GeolocateInternals;
  firstControl: { handlers: Record<string, (e: unknown) => void> };
} {
  const controller = createMapController();
  const internal = controller as unknown as GeolocateInternals;
  internal.map = { addControl() {}, removeControl() {} };
  internal.controlVisibility.geolocate = true;
  internal.addGeolocateControl();
  return { controller, internal, firstControl: internal.geolocateControl! };
}

/** Flush pending microtasks (the async permission query and its `.then`). */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("MapController geolocate permission-denied recovery", () => {
  const originalCreate = geolocateControlFactory.create;

  function withStubbedControl(run: () => Promise<void>): Promise<void> {
    geolocateControlFactory.create = () =>
      new FakeGeolocateControl() as unknown as maplibregl.GeolocateControl;
    return run().finally(() => {
      geolocateControlFactory.create = originalCreate;
    });
  }

  it("re-creates the control when the prompt was dismissed (state 'prompt')", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator("prompt");
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        // A dismissed prompt surfaces as a PERMISSION_DENIED (code 1) error.
        firstControl.handlers.error({ code: 1 });
        await flush();
        assert.notEqual(internal.geolocateControl, firstControl);
        assert.ok(internal.geolocateControl instanceof FakeGeolocateControl);
      } finally {
        restore();
      }
    }));

  it("leaves the control disabled on a genuine denial (state 'denied')", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator("denied");
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        await flush();
        assert.equal(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));

  it("does not reset on a contradictory granted denial (state 'granted')", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator("granted");
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        await flush();
        assert.equal(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));

  it("re-creates when the Permissions API is unavailable", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator(null);
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        await flush();
        assert.notEqual(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));

  it("re-creates when the permission query rejects", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator(null, () => Promise.reject(new Error("not supported")));
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        await flush();
        assert.notEqual(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));

  it("re-creates when the permission query throws synchronously", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator(null, () => {
        throw new Error("permissions blocked");
      });
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        await flush();
        assert.notEqual(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));

  it("ignores non-permission errors (e.g. timeout, code 3)", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator("prompt");
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 3 });
        await flush();
        assert.equal(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));

  it("does not disturb a control that was replaced before the check resolved", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator("prompt");
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        // The control is swapped out (e.g. toggled off/on) before the async
        // permission query resolves; the stale handler must not touch it.
        const replacement = new FakeGeolocateControl();
        internal.geolocateControl = replacement;
        await flush();
        assert.equal(internal.geolocateControl, replacement);
      } finally {
        restore();
      }
    }));

  it("is a no-op when the map is destroyed before the check resolves", () =>
    withStubbedControl(async () => {
      const restore = stubNavigator("prompt");
      try {
        const { internal, firstControl } = controllerWithGeolocate();
        firstControl.handlers.error({ code: 1 });
        internal.map = null;
        await flush();
        assert.equal(internal.geolocateControl, firstControl);
      } finally {
        restore();
      }
    }));
});

interface LayerLabelWindow {
  __GEOLIBRE_LAYER_LABELS__?: Record<string, string>;
  dispatchEvent: (event: unknown) => boolean;
}

// publishLayerDisplayNames is guarded on `window`, which `node --test` lacks,
// so stub a minimal one for the duration of a test. Dispatched event types are
// recorded so a test can assert the swipe panel's change event actually fires.
function withStubbedLabelWindow(run: (win: LayerLabelWindow, dispatched: string[]) => void): void {
  const globals = globalThis as { window?: LayerLabelWindow };
  const original = globals.window;
  const dispatched: string[] = [];
  const stub: LayerLabelWindow = {
    dispatchEvent: (event: unknown) => {
      dispatched.push((event as { type: string }).type);
      return true;
    },
  };
  globals.window = stub;
  try {
    run(stub, dispatched);
  } finally {
    if (original === undefined) delete globals.window;
    else globals.window = original;
  }
}

describe("MapController base-layer label", () => {
  it("publishes the grouped basemap label so the swipe panel can localize it", () => {
    withStubbedLabelWindow((win, dispatched) => {
      const controller = createMapController();

      // An explicit English push publishes under the "__basemap__" key the
      // swipe panel reads, and fires the change event the panel listens for.
      controller.setBackgroundLabel("Background");
      assert.equal(win.__GEOLIBRE_LAYER_LABELS__?.__basemap__, "Background");
      assert.deepEqual(dispatched, ["geolibre-layer-labels-change"]);

      // A language change re-publishes the translated label under the same key
      // and fires the event again so the panel re-syncs.
      controller.setBackgroundLabel("Hintergrund");
      assert.equal(win.__GEOLIBRE_LAYER_LABELS__?.__basemap__, "Hintergrund");
      assert.equal(dispatched.length, 2);
    });
  });

  it("clears published labels on destroy", () => {
    withStubbedLabelWindow((win) => {
      const controller = createMapController();
      controller.setBackgroundLabel("Background");
      assert.equal(win.__GEOLIBRE_LAYER_LABELS__?.__basemap__, "Background");

      // Teardown clears the bridge entirely (including the basemap entry),
      // rather than leaving the last label behind.
      controller.destroy();
      assert.deepEqual(win.__GEOLIBRE_LAYER_LABELS__, {});
    });
  });
});

describe("MapController style layer names", () => {
  /** What the swipe panel calls each style layer a sync draws for `layers`. */
  function drawnNames(...layers: GeoLibreLayer[]): Record<string, string | undefined> {
    const { map, fake } = makeFakeMap([]);
    const names: Record<string, string | undefined> = {};
    withStubbedLabelWindow((win) => {
      controllerWith(map).syncLayers(layers);
      for (const id of fake.order) names[id] = win.__GEOLIBRE_LAYER_LABELS__?.[id];
    });
    return names;
  }
  const square: GeoLibreLayer["geojson"] = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [2, 0],
              [2, 2],
              [0, 0],
            ],
          ],
        },
      },
    ],
  };

  it("names the layers a style option adds beside a layer's own", async () => {
    await loadGeometryBuffer();
    assert.deepEqual(
      drawnNames(
        pointLayer("stations", { name: "Stations" }, { geometryGenerator: "buffer" }),
        pointLayer(
          "zones",
          { name: "Zones", geojson: square },
          { geometryGenerator: "centroid", invertedFillEnabled: true, lineDecoration: "arrow" },
        ),
        pointLayer(
          "wind",
          {
            name: "Wind",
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
          },
          { geometryGenerator: "arrow", geometryGeneratorArrowProperty: "speed" },
        ),
      ),
      {
        "layer-stations-circle": "Stations Points",
        "layer-stations-generator-fill": "Stations Derived polygons",
        "layer-stations-generator-line": "Stations Derived lines",
        "layer-zones-inverted-fill": "Zones Inverted fill",
        "layer-zones-line": "Zones Lines",
        "layer-zones-line-decoration": "Zones Line decorations",
        "layer-zones-generator-circle": "Zones Derived points",
        "layer-wind-circle": "Wind Points",
        "layer-wind-generator-arrow": "Wind Derived arrows",
      },
    );
    // Without one, a layer that draws through a single style layer keeps its bare name.
    assert.deepEqual(drawnNames(pointLayer("stations", { name: "Stations" })), {
      "layer-stations-circle": "Stations",
    });
  });

  it("names the passes of a symbol stack", () => {
    const passes = compileSymbolStack("roads", "source-roads", [
      { kind: "casing", color: "#111827", width: 6 },
      { kind: "fill", color: "#facc15" },
    ]);
    const layer = pointLayer("roads", {
      name: "Roads",
      geojson: square,
      metadata: { symbolStack: passes },
    });
    const names = drawnNames(layer);
    assert.equal(names["roads__stack_0_casing"], "Roads Casing");
    // Told apart from the layer's own fill, which is "Polygons".
    assert.equal(names["roads__stack_1_fill"], "Roads Fill");
    assert.equal(names["layer-roads-fill"], "Roads Polygons");
  });

  const archive = (id: string, name: string, style: Partial<LayerStyle>) =>
    createPMTilesStoreLayer({
      id,
      name,
      url: `https://example.com/${id}.pmtiles`,
      tileType: "vector",
      sourceLayers: ["main"],
      style,
    });

  it("names a tile archive's line decorations and extrusions", () => {
    const names = drawnNames(
      archive("flow", "Flow", { lineDecoration: "arrow" }),
      archive("blocks", "Blocks", { extrusionEnabled: true }),
    );
    assert.equal(names["layer-flow-line-decoration-main"], "Flow Line decorations");
    assert.equal(names["blocks-main-fill-geolibre-extrusion"], "Blocks Extrusions");
    assert.ok(Object.values(names).every(Boolean), JSON.stringify(names));
  });

  it("names a tile archive from the Python package, which lists no real layer ids", () => {
    const rivers = archive("rivers", "Rivers", { lineDecoration: "arrow" });
    // What `pmtiles_layer` writes for a vector archive: the source id alone.
    rivers.metadata.nativeLayerIds = ["rivers"];
    assert.deepEqual(drawnNames(rivers), {
      "rivers-main-fill": "Rivers Polygons",
      "rivers-main-line": "Rivers Lines",
      "rivers-main-circle": "Rivers Points",
      "layer-rivers-line-decoration-main": "Rivers Line decorations",
    });
  });

  it("does not claim another layer's style layers when ids share a companion prefix", () => {
    const generatorNamed = pointLayer("foo-generator", {
      name: "Generator Layer",
      geojson: square,
    });
    const rasterSibling: GeoLibreLayer = {
      ...pointLayer("foo", { name: "Foo Raster" }),
      type: "raster",
      source: { type: "raster", tiles: ["https://tiles.test/{z}/{x}/{y}.png"] },
      geojson: undefined,
    };
    const names = drawnNames(generatorNamed, rasterSibling);
    assert.equal(names["layer-foo-generator-fill"], "Generator Layer Polygons");
    assert.equal(names["layer-foo-generator-line"], "Generator Layer Lines");
    assert.equal(names["layer-foo-raster"], "Foo Raster");
  });
});

describe("MapController story camera handoff", () => {
  function setup() {
    const { map, fake } = makeFakeMap();
    const events: string[] = [];
    const moves: { storyCameraToken: number }[] = [];
    Object.assign(map as object, {
      flyTo: (_view: unknown, data: { storyCameraToken: number }) => moves.push(data),
      jumpTo: (_view: unknown, data: { storyCameraToken: number }) => {
        moves.push(data);
        fake.emit("moveend", data);
      },
      getBearing: () => 0,
      rotateTo: () => events.push("rotate"),
      stop: () => events.push("stop"),
    });
    const controller = controllerWith(map);
    return { controller, fake, events, moves };
  }
  const location = { center: [117, 39] as [number, number], zoom: 10 };

  it("reports jumpTo arrival before rotation, exactly once", () => {
    const { controller, fake, events, moves } = setup();
    controller.applyStoryChapterCamera(location, "jumpTo", true, () => events.push("arrive"));
    assert.deepEqual(events, ["arrive", "rotate"]);
    fake.emit("moveend", moves[0]);
    assert.deepEqual(events, ["arrive", "rotate"]);
  });

  it("ignores unrelated and superseded settles", () => {
    const { controller, fake, events, moves } = setup();
    controller.applyStoryChapterCamera(location, "flyTo", true, () => events.push("old"));
    controller.applyStoryChapterCamera(location, "flyTo", true, () => events.push("arrive"));
    fake.emit("moveend", {});
    fake.emit("moveend", moves[0]);
    assert.deepEqual(events, []);
    fake.emit("moveend", moves[1]);
    assert.deepEqual(events, ["arrive", "rotate"]);
  });

  it("pauses the flight without restoring story styles or invoking a late arrival", () => {
    const { controller, fake, events, moves } = setup();
    controller.syncLayers([pointLayer("a")]);
    controller.setStoryLayerOpacity("a", 0.25, 0);
    const before = JSON.stringify([...fake.layers]);
    controller.applyStoryChapterCamera(location, "flyTo", true, () => events.push("arrive"));
    controller.stopStoryCamera();
    fake.emit("moveend", moves[0]);
    assert.deepEqual(events, ["stop"]);
    assert.equal(JSON.stringify([...fake.layers]), before);
  });

  it("allows the arrival callback to pause before rotation starts", () => {
    const { controller, events } = setup();
    controller.applyStoryChapterCamera(location, "jumpTo", true, () =>
      controller.stopStoryCamera(),
    );
    assert.deepEqual(events, ["stop"]);
  });

  it("cancels a pending arrival when an authoring preview supersedes the chapter", () => {
    const { controller, fake, events, moves } = setup();
    controller.applyStoryChapterCamera(location, "flyTo", true, () => events.push("arrive"));
    controller.flyToView(location);
    fake.emit("moveend", moves[0]);
    fake.emit("moveend", moves[1]);
    assert.deepEqual(events, []);
  });
});

describe("MapController story-map layer helpers", () => {
  /**
   * Register a plugin-owned native raster layer + source on the fake map, the
   * way the Planetary Computer control does (outside syncLayers), and inject
   * the matching store layer so getNativeLayerIdsByLayerId resolves it.
   */
  function externalRasterSetup(sourceSpec: Record<string, unknown>) {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    fake.sources.set("pc-1-source", sourceSpec);
    fake.layers.set("pc-1", {
      id: "pc-1",
      type: "raster",
      source: "pc-1-source",
      paint: {},
    });
    fake.order.push("pc-1");
    const layer = rasterLayer("pc-1", {
      // Planetary Computer store records carry no tiles/url; the live source
      // is the only place the TileJSON URL exists.
      source: { type: "raster" },
      metadata: {
        externalNativeLayer: true,
        nativeLayerIds: ["pc-1"],
        sourceId: "pc-1-source",
      },
    });
    internals(controller).syncedLayers = [layer];
    return { controller, fake };
  }

  it("reads a live TileJSON raster source back for the HTML export (#1272)", () => {
    const tilejson =
      "https://planetarycomputer.microsoft.com/api/data/v1/item/tilejson.json?collection=sentinel-2-l2a&item=S2A&assets=visual";
    const { controller } = externalRasterSetup({
      type: "raster",
      url: tilejson,
      // A resolved tile template alongside the TileJSON url (the shape a
      // loaded source would have if serialize() ever returned merged state).
      // The url must win so the export embeds the stable TileJSON endpoint,
      // never a resolved template that could carry a time-limited token.
      tiles: ["https://example.com/signed/{z}/{x}/{y}.png?token=abc"],
      tileSize: 256,
      bounds: [76.8, 12.5, 77.9, 13.6],
      attribution: "Microsoft Planetary Computer",
    });

    const spec = controller.getLayerRasterSource("pc-1");
    assert.ok(spec, "returns the live source spec");
    assert.equal(spec.url, tilejson);
    assert.equal(spec.tiles, undefined, "resolved tiles are not embedded");
    assert.equal(spec.tileSize, 256);
    assert.deepEqual(spec.bounds, [76.8, 12.5, 77.9, 13.6]);
  });

  it("keeps only http(s) tile templates and drops non-embeddable urls", () => {
    const { controller } = externalRasterSetup({
      type: "raster",
      tiles: ["https://tiles.example.com/{z}/{x}/{y}.png", "geolibre://local/{z}/{x}/{y}.png"],
      tileSize: 256,
    });
    const spec = controller.getLayerRasterSource("pc-1");
    assert.ok(spec);
    assert.deepEqual(spec.tiles, ["https://tiles.example.com/{z}/{x}/{y}.png"]);

    const blobBacked = externalRasterSetup({
      type: "raster",
      url: "blob:https://app.example/1234",
    });
    assert.equal(blobBacked.controller.getLayerRasterSource("pc-1"), null);
  });

  it("returns null for layers without a live raster source", () => {
    const { map } = makeFakeMap();
    const controller = controllerWith(map);
    const layer = pointLayer("a");
    internals(controller).syncedLayers = [layer];
    assert.equal(controller.getLayerRasterSource("a"), null);
    assert.equal(controller.getLayerRasterSource("missing"), null);
  });

  it("setStoryLayerOpacity applies an explicit 0 duration as an instant change", () => {
    const { controller, fake } = externalRasterSetup({ type: "raster" });

    controller.setStoryLayerOpacity("pc-1", 0.4, 0);

    const paint = fake.layers.get("pc-1")?.paint as Record<string, unknown>;
    assert.equal(paint["raster-opacity"], 0.4);
    // The explicit 0 must override MapLibre's default 300 ms paint transition,
    // or the handout capture grabs a mid-fade frame.
    assert.deepEqual(paint["raster-opacity-transition"], { duration: 0 });
  });

  it("setStoryLayerOpacity leaves the default transition when no duration is given", () => {
    const { controller, fake } = externalRasterSetup({ type: "raster" });

    controller.setStoryLayerOpacity("pc-1", 0.4);

    const paint = fake.layers.get("pc-1")?.paint as Record<string, unknown>;
    assert.equal(paint["raster-opacity"], 0.4);
    assert.equal(paint["raster-opacity-transition"], undefined);
  });

  it("keeps chapter fades when a saved annotation causes a layer sync, then restores project opacity", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const projectLayer = pointLayer("a", { opacity: 0.8 }, { fillOpacity: 1 });
    controller.syncLayers([projectLayer]);
    const circlePaint = () => fake.layers.get("layer-a-circle")?.paint as Record<string, unknown>;
    const initialOpacity = circlePaint()["circle-opacity"];
    controller.setStoryLayerOpacity("a", 0.25, 0);
    const savedAnnotation = pointLayer("presentation-result");
    controller.syncLayers([projectLayer, savedAnnotation]);
    assert.equal(circlePaint()["circle-opacity"], 0.25);
    assert.equal(projectLayer.opacity, 0.8, "presentation must not change saved project styles");
    assert.equal(internals(controller).syncedLayers[0], projectLayer);

    controller.restoreLayerStyles();
    assert.equal(circlePaint()["circle-opacity"], initialOpacity);
    controller.syncLayers([projectLayer, savedAnnotation]);
    assert.equal(
      circlePaint()["circle-opacity"],
      initialOpacity,
      "cleared overrides must not return on sync",
    );
  });

  // A polygon styled with a translucent fill, as the Style panel leaves a new
  // polygon layer (fill opacity 0.45).
  function translucentPolygonLayer(id: string, opacity = 1): GeoLibreLayer {
    return pointLayer(
      id,
      {
        opacity,
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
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
            },
          ],
        },
      },
      { fillOpacity: 0.45, strokeOpacity: 1 },
    );
  }

  it("keeps a polygon's styled fill opacity when a chapter sets the layer opacity", () => {
    const { map, fake } = makeFakeMap();
    (map as unknown as { stop: () => void }).stop = () => {};
    const controller = controllerWith(map);
    controller.syncLayers([translucentPolygonLayer("a")]);
    const fill = () => fake.layers.get("layer-a-fill")?.paint as Record<string, unknown>;
    const line = () => fake.layers.get("layer-a-line")?.paint as Record<string, unknown>;
    assert.equal(fill()["fill-opacity"], 0.45);

    // A chapter at 1 is the layer at full opacity: still the 0.45 fill, not solid.
    controller.setStoryLayerOpacity("a", 1, 0);
    assert.equal(fill()["fill-opacity"], 0.45);
    assert.equal(line()["line-opacity"], 1);

    // A chapter at 0.2 scales the styled fill, as the Layers panel slider does.
    controller.setStoryLayerOpacity("a", 0.2, 0);
    assert.ok(Math.abs((fill()["fill-opacity"] as number) - 0.09) < 1e-9);
    assert.equal(line()["line-opacity"], 0.2);

    // Back to 1 does not compound the previous fade.
    controller.setStoryLayerOpacity("a", 1, 0);
    assert.equal(fill()["fill-opacity"], 0.45);

    controller.restoreLayerStyles();
    assert.equal(fill()["fill-opacity"], 0.45);
    assert.equal(line()["line-opacity"], 1);
  });

  it("replaces a layer opacity below 1 rather than multiplying it", () => {
    const { map, fake } = makeFakeMap();
    (map as unknown as { stop: () => void }).stop = () => {};
    const controller = controllerWith(map);
    controller.syncLayers([translucentPolygonLayer("a", 0.5)]);
    const fill = () => fake.layers.get("layer-a-fill")?.paint as Record<string, unknown>;
    assert.equal(fill()["fill-opacity"], 0.225);

    controller.setStoryLayerOpacity("a", 1, 0);
    assert.equal(fill()["fill-opacity"], 0.45);

    controller.restoreLayerStyles();
    assert.equal(fill()["fill-opacity"], 0.225);
  });

  it("does not apply a removed layer's old story fade when its id is reused", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([pointLayer("a", { opacity: 0.6 })]);
    const initialPaint = fake.layers.get("layer-a-circle")?.paint as Record<string, unknown>;
    const initialOpacity = initialPaint["circle-opacity"];
    controller.setStoryLayerOpacity("a", 0, 0);
    controller.syncLayers([]);
    controller.syncLayers([pointLayer("a", { opacity: 0.6 })]);
    const paint = fake.layers.get("layer-a-circle")?.paint as Record<string, unknown>;
    assert.equal(paint["circle-opacity"], initialOpacity);
  });

  // A polygon layer whose style draws centroids through the geometry
  // generator: the companion circle layer is internal (not a candidate style
  // layer) yet must still follow story fades (discussion #2326).
  function centroidPolygonLayer(id: string, style: Partial<LayerStyle> = {}): GeoLibreLayer {
    return pointLayer(
      id,
      {
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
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
            },
          ],
        },
      },
      { geometryGenerator: "centroid", geometryGeneratorOpacity: 0.5, ...style },
    );
  }

  it("setStoryLayerOpacity fades geometry-generator companion layers with the layer", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([centroidPolygonLayer("a")]);
    assert.ok(fake.layers.get("layer-a-generator-circle"), "centroid layer synced");

    controller.setStoryLayerOpacity("a", 0, 400);

    const paint = fake.layers.get("layer-a-generator-circle")?.paint as Record<string, unknown>;
    assert.equal(paint["circle-opacity"], 0);
    assert.equal(paint["circle-stroke-opacity"], 0);
    assert.deepEqual(paint["circle-opacity-transition"], { duration: 400 });
    // The primary fill still fades too.
    const fill = fake.layers.get("layer-a-fill")?.paint as Record<string, unknown>;
    assert.equal(fill["fill-opacity"], 0);
  });

  it("setStoryLayerOpacity fades a layer's value arrows with it", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const layer = centroidPolygonLayer("a", {
      geometryGenerator: "arrow",
      geometryGeneratorArrowProperty: "change",
    });
    layer.geojson!.features[0].properties = { change: 5 };
    controller.syncLayers([layer]);
    assert.ok(fake.layers.get("layer-a-generator-arrow"), "arrow layer synced");

    controller.setStoryLayerOpacity("a", 0, 400);

    const paint = fake.layers.get("layer-a-generator-arrow")?.paint as Record<string, unknown>;
    assert.equal(paint["icon-opacity"], 0);
    assert.deepEqual(paint["icon-opacity-transition"], { duration: 400 });
  });

  it("drops the value arrow images of colors a layer no longer has", () => {
    const { map } = makeFakeMap();
    const { addImage, listImages } = map as {
      addImage: (id: string) => void;
      listImages: () => string[];
    };
    for (let index = 0; index < 300; index += 1) {
      addImage(`geolibre-value-arrow-${index.toString(16).padStart(6, "0")}-48-3-32`);
    }
    controllerWith(map).syncLayers([centroidPolygonLayer("a", {})]);
    assert.deepEqual(listImages(), []);
  });

  it("setStoryLayerOpacity fades a PMTiles archive's line decorations with it", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const archive = createPMTilesStoreLayer({
      id: "flow",
      name: "Flow paths",
      url: "https://example.org/flow.pmtiles",
      tileType: "vector",
      sourceLayers: ["streams"],
    });
    controller.syncLayers([{ ...archive, style: { ...archive.style, lineDecoration: "arrow" } }]);
    assert.ok(fake.layers.get("layer-flow-line-decoration-streams"), "decoration synced");

    controller.setStoryLayerOpacity("flow", 0, 400);

    const paint = fake.layers.get("layer-flow-line-decoration-streams")?.paint as Record<
      string,
      unknown
    >;
    assert.equal(paint["icon-opacity"], 0);
    assert.deepEqual(paint["icon-opacity-transition"], { duration: 400 });
  });

  it("setStoryLayerOpacity keeps the generator's own translucency when fading back in", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    controller.syncLayers([centroidPolygonLayer("a")]);

    controller.setStoryLayerOpacity("a", 1);

    const paint = fake.layers.get("layer-a-generator-circle")?.paint as Record<string, unknown>;
    // circle-opacity = story opacity x geometryGeneratorOpacity; the stroke
    // follows the plain layer opacity, as in applyGeometryGeneratorLayers.
    assert.equal(paint["circle-opacity"], 0.5);
    assert.equal(paint["circle-stroke-opacity"], 1);
  });

  it("restoreLayerStyles clears companion-layer transitions before re-syncing", () => {
    const { map, fake } = makeFakeMap();
    // restoreLayerStyles halts any in-flight story camera move first.
    (map as unknown as { stop: () => void }).stop = () => {};
    const controller = controllerWith(map);
    controller.syncLayers([centroidPolygonLayer("a")]);
    controller.setStoryLayerOpacity("a", 0, 3000);

    controller.restoreLayerStyles();

    const transition = fake.calls.find(
      (c) =>
        c.method === "setPaintProperty" &&
        c.args[0] === "layer-a-generator-circle" &&
        c.args[1] === "circle-opacity-transition" &&
        JSON.stringify(c.args[2]) === JSON.stringify({ duration: 0 }),
    );
    assert.ok(transition, "companion transition reset to 0 so the restore does not animate");
    const paint = fake.layers.get("layer-a-generator-circle")?.paint as Record<string, unknown>;
    assert.equal(paint["circle-opacity"], 0.5);
  });
});

// A DOM stub just rich enough for TerrainControl.onAdd, which the fake map's
// addControl invokes below so the control has a live map to enable terrain on.
function makeTerrainDomStub(): { createElement: () => unknown } {
  return {
    createElement: () => {
      const classes = new Set<string>();
      return {
        className: "",
        type: "",
        title: "",
        setAttribute() {},
        appendChild: (child: unknown) => child,
        addEventListener() {},
        remove() {},
        classList: {
          toggle: (name: string, force?: boolean) => {
            const next = force ?? !classes.has(name);
            if (next) classes.add(name);
            else classes.delete(name);
            return next;
          },
        },
      };
    },
  };
}

describe("MapController terrain auto-enable", () => {
  it("lets a plugin enable and restore terrain while the map control is hidden", () => {
    let terrain = null as maplibregl.TerrainSpecification | null;
    let centerClamped = true;
    const sources = new Set<string>();
    const map = {
      getSource: (id: string) => (sources.has(id) ? {} : undefined),
      addSource: (id: string) => {
        sources.add(id);
      },
      getTerrain: () => terrain,
      setTerrain: (spec: maplibregl.TerrainSpecification | null) => {
        terrain = spec;
      },
      setCenterClampedToGround: (value: boolean) => {
        centerClamped = value;
      },
    };
    const controller = createMapController();
    const internal = controller as unknown as { map: unknown; styleReady: boolean };
    internal.map = map;
    internal.styleReady = true;

    assert.equal(controller.setTerrainEnabled(true), true);
    assert.equal(terrain?.source, "geolibre-terrain-dem");
    // The center stays clamped to the terrain (#3409).
    assert.equal(centerClamped, true);

    assert.equal(controller.setTerrainEnabled(false), true);
    assert.equal(terrain, null);
    assert.equal(centerClamped, true);
  });

  it("enables terrain when the Terrain control is turned on, without a click", () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = makeTerrainDomStub();
    try {
      let terrain = null as maplibregl.TerrainSpecification | null;
      const sources = new Set<string>();
      const map = {
        // addControl mirrors MapLibre: it runs the control's onAdd so the
        // control captures the map and can toggle terrain.
        addControl: (control: maplibregl.IControl) =>
          control.onAdd(map as unknown as maplibregl.Map),
        removeControl() {},
        getSource: (id: string) => (sources.has(id) ? {} : undefined),
        addSource: (id: string) => {
          sources.add(id);
        },
        getTerrain: () => terrain,
        setTerrain: (spec: maplibregl.TerrainSpecification | null) => {
          terrain = spec;
        },
        setCenterClampedToGround() {},
        on() {},
        off() {},
      };
      const controller = createMapController();
      const internal = controller as unknown as { map: unknown; styleReady: boolean };
      internal.map = map;
      internal.styleReady = true;

      const ok = controller.setBuiltInControlVisible("terrain", true);

      assert.equal(ok, true);
      // Terrain is active immediately — the user never had to click the button.
      assert.equal(terrain?.source, "geolibre-terrain-dem");
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it("defers the enable while the style loads, then turns terrain on once ready", () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = makeTerrainDomStub();
    try {
      let terrain = null as maplibregl.TerrainSpecification | null;
      const sources = new Set<string>();
      const map = {
        addControl: (control: maplibregl.IControl) =>
          control.onAdd(map as unknown as maplibregl.Map),
        removeControl() {},
        getSource: (id: string) => (sources.has(id) ? {} : undefined),
        addSource: (id: string) => {
          sources.add(id);
        },
        getTerrain: () => terrain,
        setTerrain: (spec: maplibregl.TerrainSpecification | null) => {
          terrain = spec;
        },
        setCenterClampedToGround() {},
        on() {},
        off() {},
      };
      const controller = createMapController();
      const internal = controller as unknown as {
        map: unknown;
        styleReady: boolean;
        terrainEnablePending: boolean;
        addTerrainSource(): boolean;
        autoEnableTerrain(): void;
      };
      internal.map = map;
      // Style not ready: addTerrainSource no-ops, so there is no source yet for
      // setTerrain to point at. Auto-enable must be deferred, not dropped.
      internal.styleReady = false;

      controller.setBuiltInControlVisible("terrain", true);

      assert.equal(terrain, null);
      assert.equal(internal.terrainEnablePending, true);

      // Emulate handleStyleReady: the DEM source lands, and the deferred enable
      // is reconciled so terrain turns on without the user re-toggling.
      internal.styleReady = true;
      internal.addTerrainSource();
      if (internal.terrainEnablePending) internal.autoEnableTerrain();

      // Re-read through the declared type: the `assert.equal(terrain, null)`
      // above narrowed the local to `null`, and the fake's setTerrain assigns it
      // out of the compiler's sight.
      const enabled = terrain as maplibregl.TerrainSpecification | null;
      assert.equal(enabled?.source, "geolibre-terrain-dem");
      assert.equal(internal.terrainEnablePending, false);
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it("turns the Terrain control off while a basemap style loads without throwing (#4138)", () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = makeTerrainDomStub();
    try {
      let terrain = null as maplibregl.TerrainSpecification | null;
      const sources = new Set<string>();
      const internal = createMapController() as unknown as {
        map: unknown;
        styleReady: boolean;
        setBuiltInControlVisible(control: "terrain", visible: boolean): boolean;
        removeTerrainControl(): void;
      };
      const map = {
        addControl: (control: maplibregl.IControl) =>
          control.onAdd(map as unknown as maplibregl.Map),
        removeControl: (control: maplibregl.IControl) => control.onRemove(map as never),
        getSource: (id: string) => (sources.has(id) ? {} : undefined),
        addSource: (id: string) => {
          sources.add(id);
        },
        getTerrain: () => terrain,
        // MapLibre's Style._checkLoaded.
        setTerrain: (spec: maplibregl.TerrainSpecification | null) => {
          if (!internal.styleReady) throw new Error("Style is not done loading.");
          terrain = spec;
        },
        on() {},
        off() {},
      };
      internal.map = map;
      internal.styleReady = true;
      internal.setBuiltInControlVisible("terrain", true);
      assert.equal(terrain?.source, "geolibre-terrain-dem");

      // A map recipe swaps the basemap and turns terrain off in the same commit:
      // the new style is still loading when the terrain effect runs.
      internal.styleReady = false;
      // An enable deferred to the style load must not outlive the removal.
      (internal as unknown as { terrainEnablePending: boolean }).terrainEnablePending = true;
      // The hide path, minus its window event: removing the control.
      assert.doesNotThrow(() => internal.removeTerrainControl());

      // MapLibre's Style._load then resets terrain to the new style's own
      // (none); nothing of ours turns it back on.
      terrain = null;
      internal.styleReady = true;
      assert.equal((internal as unknown as MapController).isTerrainEnabled(), false);
      assert.equal(
        (internal as unknown as { terrainEnablePending: boolean }).terrainEnablePending,
        false,
      );
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});

describe("MapController Mapbox descriptor requests", () => {
  const MAPBOX_STREETS = "https://api.mapbox.com/styles/v1/mapbox/streets-v12?access_token=tok";
  const MAPBOX_DARK = "https://api.mapbox.com/styles/v1/mapbox/dark-v11?access_token=tok";
  const OPENFREEMAP = "https://tiles.openfreemap.org/styles/liberty";

  /** Minimal map stub: setStyle/remove are all the Mapbox path touches. */
  function mapboxController(): {
    controller: MapController;
    styles: Array<{ style: unknown; options: unknown }>;
  } {
    const styles: Array<{ style: unknown; options: unknown }> = [];
    const map = {
      setStyle: (style: unknown, options?: unknown) => {
        styles.push({ style, options });
      },
      stop: () => {},
      remove: () => {},
      addControl: () => {},
      removeControl: () => {},
      getTerrain: () => null,
      setTerrain: () => {},
      once: () => {},
      on: () => {},
      off: () => {},
    };
    const controller = createMapController();
    const internal = controller as unknown as MapControllerInternals;
    internal.map = map;
    internal.styleReady = true;
    return { controller, styles };
  }

  /**
   * Runs `body` with a fetch that never settles on its own, so a descriptor
   * request stays in flight until something aborts its signal. Every signal
   * handed to fetch is collected in order.
   */
  async function withPendingFetch(
    body: (signals: (AbortSignal | undefined)[]) => Promise<void> | void,
  ): Promise<void> {
    const signals: (AbortSignal | undefined)[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: unknown, init?: { signal?: AbortSignal }) => {
      signals.push(init?.signal);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }) as typeof globalThis.fetch;
    try {
      await body(signals);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it("aborts a descriptor request the next basemap supersedes", async () => {
    await withPendingFetch(async (signals) => {
      const warnings: unknown[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args);
      const { controller } = mapboxController();
      try {
        controller.setStyle(MAPBOX_STREETS);
        controller.setStyle(MAPBOX_DARK);

        assert.equal(signals.length, 2);
        assert.equal(signals[0]?.aborted, true);
        assert.equal(signals[1]?.aborted, false);

        // The abort rejection is this controller cancelling its own request,
        // so it must not surface as a failed-style warning.
        await Promise.resolve();
        await Promise.resolve();
        assert.deepEqual(warnings, []);
      } finally {
        console.warn = originalWarn;
        controller.destroy();
      }
    });
  });

  it("disables validation and diffing for a loaded Mapbox descriptor", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ version: 8, sources: {}, layers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof globalThis.fetch;
    const { controller, styles } = mapboxController();
    try {
      controller.setStyle(MAPBOX_STREETS);
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(styles.length, 1);
      assert.deepEqual(styles[0]?.options, { diff: false, validate: false });
    } finally {
      globalThis.fetch = originalFetch;
      controller.destroy();
    }
  });

  it("aborts a pending descriptor request when a non-Mapbox style is applied", async () => {
    await withPendingFetch((signals) => {
      const { controller, styles } = mapboxController();
      try {
        controller.setStyle(MAPBOX_STREETS);
        controller.setStyle(OPENFREEMAP);

        // The plain URL resolves synchronously, and no second fetch is made.
        assert.deepEqual(styles, [{ style: OPENFREEMAP, options: { diff: false } }]);
        assert.equal(signals.length, 1);
        assert.equal(signals[0]?.aborted, true);
      } finally {
        controller.destroy();
      }
    });
  });

  it("aborts a pending descriptor request on destroy", async () => {
    await withPendingFetch((signals) => {
      const { controller } = mapboxController();
      controller.setStyle(MAPBOX_STREETS);
      assert.equal(signals[0]?.aborted, false);

      controller.destroy();
      assert.equal(signals[0]?.aborted, true);
    });
  });
});

describe("COG DEM terrain source", () => {
  interface TerrainInternals {
    map: unknown;
    styleReady: boolean;
    openCogDem: (source: string | Blob, band?: number) => Promise<unknown>;
    cogDemRegistration: { tiles: [string] } | null;
    terrainSource: { tiles?: string[] };
  }

  const TERRAIN_SOURCE_ID = "geolibre-terrain-dem";

  /** Minimal map: setTerrainCogSource only touches the terrain source. */
  function terrainController(): {
    controller: MapController;
    sources: Map<string, unknown>;
    terrain: () => { source: string } | null;
  } {
    const sources = new Map<string, unknown>();
    let terrain: { source: string } | null = null;
    const controller = createMapController();
    const internal = controller as unknown as TerrainInternals;
    internal.map = {
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: unknown) => sources.set(id, spec),
      removeSource: (id: string) => sources.delete(id),
      getTerrain: () => terrain,
      setTerrain: (next: { source: string } | null) => {
        terrain = next;
      },
      setCenterClampedToGround: () => {},
      stop: () => {},
      remove: () => {},
      on: () => {},
      off: () => {},
    };
    internal.styleReady = true;
    return { controller, sources, terrain: () => terrain };
  }

  /** A stand-in registration that records whether it was disposed. */
  function fakeRegistration(name: string) {
    const registration = {
      tiles: [`cog-dem://${name}/{z}/{x}/{y}`] as [string],
      bounds: undefined,
      renderTile: async () => new Uint8ClampedArray(),
      disposed: false,
      fallback: null as unknown,
      dispose() {
        this.disposed = true;
      },
      setFallback(fallback: unknown) {
        this.fallback = fallback;
      },
    };
    return registration;
  }

  it("fills outside the DEM from the global terrain when asked (#3470)", async () => {
    const { controller, sources, terrain } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const registration = {
      ...fakeRegistration("dem"),
      bounds: [-84, 35, -83, 36] as [number, number, number, number],
    };
    internal.openCogDem = async () => registration;

    // Off: the DEM alone, its requests limited to its bounds, no fallback.
    await controller.setTerrainCogSource("https://example.com/dem.tif");
    assert.equal(controller.getTerrainFillOutside(), false);
    assert.equal(registration.fallback, null);
    assert.deepEqual((internal.terrainSource as { bounds?: unknown }).bounds, [-84, 35, -83, 36]);

    // On: the fallback is set and the bounds dropped, so tiles beyond the DEM
    // are requested and carry the global terrain. Terrain stays enabled.
    controller.setTerrainEnabled(true);
    controller.setTerrainFillOutside(true);
    assert.equal(typeof registration.fallback, "function");
    assert.equal((internal.terrainSource as { bounds?: unknown }).bounds, undefined);
    assert.equal(
      (sources.get(TERRAIN_SOURCE_ID) as { bounds?: unknown } | undefined)?.bounds,
      undefined,
    );
    assert.equal(terrain()?.source, TERRAIN_SOURCE_ID);

    // A DEM opened next gets the fill straight away.
    const next = fakeRegistration("next");
    internal.openCogDem = async () => next;
    await controller.setTerrainCogSource("https://example.com/next.tif");
    assert.equal(typeof next.fallback, "function");

    controller.setTerrainFillOutside(false);
    assert.equal(next.fallback, null);
    controller.destroy();
  });

  it("applies a fill passed with a DEM only once that DEM opens", async () => {
    const { controller } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const working = fakeRegistration("working");
    internal.openCogDem = async () => working;
    await controller.setTerrainCogSource("https://example.com/a.tif", 1, { fillOutside: false });
    assert.equal(controller.getTerrainFillOutside(), false);

    internal.openCogDem = async () => {
      throw new Error("404");
    };
    await assert.rejects(() =>
      controller.setTerrainCogSource("https://example.com/missing.tif", 1, { fillOutside: true }),
    );
    // The failed open changed nothing: the working DEM keeps its fill.
    assert.equal(controller.getTerrainFillOutside(), false);
    assert.equal(working.fallback, null);
    controller.destroy();
  });

  it("keeps a fill set while a DEM is still opening", async () => {
    const { controller } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const slow = fakeRegistration("slow");
    let release: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    internal.openCogDem = async () => {
      await opened;
      return slow;
    };
    const pending = controller.setTerrainCogSource("https://example.com/slow.tif", 1, {
      fillOutside: true,
    });
    controller.setTerrainFillOutside(false);
    release();
    assert.equal(await pending, true);
    assert.equal(controller.getTerrainFillOutside(), false);
    assert.equal(slow.fallback, null);
    controller.destroy();
  });

  it("discards a slow open that a newer selection has already superseded", async () => {
    const { controller } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const slow = fakeRegistration("slow");
    const fast = fakeRegistration("fast");
    let releaseSlow: () => void = () => {};
    const slowOpened = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    internal.openCogDem = async (source) => {
      if (source === "slow.tif") {
        await slowOpened;
        return slow;
      }
      return fast;
    };

    const first = controller.setTerrainCogSource("slow.tif");
    assert.equal(await controller.setTerrainCogSource("fast.tif"), true);
    releaseSlow();
    // The superseded call reports that it did not apply, rather than resolving
    // as though it had.
    assert.equal(await first, false);

    // The user's latest choice wins, and the superseded open is released.
    assert.equal(slow.disposed, true);
    assert.equal(fast.disposed, false);
    assert.equal(internal.cogDemRegistration, fast);
    assert.deepEqual(internal.terrainSource.tiles, fast.tiles);
    assert.equal(controller.getTerrainCogSource(), "fast.tif");
    controller.destroy();
  });

  it("leaves the working source in place when an open fails", async () => {
    const { controller } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const working = fakeRegistration("working");

    internal.openCogDem = async () => working;
    await controller.setTerrainCogSource("working.tif");

    internal.openCogDem = async () => {
      throw new Error("404");
    };
    await assert.rejects(() => controller.setTerrainCogSource("missing.tif"), /404/);

    assert.equal(working.disposed, false);
    assert.equal(internal.cogDemRegistration, working);
    assert.deepEqual(internal.terrainSource.tiles, working.tiles);
    assert.equal(controller.getTerrainCogSource(), "working.tif");
    assert.equal(controller.hasCustomTerrainSource(), true);
    controller.destroy();
  });

  it("restores the built-in terrain and releases the COG when set to null", async () => {
    const { controller } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const registration = fakeRegistration("custom");

    internal.openCogDem = async () => registration;
    await controller.setTerrainCogSource("custom.tif");
    await controller.setTerrainCogSource(null);

    assert.equal(registration.disposed, true);
    assert.equal(controller.hasCustomTerrainSource(), false);
    assert.equal(controller.getTerrainCogSource(), null);
    assert.ok(internal.terrainSource.tiles?.[0].includes("elevation-tiles-prod"));
    controller.destroy();
  });

  it("swallows the failure of an open a newer selection already superseded", async () => {
    const { controller } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const good = fakeRegistration("good");
    let failSlow: (reason: Error) => void = () => {};
    const slowFailure = new Promise<never>((_, reject) => {
      failSlow = reject;
    });

    internal.openCogDem = async (source) => {
      if (source === "slow-bad.tif") return slowFailure;
      return good;
    };

    const stale = controller.setTerrainCogSource("slow-bad.tif");
    assert.equal(await controller.setTerrainCogSource("good.tif"), true);
    failSlow(new Error("404"));

    // The stale failure reports itself as not applied rather than rejecting,
    // so it cannot put an error over the source the user chose last.
    assert.equal(await stale, false);
    assert.equal(internal.cogDemRegistration, good);
    assert.equal(controller.getTerrainCogSource(), "good.tif");
    controller.destroy();
  });

  it("keeps terrain switched on across a source swap", async () => {
    const { controller, sources, terrain } = terrainController();
    const internal = controller as unknown as TerrainInternals;
    const first = fakeRegistration("first");
    const second = fakeRegistration("second");

    internal.openCogDem = async () => first;
    await controller.setTerrainCogSource("first.tif");
    controller.setTerrainEnabled(true);
    assert.equal(controller.isTerrainEnabled(), true);

    internal.openCogDem = async () => second;
    await controller.setTerrainCogSource("second.tif");

    // Terrain stays on, now reading from the newly selected COG.
    assert.equal(controller.isTerrainEnabled(), true);
    assert.equal(terrain()?.source, TERRAIN_SOURCE_ID);
    assert.deepEqual(
      (sources.get(TERRAIN_SOURCE_ID) as { tiles?: string[] } | undefined)?.tiles,
      second.tiles,
    );
    assert.equal(first.disposed, true);
    controller.destroy();
  });
});

describe("MapController search result lifecycle", () => {
  it("isolates cell overlays and clears them before map teardown, including after a style reload", () => {
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, {
      isStyleLoaded: () => true,
      getTerrain: () => null,
      remove: () => {
        assert.equal(fake.sources.size, 0, "search sources must be removed before map teardown");
      },
    });
    const controller = controllerWith(map);
    const cell: import("geojson").Polygon = {
      type: "Polygon",
      coordinates: [
        [
          [179, 0],
          [181, 0],
          [181, 1],
          [179, 0],
        ],
      ],
    };
    const clearFirst = controller.showSearchResult(cell);
    const clearSecond = controller.showSearchResult(cell);
    assert.equal(fake.sources.size, 2);
    assert.equal(fake.layers.size, 5);
    clearFirst();
    clearFirst();
    assert.equal(fake.sources.size, 1);
    assert.equal(fake.layers.size, 3);
    assert.ok(fake.layers.has("basemap-bg"));
    // A basemap style reload can discard an overlay before the panel clears it.
    fake.sources.clear();
    fake.layers.clear();
    assert.doesNotThrow(clearSecond);
    const clearLast = controller.showSearchResult(cell);
    assert.equal(fake.sources.size, 1);
    controller.destroy();
    assert.equal(fake.sources.size, 0);
    assert.equal(fake.layers.size, 0);
    assert.doesNotThrow(clearLast);
    controller.showSearchResult(cell)();
    assert.equal(fake.sources.size, 0);
  });

  it("does not add a cell to a style that is still loading", () => {
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, { isStyleLoaded: () => false });
    const controller = controllerWith(map);
    controller.showSearchResult({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    })();
    assert.equal(fake.sources.size, 0);
    assert.equal(fake.layers.size, 1);
  });
});

describe("storyScaledPaintValue", () => {
  it("rescales a numeric paint value from the layer opacity to the chapter's", () => {
    assert.equal(storyScaledPaintValue(0.45, 1, 1), 0.45);
    assert.equal(storyScaledPaintValue(0.25, 0.5, 1), 0.5);
    assert.equal(storyScaledPaintValue(0.4, 0.5, 0), 0);
    assert.equal(storyScaledPaintValue(0.9, 0.5, 1), 1, "clamped to 1");
  });

  it("wraps a data expression and leaves it untouched at a ratio of 1", () => {
    const expr = ["coalesce", ["get", "fill-opacity"], 0.45];
    assert.equal(storyScaledPaintValue(expr, 1, 1), expr);
    assert.deepEqual(storyScaledPaintValue(expr, 1, 0.5), ["min", 1, ["*", expr, 0.5]]);
  });

  it("scales the outputs of a top-level zoom step in place", () => {
    assert.deepEqual(storyScaledPaintValue(["step", ["zoom"], 0, 5, 0.45, 12, 0], 1, 0.2), [
      "step",
      ["zoom"],
      0,
      5,
      0.45 * 0.2,
      12,
      0,
    ]);
  });

  it("gives up on values it cannot rescale", () => {
    assert.equal(storyScaledPaintValue(undefined, 1, 0.5), undefined);
    assert.equal(storyScaledPaintValue(0, 0, 0.5), undefined, "layer opacity 0 erased the style");
    assert.equal(
      storyScaledPaintValue(["interpolate", ["linear"], ["zoom"], 5, 0, 10, 1], 1, 0.5),
      undefined,
      "zoom expressions must stay top-level",
    );
  });
});

describe("MapController edge length labels", () => {
  // A ~100 m square parcel in Lisbon.
  const parcelLayer = (): GeoLibreLayer => ({
    ...pointLayer("parcels"),
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "parcel",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-9.14, 38.72],
                [-9.13885, 38.72],
                [-9.13885, 38.7209],
                [-9.14, 38.7209],
                [-9.14, 38.72],
              ],
            ],
          },
        },
      ],
    },
  });
  const labelCount = (fake: FakeMap): number | undefined =>
    (fake.sources.get(EDGE_LENGTH_SOURCE_ID)?.data as { features: unknown[] } | undefined)?.features
      .length;

  it("labels the highlighted polygon's sides when switched on, above the highlight", () => {
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, { isStyleLoaded: () => true });
    const controller = controllerWith(map);
    const layer = parcelLayer();
    controller.highlightFeature(layer, ["parcel"]);
    assert.equal(fake.sources.has(EDGE_LENGTH_SOURCE_ID), false);

    controller.setEdgeLengthLabels(true);
    assert.equal(labelCount(fake), 4);
    const order = (map as { getLayersOrder: () => string[] }).getLayersOrder();
    assert.equal(order.at(-1), EDGE_LENGTH_LAYER_ID);

    controller.setEdgeLengthLabels(false);
    assert.equal(fake.layers.has(EDGE_LENGTH_LAYER_ID), false);
    assert.equal(fake.sources.has(EDGE_LENGTH_SOURCE_ID), false);
  });

  it("follows the highlight to the next selection, and clears with it", () => {
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, { isStyleLoaded: () => true });
    const controller = controllerWith(map);
    const layer = parcelLayer();
    controller.setEdgeLengthLabels(true);
    controller.highlightFeature(layer, ["parcel"]);
    assert.equal(labelCount(fake), 4);
    controller.highlightFeature(layer, null);
    assert.equal(labelCount(fake), undefined);
    controller.highlightFeature(layer, ["parcel"]);
    controller.clearFeatureHighlight();
    assert.equal(labelCount(fake), undefined);
    assert.equal(fake.layers.has(EDGE_LENGTH_LAYER_ID), false);
  });

  it("adds no label layer while switched off", () => {
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, { isStyleLoaded: () => true });
    const controller = controllerWith(map);
    const layer = parcelLayer();
    controller.setEdgeLengthLabels(true);
    controller.setEdgeLengthLabels(false);
    controller.highlightFeature(layer, ["parcel"]);
    controller.highlightFeature(layer, ["parcel"]);
    assert.equal(
      fake.calls.some(
        (c) => c.method === "addLayer" && (c.args[0] as { id: string }).id === EDGE_LENGTH_LAYER_ID,
      ),
      false,
    );
  });

  it("redraws the highlight and its labels after the style is replaced", () => {
    // A custom CRS switch replaces the style without the selection replay a
    // basemap switch gets.
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, { isStyleLoaded: () => true });
    const controller = controllerWith(map);
    const layer = parcelLayer();
    controller.setEdgeLengthLabels(true);
    controller.highlightFeature(layer, ["parcel"]);
    const styleMap = map as {
      removeLayer: (id: string) => void;
      removeSource: (id: string) => void;
    };
    for (const id of [...fake.layers.keys()]) styleMap.removeLayer(id);
    for (const id of [...fake.sources.keys()]) styleMap.removeSource(id);

    (controller as unknown as { restoreHighlight: () => void }).restoreHighlight();
    assert.equal(labelCount(fake), 4);
    assert.ok(fake.sources.size > 1, "the highlight source is back too");
    const order = (map as { getLayersOrder: () => string[] }).getLayersOrder();
    assert.equal(order.at(-1), EDGE_LENGTH_LAYER_ID);
  });

  it("keeps a 3D layer's highlight off the ground after the style is replaced", () => {
    const { map, fake } = makeFakeMap();
    Object.assign(map as object, { isStyleLoaded: () => true });
    const controller = controllerWith(map);
    const layer = parcelLayer();
    layer.style = { ...layer.style, elevation3dEnabled: true };
    const geometry = layer.geojson!.features[0].geometry;
    if (geometry.type === "Polygon")
      for (const ring of geometry.coordinates) for (const point of ring) point[2] = 10;
    controller.highlightFeature(layer, ["parcel"]);
    const styleMap = map as {
      removeLayer: (id: string) => void;
      removeSource: (id: string) => void;
    };
    for (const id of [...fake.layers.keys()]) styleMap.removeLayer(id);
    for (const id of [...fake.sources.keys()]) styleMap.removeSource(id);

    (controller as unknown as { restoreHighlight: () => void }).restoreHighlight();
    const drawn = [...fake.sources.values()].map(
      (source) => (source.data as { features: unknown[] }).features.length,
    );
    assert.deepEqual(drawn, [0]);
  });

  for (const clear of [false, true]) {
    it(`restores ${clear ? "a cleared selection" : "the latest selection"} changed during a CRS style load`, () => {
      const { map, fake } = makeFakeMap();
      const controller = controllerWith(map);
      controller.setEdgeLengthLabels(true);
      controller.highlightFeature(parcelLayer(), ["parcel"]);
      const styleMap = map as {
        removeLayer: (id: string) => void;
        removeSource: (id: string) => void;
      };
      for (const id of [...fake.layers.keys()]) styleMap.removeLayer(id);
      for (const id of [...fake.sources.keys()]) styleMap.removeSource(id);
      internals(controller).styleReady = false;
      const replacement = parcelLayer();
      const geometry = replacement.geojson!.features[0].geometry;
      assert.equal(geometry.type, "Polygon");
      if (geometry.type === "Polygon")
        for (const ring of geometry.coordinates) for (const point of ring) point[0] += 1;
      controller.highlightFeature(replacement, clear ? null : ["parcel"]);
      assert.equal(fake.sources.size, 0, "no style writes before readiness");
      internals(controller).styleReady = true;
      (controller as unknown as { restoreHighlight: () => void }).restoreHighlight();
      if (clear) {
        assert.equal(labelCount(fake), undefined);
        assert.equal(fake.sources.size, 0);
      } else {
        assert.equal(labelCount(fake), 4);
        const data = fake.sources.get(EDGE_LENGTH_SOURCE_ID)!.data as {
          features: { geometry: { coordinates: number[][] } }[];
        };
        assert.ok(
          data.features.every((feature) =>
            feature.geometry.coordinates.every((point) => point[0] > -9),
          ),
        );
      }
    });
  }

  it("uses the incoming style font when persistent style listeners restore labels before once listeners", () => {
    const { map, fake } = makeFakeMap();
    const controller = controllerWith(map);
    const styleMap = map as {
      on: (event: string, listener: () => void) => void;
      addLayer: (layer: Record<string, unknown>) => void;
      removeLayer: (id: string) => void;
      removeSource: (id: string) => void;
    };
    styleMap.on("style.load", () =>
      (controller as unknown as { restoreHighlight: () => void }).restoreHighlight(),
    );
    styleMap.addLayer({
      id: "old-labels",
      type: "symbol",
      layout: { "text-field": "{name}", "text-font": ["Outgoing Font"] },
    });
    controller.setEdgeLengthLabels(true);
    controller.highlightFeature(parcelLayer(), ["parcel"]);
    assert.deepEqual(
      (fake.layers.get(EDGE_LENGTH_LAYER_ID)!.layout as Record<string, unknown>)["text-font"],
      ["Outgoing Font"],
    );
    for (const id of [...fake.layers.keys()]) styleMap.removeLayer(id);
    for (const id of [...fake.sources.keys()]) styleMap.removeSource(id);
    styleMap.addLayer({
      id: "new-labels",
      type: "symbol",
      layout: { "text-field": "{name}", "text-font": ["Incoming Font"] },
    });
    fake.emit("style.load");
    assert.deepEqual(
      (fake.layers.get(EDGE_LENGTH_LAYER_ID)!.layout as Record<string, unknown>)["text-font"],
      ["Incoming Font"],
    );
  });
});

describe("MapController basemap label language", () => {
  const nameField = ["coalesce", ["get", "name_en"], ["get", "name"]];

  function labelledMap() {
    const { map, fake } = makeFakeMap();
    fake.layers.set("place-city", {
      id: "place-city",
      type: "symbol",
      layout: { "text-field": nameField },
    });
    fake.layers.set("road-shield", {
      id: "road-shield",
      type: "symbol",
      layout: { "text-field": "{ref}" },
    });
    fake.order.push("place-city", "road-shield");
    return { map, fake };
  }

  const textField = (fake: FakeMap, id: string) =>
    (fake.layers.get(id)?.layout as Record<string, unknown>)["text-field"];

  type LabelInternals = MapControllerInternals & {
    basemapOriginalTextFields: Map<string, unknown>;
    applyBasemapLabelLanguage(): void;
    beginStyleSwap(): void;
  };

  it("rewrites only the name labels and keeps the style's label as the fallback", () => {
    const { map, fake } = labelledMap();
    const controller = controllerWith(map);

    controller.setBasemapLabelLanguage("it");

    const city = textField(fake, "place-city") as unknown[];
    assert.equal(city[0], "case");
    assert.deepEqual(city[3], nameField);
    assert.equal(textField(fake, "road-shield"), "{ref}");
  });

  it("switches language from the original label and restores it on null", () => {
    const { map, fake } = labelledMap();
    const controller = controllerWith(map);

    controller.setBasemapLabelLanguage("it");
    controller.setBasemapLabelLanguage("de");
    const city = textField(fake, "place-city") as unknown[];
    assert.ok(JSON.stringify(city[1]).includes("name:de"));
    assert.deepEqual(city[3], nameField, "a second language never wraps the first");

    controller.setBasemapLabelLanguage(null);
    assert.deepEqual(textField(fake, "place-city"), nameField);
  });

  it("applies a language set before the style was ready once it is", () => {
    const { map, fake } = labelledMap();
    const controller = controllerWith(map);
    const internal = controller as unknown as LabelInternals;
    internal.styleReady = false;

    controller.setBasemapLabelLanguage("it");
    assert.deepEqual(textField(fake, "place-city"), nameField);

    internal.styleReady = true;
    internal.applyBasemapLabelLanguage();
    assert.equal((textField(fake, "place-city") as unknown[])[0], "case");
  });

  it("forgets the cached labels when the style is swapped", () => {
    const { map } = labelledMap();
    const controller = controllerWith(map);
    const internal = controller as unknown as LabelInternals;

    controller.setBasemapLabelLanguage("it");
    assert.equal(internal.basemapOriginalTextFields.size, 2);
    internal.beginStyleSwap();
    assert.equal(internal.basemapOriginalTextFields.size, 0);
  });
});

describe("MapController offline basemap fallback and reconnect recovery (#4141)", () => {
  type RecoveryInternals = MapControllerInternals & {
    pendingBasemapRecoveryUrl: string | null;
    usingOfflineBasemapFallback: boolean;
    awaitingDeferredMapboxStyle: boolean;
    failedBasemapSources: Set<string>;
    failedBasemapMetadataSources: Set<string>;
    basemapStyleAssetFailed: boolean;
    basemapRecoveryRetryTimer: ReturnType<typeof setTimeout> | null;
    onBasemapStyleRecovered: (() => void) | null;
    handleBasemapMapError(event: maplibregl.ErrorEvent): void;
    recoverBasemapAfterReconnect(): void;
    markBasemapStyleLoaded(): boolean;
    clearBasemapRecoveryState(): void;
  };

  const cleanupControllers: RecoveryInternals[] = [];
  afterEach(() => {
    while (cleanupControllers.length > 0) {
      cleanupControllers.pop()!.clearBasemapRecoveryState();
    }
  });

  function makeRecoveryMap(styleExtras: Record<string, unknown> = {}) {
    const { map, fake } = makeFakeMap();
    const setStyleCalls: unknown[] = [];
    const refreshedSources: string[] = [];
    const mapRec = map as Record<string, unknown>;
    const origGetStyle = mapRec.getStyle as () => Record<string, unknown>;
    mapRec.getStyle = () => ({ ...origGetStyle(), ...styleExtras });
    mapRec.setStyle = (style: unknown) => {
      setStyleCalls.push(style);
    };
    mapRec.refreshTiles = (sourceId: string) => {
      refreshedSources.push(sourceId);
    };
    return { map, fake, setStyleCalls, refreshedSources };
  }

  function trackedController(map: unknown) {
    const controller = controllerWith(map);
    const internal = controller as unknown as RecoveryInternals;
    cleanupControllers.push(internal);
    return { controller, internal };
  }

  it("verifies MapLibre Map exposes refreshTiles for tile-only reconnect recovery", () => {
    assert.equal(typeof maplibregl.Map.prototype.refreshTiles, "function");
  });

  it("falls back to a local blank style when a remote basemap fails while loading and recovers on reconnect", () => {
    const { map, setStyleCalls } = makeRecoveryMap();
    const { internal } = trackedController(map);
    const remoteUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.basemapStyleUrl = remoteUrl;
    internal.styleReady = false;

    let recoveredCalls = 0;
    internal.onBasemapStyleRecovered = () => {
      recoveredCalls += 1;
    };

    // Style-level network failure before styleReady triggers the local blank fallback
    // and arms a bounded retry while online.
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
    } as unknown as maplibregl.ErrorEvent);

    assert.equal(internal.usingOfflineBasemapFallback, true);
    assert.equal(internal.pendingBasemapRecoveryUrl, remoteUrl);
    assert.equal(internal.basemapStyleUrl, remoteUrl, "preserves the configured basemap URL");
    assert.ok(internal.basemapRecoveryRetryTimer !== null, "arms a bounded retry when online");
    assert.equal(setStyleCalls.length, 1);
    assert.equal(typeof setStyleCalls[0], "object", "applies an inline blank fallback style");

    // Blank fallback style finishing keeps recovery pending and does not signal recovery yet.
    internal.styleReady = true;
    assert.equal(internal.markBasemapStyleLoaded(), false);
    assert.equal(internal.pendingBasemapRecoveryUrl, remoteUrl);
    assert.equal(recoveredCalls, 0);

    // Reconnect retries the remote basemap URL.
    internal.recoverBasemapAfterReconnect();
    assert.equal(setStyleCalls.length, 2);
    assert.equal(setStyleCalls[1], remoteUrl);
    assert.equal(internal.usingOfflineBasemapFallback, false);

    // Once the recovered remote style loads, recovery state clears and host callback triggers.
    internal.styleReady = true;
    const recovered = internal.markBasemapStyleLoaded();
    assert.equal(recovered, true);
    if (recovered) internal.onBasemapStyleRecovered?.();
    assert.equal(internal.pendingBasemapRecoveryUrl, null);
    assert.equal(recoveredCalls, 1);
  });

  it("preserves Mapbox descriptor recovery when the startup blank placeholder loads afterwards", () => {
    const { map } = makeRecoveryMap();
    const { internal } = trackedController(map);
    const mapboxUrl = "mapbox://styles/mapbox/streets-v12";
    internal.basemapStyleUrl = mapboxUrl;
    internal.awaitingDeferredMapboxStyle = true;
    internal.pendingBasemapRecoveryUrl = mapboxUrl;

    // Startup placeholder blank style finishing must not wipe out the failed descriptor URL.
    internal.styleReady = true;
    assert.equal(internal.markBasemapStyleLoaded(), false);
    assert.equal(internal.pendingBasemapRecoveryUrl, mapboxUrl);

    // Once the real descriptor succeeds, awaitingDeferredMapboxStyle clears and style.load resets recovery.
    internal.awaitingDeferredMapboxStyle = false;
    internal.markBasemapStyleLoaded();
    assert.equal(internal.pendingBasemapRecoveryUrl, null);
  });

  it("ignores AbortError and source/tile errors before styleReady", () => {
    const { map, setStyleCalls } = makeRecoveryMap();
    const { internal } = trackedController(map);
    internal.basemapStyleUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.styleReady = false;

    const abortErr = Object.assign(new Error("Aborted"), { name: "AbortError" });
    internal.handleBasemapMapError({ error: abortErr } as unknown as maplibregl.ErrorEvent);
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "openmaptiles",
    } as unknown as maplibregl.ErrorEvent);

    assert.equal(setStyleCalls.length, 0);
    assert.equal(internal.usingOfflineBasemapFallback, false);
    assert.equal(internal.pendingBasemapRecoveryUrl, null);
  });

  it("refreshes failed basemap tile sources on reconnect and schedules a retry if refreshed tiles fail again", () => {
    const { map, fake, setStyleCalls, refreshedSources } = makeRecoveryMap();
    fake.sources.set("openmaptiles", {
      type: "vector",
      tiles: ["https://tiles.example/{z}/{x}/{y}.pbf"],
    });
    fake.sources.set("source-user-1", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    const { internal } = trackedController(map);
    internal.basemapStyleUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.styleReady = true;
    internal.syncedLayers = [
      {
        id: "user-1",
        name: "Local points",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
        style: DEFAULT_LAYER_STYLE,
        metadata: {},
      },
    ];

    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "openmaptiles",
      tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
    } as unknown as maplibregl.ErrorEvent);
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "source-user-1",
      tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
    } as unknown as maplibregl.ErrorEvent);

    assert.deepEqual([...internal.failedBasemapSources], ["openmaptiles"]);

    internal.recoverBasemapAfterReconnect();
    assert.deepEqual(refreshedSources, ["openmaptiles"]);
    assert.equal(
      setStyleCalls.length,
      0,
      "does not tear down the loaded style for tile-only failures",
    );
    assert.equal(internal.failedBasemapSources.size, 0);

    // If a refreshed tile fails asynchronously before DNS settles, a bounded retry is scheduled.
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "openmaptiles",
      tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
    } as unknown as maplibregl.ErrorEvent);
    assert.deepEqual([...internal.failedBasemapSources], ["openmaptiles"]);
    assert.ok(internal.basemapRecoveryRetryTimer !== null);
  });

  it("reloads the basemap style on reconnect when a basemap source fails TileJSON metadata even with loaded() true", () => {
    const { map, fake, setStyleCalls, refreshedSources } = makeRecoveryMap();
    fake.sources.set("openmaptiles", {
      type: "vector",
      url: "https://tiles.example/tilejson.json",
    });
    const { internal } = trackedController(map);
    const remoteUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.basemapStyleUrl = remoteUrl;
    internal.styleReady = true;

    // MapLibre emits a source error without `tile` when TileJSON fails, while
    // setting `source._loaded = true` in the catch block.
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "openmaptiles",
    } as unknown as maplibregl.ErrorEvent);

    assert.deepEqual([...internal.failedBasemapMetadataSources], ["openmaptiles"]);
    internal.recoverBasemapAfterReconnect();
    assert.deepEqual(refreshedSources, []);
    assert.deepEqual(setStyleCalls, [remoteUrl]);
  });

  it("attributes post-styleReady asset failures only to the basemap's own remote assets", () => {
    const { map } = makeRecoveryMap({
      sprite: "https://tiles.openfreemap.org/sprites/liberty",
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    });
    const { internal } = trackedController(map);
    internal.basemapStyleUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.styleReady = true;

    // Unrelated user icon / third-party error must not force a full basemap reload.
    internal.handleBasemapMapError({
      error: Object.assign(new Error("404"), { url: "https://user.example/icon.png" }),
    } as unknown as maplibregl.ErrorEvent);
    internal.handleBasemapMapError({
      error: new Error('Image "custom-pin" has invalid "stretchX" value'),
    } as unknown as maplibregl.ErrorEvent);
    assert.equal(internal.basemapStyleAssetFailed, false);

    // A failure on the basemap's sprite/glyph origin does mark the basemap asset failed.
    internal.handleBasemapMapError({
      error: Object.assign(new Error("503"), {
        url: "https://tiles.openfreemap.org/sprites/liberty.json",
      }),
    } as unknown as maplibregl.ErrorEvent);
    assert.equal(internal.basemapStyleAssetFailed, true);
  });

  it("clears pending offline recovery when the user explicitly switches basemaps", () => {
    const { map, setStyleCalls } = makeRecoveryMap();
    const { controller, internal } = trackedController(map);
    internal.basemapStyleUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.styleReady = false;

    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
    } as unknown as maplibregl.ErrorEvent);
    assert.equal(
      internal.pendingBasemapRecoveryUrl,
      "https://tiles.openfreemap.org/styles/liberty",
    );

    controller.setStyle(BLANK_BASEMAP);
    assert.equal(internal.pendingBasemapRecoveryUrl, null);
    assert.equal(internal.usingOfflineBasemapFallback, false);
    assert.equal(internal.basemapRecoveryRetryTimer, null);
    assert.equal(setStyleCalls.length, 2);
  });

  it("keeps the recovery cycle armed after a recovered style loads so late TileJSON or sprite errors retry, and ignores plugin sources", () => {
    const { map, fake } = makeRecoveryMap({
      sprite: "https://tiles.openfreemap.org/sprites/liberty",
    });
    fake.sources.set("openmaptiles", {
      type: "vector",
      url: "https://tiles.openfreemap.org/planet",
    });
    const { internal } = trackedController(map);
    const remoteUrl = "https://tiles.openfreemap.org/styles/liberty";
    internal.basemapStyleUrl = remoteUrl;
    internal.styleReady = false;

    // Initial failure -> fallback -> reconnect -> style.load succeeds.
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
    } as unknown as maplibregl.ErrorEvent);
    internal.recoverBasemapAfterReconnect();
    internal.styleReady = true;
    assert.equal(internal.markBasemapStyleLoaded(), true);

    // A plugin source added after style.load must not be classified as a basemap source.
    fake.sources.set("plugin-cogo-preview", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "plugin-cogo-preview",
    } as unknown as maplibregl.ErrorEvent);
    assert.equal(internal.failedBasemapMetadataSources.size, 0);
    assert.equal(internal.basemapRecoveryRetryTimer, null);

    // A late sprite 503 on the recovered style schedules a bounded retry.
    internal.handleBasemapMapError({
      error: Object.assign(new Error("503"), {
        url: "https://tiles.openfreemap.org/sprites/liberty.json",
      }),
    } as unknown as maplibregl.ErrorEvent);
    assert.equal(internal.basemapStyleAssetFailed, true);
    const firstTimer = internal.basemapRecoveryRetryTimer;
    assert.ok(firstTimer !== null);

    // Subsequent tile errors in a burst keep the same armed timer rather than starving it.
    internal.handleBasemapMapError({
      error: new TypeError("Failed to fetch"),
      sourceId: "openmaptiles",
      tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
    } as unknown as maplibregl.ErrorEvent);
    assert.equal(internal.basemapRecoveryRetryTimer, firstTimer);
  });
});

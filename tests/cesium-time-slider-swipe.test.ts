import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { GlobalWindow } from "happy-dom";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { FeatureCollection } from "geojson";
import type { FilterSpecification, Map as MapLibreMap } from "maplibre-gl";
import type { SourceSpec, TimeSliderControl } from "maplibre-gl-time-slider";
import type { SwipeState } from "maplibre-gl-swipe";
import { createShadowStyle } from "../packages/map/src/shadow-style";
import {
  applyCesiumMirrorToStoreLayer,
  createStoreLayer,
  enforceEngineSupport,
  getActiveTimeSliderControl,
  maplibreTimeSliderPlugin,
} from "../packages/plugins/src/plugins/maplibre-time-slider";
import {
  computeCesiumSplitDirections,
  getActiveCesiumSwipeController,
  isCesiumSwipeActive,
  isCesiumSwipeableLayer,
  pickDefaultCesiumLeftLayers,
} from "../packages/plugins/src/plugins/cesium-swipe";
import { maplibreSwipePlugin } from "../packages/plugins/src/plugins/maplibre-swipe";
import type { GeoLibreAppAPI, GeoLibreRightPanelRegistration } from "../packages/plugins/src/types";
import { subscribeTimeline } from "../packages/plugins/src/time-slider-state";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Lightweight recording facade backed by the real `createShadowStyle`. */
function createFakeCesiumFacade() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const fire = (type: string, data?: Record<string, unknown>) => {
    const handlers = listeners.get(type);
    if (!handlers) return;
    for (const handler of [...handlers]) handler(data);
  };
  const facade: Record<string, unknown> = {
    on: (type: string, handler: (...args: unknown[]) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(handler);
      listeners.set(type, set);
      return facade;
    },
    off: (type: string, handler: (...args: unknown[]) => void) => {
      listeners.get(type)?.delete(handler);
      return facade;
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
  const { peek: _peek, ...shadow } = createShadowStyle({
    fire,
    self: () => facade,
  });
  Object.assign(facade, shadow);
  return facade as unknown as MapLibreMap & {
    listenerCount: (type: string) => number;
  };
}

/** Build a fake Cesium scene handle for tests (optional DOM parent for divider tests). */
function createFakeCesiumScene(parentElement?: HTMLElement) {
  const splitCalls: Array<Map<string, "left" | "right" | "none"> | null> = [];
  let renderCount = 0;
  const scene = {
    splitPosition: 0,
    requestRender: () => {
      renderCount += 1;
    },
  };
  const canvas = {
    parentElement: parentElement ?? null,
  } as unknown as HTMLCanvasElement;
  const handle = {
    Cesium: {},
    viewer: { isDestroyed: () => false, scene, canvas },
    scene,
    camera: {},
    clock: {},
    canvas,
    primary: true,
    requestRender: () => {
      renderCount += 1;
    },
    registerMovingPointLayer: () => () => {},
    readView: () => ({
      center: [0, 0] as [number, number],
      zoom: 2,
      bearing: 0,
      pitch: 0,
    }),
    setLayerSplitDirections: (sides: ReadonlyMap<string, "left" | "right" | "none"> | null) => {
      splitCalls.push(sides ? new Map(sides) : null);
    },
  } as unknown as CesiumSceneHandle;

  return {
    handle,
    scene,
    splitCalls,
    get renderCount() {
      return renderCount;
    },
  };
}

function makeLayer(
  id: string,
  type: GeoLibreLayer["type"],
  overrides: Partial<GeoLibreLayer> = {},
): GeoLibreLayer {
  return {
    id,
    name: overrides.name ?? id,
    type,
    source: overrides.source ?? { type },
    visible: overrides.visible ?? true,
    opacity: overrides.opacity ?? 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: overrides.metadata ?? {},
    ...overrides,
  };
}

/** Install a happy-dom Window/Document globally for DOM tests and restore cleanly. */
function withDom() {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevPointerEvent = globalThis.PointerEvent;
  const prevKeyboardEvent = globalThis.KeyboardEvent;
  const prevMouseEvent = globalThis.MouseEvent;
  const prevEvent = globalThis.Event;

  const win = new GlobalWindow({ url: "http://localhost/" });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    PointerEvent: win.PointerEvent,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    Event: win.Event,
  });

  return {
    win,
    document: win.document,
    cleanup: () => {
      win.close();
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        HTMLElement: prevHTMLElement,
        PointerEvent: prevPointerEvent,
        KeyboardEvent: prevKeyboardEvent,
        MouseEvent: prevMouseEvent,
        Event: prevEvent,
      });
    },
  };
}

describe("Cesium Time Slider (#3745)", () => {
  const originalLayers = useAppStore.getState().layers;

  afterEach(() => {
    const active = getActiveTimeSliderControl();
    if (active) {
      maplibreTimeSliderPlugin.deactivate({
        removeMapControl: () => {},
      } as unknown as GeoLibreAppAPI);
    }
    maplibreTimeSliderPlugin.applyProjectState?.({} as GeoLibreAppAPI, null);
    useAppStore.setState({ layers: originalLayers });
  });

  it("announces the dock to timeline listeners only after it mounted", () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    let mount = false;
    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => {
        assert.equal(calls, 0, "listeners are not told before the mount");
        return mount;
      },
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;
    let calls = 0;
    const unsubscribe = subscribeTimeline(() => void calls++);
    try {
      assert.equal(maplibreTimeSliderPlugin.activate(host), false);
      assert.equal(calls, 0, "a failed mount is never announced");
      mount = true;
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      assert.equal(calls, 1, "the mounted dock is announced once");
    } finally {
      unsubscribe();
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });

  it("enforces TiTiler-only COG and drops mosaic manifests on Cesium", () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: unknown) => void warnings.push(String(msg));

    const sources: Array<Record<string, unknown>> = [
      {
        id: "landsat-mosaic-cog",
        name: "Landsat COG",
        type: "mosaic",
        engine: "wasm",
        url: "https://example.com/landsat/{date:YYYY}.tif",
        colormap: "viridis",
        rescale: [0, 1],
        opacity: 0.8,
      },
      {
        id: "gpu-cog",
        name: "GPU COG",
        type: "cog",
        engine: "gpu",
        url: "https://example.com/ndvi/{date:YYYY}.tif",
      },
      {
        id: "real-manifest",
        type: "mosaic",
        url: "https://example.com/{date:YYYY}/mosaic.json",
      },
      {
        id: "gibs-xyz",
        type: "xyz",
        tiles: "https://example.com/{YYYY}/{z}/{x}/{y}.png",
      },
    ];
    const stubControl = {
      getSources: () => [...sources],
      removeSource: (id: string) => {
        const idx = sources.findIndex((s) => s.id === id);
        if (idx >= 0) sources.splice(idx, 1);
      },
      addSource: (spec: Record<string, unknown>) => {
        sources.push(spec);
        return spec.id as string;
      },
    };

    try {
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      enforceEngineSupport(stubControl as never);

      const landsat = sources.find((s) => s.id === "landsat-mosaic-cog");
      assert.ok(landsat);
      assert.equal(landsat.type, "cog");
      assert.equal(landsat.engine, "titiler");
      assert.equal(landsat.colormap, "viridis");
      assert.deepEqual(landsat.rescale, [0, 1]);
      assert.equal(landsat.opacity, 0.8);

      const gpuCog = sources.find((s) => s.id === "gpu-cog");
      assert.ok(gpuCog);
      assert.equal(gpuCog.type, "cog");
      assert.equal(gpuCog.engine, "titiler");

      assert.equal(
        sources.some((s) => s.id === "real-manifest"),
        false,
        "real mosaic manifests must be dropped on Cesium",
      );
      assert.ok(warnings.some((w) => /real-manifest/.test(w) && /Cesium/.test(w)));
      assert.ok(sources.some((s) => s.id === "gibs-xyz"));
    } finally {
      console.warn = origWarn;
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });

  it("mirrors raster tile templates, tileSize, bounds, and attribution from the Cesium facade across date steps", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const spec: SourceSpec = {
      id: "gibs-temp",
      name: "GIBS Temperature",
      type: "xyz",
      tiles: "https://tiles.example.test/{YYYY}/{z}/{x}/{y}.png",
      tileSize: 512,
      bounds: [-120, 20, -60, 50],
      attribution: "NASA GIBS",
    };

    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
    const control = getActiveTimeSliderControl()!;
    control.getSources = () => [spec];
    control.getMap = () => facade;

    // Step 1: initial date writes raster source on the facade.
    facade.addSource("gibs-temp", {
      type: "raster",
      tiles: ["https://tiles.example.test/2020/{z}/{x}/{y}.png"],
      tileSize: 512,
      bounds: [-120, 20, -60, 50],
      attribution: "NASA GIBS",
    });
    facade.addLayer({ id: "gibs-temp", type: "raster", source: "gibs-temp" });
    await flushMicrotasks();

    let layer = useAppStore.getState().layers.find((l) => l.id === "gibs-temp");
    assert.ok(layer, "store layer should be mirrored on Cesium");
    assert.deepEqual(layer.source.tiles, ["https://tiles.example.test/2020/{z}/{x}/{y}.png"]);
    assert.equal(layer.source.tileSize, 512);
    assert.deepEqual(layer.source.bounds, [-120, 20, -60, 50]);
    assert.equal(layer.source.attribution, "NASA GIBS");
    assert.deepEqual(layer.metadata.bounds, [-120, 20, -60, 50]);

    // Step 2: advancing date updates tiles via setTiles on the facade.
    (
      facade.getSource("gibs-temp") as unknown as {
        setTiles: (tiles: string[]) => void;
      }
    ).setTiles(["https://tiles.example.test/2021/{z}/{x}/{y}.png"]);
    await flushMicrotasks();

    layer = useAppStore.getState().layers.find((l) => l.id === "gibs-temp");
    assert.deepEqual(layer?.source.tiles, ["https://tiles.example.test/2021/{z}/{x}/{y}.png"]);

    // Step 3: missing-date clear removes the shadow source -> store layer drops tiles.
    facade.removeLayer("gibs-temp");
    facade.removeSource("gibs-temp");
    await flushMicrotasks();

    layer = useAppStore.getState().layers.find((l) => l.id === "gibs-temp");
    assert.equal(layer?.source.tiles, undefined);

    // Deactivation cleans up store layers and facade listeners.
    maplibreTimeSliderPlugin.deactivate(host);
    assert.equal(
      useAppStore.getState().layers.some((l) => l.id === "gibs-temp"),
      false,
    );
    assert.equal(facade.listenerCount("sourcedata"), 0);
    assert.equal(facade.listenerCount("styledata"), 0);
  });

  it("mirrors inline GeoJSON FeatureCollection (reference-stable) and timeFilter on Cesium", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const quakes: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { time: Date.UTC(2024, 0, 1) },
          geometry: { type: "Point", coordinates: [-122, 37] },
        },
        {
          type: "Feature",
          properties: { time: Date.UTC(2024, 0, 2) },
          geometry: { type: "Point", coordinates: [-121, 38] },
        },
      ],
    };
    const spec: SourceSpec = {
      id: "quakes-dock",
      name: "Quakes",
      type: "geojson",
      data: quakes,
      timeProperty: "time",
    };

    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
    const control = getActiveTimeSliderControl()!;
    control.getSources = () => [spec];
    control.getMap = () => facade;

    const filterDay1: FilterSpecification = [
      "all",
      [">=", ["to-number", ["get", "time"]], Date.UTC(2024, 0, 1)],
      ["<", ["to-number", ["get", "time"]], Date.UTC(2024, 0, 2)],
    ];
    facade.addSource("quakes-dock", { type: "geojson", data: quakes });
    facade.addLayer({
      id: "quakes-dock",
      type: "circle",
      source: "quakes-dock",
      filter: filterDay1,
    });
    await flushMicrotasks();

    const layer1 = useAppStore.getState().layers.find((l) => l.id === "quakes-dock");
    assert.ok(layer1);
    assert.equal(layer1.geojson, quakes, "inline GeoJSON should preserve reference identity");
    assert.deepEqual(layer1.timeFilter, filterDay1);

    // Date step updates only the filter; geojson reference must stay identical so
    // CesiumLayerSync runs applyGeoJsonFilter in place without rebuilding entities.
    const filterDay2: FilterSpecification = [
      "all",
      [">=", ["to-number", ["get", "time"]], Date.UTC(2024, 0, 2)],
      ["<", ["to-number", ["get", "time"]], Date.UTC(2024, 0, 3)],
    ];
    facade.setFilter("quakes-dock", filterDay2);
    await flushMicrotasks();

    const layer2 = useAppStore.getState().layers.find((l) => l.id === "quakes-dock");
    assert.equal(layer2?.geojson, quakes);
    assert.deepEqual(layer2?.timeFilter, filterDay2);

    maplibreTimeSliderPlugin.deactivate(host);
  });

  it("fetches and caches URL-backed GeoJSON dock sources on Cesium", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const remoteFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { time: 1704067200000 },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    };
    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(remoteFc), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const spec: SourceSpec = {
      id: "remote-quakes",
      name: "Remote Quakes",
      type: "geojson",
      data: "https://example.test/quakes.geojson",
      timeProperty: "time",
    };

    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    try {
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      const control = getActiveTimeSliderControl()!;
      control.getSources = () => [spec];
      control.getMap = () => facade;

      const filter: FilterSpecification = ["<", ["to-number", ["get", "time"]], 1704153600000];
      facade.addSource("remote-quakes", {
        type: "geojson",
        data: "https://example.test/quakes.geojson",
      });
      facade.addLayer({
        id: "remote-quakes",
        type: "circle",
        source: "remote-quakes",
        filter,
      });
      await flushMicrotasks();
      await flushMicrotasks();

      const layer = useAppStore.getState().layers.find((l) => l.id === "remote-quakes");
      assert.equal(fetchCount, 1);
      assert.deepEqual(layer?.geojson, remoteFc);
      assert.deepEqual(layer?.timeFilter, filter);

      // Direct helper call reuses cached FeatureCollection without refetching.
      const mirrored = applyCesiumMirrorToStoreLayer(control, spec, createStoreLayer(spec), facade);
      assert.equal(fetchCount, 1);
      assert.equal(mirrored.geojson, layer?.geojson);
    } finally {
      globalThis.fetch = origFetch;
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });

  it("skips shadow source serialization for inline GeoJSON on Cesium", () => {
    const quakes: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { time: 1704067200000 },
          geometry: { type: "Point", coordinates: [-122, 37] },
        },
      ],
    };
    const spec: SourceSpec = {
      id: "inline-no-clone",
      name: "Inline",
      type: "geojson",
      data: quakes,
      timeProperty: "time",
    };
    let serializeCalls = 0;
    const facade = {
      getSource: () => ({
        serialize: () => {
          serializeCalls += 1;
          return { type: "geojson", data: quakes };
        },
      }),
      getFilter: () => undefined,
    } as unknown as Pick<MapLibreMap, "getSource" | "getFilter">;

    const mirrored = applyCesiumMirrorToStoreLayer(
      {} as TimeSliderControl,
      spec,
      createStoreLayer(spec),
      facade,
    );
    assert.equal(mirrored.geojson, quakes);
    assert.equal(serializeCalls, 0);
  });

  it("retries transient GeoJSON fetch failures with backoff and guards against stale URL responses", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const origFetch = globalThis.fetch;
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    const fcV1: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { v: 1 },
          geometry: { type: "Point", coordinates: [1, 1] },
        },
      ],
    };
    const fcV2: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { v: 2 },
          geometry: { type: "Point", coordinates: [2, 2] },
        },
      ],
    };

    let fetchCount = 0;
    const deferredByUrl = new Map<string, (res: Response) => void>();
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input);
      fetchCount += 1;
      if (url === "https://example.test/flaky.geojson") {
        if (fetchCount === 1) {
          return Promise.resolve(new Response("busy", { status: 503 }));
        }
        return Promise.resolve(new Response(JSON.stringify(fcV1), { status: 200 }));
      }
      return new Promise<Response>((resolve) => {
        deferredByUrl.set(url, resolve);
      });
    }) as typeof fetch;

    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    try {
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      const control = getActiveTimeSliderControl()!;
      const flakySpec: SourceSpec = {
        id: "flaky-src",
        name: "Flaky",
        type: "geojson",
        data: "https://example.test/flaky.geojson",
        timeProperty: "time",
      };
      control.getSources = () => [flakySpec];
      control.getMap = () => facade;

      // 1. Initial 503 leaves layer empty; immediate re-sync within backoff does not flood.
      facade.addSource("flaky-src", {
        type: "geojson",
        data: "https://example.test/flaky.geojson",
      });
      facade.addLayer({ id: "flaky-src", type: "circle", source: "flaky-src" });
      await flushMicrotasks();
      assert.equal(fetchCount, 1);
      assert.equal(
        useAppStore.getState().layers.find((l) => l.id === "flaky-src")?.geojson,
        undefined,
      );

      // Trigger another sync immediately (within backoff): no second fetch yet.
      facade.setFilter("flaky-src", ["==", ["get", "v"], 1]);
      await flushMicrotasks();
      assert.equal(fetchCount, 1);

      // Advance past backoff window -> next sync retries and succeeds.
      fakeNow += 2_000;
      facade.setFilter("flaky-src", ["==", ["get", "v"], 2]);
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(fetchCount, 2);
      assert.deepEqual(
        useAppStore.getState().layers.find((l) => l.id === "flaky-src")?.geojson,
        fcV1,
      );

      // 2. Switching URL on the same source ID: late old URL must not clobber new URL.
      let activeSpec: SourceSpec = {
        id: "swap-src",
        name: "Swap",
        type: "geojson",
        data: "https://example.test/old.geojson",
        timeProperty: "time",
      };
      control.getSources = () => [activeSpec];
      facade.addSource("swap-src", {
        type: "geojson",
        data: "https://example.test/old.geojson",
      });
      facade.addLayer({ id: "swap-src", type: "circle", source: "swap-src" });
      await flushMicrotasks();
      assert.ok(deferredByUrl.has("https://example.test/old.geojson"));

      // Replace URL without sourceremove.
      activeSpec = {
        ...activeSpec,
        data: "https://example.test/new.geojson",
      };
      (
        facade.getSource("swap-src") as unknown as {
          setData: (d: unknown) => void;
        }
      ).setData("https://example.test/new.geojson");
      await flushMicrotasks();
      assert.ok(deferredByUrl.has("https://example.test/new.geojson"));

      // Resolve new URL first, then stale old URL second.
      deferredByUrl.get("https://example.test/new.geojson")!(
        new Response(JSON.stringify(fcV2), { status: 200 }),
      );
      await flushMicrotasks();
      assert.deepEqual(
        useAppStore.getState().layers.find((l) => l.id === "swap-src")?.geojson,
        fcV2,
      );

      deferredByUrl.get("https://example.test/old.geojson")!(
        new Response(JSON.stringify(fcV1), { status: 200 }),
      );
      await flushMicrotasks();
      assert.deepEqual(
        useAppStore.getState().layers.find((l) => l.id === "swap-src")?.geojson,
        fcV2,
        "stale response for old URL must not replace or clear new URL data",
      );
    } finally {
      Date.now = origNow;
      globalThis.fetch = origFetch;
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });

  it("preserves extensionless/resolver COGs, avoids nested rewrite churn, and forwards dock display edits on Cesium", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    try {
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      const control = getActiveTimeSliderControl()!;

      // 1. Authored COGs with resolver URL or extensionless URL survive MosaicAdapter conversion.
      const resolver = (date: Date) => `https://example.test/cog/${date.getUTCFullYear()}`;
      const liveSources: Array<Record<string, unknown>> = [];
      const controlInternal = control as unknown as {
        _emit: (event: string) => void;
      };
      control.getSources = () => [...liveSources] as unknown as SourceSpec[];
      control.removeSource = (id: string) => {
        const idx = liveSources.findIndex((s) => s.id === id);
        if (idx >= 0) {
          liveSources.splice(idx, 1);
          controlInternal._emit("sourceremove");
        }
      };
      // Wrap the plugin-instrumented addSource behavior by simulating MosaicAdapter conversion
      // on the underlying addSource while keeping symbol tags on `spec`.
      const pluginWrappedAdd = control.addSource.bind(control);
      void pluginWrappedAdd;
      // Seed two authored COGs (one resolver, one extensionless) via configToOptions -> setConfig path,
      // verifying nested sourceremove/sourceadd events do not prune existing store rows or styles.
      useAppStore.getState().addLayer({
        ...createStoreLayer({
          id: "cog-1",
          name: "COG 1",
          type: "cog",
          url: "https://example.test/cog-no-ext",
        } as SourceSpec),
        opacity: 0.42,
        visible: false,
      });
      useAppStore.getState().addLayer({
        ...createStoreLayer({
          id: "cog-2",
          name: "COG 2",
          type: "cog",
          url: resolver,
        } as SourceSpec),
        opacity: 0.77,
        visible: true,
      });

      // Replace underlying addSource so GPU/WASM COGs convert to mosaic (just like MosaicAdapter).
      const rawAdd = (spec: SourceSpec) => {
        const record = spec as unknown as Record<string, unknown>;
        const stored =
          record.type === "cog" && (record.engine === "gpu" || record.engine === "wasm")
            ? { ...record, type: "mosaic" }
            : { ...record };
        liveSources.push(stored);
        controlInternal._emit("sourceadd");
        return String(record.id ?? "");
      };
      // Test with real authored-COG tagging via control.setConfig -> getSources simulation:
      const taggedConfig = {
        ...control.getConfig(),
        sources: [
          {
            id: "cog-1",
            name: "COG 1",
            type: "cog",
            engine: "gpu",
            url: "https://example.test/cog-no-ext",
          },
          {
            id: "cog-2",
            name: "COG 2",
            type: "cog",
            engine: "wasm",
            url: resolver,
          },
        ] as unknown as SourceSpec[],
      };
      control.addSource = (spec: SourceSpec) => rawAdd(spec);
      // Tag both via configToOptions (same path as restore) and push as MosaicAdapter specs.
      const { configToOptions } =
        await import("../packages/plugins/src/plugins/maplibre-time-slider");
      const opts = configToOptions(taggedConfig);
      for (const s of opts.sources ?? []) {
        liveSources.push({
          ...(s as unknown as Record<string, unknown>),
          type: "mosaic",
        });
      }
      // Trigger sync via sourceadd while both COGs are client-rendered.
      controlInternal._emit("sourceadd");

      const c1 = liveSources.find((s) => s.id === "cog-1");
      const c2 = liveSources.find((s) => s.id === "cog-2");
      assert.equal(c1?.type, "cog");
      assert.equal(c1?.engine, "titiler");
      assert.equal(c1?.url, "https://example.test/cog-no-ext");
      assert.equal(c2?.type, "cog");
      assert.equal(c2?.engine, "titiler");
      assert.equal(c2?.url, resolver);

      // Existing store rows kept their saved opacity/visibility and order (no nested prune).
      const storeCog1 = useAppStore.getState().layers.find((l) => l.id === "cog-1");
      const storeCog2 = useAppStore.getState().layers.find((l) => l.id === "cog-2");
      assert.equal(storeCog1?.opacity, 0.42);
      assert.equal(storeCog1?.visible, false);
      assert.equal(storeCog2?.opacity, 0.77);
      assert.equal(storeCog2?.visible, true);

      // 2. Explicit dock visibility/opacity edits via setSourceProperty update the store on Cesium.
      control.setSourceProperty("cog-2", { visible: false });
      assert.equal(useAppStore.getState().layers.find((l) => l.id === "cog-2")?.visible, false);
      control.setSourceProperty("cog-2", { opacity: 0.35 });
      assert.equal(useAppStore.getState().layers.find((l) => l.id === "cog-2")?.opacity, 0.35);
    } finally {
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });

  it("schedules a timer-driven retry for transient remote GeoJSON failures while paused and cancels on deactivate or URL swap", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const origFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    const scheduledRetries = new Map<number, { fn: () => void; delay: number; cleared: boolean }>();
    let nextTimerId = 1;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
      // Only intercept the backoff retry timers (>= 500 ms); let 0 ms sync timers run normally.
      if (typeof delay === "number" && delay >= 500) {
        const id = nextTimerId++;
        scheduledRetries.set(id, { fn: () => fn(), delay, cleared: false });
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, delay);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
      const entry = typeof id === "number" ? scheduledRetries.get(id) : undefined;
      if (entry) {
        entry.cleared = true;
        return;
      }
      origClearTimeout(id);
    }) as typeof clearTimeout;

    const recoveredFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { ok: true },
          geometry: { type: "Point", coordinates: [10, 20] },
        },
      ],
    };

    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://example.test/paused-retry.geojson") {
        if (requests.filter((u) => u === url).length === 1) {
          return new Response("unavailable", { status: 503 });
        }
        return new Response(JSON.stringify(recoveredFc), { status: 200 });
      }
      return new Response("unavailable", { status: 503 });
    }) as typeof fetch;

    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    try {
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      const control = getActiveTimeSliderControl()!;
      const retrySpec: SourceSpec = {
        id: "paused-retry-src",
        name: "Paused Retry",
        type: "geojson",
        data: "https://example.test/paused-retry.geojson",
        timeProperty: "time",
      };
      control.getSources = () => [retrySpec];
      control.getMap = () => facade;

      // 1. Initial 503 schedules a retry timer even when the timeline stays paused.
      facade.addSource("paused-retry-src", {
        type: "geojson",
        data: "https://example.test/paused-retry.geojson",
      });
      facade.addLayer({ id: "paused-retry-src", type: "circle", source: "paused-retry-src" });
      await flushMicrotasks();
      await flushMicrotasks();

      assert.equal(requests.length, 1);
      assert.equal(scheduledRetries.size, 1, "transient failure schedules a backoff retry timer");
      const firstTimer = [...scheduledRetries.values()][0]!;
      assert.equal(firstTimer.cleared, false);
      assert.ok(firstTimer.delay >= 900 && firstTimer.delay <= 1000);

      // Firing the scheduled retry while paused fetches again and mirrors the recovered FeatureCollection.
      firstTimer.fn();
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(requests.length, 2);
      assert.deepEqual(
        useAppStore.getState().layers.find((l) => l.id === "paused-retry-src")?.geojson,
        recoveredFc,
      );

      // 2. Deactivating cancels pending retry timers so no fetch fires after deactivation.
      const failSpec: SourceSpec = {
        id: "cancel-retry-src",
        name: "Cancel Retry",
        type: "geojson",
        data: "https://example.test/always-503.geojson",
        timeProperty: "time",
      };
      control.getSources = () => [failSpec];
      facade.addSource("cancel-retry-src", {
        type: "geojson",
        data: "https://example.test/always-503.geojson",
      });
      facade.addLayer({ id: "cancel-retry-src", type: "circle", source: "cancel-retry-src" });
      await flushMicrotasks();
      await flushMicrotasks();

      const pendingTimer = [...scheduledRetries.values()].at(-1)!;
      assert.equal(pendingTimer.cleared, false);

      maplibreTimeSliderPlugin.deactivate(host);
      assert.equal(pendingTimer.cleared, true, "deactivate cancels scheduled retry timers");
    } finally {
      globalThis.fetch = origFetch;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });

  it("updates store layer type when a live timeline replaces a source ID with a different kind", async () => {
    const facade = createFakeCesiumFacade();
    const { handle: globe } = createFakeCesiumScene();
    const host = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
      getCesiumControlMap: () => facade,
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;

    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { time: 1704067200000 },
          geometry: { type: "Point", coordinates: [-122, 37] },
        },
      ],
    };

    try {
      assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
      const control = getActiveTimeSliderControl()!;
      control.getMap = () => facade;

      // Start with a raster XYZ source under id "shared-temporal".
      let currentSpec: SourceSpec = {
        id: "shared-temporal",
        name: "Shared Raster",
        type: "xyz",
        tiles: "https://tiles.example.test/{YYYY}/{z}/{x}/{y}.png",
      };
      control.getSources = () => [currentSpec];
      facade.addSource("shared-temporal", {
        type: "raster",
        tiles: ["https://tiles.example.test/2024/{z}/{x}/{y}.png"],
      });
      facade.addLayer({ id: "shared-temporal", type: "raster", source: "shared-temporal" });
      await flushMicrotasks();

      let row = useAppStore.getState().layers.find((l) => l.id === "shared-temporal");
      assert.ok(row);
      assert.equal(row.type, "raster");
      assert.equal(row.source.type, "raster");

      // Replace the same source ID in place with a GeoJSON source.
      currentSpec = {
        id: "shared-temporal",
        name: "Shared Vector",
        type: "geojson",
        data: fc,
        timeProperty: "time",
      };
      facade.removeLayer("shared-temporal");
      facade.removeSource("shared-temporal");
      facade.addSource("shared-temporal", { type: "geojson", data: fc });
      facade.addLayer({ id: "shared-temporal", type: "circle", source: "shared-temporal" });
      await flushMicrotasks();

      row = useAppStore.getState().layers.find((l) => l.id === "shared-temporal");
      assert.ok(row);
      assert.equal(row.type, "geojson", "store layer type updates to match replaced source kind");
      assert.equal(row.source.type, "geojson");
      assert.equal(row.geojson, fc);
    } finally {
      maplibreTimeSliderPlugin.deactivate(host);
    }
  });
});

describe("Cesium Layer Swipe (#3747)", () => {
  const originalLayers = useAppStore.getState().layers;

  afterEach(() => {
    if (isCesiumSwipeActive()) {
      maplibreSwipePlugin.deactivate({} as unknown as GeoLibreAppAPI);
    }
    maplibreSwipePlugin.applyProjectState?.({} as GeoLibreAppAPI, null);
    useAppStore.setState({ layers: originalLayers });
  });

  it("maps Left-only, Right-only, Both, and Neither to Cesium split directions", () => {
    const layers = [
      makeLayer("img-a", "raster"),
      makeLayer("img-b", "cog"),
      makeLayer("img-c", "wms"),
      makeLayer("tiles-d", "3d-tiles"),
      makeLayer("vec-e", "geojson"),
      makeLayer("pm-vec", "pmtiles", {
        source: { type: "vector", url: "pmtiles://example" },
      }),
      makeLayer("pm-ras", "pmtiles", {
        metadata: { tileType: "raster" },
        source: { type: "raster", url: "pmtiles://example" },
      }),
      makeLayer("mb-vec", "mbtiles", {
        source: { type: "vector", tiles: ["mbtiles://example/{z}/{x}/{y}"] },
      }),
      makeLayer("mb-ras", "mbtiles", {
        metadata: { tileType: "raster" },
        source: { type: "raster", tiles: ["mbtiles://example/{z}/{x}/{y}"] },
      }),
    ];

    assert.equal(isCesiumSwipeableLayer(layers[0]), true);
    assert.equal(isCesiumSwipeableLayer(layers[3]), true);
    assert.equal(isCesiumSwipeableLayer(layers[4]), false);
    assert.equal(isCesiumSwipeableLayer(layers[5]), false);
    assert.equal(isCesiumSwipeableLayer(layers[6]), true);
    assert.equal(isCesiumSwipeableLayer(layers[7]), false);
    assert.equal(isCesiumSwipeableLayer(layers[8]), true);

    const sides = computeCesiumSplitDirections(["img-a", "img-c"], ["img-b", "img-c"], layers);
    assert.equal(sides.get("img-a"), "left");
    assert.equal(sides.get("img-b"), "right");
    assert.equal(sides.get("img-c"), "none", "both sides maps to none");
    assert.equal(sides.get("tiles-d"), "none", "neither side maps to none");
    assert.equal(sides.has("vec-e"), false, "vector GeoJSON layers are omitted");
  });

  it("picks the topmost visible imagery layer on the left by default", () => {
    const layers = [
      makeLayer("img-bottom", "raster", { visible: true }),
      makeLayer("img-top", "cog", { visible: true }),
      makeLayer("img-hidden", "wms", { visible: false }),
      makeLayer("vec-top", "geojson", { visible: true }),
    ];
    assert.deepEqual(pickDefaultCesiumLeftLayers(layers), ["img-top"]);

    const tilesOnly = [
      makeLayer("vec", "geojson", { visible: true }),
      makeLayer("buildings", "3d-tiles", { visible: true }),
    ];
    assert.deepEqual(pickDefaultCesiumLeftLayers(tilesOnly), ["buildings"]);
  });

  it("drives splitPosition, divider drag/keyboard, panel checkboxes, store sync, and cleanup", () => {
    const dom = withDom();
    try {
      const mapHost = dom.document.createElement("div") as unknown as HTMLDivElement;
      dom.document.body.appendChild(mapHost as never);
      mapHost.getBoundingClientRect = () =>
        ({
          left: 100,
          top: 0,
          width: 400,
          height: 300,
          right: 500,
          bottom: 300,
          x: 100,
          y: 0,
          toJSON: () => ({}),
        }) as unknown as DOMRect;

      const panelHost = dom.document.createElement("div") as unknown as HTMLDivElement;
      dom.document.body.appendChild(panelHost as never);

      const { handle: globe, scene, splitCalls } = createFakeCesiumScene(mapHost);
      let registeredPanel: GeoLibreRightPanelRegistration | null = null;
      let panelCleanup: (() => void) | null = null;
      let closedPanelId: string | null = null;
      let unregistered = false;

      const app = {
        getMap: () => null,
        getMapboxMap: () => null,
        getCesiumScene: () => globe,
        registerRightPanel: (reg: GeoLibreRightPanelRegistration) => {
          registeredPanel = reg;
          return () => {
            unregistered = true;
          };
        },
        openRightPanel: (id: string) => {
          assert.equal(id, registeredPanel?.id);
          const cleanup = registeredPanel?.render(panelHost);
          panelCleanup = typeof cleanup === "function" ? cleanup : null;
          return true;
        },
        closeRightPanel: (id: string) => {
          closedPanelId = id;
          panelCleanup?.();
          panelCleanup = null;
        },
      } as unknown as GeoLibreAppAPI;

      useAppStore.setState({
        layers: [
          makeLayer("imagery-1", "raster", { name: "Sentinel-2" }),
          makeLayer("imagery-2", "cog", { name: "Landsat COG" }),
          makeLayer("tiles-1", "3d-tiles", { name: "Buildings 3D" }),
          makeLayer("roads", "geojson", { name: "Roads" }),
        ],
      });

      assert.notEqual(maplibreSwipePlugin.activate(app), false);
      assert.equal(isCesiumSwipeActive(), true);
      const panel = registeredPanel as GeoLibreRightPanelRegistration | null;
      assert.equal(panel?.id, "layer-swipe-panel");
      assert.equal(panel?.dock, "replace-style");
      assert.equal(panel?.deactivatePluginOnClose, true);

      // Initial state: position 50%, top visible imagery layer on left.
      assert.equal(scene.splitPosition, 0.5);
      const initialSides = splitCalls.at(-1);
      assert.equal(initialSides?.get("imagery-2"), "left");
      assert.equal(initialSides?.get("imagery-1"), "none");
      assert.equal(initialSides?.get("tiles-1"), "none");

      // Divider bar is mounted over canvas.parentElement.
      const divider = mapHost.querySelector(
        ".geolibre-cesium-swipe-divider",
      ) as HTMLDivElement | null;
      const handle = mapHost.querySelector(
        ".geolibre-cesium-swipe-handle",
      ) as HTMLDivElement | null;
      assert.ok(divider, "divider should mount over globe canvas parent");
      assert.ok(handle, "accessible handle should mount inside divider");
      assert.equal(divider.style.left, "50%");
      assert.equal(handle.getAttribute("aria-valuenow"), "50");

      // Panel lists swipeable layers only (excludes GeoJSON) and shows the note.
      const rows = [...panelHost.querySelectorAll("[data-layer-id]")] as HTMLElement[];
      assert.deepEqual(
        rows.map((r) => r.dataset.layerId),
        ["tiles-1", "imagery-2", "imagery-1"],
      );
      assert.match(
        panelHost.querySelector(".geolibre-cesium-swipe-note")?.textContent ?? "",
        /vertical \(left\/right\) split for imagery and 3D Tiles/i,
      );

      // Drag divider to clientX=200 -> (200 - 100) / 400 = 25%.
      divider.dispatchEvent(
        new dom.win.PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX: 300,
          button: 0,
        }) as unknown as Event,
      );
      dom.win.dispatchEvent(
        new dom.win.PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          clientX: 200,
        }),
      );
      dom.win.dispatchEvent(new dom.win.PointerEvent("pointerup", { bubbles: true }));
      assert.equal(scene.splitPosition, 0.25);
      assert.equal(divider.style.left, "25%");
      assert.equal(handle.getAttribute("aria-valuenow"), "25");

      // Keyboard navigation on handle.
      handle.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "ArrowRight",
          shiftKey: true,
          bubbles: true,
        }) as unknown as Event,
      );
      assert.equal(scene.splitPosition, 0.35);
      handle.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "End",
          bubbles: true,
        }) as unknown as Event,
      );
      assert.equal(scene.splitPosition, 1);
      handle.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "Home",
          bubbles: true,
        }) as unknown as Event,
      );
      assert.equal(scene.splitPosition, 0);

      // Reset 50% button.
      const resetBtn = [...panelHost.querySelectorAll("button")].find((b) =>
        /50%/.test(b.textContent ?? ""),
      );
      assert.ok(resetBtn);
      resetBtn.click();
      assert.equal(scene.splitPosition, 0.5);

      // Toggle Right checkbox for imagery-1 and verify keyboard focus is preserved across re-render.
      const img1Right = panelHost.querySelector(
        '[data-layer-id="imagery-1"] input[data-side="right"]',
      ) as HTMLInputElement;
      img1Right.focus();
      img1Right.checked = true;
      img1Right.dispatchEvent(new dom.win.Event("change", { bubbles: true }) as unknown as Event);
      assert.equal(splitCalls.at(-1)?.get("imagery-1"), "right");
      assert.equal(splitCalls.at(-1)?.get("imagery-2"), "left");
      const focusedAfterLayerToggle = dom.document.activeElement as unknown as HTMLElement | null;
      assert.equal(focusedAfterLayerToggle?.dataset.side, "right");
      assert.equal(
        (focusedAfterLayerToggle?.closest("[data-layer-id]") as HTMLElement)?.dataset.layerId,
        "imagery-1",
      );

      const img2Right = panelHost.querySelector(
        '[data-layer-id="imagery-2"] input[data-side="right"]',
      ) as HTMLInputElement;
      img2Right.checked = true;
      img2Right.dispatchEvent(new dom.win.Event("change", { bubbles: true }) as unknown as Event);
      assert.equal(splitCalls.at(-1)?.get("imagery-2"), "none");

      // Adding a new Zarr layer in store updates the panel and reapplies split directions.
      const beforeStoreUpdateCalls = splitCalls.length;
      useAppStore.getState().addLayer(makeLayer("zarr-1", "zarr", { name: "ERA5 Zarr" }));
      assert.ok(splitCalls.length > beforeStoreUpdateCalls);
      assert.ok(panelHost.querySelector('[data-layer-id="zarr-1"]'));

      // Active toggle off resets splitPosition = 0, calls setLayerSplitDirections(null), removes divider,
      // and keeps keyboard focus on the Active checkbox.
      const activeBox = panelHost.querySelector('input[aria-label="Active"]') as HTMLInputElement;
      activeBox.focus();
      activeBox.checked = false;
      activeBox.dispatchEvent(new dom.win.Event("change", { bubbles: true }) as unknown as Event);
      assert.equal(
        (dom.document.activeElement as unknown as HTMLElement | null)?.getAttribute("aria-label"),
        "Active",
      );
      assert.equal(scene.splitPosition, 0);
      assert.equal(splitCalls.at(-1), null);
      assert.equal(mapHost.querySelector(".geolibre-cesium-swipe-divider"), null);

      // Project state round-trip via getProjectState / applyProjectState.
      const saved = maplibreSwipePlugin.getProjectState?.() as SwipeState;
      assert.equal(saved.active, false);
      assert.equal(saved.position, 50);
      assert.deepEqual(saved.leftLayers, ["imagery-2"]);
      assert.deepEqual(saved.rightLayers, ["imagery-1", "imagery-2"]);

      const restoredState: SwipeState = {
        orientation: "vertical",
        position: 72,
        collapsed: false,
        active: true,
        leftLayers: ["imagery-1"],
        rightLayers: ["tiles-1"],
        isDragging: false,
      };
      assert.equal(maplibreSwipePlugin.applyProjectState?.(app, restoredState), true);
      assert.equal(scene.splitPosition, 0.72);
      assert.equal(splitCalls.at(-1)?.get("imagery-1"), "left");
      assert.equal(splitCalls.at(-1)?.get("tiles-1"), "right");
      assert.ok(mapHost.querySelector(".geolibre-cesium-swipe-divider"));
      assert.deepEqual(maplibreSwipePlugin.getProjectState?.(), restoredState);

      // Deactivate resets Cesium split state, removes divider, closes/unregisters panel.
      maplibreSwipePlugin.deactivate(app);
      assert.equal(isCesiumSwipeActive(), false);
      assert.equal(getActiveCesiumSwipeController(), null);
      assert.equal(scene.splitPosition, 0);
      assert.equal(splitCalls.at(-1), null);
      assert.equal(mapHost.querySelector(".geolibre-cesium-swipe-divider"), null);
      assert.equal(closedPanelId, "layer-swipe-panel");
      assert.equal(unregistered, true);

      // Reactivating restores the saved state instead of running default selection.
      assert.notEqual(maplibreSwipePlugin.activate(app), false);
      assert.equal(scene.splitPosition, 0.72);
      assert.equal(splitCalls.at(-1)?.get("imagery-1"), "left");
      assert.equal(splitCalls.at(-1)?.get("tiles-1"), "right");

      maplibreSwipePlugin.deactivate(app);
    } finally {
      dom.cleanup();
    }
  });
});

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { GlobalWindow } from "happy-dom";
import {
  DEFAULT_LAYER_STYLE,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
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
import type {
  GeoLibreAppAPI,
  GeoLibreRightPanelRegistration,
} from "../packages/plugins/src/types";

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
    setLayerSplitDirections: (
      sides: ReadonlyMap<string, "left" | "right" | "none"> | null
    ) => {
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
  overrides: Partial<GeoLibreLayer> = {}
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
        "real mosaic manifests must be dropped on Cesium"
      );
      assert.ok(
        warnings.some((w) => /real-manifest/.test(w) && /Cesium/.test(w))
      );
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
    assert.deepEqual(layer.source.tiles, [
      "https://tiles.example.test/2020/{z}/{x}/{y}.png",
    ]);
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
    assert.deepEqual(layer?.source.tiles, [
      "https://tiles.example.test/2021/{z}/{x}/{y}.png",
    ]);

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
      false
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

    const layer1 = useAppStore
      .getState()
      .layers.find((l) => l.id === "quakes-dock");
    assert.ok(layer1);
    assert.equal(
      layer1.geojson,
      quakes,
      "inline GeoJSON should preserve reference identity"
    );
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

    const layer2 = useAppStore
      .getState()
      .layers.find((l) => l.id === "quakes-dock");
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

      const filter: FilterSpecification = [
        "<",
        ["to-number", ["get", "time"]],
        1704153600000,
      ];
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

      const layer = useAppStore
        .getState()
        .layers.find((l) => l.id === "remote-quakes");
      assert.equal(fetchCount, 1);
      assert.deepEqual(layer?.geojson, remoteFc);
      assert.deepEqual(layer?.timeFilter, filter);

      // Direct helper call reuses cached FeatureCollection without refetching.
      const mirrored = applyCesiumMirrorToStoreLayer(
        control,
        spec,
        createStoreLayer(spec),
        facade
      );
      assert.equal(fetchCount, 1);
      assert.equal(mirrored.geojson, layer?.geojson);
    } finally {
      globalThis.fetch = origFetch;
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
    ];

    assert.equal(isCesiumSwipeableLayer(layers[0]), true);
    assert.equal(isCesiumSwipeableLayer(layers[3]), true);
    assert.equal(isCesiumSwipeableLayer(layers[4]), false);

    const sides = computeCesiumSplitDirections(
      ["img-a", "img-c"],
      ["img-b", "img-c"],
      layers
    );
    assert.equal(sides.get("img-a"), "left");
    assert.equal(sides.get("img-b"), "right");
    assert.equal(sides.get("img-c"), "none", "both sides maps to none");
    assert.equal(sides.get("tiles-d"), "none", "neither side maps to none");
    assert.equal(
      sides.has("vec-e"),
      false,
      "vector GeoJSON layers are omitted"
    );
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
      const mapHost = dom.document.createElement(
        "div"
      ) as unknown as HTMLDivElement;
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
        } as unknown as DOMRect);

      const panelHost = dom.document.createElement(
        "div"
      ) as unknown as HTMLDivElement;
      dom.document.body.appendChild(panelHost as never);

      const {
        handle: globe,
        scene,
        splitCalls,
      } = createFakeCesiumScene(mapHost);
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
        ".geolibre-cesium-swipe-divider"
      ) as HTMLDivElement | null;
      const handle = mapHost.querySelector(
        ".geolibre-cesium-swipe-handle"
      ) as HTMLDivElement | null;
      assert.ok(divider, "divider should mount over globe canvas parent");
      assert.ok(handle, "accessible handle should mount inside divider");
      assert.equal(divider.style.left, "50%");
      assert.equal(handle.getAttribute("aria-valuenow"), "50");

      // Panel lists swipeable layers only (excludes GeoJSON) and shows the note.
      const rows = [
        ...panelHost.querySelectorAll("[data-layer-id]"),
      ] as HTMLElement[];
      assert.deepEqual(
        rows.map((r) => r.dataset.layerId),
        ["tiles-1", "imagery-2", "imagery-1"]
      );
      assert.match(
        panelHost.querySelector(".geolibre-cesium-swipe-note")?.textContent ??
          "",
        /vertical \(left\/right\) split for imagery and 3D Tiles/i
      );

      // Drag divider to clientX=200 -> (200 - 100) / 400 = 25%.
      divider.dispatchEvent(
        new dom.win.PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX: 300,
          button: 0,
        }) as unknown as Event
      );
      dom.win.dispatchEvent(
        new dom.win.PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          clientX: 200,
        })
      );
      dom.win.dispatchEvent(
        new dom.win.PointerEvent("pointerup", { bubbles: true })
      );
      assert.equal(scene.splitPosition, 0.25);
      assert.equal(divider.style.left, "25%");
      assert.equal(handle.getAttribute("aria-valuenow"), "25");

      // Keyboard navigation on handle.
      handle.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "ArrowRight",
          shiftKey: true,
          bubbles: true,
        }) as unknown as Event
      );
      assert.equal(scene.splitPosition, 0.35);
      handle.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "End",
          bubbles: true,
        }) as unknown as Event
      );
      assert.equal(scene.splitPosition, 1);
      handle.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "Home",
          bubbles: true,
        }) as unknown as Event
      );
      assert.equal(scene.splitPosition, 0);

      // Reset 50% button.
      const resetBtn = [...panelHost.querySelectorAll("button")].find((b) =>
        /50%/.test(b.textContent ?? "")
      );
      assert.ok(resetBtn);
      resetBtn.click();
      assert.equal(scene.splitPosition, 0.5);

      // Toggle Right checkbox for imagery-1 and Right checkbox for imagery-2 (both -> none).
      const img1Right = panelHost.querySelector(
        '[data-layer-id="imagery-1"] input[data-side="right"]'
      ) as HTMLInputElement;
      img1Right.checked = true;
      img1Right.dispatchEvent(
        new dom.win.Event("change", { bubbles: true }) as unknown as Event
      );
      assert.equal(splitCalls.at(-1)?.get("imagery-1"), "right");
      assert.equal(splitCalls.at(-1)?.get("imagery-2"), "left");

      const img2Right = panelHost.querySelector(
        '[data-layer-id="imagery-2"] input[data-side="right"]'
      ) as HTMLInputElement;
      img2Right.checked = true;
      img2Right.dispatchEvent(
        new dom.win.Event("change", { bubbles: true }) as unknown as Event
      );
      assert.equal(splitCalls.at(-1)?.get("imagery-2"), "none");

      // Adding a new Zarr layer in store updates the panel and reapplies split directions.
      const beforeStoreUpdateCalls = splitCalls.length;
      useAppStore
        .getState()
        .addLayer(makeLayer("zarr-1", "zarr", { name: "ERA5 Zarr" }));
      assert.ok(splitCalls.length > beforeStoreUpdateCalls);
      assert.ok(panelHost.querySelector('[data-layer-id="zarr-1"]'));

      // Active toggle off resets splitPosition = 0, calls setLayerSplitDirections(null), removes divider.
      const activeBox = panelHost.querySelector(
        'input[aria-label="Active"]'
      ) as HTMLInputElement;
      activeBox.checked = false;
      activeBox.dispatchEvent(
        new dom.win.Event("change", { bubbles: true }) as unknown as Event
      );
      assert.equal(scene.splitPosition, 0);
      assert.equal(splitCalls.at(-1), null);
      assert.equal(
        mapHost.querySelector(".geolibre-cesium-swipe-divider"),
        null
      );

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
      assert.equal(
        maplibreSwipePlugin.applyProjectState?.(app, restoredState),
        true
      );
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
      assert.equal(
        mapHost.querySelector(".geolibre-cesium-swipe-divider"),
        null
      );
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

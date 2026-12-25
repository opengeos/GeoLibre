import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import {
  CesiumEngine,
  resetPrimaryCesiumBuiltInControlState,
} from "../packages/map/src/cesium-engine";
import { CesiumControlHost } from "../packages/map/src/cesium-control-host";
import { setPrimaryCesiumControlHost } from "../packages/map/src/cesium-primary-state";
import { LAYER_CONTROL_SELECTOR } from "../packages/map/src/layer-control-host";
import { geojsonLayer } from "./helpers/layer-fixtures";

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalHTMLElement = globalThis.HTMLElement;
const originalEvent = globalThis.Event;

function makeCesiumEvent() {
  const listeners = new Set<(...args: unknown[]) => void>();
  return {
    addEventListener(fn: (...args: unknown[]) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    removeEventListener(fn: (...args: unknown[]) => void) {
      listeners.delete(fn);
    },
  };
}

function makeFakeCesium() {
  class GeoJsonDataSource {
    entities = { values: [] as unknown[] };
    show = true;
    static async load() {
      return new GeoJsonDataSource();
    }
  }
  class CustomDataSource {
    entities = { values: [] as unknown[], removeAll() {}, add() {} };
    show = true;
    constructor(public name: string) {}
  }
  return {
    SceneMode: { MORPHING: 0, COLUMBUS_VIEW: 1, SCENE2D: 2, SCENE3D: 3 },
    Ellipsoid: { WGS84: { name: "wgs84" } },
    Color: {
      WHITE: { withAlpha: () => ({}) },
      fromCssColorString: () => ({ withAlpha: () => ({}) }),
    },
    Math: {
      toRadians: (deg: number) => (deg * Math.PI) / 180,
      toDegrees: (rad: number) => (rad * 180) / Math.PI,
    },
    GeoJsonDataSource,
    CustomDataSource,
    UrlTemplateImageryProvider: class {},
    WebMapServiceImageryProvider: class {},
  } as unknown as typeof import("@cesium/engine");
}

function setupCesiumDom() {
  const { document, window } = parseHTML(
    "<html><body><div id='cesium-container'><div class='cesium-widget'><canvas></canvas></div></div></body></html>",
  );
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
  });

  const container = document.getElementById("cesium-container")!;
  const canvas = container.querySelector("canvas")!;
  const dataSourcesList: unknown[] = [];
  const imageryList: unknown[] = [];
  const primitivesList: unknown[] = [];

  const viewer = {
    isDestroyed: () => false,
    container,
    canvas,
    dataSources: {
      length: 0,
      add: async (ds: unknown) => {
        dataSourcesList.push(ds);
        return ds;
      },
      remove: (ds: unknown) => {
        const idx = dataSourcesList.indexOf(ds);
        if (idx >= 0) dataSourcesList.splice(idx, 1);
        return idx >= 0;
      },
      get: (i: number) => dataSourcesList[i],
    },
    imageryLayers: {
      get length() {
        return imageryList.length;
      },
      addImageryProvider: (provider: unknown) => {
        const layer = { provider, show: true, alpha: 1 };
        imageryList.push(layer);
        return layer;
      },
      remove: (layer: unknown) => {
        const idx = imageryList.indexOf(layer);
        if (idx >= 0) imageryList.splice(idx, 1);
      },
      raiseToTop: () => {},
      indexOf: (layer: unknown) => imageryList.indexOf(layer),
    },
    scene: {
      canvas,
      mode: 3,
      verticalExaggeration: 1,
      morphComplete: makeCesiumEvent(),
      postRender: makeCesiumEvent(),
      preRender: makeCesiumEvent(),
      requestRender: () => {},
      globe: {
        ellipsoid: { name: "wgs84" },
        tileLoadProgressEvent: makeCesiumEvent(),
        getHeight: () => 0,
      },
      primitives: {
        add: (p: unknown) => {
          primitivesList.push(p);
          return p;
        },
        remove: (p: unknown) => {
          const idx = primitivesList.indexOf(p);
          if (idx >= 0) primitivesList.splice(idx, 1);
        },
      },
      screenSpaceCameraController: {
        enableInputs: true,
        enableRotate: true,
        enableTranslate: true,
        enableTilt: true,
        enableZoom: true,
        enableLook: true,
      },
    },
    camera: {
      heading: 0,
      pitch: -Math.PI / 2,
      positionWC: { x: 0, y: 0, z: 1000 },
      frustum: { fovy: Math.PI / 3 },
      moveStart: makeCesiumEvent(),
      changed: makeCesiumEvent(),
      moveEnd: makeCesiumEvent(),
      cancelFlight: () => {},
      flyTo: () => {},
      flyToBoundingSphere: () => {},
      computeViewRectangle: () => undefined,
    },
    clock: {},
    dataSourceDisplay: { ready: true },
  } as unknown as import("@cesium/engine").CesiumWidget;

  const Cesium = makeFakeCesium();
  const host = new CesiumControlHost(viewer, container, Cesium);
  setPrimaryCesiumControlHost(host);

  return { document, window, container, viewer, Cesium, host };
}

function resetStore(layers: GeoLibreLayer[] = []) {
  useAppStore.setState({
    layers,
    layerGroups: [],
    basemapVisible: true,
    basemapOpacity: 1,
  });
}

afterEach(() => {
  setPrimaryCesiumControlHost(null);
  resetPrimaryCesiumBuiltInControlState();
  resetStore([]);
  Object.assign(globalThis, {
    document: originalDocument,
    window: originalWindow,
    HTMLElement: originalHTMLElement,
    Event: originalEvent,
  });
});

describe("CesiumEngine Layer Control (#3739)", () => {
  it("mounts on primary globe, hides style editor, and ignores secondary panes", () => {
    const { container, viewer, Cesium, host } = setupCesiumDom();
    const layers = [
      geojsonLayer({
        id: "points",
        name: "Points",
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
      }),
    ];
    resetStore(layers);

    const primary = new CesiumEngine(Cesium, viewer);
    const pane = new CesiumEngine(Cesium, viewer, { viewId: "pane-1" });
    try {
      // Secondary panes never mount, toggle, or reposition the layer control.
      assert.equal(pane.mountLayerControl(), false);
      assert.equal(pane.setBuiltInControlVisible("layer-control", true), false);
      assert.equal(pane.setBuiltInControlVisible("layer-control", false), false);
      assert.equal(pane.setBuiltInControlPosition("layer-control", "bottom-left"), false);
      assert.equal(pane.getBuiltInControlPosition("layer-control"), "top-right");

      // Primary globe mounts layer control in top-right by default.
      assert.equal(primary.mountLayerControl(), true);
      assert.equal(primary.getBuiltInControlPosition("layer-control"), "top-right");
      const topRight = host.getContainer().querySelector(".maplibregl-ctrl-top-right")!;
      assert.ok(topRight.querySelector(LAYER_CONTROL_SELECTOR));

      primary.syncLayers(layers);

      // MapLibre style-editor gear buttons are hidden on Cesium (no style document).
      assert.equal(container.querySelectorAll(".layer-control-style-button").length, 0);
      assert.equal(container.querySelectorAll(".layer-control-background-legend-button").length, 0);
    } finally {
      pane.destroy();
      primary.destroy();
      host.destroy();
    }
  });

  it("toggles visibility, repositions corners, persists across swaps, and cleans up on destroy", () => {
    const { viewer, Cesium, host } = setupCesiumDom();
    try {
      const first = new CesiumEngine(Cesium, viewer);
      try {
        assert.equal(first.mountLayerControl(), true);
        assert.equal(host.getContainer().querySelectorAll(LAYER_CONTROL_SELECTOR).length, 1);

        // Repeated visible=true does not stack a duplicate control.
        assert.equal(first.setBuiltInControlVisible("layer-control", true), true);
        assert.equal(host.getContainer().querySelectorAll(LAYER_CONTROL_SELECTOR).length, 1);

        // Move to bottom-left while mounted.
        assert.equal(first.setBuiltInControlPosition("layer-control", "bottom-left"), true);
        assert.equal(first.getBuiltInControlPosition("layer-control"), "bottom-left");
        assert.ok(
          host
            .getContainer()
            .querySelector(`.maplibregl-ctrl-bottom-left ${LAYER_CONTROL_SELECTOR}`),
        );

        // Hide removes it from DOM and remembers the hidden state.
        assert.equal(first.setBuiltInControlVisible("layer-control", false), true);
        assert.equal(host.getContainer().querySelectorAll(LAYER_CONTROL_SELECTOR).length, 0);

        // Repositioning while hidden is remembered for the next show.
        assert.equal(first.setBuiltInControlPosition("layer-control", "top-left"), true);
        assert.equal(first.getBuiltInControlPosition("layer-control"), "top-left");

        // Destroy tears down and refuses late toggles.
        first.destroy();
        assert.equal(first.setBuiltInControlVisible("layer-control", true), false);
        assert.equal(first.setBuiltInControlPosition("layer-control", "bottom-right"), false);
      } finally {
        first.destroy();
      }

      // A second primary engine (after renderer swap) respects remembered hidden state and corner.
      const second = new CesiumEngine(Cesium, viewer);
      try {
        assert.equal(second.getBuiltInControlPosition("layer-control"), "top-left");
        assert.equal(second.mountLayerControl(), false);
        assert.equal(host.getContainer().querySelectorAll(LAYER_CONTROL_SELECTOR).length, 0);

        // Re-enabling mounts in the remembered top-left corner.
        assert.equal(second.setBuiltInControlVisible("layer-control", true), true);
        assert.ok(
          host.getContainer().querySelector(`.maplibregl-ctrl-top-left ${LAYER_CONTROL_SELECTOR}`),
        );

        // Destroying the active engine unmounts the control.
        second.destroy();
        assert.equal(host.getContainer().querySelectorAll(LAYER_CONTROL_SELECTOR).length, 0);
      } finally {
        second.destroy();
      }
    } finally {
      host.destroy();
    }
  });

  it("syncs store layers and round-trips visibility, opacity, reorder, remove, and Background state", () => {
    const { container, viewer, Cesium, host } = setupCesiumDom();
    const layers = [
      geojsonLayer({
        id: "polygons",
        name: "Polygons",
        visible: true,
        opacity: 0.9,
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
      }),
      geojsonLayer({
        id: "roads",
        name: "Roads",
        visible: true,
        opacity: 1,
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: {},
              geometry: {
                type: "LineString",
                coordinates: [
                  [0, 0],
                  [2, 2],
                ],
              },
            },
          ],
        },
      }),
      geojsonLayer({
        id: "imagery",
        name: "Imagery",
        type: "xyz",
        source: {
          type: "raster",
          tiles: ["https://example.com/{z}/{x}/{y}.png"],
        },
        geojson: undefined,
        visible: false,
        opacity: 0.6,
      }),
    ];
    resetStore(layers);

    const engine = new CesiumEngine(Cesium, viewer);
    try {
      assert.equal(engine.mountLayerControl(), true);
      engine.syncLayers(useAppStore.getState().layers);

      // Panel lists layers top-most first (reverse of store order).
      const rowIds = () =>
        Array.from(container.querySelectorAll(".layer-control-item"))
          .map((item) => item.getAttribute("data-layer-id"))
          .filter((id) => id !== "Background");
      assert.deepEqual(rowIds(), ["imagery", "roads", "polygons"]);

      // Layer visibility toggle in panel updates the store.
      const roadsCheckbox = container.querySelector(
        '.layer-control-item[data-layer-id="roads"] .layer-control-checkbox',
      ) as HTMLInputElement;
      assert.ok(roadsCheckbox);
      assert.equal(roadsCheckbox.checked, true);
      roadsCheckbox.checked = false;
      roadsCheckbox.dispatchEvent(new Event("change"));
      assert.equal(
        useAppStore.getState().layers.find((layer) => layer.id === "roads")?.visible,
        false,
      );

      // Store visibility update syncs back into the panel.
      useAppStore.getState().setLayerVisibility("roads", true);
      engine.syncLayers(useAppStore.getState().layers);
      const syncedRoadsCheckbox = container.querySelector(
        '.layer-control-item[data-layer-id="roads"] .layer-control-checkbox',
      ) as HTMLInputElement;
      assert.equal(syncedRoadsCheckbox.checked, true);

      // Layer opacity slider in panel updates the store.
      const roadsSlider = container.querySelector(
        '.layer-control-item[data-layer-id="roads"] .layer-control-opacity',
      ) as HTMLInputElement;
      assert.ok(roadsSlider);
      roadsSlider.value = "0.4";
      roadsSlider.dispatchEvent(new Event("input"));
      assert.equal(
        useAppStore.getState().layers.find((layer) => layer.id === "roads")?.opacity,
        0.4,
      );

      // Background visibility & opacity round-trip through the store and engine.
      const bgCheckbox = container.querySelector(
        '.layer-control-item[data-layer-id="Background"] .layer-control-checkbox',
      ) as HTMLInputElement;
      const bgSlider = container.querySelector(
        '.layer-control-item[data-layer-id="Background"] .layer-control-opacity',
      ) as HTMLInputElement;
      assert.ok(bgCheckbox);
      assert.ok(bgSlider);
      assert.equal(bgCheckbox.checked, true);

      bgCheckbox.checked = false;
      bgCheckbox.dispatchEvent(new Event("change"));
      assert.equal(useAppStore.getState().basemapVisible, false);

      bgSlider.value = "0.5";
      bgSlider.dispatchEvent(new Event("input"));
      assert.equal(useAppStore.getState().basemapOpacity, 0.5);

      // Engine basemap setters push state back into the Background row.
      engine.setBasemapVisible(true);
      engine.setBasemapOpacity(0.75);
      assert.equal(bgCheckbox.checked, true);
      assert.equal(Number(bgSlider.value), 0.75);

      // Reorder through the mounted LayerControl updates store layer order.
      const control = (
        engine as unknown as {
          layerControlHost: {
            control: {
              onLayerReorder?: (order: string[]) => void;
              customLayerRegistry?: {
                getSymbolType(id: string): string | null;
                removeLayer(id: string): boolean;
              };
            };
          };
        }
      ).layerControlHost.control;

      // Verify inferred symbol types for Cesium layers without native style layers.
      assert.equal(control.customLayerRegistry?.getSymbolType("polygons"), "fill");
      assert.equal(control.customLayerRegistry?.getSymbolType("roads"), "line");
      assert.equal(control.customLayerRegistry?.getSymbolType("imagery"), "raster");

      // Move "polygons" from bottom to top of the panel.
      control.onLayerReorder?.(["polygons", "imagery", "roads"]);
      assert.deepEqual(
        useAppStore.getState().layers.map((layer) => layer.id),
        ["roads", "imagery", "polygons"],
      );
      engine.syncLayers(useAppStore.getState().layers);
      assert.deepEqual(rowIds(), ["polygons", "imagery", "roads"]);

      // Removing a layer through the control's adapter removes it from the store.
      const latestControl = (
        engine as unknown as {
          layerControlHost: {
            control: {
              customLayerRegistry?: {
                removeLayer(id: string): boolean;
              };
            };
          };
        }
      ).layerControlHost.control;
      assert.equal(latestControl.customLayerRegistry?.removeLayer("imagery"), true);
      assert.deepEqual(
        useAppStore.getState().layers.map((layer) => layer.id),
        ["roads", "polygons"],
      );
      engine.syncLayers(useAppStore.getState().layers);
      assert.deepEqual(rowIds(), ["polygons", "roads"]);
    } finally {
      engine.destroy();
      host.destroy();
    }
  });

  it("preserves corner stacking order across layer-control refreshes on Cesium", () => {
    const { document, viewer, Cesium, host } = setupCesiumDom();
    const engine = new CesiumEngine(Cesium, viewer);
    try {
      assert.equal(engine.mountLayerControl(), true);
      const trailingControl = {
        onAdd: () => {
          const el = document.createElement("div");
          el.className = "maplibregl-ctrl trailing-sentinel";
          return el;
        },
        onRemove: () => {},
      };
      host.addControl(trailingControl, "top-right");

      const topRight = host.getContainer().querySelector(".maplibregl-ctrl-top-right")!;
      assert.equal(topRight.children[0].matches(LAYER_CONTROL_SELECTOR), true);
      assert.equal(topRight.children[1].classList.contains("trailing-sentinel"), true);

      // Adding a store layer rebuilds the control via refresh(); it must stay before the trailing control.
      const nextLayers = [geojsonLayer({ id: "l1", name: "Layer 1" })];
      resetStore(nextLayers);
      engine.syncLayers(nextLayers);

      assert.equal(topRight.children[0].matches(LAYER_CONTROL_SELECTOR), true);
      assert.equal(topRight.children[1].classList.contains("trailing-sentinel"), true);
    } finally {
      engine.destroy();
      host.destroy();
    }
  });

  it("handles failed layer-control mount without storing a nonexistent control", () => {
    const { viewer, Cesium, host } = setupCesiumDom();
    const engine = new CesiumEngine(Cesium, viewer);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      host.addControl = () => false;
      assert.equal(engine.mountLayerControl(), false);
      const internal = engine as unknown as { layerControlHost: { isMounted(): boolean } };
      assert.equal(internal.layerControlHost.isMounted(), false);
    } finally {
      console.warn = originalWarn;
      engine.destroy();
      host.destroy();
    }
  });

  it("sizes identifyInScreenBox strictly in drawing-buffer pixels while keeping identifyAtScreen aperture", () => {
    const { viewer, Cesium, host } = setupCesiumDom();
    const calls: Array<{
      center: { x: number; y: number };
      width: number | undefined;
      height: number | undefined;
    }> = [];
    Object.defineProperties(viewer.canvas, {
      clientWidth: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 300 },
      width: { configurable: true, value: 800 },
      height: { configurable: true, value: 600 },
    });
    (viewer.scene as unknown as Record<string, unknown>).drillPick = (
      center: { x: number; y: number },
      _limit: unknown,
      width?: number,
      height?: number,
    ) => {
      calls.push({ center, width, height });
      return [];
    };
    const engine = new CesiumEngine(Cesium, viewer);
    try {
      // 2x HiDPI: a 4x6 CSS px box scales to 8x12 drawing-buffer px (not floored to 12 px).
      engine.identifyInScreenBox({ minX: 10, minY: 20, maxX: 14, maxY: 26 });
      // A 0x0 CSS px box uses the 1 px minimum needed to sample a pixel.
      engine.identifyInScreenBox({ minX: 50, minY: 50, maxX: 50, maxY: 50 });
      // Point pick keeps the 12 px aperture.
      engine.identifyAtScreen({ x: 20, y: 30 } as never);

      assert.equal(calls.length, 3);
      assert.deepEqual(calls[0], { center: { x: 12, y: 23 }, width: 8, height: 12 });
      assert.deepEqual(calls[1], { center: { x: 50, y: 50 }, width: 1, height: 1 });
      assert.deepEqual(calls[2], { center: { x: 20, y: 30 }, width: 12, height: 12 });

      // Missing drawing-buffer dimensions fall back to a 1x scale.
      Object.defineProperties(viewer.canvas, {
        width: { configurable: true, value: 0 },
        height: { configurable: true, value: 0 },
      });
      engine.identifyInScreenBox({ minX: 10, minY: 20, maxX: 14, maxY: 26 });
      assert.deepEqual(calls[3], { center: { x: 12, y: 23 }, width: 4, height: 6 });
    } finally {
      engine.destroy();
      host.destroy();
    }
  });

  it("skips getCesiumScene().setCameraView while the scene is morphing", () => {
    const { viewer, Cesium, host } = setupCesiumDom();
    let lookAtCalls = 0;
    let renderCalls = 0;
    (viewer.camera as unknown as Record<string, unknown>).lookAt = () => {
      lookAtCalls++;
    };
    (viewer.scene as unknown as Record<string, unknown>).requestRender = () => {
      renderCalls++;
    };
    const engine = new CesiumEngine(Cesium, viewer);
    try {
      const handle = engine.getCesiumScene()!;
      assert.ok(handle?.setCameraView);
      viewer.scene.mode = Cesium.SceneMode.MORPHING;
      handle.setCameraView!({ center: [10, 20], zoom: 5, bearing: 0, pitch: 0 });
      assert.equal(lookAtCalls, 0);
      assert.equal(renderCalls, 0);
    } finally {
      engine.destroy();
      host.destroy();
    }
  });
});

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { DEFAULT_BASEMAPS } from "maplibre-gl-basemap-control";
import { useAppStore } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import type { IControl } from "maplibre-gl";
import { CesiumControlHost } from "../packages/map/src/cesium-control-host";
import {
  getActiveBasemapControl,
  isCesiumSupportedBasemap,
  maplibreBasemapControlPlugin,
} from "../packages/plugins/src/plugins/maplibre-basemap-control";
import {
  CESIUM_COMPONENT_CONTROL_NAMES,
  __setComponentsModuleLoaderForTests,
  maplibreComponentsPlugin,
} from "../packages/plugins/src/plugins/maplibre-components";
import { constrainGuiPanelToViewport } from "../packages/plugins/src/plugins/components/shared";
import { maplibreSamGeoPlugin } from "../packages/plugins/src/plugins/maplibre-samgeo";
import type {
  GeoLibreAppAPI,
  GeoLibreExternalNativeLayerRegistration as ExternalNativeLayerRegistration,
  GeoLibreRightPanelRegistration,
} from "../packages/plugins/src/types";

const dom = parseHTML("<html><body><div id='cesium-parent'></div></body></html>");
const globals = globalThis as unknown as Record<string, unknown>;
for (const key of ["document", "window", "HTMLElement", "Event", "MouseEvent", "Node"]) {
  if (globals[key] === undefined) {
    globals[key] =
      key === "window"
        ? dom.window
        : ((dom as unknown as Record<string, unknown>)[key] ??
          (dom.window as unknown as Record<string, unknown>)[key]);
  }
}

const selectProto = (dom.window as unknown as { HTMLSelectElement: { prototype: object } })
  .HTMLSelectElement.prototype;
Object.defineProperty(selectProto, "value", {
  configurable: true,
  get(this: Element) {
    return this.getAttribute("data-test-value") ?? "";
  },
  set(this: Element, value: unknown) {
    this.setAttribute("data-test-value", String(value));
  },
});

globals.requestAnimationFrame ??= (callback: () => void) => setTimeout(callback, 0);
globals.MutationObserver ??= class {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
};
globals.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
  unobserve() {}
};

interface FakeCameraController {
  enableRotate: boolean;
  enableTranslate: boolean;
  enableTilt: boolean;
  enableZoom: boolean;
  enableLook: boolean;
}

function createCesiumHostFixture() {
  const parent = dom.document.createElement("div");
  parent.className = "cesium-widget";
  dom.document.body.appendChild(parent);
  const canvas = dom.document.createElement("canvas");
  parent.appendChild(canvas);
  const screenSpaceCameraController: FakeCameraController = {
    enableRotate: true,
    enableTranslate: true,
    enableTilt: true,
    enableZoom: true,
    enableLook: true,
  };
  const viewer = {
    canvas,
    scene: {
      canvas,
      screenSpaceCameraController,
      requestRender: () => {},
    },
    camera: { heading: 0, pitch: -Math.PI / 2 },
    isDestroyed: () => false,
  };
  const host = new CesiumControlHost(viewer as never, parent);
  const controlMap = host.getControlMap();
  const panels = new Map<string, GeoLibreRightPanelRegistration>();
  const cleanups = new Map<string, () => void>();
  const panelElements = new Map<string, HTMLElement>();
  const registeredNativeLayers: ExternalNativeLayerRegistration[] = [];
  const unregisteredNativeLayers: string[] = [];
  const addedControls: IControl[] = [];
  let activeBasemap = "https://tiles.openfreemap.org/styles/liberty";
  const credentials = new Map<string, string>();

  const app = {
    getMap: () => null,
    getMapboxMap: () => null,
    getArcgisControlMap: () => null,
    getCesiumScene: () => viewer.scene,
    getCesiumControlMap: () => controlMap,
    addMapControl: (
      control: IControl,
      position?: "top-left" | "top-right" | "bottom-left" | "bottom-right",
    ) => {
      host.addControl(control, position);
      addedControls.push(control);
      return true;
    },
    removeMapControl: (control: IControl) => {
      host.removeControl(control);
    },
    registerRightPanel: (registration: GeoLibreRightPanelRegistration) => {
      panels.set(registration.id, registration);
      return () => panels.delete(registration.id);
    },
    openRightPanel: (id: string) => {
      const container = dom.document.createElement("div");
      panelElements.set(id, container);
      const cleanup = panels.get(id)?.render(container);
      if (typeof cleanup === "function") cleanups.set(id, cleanup);
      return panels.has(id);
    },
    closeRightPanel: (id: string) => {
      cleanups.get(id)?.();
      cleanups.delete(id);
      panelElements.delete(id);
    },
    getActiveBasemap: () => activeBasemap,
    setBasemap: (url: string) => {
      activeBasemap = url;
    },
    registerExternalNativeLayer: (layer: ExternalNativeLayerRegistration) => {
      registeredNativeLayers.push(layer);
      return layer.id;
    },
    unregisterExternalNativeLayer: (id: string) => {
      unregisteredNativeLayers.push(id);
    },
    credentials: {
      get: (name: string) => credentials.get(name) ?? "",
      set: (name: string, value: string) => {
        if (value) credentials.set(name, value);
        else credentials.delete(name);
        return true;
      },
      location: () => "browser" as const,
    },
  } as unknown as GeoLibreAppAPI;

  return {
    app,
    host,
    controlMap,
    parent,
    canvas,
    screenSpaceCameraController,
    panelElements,
    registeredNativeLayers,
    unregisteredNativeLayers,
    addedControls,
    credentials,
    getActiveBasemap: () => activeBasemap,
    dispose: () => {
      host.destroy();
      parent.remove();
    },
  };
}

describe("Cesium Basemaps plugin (#3744)", () => {
  let fixture: ReturnType<typeof createCesiumHostFixture>;

  beforeEach(() => {
    useAppStore.setState({ layers: [], regionalBasemapPolicy: "allow" });
    fixture = createCesiumHostFixture();
  });

  afterEach(() => {
    if (getActiveBasemapControl()) maplibreBasemapControlPlugin.deactivate?.(fixture.app);
    fixture.dispose();
    useAppStore.setState({ layers: [], regionalBasemapPolicy: "allow" });
  });

  it("filters DEFAULT_BASEMAPS on Cesium to rasters and basemapToCesiumImagery-translated styles", () => {
    maplibreBasemapControlPlugin.activate(fixture.app);
    const control = getActiveBasemapControl();
    assert.ok(control, "BasemapControl should mount on Cesium");

    const catalog = control.getBasemaps();
    const ids = new Set(catalog.map((b) => b.id));

    // All raster basemaps are included.
    assert.ok(ids.has("osm-standard"));
    assert.ok(ids.has("google-satellite"));
    assert.ok(ids.has("google-traffic"));

    // OpenFreeMap and supported Protomaps style basemaps are included.
    for (const id of [
      "openfreemap-positron",
      "openfreemap-bright",
      "openfreemap-liberty",
      "openfreemap-dark",
      "openfreemap-fiord",
      "protomaps-light",
      "protomaps-dark",
      "protomaps-white",
      "protomaps-black",
      "protomaps-grayscale",
    ]) {
      assert.ok(ids.has(id), `expected Cesium catalog to include ${id}`);
    }

    // Unsupported vector-only styles and vector overlays are excluded.
    for (const id of [
      "mapbox-standard",
      "mapbox-streets",
      "maptiler-streets",
      "amazon-standard",
      "maptoolkit-summer",
      "protomaps-contrast",
      "mapbox-traffic",
    ]) {
      assert.equal(ids.has(id), false, `expected Cesium catalog to exclude ${id}`);
    }

    assert.deepEqual(
      catalog.map((b) => b.id),
      DEFAULT_BASEMAPS.filter(isCesiumSupportedBasemap).map((b) => b.id),
    );
  });

  it("also respects regionalBasemapPolicy=block when filtering on Cesium", () => {
    useAppStore.getState().setRegionalBasemapPolicy("block");
    maplibreBasemapControlPlugin.activate(fixture.app);
    const control = getActiveBasemapControl()!;
    const providers = new Set(control.getBasemaps().map((b) => b.provider));
    for (const blocked of ["amap", "tencent", "tianditu"]) {
      assert.equal(providers.has(blocked), false, `expected ${blocked} to be blocked`);
    }
    assert.ok(providers.has("openstreetmap"));
    assert.ok(providers.has("openfreemap"));
  });

  it("reads resolved keyed raster tile URLs from the Cesium control map shadow style", async () => {
    fixture.credentials.set("tomtom", "secret-tomtom-key");
    maplibreBasemapControlPlugin.activate(fixture.app);
    const control = getActiveBasemapControl()!;

    await control.setBasemap("tomtom-traffic-flow-relative");

    assert.equal(fixture.registeredNativeLayers.length, 1);
    const registered = fixture.registeredNativeLayers[0]!;
    assert.equal(registered.id, "basemap-tomtom-traffic-flow-relative");
    const source = registered.source as { tiles?: string[] };
    assert.ok(Array.isArray(source.tiles) && source.tiles.length > 0);
    assert.ok(
      source.tiles[0]!.includes("secret-tomtom-key"),
      `expected resolved key in tile URL, got: ${source.tiles[0]}`,
    );
    assert.equal(source.tiles[0]!.includes("{api-key}"), false);
    assert.equal(registered.metadata?.sourceKind, "maplibre-basemap-control");

    // Switching to a Cesium-translated style basemap unregisters the raster and updates the active basemap.
    await control.setBasemap("openfreemap-dark");
    assert.deepEqual(fixture.unregisteredNativeLayers, ["basemap-tomtom-traffic-flow-relative"]);
    assert.equal(fixture.getActiveBasemap(), "https://tiles.openfreemap.org/styles/dark");
  });
});

describe("Cesium Components plugin (#3753)", () => {
  let fixture: ReturnType<typeof createCesiumHostFixture>;

  beforeEach(() => {
    fixture = createCesiumHostFixture();
  });

  afterEach(() => {
    maplibreComponentsPlugin.deactivate?.(fixture.app);
    __setComponentsModuleLoaderForTests(null);
    fixture.dispose();
  });

  it("mounts ControlGrid with the Cesium-safe subset and 3x4 layout on Cesium", async () => {
    const receivedOptions: Array<Record<string, unknown>> = [];

    class FakeControlGrid implements IControl {
      constructor(options: Record<string, unknown>) {
        receivedOptions.push(options);
      }
      getControls() {
        return [];
      }
      expand() {}
      onAdd() {
        return dom.document.createElement("div");
      }
      onRemove() {}
    }

    const Stub = class {};
    __setComponentsModuleLoaderForTests(async () => [
      {
        ControlGrid: FakeControlGrid,
        AddVectorControl: Stub,
        BookmarkControl: Stub,
        CogLayerControl: Stub,
        ColorbarGuiControl: Stub,
        GaussianSplatControl: Stub,
        GaussianSplatLayerAdapter: Stub,
        HtmlGuiControl: Stub,
        LegendGuiControl: Stub,
        LidarControl: Stub,
        LidarLayerAdapter: Stub,
        MeasureControl: Stub,
        MinimapControl: Stub,
        PMTilesLayerControl: Stub,
        PrintControl: Stub,
        SearchControl: Stub,
        SpinGlobeControl: Stub,
        StacSearchControl: Stub,
        ViewStateControl: Stub,
        ZarrLayerControl: Stub,
      } as never,
      null,
    ]);

    maplibreComponentsPlugin.activate(fixture.app);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(receivedOptions.length, 1);
    assert.deepEqual(receivedOptions[0]!.defaultControls, CESIUM_COMPONENT_CONTROL_NAMES);
    assert.equal(receivedOptions[0]!.rows, 3);
    assert.equal(receivedOptions[0]!.columns, 4);
    assert.equal(fixture.addedControls.length, 1);

    const cesiumControls = new Set(CESIUM_COMPONENT_CONTROL_NAMES);
    for (const excluded of [
      "cogLayer",
      "zarrLayer",
      "lidar",
      "gaussianSplat",
      "swipe",
      "geoEditor",
      "terrain",
      "pmtilesLayer",
    ]) {
      assert.equal(cesiumControls.has(excluded as never), false, `${excluded} should be excluded`);
    }
  });

  it("constrains GUI panels inside a .cesium-widget container", async () => {
    const panel = dom.document.createElement("div");
    panel.id = "cesium-gui-panel";
    fixture.parent.appendChild(panel);
    fixture.parent.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        bottom: 400,
        right: 500,
        width: 500,
        height: 400,
      }) as DOMRect;
    panel.getBoundingClientRect = () =>
      ({
        top: 100,
        left: 50,
        bottom: 520,
        right: 620,
        width: 570,
        height: 420,
      }) as DOMRect;

    constrainGuiPanelToViewport("#cesium-gui-panel");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(panel.style.maxHeight, "284px");
    assert.equal(panel.style.maxWidth, "434px");
  });
});

describe("Cesium SamGeo plugin (#3749)", () => {
  let fixture: ReturnType<typeof createCesiumHostFixture>;

  beforeEach(() => {
    useAppStore.setState({ layers: [] });
    fixture = createCesiumHostFixture();
  });

  afterEach(() => {
    maplibreSamGeoPlugin.deactivate?.(fixture.app);
    fixture.dispose();
    useAppStore.setState({ layers: [] });
  });

  it("draws point and box prompts on the Cesium control map and cleans up", () => {
    maplibreSamGeoPlugin.activate(fixture.app);
    const panel = fixture.panelElements.get("samgeo-segmentation-panel");
    assert.ok(panel, "SamGeo panel should open on Cesium");

    const modeSelect = panel.querySelector<HTMLSelectElement>('[data-testid="samgeo-mode"]');
    assert.ok(modeSelect);

    // 1. Point prompt mode.
    modeSelect.value = "points";
    modeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

    const buttons = [...panel.querySelectorAll("button")];
    const fgButton = buttons.find((b) => b.textContent?.includes("Foreground point"));
    assert.ok(fgButton, "foreground point button should render");
    fgButton.click();

    assert.equal(fixture.canvas.style.cursor, "crosshair");
    fixture.controlMap.fire("click", { lngLat: { lng: -122.4, lat: 37.75 } });
    assert.equal(fixture.canvas.style.cursor, "");

    const pointSource = fixture.controlMap.getStyle().sources["samgeo-prompt-source"] as
      | { data?: FeatureCollection }
      | undefined;
    assert.ok(pointSource?.data);
    assert.equal(pointSource.data.features.length, 1);
    assert.equal(pointSource.data.features[0]!.geometry.type, "Point");
    assert.ok(fixture.controlMap.getLayer("samgeo-prompt-points"));

    // 2. Box prompt mode: preserve already-disabled dragRotate while restoring dragPan.
    modeSelect.value = "box";
    modeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

    fixture.controlMap.dragRotate.disable();
    assert.equal(fixture.controlMap.dragRotate.isEnabled(), false);
    assert.equal(fixture.controlMap.dragPan.isEnabled(), true);

    const drawBoxButton = [...panel.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Draw box"),
    );
    assert.ok(drawBoxButton, "draw box button should render");
    drawBoxButton.click();

    assert.equal(fixture.controlMap.dragPan.isEnabled(), false);
    assert.equal(fixture.screenSpaceCameraController.enableRotate, false);

    // Fire mousedown without preventDefault on originalEvent to verify guard.
    fixture.controlMap.fire("mousedown", {
      lngLat: { lng: -122.5, lat: 37.7 },
      originalEvent: { button: 0 },
    });
    fixture.controlMap.fire("mousemove", {
      lngLat: { lng: -122.3, lat: 37.8 },
    });
    fixture.controlMap.fire("mouseup", { lngLat: { lng: -122.3, lat: 37.8 } });

    // dragPan restored; dragRotate stays disabled because it was disabled before draw.
    assert.equal(fixture.controlMap.dragPan.isEnabled(), true);
    assert.equal(fixture.screenSpaceCameraController.enableRotate, true);
    assert.equal(fixture.controlMap.dragRotate.isEnabled(), false);

    const boxSource = fixture.controlMap.getStyle().sources["samgeo-prompt-source"] as
      | { data?: FeatureCollection }
      | undefined;
    assert.ok(boxSource?.data);
    assert.equal(boxSource.data.features.length, 1);
    assert.equal(boxSource.data.features[0]!.geometry.type, "Polygon");

    // 3. Deactivate removes the prompt overlay cleanly.
    maplibreSamGeoPlugin.deactivate?.(fixture.app);
    assert.equal(fixture.controlMap.getSource("samgeo-prompt-source"), undefined);
    assert.equal(fixture.controlMap.getLayer("samgeo-prompt-fill"), undefined);
    assert.equal(fixture.controlMap.getLayer("samgeo-prompt-line"), undefined);
    assert.equal(fixture.controlMap.getLayer("samgeo-prompt-points"), undefined);
  });

  it("rejects an antimeridian-crossing box drag on Cesium instead of creating a 358-degree box", () => {
    maplibreSamGeoPlugin.activate(fixture.app);
    const panel = fixture.panelElements.get("samgeo-segmentation-panel");
    assert.ok(panel);

    const modeSelect = panel.querySelector<HTMLSelectElement>('[data-testid="samgeo-mode"]');
    assert.ok(modeSelect);
    modeSelect.value = "box";
    modeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

    const drawBoxButton = [...panel.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Draw box"),
    );
    assert.ok(drawBoxButton);
    drawBoxButton.click();

    // Short drag from 179 deg E to 179 deg W across the antimeridian.
    fixture.controlMap.fire("mousedown", {
      lngLat: { lng: 179, lat: 10 },
      originalEvent: { button: 0 },
    });
    fixture.controlMap.fire("mousemove", {
      lngLat: { lng: -179, lat: 11 },
    });
    const duringSource = fixture.controlMap.getStyle().sources["samgeo-prompt-source"] as
      | { data?: FeatureCollection }
      | undefined;
    assert.equal(
      duringSource?.data?.features.length ?? 0,
      0,
      "antimeridian-crossing drag must not preview a global box",
    );

    fixture.controlMap.fire("mouseup", {
      lngLat: { lng: -179, lat: 11 },
    });

    const status = panel.querySelector('[data-testid="samgeo-status"]');
    assert.match(status?.textContent ?? "", /antimeridian/i);
    const afterSource = fixture.controlMap.getStyle().sources["samgeo-prompt-source"] as
      | { data?: FeatureCollection }
      | undefined;
    assert.equal(afterSource?.data?.features.length ?? 0, 0);
  });

  it("allows wide -100 to +100 box drags on 2D while still rejecting 170 to 190 on 2D", () => {
    const canvas2d = dom.document.createElement("canvas");
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sources = new Map<
      string,
      { data: FeatureCollection; setData: (d: FeatureCollection) => void }
    >();
    const layers = new Set<string>();
    const toggle = () => {
      let enabled = true;
      return {
        isEnabled: () => enabled,
        disable: () => {
          enabled = false;
        },
        enable: () => {
          enabled = true;
        },
      };
    };
    const fake2dMap = {
      getCanvas: () => canvas2d,
      dragPan: toggle(),
      boxZoom: toggle(),
      dragRotate: toggle(),
      on: (type: string, fn: (...args: unknown[]) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      once: (type: string, fn: (...args: unknown[]) => void) => {
        const wrap = (...args: unknown[]) => {
          listeners.get(type)?.delete(wrap);
          fn(...args);
        };
        const set = listeners.get(type) ?? new Set();
        set.add(wrap);
        listeners.set(type, set);
      },
      off: (type: string, fn: (...args: unknown[]) => void) => {
        listeners.get(type)?.delete(fn);
      },
      fire: (type: string, payload: unknown) => {
        for (const fn of [...(listeners.get(type) ?? [])]) fn(payload);
      },
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, def: { data: FeatureCollection }) => {
        const src = {
          data: def.data,
          setData: (next: FeatureCollection) => {
            src.data = next;
          },
        };
        sources.set(id, src);
      },
      removeSource: (id: string) => sources.delete(id),
      getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
      addLayer: (def: { id: string }) => layers.add(def.id),
      removeLayer: (id: string) => layers.delete(id),
    };

    const panels = new Map<string, GeoLibreRightPanelRegistration>();
    const panelElements = new Map<string, HTMLElement>();
    const cleanups = new Map<string, () => void>();
    const app2d = {
      getMap: () => fake2dMap,
      getMapboxMap: () => null,
      getArcgisControlMap: () => null,
      getCesiumScene: () => null,
      getCesiumControlMap: () => null,
      registerRightPanel: (registration: GeoLibreRightPanelRegistration) => {
        panels.set(registration.id, registration);
        return () => panels.delete(registration.id);
      },
      openRightPanel: (id: string) => {
        const container = dom.document.createElement("div");
        panelElements.set(id, container);
        const cleanup = panels.get(id)?.render(container);
        if (typeof cleanup === "function") cleanups.set(id, cleanup);
        return panels.has(id);
      },
      closeRightPanel: (id: string) => {
        cleanups.get(id)?.();
        cleanups.delete(id);
        panelElements.delete(id);
      },
    } as unknown as GeoLibreAppAPI;

    try {
      maplibreSamGeoPlugin.activate(app2d);
      const panel = panelElements.get("samgeo-segmentation-panel");
      assert.ok(panel);

      const modeSelect = panel.querySelector<HTMLSelectElement>('[data-testid="samgeo-mode"]');
      assert.ok(modeSelect);
      modeSelect.value = "box";
      modeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

      const clickDrawBox = () => {
        const btn = [...panel.querySelectorAll("button")].find((b) =>
          b.textContent?.includes("Draw box"),
        );
        assert.ok(btn);
        btn.click();
      };

      // 1. Valid wide 2D drag from -100 to +100 (200-degree span across the prime meridian) must succeed.
      clickDrawBox();
      fake2dMap.fire("mousedown", { lngLat: { lng: -100, lat: 10 }, originalEvent: { button: 0 } });
      fake2dMap.fire("mousemove", { lngLat: { lng: 100, lat: 20 } });
      fake2dMap.fire("mouseup", { lngLat: { lng: 100, lat: 20 } });

      const wideData = sources.get("samgeo-prompt-source")?.data;
      assert.equal(wideData?.features.length, 1, "wide -100..+100 2D drag must produce a box");
      assert.equal(wideData?.features[0]?.geometry.type, "Polygon");
      const wideRing = (wideData?.features[0]?.geometry as GeoJSON.Polygon).coordinates[0];
      const wideLngs = wideRing.map((c) => c[0]);
      const wideLats = wideRing.map((c) => c[1]);
      assert.deepEqual(
        [
          Math.min(...wideLngs),
          Math.min(...wideLats),
          Math.max(...wideLngs),
          Math.max(...wideLats),
        ],
        [-100, 10, 100, 20],
      );

      // 2. Unwrapped 2D drag from 170 to 190 crosses 180 deg and must still be rejected.
      clickDrawBox();
      fake2dMap.fire("mousedown", { lngLat: { lng: 170, lat: 10 }, originalEvent: { button: 0 } });
      fake2dMap.fire("mousemove", { lngLat: { lng: 190, lat: 20 } });
      fake2dMap.fire("mouseup", { lngLat: { lng: 190, lat: 20 } });

      const status = panel.querySelector('[data-testid="samgeo-status"]');
      assert.match(status?.textContent ?? "", /antimeridian/i);
      assert.equal(sources.get("samgeo-prompt-source")?.data.features.length ?? 0, 0);
    } finally {
      maplibreSamGeoPlugin.deactivate?.(app2d);
    }
  });
});

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { Event as CesiumEvent } from "@cesium/core";
import { DRAPE_AS_VECTOR_TILES, useAppStore } from "@geolibre/core";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { GeoAgentControl } from "maplibre-gl-geoagent";
import { CesiumControlHost } from "../packages/map/src/cesium-control-host";
import { isDrapedLayer } from "../packages/map/src/cesium-drape";
import { planPointRendering } from "../packages/map/src/cesium-points";
import { controlLayerMirrors } from "../packages/map/src/shadow-style";
import {
  createGeoAgentStoreLayer,
  geoAgentStoreLayerId,
  syncGeoAgentOverlaysToStore,
  unwireGeoAgentStoreSync,
  type GeoAgentOverlayRecord,
} from "../packages/plugins/src/plugins/geoagent-layer-sync";
import {
  CesiumGeoAgentMarker,
  CesiumGeoAgentPopup,
  geoAgentMapEngine,
} from "../packages/plugins/src/plugins/geoagent-map-engine";
import { projectValue } from "../packages/plugins/src/plugins/earth-engine-auth";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

// maplibre-geoagent.ts reads window.location.search + sessionStorage/localStorage
// at module evaluation time via earth-engine-auth.projectValue. Provide minimal
// browser shims before loading it in Node.
const globals = globalThis as unknown as Record<string, unknown>;
if (!globals.window) {
  globals.window = { location: { search: "" } };
}
if (!globals.sessionStorage) {
  globals.sessionStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
}
if (!globals.localStorage) {
  globals.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
}

const { getGeoAgentOptions, patchGeoAgentToolRunner } = await import(
  "../packages/plugins/src/plugins/maplibre-geoagent"
);

const RADIANS = Math.PI / 180;

function createCesiumGeoAgentFixture() {
  const width = 800;
  const height = 600;
  const { document, window } = parseHTML(
    "<html><body><div id='cesium-parent'></div></body></html>"
  );
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const previousHTMLElement = globalThis.HTMLElement;
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
  });

  const parent = document.getElementById("cesium-parent")!;
  Object.defineProperty(parent, "clientWidth", {
    value: width,
    configurable: true,
  });
  Object.defineProperty(parent, "clientHeight", {
    value: height,
    configurable: true,
  });

  const canvas = document.createElement("canvas");
  Object.defineProperty(canvas, "clientWidth", {
    value: width,
    configurable: true,
  });
  Object.defineProperty(canvas, "clientHeight", {
    value: height,
    configurable: true,
  });
  parent.appendChild(canvas);

  const postRender = new CesiumEvent();
  const moveStart = new CesiumEvent();
  const changed = new CesiumEvent();
  const moveEnd = new CesiumEvent();

  const projection = {
    project: (
      lng: number,
      lat: number
    ): { x: number; y: number } | undefined => ({
      x: 400 + lng * 10,
      y: 300 - lat * 10,
    }),
    behindHorizon: false,
  };

  let renderRequests = 0;

  const viewer = {
    canvas,
    scene: {
      canvas,
      postRender,
      mode: 3,
      globe: {
        getHeight: () => 0,
      },
      requestRender: () => {
        renderRequests += 1;
      },
    },
    camera: {
      heading: 0,
      pitch: -Math.PI / 2,
      positionWC: { x: 0, y: 0, z: 10_000_000 },
      moveStart,
      changed,
      moveEnd,
    },
    isDestroyed: () => false,
  };

  class FakeCartesian3 {
    constructor(
      public x = 0,
      public y = 0,
      public z = 0,
      public lng = 0,
      public lat = 0
    ) {}
    static fromDegrees(lng: number, lat: number) {
      return new FakeCartesian3(lng, lat, 1, lng, lat);
    }
    static subtract(
      a: FakeCartesian3,
      b: FakeCartesian3,
      result: FakeCartesian3 = new FakeCartesian3()
    ) {
      result.x = a.x - b.x;
      result.y = a.y - b.y;
      result.z = a.z - b.z;
      return result;
    }
    static dot() {
      return projection.behindHorizon ? -1 : 1;
    }
  }

  const Cesium = {
    SceneMode: { SCENE3D: 3, SCENE2D: 2 },
    Math: { toDegrees: (radians: number) => radians / RADIANS },
    Cartographic: { fromDegrees: (lng: number, lat: number) => ({ lng, lat }) },
    Cartesian3: FakeCartesian3,
    SceneTransforms: {
      worldToWindowCoordinates: (_scene: unknown, world: FakeCartesian3) =>
        projection.project(world.lng, world.lat),
    },
  };

  const host = new CesiumControlHost(viewer as never, parent, Cesium as never);
  const facade = host.getControlMap();

  const sceneHandle = {
    Cesium,
    scene: viewer.scene,
    camera: viewer.camera,
    canvas,
    requestRender: () => {
      renderRequests += 1;
    },
  } as unknown as CesiumSceneHandle;

  const app = {
    getMap: () => null,
    getMapboxMap: () => null,
    getMapboxGl: () => null,
    getArcgisControlMap: () => null,
    getCesiumControlMap: () => facade,
    getCesiumScene: () => sceneHandle,
    getMapRenderer: () => "cesium" as const,
  } as unknown as GeoLibreAppAPI;

  const cleanup = () => {
    host.destroy();
    Object.assign(globalThis, {
      document: previousDocument,
      window: previousWindow,
      HTMLElement: previousHTMLElement,
    });
  };

  return {
    document,
    window,
    parent,
    canvas,
    host,
    facade,
    sceneHandle,
    app,
    postRender,
    projection,
    getRenderRequests: () => renderRequests,
    cleanup,
  };
}

describe("geoAgentMapEngine and options on Cesium (#3746)", () => {
  let fixture: ReturnType<typeof createCesiumGeoAgentFixture>;

  beforeEach(() => {
    fixture = createCesiumGeoAgentFixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it("returns a Cesium-backed MapLibre descriptor with custom Marker and Popup", () => {
    const engine = geoAgentMapEngine(fixture.app);
    assert.ok(engine, "expected a Cesium engine descriptor");
    assert.equal(engine.kind, "maplibre");
    assert.equal(typeof engine.namespace.Marker, "function");
    assert.equal(typeof engine.namespace.Popup, "function");
    assert.equal(typeof engine.namespace.LngLatBounds, "function");

    const options = getGeoAgentOptions(fixture.app);
    assert.equal(options.mapEngine?.kind, "maplibre");
    assert.ok(options.customSystemPrompt?.includes("Cesium globe"));
    assert.ok(options.customSystemPrompt?.includes("setSky"));
  });

  it("resolves Cesium descriptor without getMapRenderer when no 2D style map exists", () => {
    const engine = geoAgentMapEngine({
      getMap: () => null,
      getMapboxMap: () => null,
      getMapboxGl: () => null,
      getCesiumScene: () => fixture.sceneHandle,
      getCesiumControlMap: () => fixture.facade,
    } as unknown as GeoLibreAppAPI);
    assert.equal(engine?.kind, "maplibre");
  });

  it("lets a maplibre renderer overrule a stale Cesium scene handle during a swap", () => {
    const app = {
      getMapRenderer: () => "maplibre" as const,
      getMapboxGl: () => null,
      getCesiumScene: () => fixture.sceneHandle,
      getCesiumControlMap: () => fixture.facade,
    } as unknown as GeoLibreAppAPI;

    assert.equal(geoAgentMapEngine(app), undefined);
    assert.equal(getGeoAgentOptions(app).customSystemPrompt, undefined);
  });
});

describe("CesiumGeoAgentMarker and CesiumGeoAgentPopup lifecycle (#3746)", () => {
  let fixture: ReturnType<typeof createCesiumGeoAgentFixture>;

  beforeEach(() => {
    fixture = createCesiumGeoAgentFixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it("mounts a colored pin via createCesiumDomMarker, toggles its popup on click, and cleans up on remove", () => {
    const engine = geoAgentMapEngine(fixture.app)!;
    const marker = new engine.namespace.Marker({ color: "#e11d48" })
      .setLngLat([-10, 5])
      .addTo(fixture.facade);

    const el = marker.getElement();
    assert.equal(el.parentElement, fixture.parent);
    assert.equal(el.style.backgroundColor, "#e11d48");
    assert.equal(el.style.pointerEvents, "auto");
    assert.equal(el.style.cursor, "pointer");
    // (-10, 5) projects to (300, 250).
    assert.equal(el.style.left, "300px");
    assert.equal(el.style.top, "250px");
    assert.ok(fixture.getRenderRequests() >= 1);

    // Attach a popup and click the marker to open it.
    const popup = new engine.namespace.Popup().setText(
      "Golden Gate"
    ) as unknown as CesiumGeoAgentPopup;
    marker.setPopup(popup);
    assert.equal(popup.isOpen(), false);

    el.dispatchEvent(new fixture.window.Event("click", { bubbles: true }));
    assert.equal(popup.isOpen(), true);
    const popupEl = fixture.parent.querySelector(".maplibregl-popup");
    assert.ok(popupEl, "popup should mount in the canvas container");
    assert.ok(popupEl.textContent?.includes("Golden Gate"));

    // Moving the marker repositions both the pin and the open popup.
    marker.setLngLat([10, -5]);
    assert.equal(el.style.left, "500px");
    assert.equal(el.style.top, "350px");

    // Behind horizon hides the marker on postRender.
    fixture.projection.behindHorizon = true;
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "none");

    fixture.projection.behindHorizon = false;
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "");

    // Second click closes the popup.
    el.dispatchEvent(new fixture.window.Event("click", { bubbles: true }));
    assert.equal(popup.isOpen(), false);

    // Re-open, then remove the marker: both marker DOM and popup must tear down.
    el.dispatchEvent(new fixture.window.Event("click", { bubbles: true }));
    assert.equal(popup.isOpen(), true);

    marker.remove();
    assert.equal(el.parentElement, null);
    assert.equal(popup.isOpen(), false);
    assert.equal(fixture.parent.querySelector(".maplibregl-popup"), null);
  });

  it("supports standalone CesiumGeoAgentPopup setText, setHTML, setLngLat, addTo, isOpen, remove", () => {
    const popup = new CesiumGeoAgentPopup(
      { closeButton: true, offset: 12 },
      () => fixture.facade
    );

    assert.equal(popup.isOpen(), false);
    popup
      .setLngLat({ lon: 2, lat: 3 })
      .setHTML("<strong>Peak</strong>")
      .addTo(fixture.facade);
    assert.equal(popup.isOpen(), true);

    const strong = fixture.parent.querySelector(".maplibregl-popup strong");
    assert.equal(strong?.textContent, "Peak");

    popup.setText("Plain text");
    assert.equal(
      fixture.parent.querySelector(".maplibregl-popup strong"),
      null
    );
    assert.ok(
      fixture.parent
        .querySelector(".maplibregl-popup")
        ?.textContent?.includes("Plain text")
    );

    popup.remove();
    assert.equal(popup.isOpen(), false);
    assert.equal(fixture.parent.querySelector(".maplibregl-popup"), null);
  });

  it("supports CesiumGeoAgentMarker constructed directly with explicit scene and map getters", () => {
    const marker = new CesiumGeoAgentMarker(
      { color: "#0ea5e9" },
      () => fixture.sceneHandle,
      () => fixture.facade
    );
    marker.setLngLat({ lng: 0, lat: 0 }).addTo(fixture.facade);
    assert.equal(marker.getElement().dataset.color, "#0ea5e9");
    assert.equal(marker.getElement().tagName, "BUTTON");
    assert.equal((marker.getElement() as HTMLButtonElement).type, "button");
    assert.ok(marker.getElement().getAttribute("aria-label"));
    assert.equal(marker.getElement().style.left, "400px");
    assert.equal(marker.getElement().style.top, "300px");
    marker.remove();
    assert.equal(marker.getElement().parentElement, null);

    // Caller-supplied marker element is preserved as-is.
    const custom = fixture.document.createElement("div");
    const customMarker = new CesiumGeoAgentMarker(
      { element: custom },
      () => fixture.sceneHandle,
      () => fixture.facade
    );
    assert.equal(customMarker.getElement(), custom);
  });

  it("handles SecurityError when reading sessionStorage or localStorage globals in projectValue", () => {
    const prevSessionDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "sessionStorage"
    );
    const prevLocalDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage"
    );
    try {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError: sessionStorage denied");
        },
      });
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          return {
            getItem: (key: string) =>
              key === "test.ee_project_id" ? "local-project" : null,
          };
        },
      });
      assert.equal(projectValue("", "test"), "local-project");

      // Both getters throwing falls back cleanly to "".
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError: localStorage denied");
        },
      });
      assert.equal(projectValue("", "test"), "");
      assert.equal(projectValue("env-project", "test"), "env-project");
    } finally {
      if (prevSessionDesc) {
        Object.defineProperty(globalThis, "sessionStorage", prevSessionDesc);
      }
      if (prevLocalDesc) {
        Object.defineProperty(globalThis, "localStorage", prevLocalDesc);
      }
    }
  });
});

describe("geoagent-layer-sync Cesium conversions (#3746)", () => {
  let fixture: ReturnType<typeof createCesiumGeoAgentFixture>;

  beforeEach(() => {
    useAppStore.setState({ layers: [], selectedLayerId: null });
    fixture = createCesiumGeoAgentFixture();
  });

  afterEach(() => {
    unwireGeoAgentStoreSync();
    fixture.cleanup();
    useAppStore.setState({ layers: [], selectedLayerId: null });
  });

  it("reads URL-fetched GeoJSON FeatureCollection from map.getSource(id).serialize().data", () => {
    const fetched: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-122.4, 37.8] },
          properties: { name: "San Francisco" },
        },
      ],
    };
    fixture.facade.addSource("cities-source", {
      type: "geojson",
      data: fetched,
    });

    const overlay: GeoAgentOverlayRecord = {
      kind: "geojson",
      name: "Cities",
      url: "https://example.com/cities.geojson",
      sourceIds: ["cities-source"],
      layerIds: ["cities-circle"],
      style: { color: "#ff5500" },
    };

    const overlays = new Map([[overlay.name, overlay]]);
    syncGeoAgentOverlaysToStore(overlays, fixture.facade);

    const first = useAppStore.getState().layers[0];
    assert.ok(first);
    assert.equal(first.type, "geojson");
    assert.deepEqual(first.geojson, fetched);

    // A second sync with unchanged source data must not replace layer.geojson
    // despite shadow-style serialize() returning a structuredClone.
    syncGeoAgentOverlaysToStore(overlays, fixture.facade);
    const second = useAppStore.getState().layers[0];
    assert.equal(second.geojson, first.geojson);
  });

  it("converts native image sources into store type='image' layers for CesiumLayerSync", () => {
    const coordinates: [
      [number, number],
      [number, number],
      [number, number],
      [number, number]
    ] = [
      [-80.425, 46.437],
      [-71.516, 46.437],
      [-71.516, 37.936],
      [-80.425, 37.936],
    ];
    fixture.facade.addSource("radar-source", {
      type: "image",
      url: "https://example.com/radar.png",
      coordinates,
    });

    const layer = createGeoAgentStoreLayer(
      {
        kind: "native",
        name: "Radar",
        sourceIds: ["radar-source"],
        layerIds: ["radar"],
        layerSpecs: [
          {
            layer: {
              id: "radar",
              type: "raster",
              source: "radar-source",
              paint: { "raster-opacity": 0.75 },
            },
          },
        ],
      },
      fixture.facade
    );

    assert.equal(layer.type, "image");
    assert.equal(layer.opacity, 0.75);
    assert.deepEqual(layer.source, {
      type: "image",
      sourceId: "radar-source",
      url: "https://example.com/radar.png",
      coordinates,
    });
    assert.equal(layer.metadata.customLayerType, "raster");
    assert.equal(layer.metadata.renderViaControlOverlay, undefined);
  });

  it("converts native clustered GeoJSON sources into store type='geojson' with pointRenderer='cluster'", () => {
    const quakes: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-122, 37] },
          properties: { mag: 4.1 },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-121, 38] },
          properties: { mag: 3.5 },
        },
      ],
    };
    fixture.facade.addSource("quakes-source", {
      type: "geojson",
      data: quakes,
      cluster: true,
      clusterRadius: 60,
      clusterMaxZoom: 12,
    });

    const layer = createGeoAgentStoreLayer(
      {
        kind: "native",
        name: "Earthquakes",
        sourceIds: ["quakes-source"],
        layerIds: [
          "quakes-clusters",
          "quakes-cluster-count",
          "quakes-unclustered",
        ],
        layerSpecs: [
          {
            layer: {
              id: "quakes-clusters",
              type: "circle",
              source: "quakes-source",
            },
          },
          {
            layer: {
              id: "quakes-unclustered",
              type: "circle",
              source: "quakes-source",
              paint: { "circle-color": "#11b4da", "circle-radius": 8 },
            },
          },
        ],
      },
      fixture.facade
    );

    assert.equal(layer.type, "geojson");
    assert.deepEqual(layer.geojson, quakes);
    assert.equal(layer.style.pointRenderer, "cluster");
    assert.equal(layer.style.clusterRadius, 60);
    assert.equal(layer.style.clusterMaxZoom, 12);
    assert.equal(layer.style.fillColor, "#11b4da");
    assert.equal(layer.style.circleRadius, 8);
    assert.equal(planPointRendering(layer).cluster, true);
  });

  it("marks non-clustered GeoJSON native layers (choropleth) with renderViaControlOverlay=true", () => {
    const states: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-100, 35],
                [-95, 35],
                [-95, 40],
                [-100, 40],
                [-100, 35],
              ],
            ],
          },
          properties: { pop: 500000 },
        },
      ],
    };
    fixture.facade.addSource("states-source", {
      type: "geojson",
      data: states,
    });

    const layer = createGeoAgentStoreLayer(
      {
        kind: "native",
        name: "State Population",
        sourceIds: ["states-source"],
        layerIds: ["state-population", "state-population-outline"],
        layerSpecs: [
          {
            layer: {
              id: "state-population",
              type: "fill",
              source: "states-source",
              paint: {
                "fill-color": [
                  "interpolate",
                  ["linear"],
                  ["get", "pop"],
                  0,
                  "#fff",
                  1e6,
                  "#b91c1c",
                ],
                "fill-opacity": 0.7,
              },
            },
          },
        ],
      },
      fixture.facade
    );

    assert.equal(layer.opacity, 0.7);
    assert.equal(layer.metadata.renderViaControlOverlay, true);
    assert.equal(layer.metadata.customLayerType, "fill");
    // controlLayerMirrors must skip this row so CesiumControlHost draws its
    // shadow-style choropleth graphics while the Layers panel still lists it.
    assert.deepEqual(
      controlLayerMirrors([layer], "state-population", "states-source"),
      []
    );
  });

  it("converts vector-tile native layers (add_3d_buildings) into draped vector-tiles store rows", () => {
    fixture.facade.addSource("buildings-source", {
      type: "vector",
      url: "https://tiles.openfreemap.org/planet",
    });

    const layer = createGeoAgentStoreLayer(
      {
        kind: "native",
        name: "3d-buildings",
        sourceIds: ["buildings-source"],
        layerIds: ["3d-buildings"],
        layerSpecs: [
          {
            layer: {
              id: "3d-buildings",
              type: "fill-extrusion",
              source: "buildings-source",
              "source-layer": "building",
              paint: {
                "fill-extrusion-color": "#aaaaaa",
                "fill-extrusion-opacity": 0.65,
              },
            },
          },
        ],
      },
      fixture.facade
    );

    assert.equal(layer.type, "vector-tiles");
    assert.equal(layer.opacity, 0.65);
    assert.equal(layer.metadata[DRAPE_AS_VECTOR_TILES], true);
    assert.equal(layer.metadata.customLayerType, "fill-extrusion");
    assert.equal(layer.source.type, "vector");
    assert.equal(layer.source.url, "https://tiles.openfreemap.org/planet");
    assert.equal(layer.source.sourceLayer, "building");
    assert.equal(layer.style.fillColor, "#aaaaaa");
    assert.equal(isDrapedLayer(layer), true);
  });
});

describe("patchGeoAgentToolRunner visibility and opacity propagation (#3746)", () => {
  let fixture: ReturnType<typeof createCesiumGeoAgentFixture>;

  beforeEach(() => {
    useAppStore.setState({ layers: [], selectedLayerId: null });
    fixture = createCesiumGeoAgentFixture();
  });

  afterEach(() => {
    unwireGeoAgentStoreSync();
    fixture.cleanup();
    useAppStore.setState({ layers: [], selectedLayerId: null });
  });

  it("propagates set_layer_visibility and set_layer_opacity to mirrored store layers", async () => {
    fixture.facade.addSource("ndvi-source", {
      type: "raster",
      tiles: ["https://earthengine.googleapis.com/tiles/{z}/{x}/{y}"],
    });
    fixture.facade.addLayer({
      id: "ndvi-layer",
      type: "raster",
      source: "ndvi-source",
    });
    fixture.facade.addSource("rivers-source", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    fixture.facade.addLayer({
      id: "rivers-line",
      type: "line",
      source: "rivers-source",
    });

    const overlays = new Map<string, GeoAgentOverlayRecord>([
      [
        "NDVI",
        {
          kind: "gee",
          name: "NDVI",
          sourceIds: ["ndvi-source"],
          layerIds: ["ndvi-layer"],
          url: "https://earthengine.googleapis.com/tiles/{z}/{x}/{y}",
          attribution: "Google Earth Engine",
        },
      ],
      [
        "Rivers",
        {
          kind: "geojson",
          name: "Rivers",
          sourceIds: ["rivers-source"],
          layerIds: ["rivers-line"],
          data: { type: "FeatureCollection", features: [] },
        },
      ],
    ]);

    const tools = {
      map: fixture.facade,
      overlays,
      runCommand: async (command: string, args?: unknown) => {
        const input = (args ?? {}) as Record<string, unknown>;
        if (command === "set_layer_visibility") {
          const name = String(input.name ?? "");
          if (name === "Missing") throw new Error("Layer not found: Missing");
          return `Layer ${name} visibility updated.`;
        }
        if (command === "set_layer_opacity") {
          const name = String(input.name ?? "");
          if (name === "Missing") throw new Error("Layer not found: Missing");
          return `Layer ${name} opacity updated.`;
        }
        return "ok";
      },
    };

    patchGeoAgentToolRunner({ tools } as unknown as GeoAgentControl);

    // Initial sync registers both store layers.
    assert.equal(useAppStore.getState().layers.length, 2);
    const ndviId = geoAgentStoreLayerId("NDVI");
    const riversId = geoAgentStoreLayerId("Rivers");

    // Toggle visibility by overlay name.
    await tools.runCommand("set_layer_visibility", {
      name: "NDVI",
      visible: false,
    });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === ndviId)?.visible,
      false
    );

    // Update opacity by overlay name (including clamping).
    await tools.runCommand("set_layer_opacity", {
      name: "NDVI",
      opacity: 0.35,
    });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === ndviId)?.opacity,
      0.35
    );

    // Toggle visibility and opacity by native layer id on a GeoJSON overlay.
    await tools.runCommand("set_layer_visibility", {
      name: "rivers-line",
      visible: false,
    });
    await tools.runCommand("set_layer_opacity", {
      name: "rivers-line",
      opacity: 0.6,
    });
    const rivers = useAppStore.getState().layers.find((l) => l.id === riversId);
    assert.equal(rivers?.visible, false);
    assert.equal(rivers?.opacity, 0.6);

    // Failed command leaves existing layers untouched.
    await assert.rejects(
      () =>
        tools.runCommand("set_layer_visibility", {
          name: "Missing",
          visible: true,
        }),
      /Layer not found/
    );
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === ndviId)?.visible,
      false
    );
  });
});

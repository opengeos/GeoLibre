import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import * as maplibregl from "maplibre-gl";
import { Event as CesiumEvent } from "@cesium/core";
import { DEFAULT_LAYER_STYLE, useAppStore } from "@geolibre/core";
import { CesiumControlHost } from "../packages/map/src/cesium-control-host";
import { createAnnotationMarker } from "../packages/plugins/src/plugins/annotation-marker";
import {
  ANNOTATIONS_SOURCE_KIND,
  arrowFeatures,
  maplibreAnnotationsPlugin,
  pinFeature,
} from "../packages/plugins/src/plugins/maplibre-annotations";
import {
  DIMENSIONS_SOURCE_KIND,
  buildAngularDimensionFeatures,
  buildLinearDimensionFeatures,
  maplibreDimensionsPlugin,
} from "../packages/plugins/src/plugins/maplibre-dimensions";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

const RADIANS = Math.PI / 180;

interface FakeProjection {
  projectLngLat: (lng: number, lat: number) => { x: number; y: number } | undefined;
  unprojectPoint: (x: number, y: number) => { lng: number; lat: number } | undefined;
}

/**
 * Build a CesiumControlHost backed by a controllable linear projection so
 * plugin interactions, render frames, and horizon-occluded projections can be
 * exercised end to end through the real CesiumMapFacade.
 */
function createCesiumFacadeFixture(
  options: {
    width?: number;
    height?: number;
    projection?: Partial<FakeProjection>;
  } = {},
) {
  const width = options.width ?? 800;
  const height = options.height ?? 600;
  const { document, window } = parseHTML(
    "<html><body><div id='cesium-parent'></div></body></html>",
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
  parent.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;

  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  parent.appendChild(canvas);

  // Default simple equirectangular screen mapping around (0, 0) -> (400, 300), 100 px/deg.
  const state: FakeProjection = {
    projectLngLat:
      options.projection?.projectLngLat ??
      ((lng, lat) => ({
        x: 400 + lng * 100,
        y: 300 - lat * 100,
      })),
    unprojectPoint:
      options.projection?.unprojectPoint ??
      ((x, y) => ({
        lng: (x - 400) / 100,
        lat: (300 - y) / 100,
      })),
  };

  const postRender = new CesiumEvent();
  const moveStart = new CesiumEvent();
  const changed = new CesiumEvent();
  const moveEnd = new CesiumEvent();

  const ellipsoid = {
    cartesianToCartographic: (position: { lng: number; lat: number }) => ({
      longitude: position.lng * RADIANS,
      latitude: position.lat * RADIANS,
    }),
  };

  const viewer = {
    canvas,
    scene: {
      canvas,
      postRender,
      mode: 3,
      screenSpaceCameraController: {
        enableRotate: true,
        enableTranslate: true,
        enableTilt: true,
        enableZoom: true,
        enableLook: true,
      },
      globe: {
        ellipsoid,
        getHeight: () => 0,
        pick: (ray: { point: { x: number; y: number } }) =>
          state.unprojectPoint(ray.point.x, ray.point.y),
      },
    },
    camera: {
      heading: 0,
      pitch: -Math.PI / 2,
      moveStart,
      changed,
      moveEnd,
      getPickRay: (point: { x: number; y: number }) => ({ point }),
      pickEllipsoid: () => undefined,
      computeViewRectangle: () => ({
        west: -10 * RADIANS,
        south: -10 * RADIANS,
        east: 10 * RADIANS,
        north: 10 * RADIANS,
      }),
    },
    isDestroyed: () => false,
  };

  const Cesium = {
    SceneMode: { SCENE3D: 3, SCENE2D: 2 },
    Math: { toDegrees: (radians: number) => radians / RADIANS },
    Cartographic: { fromDegrees: (lng: number, lat: number) => ({ lng, lat }) },
    Cartesian3: {
      fromDegrees: (lng: number, lat: number, h = 0) => ({
        lng,
        lat,
        height: h,
      }),
    },
    Ellipsoid: { WGS84: ellipsoid },
    SceneTransforms: {
      worldToWindowCoordinates: (_scene: unknown, world: { lng: number; lat: number }) =>
        state.projectLngLat(world.lng, world.lat),
    },
  };

  const host = new CesiumControlHost(viewer as never, parent, Cesium as never);
  const facade = host.getControlMap();

  const app = {
    getMap: () => null,
    getMapboxMap: () => null,
    getArcgisControlMap: () => null,
    getCesiumControlMap: () => facade,
    addMapControl: (control: maplibregl.IControl, position?: maplibregl.ControlPosition) =>
      host.addControl(control, position),
    removeMapControl: (control: maplibregl.IControl) => host.removeControl(control),
  } as unknown as GeoLibreAppAPI;

  const firePointer = (
    type: "click" | "mousemove" | "mousedown" | "mouseup",
    x: number,
    y: number,
  ) => {
    const event = new window.Event(type);
    Object.assign(event, { clientX: x, clientY: y, button: 0 });
    canvas.dispatchEvent(event);
  };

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
    app,
    state,
    postRender,
    changed,
    firePointer,
    cleanup,
  };
}

describe("ProjectedMarker on Cesium control facade (#3741)", () => {
  let fixture: ReturnType<typeof createCesiumFacadeFixture>;

  beforeEach(() => {
    useAppStore.setState({
      layers: [],
      selectedLayerId: null,
      mapView: { center: [0, 0], zoom: 8, bearing: 0, pitch: 0 },
    } as never);
    fixture = createCesiumFacadeFixture();
  });

  afterEach(() => {
    fixture.cleanup();
    useAppStore.setState({ layers: [], selectedLayerId: null });
  });

  it("updates marker transform on render frames and detaches on remove", () => {
    let projected = { x: 120, y: 240 };
    fixture.state.projectLngLat = () => projected;

    const el = fixture.document.createElement("div");
    const marker = createAnnotationMarker(fixture.facade, {
      element: el,
      anchor: "bottom",
    });
    marker.setLngLat([1, 2]);

    assert.equal(el.style.display, "");
    assert.equal(el.style.transform, "translate(-50%, -100%) translate(120px, 240px)");

    // Simulate camera orbiting via Cesium scene.postRender -> facade "render".
    projected = { x: 310, y: 185 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.transform, "translate(-50%, -100%) translate(310px, 185px)");

    // Removing the marker detaches the render listener and removes the DOM node.
    marker.remove();
    assert.equal(el.parentElement, null);
    projected = { x: 500, y: 500 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.transform, "translate(-50%, -100%) translate(310px, 185px)");
  });

  it("hides when project() returns off-screen (-1e6), non-finite, or out-of-bounds and restores in view", () => {
    let projected: { x: number; y: number } | undefined = { x: 200, y: 150 };
    fixture.state.projectLngLat = () => projected;

    const el = fixture.document.createElement("div");
    const marker = createAnnotationMarker(fixture.facade, {
      element: el,
      anchor: "center",
    });
    marker.setLngLat([0, 0]);
    assert.equal(el.style.display, "");

    // Behind horizon / scene cannot place (CesiumMapFacade returns -1e6, -1e6).
    projected = undefined;
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "none");

    // Back in view restores display.
    projected = { x: 250, y: 200 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "");
    assert.equal(el.style.transform, "translate(-50%, -50%) translate(250px, 200px)");

    // Non-finite projection hides marker.
    projected = { x: Number.NaN, y: 100 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "none");

    // Out of canvas bounds (> clientWidth or < 0) hides marker.
    projected = { x: 950, y: 200 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "none");

    projected = { x: -10, y: 200 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "none");

    // Returning inside [0, clientWidth] x [0, clientHeight] restores visibility.
    projected = { x: 400, y: 300 };
    fixture.postRender.raiseEvent();
    assert.equal(el.style.display, "");

    marker.remove();
  });
});

describe("maplibreAnnotationsPlugin on Cesium control facade (#3741)", () => {
  let fixture: ReturnType<typeof createCesiumFacadeFixture>;

  beforeEach(() => {
    useAppStore.setState({
      layers: [],
      selectedLayerId: null,
      mapView: { center: [0, 0], zoom: 8, bearing: 0, pitch: 0 },
    } as never);
    fixture = createCesiumFacadeFixture();
  });

  afterEach(() => {
    maplibreAnnotationsPlugin.deactivate(fixture.app);
    fixture.cleanup();
    useAppStore.setState({ layers: [], selectedLayerId: null });
  });

  it("activates on Cesium control facade, tracks pin popup on render, and hides it off-screen", () => {
    let pinProjected: { x: number; y: number } | undefined = { x: 400, y: 300 };
    fixture.state.projectLngLat = () => pinProjected;

    // Seed an annotation layer with a pin marker before activation.
    const pin = pinFeature(new maplibregl.LngLat(0, 0), "Summit", "Peak description", "#ef4444");
    useAppStore.getState().addLayer({
      id: "annotations-1",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: { type: "FeatureCollection", features: [pin] },
    });

    const activated = maplibreAnnotationsPlugin.activate(fixture.app);
    assert.notEqual(activated, false);

    // Pin DOM marker should mount in the Cesium container.
    const pinEl = fixture.parent.querySelector<HTMLElement>(".geolibre-pin-marker");
    assert.ok(pinEl, "pin marker must render on Cesium control facade");
    assert.equal(pinEl.style.display, "flex");

    // Clicking the pin opens its popup card.
    pinEl.click();
    const popup = fixture.parent.querySelector<HTMLElement>(".geolibre-element-popup-card");
    assert.ok(popup, "element popup card must open on click");
    assert.equal(popup.style.display, "");
    assert.equal(popup.style.left, "300px");
    assert.equal(popup.style.top, "312px");

    // Moving camera on a render frame repositions the popup smoothly.
    pinProjected = { x: 450, y: 260 };
    fixture.postRender.raiseEvent();
    assert.equal(popup.style.display, "");
    assert.equal(popup.style.left, "350px");
    assert.equal(popup.style.top, "272px");

    // Behind the globe horizon (project -> -1e6): popup hides instead of clamping to (10, 10).
    pinProjected = undefined;
    fixture.postRender.raiseEvent();
    assert.equal(popup.style.display, "none");
    assert.notEqual(popup.style.left, "10px");

    // Out of canvas bounds: stays hidden.
    pinProjected = { x: -40, y: 200 };
    fixture.postRender.raiseEvent();
    assert.equal(popup.style.display, "none");

    // Back in view: popup becomes visible at the new position.
    pinProjected = { x: 500, y: 200 };
    fixture.postRender.raiseEvent();
    assert.equal(popup.style.display, "");
    assert.equal(popup.style.left, "400px");
    assert.equal(popup.style.top, "212px");

    // Closing the popup detaches it and stops tracking render frames.
    const closeBtn = popup.querySelector<HTMLButtonElement>("button");
    assert.ok(closeBtn);
    closeBtn.click();
    assert.equal(fixture.parent.querySelector(".geolibre-element-popup-card"), null);
    assert.equal(fixture.facade.listens("render"), true, "pin marker still listens while mounted");
  });

  it("caches popup viewport size across render/move frames and refreshes on resize", () => {
    let pinProjected: { x: number; y: number } = { x: 400, y: 300 };
    fixture.state.projectLngLat = () => pinProjected;

    const canvasContainer = fixture.facade.getCanvasContainer();
    let rectCalls = 0;
    let viewportWidth = 800;
    let viewportHeight = 600;
    Object.defineProperty(canvasContainer, "clientWidth", {
      configurable: true,
      get: () => 0,
    });
    Object.defineProperty(canvasContainer, "clientHeight", {
      configurable: true,
      get: () => 0,
    });
    canvasContainer.getBoundingClientRect = () => {
      rectCalls += 1;
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: viewportWidth,
        bottom: viewportHeight,
        width: viewportWidth,
        height: viewportHeight,
        toJSON: () => ({}),
      } as DOMRect;
    };

    const pin = pinFeature(new maplibregl.LngLat(0, 0), "Cached", "No reflow", "#ef4444");
    useAppStore.getState().addLayer({
      id: "annotations-cache",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: { type: "FeatureCollection", features: [pin] },
    });

    maplibreAnnotationsPlugin.activate(fixture.app);
    const pinEl = fixture.parent.querySelector<HTMLElement>(".geolibre-pin-marker");
    assert.ok(pinEl);
    pinEl.click();

    const popup = fixture.parent.querySelector<HTMLElement>(".geolibre-element-popup-card");
    assert.ok(popup);
    assert.equal(popup.style.left, "300px");
    assert.equal(popup.style.top, "312px");
    assert.equal(rectCalls, 1, "measures viewport once when opening popup");

    // Repeated move and render events reuse cached dimensions with zero layout reflows.
    for (let i = 0; i < 20; i += 1) {
      pinProjected = { x: 200 + i * 10, y: 200 + i * 5 };
      fixture.postRender.raiseEvent();
      fixture.facade.fire("move");
    }
    assert.equal(rectCalls, 1, "zero extra getBoundingClientRect calls during pan/render");
    assert.equal(popup.style.left, "290px");
    assert.equal(popup.style.top, "307px");

    // Shrink viewport and fire resize: cache invalidates, re-measures once, and clamps popup.
    viewportWidth = 420;
    viewportHeight = 360;
    pinProjected = { x: 400, y: 300 };
    fixture.facade.fire("resize");
    assert.equal(rectCalls, 2, "re-measures once on resize");
    assert.equal(popup.style.left, "210px", "clamped within resized 420px width");
    assert.equal(popup.style.top, "110px", "flipped above anchor within resized 360px height");

    // Subsequent renders after resize again avoid getBoundingClientRect.
    fixture.postRender.raiseEvent();
    assert.equal(rectCalls, 2);
  });

  it("guards arrowFeatures against off-screen and non-finite projected endpoints", () => {
    const start = new maplibregl.LngLat(0, 0);
    const end = new maplibregl.LngLat(1, 0);

    // Behind horizon (-1e6) for start returns [].
    fixture.state.projectLngLat = (lng) => (lng === 0 ? undefined : { x: 500, y: 300 });
    assert.deepEqual(arrowFeatures(fixture.facade, start, end), []);

    // Behind horizon (-1e6) for end returns [].
    fixture.state.projectLngLat = (lng) => (lng === 1 ? undefined : { x: 400, y: 300 });
    assert.deepEqual(arrowFeatures(fixture.facade, start, end), []);

    // Non-finite projection returns [].
    fixture.state.projectLngLat = () => ({ x: Number.NaN, y: 300 });
    assert.deepEqual(arrowFeatures(fixture.facade, start, end), []);

    // Both endpoints on screen produce a shaft + valid finite arrowhead polygon.
    fixture.state.projectLngLat = (lng, lat) => ({
      x: 400 + lng * 100,
      y: 300 - lat * 100,
    });
    const features = arrowFeatures(fixture.facade, start, end);
    assert.equal(features.length, 2);
    assert.equal(features[0].geometry.type, "LineString");
    assert.equal(features[1].geometry.type, "Polygon");
    const ring = (features[1].geometry as GeoJSON.Polygon).coordinates[0];
    for (const [x, y] of ring) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
    }

    // Globe disc centered at (400, 300) with radius 200: arrow from (450, 110)
    // to (400, 101) has both endpoints on the globe, while an arrowhead corner
    // lands outside the disc. Must return only the shaft (not map center).
    const insideDisc = (x: number, y: number) => Math.hypot(x - 400, y - 300) <= 200;
    fixture.state.unprojectPoint = (x, y) =>
      insideDisc(x, y) ? { lng: (x - 400) / 100, lat: (300 - y) / 100 } : undefined;
    const limbArrow = arrowFeatures(
      fixture.facade,
      new maplibregl.LngLat(0.5, 1.9), // (450, 110)
      new maplibregl.LngLat(0, 1.99), // (400, 101)
    );
    assert.equal(limbArrow.length, 1);
    assert.equal(limbArrow[0].geometry.type, "LineString");
  });
});

describe("maplibreDimensionsPlugin on Cesium control facade (#3742)", () => {
  let fixture: ReturnType<typeof createCesiumFacadeFixture>;

  beforeEach(() => {
    useAppStore.setState({
      layers: [],
      selectedLayerId: null,
      mapView: { center: [0, 0], zoom: 8, bearing: 0, pitch: 0 },
    } as never);
    fixture = createCesiumFacadeFixture();
  });

  afterEach(() => {
    maplibreDimensionsPlugin.deactivate(fixture.app);
    fixture.cleanup();
    useAppStore.setState({ layers: [], selectedLayerId: null });
  });

  it("activates on Cesium, previews and commits linear and angular dimensions to the store", () => {
    const activated = maplibreDimensionsPlugin.activate(fixture.app);
    assert.notEqual(activated, false);

    const toolButtons = [
      ...fixture.parent.querySelectorAll<HTMLButtonElement>(".geolibre-dimensions-tool"),
    ];
    assert.equal(toolButtons.length, 2, "expected Linear and Angular tool buttons");
    const [linearBtn, angularBtn] = toolButtons;

    // --- Linear dimension ---
    linearBtn.click();
    fixture.firePointer("click", 350, 300); // p1: (-0.5, 0)
    fixture.firePointer("mousemove", 450, 300);
    assert.ok(
      fixture.facade.getSource("geolibre-dimension-preview"),
      "linear draw should populate preview source on Cesium facade",
    );
    fixture.firePointer("click", 450, 300); // p2: (0.5, 0)
    fixture.firePointer("mousemove", 400, 260); // offset preview
    fixture.firePointer("click", 400, 260); // commit linear dimension

    let dimLayer = useAppStore
      .getState()
      .layers.find((layer) => layer.metadata.sourceKind === DIMENSIONS_SOURCE_KIND);
    assert.ok(dimLayer, "linear dimension must commit a Dimensions layer to store");
    const linearFeatures = dimLayer.geojson?.features ?? [];
    assert.equal(
      linearFeatures.length,
      6,
      "linear dimension has 2 extensions, 1 line, 2 heads, 1 label",
    );
    const linearLabel = linearFeatures.find(
      (f) => (f.properties as Record<string, unknown>).__dimensionPart === "label",
    );
    assert.ok(linearLabel);
    assert.equal((linearLabel.properties as Record<string, unknown>).__dimension, "linear");
    assert.match(String((linearLabel.properties as Record<string, unknown>).text), /\d+\.\d+ m$/);

    // Preview source is cleared after commit.
    assert.equal(fixture.facade.getSource("geolibre-dimension-preview"), undefined);

    // --- Angular dimension ---
    angularBtn.click();
    fixture.firePointer("click", 500, 300); // p1: (1, 0)
    fixture.firePointer("mousemove", 400, 300);
    assert.ok(
      fixture.facade.getSource("geolibre-dimension-preview"),
      "angular draw should populate preview source on Cesium facade",
    );
    fixture.firePointer("click", 400, 300); // vertex: (0, 0)
    fixture.firePointer("mousemove", 400, 200); // arc preview (90 deg)
    fixture.firePointer("click", 400, 200); // commit angular dimension

    dimLayer = useAppStore
      .getState()
      .layers.find((layer) => layer.metadata.sourceKind === DIMENSIONS_SOURCE_KIND);
    assert.ok(dimLayer);
    const allFeatures = dimLayer.geojson?.features ?? [];
    assert.equal(allFeatures.length, 12, "6 linear + 6 angular features");
    const angularLabel = allFeatures.find(
      (f) =>
        (f.properties as Record<string, unknown>).__dimension === "angular" &&
        (f.properties as Record<string, unknown>).__dimensionPart === "label",
    );
    assert.ok(angularLabel);
    assert.equal((angularLabel.properties as Record<string, unknown>).text, "90.0°");
  });

  it("ignores off-screen / behind-horizon vertices during vertex snapping", () => {
    // Seed a vector layer with one visible vertex near (350, 300) and one
    // behind-the-horizon vertex whose projection returns undefined (-1e6).
    useAppStore.getState().addLayer({
      id: "vector-snap-source",
      name: "Snap Vertices",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {},
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "horizon-pt",
            geometry: { type: "Point", coordinates: [170, 0] }, // far side of globe
            properties: {},
          },
          {
            type: "Feature",
            id: "visible-pt",
            geometry: { type: "Point", coordinates: [-0.5, 0] }, // projects to (350, 300)
            properties: {},
          },
        ],
      },
    });

    fixture.state.projectLngLat = (lng, lat) => {
      if (lng > 100) return undefined; // behind horizon -> OFF_SCREEN_PX (-1e6)
      return { x: 400 + lng * 100, y: 300 - lat * 100 };
    };

    maplibreDimensionsPlugin.activate(fixture.app);
    const [linearBtn] = [
      ...fixture.parent.querySelectorAll<HTMLButtonElement>(".geolibre-dimensions-tool"),
    ];
    linearBtn.click();

    // Click within 4px of visible vertex (350, 300) -> should snap to [-0.5, 0].
    fixture.firePointer("click", 354, 300);
    // Second point away from any vertex -> should not snap to behind-horizon vertex.
    fixture.firePointer("click", 480, 300);
    fixture.firePointer("click", 415, 250);

    const dimLayer = useAppStore
      .getState()
      .layers.find((layer) => layer.metadata.sourceKind === DIMENSIONS_SOURCE_KIND);
    assert.ok(dimLayer);
    const label = (dimLayer.geojson?.features ?? []).find(
      (f) => (f.properties as Record<string, unknown>).__dimensionPart === "label",
    );
    assert.ok(label);
    const props = label.properties as {
      points: [number, number][];
      ties: ({ featureId: string } | null)[];
    };
    assert.deepEqual(props.points[0], [-0.5, 0]);
    assert.equal(props.ties[0]?.featureId, "visible-pt");
    assert.equal(props.ties[1], null);
  });

  it("guards linear and angular dimension builders against off-screen and non-finite projections", () => {
    // Behind-horizon projection returns [].
    fixture.state.projectLngLat = (lng) => (lng < 0 ? undefined : { x: 500, y: 300 });
    assert.deepEqual(
      buildLinearDimensionFeatures(
        fixture.facade,
        [-1, 0],
        [1, 0],
        30,
        "m",
        "#1d4ed8",
        2,
        "dim-offscreen-1",
        null,
        null,
      ),
      [],
    );
    assert.deepEqual(
      buildAngularDimensionFeatures(
        fixture.facade,
        [-1, 0],
        [0, 0],
        [0, 1],
        40,
        "#1d4ed8",
        2,
        "dim-offscreen-2",
        null,
        null,
        null,
      ),
      [],
    );

    // Non-finite projection returns [].
    fixture.state.projectLngLat = () => ({ x: Number.NaN, y: 300 });
    assert.deepEqual(
      buildLinearDimensionFeatures(
        fixture.facade,
        [0, 0],
        [1, 0],
        30,
        "m",
        "#1d4ed8",
        2,
        "dim-nan-1",
        null,
        null,
      ),
      [],
    );
    assert.deepEqual(
      buildAngularDimensionFeatures(
        fixture.facade,
        [1, 0],
        [0, 0],
        [0, 1],
        40,
        "#1d4ed8",
        2,
        "dim-nan-2",
        null,
        null,
        null,
      ),
      [],
    );

    // If arrowhead endpoint projects off-screen while main endpoints are valid,
    // arrowheads are omitted cleanly rather than producing NaN/huge polygons.
    fixture.state.projectLngLat = (lng, lat) => {
      if (Math.abs(lat - 0.3) < 0.05) return undefined; // offset endpoints o1/o2 behind limb
      return { x: 400 + lng * 100, y: 300 - lat * 100 };
    };
    const partialLinear = buildLinearDimensionFeatures(
      fixture.facade,
      [0, 0],
      [1, 0],
      -30, // offset shifts y to 270 -> lat = +0.3
      "m",
      "#1d4ed8",
      2,
      "dim-limb-heads",
      null,
      null,
    );
    // 2 extensions + 1 line + 1 label (both arrowheads skipped cleanly).
    assert.equal(partialLinear.length, 4);
    assert.equal(
      partialLinear.filter(
        (f) => (f.properties as Record<string, unknown>).__dimensionPart === "head",
      ).length,
      0,
    );
  });

  it("rejects linear and angular builds when derived Cesium positions miss the globe", () => {
    // Globe disc centered at (400, 300) with radius 200.
    const insideDisc = (x: number, y: number) => Math.hypot(x - 400, y - 300) <= 200;
    fixture.state.unprojectPoint = (x, y) =>
      insideDisc(x, y) ? { lng: (x - 400) / 100, lat: (300 - y) / 100 } : undefined;

    // Endpoints (350, 110) and (450, 110) are inside the disc, offset -9px shifts
    // both offset endpoints to (350, 101) and (450, 101) outside the disc.
    assert.deepEqual(
      buildLinearDimensionFeatures(
        fixture.facade,
        [-0.5, 1.9], // (350, 110)
        [0.5, 1.9], // (450, 110)
        9, // perp for (+1, 0) is (0, +1); -9 shifts y to 101
        "m",
        "#1d4ed8",
        2,
        "dim-miss-linear-ok",
        null,
        null,
      ).length > 0,
      true,
    );
    assert.deepEqual(
      buildLinearDimensionFeatures(
        fixture.facade,
        [-0.5, 1.9], // (350, 110)
        [0.5, 1.9], // (450, 110)
        -9, // offset endpoints (350, 101) and (450, 101) miss the globe disc
        "m",
        "#1d4ed8",
        2,
        "dim-miss-linear",
        null,
        null,
      ),
      [],
    );

    // Angular dimension near the top limb whose arc/label misses the globe disc.
    assert.deepEqual(
      buildAngularDimensionFeatures(
        fixture.facade,
        [-0.5, 1.8], // (350, 120)
        [0, 1.8], // vertex (400, 120)
        [0.5, 1.8], // (450, 120)
        30, // arc at y=90 misses the disc (radius 200 -> top edge y=100)
        "#1d4ed8",
        2,
        "dim-miss-angular",
        null,
        null,
        null,
      ),
      [],
    );
  });
});

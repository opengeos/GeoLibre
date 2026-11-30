import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";

const {
  document,
  Element,
  HTMLElement,
  Event: DomEvent,
  CustomEvent: DomCustomEvent,
  window,
} = parseHTML("<html><body></body></html>");
class DomMouseEvent extends DomEvent {
  clientX: number;
  clientY: number;
  button: number;
  buttons: number;
  constructor(
    type: string,
    init: {
      clientX?: number;
      clientY?: number;
      button?: number;
      buttons?: number;
      bubbles?: boolean;
    } = {}
  ) {
    super(type, init);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.button = init.button ?? 0;
    this.buttons = init.buttons ?? 0;
  }
}
const MouseEvent = DomMouseEvent;
Object.assign(globalThis, {
  document,
  Element,
  HTMLElement,
  Event: DomEvent,
  CustomEvent: DomCustomEvent,
  MouseEvent: DomMouseEvent,
  window,
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
});

import * as Cesium from "@cesium/engine";
import type { Feature } from "geojson";
import * as maplibregl from "maplibre-gl";
import { useAppStore } from "../packages/core/src";
import { createShadowStyle } from "../packages/map/src/shadow-style";
import type { CesiumSceneHandle } from "../packages/map/src";
import {
  adaptGeomanToCesium,
  CesiumGeomanDomMarker,
  cesiumGeoEditorPopupFactory,
} from "../packages/plugins/src/plugins/geo-editor-cesium";
import {
  addCesiumMarkerCircleFallback,
  maplibreGeoEditorPlugin,
  SKETCHES_SOURCE_KIND,
} from "../packages/plugins/src/plugins/maplibre-geo-editor";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

/** Build a fake Cesium scene handle whose projection and postRender are controllable. */
function makeCesiumScene(height = 10_000_000) {
  const container = document.createElement("div");
  const canvas = document.createElement("canvas");
  Object.defineProperty(canvas, "clientWidth", {
    value: 800,
    configurable: true,
  });
  Object.defineProperty(canvas, "clientHeight", {
    value: 600,
    configurable: true,
  });
  canvas.getBoundingClientRect = () =>
    ({
      left: 10,
      top: 20,
      width: 800,
      height: 600,
      right: 810,
      bottom: 620,
    } as DOMRect);
  container.appendChild(canvas);

  const postRender = new Cesium.Event();
  const projected = { x: 400, y: 300 };
  const suppressedCalls: Array<{ layerId: string; suppressed: boolean }> = [];
  let renderRequests = 0;

  const scene = {
    mode: Cesium.SceneMode.SCENE3D,
    globe: { getHeight: () => 0 },
    postRender,
  };
  const original = Cesium.SceneTransforms.worldToWindowCoordinates;
  Cesium.SceneTransforms.worldToWindowCoordinates = (() =>
    new Cesium.Cartesian2(projected.x, projected.y)) as never;

  const camera = { positionWC: Cesium.Cartesian3.fromDegrees(0, 0, height) };
  const handle = {
    Cesium,
    viewer: {} as never,
    scene,
    camera,
    clock: {} as never,
    canvas,
    primary: true,
    requestRender: () => {
      renderRequests += 1;
    },
    registerMovingPointLayer: () => () => {},
    readView: () => ({
      center: [0, 0] as [number, number],
      zoom: 2,
      bearing: 0,
      pitch: 0,
    }),
    setLayerSuppressed: (layerId: string, suppressed: boolean) => {
      suppressedCalls.push({ layerId, suppressed });
    },
  } as unknown as CesiumSceneHandle;

  return {
    handle,
    container,
    canvas,
    projected,
    postRender,
    suppressedCalls,
    get renderRequests() {
      return renderRequests;
    },
    restore: () => {
      Cesium.SceneTransforms.worldToWindowCoordinates = original;
    },
  };
}

/** Build a fake Cesium control map facade backed by `createShadowStyle`. */
function makeControlMap(container: HTMLElement, canvas: HTMLCanvasElement) {
  Object.defineProperty(container, "clientWidth", {
    value: 800,
    configurable: true,
  });
  Object.defineProperty(container, "clientHeight", {
    value: 600,
    configurable: true,
  });
  const events =
    new (maplibregl.Evented as unknown as new () => maplibregl.Evented)();
  const images = new Set<string>();
  const { peek, ...shadow } = createShadowStyle({
    fire: (type, data) => events.fire(type, data),
    self: () => facade,
  });

  const queryCalls: Array<{ geometry: unknown; options: unknown }> = [];
  let renderedHits: unknown[] = [];

  const facade = Object.assign(events, shadow, {
    loaded: () => true,
    getContainer: () => container,
    getCanvas: () => canvas,
    getCanvasContainer: () => container,
    getZoom: () => 4,
    getBounds: () => new maplibregl.LngLatBounds([-10, -10], [10, 10]),
    fitBounds: () => facade,
    project: (lngLat: [number, number] | { lng: number; lat: number }) => {
      const [lng, lat] = Array.isArray(lngLat)
        ? lngLat
        : [lngLat.lng, lngLat.lat];
      return new maplibregl.Point(lng * 10, lat * 10);
    },
    unproject: (pt: [number, number] | { x: number; y: number }) => {
      const [x, y] = Array.isArray(pt) ? pt : [pt.x, pt.y];
      return new maplibregl.LngLat(x / 10, y / 10);
    },
    hasImage: (id: string) => images.has(id),
    addImage: (id: string) => {
      images.add(id);
    },
    removeImage: (id: string) => {
      images.delete(id);
    },
    loadImage: async () => ({ data: null }),
    dragPan: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    doubleClickZoom: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    boxZoom: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    scrollZoom: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    dragRotate: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    keyboard: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    touchZoomRotate: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    touchPitch: {
      enable: () => {},
      disable: () => {},
      isEnabled: () => true,
      isActive: () => false,
    },
    queryRenderedFeatures: (geometry?: unknown, options?: unknown) => {
      queryCalls.push({ geometry, options });
      return renderedHits;
    },
  });

  return {
    map: facade as unknown as maplibregl.Map,
    peek,
    images,
    queryCalls,
    setRenderedHits: (hits: unknown[]) => {
      renderedHits = hits;
    },
  };
}

const gmFeature = (
  id: string,
  x: number,
  properties: Record<string, unknown> = {}
): Feature => ({
  type: "Feature",
  properties: { __gm_id: id, ...properties },
  geometry: { type: "Point", coordinates: [x, 0] },
});

describe("CesiumGeomanDomMarker", () => {
  it("positions via postRender with anchor/offset, hides past the horizon and off-canvas, and cleans up on remove()", () => {
    const mock = makeCesiumScene();
    try {
      const el = document.createElement("div");
      Object.defineProperty(el, "offsetWidth", {
        value: 20,
        configurable: true,
      });
      Object.defineProperty(el, "offsetHeight", {
        value: 30,
        configurable: true,
      });

      const marker = new CesiumGeomanDomMarker(
        () => mock.handle,
        { element: el, anchor: "bottom", offset: [4, -6] },
        [0, 0]
      );
      marker.addTo();

      assert.equal(el.parentElement, mock.container);
      assert.equal(marker.getElement(), el);
      assert.deepEqual(marker.getLngLat(), [0, 0]);
      assert.equal(el.style.position, "absolute");
      assert.equal(el.style.pointerEvents, "auto");
      assert.equal(el.style.cursor, "pointer");
      assert.equal(el.style.display, "");
      // bottom anchor: left = 400 + 4 - 20/2 = 394; top = 300 - 6 - 30 = 264
      assert.equal(el.style.left, "394px");
      assert.equal(el.style.top, "264px");

      // Follows camera motion on postRender.
      mock.projected.x = 500;
      mock.projected.y = 250;
      mock.postRender.raiseEvent();
      assert.equal(el.style.left, "494px");
      assert.equal(el.style.top, "214px");

      // Hides when projected outside the canvas.
      mock.projected.x = 900;
      mock.postRender.raiseEvent();
      assert.equal(el.style.display, "none");

      // Re-appears on canvas, then hides past the 3D horizon (antipode).
      mock.projected.x = 400;
      mock.postRender.raiseEvent();
      assert.equal(el.style.display, "");
      marker.setLngLat([180, 0]);
      assert.deepEqual(marker.getLngLat(), [180, 0]);
      assert.equal(el.style.display, "none");

      // remove() detaches DOM, unsubscribes postRender, and resets getters safely.
      marker.remove();
      assert.equal(el.parentElement, null);
      assert.equal(mock.postRender.numberOfListeners, 0);
      assert.equal(marker.getElement(), null);
      assert.deepEqual(marker.getLngLat(), [0, 0]);
    } finally {
      mock.restore();
    }
  });

  it("restores display before reading offset dimensions when returning into view", () => {
    const mock = makeCesiumScene();
    try {
      const el = document.createElement("div");
      Object.defineProperty(el, "offsetWidth", {
        get: () => (el.style.display === "none" ? 0 : 20),
        configurable: true,
      });
      Object.defineProperty(el, "offsetHeight", {
        get: () => (el.style.display === "none" ? 0 : 30),
        configurable: true,
      });

      const marker = new CesiumGeomanDomMarker(
        () => mock.handle,
        { element: el, anchor: "bottom" },
        [0, 0]
      );
      marker.addTo();

      // Hide off-canvas so display becomes "none" (dimensions read as 0 while hidden).
      mock.projected.x = 900;
      mock.postRender.raiseEvent();
      assert.equal(el.style.display, "none");

      // Return into view: display must be restored before reading offsetWidth/offsetHeight.
      mock.projected.x = 400;
      mock.projected.y = 300;
      mock.postRender.raiseEvent();
      assert.equal(el.style.display, "");
      assert.equal(el.style.left, "390px");
      assert.equal(el.style.top, "270px");

      marker.remove();
    } finally {
      mock.restore();
    }
  });

  it("keeps explicit pointer-events: none for passive cursor followers and forwards clicks on interactive handles", () => {
    const mock = makeCesiumScene();
    try {
      const { map } = makeControlMap(mock.container, mock.canvas);

      const passive = document.createElement("div");
      passive.style.pointerEvents = "none";
      const passiveMarker = new CesiumGeomanDomMarker(
        () => mock.handle,
        { element: passive, anchor: "center" },
        [1, 2],
        map
      ).addTo(map);
      assert.equal(passive.style.pointerEvents, "none");
      passiveMarker.remove();

      const handleEl = document.createElement("div");
      const received: Array<{ target: unknown; lngLat: [number, number] }> = [];
      map.on("click", (ev) => {
        received.push({
          target: ev.originalEvent.target,
          lngLat: [ev.lngLat.lng, ev.lngLat.lat],
        });
      });

      const interactive = new CesiumGeomanDomMarker(
        () => mock.handle,
        { element: handleEl, anchor: "center", draggable: true },
        [1, 2],
        map
      ).addTo(map);
      assert.equal(handleEl.style.pointerEvents, "auto");
      assert.equal(handleEl.style.cursor, "grab");

      const clickEvent = new MouseEvent("click", {
        clientX: 60,
        clientY: 80,
        bubbles: true,
      });
      handleEl.dispatchEvent(clickEvent);
      assert.equal(received.length, 1);
      assert.equal(received[0].target, handleEl);
      // clientX=60 - rect.left=10 => x=50 => unproject lng=5; clientY=80 - rect.top=20 => y=60 => lat=6
      assert.deepEqual(received[0].lngLat, [5, 6]);

      interactive.remove();
      handleEl.dispatchEvent(
        new MouseEvent("click", { clientX: 60, clientY: 80, bubbles: true })
      );
      assert.equal(received.length, 1, "no forwarded events after remove()");
    } finally {
      mock.restore();
    }
  });
});

describe("cesiumGeoEditorPopupFactory", () => {
  it("supports setLngLat, setHTML, setDOMContent, setMaxWidth, addTo, remove, and on('close')", () => {
    const mock = makeCesiumScene();
    try {
      const { map } = makeControlMap(mock.container, mock.canvas);
      const createPopup = cesiumGeoEditorPopupFactory(map);

      let closed = 0;
      const popup = createPopup({
        maxWidth: "300px",
        closeButton: true,
        closeOnClick: false,
        className: "geo-editor-properties-popup",
      })
        .on("close", () => {
          closed += 1;
        })
        .setLngLat([12, 8])
        .setHTML("<strong>Area</strong>: 42 m2")
        .setMaxWidth("320px")
        .addTo(map);

      const root = mock.container.querySelector(
        ".geo-editor-properties-popup"
      ) as HTMLElement;
      assert.ok(root, "popup mounted into map container");
      assert.equal(root.style.maxWidth, "320px");
      assert.ok(root.innerHTML.includes("<strong>Area</strong>: 42 m2"));
      assert.equal(
        root.style.transform,
        "translate(-50%, -100%) translate(120px, 80px)"
      );
      assert.equal(popup.isOpen(), true);

      const form = document.createElement("form");
      form.textContent = "Rotate";
      popup.setDOMContent(form);
      assert.equal(root.querySelector("form")?.textContent, "Rotate");

      popup.remove();
      assert.equal(popup.isOpen(), false);
      assert.equal(closed, 1);
      // Second remove is a no-op and must not fire close again.
      popup.remove();
      assert.equal(closed, 1);
    } finally {
      mock.restore();
    }
  });
});

describe("adaptGeomanToCesium", () => {
  it("mirrors Geoman updateData diffs via ShadowSource.setData, adapts markers/popups/images, and queries point & box", async () => {
    const mock = makeCesiumScene();
    try {
      const { map, peek, images, queryCalls, setRenderedHits } = makeControlMap(
        mock.container,
        mock.canvas
      );

      const featureStore = new Map<string, unknown>();
      const adapter = {
        getMapInstance: () => map,
        project: ([lng, lat]: [number, number]) =>
          [lng * 10, lat * 10] as [number, number],
        addSource: (sourceId: string, geoJson: unknown) => {
          map.addSource(sourceId, { type: "geojson", data: geoJson as never });
          return {
            id: sourceId,
            setData: async () => {
              throw new Error("unpatched setData");
            },
            updateData: async () => {
              throw new Error("ShadowSource has no updateData");
            },
          };
        },
        createDomMarker: () => {
          throw new Error("MapLibre Marker on Cesium");
        },
        createPopup: () => {
          throw new Error("MapLibre Popup on Cesium");
        },
        coordBoundsToScreenBounds: () => {
          throw new Error("MapLibre LngLatBounds");
        },
        loadImage: async () => {
          throw new Error("Missing sprite");
        },
        queryFeaturesByScreenCoordinates: () => {
          throw new Error("unpatched queryFeaturesByScreenCoordinates");
        },
        queryGeoJsonFeatures: () => {
          throw new Error("unpatched queryGeoJsonFeatures");
        },
      };
      const geoman = {
        mapAdapter: adapter,
        features: {
          get: (sourceName: string, id: string | number) =>
            featureStore.get(`${sourceName}:${id}`) ?? null,
        },
      } as unknown as Parameters<typeof adaptGeomanToCesium>[0];

      adaptGeomanToCesium(geoman, () => mock.handle, map);

      // 1. Source diff mirroring onto real ShadowSource.
      const wrapper = adapter.addSource("gm_main", {
        type: "FeatureCollection",
        features: [],
      });
      await (wrapper.updateData as (diff: unknown) => Promise<void>)({
        add: new Map([["f1", gmFeature("f1", 1, { shape: "polygon" })]]),
      });
      assert.deepEqual((peek().sources.gm_main as { data: unknown }).data, {
        type: "FeatureCollection",
        features: [gmFeature("f1", 1, { shape: "polygon" })],
      });

      await (wrapper.updateData as (diff: unknown) => Promise<void>)({
        update: new Map([
          [
            "f1",
            {
              id: "f1",
              newGeometry: { type: "Point", coordinates: [9, 4] },
              addOrUpdateProperties: [{ key: "label", value: "edited" }],
            },
          ],
        ]),
      });
      const updatedData = (
        peek().sources.gm_main as { data: { features: Feature[] } }
      ).data;
      assert.deepEqual(updatedData.features[0].geometry, {
        type: "Point",
        coordinates: [9, 4],
      });
      assert.equal(updatedData.features[0].properties?.label, "edited");

      await (wrapper.updateData as (diff: unknown) => Promise<void>)({
        remove: new Set(["f1"]),
      });
      assert.deepEqual(
        (peek().sources.gm_main as { data: { features: Feature[] } }).data
          .features,
        []
      );

      // 2. DOM marker & popup creation through adapter.
      const el = document.createElement("div");
      const marker = (
        adapter.createDomMarker as unknown as (
          o: { element: HTMLElement; anchor: "center" },
          ll: [number, number]
        ) => CesiumGeomanDomMarker
      )({ element: el, anchor: "center" }, [2, 3]);
      assert.ok(marker instanceof CesiumGeomanDomMarker);
      assert.equal(el.parentElement, mock.container);
      assert.equal(el.style.pointerEvents, "auto");
      marker.remove();

      const popup = (
        adapter.createPopup as unknown as (
          o: {
            closeButton: boolean;
            closeOnClick: boolean;
            className: string;
            offset: number;
          },
          ll: [number, number]
        ) => {
          setHtml(h: string): void;
          getLngLat(): [number, number];
          remove(): void;
        }
      )(
        {
          closeButton: false,
          closeOnClick: false,
          className: "gm-popup",
          offset: 0,
        },
        [4, 5]
      );
      popup.setHtml("<span>ok</span>");
      assert.deepEqual(popup.getLngLat(), [4, 5]);
      assert.ok(mock.container.querySelector(".gm-popup"));
      popup.remove();
      assert.equal(mock.container.querySelector(".gm-popup"), null);

      // 3. loadImage records image id and never throws.
      await (adapter.loadImage as (arg: unknown) => Promise<void>)({
        id: "default-marker",
        image: "data:image/png;base64,AAAA",
      });
      assert.equal(images.has("default-marker"), true);

      // 4. coordBoundsToScreenBounds projects all 4 corners cleanly.
      assert.deepEqual(
        (
          adapter.coordBoundsToScreenBounds as unknown as (
            b: [[number, number], [number, number]]
          ) => [[number, number], [number, number]]
        )([
          [1, 2],
          [5, 6],
        ]),
        [
          [10, 20],
          [50, 60],
        ]
      );

      // 5. queryFeaturesByScreenCoordinates & queryGeoJsonFeatures (point + box).
      map.addLayer({
        id: "gm_main-marker-circle",
        type: "circle",
        source: "gm_main",
        paint: { "circle-radius": 6 },
      });
      const storedObj = { id: "f2", shape: "marker" };
      featureStore.set("gm_main:f2", storedObj);
      setRenderedHits([
        {
          source: "gm_main",
          properties: { __gm_id: "f2", shape: "marker" },
          geometry: { type: "Point", coordinates: [3, 4] },
        },
        {
          source: "other_source",
          properties: { __gm_id: "x" },
          geometry: { type: "Point", coordinates: [3, 4] },
        },
      ]);

      const pointFeatures = (
        adapter.queryFeaturesByScreenCoordinates as unknown as (args: {
          queryCoordinates: [number, number];
          sourceNames: string[];
        }) => unknown[]
      )({ queryCoordinates: [30, 40], sourceNames: ["gm_main"] });
      assert.deepEqual(pointFeatures, [storedObj]);
      assert.deepEqual(queryCalls.at(-1), {
        geometry: [30, 40],
        options: { layers: ["gm_main-marker-circle"] },
      });

      const boxGeoJson = (
        adapter.queryGeoJsonFeatures as unknown as (args: {
          queryCoordinates: [[number, number], [number, number]];
          sourceNames: string[];
        }) => Array<{ id: string; sourceName: string }>
      )({
        queryCoordinates: [
          [0, 0],
          [100, 100],
        ],
        sourceNames: ["gm_main"],
      });
      assert.equal(boxGeoJson.length, 1);
      assert.equal(boxGeoJson[0].id, "f2");
      assert.equal(boxGeoJson[0].sourceName, "gm_main");
      assert.deepEqual(queryCalls.at(-1)?.geometry, [
        [0, 0],
        [100, 100],
      ]);
    } finally {
      mock.restore();
    }
  });
});

describe("GeoEditor Cesium plugin wiring", () => {
  it("adds a visible circle fallback layer to Geoman marker styles on Cesium", () => {
    const styles = {
      marker: {
        gm_main: [{ type: "symbol" }],
        gm_temporary: [{ type: "symbol" }],
        gm_internal: [],
      },
    };
    addCesiumMarkerCircleFallback(styles);
    assert.equal(styles.marker.gm_main.length, 2);
    assert.equal(styles.marker.gm_main[1].type, "circle");
    assert.equal(styles.marker.gm_temporary.length, 2);
    assert.equal(styles.marker.gm_temporary[1].type, "circle");
    assert.equal(styles.marker.gm_internal.length, 0);
  });

  it("toggles Cesium setLayerSuppressed during active editing and restores it on deactivate", async () => {
    const mock = makeCesiumScene();
    const store = useAppStore.getState();
    const previousLayers = store.layers;
    let mountedControl: maplibregl.IControl | null = null;
    let mountedEl: HTMLElement | null = null;

    try {
      const { map } = makeControlMap(mock.container, mock.canvas);
      const sketchesId = store.addGeoJsonLayer(
        "Sketches",
        { type: "FeatureCollection", features: [gmFeature("s1", 1)] },
        "geoeditor://sketches"
      );
      store.updateLayer(sketchesId, {
        metadata: { sourceKind: SKETCHES_SOURCE_KIND },
      });

      const app = {
        getMap: () => null,
        getMapboxMap: () => null,
        getMapboxGl: () => null,
        getCesiumControlMap: () => map,
        getCesiumScene: () => mock.handle,
        addMapControl: (control: maplibregl.IControl) => {
          mountedControl = control;
          mountedEl = control.onAdd(map);
          mock.container.appendChild(mountedEl);
          return true;
        },
        removeMapControl: (control: maplibregl.IControl) => {
          if (mountedControl === control) {
            control.onRemove(map);
            mountedEl?.remove();
            mountedControl = null;
            mountedEl = null;
          }
        },
      } as unknown as GeoLibreAppAPI;

      const activated = await maplibreGeoEditorPlugin.activate(app);
      assert.notEqual(
        activated,
        false,
        "GeoEditor activates cleanly on Cesium"
      );
      assert.ok(mountedControl, "GeoEditor control mounted on Cesium host");

      // Wait for Geoman's deferred microtask init to finish.
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Entering a draw mode suppresses the store Sketches layer on Cesium so
      // it does not double-render beneath Geoman's live overlay.
      const editor = mountedControl as unknown as {
        enableDrawMode(mode: string): void;
        disableAllModes(): void;
      };
      editor.enableDrawMode("polygon");
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(
        mock.suppressedCalls.some(
          (call) => call.layerId === sketchesId && call.suppressed === true
        ),
        "Sketches layer is suppressed while a draw mode is active"
      );

      // Deactivating restores setLayerSuppressed(layerId, false).
      mock.suppressedCalls.length = 0;
      maplibreGeoEditorPlugin.deactivate(app);
      assert.ok(
        mock.suppressedCalls.some(
          (call) => call.layerId === sketchesId && call.suppressed === false
        ),
        "Sketches layer suppression is restored to false on deactivate"
      );
    } finally {
      if (mountedControl) {
        maplibreGeoEditorPlugin.deactivate({
          getMap: () => null,
          getMapboxMap: () => null,
          getCesiumScene: () => mock.handle,
          removeMapControl: () => {},
        } as unknown as GeoLibreAppAPI);
      }
      useAppStore.setState({ layers: previousLayers });
      mock.restore();
    }
  });
});

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { parseHTML } from "linkedom";
import { Cartesian2, Event as CesiumEvent, ScreenSpaceEventType } from "@cesium/engine";
import { useAppStore } from "../packages/core/src/store";
import { IDENTIFY_ALL_LAYERS_ID } from "../packages/core/src/store";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "../packages/core/src/types";
import { installCesiumInteractions } from "../packages/map/src/cesium-interactions";

const original = {
  window: globalThis.window,
  document: globalThis.document,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  ResizeObserver: globalThis.ResizeObserver,
  HTMLAnchorElement: globalThis.HTMLAnchorElement,
};
let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  Object.assign(globalThis, original);
});

/**
 * @param options.imagePopup Give the identified layers a popup image field, so
 *   `place` takes its image-popup branch (resizable box, resize observer).
 * @param options.ranked Give the identified layers three features of their own
 *   and a ranked popup field, so a click has something to rank its hit among.
 */
function setup(options: { imagePopup?: boolean; ranked?: boolean } = {}) {
  const { window, document } = parseHTML("<html><body><div><canvas></canvas></div></body></html>");
  const host = document.querySelector("div")!;
  Object.defineProperties(host, {
    clientWidth: { configurable: true, value: 500 },
    clientHeight: { configurable: true, value: 500 },
  });
  // The popup's own measurements. A resizable image popup grows under the
  // user's drag, so the test drives them rather than pinning constants.
  let boxWidth = 280;
  let boxHeight = 100;
  Object.defineProperties(window.HTMLElement.prototype, {
    offsetWidth: { configurable: true, get: () => boxWidth },
    offsetHeight: { configurable: true, get: () => boxHeight },
  });
  const resizeCallbacks: ResizeObserverCallback[] = [];
  const frames = new Map<number, FrameRequestCallback>();
  Object.assign(globalThis, {
    window,
    document,
    // An image popup's row renders a link for a remote URL, which it picks by
    // `instanceof HTMLAnchorElement`.
    HTMLAnchorElement: window.HTMLAnchorElement,
    ResizeObserver: class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    },
    requestAnimationFrame: (fn: FrameRequestCallback) => {
      frames.set(1, fn);
      return 1;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  const actions = new Map<number, (event: unknown) => void>();
  let destroyed = false;
  let queries = 0;
  let highlights = 0;
  let identifyFeatureId: string | null = "0";
  let pointer: { coordinates: [number, number]; elevation: number | null } | null = {
    coordinates: [-83.9, 35.9],
    elevation: -12,
  };
  const layers = [false, true, true].map(
    (click, index): GeoLibreLayer => ({
      id: String(index),
      name: `Layer ${index}`,
      type: "geojson",
      source: {},
      metadata: {},
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      ...(options.ranked
        ? {
            geojson: {
              type: "FeatureCollection",
              features: [15, 40, 90].map((visits) => ({
                type: "Feature",
                geometry: { type: "Point", coordinates: [-83.9, 35.9] },
                properties: { visits },
              })),
            },
          }
        : {}),
      popup: {
        click,
        hover: true,
        titleField: "name",
        ...(options.imagePopup
          ? { fields: [{ field: "image", label: "Camera", kind: "image" as const }] }
          : {}),
        ...(options.ranked
          ? { fields: [{ field: "visits", kind: "number" as const, rank: "highest" as const }] }
          : {}),
      },
    }),
  );
  useAppStore.setState({
    layers,
    selectedLayerId: null,
    selectedFeatureId: null,
    selectedFeatureIds: [],
    identifyLayerId: IDENTIFY_ALL_LAYERS_ID,
    hoverTooltipsEnabled: true,
  });
  const camera = { moveStart: new CesiumEvent(), moveEnd: new CesiumEvent() };
  cleanup = installCesiumInteractions(
    {
      Cartesian2,
      ScreenSpaceEventType,
      ScreenSpaceEventHandler: class {
        setInputAction(fn: (event: unknown) => void, type: number) {
          actions.set(type, fn);
        }
        destroy() {
          destroyed = true;
          actions.clear();
        }
      },
    } as never,
    { canvas: document.querySelector("canvas"), camera } as never,
    {
      identifyAtScreen: () => {
        queries++;
        if (identifyFeatureId === null) return [];
        return layers.map((layer) => ({
          layerId: layer.id,
          featureId: identifyFeatureId,
          properties: {
            name: layer.name,
            ...(options.imagePopup ? { image: "https://cameras.example/cam-1.jpg" } : {}),
            ...(options.ranked ? { visits: 40 } : {}),
          },
          geometry: null,
        }));
      },
      highlightFeature: () => {
        highlights++;
      },
      readView: () => ({ zoom: 3 }),
      readPointerAtScreen: () => pointer,
    } as never,
    () => "Fermer",
    () => ({
      position: (rank, total) => `${rank}e sur ${total}`,
      tied: (position) => position,
    }),
  );
  return {
    document,
    camera,
    frames,
    setPointer: (value: typeof pointer) => {
      pointer = value;
    },
    setIdentifyHits: (value: boolean) => {
      identifyFeatureId = value ? "0" : null;
    },
    setIdentifyFeatureId: (value: string) => {
      identifyFeatureId = value;
    },
    flush: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
    click: () =>
      actions.get(ScreenSpaceEventType.LEFT_CLICK)?.({ position: new Cartesian2(10, 10) }),
    clickAt: (x: number, y: number) =>
      actions.get(ScreenSpaceEventType.LEFT_CLICK)?.({ position: new Cartesian2(x, y) }),
    hover: () =>
      actions.get(ScreenSpaceEventType.MOUSE_MOVE)?.({ endPosition: new Cartesian2(10, 10) }),
    get queries() {
      return queries;
    },
    get highlights() {
      return highlights;
    },
    get destroyed() {
      return destroyed;
    },
    /** Grow the popup the way dragging its native resize handle would. */
    resizePopupTo: (width: number, height: number) => {
      boxWidth = width;
      boxHeight = height;
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    },
  };
}

it("selects the first eligible hit, even when a disabled popup is topmost", () => {
  const f = setup();
  assert.equal(f.document.querySelector("canvas")!.style.cursor, "crosshair");
  f.click();
  assert.equal(useAppStore.getState().selectedLayerId, "1");
  assert.equal(useAppStore.getState().selectedFeatureId, "0");
  assert.equal(f.document.querySelectorAll(".geolibre-identify-popup-root").length, 2);
  const button = f.document.querySelector("button")!;
  assert.equal(button.getAttribute("aria-label"), "Fermer");
  assert.equal(button.getAttribute("type"), "button");
  button.click();
  assert.equal(f.document.querySelector(".geolibre-identify-popup"), null);
});

it("clears the previous highlight when a later Identify click misses", () => {
  const f = setup();
  f.click();
  assert.equal(useAppStore.getState().selectedFeatureId, "0");
  assert.ok(f.document.querySelector(".geolibre-identify-popup"));

  f.setIdentifyHits(false);
  f.click();

  assert.equal(useAppStore.getState().selectedFeatureId, null);
  assert.deepEqual(useAppStore.getState().selectedFeatureIds, []);
  assert.equal(f.document.querySelector(".geolibre-identify-popup"), null);
});

it("ranks an identified feature among its layer's features, in the app's wording", () => {
  const f = setup({ ranked: true });
  f.click();
  const ranks = [...f.document.querySelectorAll(".geolibre-popup-rank")].map(
    (rank) => rank.firstElementChild?.textContent,
  );
  // Two layers answer the click, and each ranks its hit among its own three
  // features, worded by the labels the app handed the globe.
  assert.deepEqual(ranks, ["2e sur 3", "2e sur 3"]);
});

it("replaces the selection and popup on a second successful Identify click", () => {
  const f = setup();
  f.click();
  f.setIdentifyFeatureId("next");
  f.click();

  assert.equal(useAppStore.getState().selectedFeatureId, "next");
  assert.equal(f.document.querySelectorAll(".geolibre-identify-popup").length, 1);
  assert.equal(f.document.querySelectorAll(".geolibre-identify-popup-root").length, 2);
});

it("keeps an identify-all popup open across unrelated store updates", () => {
  const f = setup();
  f.click();
  useAppStore.setState({ selectedFeatureIds: [] });
  useAppStore.getState().setPointerCoords([1, 2]);
  assert.ok(f.document.querySelector(".geolibre-identify-popup"));
});

it("closes the identify popup when a layer or group it shows is hidden", () => {
  const f = setup();
  f.click();
  const rename = useAppStore.getState().layers.map((layer) => ({ ...layer, name: "renamed" }));
  useAppStore.setState({ layers: rename });
  assert.ok(f.document.querySelector(".geolibre-identify-popup"));
  useAppStore.setState({
    layers: rename.map((layer) => (layer.id === "2" ? { ...layer, visible: false } : layer)),
  });
  assert.equal(f.document.querySelector(".geolibre-identify-popup"), null);

  f.click();
  useAppStore.setState({
    layers: rename.map((layer) => (layer.id === "1" ? { ...layer, groupId: "g" } : layer)),
    layerGroups: [{ id: "g", name: "G", collapsed: false, visible: true, opacity: 1 }],
  });
  assert.ok(f.document.querySelector(".geolibre-identify-popup"));
  useAppStore.getState().setLayerGroupVisibility("g", false);
  assert.equal(f.document.querySelector(".geolibre-identify-popup"), null);
  useAppStore.setState({ layerGroups: [] });
});

it("flips a wide identify popup away from a point near the canvas edge", () => {
  const f = setup();
  f.clickAt(450, 250);
  const popup = f.document.querySelector<HTMLElement>(".geolibre-identify-popup")!;
  assert.equal(popup.style.maxWidth, "min(280px, 80%)");
  assert.equal(popup.style.left, "158px");
  assert.equal(popup.style.top, "262px");
});

it("clamps a resized image popup in bounds without flipping it across the cursor", () => {
  const f = setup({ imagePopup: true });
  f.clickAt(100, 100);
  f.flush();
  const popup = f.document.querySelector<HTMLElement>(".geolibre-identify-image-popup")!;
  assert.equal(popup.style.left, "112px");
  assert.equal(popup.style.top, "112px");

  // Dragging the handle past the right edge pulls the box back inside the
  // globe, but it must keep sitting to the right of the cursor. Re-deciding the
  // anchor here would slam it to left: 0 and teleport it out from under the
  // pointer mid-drag.
  f.resizePopupTo(420, 300);
  assert.equal(popup.style.left, "80px");
  assert.equal(popup.style.top, "112px");
});

it("keeps the Identify cursor in sync with the active tool", () => {
  const f = setup();
  const canvas = f.document.querySelector("canvas")!;
  assert.equal(canvas.style.cursor, "crosshair");
  useAppStore.setState({ identifyLayerId: null });
  assert.equal(canvas.style.cursor, "");
  useAppStore.setState({ identifyLayerId: IDENTIFY_ALL_LAYERS_ID });
  assert.equal(canvas.style.cursor, "crosshair");
  cleanup!();
  cleanup = undefined;
  assert.equal(canvas.style.cursor, "");
});

it("publishes cursor coordinates even with Identify active and honours elevation preferences", () => {
  const f = setup();
  const preferences = useAppStore.getState().preferences;
  useAppStore.setState({
    hoverTooltipsEnabled: false,
    preferences: { ...preferences, map: { ...preferences.map, showPointerElevation: true } },
  });
  f.hover();
  f.flush();
  assert.deepEqual(useAppStore.getState().pointerCoords, [-83.9, 35.9]);
  assert.equal(useAppStore.getState().pointerElevation, -12);
  assert.equal(f.queries, 0);
  useAppStore.setState({
    preferences: { ...preferences, map: { ...preferences.map, showPointerElevation: false } },
  });
  assert.equal(useAppStore.getState().pointerElevation, null);
  f.setPointer(null);
  f.hover();
  f.flush();
  assert.equal(useAppStore.getState().pointerCoords, null);
});

it("shows hover tooltips while Identify is active and dismisses them on click", () => {
  const f = setup();
  useAppStore.setState({ hoverTooltipsEnabled: true });
  // Hovering while Identify is armed renders the tooltip without clearing the crosshair.
  f.hover();
  f.flush();
  assert.ok(f.document.querySelector(".geolibre-hover-tooltip"));
  assert.equal(f.document.querySelector("canvas")!.style.cursor, "crosshair");
  // Clicking dismisses the tooltip and opens the Identify popup.
  f.click();
  assert.equal(f.document.querySelector(".geolibre-hover-tooltip"), null);
  assert.ok(f.document.querySelector(".geolibre-identify-popup"));
  // Hovering again while the Identify popup is open still previews features.
  f.hover();
  f.flush();
  assert.ok(f.document.querySelector(".geolibre-hover-tooltip"));
  assert.ok(f.document.querySelector(".geolibre-identify-popup"));
});

it("clears cursor state and queued movement on pointer exit and renderer teardown", () => {
  const f = setup();
  f.hover();
  f.flush();
  f.hover();
  f.document.querySelector("canvas")!.dispatchEvent(new window.Event("mouseleave"));
  assert.equal(f.frames.size, 0);
  assert.equal(useAppStore.getState().pointerCoords, null);
  f.hover();
  f.flush();
  cleanup!();
  cleanup = undefined;
  assert.equal(useAppStore.getState().pointerCoords, null);
  assert.equal(useAppStore.getState().pointerElevation, null);
});

it("blanks the readout while the camera moves and restores it where the cursor rests", () => {
  const f = setup();
  f.hover();
  f.flush();
  f.camera.moveStart.raiseEvent();
  assert.equal(useAppStore.getState().pointerCoords, null);
  f.camera.moveEnd.raiseEvent();
  assert.deepEqual(useAppStore.getState().pointerCoords, [-83.9, 35.9]);
  // Once the pointer has left the canvas there is nothing to restore.
  f.document.querySelector("canvas")!.dispatchEvent(new window.Event("mouseleave"));
  f.camera.moveEnd.raiseEvent();
  assert.equal(useAppStore.getState().pointerCoords, null);
});

it("does not query or select on a click when Identify is off", () => {
  const f = setup();
  useAppStore.setState({ identifyLayerId: null });
  f.click();
  assert.equal(f.queries, 0);
  assert.equal(useAppStore.getState().selectedFeatureId, null);
  assert.equal(f.document.querySelector(".geolibre-identify-popup"), null);
});

it("cancels queued hover and detaches handlers and subscriptions on teardown", () => {
  const f = setup();
  useAppStore.setState({ identifyLayerId: null });
  f.hover();
  assert.equal(f.frames.size, 1);
  cleanup!();
  cleanup = undefined;
  assert.equal(f.frames.size, 0);
  assert.equal(f.destroyed, true);
  assert.equal(f.camera.moveStart.numberOfListeners, 0);
  assert.equal(f.camera.moveEnd.numberOfListeners, 0);
  const before = f.highlights;
  useAppStore.getState().selectFeature("after-destroy");
  assert.equal(f.highlights, before);
});

it("clears the hover tooltip when the layer it shows is hidden", () => {
  const f = setup();
  useAppStore.setState({ identifyLayerId: null });
  f.hover();
  f.flush();
  assert.ok(f.document.querySelector(".geolibre-hover-tooltip"));
  const hide = (id: string) =>
    useAppStore.setState({
      layers: useAppStore
        .getState()
        .layers.map((layer) => (layer.id === id ? { ...layer, visible: false } : layer)),
    });
  // Hiding a layer the tooltip does not show leaves it in place.
  hide("1");
  assert.ok(f.document.querySelector(".geolibre-hover-tooltip"));
  hide("0");
  assert.equal(f.document.querySelector(".geolibre-hover-tooltip"), null);
});

it("turns hover off immediately and restores the configured layer on demand", () => {
  const f = setup();
  useAppStore.setState({ identifyLayerId: null });
  f.hover();
  f.flush();
  assert.ok(f.document.querySelector(".geolibre-hover-tooltip"));
  useAppStore.getState().setHoverTooltipsEnabled(false);
  assert.equal(f.document.querySelector(".geolibre-hover-tooltip"), null);
  f.hover();
  f.flush();
  assert.equal(f.document.querySelector(".geolibre-hover-tooltip"), null);
  useAppStore.getState().setHoverTooltipsEnabled(true);
  f.hover();
  f.flush();
  assert.ok(f.document.querySelector(".geolibre-hover-tooltip"));
});

it("combines vector and multiple pixel layer results in Identify all, skipping null upper pixel layers", async () => {
  const f = setup();
  const baseLayers = useAppStore.getState().layers;
  const pixelLow: GeoLibreLayer = {
    id: "px-low",
    name: "Pixel Low",
    type: "image",
    source: {},
    metadata: { pixelIdentify: true },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    popup: { click: true, hover: false },
  };
  const pixelMid: GeoLibreLayer = {
    id: "px-mid",
    name: "Pixel Mid",
    type: "image",
    source: {},
    metadata: { pixelIdentify: true },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    popup: { click: true, hover: false },
  };
  const pixelTop: GeoLibreLayer = {
    id: "px-top",
    name: "Pixel Top",
    type: "image",
    source: {},
    metadata: { pixelIdentify: true },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    popup: { click: true, hover: false },
  };
  useAppStore.setState({ layers: [...baseLayers, pixelLow, pixelMid, pixelTop] });

  const queried: string[] = [];
  (globalThis.window as unknown as Record<string, unknown>).__GEOLIBRE_TIME_SLIDER__ = {
    identifyPixelAt: async (layerId: string) => {
      queried.push(layerId);
      if (layerId === "px-top") return null;
      if (layerId === "px-mid")
        return { date: "2025-01-01", bands: [{ index: 1, value: 42, isNodata: false }] };
      if (layerId === "px-low")
        return { date: "2025-01-01", bands: [{ index: 1, value: 7, isNodata: false }] };
      return null;
    },
  };

  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  // With both vector hits and pixel layers present, Identify all combines all of them.
  f.click();
  await settle();
  assert.deepEqual(queried, ["px-top", "px-mid", "px-low"]);
  // 2 clickable vector layers + 2 non-null pixel layers = 4 popup roots.
  assert.equal(f.document.querySelectorAll(".geolibre-identify-popup-root").length, 4);

  // Without vector hits, a null topmost pixel layer still falls through to lower pixel layers.
  queried.length = 0;
  f.setIdentifyHits(false);
  f.click();
  await settle();
  assert.deepEqual(queried, ["px-top", "px-mid", "px-low"]);
  assert.equal(f.document.querySelectorAll(".geolibre-identify-popup-root").length, 2);
});

it("filters pixel hits removed from identifyLayerIds mid-flight and applies layer popup config", async () => {
  const f = setup();
  f.setIdentifyHits(false);
  const pixelA: GeoLibreLayer = {
    id: "px-a",
    name: "Pixel A",
    type: "image",
    source: {},
    metadata: { pixelIdentify: true },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    popup: {
      click: true,
      hover: false,
      titleExpression: '["concat", "Custom Pixel ", ["get", "Band 1"]]',
    },
    fieldVisibility: {
      Date: "hidden",
    },
  };
  const pixelB: GeoLibreLayer = {
    id: "px-b",
    name: "Pixel B",
    type: "image",
    source: {},
    metadata: { pixelIdentify: true },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    popup: { click: true, hover: false },
  };
  useAppStore.setState({
    layers: [pixelA, pixelB],
    identifyLayerId: IDENTIFY_ALL_LAYERS_ID,
    identifyLayerIds: null,
  });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  (globalThis.window as unknown as Record<string, unknown>).__GEOLIBRE_TIME_SLIDER__ = {
    identifyPixelAt: async (layerId: string) => {
      await gate;
      return {
        date: "2025-01-01",
        bands: [{ index: 1, value: layerId === "px-a" ? 42 : 99, isNodata: false }],
      };
    },
  };

  f.click();
  // Remove px-b from the Identify-all inclusion set before the async pixel query settles.
  useAppStore.setState({ identifyLayerIds: ["px-a"] });
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));

  const roots = f.document.querySelectorAll(".geolibre-identify-popup-root");
  assert.equal(roots.length, 1);
  const text = roots[0].textContent ?? "";
  assert.ok(text.includes("Custom Pixel 42"), `expected custom title in "${text}"`);
  assert.ok(text.includes("Band 1"), `expected visible Band 1 row in "${text}"`);
  assert.ok(!text.includes("2025-01-01"), `expected hidden Date field omitted in "${text}"`);
});

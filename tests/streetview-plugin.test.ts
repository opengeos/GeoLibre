import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type {
  ProviderType,
  StreetViewControl,
  StreetViewEvent,
  StreetViewEventData,
  StreetViewEventHandler,
  StreetViewState,
} from "maplibre-gl-streetview";
import {
  maplibreStreetViewPlugin as plugin,
  streetViewMarkerFactory,
} from "../packages/plugins/src/plugins/maplibre-streetview";
import {
  angularDistanceDegrees,
  attachStreetViewMapSync,
  getStreetViewProviderCapabilities,
  getStreetViewSyncMode,
  normalizeDegrees,
  type StreetViewSyncCapabilities,
  type StreetViewSyncControl,
  type StreetViewSyncMap,
} from "../packages/plugins/src/plugins/streetview-map-sync";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import * as Cesium from "@cesium/engine";
import { createCesiumDomMarker } from "../packages/plugins/src/plugins/cesium-dom-marker";

describe("maplibreStreetViewPlugin", () => {
  it("declares both 2D engines and the globe", () => {
    // The control only needs the Style Spec surface they share (the globe's
    // control facade included); the one MapLibre class it built itself, the
    // location marker, is supplied per engine.
    assert.deepEqual(plugin.engines, ["maplibre", "mapbox", "cesium"]);
  });
});

describe("streetViewMarkerFactory", () => {
  it("leaves the upstream default (MapLibre's Marker) when there is no Mapbox map", () => {
    // `undefined` is meaningful: maplibre-gl-streetview falls back to its own
    // `new Marker(...)`, which is exactly right on a MapLibre host.
    assert.equal(streetViewMarkerFactory(null), undefined);
    assert.equal(streetViewMarkerFactory({} as GeoLibreAppAPI), undefined);
    assert.equal(streetViewMarkerFactory({ getMapboxGl: () => null } as GeoLibreAppAPI), undefined);
    assert.equal(
      streetViewMarkerFactory({
        getMapRenderer: () => "maplibre",
        getMapboxGl: () => null,
      } as unknown as GeoLibreAppAPI),
      undefined,
    );
  });

  it("commits to Mapbox on the renderer, before the engine has published itself", () => {
    // The store flips `primaryRenderer` synchronously but MapboxEngine mounts a
    // beat later. A plugin activated in that window must not be handed
    // `undefined` and keep MapLibre's Marker for the control's whole lifetime.
    const built: unknown[] = [];
    class FakeMapboxMarker {
      constructor(public options: unknown) {
        built.push(options);
      }
    }
    let namespace: { Marker: typeof FakeMapboxMarker } | null = null;
    const app = {
      getMapRenderer: () => "mapbox",
      getMapboxGl: () => namespace,
    } as unknown as GeoLibreAppAPI;

    const create = streetViewMarkerFactory(app);
    assert.ok(create, "the renderer alone must be enough to commit");

    // The namespace arrives before any marker is built — the control only does
    // that from onAdd, which needs a mounted map.
    namespace = { Marker: FakeMapboxMarker };
    const element = { nodeType: 1 } as unknown as HTMLElement;
    assert.ok(create!({ element, anchor: "center" }) instanceof FakeMapboxMarker);
    assert.deepEqual(built, [{ element, anchor: "center" }]);
  });

  it("does not commit to Mapbox while a swap away from it is still in flight", () => {
    // The mirror of the case above. The store flips `primaryRenderer` to
    // "maplibre" synchronously, but `getMapboxGl()` answers off the engine ref,
    // which still holds the outgoing MapboxEngine for a beat. Trusting the
    // namespace there would hand a control being rebuilt for MapLibre a Mapbox
    // marker factory — which, by the time `onAdd` builds a marker, has no
    // namespace left and throws.
    const stale = { Marker: class {} };
    assert.equal(
      streetViewMarkerFactory({
        getMapRenderer: () => "maplibre",
        getMapboxGl: () => stale,
      } as unknown as GeoLibreAppAPI),
      undefined,
    );
  });

  it("falls back to the namespace only for a host that reports no renderer", () => {
    const namespace = { Marker: class {} };
    assert.ok(
      streetViewMarkerFactory({ getMapboxGl: () => namespace } as unknown as GeoLibreAppAPI),
    );
  });

  it("refuses loudly rather than placing a marker that would throw later", () => {
    const create = streetViewMarkerFactory({
      getMapRenderer: () => "mapbox",
      getMapboxGl: () => null,
    } as unknown as GeoLibreAppAPI);
    assert.ok(create);
    assert.throws(
      () => create!({ element: {} as HTMLElement, anchor: "center" }),
      /mapbox-gl namespace/,
    );
  });

  it("builds the marker with mapbox-gl's own class on a Mapbox host", () => {
    const built: unknown[] = [];
    class FakeMapboxMarker {
      constructor(public options: unknown) {
        built.push(options);
      }
    }
    const app = {
      getMapboxGl: () => ({ Marker: FakeMapboxMarker }),
    } as unknown as GeoLibreAppAPI;

    const create = streetViewMarkerFactory(app);
    assert.ok(create, "a Mapbox host must get a factory");

    const element = { nodeType: 1 } as unknown as HTMLElement;
    const marker = create!({ element, anchor: "center" });
    assert.ok(marker instanceof FakeMapboxMarker, "MapLibre's Marker throws on a mapbox-gl map");
    assert.deepEqual(built, [{ element, anchor: "center" }]);
  });
});

describe("Street View API keys", () => {
  // The control's Keys form is real DOM, so give it a minimal document.
  const dom = parseHTML("<html><body></body></html>");
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const key of ["document", "window", "HTMLElement", "Event"]) {
    globals[key] ??=
      key === "window"
        ? dom.window
        : ((dom as unknown as Record<string, unknown>)[key] ??
          (dom.window as unknown as Record<string, unknown>)[key]);
  }
  globals.requestAnimationFrame ??= (callback: () => void) => setTimeout(callback, 0);
  globals.ResizeObserver ??= class {
    observe() {}
    disconnect() {}
    unobserve() {}
  };

  /**
   * Types `values` into the control's Keys form and submits it, as the Apply
   * keys button does, so the test covers the upstream form-to-setApiKeys wiring.
   */
  function applyThroughForm(control: StreetViewControl, values: Record<string, string>): void {
    const container = dom.document.createElement("div");
    const map = { getContainer: () => container, on() {}, off() {}, once() {} };
    const element = control.onAdd(map as never);
    container.appendChild(element);
    const form: Element | null = container.querySelector("form[aria-label='Street view API keys']");
    assert.ok(form, "the control renders its API keys form");
    for (const [label, value] of Object.entries(values)) {
      const input: HTMLInputElement | null = form.querySelector(`input[aria-label='${label}']`);
      assert.ok(input, `no ${label} input`);
      input.value = value;
    }
    form.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  }

  /** A fake app with an in-memory `app.credentials` that records each added control. */
  function appWithCredentials(saved: Map<string, string>) {
    const controls: StreetViewControl[] = [];
    const app = {
      addMapControl: (control: StreetViewControl) => {
        controls.push(control);
        return true;
      },
      removeMapControl: () => {},
      credentials: {
        get: (name: string) => saved.get(name) ?? "",
        set: (name: string, value: string) => {
          if (value) saved.set(name, value);
          else saved.delete(name);
          return true;
        },
        location: () => "browser",
      },
    } as unknown as GeoLibreAppAPI;
    return { app, controls };
  }

  /** The keys a control currently holds (the upstream options are private). */
  function keysOf(control: StreetViewControl) {
    const { googleApiKey, mapillaryAccessToken } = (
      control as unknown as { _options: Record<string, string | undefined> }
    )._options;
    return { googleApiKey, mapillaryAccessToken };
  }

  it("saves keys applied in the panel and seeds them on reactivation", () => {
    const saved = new Map<string, string>();
    const { app, controls } = appWithCredentials(saved);
    plugin.activate(app);
    try {
      // Unset keys reach the control as "", which its inputs show as empty
      // (undefined would render as the literal text "undefined").
      assert.deepEqual(keysOf(controls[0]), { googleApiKey: "", mapillaryAccessToken: "" });
      applyThroughForm(controls[0], {
        "Google Maps API key": " g-key ",
        "Mapillary access token": "m-token",
      });
      assert.deepEqual(Object.fromEntries(saved), { google: "g-key", mapillary: "m-token" });
    } finally {
      plugin.deactivate?.(app);
    }

    plugin.activate(app);
    try {
      assert.deepEqual(keysOf(controls[1]), {
        googleApiKey: "g-key",
        mapillaryAccessToken: "m-token",
      });
      // Clearing a key deletes the saved one; an omitted key is left alone.
      controls[1].setApiKeys({ googleApiKey: null });
      assert.deepEqual(Object.fromEntries(saved), { mapillary: "m-token" });
    } finally {
      plugin.deactivate?.(app);
    }
  });
});

describe("Street View on the globe", () => {
  /** A scene handle whose camera looks straight down on (0°, 0°) from `height`. */
  function makeScene(document: Document, height = 1e6) {
    const container = document.createElement("div");
    const canvas = Object.assign(document.createElement("canvas"), {
      clientWidth: 800,
      clientHeight: 600,
    });
    container.appendChild(canvas);
    const postRender = new Cesium.Event();
    const projected: { x: number; y: number } = { x: 400, y: 300 };
    const scene = {
      mode: Cesium.SceneMode.SCENE3D,
      globe: { getHeight: () => 12 },
      postRender,
    };
    const original = Cesium.SceneTransforms.worldToWindowCoordinates;
    Cesium.SceneTransforms.worldToWindowCoordinates = (() =>
      new Cesium.Cartesian2(projected.x, projected.y)) as never;
    const camera = { positionWC: Cesium.Cartesian3.fromDegrees(0, 0, height) };
    const handle = {
      Cesium,
      scene,
      camera,
      canvas,
      requestRender: () => {},
    };
    return {
      handle,
      container,
      projected,
      postRender,
      restore: () => (Cesium.SceneTransforms.worldToWindowCoordinates = original),
    };
  }

  it("builds a globe marker for the cesium renderer", () => {
    const factory = streetViewMarkerFactory({
      getMapRenderer: () => "cesium",
      getCesiumScene: () => null,
    } as unknown as GeoLibreAppAPI);
    assert.equal(typeof factory, "function");
  });

  it("follows the camera and hides past the horizon or off the canvas", () => {
    const { document } = parseHTML("<html><body></body></html>");
    const { handle, container, projected, postRender, restore } = makeScene(document);
    try {
      const element = document.createElement("div");
      const marker = createCesiumDomMarker(() => handle as never, element);
      marker.setLngLat([0, 0]).addTo({});
      assert.equal(element.parentElement, container);
      assert.equal(element.style.display, "");
      assert.equal(element.style.left, "400px");
      projected.x = 500;
      postRender.raiseEvent();
      assert.equal(element.style.left, "500px", "follows each frame");
      projected.x = 900;
      postRender.raiseEvent();
      assert.equal(element.style.display, "none", "off the canvas");
      projected.x = 400;
      marker.setLngLat([180, 0]);
      assert.equal(element.style.display, "none", "past the horizon");
      marker.remove();
      assert.equal(element.parentElement, null);
      assert.equal(postRender.numberOfListeners, 0);
    } finally {
      restore();
    }
  });
});

describe("Street View map synchronization", () => {
  const dom = parseHTML("<html><body></body></html>");
  const doc = dom.document;

  function makeFakeState(overrides: Partial<StreetViewState> = {}): StreetViewState {
    return {
      collapsed: false,
      activeProvider: "mapillary",
      location: null,
      imagery: null,
      heading: 0,
      pitch: 0,
      loading: false,
      error: null,
      ...overrides,
    };
  }

  function makeFakeControl(initialState: Partial<StreetViewState> = {}) {
    let state = makeFakeState(initialState);
    const handlers = new Map<StreetViewEvent, Set<StreetViewEventHandler>>();

    const panel = doc.createElement("div");
    panel.className = "streetview-panel expanded";
    const content = doc.createElement("div");
    content.className = "streetview-panel-content";
    const tabs = doc.createElement("div");
    tabs.className = "streetview-provider-tabs";
    const viewer = doc.createElement("div");
    viewer.className = "streetview-viewer";
    content.appendChild(tabs);
    content.appendChild(viewer);
    panel.appendChild(content);

    const control: StreetViewSyncControl = {
      getState: () => ({ ...state }),
      getPanelElement: () => panel,
      on(event, handler) {
        let set = handlers.get(event);
        if (!set) {
          set = new Set();
          handlers.set(event, set);
        }
        set.add(handler);
      },
      off(event, handler) {
        handlers.get(event)?.delete(handler);
      },
    };

    const emit = (type: StreetViewEvent, patch: Partial<StreetViewState> = {}) => {
      state = { ...state, ...patch };
      const eventData: StreetViewEventData = { type, state: { ...state } };
      for (const handler of [...(handlers.get(type) ?? [])]) {
        handler(eventData);
      }
    };

    return { control, panel, tabs, viewer, emit, getHandlers: () => handlers };
  }

  function makeFakeMap(
    initialCenter: [number, number] = [-122.4194, 37.7749],
    initialBearing = 0,
    onCameraCall?: (kind: "easeTo" | "jumpTo", options: Record<string, unknown>) => void,
    options: { asyncEase?: boolean } = {},
  ) {
    let center: [number, number] = [...initialCenter];
    let bearing = initialBearing;
    let moving = false;
    let pendingCenter: [number, number] | null = null;
    let pendingBearing: number | null = null;
    const listeners = new Map<string, Set<() => void>>();
    const calls: Array<{
      kind: "easeTo" | "jumpTo";
      center?: [number, number];
      bearing?: number;
      duration?: number;
    }> = [];

    const container = doc.createElement("div");
    const marker = doc.createElement("div");
    marker.className = "streetview-marker";
    const direction = doc.createElement("div");
    direction.className = "streetview-marker-direction";
    marker.appendChild(direction);
    container.appendChild(marker);

    const fire = (event: string) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn();
    };

    const map: StreetViewSyncMap = {
      getContainer: () => container,
      getCenter: () => ({ lng: center[0], lat: center[1] }),
      getBearing: () => bearing,
      ...(options.asyncEase ? { isMoving: () => moving } : {}),
      easeTo(cameraOptions) {
        calls.push({ kind: "easeTo", ...cameraOptions });
        if (options.asyncEase && (cameraOptions.duration ?? 0) > 0) {
          // Mirror MapLibre: starting a new ease supersedes any prior ease and
          // fires its `moveend` synchronously before animating to the new target.
          if (moving) fire("moveend");
          moving = true;
          pendingCenter = cameraOptions.center ? [...cameraOptions.center] : null;
          pendingBearing = cameraOptions.bearing ?? null;
          onCameraCall?.("easeTo", cameraOptions);
          return;
        }
        moving = false;
        pendingCenter = null;
        pendingBearing = null;
        if (cameraOptions.center) center = [...cameraOptions.center];
        if (cameraOptions.bearing !== undefined) bearing = cameraOptions.bearing;
        onCameraCall?.("easeTo", cameraOptions);
        fire("rotate");
      },
      jumpTo(cameraOptions) {
        calls.push({ kind: "jumpTo", ...cameraOptions });
        moving = false;
        pendingCenter = null;
        pendingBearing = null;
        if (cameraOptions.center) center = [...cameraOptions.center];
        if (cameraOptions.bearing !== undefined) bearing = cameraOptions.bearing;
        onCameraCall?.("jumpTo", cameraOptions);
        fire("rotate");
      },
      on(event, listener) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
      off(event, listener) {
        listeners.get(event)?.delete(listener);
      },
    };

    return {
      map,
      container,
      direction,
      calls,
      fire,
      finishEase() {
        if (pendingCenter) center = [...pendingCenter];
        if (pendingBearing !== null) bearing = pendingBearing;
        moving = false;
        pendingCenter = null;
        pendingBearing = null;
        fire("rotate");
        fire("moveend");
      },
      startUserDrag(nextCenter: [number, number]) {
        moving = false;
        pendingCenter = null;
        pendingBearing = null;
        center = [...nextCenter];
        fire("dragstart");
      },
      setBearing(next: number) {
        bearing = next;
        fire("rotate");
      },
      setCenter(next: [number, number]) {
        center = [...next];
      },
    };
  }

  function makeLngLat(lng: number, lat: number) {
    return { lng, lat } as unknown as NonNullable<StreetViewState["location"]>;
  }

  it("reports provider capabilities and angle helpers accurately", () => {
    assert.deepEqual(getStreetViewProviderCapabilities("mapillary"), {
      location: true,
      heading: true,
    });
    assert.deepEqual(getStreetViewProviderCapabilities("google"), {
      location: false,
      heading: false,
    });
    assert.equal(getStreetViewSyncMode({ location: true, heading: true }), "full");
    assert.equal(getStreetViewSyncMode({ location: true, heading: false }), "location-only");
    assert.equal(getStreetViewSyncMode({ location: false, heading: true }), "heading-only");
    assert.equal(getStreetViewSyncMode({ location: false, heading: false }), "unsupported");

    assert.equal(normalizeDegrees(-90), 270);
    assert.equal(normalizeDegrees(360), 0);
    assert.equal(normalizeDegrees(450), 90);
    assert.equal(angularDistanceDegrees(-90, 270), 0);
    assert.ok(Math.abs(angularDistanceDegrees(359, 1) - 2) < 1e-9);
    assert.equal(angularDistanceDegrees(0, 180), 180);
  });

  it("is opt-in by default and follows Mapillary location, bearing, and marker direction when enabled", () => {
    let clock = 1000;
    const { control, panel, emit } = makeFakeControl({ activeProvider: "mapillary" });
    const { map, direction, calls, setBearing, setCenter, finishEase, startUserDrag } = makeFakeMap(
      [-122.42, 37.77],
      0,
      undefined,
      { asyncEase: true },
    );
    const handle = attachStreetViewMapSync({
      app: null,
      control,
      map,
      now: () => clock,
    });

    try {
      const bar = panel.querySelector<HTMLElement>(".streetview-sync-bar");
      const checkbox = panel.querySelector<HTMLInputElement>(".streetview-sync-checkbox");
      const status = panel.querySelector<HTMLElement>(".streetview-sync-status");
      assert.ok(bar && checkbox && status);
      assert.equal(bar.dataset.syncMode, "full");
      assert.equal(bar.dataset.syncActive, "false");
      assert.equal(checkbox.disabled, false);
      assert.equal(checkbox.checked, false);
      assert.equal(status.textContent, "Syncs marker, center, and bearing");

      // Load initial panorama while Follow is OFF: map and upstream marker arrow stay untouched.
      const loc1 = makeLngLat(-122.4194, 37.7749);
      emit("load", {
        location: loc1,
        imagery: { id: "img-1", location: loc1, provider: "mapillary", heading: 90 },
        heading: 0,
        loading: false,
      });
      assert.equal(calls.length, 0);
      assert.equal(direction.style.transform, "");

      // Rotating the map while Follow is OFF also leaves the upstream marker arrow untouched.
      setBearing(30);
      assert.equal(direction.style.transform, "");
      setBearing(0);

      // Turn Follow on map ON: immediately eases map to the active panorama.
      checkbox.checked = true;
      checkbox.dispatchEvent(new dom.window.Event("change"));
      assert.equal(handle.isFollowEnabled(), true);
      assert.equal(bar.dataset.syncActive, "true");
      assert.equal(status.textContent, "Following location and heading");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].kind, "easeTo");
      assert.deepEqual(calls[0].center, [-122.4194, 37.7749]);
      assert.equal(calls[0].bearing, 90);
      finishEase();
      // With map bearing == panorama heading (90 deg), the screen arrow points straight up (0 deg).
      assert.equal(direction.style.transform, "translateX(-50%) rotate(0deg)");

      // Navigate to a second panorama: locationchange starts an async ease, and a headingchange
      // arriving while that ease is still running retains the center target instead of cancelling it.
      clock += 500;
      const loc2 = makeLngLat(-122.418, 37.7755);
      emit("locationchange", { location: loc2, loading: false });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].kind, "easeTo");
      assert.deepEqual(calls[1].center, [-122.418, 37.7755]);
      assert.equal(calls[1].bearing, 90);

      clock += 10;
      emit("headingchange", { heading: 135 });
      assert.equal(calls.length, 3);
      assert.equal(calls[2].kind, "easeTo");
      assert.deepEqual(calls[2].center, [-122.418, 37.7755]);
      assert.equal(calls[2].bearing, 135);
      finishEase();
      assert.equal(direction.style.transform, "translateX(-50%) rotate(0deg)");

      // After location ease completes, manual map pans are preserved on standalone headingchange
      // (bearing rotates without snapping center back), and rapid drags switch to jumpTo.
      clock += 500;
      setCenter([-122.5, 37.85]);
      emit("headingchange", { heading: 150 });
      assert.equal(calls[3].kind, "easeTo");
      assert.equal(calls[3].center, undefined);
      assert.equal(calls[3].bearing, 150);
      finishEase();

      clock += 30;
      emit("headingchange", { heading: 165 });
      assert.equal(calls[4].kind, "jumpTo");
      assert.equal(calls[4].center, undefined);
      assert.equal(calls[4].bearing, 165);

      // Interrupting an in-flight location ease with a user drag prevents a subsequent
      // headingchange within the 300ms window from snapping center back.
      clock += 500;
      emit("locationchange", { location: makeLngLat(-122.417, 37.776), loading: false });
      assert.equal(calls.length, 6);
      assert.deepEqual(calls[5].center, [-122.417, 37.776]);

      clock += 20;
      startUserDrag([-122.6, 37.9]);
      emit("headingchange", { heading: 180 });
      assert.equal(calls.length, 7);
      assert.equal(calls[6].center, undefined);
      assert.equal(calls[6].bearing, 180);
      finishEase();

      // Duplicate equivalent heading (-180 == 180) does not trigger another map call.
      clock += 500;
      emit("headingchange", { heading: -180 });
      assert.equal(calls.length, 7);

      // Manually rotating the map back to North-up updates the marker arrow to compass heading.
      setBearing(0);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(180deg)");

      // Turning Follow back OFF restores upstream's uncompensated heading transform and stops
      // reacting to map rotation.
      setBearing(45);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(135deg)");
      checkbox.checked = false;
      checkbox.dispatchEvent(new dom.window.Event("change"));
      assert.equal(handle.isFollowEnabled(), false);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(180deg)");
      setBearing(90);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(180deg)");
    } finally {
      handle.dispose();
    }
  });

  it("preserves manual pans immediately after synchronous easeTo (Cesium) and restores marker direction on clear", () => {
    let clock = 1000;
    const { control, emit } = makeFakeControl({ activeProvider: "mapillary" });
    // Default makeFakeMap completes easeTo synchronously (matching CesiumControlHost).
    const { map, direction, calls, setCenter } = makeFakeMap([-122.42, 37.77], 0);
    const handle = attachStreetViewMapSync({
      app: null,
      control,
      map,
      initialFollow: true,
      now: () => clock,
    });

    try {
      const loc1 = makeLngLat(-122.419, 37.775);
      emit("load", {
        location: loc1,
        imagery: { id: "sync-1", location: loc1, provider: "mapillary", heading: 100 },
        heading: 0,
        loading: false,
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].center, [-122.419, 37.775]);
      assert.equal(calls[0].bearing, 100);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(0deg)");

      // User manually pans only 15ms after synchronous easeTo, then rotates panorama.
      // Because easeTo already completed synchronously, center must NOT snap back.
      clock += 15;
      setCenter([-122.55, 37.88]);
      emit("headingchange", { heading: 140 });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].center, undefined);
      assert.equal(calls[1].bearing, 140);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(0deg)");

      // Clearing street view state restores the uncompensated heading before nulling heading,
      // so turning Follow off afterward never leaves a stale compensated transform behind.
      emit("statechange", { imagery: null, location: null });
      assert.equal(direction.style.transform, "translateX(-50%) rotate(140deg)");
      handle.setFollowEnabled(false);
      assert.equal(direction.style.transform, "translateX(-50%) rotate(140deg)");
    } finally {
      handle.dispose();
    }
  });

  it("disables follow and states the limitation honestly for Google Street View", () => {
    const followEvents: boolean[] = [];
    const { control, panel, emit } = makeFakeControl({ activeProvider: "google" });
    const { map, direction, calls } = makeFakeMap([-122.42, 37.77], 25);
    const handle = attachStreetViewMapSync({
      app: null,
      control,
      map,
      onFollowChange: (enabled) => followEvents.push(enabled),
    });

    try {
      const bar = panel.querySelector<HTMLElement>(".streetview-sync-bar");
      const checkbox = panel.querySelector<HTMLInputElement>(".streetview-sync-checkbox");
      const status = panel.querySelector<HTMLElement>(".streetview-sync-status");
      assert.ok(bar && checkbox && status);
      assert.equal(bar.dataset.syncMode, "unsupported");
      assert.equal(bar.dataset.syncActive, "false");
      assert.equal(checkbox.disabled, true);
      assert.equal(checkbox.checked, false);
      assert.equal(checkbox.getAttribute("aria-disabled"), "true");
      assert.match(status.textContent ?? "", /Google Street View embed does not expose/i);

      // Programmatic enable is refused for unsupported providers.
      handle.setFollowEnabled(true);
      assert.equal(handle.isFollowEnabled(), false);
      assert.equal(checkbox.checked, false);

      // Loading Google imagery retains current behavior: no map movement or arrow override.
      const loc = makeLngLat(-122.4194, 37.7749);
      emit("load", {
        location: loc,
        imagery: { id: "g-1", location: loc, provider: "google" },
        loading: false,
      });
      emit("headingchange", { heading: 120 });
      assert.equal(calls.length, 0);
      assert.equal(direction.style.transform, "");

      // Switching Mapillary (Follow ON) -> Google clears followRequested and notifies host,
      // so returning to Mapillary keeps Follow OFF until the user opts in again.
      emit("providerchange", { activeProvider: "mapillary", imagery: null });
      assert.equal(bar.dataset.syncMode, "full");
      assert.equal(checkbox.disabled, false);

      handle.setFollowEnabled(true);
      assert.equal(handle.isFollowEnabled(), true);
      assert.equal(checkbox.checked, true);
      assert.equal(bar.dataset.syncActive, "true");
      assert.deepEqual(followEvents, [true]);

      emit("providerchange", { activeProvider: "google", imagery: null });
      assert.equal(bar.dataset.syncMode, "unsupported");
      assert.equal(checkbox.disabled, true);
      assert.equal(checkbox.checked, false);
      assert.equal(bar.dataset.syncActive, "false");
      assert.equal(handle.isFollowEnabled(), false);
      assert.deepEqual(followEvents, [true, false]);

      emit("providerchange", { activeProvider: "mapillary", imagery: null });
      assert.equal(bar.dataset.syncMode, "full");
      assert.equal(checkbox.disabled, false);
      assert.equal(checkbox.checked, false);
      assert.equal(handle.isFollowEnabled(), false);
      assert.equal(bar.dataset.syncActive, "false");
    } finally {
      handle.dispose();
    }
  });

  it("handles partial-capability providers (location-only and heading-only) without misleading sync", () => {
    const capabilitiesByProvider: Record<ProviderType, StreetViewSyncCapabilities> = {
      mapillary: { location: true, heading: false },
      google: { location: false, heading: true },
    };

    const { control, panel, emit } = makeFakeControl({ activeProvider: "mapillary" });
    const { map, calls } = makeFakeMap([-122.42, 37.77], 15);
    const handle = attachStreetViewMapSync({
      app: null,
      control,
      map,
      getCapabilities: (provider) => capabilitiesByProvider[provider],
    });

    try {
      const bar = panel.querySelector<HTMLElement>(".streetview-sync-bar");
      const status = panel.querySelector<HTMLElement>(".streetview-sync-status");
      assert.ok(bar && status);

      // Location-only provider: moves center, leaves bearing untouched, discloses limitation.
      assert.equal(bar.dataset.syncMode, "location-only");
      assert.match(status.textContent ?? "", /heading unavailable/i);
      handle.setFollowEnabled(true);
      assert.match(status.textContent ?? "", /Following location only/i);

      const loc = makeLngLat(-122.41, 37.78);
      emit("load", {
        location: loc,
        imagery: { id: "loc-1", location: loc, provider: "mapillary", heading: 210 },
        loading: false,
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].center, [-122.41, 37.78]);
      assert.equal(calls[0].bearing, undefined);

      // Heading-only provider: rotates bearing, leaves center untouched, discloses limitation.
      emit("providerchange", { activeProvider: "google", imagery: null });
      assert.equal(bar.dataset.syncMode, "heading-only");
      assert.match(status.textContent ?? "", /Following heading only/i);

      const loc2 = makeLngLat(-122.4, 37.79);
      emit("load", {
        location: loc2,
        imagery: { id: "hdg-1", location: loc2, provider: "google", heading: 250 },
        loading: false,
      });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].center, undefined);
      assert.equal(calls[1].bearing, 250);
    } finally {
      handle.dispose();
    }
  });

  it("ignores loading/error/collapsed states and prevents re-entrant feedback loops", () => {
    let reentrantEmit: (() => void) | null = null;
    const { control, emit } = makeFakeControl({ activeProvider: "mapillary" });
    const { map, calls } = makeFakeMap([-122.42, 37.77], 0, () => {
      // Simulate a synchronous feedback event fired during easeTo.
      reentrantEmit?.();
    });
    const handle = attachStreetViewMapSync({
      app: null,
      control,
      map,
      initialFollow: true,
    });

    try {
      // Initial map click emits locationchange with loading: true before imagery exists.
      const clicked = makeLngLat(-122.41, 37.78);
      emit("locationchange", { location: clicked, loading: true });
      assert.equal(calls.length, 0);

      // Load panorama and confirm a re-entrant headingchange during easeTo does not recurse.
      reentrantEmit = () => emit("headingchange", { heading: 180 });
      emit("load", {
        location: clicked,
        imagery: { id: "p-1", location: clicked, provider: "mapillary", heading: 45 },
        loading: false,
      });
      reentrantEmit = null;
      assert.equal(calls.length, 1);
      assert.equal(calls[0].bearing, 45);

      // Starting a new click query that ends in error/no-data invalidates the stale panorama.
      emit("locationchange", { location: makeLngLat(-122.39, 37.79), loading: true });
      emit("error", { loading: false, error: "Not found" });
      handle.setFollowEnabled(false);
      handle.setFollowEnabled(true);
      assert.equal(calls.length, 1, "toggling follow on after no-data does not jump to stale pano");

      // Events while collapsed do not move the map, but expanding syncs to the retained panorama.
      emit("load", {
        collapsed: true,
        location: makeLngLat(-122.38, 37.8),
        imagery: {
          id: "p-2",
          location: makeLngLat(-122.38, 37.8),
          provider: "mapillary",
          heading: 90,
        },
        heading: 0,
        loading: false,
      });
      assert.equal(calls.length, 1);

      emit("expand", { collapsed: false });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].kind, "easeTo");
      assert.deepEqual(calls[1].center, [-122.38, 37.8]);
      assert.equal(calls[1].bearing, 90);
    } finally {
      handle.dispose();
    }
  });

  it("integrates with the real StreetViewControl, translates live, hides on Keys, and preserves follow across position moves", () => {
    const saved = new Map<string, string>([["mapillary", "m-token"]]);
    const localeListeners = new Set<(locale: string) => void>();
    let locale = "en";
    const controls: StreetViewControl[] = [];

    const app = {
      addMapControl: (control: StreetViewControl) => {
        controls.push(control);
        return true;
      },
      removeMapControl: (control: StreetViewControl) => {
        control.onRemove();
      },
      credentials: {
        get: (name: string) => saved.get(name) ?? "",
        set: (name: string, value: string) => {
          if (value) saved.set(name, value);
          else saved.delete(name);
          return true;
        },
        location: () => "browser",
      },
      translate: (key: string, fallback: string) =>
        locale === "es" && key === "plugin.maplibre-gl-streetview.followOnMap"
          ? "Seguir en el mapa"
          : fallback,
      onLocaleChange: (listener: (next: string) => void) => {
        localeListeners.add(listener);
        return () => localeListeners.delete(listener);
      },
    } as unknown as GeoLibreAppAPI;

    const mapContainer = doc.createElement("div");
    let mapClickCount = 0;
    mapContainer.addEventListener("click", () => {
      mapClickCount++;
    });
    const mapStub = {
      getContainer: () => mapContainer,
      getCenter: () => ({ lng: 0, lat: 0 }),
      getBearing: () => 0,
      easeTo: () => {},
      jumpTo: () => {},
      on: () => {},
      off: () => {},
      once: () => {},
    };

    plugin.activate(app);
    try {
      const control = controls[0];
      const ctrlEl = control.onAdd(mapStub as never);
      mapContainer.appendChild(ctrlEl);

      const bar = mapContainer.querySelector<HTMLElement>(".streetview-sync-bar");
      const checkbox = mapContainer.querySelector<HTMLInputElement>(".streetview-sync-checkbox");
      const label = mapContainer.querySelector<HTMLElement>(".streetview-sync-label");
      assert.ok(bar && checkbox && label);
      assert.equal(bar.hidden, false);
      assert.equal(checkbox.disabled, false);
      assert.equal(label.textContent, "Follow on map");

      // Clicking the sync bar stops propagation so map click handlers are not triggered.
      bar.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      assert.equal(mapClickCount, 0);

      // Opening the Keys tab hides the sync bar; returning to Mapillary shows it again.
      const keysTab = mapContainer.querySelector<HTMLButtonElement>(
        'button[data-provider="api-keys"]',
      );
      const mapillaryTab = mapContainer.querySelector<HTMLButtonElement>(
        'button[data-provider="mapillary"]',
      );
      assert.ok(keysTab && mapillaryTab);
      keysTab.click();
      assert.equal(bar.hidden, true);
      mapillaryTab.click();
      assert.equal(bar.hidden, false);

      // Live locale changes re-translate the label.
      locale = "es";
      for (const listener of localeListeners) listener("es");
      assert.equal(label.textContent, "Seguir en el mapa");

      // Enable Follow, then move the control to another corner via setMapControlPosition.
      checkbox.checked = true;
      checkbox.dispatchEvent(new dom.window.Event("change"));

      plugin.setMapControlPosition?.(app, "bottom-left");
      const remountedCtrlEl = control.onAdd(mapStub as never);
      mapContainer.appendChild(remountedCtrlEl);

      const remountedCheckbox = mapContainer.querySelector<HTMLInputElement>(
        ".streetview-sync-checkbox",
      );
      assert.ok(remountedCheckbox);
      assert.equal(
        remountedCheckbox.checked,
        true,
        "follow preference persists across dock-corner moves",
      );
    } finally {
      plugin.deactivate?.(app);
    }

    assert.equal(localeListeners.size, 0, "deactivate cleans up locale listeners");

    // Reactivating resets Follow on map back to opt-in off.
    plugin.activate(app);
    try {
      const control = controls[controls.length - 1];
      const ctrlEl = control.onAdd(mapStub as never);
      mapContainer.appendChild(ctrlEl);
      const checkbox = mapContainer.querySelector<HTMLInputElement>(".streetview-sync-checkbox");
      assert.ok(checkbox);
      assert.equal(checkbox.checked, false);
    } finally {
      plugin.deactivate?.(app);
    }
  });
});

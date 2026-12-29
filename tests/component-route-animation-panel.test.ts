import { act, cleanup, fireEvent, i18n, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { GeoLibreAppAPI } from "@geolibre/plugins";
import type { FeatureCollection } from "geojson";
import type { FlightPlan } from "../packages/plugins/src/plugins/route-flight-plan-feature";
import {
  createFakeMediaRecorder,
  createFakeOffscreenCanvas,
  createFakeVideoMap,
  type FakeRecorder,
} from "./helpers/fake-video";

// The panel probes for video support when it loads, so the fakes go in first.
const recorders: FakeRecorder[] = [];
Object.assign(globalThis, { MediaRecorder: createFakeMediaRecorder(recorders) });
Object.assign(HTMLCanvasElement.prototype, { captureStream: () => undefined });

// Loaded after the harness so the panel's CSS imports and Vite globals resolve.
const { RouteAnimationPanel } =
  await import("../apps/geolibre-desktop/src/components/panels/RouteAnimationPanel");
const routeAnimation = await import("@geolibre/plugins/maplibre-route-animation");
const flightTool = await import("@geolibre/plugins/route-flight-plan-tool");

// No map: the panel and its settings work, the marker engine just stays detached.
const noMapApp = {
  getMap: () => null,
  getMapboxMap: () => null,
} as unknown as GeoLibreAppAPI;

afterEach(() => {
  routeAnimation.closeRouteAnimationPanel();
  routeAnimation.setRouteAnimationSettings({
    layerId: null,
    playing: false,
    progress: 0,
    loop: false,
    followCamera: false,
    cameraView: "chase",
  });
  useAppStore.setState({ layers: [] });
});

function layer(id: string, name: string, geometry: unknown): GeoLibreLayer {
  return {
    id,
    name,
    type: "geojson",
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    geojson: {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry }],
    },
  } as unknown as GeoLibreLayer;
}

const trail = layer("trail", "Ridge trail", {
  type: "LineString",
  coordinates: [
    [-83.5, 35.5],
    [-83.4, 35.6],
    [-83.3, 35.7],
  ],
});
const peaks = layer("peaks", "Peaks", {
  type: "Point",
  coordinates: [-83.5, 35.5],
});

function renderPanel() {
  return render(createElement(RouteAnimationPanel, { mapControllerRef: { current: null } }));
}

const layerSelect = () => screen.getAllByRole("combobox")[0] as HTMLSelectElement;
const optionLabels = () => Array.from(layerSelect().options).map((option) => option.textContent);

describe("RouteAnimationPanel", () => {
  it("renders only while the panel is open", () => {
    renderPanel();
    assert.equal(screen.queryByRole("button", { name: "Close" }), null);
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    assert.ok(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    assert.equal(routeAnimation.isRouteAnimationPanelVisible(), false);
    assert.equal(screen.queryByRole("button", { name: "Close" }), null);
  });

  it("offers only line layers and explains when there are none", async () => {
    act(() => useAppStore.setState({ layers: [peaks] }));
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    await waitFor(() => assert.deepEqual(optionLabels(), ["No line layers in the project"]));
    act(() => useAppStore.setState({ layers: [peaks, trail] }));
    await waitFor(() => assert.deepEqual(optionLabels(), ["Select a line layer…", "Ridge trail"]));
  });

  it("selects a route, plays and pauses it, and toggles looping", async () => {
    act(() => useAppStore.setState({ layers: [trail] }));
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    await waitFor(() => assert.equal(optionLabels().length, 2));
    fireEvent.change(layerSelect(), { target: { value: "trail" } });
    assert.equal(routeAnimation.getRouteAnimationSnapshot().layerId, "trail");

    const play = screen.getAllByRole("button", { name: "Play" })[0]!;
    fireEvent.click(play);
    assert.equal(routeAnimation.getRouteAnimationSnapshot().playing, true);
    fireEvent.click(screen.getAllByRole("button", { name: "Pause" })[0]!);
    assert.equal(routeAnimation.getRouteAnimationSnapshot().playing, false);

    const loopBefore = routeAnimation.getRouteAnimationSnapshot().loop;
    fireEvent.click(screen.getByRole("button", { name: "Loop animation" }));
    assert.equal(routeAnimation.getRouteAnimationSnapshot().loop, !loopBefore);
  });

  it("clears the selection when its layer is removed from the project", async () => {
    act(() => useAppStore.setState({ layers: [trail] }));
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    routeAnimation.setRouteAnimationSettings({ layerId: "trail" });
    renderPanel();
    await waitFor(() => assert.equal(layerSelect().value, "trail"));
    act(() => useAppStore.setState({ layers: [] }));
    await waitFor(() => assert.equal(routeAnimation.getRouteAnimationSnapshot().layerId, null));
  });

  it("starts with sharp corners and rounds them with the slider", () => {
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    const slider = screen.getByRole("slider", { name: "Round corners" });
    assert.equal(slider.getAttribute("aria-valuenow"), "0");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    assert.equal(routeAnimation.getRouteAnimationSnapshot().cornerDistance, 5);
    routeAnimation.setRouteAnimationSettings({ cornerDistance: 0 });
  });

  it("collapses to the header", () => {
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    assert.ok(screen.getByRole("button", { name: "Expand" }));
    assert.equal(screen.queryAllByRole("combobox").length, 0);
  });

  it("offers the camera views only while following, and writes the choice", () => {
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    const view = () => screen.queryByRole("combobox", { name: "View" }) as HTMLSelectElement | null;
    assert.equal(view(), null);
    fireEvent.click(screen.getByRole("button", { name: "Follow" }));
    assert.deepEqual(
      Array.from(view()!.options).map((option) => option.textContent),
      ["Chase", "Bird's eye", "Left side", "Right side", "Front", "Orbit", "Sweep", "Pilot"],
    );
    assert.equal(view()!.value, "chase");
    fireEvent.change(view()!, { target: { value: "orbit" } });
    assert.equal(routeAnimation.getRouteAnimationSnapshot().cameraView, "orbit");
    // Only two views can keep the map from turning; the others turn with the route.
    const rotate = () => screen.queryByRole("button", { name: "Rotate to heading" });
    const withRotate = Array.from(view()!.options).flatMap((option) => {
      fireEvent.change(view()!, { target: { value: option.value } });
      return rotate() ? [option.value] : [];
    });
    assert.deepEqual(withRotate, ["chase", "birdseye"]);
  });

  describe("3D aircraft marker", () => {
    const markerSelect = () =>
      screen.getByRole("combobox", { name: "Marker" }) as HTMLSelectElement;
    const chip = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
    const aircraftGroup = () => screen.queryByRole("group", { name: "Aircraft" });
    const urlField = () => screen.queryByLabelText("Model URL") as HTMLInputElement | null;

    afterEach(() => {
      routeAnimation.setRouteAnimationSettings({
        markerStyle: "arrow",
        aircraft: "drone",
        modelUrl: "",
        modelScale: 1,
        modelBank: true,
        modelHeadingOffset: 0,
      });
    });

    function openWithModel() {
      act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
      renderPanel();
      fireEvent.change(markerSelect(), { target: { value: "model" } });
    }

    it("offers 3D aircraft in the marker list and shows the box only for it", () => {
      act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
      renderPanel();
      const labels = Array.from(markerSelect().options).map((o) => o.textContent);
      assert.deepEqual(labels, ["Arrow (heading)", "Point", "None", "3D aircraft"]);
      assert.equal(aircraftGroup(), null);
      assert.equal(screen.queryByRole("button", { name: "Bank in turns" }), null);

      fireEvent.change(markerSelect(), { target: { value: "model" } });
      assert.equal(routeAnimation.getRouteAnimationSnapshot().markerStyle, "model");
      assert.ok(aircraftGroup());
      assert.ok(screen.getByRole("slider", { name: "Size" }));
      assert.ok(chip("Bank in turns"));

      fireEvent.change(markerSelect(), { target: { value: "point" } });
      assert.equal(aircraftGroup(), null);
    });

    it("marks exactly one aircraft chip pressed and writes the choice", () => {
      openWithModel();
      const names = ["Drone", "Plane", "Helicopter", "Custom"];
      const pressed = () => names.filter((n) => chip(n).getAttribute("aria-pressed") === "true");
      assert.deepEqual(pressed(), ["Drone"]);

      fireEvent.click(chip("Helicopter"));
      assert.equal(routeAnimation.getRouteAnimationSnapshot().aircraft, "helicopter");
      assert.deepEqual(pressed(), ["Helicopter"]);

      fireEvent.click(chip("Plane"));
      assert.equal(routeAnimation.getRouteAnimationSnapshot().aircraft, "plane");
      assert.deepEqual(pressed(), ["Plane"]);

      fireEvent.click(chip("Custom"));
      assert.equal(routeAnimation.getRouteAnimationSnapshot().aircraft, "custom");
      assert.deepEqual(pressed(), ["Custom"]);
    });

    it("toggles banking from its chip", () => {
      openWithModel();
      assert.equal(chip("Bank in turns").getAttribute("aria-pressed"), "true");
      fireEvent.click(chip("Bank in turns"));
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelBank, false);
      assert.equal(chip("Bank in turns").getAttribute("aria-pressed"), "false");
    });

    it("shows the model link field only for Custom, with helper text", () => {
      openWithModel();
      assert.equal(urlField(), null);
      fireEvent.click(chip("Custom"));
      const field = urlField();
      assert.ok(field);
      assert.ok(screen.getByText(/Link to a \.glb or \.gltf file/));
      fireEvent.click(chip("Plane"));
      assert.equal(urlField(), null);
    });

    it("stores a valid link and flags one with another scheme without storing it", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      fireEvent.change(urlField()!, {
        target: { value: "https://example.com/plane.glb" },
      });
      fireEvent.blur(urlField()!);
      assert.equal(
        routeAnimation.getRouteAnimationSnapshot().modelUrl,
        "https://example.com/plane.glb",
      );
      assert.equal(screen.queryByRole("alert"), null);

      fireEvent.change(urlField()!, {
        target: { value: "javascript:alert(1)" },
      });
      fireEvent.blur(urlField()!);
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelUrl, "");
      assert.ok(screen.getByRole("alert"));
      assert.equal(urlField()!.getAttribute("aria-invalid"), "true");

      fireEvent.change(urlField()!, {
        target: { value: "https://example.com/b.glb" },
      });
      assert.equal(screen.queryByRole("alert"), null);
    });

    /** Records every distinct modelUrl the settings hold from now on. */
    function watchModelUrl() {
      const seen: string[] = [];
      let last = routeAnimation.getRouteAnimationSnapshot().modelUrl;
      const stop = routeAnimation.subscribeRouteAnimation(() => {
        const next = routeAnimation.getRouteAnimationSnapshot().modelUrl;
        if (next !== last) seen.push(next);
        last = next;
      });
      return { seen, stop };
    }

    const typeCharByChar = (value: string) => {
      for (let i = 1; i <= value.length; i++) {
        fireEvent.change(urlField()!, { target: { value: value.slice(0, i) } });
      }
    };
    const LINK = "https://github.com/opengeos/models/raw/main/plane.glb";

    it("saves a typed link once, on blur, not on every keystroke (I1)", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      const { seen, stop } = watchModelUrl();
      try {
        typeCharByChar(LINK);
        assert.deepEqual(seen, [], "nothing is saved while typing");
        assert.equal(urlField()!.value, LINK);
        fireEvent.blur(urlField()!);
        assert.deepEqual(seen, [LINK]);
      } finally {
        stop();
      }
    });

    it("saves a typed link on Enter (I1)", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      const { seen, stop } = watchModelUrl();
      try {
        typeCharByChar(LINK);
        fireEvent.keyDown(urlField()!, { key: "Enter" });
        assert.deepEqual(seen, [LINK]);
        fireEvent.blur(urlField()!);
        assert.deepEqual(seen, [LINK], "blur after Enter does not save it again");
      } finally {
        stop();
      }
    });

    it("saves a pasted link at once (I1)", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      const { seen, stop } = watchModelUrl();
      try {
        fireEvent.paste(urlField()!, {
          clipboardData: { getData: () => LINK },
        });
        fireEvent.change(urlField()!, { target: { value: LINK } });
        assert.deepEqual(seen, [LINK]);
      } finally {
        stop();
      }
    });

    it("does not save a half-typed link such as https: when the field loses focus (I1)", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      const { seen, stop } = watchModelUrl();
      try {
        typeCharByChar("https:");
        fireEvent.blur(urlField()!);
        assert.deepEqual(seen, []);
        assert.ok(screen.getByRole("alert"));
        assert.equal(urlField()!.value, "https:", "the typed text stays");
      } finally {
        stop();
      }
    });

    it("shows Size as a multiplier for Custom, not metres (I3)", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      assert.equal(screen.getByText("Size").parentElement?.textContent, "Size1×");
      act(() => routeAnimation.setRouteAnimationSettings({ modelScale: 50 }));
      assert.ok(screen.getByText("50×"));
    });

    it("resets Size to 1 when moving between a built-in and Custom, but not between built-ins (I4)", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      act(() => routeAnimation.setRouteAnimationSettings({ modelScale: 200 }));
      fireEvent.click(chip("Plane"));
      assert.equal(routeAnimation.getRouteAnimationSnapshot().aircraft, "plane");
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelScale, 1);

      act(() => routeAnimation.setRouteAnimationSettings({ modelScale: 3 }));
      fireEvent.click(chip("Helicopter"));
      assert.equal(
        routeAnimation.getRouteAnimationSnapshot().modelScale,
        3,
        "built-in to built-in",
      );

      fireEvent.click(chip("Custom"));
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelScale, 1, "built-in to custom");
    });

    it("lets a custom model's nose direction be chosen inside the Custom box only (I6)", () => {
      openWithModel();
      assert.equal(screen.queryByLabelText("Nose direction"), null);
      fireEvent.click(chip("Custom"));
      const nose = screen.getByLabelText("Nose direction") as HTMLSelectElement;
      assert.deepEqual(
        Array.from(nose.options).map((o) => o.textContent),
        ["0°", "90°", "180°", "270°"],
      );
      assert.equal(nose.value, "0");
      fireEvent.change(nose, { target: { value: "180" } });
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelHeadingOffset, 180);
      // The setting holds -180..180, so 270 degrees clockwise is stored as -90.
      fireEvent.change(nose, { target: { value: "270" } });
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelHeadingOffset, -90);
      assert.equal((screen.getByLabelText("Nose direction") as HTMLSelectElement).value, "270");
      fireEvent.click(chip("Plane"));
      assert.equal(screen.queryByLabelText("Nose direction"), null);
    });

    it("replaces a stale invalid draft when a project restores a different model URL", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      typeCharByChar("https:");
      fireEvent.blur(urlField()!);
      assert.equal(urlField()!.value, "https:");
      assert.ok(screen.getByRole("alert"));

      // Simulate loading a project with a saved modelUrl while the panel stays open.
      act(() => routeAnimation.setRouteAnimationSettings({ modelUrl: LINK }));
      assert.equal(urlField()!.value, LINK);
      assert.equal(screen.queryByRole("alert"), null);
    });

    it("displays the stored custom modelScale even above the slider's 100× range", () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      act(() => routeAnimation.setRouteAnimationSettings({ modelScale: 200 }));
      assert.ok(screen.getByText("200×"));
    });

    it("ignores Enter during IME composition and clears a no-op paste before the next keystroke", async () => {
      openWithModel();
      fireEvent.click(chip("Custom"));
      const { seen, stop } = watchModelUrl();
      try {
        fireEvent.change(urlField()!, { target: { value: LINK } });
        fireEvent.keyDown(urlField()!, { key: "Enter", keyCode: 229 });
        assert.deepEqual(seen, [], "IME Enter does not commit");

        // Paste that causes no change should not stick for the next keystroke.
        fireEvent.paste(urlField()!, { clipboardData: { getData: () => "" } });
        await Promise.resolve();
        fireEvent.change(urlField()!, { target: { value: `${LINK}x` } });
        assert.deepEqual(seen, [], "subsequent keystroke is not treated as paste");
      } finally {
        stop();
      }
    });
  });

  describe("flight plan", () => {
    /** A fake MapLibre map and host, enough for the real flight-plan tool to run on. */
    function makeFlightStub() {
      const handlers = new Map<string, Set<(e: unknown) => void>>();
      const layers = new Map<string, FeatureCollection>();
      let next = 0;
      let tool: string | null = null;
      let terrainOn = false;
      const toolListeners = new Set<(t: string | null) => void>();
      const map = {
        on: (ev: string, fn: (e: unknown) => void) => {
          if (!handlers.has(ev)) handlers.set(ev, new Set());
          handlers.get(ev)!.add(fn);
        },
        off: (ev: string, fn: (e: unknown) => void) => handlers.get(ev)?.delete(fn),
        getCanvas: () => ({ style: {} }),
        isStyleLoaded: () => false,
        getSource: () => undefined,
        hasImage: () => true,
        addImage: () => undefined,
        removeImage: () => undefined,
        updateImage: () => undefined,
        getLayer: () => undefined,
        triggerRepaint: () => undefined,
        getTerrain: () => (terrainOn ? { exaggeration: 1, source: "dem" } : null),
        queryTerrainElevation: () => (terrainOn ? 300 : null),
      };
      const fire = (ev: string) => {
        for (const fn of [...(handlers.get(ev) ?? [])]) fn({});
      };
      const app = {
        getMap: () => map,
        getMapboxMap: () => null,
        getActiveMapTool: () => tool,
        onActiveMapToolChange: (cb: (t: string | null) => void) => {
          toolListeners.add(cb);
          return () => toolListeners.delete(cb);
        },
        getLayers: () => [...layers.keys()],
        addGeoJsonLayer: (_n: string, data: FeatureCollection) => {
          const id = `plan-${(next += 1)}`;
          layers.set(id, data);
          return id;
        },
        updateGeoJsonLayer: (id: string, data: FeatureCollection) => {
          if (!layers.has(id)) return false;
          layers.set(id, data);
          return true;
        },
        removeLayer: (id: string) => layers.delete(id),
      } as unknown as GeoLibreAppAPI;
      return {
        app,
        map,
        layers,
        toolListeners,
        setTerrainOn: (on: boolean) => {
          terrainOn = on;
          fire("terrain");
        },
        setTool: (next: string | null) => {
          tool = next;
          for (const cb of [...toolListeners]) cb(next);
        },
        click: (lng: number, lat: number) => {
          for (const fn of handlers.get("click") ?? []) fn({ lngLat: { lng, lat } });
        },
      };
    }

    let stub: ReturnType<typeof makeFlightStub>;
    const plan = () => routeAnimation.getRouteAnimationSnapshot().flightPlan;
    const speed = () => routeAnimation.getRouteAnimationSnapshot().speedMps;
    const btn = (name: string | RegExp) =>
      screen.getByRole("button", { name }) as HTMLButtonElement;
    const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
    const commit = (name: string, value: string) => {
      fireEvent.change(field(name), { target: { value } });
      fireEvent.blur(field(name));
    };
    const settle = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

    const PLAN = {
      points: [
        [0, 0],
        [0, 0.1],
        [0, 0.2],
      ] as [number, number][],
      mode: "agl" as const,
      height: 150,
      takeoffMeters: 500,
      landingMeters: 500,
      segments: [] as { lengthMeters: number; height: number }[],
      transitionMeters: 200,
    };

    function openPanel(flightPlan: FlightPlan | null = null) {
      stub = makeFlightStub();
      routeAnimation.setRouteAnimationSettings({ flightPlan });
      act(() => routeAnimation.openRouteAnimationPanel(stub.app));
      return renderPanel();
    }

    afterEach(() => {
      flightTool.finishFlightPlan();
      routeAnimation.setRouteAnimationSettings({
        flightPlan: null,
        speedMps: 60,
        speedManual: false,
        markerStyle: "arrow",
        aircraft: "drone",
      });
    });

    it("starts planning from Plan flight and finishes on the next click", () => {
      openPanel();
      assert.equal(flightTool.isFlightPlanning(), false);
      fireEvent.click(btn("Plan flight"));
      assert.equal(flightTool.isFlightPlanning(), true);
      assert.equal(btn("Plan flight").getAttribute("aria-pressed"), "true");
      assert.ok(screen.getByText("Click the map to add A, B and stops."));
      fireEvent.click(btn("Plan flight"));
      assert.equal(flightTool.isFlightPlanning(), false);
    });

    it("says A is set and asks for B while the plan has one point", () => {
      openPanel();
      fireEvent.click(btn("Plan flight"));
      act(() => stub.click(10, 10));
      assert.equal(plan()?.points.length, 1);
      assert.ok(screen.getByText("A set. Click B."));
      act(() => stub.click(10, 11));
      assert.equal(screen.queryByText("A set. Click B."), null);
    });

    it("shows the point count and total length of an existing plan", () => {
      openPanel(PLAN);
      assert.ok(screen.getByText("3 points, 22.2 km"));
    });

    it("measures the plan again when the project moves to another body", () => {
      openPanel(PLAN);
      const setBody = (ellipsoidId: string) =>
        act(() => {
          const { preferences, setPreferences } = useAppStore.getState();
          setPreferences({ ...preferences, map: { ...preferences.map, ellipsoidId } });
        });
      setBody("moon");
      const onMoon = screen.queryByText("3 points, 6.1 km");
      setBody("earth");
      assert.ok(onMoon);
      assert.ok(screen.getByText("3 points, 22.2 km"));
    });

    it("hides the plan box until there is a point", () => {
      openPanel();
      assert.equal(screen.queryByLabelText("Height"), null);
      assert.equal(screen.queryByRole("button", { name: "Clear" }), null);
    });

    it("lifts negative heights to 0 when switching back to above ground", () => {
      openPanel({
        ...PLAN,
        mode: "msl",
        height: -100,
        segments: [{ lengthMeters: 1000, height: -200 }],
      });
      fireEvent.change(screen.getByLabelText("Height measured from"), {
        target: { value: "agl" },
      });
      assert.equal(plan()?.mode, "agl");
      assert.equal(plan()?.height, 0);
      assert.equal(plan()?.segments[0].height, 0);
    });

    it("changes the height reference, height and take-off distance", async () => {
      openPanel(PLAN);
      fireEvent.change(screen.getByLabelText("Height measured from"), {
        target: { value: "msl" },
      });
      assert.equal(plan()?.mode, "msl");
      fireEvent.keyDown(screen.getByRole("slider", { name: "Height" }), {
        key: "ArrowRight",
      });
      assert.equal(plan()?.height, 160);
      commit("Take-off distance (m)", "800");
      assert.equal(plan()?.takeoffMeters, 800);
      commit("Landing distance (m)", "300");
      assert.equal(plan()?.landingMeters, 300);
      await settle();
    });

    it("applies the Height slider once on release, not on every drag tick (R1)", async () => {
      openPanel(PLAN);
      const thumb = screen.getByRole("slider", { name: "Height" });
      const root = thumb.closest(".touch-none") as HTMLElement;
      root.getBoundingClientRect = () =>
        ({ left: 0, right: 300, width: 300, top: 0, bottom: 10, height: 10 }) as DOMRect;
      for (const el of [root, thumb]) {
        el.setPointerCapture = () => undefined;
        el.releasePointerCapture = () => undefined;
        el.hasPointerCapture = () => true;
      }
      // The heights the stored plan goes through, one entry per change.
      const heights: (number | undefined)[] = [];
      const unsubscribe = routeAnimation.subscribeRouteAnimation(() => {
        if (heights.at(-1) !== plan()?.height) heights.push(plan()?.height);
      });
      const before = plan()?.height;
      try {
        fireEvent.pointerDown(root, { clientX: 30, pointerId: 1, button: 0 });
        fireEvent.pointerMove(root, { clientX: 90, pointerId: 1 });
        fireEvent.pointerMove(root, { clientX: 150, pointerId: 1 });
        fireEvent.pointerMove(root, { clientX: 210, pointerId: 1 });
        assert.deepEqual(heights, [], "no plan update while dragging");
        assert.equal(plan()?.height, before);
        assert.equal(thumb.getAttribute("aria-valuenow"), "2100", "the thumb follows the drag");
        fireEvent.pointerUp(root, { clientX: 210, pointerId: 1 });
        assert.equal(plan()?.height, 2100);
        assert.deepEqual(heights, [2100], "one update on release");
      } finally {
        unsubscribe();
      }
      await settle();
    });

    it("shows the stretch coverage only once the plan has a path (m1)", async () => {
      const stretches = [{ lengthMeters: 1500, height: 300 }];
      openPanel({ ...PLAN, segments: stretches });
      assert.ok(screen.getByText(/Stretches cover 1.5 of 22.2 km/));
      cleanup();
      openPanel({ ...PLAN, points: [[0, 0]], segments: stretches });
      assert.equal(screen.queryByText(/Stretches cover/), null);
      await settle();
    });

    it("forgets the bound app when the panel closes (m2)", () => {
      openPanel(PLAN);
      assert.ok(routeAnimation.getRouteAnimationApp());
      act(() => routeAnimation.closeRouteAnimationPanel());
      assert.equal(routeAnimation.getRouteAnimationApp(), null);
    });

    it("adds, edits and removes height stretches", async () => {
      openPanel(PLAN);
      fireEvent.click(btn("Add stretch"));
      assert.deepEqual(plan()?.segments, [{ lengthMeters: 1000, height: 150 }]);
      commit("Stretch 1 length (km)", "1.5");
      commit("Stretch 1 height (m)", "300");
      assert.deepEqual(plan()?.segments, [{ lengthMeters: 1500, height: 300 }]);
      fireEvent.click(btn("Add stretch"));
      commit("Stretch 2 length (km)", "0.5");
      commit("Stretch 2 height (m)", "100");
      assert.deepEqual(plan()?.segments, [
        { lengthMeters: 1500, height: 300 },
        { lengthMeters: 500, height: 100 },
      ]);
      assert.ok(
        screen.getByText("Stretches cover 2 of 22.2 km. After that the last height holds."),
      );
      commit("Transition distance (m)", "400");
      assert.equal(plan()?.transitionMeters, 400);
      fireEvent.click(btn("Remove stretch 1"));
      assert.deepEqual(plan()?.segments, [{ lengthMeters: 500, height: 100 }]);
      await settle();
    });

    it("ignores a zero or empty stretch length", async () => {
      openPanel({ ...PLAN, segments: [{ lengthMeters: 1000, height: 200 }] });
      commit("Stretch 1 length (km)", "0");
      assert.deepEqual(plan()?.segments, [{ lengthMeters: 1000, height: 200 }]);
      assert.equal(field("Stretch 1 length (km)").value, "1");
      await settle();
    });

    it("clears the plan", async () => {
      openPanel(PLAN);
      await settle();
      assert.equal(stub.layers.size, 1);
      fireEvent.click(btn("Clear"));
      assert.equal(plan(), null);
      assert.equal(stub.layers.size, 0);
      assert.equal(screen.queryByRole("button", { name: "Clear" }), null);
    });

    it("undoes the last point", async () => {
      openPanel(PLAN);
      fireEvent.click(btn("Undo last point"));
      assert.equal(plan()?.points.length, 2);
      await settle();
    });

    it("shows the no-terrain notice only while the tool reports it", async () => {
      openPanel(PLAN);
      await settle();
      // The fake map has no terrain, so building the layer reports the ground missing.
      assert.equal(flightTool.getFlightPlanGroundMissing(), true);
      assert.ok(screen.getByText("No terrain: heights are measured from sea level."));
    });

    it("hides the no-terrain notice when terrain is turned on, and shows it again when off", async () => {
      openPanel(PLAN);
      await settle();
      const notice = "No terrain: heights are measured from sea level.";
      assert.ok(screen.getByText(notice));
      act(() => stub.setTerrainOn(true));
      assert.equal(screen.queryByText(notice), null);
      act(() => stub.setTerrainOn(false));
      assert.ok(screen.getByText(notice));
    });

    it("builds the layer once when it opens with a saved plan", async () => {
      openPanel(PLAN);
      await settle();
      assert.equal(stub.layers.size, 1);
    });

    it("keeps the planned route when the map is swapped while it plays", async () => {
      openPanel(PLAN);
      await settle();
      const [[id, geojson]] = [...stub.layers];
      const line = { ...trail, id, geojson } as GeoLibreLayer;
      act(() => useAppStore.setState({ layers: [line] }));
      act(() => routeAnimation.setRouteAnimationSettings({ layerId: id, progress: 0.4 }));
      await settle();
      const seconds = routeAnimation.getRouteAnimationDurationSeconds();
      assert.ok(seconds > 0);
      act(() => routeAnimation.setRouteAnimationSettings({ playing: true }));

      // What the shell does on a swap. The panel stays mounted through it.
      const plugin = routeAnimation.maplibreRouteAnimationPlugin;
      const state = plugin.getProjectState?.() as { progress: number };
      stub = makeFlightStub();
      stub.layers.set(id, geojson);
      act(() => {
        plugin.applyProjectState?.(stub.app, state);
        routeAnimation.reattachRouteAnimation(stub.app);
      });
      await settle();
      assert.equal(routeAnimation.getRouteAnimationDurationSeconds(), seconds);
      const after = routeAnimation.getRouteAnimationSnapshot();
      assert.equal(after.layerId, id);
      assert.equal(after.progress, state.progress);
      assert.equal(after.playing, false, "a swap pauses, like opening a project");
      assert.deepEqual([...stub.layers.keys()], [id], "the plan line is not built twice");
    });

    it("stops collecting clicks when the panel unmounts", () => {
      const view = openPanel();
      fireEvent.click(btn("Plan flight"));
      assert.equal(flightTool.isFlightPlanning(), true);
      view.unmount();
      assert.equal(flightTool.isFlightPlanning(), false);
    });

    it("sets the default speed for an aircraft until the speed is changed by hand", () => {
      openPanel();
      fireEvent.change(screen.getByRole("combobox", { name: "Marker" }), {
        target: { value: "model" },
      });
      fireEvent.click(btn("Plane"));
      assert.equal(speed(), 70);
      fireEvent.click(btn("Helicopter"));
      assert.equal(speed(), 40, "the default it applied itself is not a manual change");
      fireEvent.click(btn("Custom"));
      assert.equal(speed(), 40, "Custom leaves the speed alone");
      fireEvent.keyDown(screen.getByRole("slider", { name: "Speed" }), {
        key: "ArrowRight",
      });
      assert.equal(speed(), 41);
      fireEvent.click(btn("Plane"));
      assert.equal(speed(), 41, "a manual speed is kept");
    });

    it("does not take over the route choice or reset progress when it opens (I1)", async () => {
      openPanel(PLAN);
      await settle();
      assert.equal(stub.layers.size, 1);
      cleanup();
      act(() => useAppStore.setState({ layers: [trail] }));
      routeAnimation.setRouteAnimationSettings({ layerId: "trail", progress: 0.4 });
      renderPanel();
      await settle();
      assert.equal(routeAnimation.getRouteAnimationSnapshot().layerId, "trail");
      assert.equal(routeAnimation.getRouteAnimationSnapshot().progress, 0.4);
      act(() => useAppStore.setState({ layers: [] }));
    });

    it("keeps the panel's max-height in step with its position (I3)", () => {
      openPanel();
      const card = screen.getByRole("dialog");
      assert.equal(card.style.maxHeight, "calc(100% - 24px)");
      const header = card.firstElementChild as HTMLElement;
      card.parentElement!.getBoundingClientRect = () => ({ width: 1200, height: 900 }) as DOMRect;
      card.getBoundingClientRect = () => ({ height: 100 }) as DOMRect;
      header.setPointerCapture = () => undefined;
      header.releasePointerCapture = () => undefined;
      fireEvent.pointerDown(header, { clientX: 100, clientY: 20, pointerId: 1 });
      fireEvent.pointerMove(header, { clientX: 100, clientY: 320, pointerId: 1 });
      fireEvent.pointerUp(header, { pointerId: 1 });
      assert.equal(card.style.top, "312px");
      assert.equal(card.style.maxHeight, "calc(100% - 324px)");
    });

    it("hints that clicks are ignored while another map tool is active (I4)", () => {
      openPanel();
      fireEvent.click(btn("Plan flight"));
      const hint = "Turn off Identify or editing to add points";
      assert.equal(screen.queryByText(hint), null);
      act(() => stub.setTool("identify"));
      assert.ok(screen.getByText(hint));
      act(() => stub.setTool(null));
      assert.equal(screen.queryByText(hint), null);
      act(() => stub.setTool("identify"));
      fireEvent.click(btn("Plan flight"));
      assert.equal(screen.queryByText(hint), null, "no hint once planning stops");
      assert.equal(stub.toolListeners.size, 0, "the subscription is dropped");
    });

    it("shows the hint at once when a tool is already active (I4)", () => {
      openPanel();
      act(() => stub.setTool("selection"));
      fireEvent.click(btn("Plan flight"));
      assert.ok(screen.getByText("Turn off Identify or editing to add points"));
    });

    it("disables the Height slider while stretches set the height (m2)", async () => {
      openPanel(PLAN);
      const slider = () => screen.getByRole("slider", { name: "Height" });
      assert.equal(slider().getAttribute("data-disabled"), null);
      assert.equal(screen.queryByText("Stretches set the height"), null);
      fireEvent.click(btn("Add stretch"));
      assert.notEqual(slider().getAttribute("data-disabled"), null);
      assert.ok(screen.getByText("Stretches set the height"));
      fireEvent.click(btn("Remove stretch 1"));
      assert.equal(slider().getAttribute("data-disabled"), null);
      await settle();
    });

    it("formats kilometres for the active language (m4)", async () => {
      openPanel({ ...PLAN, segments: [{ lengthMeters: 1500, height: 300 }] });
      assert.ok(screen.getByText("3 points, 22.2 km"));
      await act(() => i18n.changeLanguage("de"));
      try {
        assert.ok(screen.getByText(/, 22,2 km$/));
        assert.ok(screen.getByText(/1,5 of 22,2 km/));
      } finally {
        await act(() => i18n.changeLanguage("en"));
      }
      await settle();
    });

    it("applies the drone speed when the marker becomes the 3D aircraft, unless set by hand (m5)", () => {
      openPanel();
      assert.equal(speed(), 60);
      fireEvent.change(screen.getByRole("combobox", { name: "Marker" }), {
        target: { value: "model" },
      });
      assert.equal(speed(), 10);
      fireEvent.change(screen.getByRole("combobox", { name: "Marker" }), {
        target: { value: "arrow" },
      });
      fireEvent.keyDown(screen.getByRole("slider", { name: "Speed" }), { key: "ArrowRight" });
      assert.equal(speed(), 11);
      fireEvent.change(screen.getByRole("combobox", { name: "Marker" }), {
        target: { value: "model" },
      });
      assert.equal(speed(), 11, "a speed set by hand is kept");
    });

    it("keeps a manual speed that equals an aircraft default after a reopen", () => {
      openPanel();
      fireEvent.change(screen.getByRole("combobox", { name: "Marker" }), {
        target: { value: "model" },
      });
      fireEvent.keyDown(screen.getByRole("slider", { name: "Speed" }), { key: "ArrowLeft" });
      assert.equal(speed(), 9);
      routeAnimation.setRouteAnimationSettings({ speedMps: 40, speedManual: true });
      cleanup();
      renderPanel();
      fireEvent.change(screen.getByRole("combobox", { name: "Marker" }), {
        target: { value: "model" },
      });
      fireEvent.click(btn("Plane"));
      assert.equal(speed(), 40, "a manual 40 survives the reopen");
    });

    it("keeps a manual speed through a project restore while the panel is open", () => {
      openPanel();
      act(() => {
        routeAnimation.restoreRouteAnimation(stub.app, {
          speedMps: 70,
          speedManual: true,
          markerStyle: "model",
          open: true,
        });
      });
      fireEvent.click(btn("Helicopter"));
      assert.equal(speed(), 70, "the restored manual 70 is kept");
    });

    it("keeps the speed of an older project that has no speedManual key", () => {
      openPanel();
      act(() => {
        routeAnimation.restoreRouteAnimation(stub.app, {
          speedMps: 40,
          markerStyle: "model",
          open: true,
        });
      });
      fireEvent.click(btn("Plane"));
      assert.equal(speed(), 40);
    });

    it("still replaces the helicopter's own speed in a project without the speedManual key", () => {
      openPanel();
      act(() => {
        routeAnimation.restoreRouteAnimation(stub.app, {
          speedMps: 40,
          aircraft: "helicopter",
          markerStyle: "model",
          open: true,
        });
      });
      fireEvent.click(btn("Plane"));
      assert.equal(speed(), 70);
    });

    it("keeps a speed that came from a saved project", () => {
      openPanel();
      act(() => {
        routeAnimation.restoreRouteAnimation(stub.app, {
          speedMps: 25,
          speedManual: true,
          markerStyle: "model",
          open: true,
        });
      });
      fireEvent.click(btn("Plane"));
      assert.equal(speed(), 25);
    });
  });
  describe("route data changes", () => {
    const settle = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

    it("keeps the route when the map is swapped while the layer is being read", async () => {
      let failRead: (error: Error) => void = () => {};
      const reads = [
        Promise.resolve((trail as unknown as { geojson: FeatureCollection }).geojson),
        new Promise<FeatureCollection>((_, reject) => (failRead = reject)),
      ];
      // The first read lists the line layers and the second resolves the route.
      let next = 0;
      const oldMap = { getSource: () => ({ getData: () => reads[next++] }) };
      const mapControllerRef = { current: { getMap: () => oldMap as unknown } };
      const sourceBacked = {
        ...trail,
        geojson: undefined,
        metadata: {
          sourceKind: "maplibre-gl-vector",
          externalNativeLayer: true,
          sourceIds: ["trail-source"],
        },
      } as unknown as GeoLibreLayer;
      act(() => useAppStore.setState({ layers: [sourceBacked] }));
      act(() => {
        routeAnimation.openRouteAnimationPanel(noMapApp);
        routeAnimation.setRouteAnimationSettings({ layerId: "trail" });
        routeAnimation.setRouteAnimationRoute([
          [0, 0],
          [1, 1],
        ]);
      });
      const seconds = routeAnimation.getRouteAnimationDurationSeconds();
      render(createElement(RouteAnimationPanel, { mapControllerRef } as never));
      await settle();
      assert.equal(next, 2, "the panel is reading the layer from the old map");

      mapControllerRef.current = { getMap: () => null };
      failRead(new Error("The map was removed"));
      await settle();
      assert.equal(routeAnimation.getRouteAnimationDurationSeconds(), seconds);
    });

    it("takes the new line when a project with the same layer id is opened", async () => {
      act(() => useAppStore.setState({ layers: [trail] }));
      act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
      renderPanel();
      act(() => routeAnimation.setRouteAnimationSettings({ layerId: "trail" }));
      await settle();
      const before = routeAnimation.getRouteAnimationDurationSeconds();
      const longer = layer("trail", "Ridge trail", {
        type: "LineString",
        coordinates: [
          [-83.5, 35.5],
          [-82.5, 36.5],
        ],
      });
      act(() => {
        useAppStore.setState({ layers: [longer] });
        routeAnimation.restoreRouteAnimation(noMapApp, { open: true, layerId: "trail" });
      });
      await settle();
      assert.ok(routeAnimation.getRouteAnimationDurationSeconds() > before * 2);
    });

    it("brings the route back when the same project is opened again", async () => {
      act(() => useAppStore.setState({ layers: [trail] }));
      act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
      renderPanel();
      act(() => routeAnimation.setRouteAnimationSettings({ layerId: "trail" }));
      await settle();
      const seconds = routeAnimation.getRouteAnimationDurationSeconds();
      assert.ok(seconds > 0);
      act(() => {
        useAppStore.setState((s) => ({ projectGeneration: s.projectGeneration + 1 }));
        routeAnimation.restoreRouteAnimation(noMapApp, { open: true, layerId: "trail" });
      });
      assert.equal(routeAnimation.getRouteAnimationDurationSeconds(), 0, "cleared until resolved");
      await settle();
      assert.equal(routeAnimation.getRouteAnimationDurationSeconds(), seconds);
    });

    // V2: the flight plan layer is rebuilt in place once the terrain loads. The
    // panel used to resolve a layer's route only on selection or layer-set
    // changes, so the aircraft kept flying at the old Z.
    it("moves the aircraft to the new Z when the selected layer's geojson is updated", async () => {
      // Deck layer props are untyped here, as in the engine's own wiring tests.
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const built: { type: string; props: Record<string, any> }[] = [];
      const make = (type: string) =>
        class {
          readonly id: string;
          readonly props: Record<string, any>;
          constructor(props: Record<string, any>) {
            this.id = props.id;
            this.props = props;
            built.push({ type, props });
          }
        };
      /* eslint-enable @typescript-eslint/no-explicit-any */
      const deck = {
        layers: { PathLayer: make("PathLayer"), IconLayer: make("IconLayer") },
        meshLayers: {
          SimpleMeshLayer: make("SimpleMeshLayer"),
          ScenegraphLayer: make("ScenegraphLayer"),
        },
      };
      const map = {
        on: () => undefined,
        off: () => undefined,
        isStyleLoaded: () => false,
        getSource: () => undefined,
        getLayer: () => undefined,
        hasImage: () => false,
        removeSource: () => undefined,
        removeLayer: () => undefined,
        removeImage: () => undefined,
        setLayoutProperty: () => undefined,
        getZoom: () => 20,
        getBearing: () => 0,
        jumpTo: () => undefined,
        getTerrain: () => null,
      };
      const app = {
        getMap: () => map,
        getMapboxMap: () => null,
        getDeckGL: async () => deck,
      } as unknown as GeoLibreAppAPI;
      const withZ = (z: number): FeatureCollection => ({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0, z],
                [0.01, 0, z],
                [0.02, 0, z],
              ],
            },
          },
        ],
      });
      const zLayer = {
        ...layer("zline", "Z line", { type: "Point", coordinates: [0, 0] }),
        style: { ...DEFAULT_LAYER_STYLE, elevation3dEnabled: true },
        geojson: withZ(150),
      } as unknown as GeoLibreLayer;
      const warn = console.warn;
      console.warn = () => undefined;
      try {
        act(() => useAppStore.setState({ layers: [zLayer] }));
        act(() => routeAnimation.openRouteAnimationPanel(app));
        renderPanel();
        await waitFor(() => assert.equal(layerSelect().options.length, 2));
        fireEvent.change(layerSelect(), { target: { value: "zline" } });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
        const modelZ = () =>
          built.filter((b) => b.type === "SimpleMeshLayer").at(-1)?.props.data[0].position[2];
        act(() =>
          routeAnimation.setRouteAnimationSettings({
            markerStyle: "model",
            aircraft: "plane",
            progress: 0.5,
          }),
        );
        await waitFor(() => assert.ok(modelZ() >= 150 && modelZ() < 200, `z ${modelZ()}`));

        act(() => {
          useAppStore.getState().updateLayer("zline", { geojson: withZ(3277) });
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
        act(() => routeAnimation.setRouteAnimationSettings({ progress: 0.55 }));
        await waitFor(() => assert.ok(modelZ() >= 3277, `z ${modelZ()} after the update`));
        assert.equal(routeAnimation.getRouteAnimationSnapshot().progress, 0.55);
      } finally {
        console.warn = warn;
      }
    });
  });
});

describe("RouteAnimationPanel video export", () => {
  const resolution = () => screen.getByLabelText("Resolution") as HTMLSelectElement;
  const frameRate = () => screen.getByLabelText("Frame rate") as HTMLSelectElement;

  it("offers the presets and keeps the choice in the settings", () => {
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    assert.deepEqual(
      Array.from(resolution().options).map((option) => option.textContent),
      ["Screen", "1080p", "720p", "480p", "360p", "180p"],
    );
    assert.deepEqual(
      Array.from(frameRate().options).map((option) => option.textContent),
      ["24 fps", "30 fps", "60 fps"],
    );
    fireEvent.change(resolution(), { target: { value: "1080p" } });
    fireEvent.change(frameRate(), { target: { value: "24" } });
    assert.equal(routeAnimation.getRouteAnimationSnapshot().videoPreset, "1080p");
    assert.equal(routeAnimation.getRouteAnimationSnapshot().videoFps, 24);
  });

  it("records at the chosen size and frame rate and names the file after them", async () => {
    const map = createFakeVideoMap();
    const offscreen = createFakeOffscreenCanvas();
    const suggested: string[] = [];
    const createElementOriginal = document.createElement.bind(document);
    document.createElement = ((tag: string, options?: ElementCreationOptions) =>
      tag === "canvas"
        ? offscreen.canvas
        : createElementOriginal(tag, options)) as typeof document.createElement;
    Object.assign(window, {
      showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) => {
        suggested.push(suggestedName);
        return {
          name: suggestedName,
          createWritable: async () => ({ write: async () => {}, close: async () => {} }),
        };
      },
    });
    try {
      act(() => useAppStore.setState({ layers: [trail] }));
      act(() =>
        routeAnimation.openRouteAnimationPanel({
          getMap: () => map.map,
        } as unknown as GeoLibreAppAPI),
      );
      renderPanel();
      await waitFor(() => assert.equal(layerSelect().options.length, 2));
      fireEvent.change(layerSelect(), { target: { value: "trail" } });
      fireEvent.change(resolution(), { target: { value: "720p" } });
      fireEvent.change(frameRate(), { target: { value: "60" } });
      // The length estimate appears once the layer's line has been resolved.
      await waitFor(() => assert.ok(screen.queryByText(/≈/)));
      recorders.length = 0;
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Save as MP4/ }));
      });
      await waitFor(() => assert.equal(recorders[0]?.started, true));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      });
      await waitFor(() => assert.deepEqual(suggested, ["route-720p-60fps.mp4"]));
      assert.equal(recorders.length, 1);
      const { stream, bitsPerSecond } = recorders[0];
      assert.deepEqual([stream.width, stream.height, stream.fps], [1280, 720, 60]);
      assert.equal(bitsPerSecond, 8_000_000);
      assert.equal(map.map.getPixelRatio(), window.devicePixelRatio);
    } finally {
      document.createElement = createElementOriginal as typeof document.createElement;
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
      act(() => useAppStore.setState({ layers: [] }));
    }
  });
});

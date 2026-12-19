import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { GeoLibreAppAPI } from "@geolibre/plugins";

// Loaded after the harness so the panel's CSS imports and Vite globals resolve.
const { RouteAnimationPanel } =
  await import("../apps/geolibre-desktop/src/components/panels/RouteAnimationPanel");
const routeAnimation = await import("@geolibre/plugins/maplibre-route-animation");

// No map: the panel and its settings work, the marker engine just stays detached.
const noMapApp = { getMap: () => null, getMapboxMap: () => null } as unknown as GeoLibreAppAPI;

afterEach(() => {
  routeAnimation.closeRouteAnimationPanel();
  routeAnimation.setRouteAnimationSettings({
    layerId: null,
    playing: false,
    progress: 0,
    loop: false,
  });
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
const peaks = layer("peaks", "Peaks", { type: "Point", coordinates: [-83.5, 35.5] });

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

  it("collapses to the header", () => {
    act(() => routeAnimation.openRouteAnimationPanel(noMapApp));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    assert.ok(screen.getByRole("button", { name: "Expand" }));
    assert.equal(screen.queryAllByRole("combobox").length, 0);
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
      fireEvent.change(urlField()!, { target: { value: "https://example.com/plane.glb" } });
      fireEvent.blur(urlField()!);
      assert.equal(
        routeAnimation.getRouteAnimationSnapshot().modelUrl,
        "https://example.com/plane.glb",
      );
      assert.equal(screen.queryByRole("alert"), null);

      fireEvent.change(urlField()!, { target: { value: "javascript:alert(1)" } });
      fireEvent.blur(urlField()!);
      assert.equal(routeAnimation.getRouteAnimationSnapshot().modelUrl, "");
      assert.ok(screen.getByRole("alert"));
      assert.equal(urlField()!.getAttribute("aria-invalid"), "true");

      fireEvent.change(urlField()!, { target: { value: "https://example.com/b.glb" } });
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
        fireEvent.paste(urlField()!, { clipboardData: { getData: () => LINK } });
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
      assert.ok(screen.getByText("1×"));
      assert.equal(screen.queryByText(/ m$/), null);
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
});

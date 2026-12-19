import { act, fireEvent, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement, type ComponentProps } from "react";
import { render } from "@testing-library/react";

const { ControlsMenu } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/ControlsMenu");
const { useToolbarPanels } = await import("../apps/geolibre-desktop/src/hooks/useToolbarPanels");
const { createAppAPI } = await import("../apps/geolibre-desktop/src/hooks/usePlugins");
const { setDeploymentPolicy } = await import("../apps/geolibre-desktop/src/lib/deployment-env");
const { DEFAULT_EFFECTS_SETTINGS } =
  await import("../packages/plugins/src/plugins/maplibre-effects");

type Props = ComponentProps<typeof ControlsMenu>;
const noop = () => {};
const app = createAppAPI({ current: null });

function Menu({ directionsActive = false }: { directionsActive?: boolean }) {
  const panels = useToolbarPanels(app);
  const props: Props = {
    chrome: { buttonClass: "", buttonSize: "sm", iconClassName: "", renderLabel: (label) => label },
    controlsVisible: {
      navigation: false,
      fullscreen: false,
      compass: false,
      geolocate: false,
      globe: false,
      terrain: false,
      scale: false,
      attribution: false,
      logo: false,
      "maptoolkit-logo": false,
    },
    panels,
    effectsActive: false,
    layerControlActive: false,
    directionsActive,
    reverseGeocodeActive: false,
    graticuleActive: false,
    cloudsActive: false,
    precipitationActive: false,
    onToggleMapControl: noop,
    onToggleLayerControl: noop,
    onToggleEffects: noop,
    getEffectsSettings: () => ({ ...DEFAULT_EFFECTS_SETTINGS }),
    onPreviewEffectsSettings: noop,
    onCommitEffectsSettings: noop,
    onToggleDirections: noop,
    onToggleReverseGeocode: noop,
    onToggleGraticule: noop,
    onTogglePointerElevation: noop,
    onToggleClouds: noop,
    onTogglePrecipitation: noop,
    onOpenFieldCollection: noop,
    onOpenGpsTracking: noop,
    onOpenRecordTour: noop,
    onOpenRecordVideo: noop,
  };
  return createElement(ControlsMenu, props);
}

it("uses catalog engine capabilities and keeps an unsupported active plugin reachable", async () => {
  useAppStore.getState().setPrimaryRenderer("arcgis");
  const view = render(createElement(Menu));
  fireEvent.keyDown(screen.getByRole("button", { name: "Controls" }), { key: "Enter" });
  const directions = await screen.findByRole("menuitem", { name: "Directions" });
  assert.equal(directions.getAttribute("aria-disabled"), "true");
  assert.notEqual(
    screen.getByRole("menuitem", { name: "Layer control" }).getAttribute("aria-disabled"),
    "true",
  );
  assert.notEqual(
    screen.getByRole("menuitem", { name: "Reverse geocode" }).getAttribute("aria-disabled"),
    "true",
  );
  act(() => useAppStore.getState().setPrimaryRenderer("maplibre"));
  assert.notEqual(
    screen.getByRole("menuitem", { name: "Directions" }).getAttribute("aria-disabled"),
    "true",
  );
  act(() => useAppStore.getState().setPrimaryRenderer("arcgis"));
  view.rerender(createElement(Menu, { directionsActive: true }));
  assert.notEqual(
    screen.getByRole("menuitem", { name: /Directions.*✓/ }).getAttribute("aria-disabled"),
    "true",
  );
  view.unmount();
});

it("hides Components-backed controls and per-plugin Weather children when disabled by policy", async () => {
  useAppStore.getState().setPrimaryRenderer("maplibre");
  try {
    setDeploymentPolicy({
      version: 1,
      plugins: {
        disabledBuiltins: ["maplibre-gl-components", "maplibre-gl-clouds"],
      },
    });
    const view = render(createElement(Menu));
    fireEvent.keyDown(screen.getByRole("button", { name: "Controls" }), { key: "Enter" });

    // Components-backed items are hidden while independent Legend and Minimap stay visible.
    assert.equal(screen.queryByRole("menuitem", { name: "Search" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "Spin globe" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "Colorbar" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "HTML" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "Image" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "Measure" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "Bookmark" }), null);
    assert.equal(screen.queryByRole("menuitem", { name: "View state" }), null);
    assert.ok(await screen.findByRole("menuitem", { name: "Legend" }));
    assert.ok(screen.getByRole("menuitem", { name: "Minimap" }));

    // Weather stays visible when only Clouds is disabled; opening it shows only Precipitation.
    const weatherTrigger = screen.getByRole("menuitem", { name: "Weather" });
    fireEvent.keyDown(weatherTrigger, { key: "ArrowRight" });
    assert.ok(await screen.findByRole("menuitem", { name: "Precipitation" }));
    assert.equal(screen.queryByRole("menuitem", { name: "Clouds" }), null);

    // Disabling both Clouds and Precipitation hides the Weather submenu itself.
    act(() => {
      setDeploymentPolicy({
        version: 1,
        plugins: {
          disabledBuiltins: ["maplibre-gl-clouds", "maplibre-gl-precipitation"],
        },
      });
    });
    assert.equal(screen.queryByRole("menuitem", { name: "Weather" }), null);
    view.unmount();
  } finally {
    setDeploymentPolicy(null);
  }
});

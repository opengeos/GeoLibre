import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import type { MapEngine } from "@geolibre/map";
import { createElement, type RefObject } from "react";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import { geojsonLayer } from "./helpers/layer-fixtures";

const { LazyDialogMount, PixelTimeSeriesControl } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs");
// Loaded up front, so the first render of the lazy component doesn't wait on a cold import.
await import("../apps/geolibre-desktop/src/components/layout/PixelTimeSeriesControl");
const { getPluginManager } = await import("../apps/geolibre-desktop/src/hooks/usePlugins");
const { isPixelTimeSeriesLayer } =
  await import("../apps/geolibre-desktop/src/lib/pixel-time-series-layer");
const { TIME_SLIDER_PLUGIN_ID } = await import("@geolibre/plugins/plugin-ids");
const { registerTemporalLayer } = await import("@geolibre/plugins/temporal-layers");

const TRIGGER = "pixel-time-series-trigger";
const PANEL = "pixel-time-series-panel";

/** Mounts the tool the way DesktopShell does. */
function Shell() {
  const open = useAppStore((state) => state.layers.some(isPixelTimeSeriesLayer));
  return createElement(LazyDialogMount, {
    open,
    children: createElement(PixelTimeSeriesControl, {
      mapControllerRef: { current: null } as RefObject<MapEngine | null>,
      mapReadyGeneration: 1,
    }),
  });
}

it("offers the pixel time series tool once a data cube is on the Time Slider", async () => {
  const manager = getPluginManager();
  const app = {
    addMapControl: () => true,
    removeMapControl: () => {},
    getMapRenderer: () => "maplibre",
  } as unknown as GeoLibreAppAPI;
  const cube = geojsonLayer({
    id: "cube",
    type: "zarr",
    metadata: { timeBinding: { kind: "selector", dimension: "time", min: 0, max: 1 } },
  });
  const unregister = registerTemporalLayer(cube.id, {
    dimension: "time",
    getTimeValues: () => ["2020-01-01", "2021-01-01"],
    setTime: () => {},
    readPointSeries: async (_lngLat, indices) => new Map(indices.map((index) => [index, 1])),
  });
  useAppStore.setState({ layers: [geojsonLayer({ id: "roads" })] });
  const view = render(createElement(Shell));
  try {
    await act(async () => {
      manager.activate(TIME_SLIDER_PLUGIN_ID, app);
      await manager.pendingActivation(TIME_SLIDER_PLUGIN_ID);
    });
    assert.equal(manager.isActive(TIME_SLIDER_PLUGIN_ID), true);
    assert.equal(screen.queryByTestId(TRIGGER), null);

    await act(async () => useAppStore.setState({ layers: [cube] }));
    fireEvent.click(await screen.findByTestId(TRIGGER));
    assert.ok(screen.getByTestId(PANEL));

    // The tool stays mounted without the cube, but shows nothing.
    await act(async () => useAppStore.setState({ layers: [] }));
    await waitFor(() => assert.equal(screen.queryByTestId(PANEL), null));
    assert.equal(screen.queryByTestId(TRIGGER), null);
  } finally {
    view.unmount();
    unregister();
    manager.deactivate(TIME_SLIDER_PLUGIN_ID, app);
  }
});

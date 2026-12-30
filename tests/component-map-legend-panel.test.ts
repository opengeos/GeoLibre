import { act, render, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { IControl, Map as MapLibreMap } from "maplibre-gl";
import { createElement, type RefObject } from "react";
import { geojsonLayer } from "./helpers/layer-fixtures";

const { MapLegendPanel } =
  await import("../apps/geolibre-desktop/src/components/legend/MapLegendPanel");
const { LazyDialogMount, MapLegendPanel: LazyMapLegendPanel } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs");

// What the on-map Legend panel draws. tests/auto-legend.test.ts covers the rows
// it is given.

/** Shows the panel for one layer, and returns the element it is drawn in. */
async function panelOf(layer: GeoLibreLayer): Promise<HTMLElement> {
  const { legend } = useAppStore.getState();
  useAppStore.setState({ layers: [layer], legend: { ...legend, panelVisible: true } });
  const host = document.createElement("div");
  document.body.append(host);
  const engine = {
    addControl: (control: IControl) => {
      host.append(control.onAdd({} as MapLibreMap));
      return true;
    },
    removeControl: () => {},
  };
  await act(async () => {
    render(
      createElement(MapLegendPanel, {
        mapControllerRef: { current: engine } as unknown as RefObject<MapEngine | null>,
        mapReadyGeneration: 1,
      }),
    );
  });
  return host;
}

function arrowsIn(host: HTMLElement): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>("ul ul img")];
}

describe("MapLegendPanel", () => {
  it("sizes a layer's own lines apart from its value arrows", async () => {
    const layer = geojsonLayer({
      opacity: 0.8,
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillOpacity: 0.5,
        proportionalSizeEnabled: true,
        proportionalSizeProperty: "traffic",
        proportionalSizeMinValue: 0,
        proportionalSizeMaxValue: 100,
        proportionalSizeMinRadius: 1,
        proportionalSizeMaxRadius: 8,
        geometryGenerator: "arrow",
        geometryGeneratorArrowProperty: "change",
        geometryGeneratorArrowMaxValue: 8,
        geometryGeneratorArrowMaxLength: 200,
      },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { traffic: 40, change: 5 },
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0],
                [1, 1],
              ],
            },
          },
        ],
      },
    });
    const host = await panelOf(layer);

    const widths = [...host.querySelectorAll("ul ul line")].map((line) =>
      Number(line.getAttribute("stroke-width")),
    );
    assert.deepEqual(widths, [1, 4.5, 8], "as wide as on the map");
    const arrows = arrowsIn(host);
    // The longest arrow fits the panel, and one half as long is half that.
    assert.deepEqual(
      arrows.map((arrow) => arrow.style.width),
      ["50px", "25px"],
    );
    // The layer's opacity, without that of its fill.
    assert.deepEqual(
      arrows.map((arrow) => arrow.parentElement!.style.opacity),
      ["0.8", "0.8"],
    );
  });

  it("draws arrows of the default length as long as the map does", async () => {
    const host = await panelOf(
      geojsonLayer({
        style: {
          ...DEFAULT_LAYER_STYLE,
          geometryGenerator: "arrow",
          geometryGeneratorArrowProperty: "change",
          geometryGeneratorArrowMaxValue: 8,
        },
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { change: 5 },
              geometry: { type: "Point", coordinates: [0, 0] },
            },
          ],
        },
      }),
    );
    // 48 and 24 pixels, and a pixel of light edge at each end.
    assert.deepEqual(
      arrowsIn(host).map((arrow) => arrow.style.width),
      ["50px", "26px"],
    );
  });

  /** The lazy panel mounted the way DesktopShell mounts it, and the element its control lands in. */
  function renderLazyPanel(): HTMLElement {
    const host = document.createElement("div");
    document.body.append(host);
    const engine = {
      addControl: (control: IControl) => {
        host.append(control.onAdd({} as MapLibreMap));
        return true;
      },
      removeControl: (control: IControl) => control.onRemove({} as MapLibreMap),
    };
    const props = {
      mapControllerRef: { current: engine } as unknown as RefObject<MapEngine | null>,
      mapReadyGeneration: 1,
    };
    function Shell() {
      const open = useAppStore((state) => state.legend.panelVisible === true);
      return createElement(LazyDialogMount, {
        open,
        children: createElement(LazyMapLegendPanel, props),
      });
    }
    render(createElement(Shell));
    return host;
  }

  const setVisible = (panelVisible: boolean) =>
    act(async () => {
      const { legend } = useAppStore.getState();
      useAppStore.setState({ legend: { ...legend, panelVisible } });
    });

  it("loads when the panel is first shown, and shows again after it is hidden", async () => {
    useAppStore.setState({ layers: [geojsonLayer({ name: "Roads" })] });
    await setVisible(false);
    const host = renderLazyPanel();
    assert.equal(host.childElementCount, 0);

    await setVisible(true);
    await waitFor(() => assert.match(host.textContent ?? "", /Roads/));
    await setVisible(false);
    assert.equal(host.childElementCount, 0);
    await setVisible(true);
    await waitFor(() => assert.match(host.textContent ?? "", /Roads/));
  });

  it("loads at once in a project that has the panel on", async () => {
    useAppStore.setState({ layers: [geojsonLayer({ name: "Roads" })] });
    await setVisible(true);
    const host = renderLazyPanel();
    await waitFor(() => assert.match(host.textContent ?? "", /Roads/));
  });
});

import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";

const { useEmbedBridge } = await import("../apps/geolibre-desktop/src/hooks/useEmbedBridge");

const HOST_RASTER = "SUkqAAgAAAA=";
const LOCAL_RASTER = "SUkqAAgAAAE=";

function rasterLayer(id: string, embeddedGeoTiff: string): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "raster",
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: { sourceKind: "maplibre-gl-raster", rasterSource: "file", embeddedGeoTiff },
  };
}

describe("embed bridge and embedded rasters", () => {
  const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
  const originalUrl = window.location.href;
  let posted: { type: string; project?: GeoLibreProject }[] = [];
  const host = { postMessage: (message: (typeof posted)[number]) => void posted.push(message) };

  beforeEach(() => {
    posted = [];
    window.history.replaceState(null, "", "?embed=1");
    Object.defineProperty(window, "parent", { configurable: true, value: host });
  });

  afterEach(() => {
    if (originalParent) Object.defineProperty(window, "parent", originalParent);
    window.history.replaceState(null, "", originalUrl);
  });

  const fromHost = (data: unknown) =>
    act(() => {
      // jsdom only accepts a real window as an event source.
      const event = new MessageEvent("message", { data });
      Object.defineProperty(event, "source", { value: host });
      window.dispatchEvent(event);
    });

  it("returns the host's own raster but not one embedded in the app", () => {
    const { unmount } = renderHook(() => useEmbedBridge({ current: null }));
    const project = createEmptyProject("Notebook");
    project.layers = [rasterLayer("host", HOST_RASTER)];
    fromHost({ type: "geolibre:load-project", project, trustedWidget: true });
    act(() =>
      useAppStore.setState(({ layers }) => ({
        layers: [...layers, rasterLayer("local", LOCAL_RASTER)],
      })),
    );
    fromHost({ type: "geolibre:request-state" });
    unmount();

    const layers = posted.findLast(({ type }) => type === "geolibre:state")?.project?.layers;
    assert.deepEqual(
      layers?.map(({ id, metadata }) => [id, metadata.embeddedGeoTiff]),
      [
        ["host", HOST_RASTER],
        ["local", undefined],
      ],
    );
  });
});

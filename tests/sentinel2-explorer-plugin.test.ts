import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { maplibreSentinel2ExplorerPlugin } from "../packages/plugins/src/plugins/maplibre-sentinel2-explorer";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

describe("Sentinel-2 explorer on the Cesium globe", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    // Activation starts loading the MGRS grid; keep the test offline.
    globalThis.fetch = (() => Promise.reject(new Error("offline"))) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("draws its overlays on the control map and binds the view-change re-pick", () => {
    const sources = new Map<string, unknown>();
    const layers = new Set<string>();
    const bound = new Map<string, unknown>();
    const key = (type: string, layerOrFn: unknown) =>
      typeof layerOrFn === "string" ? `${type}:${layerOrFn}` : type;
    const controlMap = {
      getStyle: () => ({ version: 8, sources: {}, layers: [] }),
      getSource: (id: string) => sources.get(id),
      getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
      addSource: (id: string, spec: unknown) => sources.set(id, spec),
      addLayer: (spec: { id: string }) => layers.add(spec.id),
      removeLayer: (id: string) => layers.delete(id),
      removeSource: (id: string) => sources.delete(id),
      getCanvas: () => ({ style: {} }),
      getBounds: () => ({
        getWest: () => -180,
        getSouth: () => -90,
        getEast: () => 180,
        getNorth: () => 90,
      }),
      on: (type: string, layerOrFn: unknown) => bound.set(key(type, layerOrFn), true),
      off: (type: string, layerOrFn: unknown) => bound.delete(key(type, layerOrFn)),
    };
    const app = {
      getMap: () => null,
      getCesiumControlMap: () => controlMap,
    } as unknown as GeoLibreAppAPI;

    maplibreSentinel2ExplorerPlugin.activate(app);
    assert.ok(sources.has("geolibre-s2x-grid"), "the grid source is on the control map");
    assert.ok(layers.has("geolibre-s2x-grid-fill"));
    assert.ok(bound.has("click:geolibre-s2x-grid-fill"), "a tile click selects it");
    assert.ok(bound.has("moveend"), "the globe re-picks its cells after a move");
    assert.ok(bound.has("resize"), "and after the canvas resizes");
    maplibreSentinel2ExplorerPlugin.deactivate?.(app);
    assert.equal(bound.size, 0, "deactivate unbinds from the map it bound to");
    assert.equal(sources.size, 0, "deactivate removes the overlays");
  });
});

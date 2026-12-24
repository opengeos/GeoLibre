import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { Map as MapLibreMap } from "maplibre-gl";
import {
  PaneRasterMirror,
  paneRenderEngine,
  type PaneRasterControl,
  type PaneRasterMirrorDeps,
} from "../packages/plugins/src/plugins/pane-raster-mirror";

function raster(id: string, overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id,
    name: `${id}.tif`,
    type: "cog",
    source: { type: "raster" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      sourceKind: "maplibre-gl-raster",
      externalNativeLayer: true,
      customLayerType: "raster",
      rasterRenderEngine: "cog-tiler-wasm",
      rasterState: { mode: "single", bands: [1], colormap: "viridis" },
      localBytesUrl: `blob:${id}`,
    },
    ...overrides,
  };
}

function setup(overrides: Partial<PaneRasterMirrorDeps> = {}) {
  const calls: string[] = [];
  const order: string[] = [];
  const counts = { mounted: 0, removed: 0 };
  let engine = "cog-tiler-wasm";
  const control = {
    getRasters: () => order.map((id) => ({ id })),
    addRaster: async (source: string, options: { id: string; beforeId?: string }) => {
      order.push(options.id);
      calls.push(`add:${options.id}:${source}:${options.beforeId ?? "top"}`);
      return options.id;
    },
    removeRaster: (id: string) => {
      order.splice(order.indexOf(id), 1);
      calls.push(`remove:${id}`);
    },
    reorderRaster: (id: string, index: number) => {
      order.splice(order.indexOf(id), 1);
      order.splice(index, 0, id);
    },
    setRasterState: (id: string, state: { visible?: boolean; opacity?: number }) =>
      calls.push(`state:${id}:${state.visible}:${state.opacity}`),
    setRasterBeforeId: (id: string, beforeId: string | null) =>
      calls.push(`before:${id}:${beforeId}`),
  } as unknown as PaneRasterControl;
  const mirror = new PaneRasterMirror({} as MapLibreMap, {
    mountControl: async () => {
      counts.mounted += 1;
      return {
        control,
        setEngine: (next: string) => {
          if (next === engine) return;
          engine = next;
          calls.push(`engine:${next}`);
        },
        remove: () => (counts.removed += 1),
      };
    },
    resolveSource: async (layer) => String(layer.metadata.localBytesUrl),
    ...overrides,
  });
  return { mirror, control, calls, order, counts };
}

describe("PaneRasterMirror (#4286)", () => {
  it("mounts no control until the pane shows a raster", async () => {
    const { mirror, calls, counts } = setup();
    await mirror.sync([raster("a", { visible: false }), raster("v", { metadata: {} })]);
    assert.equal(counts.mounted, 0);
    await mirror.sync([raster("a")]);
    assert.equal(counts.mounted, 1);
    assert.deepEqual(calls, ["add:a:blob:a:top"]);
  });

  it("patches visibility, opacity and symbology without reloading", async () => {
    const { mirror, calls } = setup();
    await mirror.sync([raster("a")]);
    calls.length = 0;
    await mirror.sync([raster("a")]);
    assert.deepEqual(calls, []);
    await mirror.sync([raster("a", { opacity: 0.4 })]);
    await mirror.sync([raster("a", { visible: false, opacity: 0.4 })]);
    assert.deepEqual(calls, ["state:a:true:0.4", "state:a:false:0.4"]);
  });

  it("reloads a raster whose data changed and drops one that left the project", async () => {
    const { mirror, calls } = setup();
    const layer = raster("a");
    await mirror.sync([layer]);
    calls.length = 0;
    await mirror.sync([{ ...layer, metadata: { ...layer.metadata, localBytesUrl: "blob:new" } }]);
    await mirror.sync([]);
    assert.deepEqual(calls, ["remove:a", "add:a:blob:new:top", "remove:a"]);
  });

  it("keeps the project's raster order and the pane's beforeId", async () => {
    const { mirror, calls, order } = setup();
    mirror.setBeforeId("a", "roads");
    await mirror.sync([raster("a"), raster("b")]);
    assert.equal(calls[0], "add:a:blob:a:roads");
    await mirror.sync([raster("b"), raster("a")]);
    assert.deepEqual(order, ["b", "a"]);
    calls.length = 0;
    mirror.setBeforeId("a", "roads");
    mirror.setBeforeId("a", undefined);
    assert.deepEqual(calls, ["before:a:null"]);
  });

  it("follows the main map's rendering engine", async () => {
    const { mirror, calls } = setup();
    const layer = raster("a");
    await mirror.sync([layer]);
    calls.length = 0;
    await mirror.sync([
      { ...layer, metadata: { ...layer.metadata, rasterRenderEngine: "maplibre-gl-raster" } },
    ]);
    assert.deepEqual(calls, ["engine:maplibre-gl-raster"]);
  });

  it("draws the other rasters when one source cannot be read", async (t) => {
    t.mock.method(console, "error", () => {});
    const { mirror, order } = setup({
      resolveSource: async (layer) => {
        if (layer.id === "bad") throw new Error("denied");
        return "blob:ok";
      },
    });
    await mirror.sync([raster("bad"), raster("good")]);
    assert.deepEqual(order, ["good"]);
  });

  it("tries an unreadable source once until the raster is hidden or its data changes", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    let attempts = 0;
    const { mirror } = setup({
      resolveSource: async () => {
        attempts += 1;
        throw new Error("denied");
      },
    });
    await mirror.sync([raster("a")]);
    await mirror.sync([raster("a", { opacity: 0.5 })]);
    assert.equal(attempts, 1);
    assert.equal(errors.mock.callCount(), 1);
    await mirror.sync([raster("a", { visible: false })]);
    await mirror.sync([raster("a")]);
    assert.equal(attempts, 2);
    const layer = raster("a");
    await mirror.sync([{ ...layer, metadata: { ...layer.metadata, localBytesUrl: "blob:new" } }]);
    assert.equal(attempts, 3);
  });

  it("reloads a raster that failed to draw once it is hidden and shown", async (t) => {
    t.mock.method(console, "error", () => {});
    const { mirror, control, calls } = setup();
    const add = control.addRaster;
    control.addRaster = async (source, options) => {
      await add(source, options);
      throw new Error("offline");
    };
    await mirror.sync([raster("a")]);
    await new Promise((resolve) => setImmediate(resolve));
    control.addRaster = add;
    calls.length = 0;
    await mirror.sync([raster("a", { opacity: 0.5 })]);
    await mirror.sync([raster("a", { visible: false })]);
    await mirror.sync([raster("a")]);
    assert.deepEqual(calls, ["state:a:true:0.5", "remove:a", "add:a:blob:a:top"]);
  });

  it("retries a raster that was hidden before it failed to draw", async (t) => {
    t.mock.method(console, "error", () => {});
    const { mirror, control, calls } = setup();
    const add = control.addRaster;
    let fail = () => {};
    control.addRaster = async (source, options) => {
      await add(source, options);
      return new Promise<string>((_, reject) => (fail = () => reject(new Error("offline"))));
    };
    await mirror.sync([raster("a")]);
    await mirror.sync([raster("a", { visible: false })]);
    control.addRaster = add;
    fail();
    await new Promise((resolve) => setImmediate(resolve));
    calls.length = 0;
    await mirror.sync([raster("a")]);
    assert.deepEqual(calls, ["add:a:blob:a:top"]);
  });

  it("uses TiTiler only while the main map does, and no GPU on a custom projection", () => {
    assert.equal(paneRenderEngine("titiler", undefined, false), "cog-tiler-wasm");
    assert.equal(paneRenderEngine("titiler", "cog-tiler-wasm", false), "cog-tiler-wasm");
    assert.equal(paneRenderEngine("titiler", "titiler", false), "titiler");
    assert.equal(paneRenderEngine("maplibre-gl-raster", undefined, false), "maplibre-gl-raster");
    assert.equal(
      paneRenderEngine("maplibre-gl-raster", "maplibre-gl-raster", true),
      "cog-tiler-wasm",
    );
  });

  it("keeps updating drawn rasters while another source resolves", async () => {
    let release = (_source: string) => {};
    const { mirror, calls } = setup({
      resolveSource: (layer) =>
        layer.id === "slow"
          ? new Promise<string>((resolve) => (release = resolve))
          : Promise.resolve("blob:a"),
    });
    await mirror.sync([raster("a")]);
    calls.length = 0;
    const settled = mirror.sync([raster("a"), raster("slow")]);
    void mirror.sync([raster("a", { visible: false }), raster("slow", { opacity: 0.2 })]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["state:a:false:1"]);
    release("blob:slow");
    await settled;
    assert.deepEqual(calls, ["state:a:false:1", "add:slow:blob:slow:top"]);
  });

  it("gives a raster added under Cesium or ArcGIS the metadata that orders it", () => {
    const { mirror } = setup();
    const vector = raster("v", { metadata: {} });
    const managed = raster("m");
    managed.metadata.externalDeckLayer = true;
    const [native, same, plain] = mirror.paneLayers([raster("n"), managed, vector]);
    assert.equal(native.metadata.externalDeckLayer, true);
    assert.deepEqual(native.metadata.nativeLayerIds, ["n"]);
    assert.equal(same, managed);
    assert.equal(plain, vector);
  });

  it("draws classes on the GPU engine when no engine was recorded", async () => {
    const { mirror, calls } = setup();
    const layer = raster("a");
    delete layer.metadata.rasterRenderEngine;
    await mirror.sync([layer]);
    calls.length = 0;
    layer.metadata.rasterSymbology = {
      classified: true,
      ramp: "viridis",
      method: "equal-interval",
      classCount: 2,
      breaks: [0, 1, 2],
    };
    await mirror.sync([{ ...layer, metadata: { ...layer.metadata } }]);
    assert.deepEqual(calls, ["engine:maplibre-gl-raster"]);
  });

  it("applies the latest layers when synced while a pass is running", async () => {
    const { mirror, order } = setup();
    void mirror.sync([raster("a")]);
    await mirror.sync([raster("b")]);
    assert.deepEqual(order, ["b"]);
  });

  it("removes a control that finished mounting after the pane closed", async () => {
    const { mirror, counts, calls } = setup();
    const pending = mirror.sync([raster("a")]);
    mirror.destroy();
    await pending;
    assert.equal(counts.removed, 1);
    assert.deepEqual(calls, []);
  });
});

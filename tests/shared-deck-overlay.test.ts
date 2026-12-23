import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ScatterplotLayer } from "@deck.gl/layers";
import type { GeoLibreAppAPI, GeoLibreDeckGL } from "../packages/plugins/src/types";
import {
  ensureSharedDeckOverlay,
  getSharedDeckLoadState,
  clearPluginDeckLayers,
  onSharedDeckDevice,
  setPluginDeckLayers,
  setSharedDeckLayers,
  syncSharedDeckDrawingBuffer,
} from "../packages/plugins/src/plugins/shared-deck-overlay";

// A deck layer stand-in. Only identity/label matter for these assertions.
type FakeLayer = { id: string; isLoaded?: boolean; parent?: FakeLayer };
const layer = (id: string): FakeLayer => ({ id });
const ids = (layers: unknown): string[] => (layers as FakeLayer[]).map((l) => l.id);

// Captures the props handed to the single shared MapboxOverlay so a test can
// read back the aggregated layer list and drive the device callback.
class FakeMapboxOverlay {
  static instances: FakeMapboxOverlay[] = [];
  props: { layers?: FakeLayer[] } = {};
  onDeviceInitialized?: (device: unknown) => void;
  onError?: (error: Error, layer: FakeLayer) => void;
  constructor(props: {
    layers?: FakeLayer[];
    onDeviceInitialized?: (device: unknown) => void;
    onError?: (error: Error, layer: FakeLayer) => void;
  }) {
    this.onDeviceInitialized = props.onDeviceInitialized;
    this.onError = props.onError;
    FakeMapboxOverlay.instances.push(this);
  }
  setProps(props: { layers?: FakeLayer[] }): void {
    this.props = { ...this.props, ...props };
  }
  /** Latest aggregated layer ids pushed to this overlay. */
  layerIds(): string[] {
    return ids(this.props.layers ?? []);
  }
}

const fakeDeckGL = {
  mapbox: { MapboxOverlay: FakeMapboxOverlay },
} as unknown as GeoLibreDeckGL;

// A minimal host: records addMapControl/removeMapControl and hands back a stable
// (or swappable) map so the rebind path can be exercised.
function makeApp(map: object) {
  const state = {
    map,
    added: [] as unknown[],
    removed: [] as unknown[],
    addResult: true,
  };
  const app = {
    getDeckGL: () => Promise.resolve(fakeDeckGL),
    getMap: () => state.map,
    addMapControl: (control: unknown) => {
      if (!state.addResult) return false;
      state.added.push(control);
      return true;
    },
    removeMapControl: (control: unknown) => {
      state.removed.push(control);
    },
  } as unknown as GeoLibreAppAPI;
  return { app, state };
}

// The module is a per-map singleton, so tests share state. Each test clears the
// sources it touches at the end; the first test that binds a map does the mount.
const map1 = { id: "map1" };
const { app } = makeApp(map1);

describe("shared-deck-overlay", () => {
  it("mounts lazily and aggregates sources bottom-to-top (raster < google < deckviz)", async () => {
    FakeMapboxOverlay.instances.length = 0;
    await ensureSharedDeckOverlay(app);
    // No layers yet: the overlay exists but is not mounted (nothing to draw).
    const overlay = FakeMapboxOverlay.instances.at(-1);
    assert.ok(overlay, "overlay is created on ensure");
    assert.deepEqual(overlay?.layerIds(), []);

    // deckviz alone mounts and draws.
    setSharedDeckLayers("deckviz", [layer("d1")] as never);
    assert.deepEqual(overlay?.layerIds(), ["d1"]);

    // Adding raster and google interleaves them UNDER deckviz, in draw order.
    setSharedDeckLayers("raster", [layer("r1")] as never);
    setSharedDeckLayers("google-3d-tiles", [layer("g1")] as never);
    assert.deepEqual(
      overlay?.layerIds(),
      ["r1", "g1", "d1"],
      "raster drawn first (bottom), deckviz last (top)",
    );

    // STAC Search COGs are imagery too, so they sit with the rasters at the
    // bottom rather than above the 3D tiles / vector overlays (#1718).
    setSharedDeckLayers("stac-search", [layer("s1")] as never);
    assert.deepEqual(
      overlay?.layerIds(),
      ["r1", "s1", "g1", "d1"],
      "STAC Search imagery draws with the rasters, under google and deckviz",
    );

    // Cleanup for the next test.
    setSharedDeckLayers("raster", [] as never);
    setSharedDeckLayers("stac-search", [] as never);
    setSharedDeckLayers("google-3d-tiles", [] as never);
    setSharedDeckLayers("deckviz", [] as never);
    assert.deepEqual(overlay?.layerIds(), []);
  });

  it("keeps each source's own order and drops a source when set empty", () => {
    const overlay = FakeMapboxOverlay.instances.at(-1);
    setSharedDeckLayers("raster", [layer("r1"), layer("r2")] as never);
    assert.deepEqual(overlay?.layerIds(), ["r1", "r2"]);

    setSharedDeckLayers("deckviz", [layer("d1")] as never);
    assert.deepEqual(overlay?.layerIds(), ["r1", "r2", "d1"]);

    setSharedDeckLayers("raster", [] as never);
    assert.deepEqual(overlay?.layerIds(), ["d1"], "cleared raster is dropped");

    setSharedDeckLayers("deckviz", [] as never);
  });

  it("forwards the shared Deck device to registered listeners", () => {
    const overlay = FakeMapboxOverlay.instances.at(-1);
    const seen: unknown[] = [];
    const unsubscribe = onSharedDeckDevice((device) => seen.push(device));
    // Device is not ready yet, so nothing fires until the Deck initializes.
    assert.deepEqual(seen, []);

    const fakeDevice = { gl: true };
    overlay?.onDeviceInitialized?.(fakeDevice);
    assert.deepEqual(seen, [fakeDevice], "listener gets the device on init");

    // A listener registered after init is called immediately with the device.
    const late: unknown[] = [];
    const unsubscribeLate = onSharedDeckDevice((device) => late.push(device));
    assert.deepEqual(late, [fakeDevice]);

    unsubscribe();
    unsubscribeLate();
  });

  it("passes a changed drawing buffer size on to the shared Deck", () => {
    const sizes: number[][] = [];
    const canvas = { width: 800, height: 600 };
    const fakeDevice = {
      getDefaultCanvasContext: () => ({
        canvas,
        setDrawingBufferSize: (width: number, height: number) => sizes.push([width, height]),
      }),
    };
    FakeMapboxOverlay.instances.at(-1)?.onDeviceInitialized?.(fakeDevice);
    canvas.width = 1920;
    canvas.height = 1440;
    syncSharedDeckDrawingBuffer();
    assert.deepEqual(sizes, [[1920, 1440]]);
  });

  it("keeps failed subtiles distinct from a successfully loaded parent", (context) => {
    context.mock.method(console, "error", () => {});
    const raster = { id: "raster-readiness", isLoaded: false };
    setSharedDeckLayers("raster", [raster] as never);
    assert.equal(getSharedDeckLoadState(raster.id).loading, true);
    raster.isLoaded = true;
    assert.deepEqual(getSharedDeckLoadState(raster.id), {
      found: true,
      loading: false,
      error: null,
    });
    FakeMapboxOverlay.instances.at(-1)?.onError?.(new Error("Tile failed"), {
      id: "subtile",
      parent: raster,
    });
    // The error survives while the layer stays loaded (a failed tile resolves as
    // loaded but leaves a hole), and clears once the layer fetches again so a
    // transient blip cannot pin readiness at `error` for the layer's whole life.
    assert.equal(getSharedDeckLoadState(raster.id).error, "Tile failed");
    raster.isLoaded = false;
    assert.deepEqual(getSharedDeckLoadState(raster.id), {
      found: true,
      loading: true,
      error: null,
    });
    raster.isLoaded = true;
    assert.equal(getSharedDeckLoadState(raster.id).error, null, "the retry succeeded");
    setSharedDeckLayers("raster", []);
    assert.equal(getSharedDeckLoadState(raster.id).found, false);
    assert.equal(getSharedDeckLoadState(raster.id).error, null);
  });

  it("finds a raster's band-tagged deck layer under its store id", (context) => {
    context.mock.method(console, "error", () => {});
    const raster = { id: "raster-tagged#b1-2-3", isLoaded: false };
    setSharedDeckLayers("raster", [raster] as never);
    assert.deepEqual(getSharedDeckLoadState("raster-tagged"), {
      found: true,
      loading: true,
      error: null,
    });
    raster.isLoaded = true;
    FakeMapboxOverlay.instances.at(-1)?.onError?.(new Error("Tile failed"), {
      id: "subtile",
      parent: raster,
    });
    assert.deepEqual(getSharedDeckLoadState("raster-tagged"), {
      found: true,
      loading: false,
      error: "Tile failed",
    });
    // A sibling id sharing the prefix is not the same layer.
    assert.equal(getSharedDeckLoadState("raster-tag").found, false);
    setSharedDeckLayers("raster", []);
  });

  it("rebinds to a fresh overlay on a new map and re-applies live layers", async () => {
    setSharedDeckLayers("google-3d-tiles", [layer("g1")] as never);
    const before = FakeMapboxOverlay.instances.length;

    // A projection/globe toggle swaps the map: ensure() must build a new overlay
    // and replay the still-registered sources into it.
    const map2 = { id: "map2" };
    const { app: app2 } = makeApp(map2);
    await ensureSharedDeckOverlay(app2);

    assert.equal(
      FakeMapboxOverlay.instances.length,
      before + 1,
      "a fresh overlay is created for the new map",
    );
    const fresh = FakeMapboxOverlay.instances.at(-1);
    assert.deepEqual(
      fresh?.layerIds(),
      ["g1"],
      "the live google layer is replayed into the new overlay",
    );

    setSharedDeckLayers("google-3d-tiles", [] as never);
  });
});

describe("shared-deck-overlay plugin layers", () => {
  // Earlier tests leave the overlay on another map, and a plugin write now
  // rebinds to the host's current one; start each test bound to `app`'s map.
  beforeEach(async () => {
    await ensureSharedDeckOverlay(app);
  });

  it("draws plugin layers after the built-in sources, in the order plugins first set them", () => {
    const overlay = FakeMapboxOverlay.instances.at(-1);
    setPluginDeckLayers(app, "plugin-a", [layer("a1"), layer("a2")] as never);
    setSharedDeckLayers("deckviz", [layer("d1")] as never);
    setSharedDeckLayers("route-anim", [layer("anim")] as never);
    setPluginDeckLayers(app, "plugin-b", [layer("b1")] as never);
    assert.deepEqual(overlay?.layerIds(), ["d1", "anim", "a1", "a2", "b1"]);

    // A plugin replaces only its own list.
    setPluginDeckLayers(app, "plugin-a", [layer("a3")] as never);
    assert.deepEqual(overlay?.layerIds(), ["d1", "anim", "a3", "b1"]);

    // An empty list clears that plugin and leaves the others.
    setPluginDeckLayers(app, "plugin-a", [] as never);
    assert.deepEqual(overlay?.layerIds(), ["d1", "anim", "b1"]);

    clearPluginDeckLayers("plugin-b");
    assert.deepEqual(overlay?.layerIds(), ["d1", "anim"]);
    setSharedDeckLayers("deckviz", [] as never);
    setSharedDeckLayers("route-anim", [] as never);
  });

  it("clearing a plugin that set nothing leaves the overlay untouched", () => {
    const overlay = FakeMapboxOverlay.instances.at(-1);
    setSharedDeckLayers("deckviz", [layer("d1")] as never);
    const before = overlay?.props.layers;
    clearPluginDeckLayers("never-set");
    assert.equal(overlay?.props.layers, before, "no re-render for an unknown plugin");
    setSharedDeckLayers("deckviz", [] as never);
  });

  it("keeps plugin layers across a map rebind", async () => {
    setPluginDeckLayers(app, "plugin-a", [layer("a1")] as never);
    const { app: app3 } = makeApp({ id: "map3" });
    await ensureSharedDeckOverlay(app3);
    assert.deepEqual(FakeMapboxOverlay.instances.at(-1)?.layerIds(), ["a1"]);
    clearPluginDeckLayers("plugin-a");
  });

  it("drops a recorded load error when the plugin removes the layer", () => {
    const overlay = FakeMapboxOverlay.instances.at(-1);
    const plugged = { id: "p1", isLoaded: true };
    setPluginDeckLayers(app, "plugin-a", [plugged] as never);
    overlay?.onError?.(new Error("boom"), plugged);
    assert.equal(getSharedDeckLoadState("p1").error, "boom");
    clearPluginDeckLayers("plugin-a");
    assert.equal(getSharedDeckLoadState("p1").error, null);
  });

  it("hands a rebound overlay fresh copies of retained plugin layers", async () => {
    let clones = 0;
    const original = {
      id: "fresh-1",
      clone: () => {
        clones++;
        return { id: "fresh-1", cloned: true };
      },
    };
    setPluginDeckLayers(app, "plugin-fresh", [original] as never);
    const { app: appFresh } = makeApp({ id: "map-fresh" });
    await ensureSharedDeckOverlay(appFresh);
    assert.equal(clones, 1, "the retained layer is re-instantiated for the new overlay");
    const rendered = FakeMapboxOverlay.instances.at(-1)?.props.layers as unknown[];
    assert.notEqual(rendered[0], original);
    assert.deepEqual(ids(rendered), ["fresh-1"]);
    clearPluginDeckLayers("plugin-fresh");
  });

  it("rebinds when the map was replaced, without re-ensuring on every frame", async () => {
    const { app: appA, state } = makeApp({ id: "map-a" });
    await ensureSharedDeckOverlay(appA);
    const bound = FakeMapboxOverlay.instances.length;
    setPluginDeckLayers(appA, "plugin-a", [layer("a1")] as never);
    setPluginDeckLayers(appA, "plugin-a", [layer("a2")] as never);
    await Promise.resolve();
    assert.equal(FakeMapboxOverlay.instances.length, bound, "same map: no new overlay");

    state.map = { id: "map-b" };
    setPluginDeckLayers(appA, "plugin-a", [layer("a3")] as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(FakeMapboxOverlay.instances.length, bound + 1, "new map: overlay rebound");
    assert.deepEqual(FakeMapboxOverlay.instances.at(-1)?.layerIds(), ["a3"]);
    clearPluginDeckLayers("plugin-a");
  });

  it("skips a layer id another plugin already draws and keeps the owner's load error", (context) => {
    const warn = context.mock.method(console, "warn", () => {});
    const overlay = FakeMapboxOverlay.instances.at(-1);
    const first = { id: "shared-id", isLoaded: true };
    setPluginDeckLayers(app, "plugin-a", [first] as never);
    setPluginDeckLayers(app, "plugin-b", [layer("shared-id"), layer("b-own")] as never);
    assert.deepEqual(overlay?.layerIds(), ["shared-id", "b-own"]);
    assert.equal(overlay?.props.layers?.[0], first, "the first owner keeps the id");
    assert.equal(warn.mock.callCount(), 1);

    overlay?.onError?.(new Error("boom"), first);
    setPluginDeckLayers(app, "plugin-b", [] as never);
    assert.equal(getSharedDeckLoadState("shared-id").error, "boom");
    clearPluginDeckLayers("plugin-a");
  });
  it("does not re-ensure or clone layers per frame where no overlay can exist", async () => {
    let clones = 0;
    const counted = {
      id: "global-1",
      clone: () => {
        clones++;
        return { ...counted };
      },
    };
    let viewLookups = 0;
    const globalView = { type: "3d", viewingMode: "global" };
    const globalApp = {
      getDeckGL: () => Promise.resolve(fakeDeckGL),
      getArcgisView: () => {
        viewLookups++;
        return globalView;
      },
      addMapControl: () => true,
      removeMapControl: () => {},
    } as unknown as GeoLibreAppAPI;
    const overlays = FakeMapboxOverlay.instances.length;
    setPluginDeckLayers(globalApp, "plugin-global", [counted] as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(FakeMapboxOverlay.instances.length, overlays, "no overlay on the global view");
    viewLookups = 0;
    for (let frame = 0; frame < 5; frame++) {
      setPluginDeckLayers(globalApp, "plugin-global", [counted] as never);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(viewLookups, 5, "one map lookup per call, no ensure re-run");
    assert.equal(clones, 0, "nothing is cloned for an overlay that does not exist");
    clearPluginDeckLayers("plugin-global");
  });

  it("lets a built-in that registers a plugin's id later keep it and its load error", (context) => {
    context.mock.method(console, "warn", () => {});
    const overlay = FakeMapboxOverlay.instances.at(-1);
    setPluginDeckLayers(app, "plugin-a", [layer("clash"), layer("a-own")] as never);
    const builtIn = { id: "clash", isLoaded: true };
    setSharedDeckLayers("deckviz", [builtIn] as never);
    assert.deepEqual(overlay?.layerIds(), ["clash", "a-own"]);
    assert.equal(overlay?.props.layers?.[0], builtIn, "the built-in keeps the id");

    overlay?.onError?.(new Error("tile failed"), builtIn);
    clearPluginDeckLayers("plugin-a");
    assert.equal(getSharedDeckLoadState("clash").error, "tile failed");
    setSharedDeckLayers("deckviz", [] as never);
  });

  it("drops a repeated id within one plugin's own list", (context) => {
    const warn = context.mock.method(console, "warn", () => {});
    const overlay = FakeMapboxOverlay.instances.at(-1);
    const first = layer("dup");
    setPluginDeckLayers(app, "plugin-dup", [first, layer("dup")] as never);
    assert.deepEqual(overlay?.layerIds(), ["dup"]);
    assert.equal(overlay?.props.layers?.[0], first);
    assert.equal(warn.mock.callCount(), 1);
    clearPluginDeckLayers("plugin-dup");
  });

  it("re-instantiates a real deck.gl layer with the same id and props on rebind", async () => {
    const original = new ScatterplotLayer({ id: "real-1", data: [], radiusScale: 7 });
    setPluginDeckLayers(app, "plugin-real", [original] as never);
    const { app: appReal } = makeApp({ id: "map-real" });
    await ensureSharedDeckOverlay(appReal);
    const rendered = FakeMapboxOverlay.instances.at(-1)?.props.layers as unknown as Array<
      ScatterplotLayer<unknown>
    >;
    assert.equal(rendered.length, 1);
    assert.notEqual(rendered[0], original, "a new instance, not the finalized one");
    assert.ok(rendered[0] instanceof ScatterplotLayer);
    assert.equal(rendered[0].id, "real-1");
    assert.equal(rendered[0].props.radiusScale, 7);
    assert.equal(rendered[0].internalState, null, "no layer state carried over");
    clearPluginDeckLayers("plugin-real");
  });

  it("pickSharedDeckObject matches explicit companion layer IDs while excluding prefix neighbors", async () => {
    const { pickSharedDeckObject } =
      await import("../packages/plugins/src/plugins/shared-deck-overlay");
    setSharedDeckLayers("deckviz", [layer("elev"), layer("elev-points")] as never);
    const overlay = FakeMapboxOverlay.instances.at(-1) as unknown as {
      pickObject?: (opts: {
        x: number;
        y: number;
        radius?: number;
        layerIds?: string[];
      }) => unknown;
      pickMultipleObjects?: (opts: {
        x: number;
        y: number;
        radius?: number;
        layerIds?: string[];
      }) => unknown[];
    };
    const pointHit = { layer: { id: "elev-points" }, object: { kind: "point-feature" } };
    const neighborHit = { layer: { id: "elev-2" }, object: { kind: "neighbor-feature" } };
    overlay.pickObject = () => neighborHit;
    overlay.pickMultipleObjects = ({ layerIds }) => {
      const results: unknown[] = [neighborHit];
      if (layerIds?.includes("elev-points")) results.push(pointHit);
      return results;
    };

    assert.equal(
      pickSharedDeckObject("elev", { x: 10, y: 20 }),
      null,
      "prefix neighbor elev-2 must never match elev",
    );
    assert.equal(
      pickSharedDeckObject("elev", { x: 10, y: 20 }, 5, ["elev-points"]),
      pointHit,
      "explicit companion root ID elev-points must match",
    );

    delete overlay.pickObject;
    delete overlay.pickMultipleObjects;
    setSharedDeckLayers("deckviz", [] as never);
  });
});

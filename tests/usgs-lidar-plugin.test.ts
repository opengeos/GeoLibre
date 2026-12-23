import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { useAppStore } from "@geolibre/core";
import {
  createMaplibreUsgsLidarPlugin,
  loadDrawsRow,
  maplibreUsgsLidarPlugin,
} from "../packages/plugins/src/plugins/maplibre-usgs-lidar";
import type { GeoLibreAppAPI, GeoLibreRightPanelRegistration } from "../packages/plugins/src/types";

// The plugin forces Mercator for its deck.gl overlay on the 2D engines, and on
// the Cesium globe leaves the projection alone (Mercator would morph the scene
// into 2D) and lets the globe draw the cloud rows instead.

/** A host app on the given renderer whose right panel opens without rendering. */
function fakeApp(renderer: "maplibre" | "cesium"): GeoLibreAppAPI {
  const map = {};
  return {
    getMapRenderer: () => renderer,
    getMap: () => (renderer === "maplibre" ? map : null),
    getCesiumControlMap: () => (renderer === "cesium" ? map : null),
    registerRightPanel: () => () => {},
    openRightPanel: () => true,
    closeRightPanel: () => {},
  } as unknown as GeoLibreAppAPI;
}

function setProjection(projection: "globe" | "mercator"): void {
  const store = useAppStore.getState();
  store.setPreferences({
    ...store.preferences,
    map: { ...store.preferences.map, projection },
  });
}

const projection = () => useAppStore.getState().preferences.map.projection;
const hasCoverageLayer = () =>
  useAppStore.getState().layers.some((layer) => layer.id === "usgs-lidar-3dep-index");

function lifecycleApp(
  options: {
    open?: () => boolean;
    close?: () => void;
  } = {},
) {
  let panel: GeoLibreRightPanelRegistration | undefined;
  let unregisters = 0;
  let closes = 0;
  const app = {
    getMapRenderer: () => "maplibre",
    getMap: () => ({}),
    nativeFetch: (async () => new Response("native")) as typeof fetch,
    registerRightPanel: (registration: GeoLibreRightPanelRegistration) => {
      panel = registration;
      return () => {
        unregisters += 1;
      };
    },
    openRightPanel: () => options.open?.() ?? true,
    closeRightPanel: () => {
      closes += 1;
      options.close?.();
    },
  } as unknown as GeoLibreAppAPI;
  return {
    app,
    panel: () => panel,
    unregisters: () => unregisters,
    closes: () => closes,
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("USGS LiDAR plugin renderer paths", () => {
  const browserFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = browserFetch;
    useAppStore.setState({ layers: [] });
    setProjection("globe");
  });

  it("forces Mercator on MapLibre and restores the projection on deactivate", () => {
    setProjection("globe");
    const app = fakeApp("maplibre");
    maplibreUsgsLidarPlugin.activate(app);
    assert.equal(projection(), "mercator");
    maplibreUsgsLidarPlugin.deactivate?.(app);
    assert.equal(projection(), "globe");
  });

  it("leaves the projection alone on the Cesium globe", () => {
    setProjection("globe");
    const app = fakeApp("cesium");
    assert.notEqual(maplibreUsgsLidarPlugin.activate(app), false, "activates on the globe");
    assert.equal(projection(), "globe");
    maplibreUsgsLidarPlugin.deactivate?.(app);
    assert.equal(projection(), "globe");
  });

  it("hands the sync the globe's row check on Cesium only", async () => {
    const check = () => true;
    let imports = 0;
    const importMap = async () => {
      imports += 1;
      return { isCesiumSupportedLayerType: check };
    };
    assert.equal(await loadDrawsRow(fakeApp("cesium"), importMap), check);
    assert.equal(await loadDrawsRow(fakeApp("maplibre"), importMap), undefined);
    assert.equal(imports, 1, "the map package is not loaded off the globe");
  });

  it("cleans up fetch, projection, layer, and panel registration on normal deactivation", () => {
    const host = lifecycleApp();
    const plugin = createMaplibreUsgsLidarPlugin();

    plugin.activate(host.app);
    assert.notEqual(globalThis.fetch, browserFetch);
    assert.equal(projection(), "mercator");
    assert.equal(hasCoverageLayer(), true);

    plugin.deactivate?.(host.app);
    assert.equal(globalThis.fetch, browserFetch);
    assert.equal(projection(), "globe");
    assert.equal(hasCoverageLayer(), false);
    assert.equal(host.closes(), 1);
    assert.equal(host.unregisters(), 1);
  });

  it("keeps the saved projection and one registration across a repeated activate", () => {
    const host = lifecycleApp();
    const plugin = createMaplibreUsgsLidarPlugin();

    plugin.activate(host.app);
    plugin.activate(host.app);
    assert.equal(projection(), "mercator");
    assert.equal(host.unregisters(), 1, "the first panel registration is released");

    plugin.deactivate?.(host.app);
    assert.equal(globalThis.fetch, browserFetch);
    assert.equal(projection(), "globe");
    assert.equal(hasCoverageLayer(), false);
    assert.equal(host.unregisters(), 2);
  });

  it("rolls back activation when the right panel refuses to open", () => {
    const host = lifecycleApp({ open: () => false });
    const plugin = createMaplibreUsgsLidarPlugin();

    assert.equal(plugin.activate(host.app), false);
    assert.equal(globalThis.fetch, browserFetch);
    assert.equal(projection(), "globe");
    assert.equal(hasCoverageLayer(), false);
    assert.equal(host.unregisters(), 1);
  });

  it("rolls back every activation side effect before rethrowing", () => {
    const activationError = new Error("panel activation failed");
    const host = lifecycleApp({
      open: () => {
        throw activationError;
      },
    });
    const plugin = createMaplibreUsgsLidarPlugin();

    assert.throws(() => plugin.activate(host.app), activationError);
    assert.equal(globalThis.fetch, browserFetch);
    assert.equal(projection(), "globe");
    assert.equal(hasCoverageLayer(), false);
    assert.equal(host.closes(), 1);
    assert.equal(host.unregisters(), 1);
  });

  it("cleans up directly when deferred control loading fails even if panel close throws", async () => {
    const loadError = new Error("control import failed");
    const closeError = new Error("panel close failed");
    const host = lifecycleApp({
      close: () => {
        throw closeError;
      },
    });
    const plugin = createMaplibreUsgsLidarPlugin(async () => {
      throw loadError;
    });
    const logged: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...values: unknown[]) => logged.push(values);
    try {
      plugin.activate(host.app);
      host.panel()?.render({} as HTMLElement);
      await tick();
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(globalThis.fetch, browserFetch);
    assert.equal(projection(), "globe");
    assert.equal(hasCoverageLayer(), false);
    assert.equal(host.closes(), 1);
    assert.equal(host.unregisters(), 1);
    assert.equal(logged.length, 2, "load and cleanup failures are both reported");
  });

  it("ignores a stale load rejection after deactivate and reactivate", async () => {
    let rejectFirstLoad!: (error: Error) => void;
    let calls = 0;
    const host = lifecycleApp();
    const plugin = createMaplibreUsgsLidarPlugin(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_, reject) => {
          rejectFirstLoad = reject;
        });
      }
      return new Promise(() => {});
    });

    plugin.activate(host.app);
    host.panel()?.render({} as HTMLElement);
    plugin.deactivate?.(host.app);

    plugin.activate(host.app);
    const secondFetch = globalThis.fetch;
    assert.notEqual(secondFetch, browserFetch);
    assert.equal(projection(), "mercator");
    assert.equal(hasCoverageLayer(), true);

    rejectFirstLoad(new Error("stale import failure"));
    await tick();

    assert.equal(globalThis.fetch, secondFetch);
    assert.equal(projection(), "mercator");
    assert.equal(hasCoverageLayer(), true);
  });
});

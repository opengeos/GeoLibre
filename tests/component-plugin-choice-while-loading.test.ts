import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import { createEmptyProject } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";

const { usePluginStateRestore } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/usePluginStateRestore");
const { createAppAPI, getPluginManager, usePluginRegistry } =
  await import("../apps/geolibre-desktop/src/hooks/usePlugins");
const { rendererCapabilities } = await import("@geolibre/map");

const ID = "made-up-catalog";
const NO_PLUGINS = { manifestUrls: [], activePluginIds: [], mapControlPositions: {}, settings: {} };
const manager = getPluginManager();
/** An engine that is still without a map when `map` is null. */
const engineWith = (map: object | null) =>
  ({
    kind: "mapbox",
    capabilities: rendererCapabilities("mapbox"),
    getMap: () => null,
    getMapboxMap: () => map,
  }) as unknown as MapEngine;
const mapControllerRef = { current: engineWith(null) };
const app = createAppAPI(mapControllerRef);
const enforceViewerPlugins = () => {};

/**
 * Renders the app's plugin toggle beside its restore hook, with a made-up
 * plugin that loads on demand. The first restore waits for `restore`, the
 * plugin's code for `arrive`.
 */
function renderPlugins() {
  let deliver!: () => void;
  const code = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  manager.registerLazy({
    metadata: {
      id: ID,
      name: "Made-up Catalog",
      version: "1.0.0",
      category: "web-services",
      hooks: [],
    },
    load: async () => {
      await code;
      return {
        id: ID,
        name: "Made-up Catalog",
        version: "1.0.0",
        activate: () => undefined,
        deactivate: () => undefined,
      };
    },
    peek: () => undefined,
  });
  useAppStore.setState({ projectPlugins: NO_PLUGINS });
  const { rerender, result } = renderHook(
    ({ externalPluginsReady }) => {
      usePluginStateRestore({
        mapControllerRef,
        externalPluginsReady,
        enforceViewerPlugins,
        mapReadyGeneration: 1,
        projectGeneration: useAppStore((state) => state.projectGeneration),
        projectUrlSettled: true,
      });
      return usePluginRegistry();
    },
    { initialProps: { externalPluginsReady: false } },
  );
  return {
    toggle: () => act(() => result.current.toggle(ID, app)),
    restore: () => rerender({ externalPluginsReady: true }),
    holdRestore: () => rerender({ externalPluginsReady: false }),
    arrive: () =>
      act(async () => {
        deliver();
        await new Promise((resolve) => setImmediate(resolve));
      }),
  };
}

const saved = () => useAppStore.getState().projectPlugins?.activePluginIds;

describe("a plugin chosen while its code is still loading", () => {
  afterEach(() => {
    manager.unregister(ID, app);
    mapControllerRef.current = engineWith(null);
  });

  it("stays on through the first restore, and is saved once it has loaded", async () => {
    const plugins = renderPlugins();
    plugins.toggle();
    plugins.restore();
    assert.equal(manager.isActive(ID), true);
    assert.deepEqual(saved(), []);

    await plugins.arrive();
    assert.equal(manager.isActive(ID), true);
    assert.deepEqual(saved(), [ID]);
  });

  it("stays on when a peer's edit refreshes the open project", async () => {
    const plugins = renderPlugins();
    plugins.restore();
    plugins.toggle();
    // What a shared session does after it applied a peer's snapshot in place.
    act(() =>
      useAppStore.setState((state) => ({ projectGeneration: state.projectGeneration + 1 })),
    );

    await plugins.arrive();
    assert.equal(manager.isActive(ID), true);
    assert.deepEqual(saved(), [ID]);
  });

  it("follows the last click before the restore", async () => {
    const plugins = renderPlugins();
    plugins.toggle();
    plugins.toggle();
    plugins.restore();
    await plugins.arrive();
    assert.equal(manager.isActive(ID), false);

    manager.unregister(ID, app);
    const again = renderPlugins();
    again.toggle();
    again.toggle();
    again.toggle();
    again.restore();
    await again.arrive();
    assert.equal(manager.isActive(ID), true);
  });

  it("is still switched off by a project opened in the meantime", async () => {
    const plugins = renderPlugins();
    plugins.toggle();
    act(() =>
      useAppStore.getState().loadProject({ ...createEmptyProject(), plugins: NO_PLUGINS }, null),
    );
    plugins.restore();
    assert.equal(manager.isActive(ID), false);

    await plugins.arrive();
    assert.equal(manager.isActive(ID), false);
    assert.deepEqual(saved(), []);
  });

  it("is switched off when its map was replaced before the first restore", async () => {
    mapControllerRef.current = engineWith({});
    const plugins = renderPlugins();
    plugins.toggle();
    mapControllerRef.current = engineWith({});
    plugins.restore();
    assert.equal(manager.isActive(ID), false);

    await plugins.arrive();
    assert.equal(manager.isActive(ID), false);
    assert.deepEqual(saved(), []);
  });

  it("stays on when it was chosen before the map was there", async () => {
    const plugins = renderPlugins();
    plugins.toggle();
    mapControllerRef.current = engineWith({});
    plugins.restore();
    await plugins.arrive();
    assert.equal(manager.isActive(ID), true);
    assert.deepEqual(saved(), [ID]);
  });

  it("is not saved to a project opened before it has loaded", async () => {
    const plugins = renderPlugins();
    plugins.toggle();
    plugins.restore();
    assert.equal(manager.isActive(ID), true);
    plugins.holdRestore();
    act(() =>
      useAppStore.getState().loadProject({ ...createEmptyProject(), plugins: NO_PLUGINS }, null),
    );
    await plugins.arrive();
    assert.deepEqual(saved(), []);

    plugins.restore();
    assert.equal(manager.isActive(ID), false);
  });
});

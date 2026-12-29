import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import { createEmptyProject, type ProjectPluginState } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";

const { usePluginStateRestore } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/usePluginStateRestore");
const { createAppAPI, getPluginManager, usePluginRegistry } =
  await import("../apps/geolibre-desktop/src/hooks/usePlugins");
const { rendererCapabilities } = await import("@geolibre/map");

const ID = "made-up-catalog";
const OWN = "made-up-grid";
const EFFECTS = "maplibre-atmosphere-effects";
const NO_PLUGINS = { manifestUrls: [], activePluginIds: [], mapControlPositions: {}, settings: {} };
const listing = (...activePluginIds: string[]) => ({ ...NO_PLUGINS, activePluginIds });
const manager = getPluginManager();
/** An engine that is still without a map when `map` is null. */
const engineWith = (map: object | null) =>
  ({
    kind: "mapbox",
    capabilities: rendererCapabilities("mapbox"),
    getMap: () => null,
    getMapboxMap: () => map,
    setBuiltInControlVisible: () => true,
  }) as unknown as MapEngine;
const mapControllerRef = { current: engineWith(null) };
const app = createAppAPI(mapControllerRef);
const enforceViewerPlugins = () => {};
let projectLoadCount = 0;

/**
 * Renders the app's plugin toggle beside its restore hook, with a made-up
 * plugin that loads on demand. The first restore waits for `restore`, the
 * plugin's code for `arrive`, or fails to load then with `fails`.
 */
function renderPlugins(
  projectPlugins: ProjectPluginState | null = NO_PLUGINS,
  { exclusiveGroup, fails = false }: { exclusiveGroup?: string; fails?: boolean } = {},
) {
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
      exclusiveGroup,
      hooks: [],
    },
    load: async () => {
      await code;
      if (fails) throw new Error("The plugin's code is gone.");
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
  // The app never counts a load twice, but the store is reset after each test.
  projectLoadCount += 10;
  useAppStore.setState({ projectPlugins, projectLoadCount, isDirty: false });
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
    toggle: (id = ID) => act(() => result.current.toggle(id, app)),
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

describe("a plugin chosen and mounted before the project's plugins are restored", () => {
  const registerOwn = (patch: { sessionScoped?: boolean; exclusiveGroup?: string } = {}) =>
    manager.register({
      id: OWN,
      name: "Made-up Grid",
      version: "1.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
      ...patch,
    });
  const open = (plugins: ProjectPluginState) =>
    act(() => useAppStore.getState().loadProject({ ...createEmptyProject(), plugins }, null));

  afterEach(() => {
    manager.unregister(ID, app);
    manager.unregister(OWN, app);
  });

  it("stays on beside the default plugins, and is saved with them", async () => {
    const defaults = manager.list().flatMap(({ id }) => (manager.isDefaultActive(id) ? [id] : []));
    assert.ok(defaults.length > 0);
    const plugins = renderPlugins(null);
    plugins.toggle();
    await plugins.arrive();
    assert.equal(useAppStore.getState().projectPlugins, null);

    plugins.restore();
    assert.equal(manager.isActive(ID), true);
    assert.deepEqual(saved()?.toSorted(), [...defaults, ID].toSorted());
    assert.equal(useAppStore.getState().isDirty, true);
  });

  it("leaves the plugins of a project alone that opened while it was loading", async () => {
    registerOwn();
    const plugins = renderPlugins();
    plugins.toggle();
    open(listing(OWN));
    await plugins.arrive();
    assert.deepEqual(saved(), [OWN]);

    plugins.restore();
    assert.equal(manager.isActive(ID), false);
    assert.equal(manager.isActive(OWN), true);
    assert.deepEqual(saved(), [OWN]);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("stays on beside the plugins of the linked project it was chosen in", async () => {
    registerOwn();
    const plugins = renderPlugins();
    open(listing(OWN));
    plugins.toggle();
    await plugins.arrive();
    assert.deepEqual(saved(), [OWN]);

    plugins.restore();
    assert.equal(manager.isActive(ID), true);
    assert.equal(manager.isActive(OWN), true);
    assert.deepEqual(saved()?.toSorted(), [ID, OWN].toSorted());
  });

  it("waits for each project's own restore, not only for the first", async () => {
    registerOwn();
    const plugins = renderPlugins();
    plugins.restore();
    plugins.holdRestore();
    open(listing(OWN));
    plugins.toggle();
    await plugins.arrive();
    assert.deepEqual(saved(), [OWN]);

    plugins.restore();
    assert.deepEqual(saved()?.toSorted(), [ID, OWN].toSorted());
  });

  it("stays off when it was switched off again, also if the project lists it", async () => {
    registerOwn();
    const plugins = renderPlugins(listing(ID, OWN));
    plugins.toggle();
    await plugins.arrive();
    plugins.toggle();
    plugins.restore();
    assert.equal(manager.isActive(ID), false);
    assert.deepEqual(saved(), [OWN]);
  });

  it("leaves the project's plugin as the fallback of a newer choice that fails", async () => {
    registerOwn({ exclusiveGroup: "catalogs" });
    const plugins = renderPlugins(listing(OWN), { exclusiveGroup: "catalogs", fails: true });
    plugins.toggle(OWN);
    plugins.toggle();
    plugins.restore();
    assert.equal(manager.isActive(ID), true);
    assert.equal(manager.isActive(OWN), false);

    await plugins.arrive();
    assert.equal(manager.isActive(ID), false);
    assert.equal(manager.isActive(OWN), true);
    assert.deepEqual(manager.getProjectState().activePluginIds, [OWN]);
  });

  it("keeps the settings that the project stores for its own plugins", async () => {
    const plugins = renderPlugins({
      ...NO_PLUGINS,
      settings: { [EFFECTS]: { haloOpacity: 0.25 } },
    });
    plugins.toggle();
    await plugins.arrive();
    plugins.restore();
    assert.deepEqual(saved(), [ID]);
    const effects = useAppStore.getState().projectPlugins?.settings[EFFECTS];
    assert.equal((effects as { haloOpacity: number }).haloOpacity, 0.25);
  });

  it("is switched off by a project opened afterwards", async () => {
    registerOwn();
    const plugins = renderPlugins();
    plugins.toggle();
    await plugins.arrive();
    open(listing(OWN));
    plugins.restore();
    assert.equal(manager.isActive(ID), false);
    assert.deepEqual(saved(), [OWN]);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("is not saved with the previous project's atmosphere", async () => {
    const plugins = renderPlugins();
    manager.applyPluginState(EFFECTS, app, { haloOpacity: 0.25 });
    assert.ok(manager.getProjectState().settings[EFFECTS]);
    open(NO_PLUGINS);
    plugins.toggle();
    await plugins.arrive();
    plugins.restore();
    assert.deepEqual(saved(), [ID]);
    assert.equal(useAppStore.getState().projectPlugins?.settings[EFFECTS], undefined);
  });

  it("changes nothing in the project when it belongs to the session", () => {
    registerOwn({ sessionScoped: true });
    const plugins = renderPlugins();
    plugins.toggle(OWN);
    plugins.restore();
    assert.equal(manager.isActive(OWN), true);
    assert.equal(useAppStore.getState().projectPlugins, NO_PLUGINS);
    assert.equal(useAppStore.getState().isDirty, false);
  });
});

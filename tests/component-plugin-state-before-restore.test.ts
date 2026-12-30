import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type ProjectPluginState,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { GeoLibreMapControlPosition } from "@geolibre/plugins";
import { SWIPE_PLUGIN_ID, TIME_SLIDER_PLUGIN_ID } from "@geolibre/plugins/plugin-ids";

const { usePluginStateRestore } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/usePluginStateRestore");
const {
  activatePluginForAssistant,
  activateTimeSliderForBinding,
  createAppAPI,
  deactivatePluginForLiveMcp,
  getPluginManager,
  usePluginRegistry,
  useSwipeSplitViewExclusivity,
  useTimeSliderAutoClose,
} = await import("../apps/geolibre-desktop/src/hooks/usePlugins");
const { rendererCapabilities } = await import("@geolibre/map");

const A = "made-up-a";
const B = "made-up-b";
const manager = getPluginManager();
const listing = (...activePluginIds: string[]): ProjectPluginState => ({
  manifestUrls: [],
  activePluginIds,
  mapControlPositions: {},
  settings: {},
});
const engineWith = (map: object) =>
  ({
    kind: "mapbox",
    capabilities: rendererCapabilities("mapbox"),
    getMap: () => null,
    getMapboxMap: () => map,
    setBuiltInControlVisible: () => true,
  }) as unknown as MapEngine;
const mapControllerRef = { current: engineWith({}) };
const app = createAppAPI(mapControllerRef);
const enforceViewerPlugins = () => {};
const saved = () => useAppStore.getState().projectPlugins?.activePluginIds;
let projectLoadCount = 0;
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Replaces the plugin with this id by one that only counts its activations. */
function register(id: string) {
  const counts = { on: 0 };
  manager.unregister(id, app);
  manager.register({
    id,
    name: id,
    version: "1.0.0",
    engines: ["maplibre", "mapbox"],
    activate: () => {
      counts.on += 1;
    },
    deactivate: () => undefined,
  });
  return counts;
}

function renderPlugins() {
  // The app never counts a load twice, but the store is reset after each test.
  projectLoadCount += 10;
  useAppStore.setState({ projectLoadCount });
  const hook = renderHook(
    ({ ready, map }) => {
      usePluginStateRestore({
        mapControllerRef,
        externalPluginsReady: ready,
        enforceViewerPlugins,
        mapReadyGeneration: map,
        projectGeneration: useAppStore((state) => state.projectGeneration),
        projectUrlSettled: true,
      });
      useSwipeSplitViewExclusivity(mapControllerRef);
      useTimeSliderAutoClose(mapControllerRef);
      return usePluginRegistry();
    },
    { initialProps: { ready: false, map: 1 } },
  );
  return {
    toggle: (id: string) => act(() => hook.result.current.toggle(id, app)),
    move: (id: string, position: GeoLibreMapControlPosition) =>
      act(() => hook.result.current.setMapControlPosition(id, app, position)),
    restore: () => hook.rerender({ ready: true, map: 1 }),
    holdRestore: () => hook.rerender({ ready: false, map: 1 }),
    replaceMap: () => {
      mapControllerRef.current = engineWith({});
      hook.rerender({ ready: false, map: 2 });
    },
    restoreOnNewMap: () => hook.rerender({ ready: true, map: 2 }),
  };
}

const open = (plugins: ProjectPluginState | null, patch: object = {}) =>
  act(() =>
    useAppStore
      .getState()
      .loadProject({ ...createEmptyProject(), plugins: plugins ?? undefined, ...patch }, null),
  );

const boundLayer: GeoLibreLayer = {
  id: "points",
  name: "points",
  type: "geojson",
  source: { type: "geojson" },
  visible: true,
  opacity: 1,
  style: { ...DEFAULT_LAYER_STYLE },
  metadata: { timeBinding: { property: "date", valueKind: "iso" } },
};

// First in the file: the manager has not restored anything onto a map yet.
describe("the first restore of a session", () => {
  it("puts a plugin on the map that replaced the one it was turned on for", () => {
    mapControllerRef.current = engineWith({});
    const counts = register(A);
    const plugins = renderPlugins();
    plugins.toggle(A);
    plugins.replaceMap();
    plugins.restoreOnNewMap();
    assert.equal(counts.on, 2);
    assert.equal(manager.isActive(A), true);
    manager.unregister(A, app);
  });
});

describe("plugin state before the open project's plugins are restored", () => {
  beforeEach(() => {
    mapControllerRef.current = engineWith({});
    register(A);
    register(B);
  });
  afterEach(() => {
    act(() => useAppStore.getState().setMapGrid(1, 1));
    for (const id of [A, B, SWIPE_PLUGIN_ID, TIME_SLIDER_PLUGIN_ID]) manager.unregister(id, app);
  });

  it("keeps the new project's list when its load closes the Time Slider", () => {
    register(TIME_SLIDER_PLUGIN_ID);
    const plugins = renderPlugins();
    open(listing(A));
    plugins.restore();
    act(() => useAppStore.setState({ layers: [boundLayer] }));
    act(() => activateTimeSliderForBinding(mapControllerRef));
    assert.deepEqual(saved()?.toSorted(), [A, TIME_SLIDER_PLUGIN_ID].toSorted());

    open(listing(B));
    assert.equal(manager.isActive(TIME_SLIDER_PLUGIN_ID), false);
    assert.deepEqual(saved(), [B]);
    assert.equal(useAppStore.getState().isDirty, false);
    assert.equal(manager.isActive(A), false);
    assert.equal(manager.isActive(B), true);
  });

  it("keeps the new project's list when its split view closes Layer Swipe", () => {
    register(SWIPE_PLUGIN_ID);
    const plugins = renderPlugins();
    open(listing(A, SWIPE_PLUGIN_ID));
    plugins.restore();
    plugins.holdRestore();
    act(() => {
      useAppStore.getState().loadProject({ ...createEmptyProject(), plugins: listing(B) }, null);
      useAppStore.setState({
        mapLayout: { ...useAppStore.getState().mapLayout, rows: 1, cols: 2 },
      });
    });
    assert.equal(manager.isActive(SWIPE_PLUGIN_ID), false);
    assert.deepEqual(saved(), [B]);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("still saves that Layer Swipe was closed by split view in the open project", () => {
    register(SWIPE_PLUGIN_ID);
    const plugins = renderPlugins();
    open(listing(A, SWIPE_PLUGIN_ID));
    plugins.restore();
    act(() => useAppStore.getState().setMapGrid(1, 2));
    assert.deepEqual(saved(), [A]);
  });

  it("keeps a plugin the assistant turned on beside the project's own", async () => {
    const plugins = renderPlugins();
    open(listing(B));
    assert.equal(await activatePluginForAssistant(A, mapControllerRef), true);
    assert.deepEqual(saved(), [B]);
    plugins.restore();
    assert.deepEqual(saved()?.toSorted(), [A, B]);
    assert.equal(manager.isActive(B), true);
  });

  it("keeps a plugin the assistant turned on that is still loading", async () => {
    let arrive!: () => void;
    const code = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    manager.unregister(A, app);
    manager.register({
      id: A,
      name: A,
      version: "1.0.0",
      engines: ["maplibre", "mapbox"],
      activate: () => code.then(() => true),
      deactivate: () => undefined,
    });
    const plugins = renderPlugins();
    open(listing(B));
    const activation = activatePluginForAssistant(A, mapControllerRef);
    plugins.restore();
    await act(async () => {
      arrive();
      await settle();
    });
    assert.equal(await activation, true);
    assert.deepEqual(saved()?.toSorted(), [A, B]);
  });

  it("opens the Time Slider of a binding on the map that replaced its first one", async () => {
    let arrive!: () => void;
    const code = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const maps: unknown[] = [];
    manager.unregister(TIME_SLIDER_PLUGIN_ID, app);
    manager.register({
      id: TIME_SLIDER_PLUGIN_ID,
      name: "Time Slider",
      version: "1.0.0",
      engines: ["maplibre", "mapbox"],
      activate: (api) => {
        maps.push(api.getMapboxMap?.());
        return code.then(() => true);
      },
      deactivate: () => undefined,
    });
    const plugins = renderPlugins();
    open(listing(B));
    act(() => useAppStore.setState({ layers: [boundLayer] }));
    act(() => activateTimeSliderForBinding(mapControllerRef));
    plugins.replaceMap();
    plugins.restoreOnNewMap();
    await act(async () => {
      arrive();
      await settle();
    });
    assert.equal(maps.length, 2);
    assert.equal(maps[1], createAppAPI(mapControllerRef).getMapboxMap?.());
    assert.equal(manager.isActive(TIME_SLIDER_PLUGIN_ID), true);
    assert.deepEqual(saved()?.toSorted(), [B, TIME_SLIDER_PLUGIN_ID].toSorted());
  });

  it("keeps off a plugin whose panel was closed", () => {
    const plugins = renderPlugins();
    open(listing(A));
    plugins.restore();
    plugins.holdRestore();
    open(listing(A, B));
    act(() => assert.equal(app.deactivatePlugin?.(A), true));
    assert.deepEqual(saved(), [A, B]);
    plugins.restore();
    assert.equal(manager.isActive(A), false);
    assert.deepEqual(saved(), [B]);
  });

  it("keeps off a plugin Live MCP turned off", async () => {
    const plugins = renderPlugins();
    open(listing(A, B));
    await activatePluginForAssistant(A, mapControllerRef);
    assert.equal(await deactivatePluginForLiveMcp(A, mapControllerRef), false);
    plugins.restore();
    assert.deepEqual(saved(), [B]);
  });

  it("puts a plugin beside the project's own on the map that replaced the one it was turned on for", () => {
    const counts = register(A);
    const plugins = renderPlugins();
    open(listing(B));
    plugins.toggle(A);
    assert.equal(counts.on, 1);
    plugins.replaceMap();
    plugins.restoreOnNewMap();
    assert.equal(counts.on, 2);
    assert.equal(manager.isActive(A), true);
    assert.deepEqual(saved()?.toSorted(), [A, B]);
  });

  for (const [project, stored] of [
    ["the project's list", listing(B)],
    ["a project without plugin state", null],
  ] as const) {
    it(`keeps a control position chosen before the restore of ${project}`, () => {
      let position: GeoLibreMapControlPosition = "top-right";
      manager.unregister(B, app);
      manager.register({
        id: B,
        name: B,
        version: "1.0.0",
        engines: ["maplibre", "mapbox"],
        activate: () => undefined,
        deactivate: () => undefined,
        getMapControlPosition: () => position,
        setMapControlPosition: (_app, next) => {
          position = next;
        },
      });
      const plugins = renderPlugins();
      open(stored);
      plugins.move(B, "bottom-left");
      assert.deepEqual(saved(), stored?.activePluginIds);
      plugins.restore();
      assert.equal(position, "bottom-left");
      assert.equal(useAppStore.getState().projectPlugins?.mapControlPositions[B], "bottom-left");
      if (stored) assert.deepEqual(saved(), [B]);
    });
  }

  it("keeps a plugin that was already loading for the map that replaced the first", async () => {
    const plugins = renderPlugins();
    open(listing());
    plugins.toggle(A);
    plugins.replaceMap();
    let arrive!: () => void;
    const code = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    manager.unregister(B, app);
    manager.register({
      id: B,
      name: B,
      version: "1.0.0",
      engines: ["maplibre", "mapbox"],
      activate: () => code.then(() => true),
      deactivate: () => undefined,
    });
    const activation = activatePluginForAssistant(B, mapControllerRef);
    plugins.restoreOnNewMap();
    await act(async () => {
      arrive();
      await settle();
    });
    assert.equal(await activation, true);
    assert.equal(manager.isActive(B), true);
    assert.deepEqual(saved()?.toSorted(), [A, B]);
  });

  it("saves a control position that the current renderer cannot apply", () => {
    const plugins = renderPlugins();
    let position: GeoLibreMapControlPosition = "top-right";
    manager.unregister(B, app);
    manager.register({
      id: B,
      name: B,
      version: "1.0.0",
      engines: ["mapbox"],
      activate: () => undefined,
      deactivate: () => undefined,
      getMapControlPosition: () => position,
      setMapControlPosition: (_app, next) => {
        position = next;
      },
    });
    open({ ...listing(A), mapControlPositions: { [B]: "top-left" } });
    plugins.move(B, "bottom-left");
    mapControllerRef.current = {
      ...engineWith({}),
      kind: "arcgis",
      capabilities: rendererCapabilities("arcgis"),
    } as MapEngine;
    plugins.restore();
    assert.equal(useAppStore.getState().projectPlugins?.mapControlPositions[B], "bottom-left");
    // What saving the project writes.
    assert.equal(manager.getProjectState().mapControlPositions[B], "bottom-left");
  });

  it("closes Layer Swipe of a project that also has a split view", () => {
    register(SWIPE_PLUGIN_ID);
    const plugins = renderPlugins();
    open(listing(B, SWIPE_PLUGIN_ID));
    act(() => useAppStore.getState().setMapGrid(1, 2));
    plugins.restore();
    assert.equal(manager.isActive(SWIPE_PLUGIN_ID), false);
    assert.deepEqual(saved(), [B]);
  });

  it("keeps a Layer Swipe chosen before the restore, and closes the split view", async () => {
    let arrive!: () => void;
    const code = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    manager.unregister(SWIPE_PLUGIN_ID, app);
    manager.register({
      id: SWIPE_PLUGIN_ID,
      name: "Layer Swipe",
      version: "1.0.0",
      engines: ["maplibre", "mapbox"],
      activate: () => code.then(() => true),
      deactivate: () => undefined,
    });
    const plugins = renderPlugins();
    open(listing(B));
    act(() => useAppStore.getState().setMapGrid(1, 2));
    plugins.toggle(SWIPE_PLUGIN_ID);
    plugins.restore();
    await act(async () => {
      arrive();
      await settle();
    });
    assert.equal(manager.isActive(SWIPE_PLUGIN_ID), true);
    assert.equal(useAppStore.getState().mapLayout.cols, 1);
    assert.deepEqual(saved()?.toSorted(), [B, SWIPE_PLUGIN_ID].toSorted());
  });

  it("does not remount a plugin whose map is still there", () => {
    const counts = register(A);
    const plugins = renderPlugins();
    open(listing(B));
    plugins.toggle(A);
    plugins.restore();
    assert.equal(counts.on, 1);
  });
});

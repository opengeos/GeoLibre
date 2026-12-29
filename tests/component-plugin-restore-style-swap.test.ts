import { useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import type { MapEngine } from "@geolibre/map";
import type { GeoLibreMapControlPosition, GeoLibrePlugin } from "@geolibre/plugins";

const { usePluginStateRestore } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/usePluginStateRestore");
const { rendererCapabilities } = await import("@geolibre/map");
const { createAppAPI, getPluginManager } =
  await import("../apps/geolibre-desktop/src/hooks/usePlugins");

const ID = "style-swap-search";

const makeEngine = () =>
  ({
    kind: "maplibre",
    capabilities: rendererCapabilities("maplibre"),
    getMap: () => null,
  }) as unknown as MapEngine;

const projectPlugins = (settings: Record<string, unknown>) => ({
  manifestUrls: [],
  activePluginIds: [ID],
  mapControlPositions: {},
  settings,
});

/**
 * A basemap change reports the same engine ready again (`mapReadyGeneration`),
 * without a project load. What the user did in a plugin since must stay.
 */
describe("plugin state across a basemap change", () => {
  let live: unknown;
  let activations: number;
  let applied: unknown[];
  let position: GeoLibreMapControlPosition;
  let mapControllerRef: { current: MapEngine };

  const plugin: GeoLibrePlugin = {
    id: ID,
    name: "Style swap search",
    version: "1.0.0",
    clearsStateOnProjectLoad: true,
    activate: () => {
      activations += 1;
    },
    deactivate: () => {},
    getProjectState: () => live,
    applyProjectState: (_app, state) => {
      applied.push(state);
      live = state;
    },
    getMapControlPosition: () => position,
    setMapControlPosition: (_app, next) => {
      position = next;
    },
  };

  const render = () =>
    renderHook(
      ({ ready, project }: { ready: number; project: number }) =>
        usePluginStateRestore({
          mapControllerRef,
          externalPluginsReady: true,
          enforceViewerPlugins: () => {},
          mapReadyGeneration: ready,
          projectGeneration: project,
          projectUrlSettled: true,
        }),
      { initialProps: { ready: 1, project: 1 } },
    );

  beforeEach(() => {
    live = undefined;
    activations = 0;
    applied = [];
    position = "top-right";
    mapControllerRef = { current: makeEngine() };
    getPluginManager().register(plugin);
  });

  afterEach(() => {
    getPluginManager().unregister(ID, createAppAPI(mapControllerRef));
    useAppStore.setState({ projectPlugins: null });
  });

  it("keeps a state the project has not stored", () => {
    useAppStore.setState({ projectPlugins: projectPlugins({}) });
    const hook = render();
    live = { text: "typed after the load" };
    hook.rerender({ ready: 2, project: 1 });
    assert.deepEqual(live, { text: "typed after the load" });
    assert.equal(activations, 1);
    hook.unmount();
  });

  it("keeps changes made since the stored state", () => {
    useAppStore.setState({ projectPlugins: projectPlugins({ [ID]: { text: "stored" } }) });
    const hook = render();
    assert.deepEqual(live, { text: "stored" });
    live = { text: "edited" };
    position = "bottom-left";
    applied = [];
    hook.rerender({ ready: 2, project: 1 });
    assert.deepEqual(live, { text: "edited" });
    assert.equal(position, "bottom-left");
    // Given back once: a plugin may redraw there what the new style dropped.
    assert.deepEqual(applied, [{ text: "edited" }]);
    hook.unmount();
  });

  it("gives a plugin its state back when the project never stored one", () => {
    // Elevation Profile: its line is drawn on the map only from there, and a
    // plugin like it does not ask to be cleared by a project without a state.
    const { clearsStateOnProjectLoad: _, ...unclearedPlugin } = plugin;
    getPluginManager().unregister(ID, createAppAPI(mapControllerRef));
    getPluginManager().register(unclearedPlugin);
    useAppStore.setState({ projectPlugins: projectPlugins({}) });
    const hook = render();
    live = { line: "drawn after the load" };
    applied = [];
    hook.rerender({ ready: 2, project: 1 });
    hook.rerender({ ready: 3, project: 1 });
    assert.deepEqual(applied, [{ line: "drawn after the load" }, { line: "drawn after the load" }]);
    hook.unmount();
  });

  it("does not clear a plugin that has no state to give back", () => {
    useAppStore.setState({ projectPlugins: projectPlugins({ [ID]: { text: "stored" } }) });
    const hook = render();
    live = undefined;
    applied = [];
    hook.rerender({ ready: 2, project: 1 });
    assert.deepEqual(applied, []);
    hook.unmount();
  });

  it("keeps on a plugin the store does not list", async () => {
    useAppStore.setState({ projectPlugins: { ...projectPlugins({}), activePluginIds: [] } });
    const hook = render();
    const manager = getPluginManager();
    assert.equal(manager.isActive(ID), false);
    await manager.activate(ID, createAppAPI(mapControllerRef));
    live = { text: "typed" };
    hook.rerender({ ready: 2, project: 1 });
    assert.equal(manager.isActive(ID), true);
    assert.deepEqual(live, { text: "typed" });
    assert.equal(activations, 1);
    hook.unmount();
  });

  it("still applies the state of another project, and clears it when it has none", () => {
    useAppStore.setState({ projectPlugins: projectPlugins({}) });
    const hook = render();
    live = { text: "first project" };
    useAppStore.setState({ projectPlugins: projectPlugins({ [ID]: { text: "second project" } }) });
    hook.rerender({ ready: 1, project: 2 });
    assert.deepEqual(live, { text: "second project" });
    useAppStore.setState({ projectPlugins: projectPlugins({}) });
    hook.rerender({ ready: 1, project: 3 });
    assert.equal(live, undefined);
    hook.unmount();
  });

  it("keeps the state of a project opened before the style has loaded", () => {
    useAppStore.setState({ projectPlugins: projectPlugins({ [ID]: { text: "first project" } }) });
    const hook = render();
    live = { text: "typed in the first project" };
    // The basemap of the first project is still loading when the second opens.
    useAppStore.setState({ projectPlugins: projectPlugins({ [ID]: { text: "second project" } }) });
    hook.rerender({ ready: 1, project: 2 });
    hook.rerender({ ready: 2, project: 2 });
    assert.deepEqual(live, { text: "second project" });
    hook.unmount();
  });

  it("still restores the plugins onto a new map", () => {
    useAppStore.setState({ projectPlugins: projectPlugins({ [ID]: { text: "stored" } }) });
    const hook = render();
    live = undefined;
    mapControllerRef.current = makeEngine();
    hook.rerender({ ready: 2, project: 1 });
    assert.deepEqual(live, { text: "stored" });
    assert.equal(activations, 2);
    hook.unmount();
  });
});

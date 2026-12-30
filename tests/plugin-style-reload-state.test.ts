import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  __getActiveTimeWindowForTests,
  __setActiveTimeWindowForTests,
  getActiveTimeSliderControl,
  maplibreTimeSliderPlugin,
} from "../packages/plugins/src/plugins/maplibre-time-slider";
import {
  closeRouteAnimationPanel,
  getRouteAnimationSnapshot,
  maplibreRouteAnimationPlugin,
  openRouteAnimationPanel,
  setRouteAnimationRoute,
  setRouteAnimationSettings,
} from "../packages/plugins/src/plugins/maplibre-route-animation";
import { setTimelineRange } from "../packages/plugins/src/time-slider-state";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../packages/plugins/src/types";

const app = {
  getMap: () => null,
  getMapboxMap: () => null,
  getMapRenderer: () => "maplibre",
  addMapControl: () => true,
  removeMapControl: () => {},
} as unknown as GeoLibreAppAPI;

/** What the plugin manager does with an active plugin after a basemap change. */
const reloadStyle = (plugin: GeoLibrePlugin) =>
  plugin.applyProjectState?.(app, plugin.getProjectState?.(), { styleReloaded: true });

describe("a basemap change leaves what a plugin is doing alone", () => {
  afterEach(() => {
    setRouteAnimationSettings({ layerId: null, playing: false, progress: 0 });
    closeRouteAnimationPanel();
    maplibreTimeSliderPlugin.deactivate(app);
    maplibreTimeSliderPlugin.applyProjectState?.(app, null);
  });

  it("keeps a route animation playing, but opens a project paused", () => {
    openRouteAnimationPanel(app);
    setRouteAnimationSettings({ layerId: "trail", playing: true, progress: 0.4 });
    reloadStyle(maplibreRouteAnimationPlugin);
    assert.equal(getRouteAnimationSnapshot().playing, true);
    assert.equal(getRouteAnimationSnapshot().progress, 0.4);

    maplibreRouteAnimationPlugin.applyProjectState?.(
      app,
      maplibreRouteAnimationPlugin.getProjectState?.(),
    );
    assert.equal(getRouteAnimationSnapshot().playing, false);
  });

  it("draws the route marker on the new style", (t) => {
    // Enough of a canvas for the arrow icon to be left out.
    const scope = globalThis as { document?: unknown };
    const { document } = scope;
    t.after(() => (scope.document = document));
    scope.document = { createElement: () => ({ getContext: () => null }) };
    const sources = new Map<string, unknown>();
    const layers = new Set<string>();
    let styleData = () => {};
    const map = {
      on: (event: string, listener: () => void) => {
        if (event === "styledata") styleData = listener;
      },
      off: () => {},
      isStyleLoaded: () => true,
      hasImage: () => true,
      getSource: (id: string) => sources.get(id),
      addSource: (id: string) => sources.set(id, { setData: () => {} }),
      removeSource: (id: string) => sources.delete(id),
      getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
      addLayer: ({ id }: { id: string }) => layers.add(id),
      removeLayer: (id: string) => layers.delete(id),
      setPaintProperty: () => {},
      setLayoutProperty: () => {},
      moveLayer: () => {},
      triggerRepaint: () => {},
      getMaxPitch: () => 85,
    };
    openRouteAnimationPanel({ ...app, getMap: () => map } as unknown as GeoLibreAppAPI);
    setRouteAnimationRoute([
      [0, 0],
      [1, 1],
    ]);
    const drawn = [[...sources.keys()].toSorted(), [...layers].toSorted()];
    assert.ok(layers.size > 0);
    sources.clear();
    layers.clear();
    styleData();
    reloadStyle(maplibreRouteAnimationPlugin);
    assert.deepEqual([[...sources.keys()].toSorted(), [...layers].toSorted()], drawn);
    setRouteAnimationRoute([]);
  });

  it("keeps the selected time range and playback, but clears them for a project", () => {
    maplibreTimeSliderPlugin.activate(app);
    const control = getActiveTimeSliderControl()!;
    control.setRange(new Date("2020-01-01"), new Date("2024-01-01"), undefined, "year");
    control.goTo(new Date("2022-01-01"));
    const timeWindow = { startMs: Date.UTC(2022, 0, 1), endMs: Date.UTC(2023, 0, 1) };
    __setActiveTimeWindowForTests(control, timeWindow);
    control.play();
    const before = control.getConfig();

    let applied = 0;
    const setConfig = control.setConfig.bind(control);
    control.setConfig = (config) => {
      applied += 1;
      setConfig(config);
    };
    reloadStyle(maplibreTimeSliderPlugin);
    assert.equal(applied, 1, "the sources are added to the new style");
    assert.deepEqual(__getActiveTimeWindowForTests(), timeWindow);
    assert.equal(control.getState().isPlaying, true);
    // Among them the range, and the date it plays on from.
    assert.deepEqual(control.getConfig(), before);
    assert.equal(before.currentDate, "2022-01-01T00:00:00.000Z");

    maplibreTimeSliderPlugin.applyProjectState?.(app, maplibreTimeSliderPlugin.getProjectState?.());
    assert.equal(__getActiveTimeWindowForTests(), null);
    assert.equal(control.getState().isPlaying, false);
  });

  it("keeps the time range that a plugin set, but not for a project", () => {
    maplibreTimeSliderPlugin.activate(app);
    const control = getActiveTimeSliderControl()!;
    control.setRange(new Date("2020-01-01"), new Date("2024-01-01"), undefined, "year");
    const [start, end] = [new Date("2022-03-01"), new Date("2022-04-01")];
    assert.equal(setTimelineRange({ start, end }), true);
    reloadStyle(maplibreTimeSliderPlugin);
    assert.deepEqual([control.getState().startDate, control.getState().endDate], [start, end]);

    maplibreTimeSliderPlugin.applyProjectState?.(app, maplibreTimeSliderPlugin.getProjectState?.());
    assert.deepEqual(control.getState().startDate, new Date("2020-01-01"));
  });

  it("does not start a time slider again that closed while its sources were added", () => {
    maplibreTimeSliderPlugin.activate(app);
    const control = getActiveTimeSliderControl()!;
    control.setRange(new Date("2020-01-01"), new Date("2024-01-01"), undefined, "year");
    control.play();
    const setConfig = control.setConfig.bind(control);
    control.setConfig = (config) => {
      setConfig(config);
      maplibreTimeSliderPlugin.deactivate(app);
    };
    reloadStyle(maplibreTimeSliderPlugin);
    assert.equal(getActiveTimeSliderControl(), null);
    assert.equal(control.getState().isPlaying, false);
  });

  it("is told apart from a project load by the plugin manager", () => {
    const calls: unknown[][] = [];
    const manager = new PluginManager();
    manager.register({
      id: "made-up",
      name: "Made-up",
      version: "1.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
      getProjectState: () => ({ live: true }),
      applyProjectState: (_app, ...args) => {
        calls.push(args);
      },
    });
    const state = {
      manifestUrls: [],
      activePluginIds: ["made-up"],
      mapControlPositions: {},
      settings: { "made-up": { live: false } },
    };
    manager.restoreProjectState(state, app);
    manager.restoreProjectState(state, app, { styleReloaded: true });
    assert.deepEqual(calls, [[{ live: false }], [{ live: true }, { styleReloaded: true }]]);
  });
});

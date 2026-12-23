import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  createEmptyProject,
  parseProject,
  serializeProject,
  setActiveEllipsoidId,
  useAppStore,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import {
  DEFAULT_ROUTE_ANIMATION_SETTINGS,
  getRouteAnimationSettings,
  openRouteAnimationPanel,
  closeRouteAnimationPanel,
  restoreRouteAnimation,
  setRouteAnimationSettings,
} from "../packages/plugins/src/plugins/maplibre-route-animation";
import {
  addFlightPlanPoint,
  clearFlightPlan,
  resumeFlightPlan,
  finishFlightPlan,
  getFlightPlanGroundMissing,
  isFlightPlanning,
  refreshFlightPlanLayer,
  removeLastFlightPlanPoint,
  startFlightPlan,
  subscribeFlightPlanTool,
  updateFlightPlanOptions,
} from "../packages/plugins/src/plugins/route-flight-plan-tool";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

interface Stub {
  app: GeoLibreAppAPI;
  click: (lng: number, lat: number) => void;
  layers: Map<string, FeatureCollection>;
  handlers: Map<string, Set<(e: unknown) => void>>;
  setTool: (t: string | null) => void;
  setTerrain: (fn: ((p: [number, number]) => number | null) | null) => void;
  /** MapLibre reports 0 and a not-loaded state until the DEM tile arrives. */
  setDemState: (state: "loaded" | "loading" | "none") => void;
  /** Which points have a drawn tile with its own DEM (default: all while loaded). */
  setDrawnWhere: (fn: ((p: [number, number]) => boolean) | null) => void;
  /** What MapLibre answers from a parent tile for points that are not drawn. */
  setCoarse: (fn: ((p: [number, number]) => number) | null) => void;
  fire: (event: string, payload?: unknown) => void;
  queried: [number, number][];
  updates: number;
  /** Zoom of the map: 12, where the DEM is detailed, unless a test changes it. */
  zoom: number;
  extraIds: string[];
  /** Layer ids GeoEditor holds: writes to them are refused, as in the desktop host. */
  locked: Set<string>;
  /** Report a GeoEditor session on a layer ending. */
  endSession: (layerId: string) => void;
}

function makeStub(loose = false): Stub {
  const layers = new Map<string, FeatureCollection>();
  const handlers = new Map<string, Set<(e: unknown) => void>>();
  let tool: string | null = null;
  let terrain: ((p: [number, number]) => number | null) | null = null;
  let next = 0;
  let demState: "loaded" | "loading" | "none" = "loaded";
  let drawnWhere: ((p: [number, number]) => boolean) | null = null;
  let coarse: ((p: [number, number]) => number) | null = null;
  const stub = {
    updates: 0,
    zoom: 12,
    extraIds: [],
    queried: [],
    locked: new Set(),
  } as unknown as Stub;
  const toolListeners = new Set<(t: string | null) => void>();
  const sessionListeners = new Set<(c: { layerId: string; state: string }) => void>();
  const map = {
    on(ev: string, fn: (e: unknown) => void) {
      if (!handlers.has(ev)) handlers.set(ev, new Set());
      handlers.get(ev)!.add(fn);
    },
    off(ev: string, fn: (e: unknown) => void) {
      handlers.get(ev)?.delete(fn);
    },
    getCanvas: () => ({ style: {} }),
    isStyleLoaded: () => false,
    getSource: () => undefined,
    getLayer: () => undefined,
    getTerrain: () => (terrain ? { exaggeration: 1, source: "dem" } : null),
    queryTerrainElevation: (p: { lng: number; lat: number } | [number, number]) => {
      if (!terrain) return null;
      const point: [number, number] = Array.isArray(p) ? p : [p.lng, p.lat];
      stub.queried.push(point);
      const drawn = demState === "loaded" && (!drawnWhere || drawnWhere(point));
      if (drawn) return terrain(point);
      return coarse ? coarse(point) : 0;
    },
    getZoom: () => stub.zoom,
    terrain: {
      getElevationAndDEMStateForLngLat: (ll: { lng: number; lat: number }) => ({
        elevation: 0,
        demState: drawnWhere && !drawnWhere([ll.lng, ll.lat]) ? "loading" : demState,
      }),
      getDrawnElevationForLngLat: (ll: { lng: number; lat: number }) => {
        const point: [number, number] = [ll.lng, ll.lat];
        if (!terrain || demState !== "loaded" || (drawnWhere && !drawnWhere(point))) {
          return undefined;
        }
        return terrain(point);
      },
    },
  };
  // The marker engine touches many map methods; a loose map answers all of them
  // with a no-op so a test can open the panel (and later detach the engine).
  const used = loose
    ? new Proxy(map, {
        get: (target, key) =>
          key in target
            ? (target as Record<string | symbol, unknown>)[key]
            : typeof key === "string" && /^(then|toJSON)$/.test(key)
              ? undefined
              : () => undefined,
      })
    : map;
  const app = {
    getMap: () => used,
    getActiveMapTool: () => tool,
    onEditSessionChange: (fn: (c: { layerId: string; state: string }) => void) => {
      sessionListeners.add(fn);
      return () => sessionListeners.delete(fn);
    },
    onActiveMapToolChange: (fn: (t: string | null) => void) => {
      toolListeners.add(fn);
      return () => toolListeners.delete(fn);
    },
    getLayers: () => [...layers.keys(), ...stub.extraIds],
    addGeoJsonLayer: (_name: string, data: FeatureCollection) => {
      const id = `layer-${(next += 1)}`;
      layers.set(id, data);
      return id;
    },
    updateGeoJsonLayer: (id: string, data: FeatureCollection) => {
      if (stub.extraIds.includes(id)) return true;
      if (!layers.has(id) || stub.locked.has(id)) return false;
      layers.set(id, data);
      stub.updates += 1;
      return true;
    },
    removeLayer: (id: string) => {
      layers.delete(id);
    },
  } as unknown as GeoLibreAppAPI;
  Object.assign(stub, {
    app,
    layers,
    handlers,
    setTool: (t: string | null) => {
      tool = t;
      for (const fn of [...toolListeners]) fn(t);
    },
    setTerrain: (fn: typeof terrain) => {
      terrain = fn;
    },
    setDemState: (state: typeof demState) => {
      demState = state;
    },
    setDrawnWhere: (fn: typeof drawnWhere) => {
      drawnWhere = fn;
    },
    setCoarse: (fn: typeof coarse) => {
      coarse = fn;
    },
    endSession: (layerId: string) => {
      for (const fn of [...sessionListeners]) fn({ layerId, state: "ended" });
    },
    fire: (event: string, payload?: unknown) => {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(payload);
    },
    click: (lng: number, lat: number) => {
      for (const fn of handlers.get("click") ?? []) fn({ lngLat: { lng, lat } });
    },
  });
  return stub;
}

const mapLess = { getMap: () => null } as unknown as GeoLibreAppAPI;
let current: Stub | null = null;

afterEach(() => {
  if (current) clearFlightPlan(current.app);
  current = null;
  restoreRouteAnimation(mapLess, undefined);
  setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS });
});

function setup(loose = false): Stub {
  current = makeStub(loose);
  return current;
}

const plan = () => getRouteAnimationSettings().flightPlan;

/** Forget the tool's ground samples, as an engine detach does, keeping the plan and its layer. */
function clearFlightPlanMemos(s: Stub): void {
  openRouteAnimationPanel(s.app);
  closeRouteAnimationPanel(s.app);
}
const SAVED_PLAN = {
  points: [
    [0, 0],
    [0.1, 0],
  ] as [number, number][],
  mode: "agl" as const,
  height: 150,
  takeoffMeters: 500,
  landingMeters: 500,
  segments: [],
  transitionMeters: 200,
};
const onlyLayer = (s: Stub): FeatureCollection => [...s.layers.values()][0];
const zs = (fc: FeatureCollection): number[] =>
  (fc.features[0].geometry as { coordinates: number[][] }).coordinates.map((c) => c[2]);

describe("flight plan click tool", () => {
  it("collects clicks while planning", () => {
    const s = setup();
    assert.equal(startFlightPlan(s.app), true);
    assert.equal(isFlightPlanning(), true);
    s.click(0, 0);
    s.click(0.1, 0);
    s.click(0.1, 0.1);
    assert.deepEqual(plan()?.points, [
      [0, 0],
      [0.1, 0],
      [0.1, 0.1],
    ]);
  });

  it("ignores clicks when not planning, after finish and while another tool is active", () => {
    const s = setup();
    startFlightPlan(s.app);
    finishFlightPlan();
    s.click(1, 1);
    assert.equal(plan(), null);
    assert.equal(s.handlers.get("click")?.size ?? 0, 0);
    startFlightPlan(s.app);
    s.setTool("identify");
    s.click(1, 1);
    assert.equal(plan(), null);
    s.setTool(null);
    s.click(2, 2);
    assert.equal(plan()?.points.length, 1);
  });

  it("removes the last point", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    s.click(0.2, 0);
    removeLastFlightPlanPoint(s.app);
    assert.equal(plan()?.points.length, 2);
    removeLastFlightPlanPoint(s.app);
    removeLastFlightPlanPoint(s.app);
    assert.equal(plan(), null);
  });

  it("makes a Flight plan layer with Z and selects it once there are two points", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    assert.equal(s.layers.size, 0);
    assert.equal(getRouteAnimationSettings().layerId, null);
    s.click(0.1, 0);
    assert.equal(s.layers.size, 1);
    const [id] = [...s.layers.keys()];
    assert.equal(getRouteAnimationSettings().layerId, id);
    const fc = onlyLayer(s);
    assert.equal(fc.features[0].geometry.type, "LineString");
    const z = zs(fc);
    assert.ok(z.length > 10);
    assert.ok(z.every(Number.isFinite));
    assert.ok(Math.max(...z) > 100);
    s.click(0.1, 0.1);
    assert.equal(s.layers.size, 1);
    assert.equal(getRouteAnimationSettings().layerId, id);
  });

  it("clears to null and removes the layer and route selection", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    clearFlightPlan(s.app);
    assert.equal(plan(), null);
    assert.equal(s.layers.size, 0);
    assert.equal(getRouteAnimationSettings().layerId, null);
    assert.equal(isFlightPlanning(), false);
  });

  it("removes the empty layer when points drop below two and makes a fresh one on re-adding (m7)", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const [first] = [...s.layers.keys()];
    removeLastFlightPlanPoint(s.app);
    assert.equal(s.layers.size, 0);
    assert.equal(getRouteAnimationSettings().layerId, null);
    s.click(0.1, 0);
    assert.equal(s.layers.size, 1);
    const [second] = [...s.layers.keys()];
    assert.notEqual(second, first);
    assert.equal(getRouteAnimationSettings().layerId, second);
    assert.equal(onlyLayer(s).features.length, 1);
  });

  it("rebuilds the Z values when options change", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const before = Math.max(...zs(onlyLayer(s)));
    updateFlightPlanOptions(s.app, { height: 600 });
    assert.equal(plan()?.height, 600);
    const after = Math.max(...zs(onlyLayer(s)));
    assert.ok(after > before + 400, `${before} -> ${after}`);
    updateFlightPlanOptions(s.app, {
      segments: [{ lengthMeters: 3000, height: 100 }],
      mode: "msl",
    });
    assert.equal(plan()?.mode, "msl");
    assert.deepEqual(plan()?.segments, [{ lengthMeters: 3000, height: 100 }]);
  });

  it("does not reset route progress when options change", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    setRouteAnimationSettings({ progress: 0.5 });
    updateFlightPlanOptions(s.app, { height: 200 });
    assert.equal(getRouteAnimationSettings().progress, 0.5);
  });

  it("samples MapLibre terrain: 500 m ground lifts Z, no terrain sets groundMissing", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    assert.equal(getFlightPlanGroundMissing(), true);
    const flat = zs(onlyLayer(s));
    s.setTerrain(() => 500);
    void refreshFlightPlanLayer(s.app);
    assert.equal(getFlightPlanGroundMissing(), false);
    const lifted = zs(onlyLayer(s));
    assert.equal(lifted[0], 500);
    assert.ok(lifted[Math.floor(lifted.length / 2)] > flat[Math.floor(flat.length / 2)] + 400);
    s.setTerrain(() => null);
    void refreshFlightPlanLayer(s.app);
    assert.equal(getFlightPlanGroundMissing(), true);
  });

  it("restores a saved plan from project state with null for old projects", () => {
    restoreRouteAnimation(mapLess, { layerId: "x", speedMps: 30 });
    assert.equal(plan(), null);
    restoreRouteAnimation(mapLess, {
      flightPlan: { points: [[0, 0], [1, 1], "junk"], height: 99999 },
    });
    assert.equal(plan()?.points.length, 2);
    assert.equal(plan()?.height, 20000);
  });

  it("deselects the route when the plan drops below two points", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    assert.notEqual(getRouteAnimationSettings().layerId, null);
    removeLastFlightPlanPoint(s.app);
    assert.equal(getRouteAnimationSettings().layerId, null);
  });

  it("ignores a double click within 1 m of the previous point", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.0000001, 0);
    assert.equal(plan()?.points.length, 1);
    s.click(0.001, 0);
    assert.equal(plan()?.points.length, 2);
  });

  it("leaves a user layer named Flight plan alone", () => {
    const s = setup();
    const userData: FeatureCollection = {
      type: "FeatureCollection",
      features: [],
    };
    const userId = useAppStore.getState().addGeoJsonLayer("Flight plan", userData);
    s.extraIds.push(userId);
    setRouteAnimationSettings({ layerId: userId });
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    assert.equal(s.layers.size, 1);
    assert.notEqual(getRouteAnimationSettings().layerId, userId);
    const stored = useAppStore.getState().layers.find((l) => l.id === userId);
    assert.deepEqual(stored?.geojson, userData);
    useAppStore.getState().removeLayer(userId);
  });

  it("adopts a flagged saved layer instead of making a second one", () => {
    const s = setup();
    const flagged: FeatureCollection = {
      type: "FeatureCollection",
      features: [],
      geolibreFlightPlan: true,
    } as FeatureCollection;
    const id = useAppStore.getState().addGeoJsonLayer("Flight plan", flagged);
    s.extraIds.push(id);
    // As after a project load: the plan and its layer are saved, the user adds a point.
    setRouteAnimationSettings({ layerId: id, flightPlan: SAVED_PLAN });
    startFlightPlan(s.app);
    s.click(0.1, 0.1);
    assert.equal(s.layers.size, 0);
    assert.equal(getRouteAnimationSettings().layerId, id);
    useAppStore.getState().removeLayer(id);
  });

  it("still adopts the layer after a project save and load", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const built = onlyLayer(s);
    clearFlightPlan(s.app);
    const id = useAppStore.getState().addGeoJsonLayer("Flight plan", built);
    const layer = useAppStore.getState().layers.find((l) => l.id === id)!;
    const reloaded = parseProject(serializeProject({ ...createEmptyProject(), layers: [layer] }))
      .layers[0];
    useAppStore.getState().removeLayer(id);
    const id2 = useAppStore.getState().addGeoJsonLayer("Flight plan", reloaded.geojson!);
    s.extraIds.push(id2);
    setRouteAnimationSettings({ layerId: id2, flightPlan: SAVED_PLAN });
    startFlightPlan(s.app);
    s.click(0.1, 0.1);
    assert.equal(s.layers.size, 0);
    assert.equal(getRouteAnimationSettings().layerId, id2);
    useAppStore.getState().removeLayer(id2);
  });

  it("finds the flagged plan layer when another route is selected", () => {
    const s = setup();
    const flagged: FeatureCollection = {
      type: "FeatureCollection",
      features: [],
      geolibreFlightPlan: true,
    } as FeatureCollection;
    const id = useAppStore.getState().addGeoJsonLayer("Flight plan", flagged);
    s.extraIds.push(id, "other-route");
    // The route was moved to another layer before the project was saved.
    setRouteAnimationSettings({ layerId: "other-route", flightPlan: SAVED_PLAN });
    startFlightPlan(s.app);
    s.click(0.1, 0.1);
    assert.equal(s.layers.size, 0, "no second plan layer");
    assert.equal(getRouteAnimationSettings().layerId, id);
    useAppStore.getState().removeLayer(id);
  });

  it("ignores clicks once the plan holds 500 points", () => {
    const s = setup();
    const points = Array.from({ length: 500 }, (_, i): [number, number] => [i * 0.001, 0]);
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, points } });
    startFlightPlan(s.app);
    s.click(10, 10);
    assert.equal(plan()?.points.length, 500);
    assert.deepEqual(plan()?.points[499], points[499]);
  });

  it("writes the plan again when GeoEditor lets go of the layer", async () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const id = [...s.layers.keys()][0];
    const before = zs(onlyLayer(s));
    s.locked.add(id);
    s.setTool("geo-editor");
    updateFlightPlanOptions(s.app, { height: 400 });
    assert.deepEqual(zs(onlyLayer(s)), before, "refused while the editor holds it");
    s.locked.delete(id);
    s.setTool(null);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(Math.max(...zs(onlyLayer(s))) > Math.max(...before) + 200, "written after");
  });

  it("writes the plan again when the edit session ends while GeoEditor stays active", async () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const id = [...s.layers.keys()][0];
    const before = zs(onlyLayer(s));
    s.locked.add(id);
    updateFlightPlanOptions(s.app, { height: 400 });
    assert.deepEqual(zs(onlyLayer(s)), before, "refused while the session is open");
    s.locked.delete(id);
    s.endSession(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(Math.max(...zs(onlyLayer(s))) > Math.max(...before) + 200, "written after");
  });

  it("still writes a refused edit after a refresh that found no ground", async () => {
    const s = setup();
    s.setTerrain(() => 100);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    // Moves the start of the ramp, so the layer no longer holds the plan's line.
    updateFlightPlanOptions(s.app, { landingMeters: 2000 });
    clearFlightPlanMemos(s);
    s.setDemState("loading");
    await refreshFlightPlanLayer(s.app, { select: false });
    s.setDemState("loaded");
    s.locked.delete(id);
    s.endSession(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const lngs = (onlyLayer(s).features[0].geometry as { coordinates: number[][] }).coordinates.map(
      (c) => c[0],
    );
    const rampStart = 0.1 * (1 - 2000 / ((0.1 * Math.PI * 6371008.8) / 180));
    assert.ok(
      lngs.some((lng) => Math.abs(lng - rampStart) < 1e-5),
      "the longer landing was written",
    );
  });

  it("does not select the route of another project for an edit refused in this one", async () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    updateFlightPlanOptions(s.app, { height: 400 });
    s.locked.delete(id);
    // Another project opens, with its own plan and no route chosen.
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, height: 900 }, layerId: null });
    await refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(getRouteAnimationSettings().layerId, null);
  });

  it("stops waiting for the editor once no plan is left", async () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    updateFlightPlanOptions(s.app, { height: 400 });
    s.locked.delete(id);
    setRouteAnimationSettings({ flightPlan: null });
    s.endSession(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, height: 900 } });
    const updates = s.updates;
    s.endSession(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(s.updates, updates, "a later edit session does not write the plan");
  });

  it("keeps attributes the user added to the plan line", async () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const data = onlyLayer(s);
    const id = useAppStore.getState().addGeoJsonLayer("Flight plan", {
      ...data,
      features: [
        { ...data.features[0], properties: { ...data.features[0].properties, pilot: "A" } },
      ],
    });
    s.layers.clear();
    s.layers.set(id, data);
    s.setTerrain(() => 300);
    await refreshFlightPlanLayer(s.app, { select: false, resampleAll: true });
    useAppStore.getState().removeLayer(id);
    assert.ok(Math.max(...zs(onlyLayer(s))) > 400, "the heights follow the terrain");
    assert.equal(onlyLayer(s).features[0].properties?.pilot, "A");
  });

  it("addFlightPlanPoint works without a click and does nothing when not planning", () => {
    const s = setup();
    addFlightPlanPoint(s.app, [5, 5]);
    assert.equal(plan(), null);
    startFlightPlan(s.app);
    addFlightPlanPoint(s.app, [5, 5]);
    assert.equal(plan()?.points.length, 1);
  });
});

describe("a plan line the user reshaped", () => {
  it("stays when the terrain changes, until the plan is edited", async () => {
    const s = setup();
    s.setTerrain(() => 100);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    s.setTerrain(() => 300);
    await refreshFlightPlanLayer(s.app, { select: false, resampleAll: true });
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
    updateFlightPlanOptions(s.app, { height: 200 });
    assert.equal(Math.round(Math.max(...zs(onlyLayer(s)))), 500);
  });
});

describe("body radius", () => {
  const setBody = (ellipsoidId: string) => {
    const { preferences, setPreferences } = useAppStore.getState();
    setPreferences({ ...preferences, map: { ...preferences.map, ellipsoidId } });
  };
  /** Longitude where the landing ramp starts, 500 m before the end of a 0.1 degree line. */
  const rampStart = (radiusM: number) => 0.1 * (1 - 500 / ((0.1 * Math.PI * radiusM) / 180));
  const hasVertexAt = (s: Stub, lng: number) =>
    (onlyLayer(s).features[0].geometry as { coordinates: number[][] }).coordinates.some(
      (c) => Math.abs(c[0] - lng) < 1e-5,
    );
  const MOON_M = 1737400;
  const EARTH_M = 6371008.8;

  afterEach(() => {
    mock.timers.reset();
    setBody("earth");
    setActiveEllipsoidId("earth");
  });

  it("rebuilds a finished plan when the project moves to another body", async () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    assert.ok(hasVertexAt(s, rampStart(EARTH_M)));
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.ok(hasVertexAt(s, rampStart(MOON_M)), "the ramp is 500 m long on the Moon");
  });

  it("rebuilds on reopening the panel a plan whose body changed while it was closed", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    await refreshFlightPlanLayer(s.app);
    assert.ok(hasVertexAt(s, rampStart(EARTH_M)));
    // Straight to the singleton: nothing in the store tells the tool about it.
    setActiveEllipsoidId("moon");
    resumeFlightPlan(s.app);
    await Promise.resolve();
    assert.ok(hasVertexAt(s, rampStart(MOON_M)));
  });

  it("leaves a plan line the user reshaped as it is on reopening the panel", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    await refreshFlightPlanLayer(s.app);
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    setActiveEllipsoidId("moon");
    resumeFlightPlan(s.app);
    await Promise.resolve();
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
  });

  it("rebuilds on reopening the panel a plan across the antimeridian", async () => {
    const s = setup();
    const points: [number, number][] = [
      [179.95, 0],
      [-179.95, 0],
    ];
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, points } });
    await refreshFlightPlanLayer(s.app);
    setActiveEllipsoidId("moon");
    resumeFlightPlan(s.app);
    await Promise.resolve();
    assert.ok(hasVertexAt(s, 179.95 + rampStart(MOON_M)));
  });

  it("leaves a plan line the user reshaped as it is when the body changes", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
  });

  it("leaves a line reshaped in the edit session that held the layer when the body changed", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    s.locked.delete(id);
    s.endSession(id);
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
  });

  it("keeps the reshaped line too when the panel reopened during the edit session", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    await refreshFlightPlanLayer(s.app);
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    setActiveEllipsoidId("moon");
    mock.timers.enable({ apis: ["setTimeout"] });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    // More terrain arrives while the editor still holds the layer.
    await refreshFlightPlanLayer(s.app, { select: false });
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    s.locked.delete(id);
    s.endSession(id);
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
  });

  it("leaves a plan layer with other features drawn in it as it is", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    const [[own, built]] = [...s.layers];
    const drawn = { ...built.features[0], properties: { name: "Landing site" } };
    const edited = { ...built, features: [built.features[0], drawn] };
    const id = useAppStore.getState().addGeoJsonLayer("Flight plan", edited);
    s.layers.delete(own);
    s.layers.set(id, edited);
    mock.timers.enable({ apis: ["setTimeout"] });
    const updates = s.updates;
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(s.updates, updates);
    useAppStore.getState().removeLayer(id);
  });

  it("ends on the last body when it changes again before the ground arrives", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    await refreshFlightPlanLayer(s.app);
    const app = {
      ...s.app,
      getMap: () => null,
      getCesiumScene: () => ({
        Cesium: {
          Cartographic: { fromDegrees: () => ({}) },
          sampleTerrainMostDetailed: async () => [],
        },
        viewer: { terrainProvider: {} },
      }),
    } as unknown as GeoLibreAppAPI;
    resumeFlightPlan(app);
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(300);
    setBody("mars");
    mock.timers.tick(300);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    assert.ok(hasVertexAt(s, rampStart(3389508)), "the ramp is 500 m long on Mars");
  });

  it("leaves a line reshaped while the ground of the new body was asked for", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    await refreshFlightPlanLayer(s.app);
    let answer: ((heights: { height: number }[]) => void) | null = null;
    const app = {
      ...s.app,
      getMap: () => null,
      getCesiumScene: () => ({
        Cesium: {
          Cartographic: { fromDegrees: () => ({}) },
          sampleTerrainMostDetailed: () =>
            new Promise<{ height: number }[]>((resolve) => (answer = resolve)),
        },
        viewer: { terrainProvider: {} },
      }),
    } as unknown as GeoLibreAppAPI;
    setActiveEllipsoidId("moon");
    resumeFlightPlan(app);
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    assert.ok(answer, "the ground was asked for before the line was reshaped");
    (answer as (heights: { height: number }[]) => void)([]);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
  });

  it("leaves a reshaped line when the body changed while another write waited for the editor", async () => {
    const s = setup();
    s.setTerrain(() => 100);
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    s.setTerrain(() => 300);
    await refreshFlightPlanLayer(s.app, { select: false, resampleAll: true });
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    const line = onlyLayer(s).features[0].geometry as { coordinates: number[][] };
    line.coordinates[1][1] = 0.02;
    const before = structuredClone(line.coordinates);
    s.locked.delete(id);
    s.endSession(id);
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.deepEqual((onlyLayer(s).features[0].geometry as typeof line).coordinates, before);
  });

  it("does not remove a layer of a project opened with a one-point plan either", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, points: [[5, 5]] } });
    s.locked.delete(id);
    s.endSession(id);
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.ok(s.layers.has(id));
  });

  it("does not remove a layer of the project opened while a write waited for the editor", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    const id = [...s.layers.keys()][0];
    s.locked.add(id);
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    // A copy of the project has a layer of the same id, and no plan.
    setRouteAnimationSettings({ flightPlan: null });
    s.locked.delete(id);
    s.endSession(id);
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.ok(s.layers.has(id));
  });

  it("does not carry ground samples of one body over to another", async () => {
    const s = setup();
    s.setTerrain(() => 5000);
    // Short enough to have the same number of vertices on both bodies.
    const points: [number, number][] = [
      [0, 0],
      [0.008, 0],
    ];
    setRouteAnimationSettings({
      flightPlan: { ...SAVED_PLAN, points, takeoffMeters: 100, landingMeters: 100 },
    });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    assert.ok(Math.max(...zs(onlyLayer(s))) > 5000);
    mock.timers.enable({ apis: ["setTimeout"] });
    s.setTerrain(() => 200);
    s.setDrawnWhere(([lng]) => lng < 0.004);
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(Math.max(...zs(onlyLayer(s))), 350);
  });

  it("does not bring back heights of the old body after a refresh that wrote nothing", async () => {
    const s = setup();
    s.setTerrain(() => 5000);
    // Without ramps the line has the same vertices on both bodies.
    const points: [number, number][] = [
      [0, 0],
      [0.004, 0],
      [0.008, 0],
    ];
    setRouteAnimationSettings({
      flightPlan: { ...SAVED_PLAN, points, takeoffMeters: 0, landingMeters: 0 },
    });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    mock.timers.enable({ apis: ["setTimeout"] });
    // The terrain of the Moon is not there yet when the body changes.
    s.setTerrain(() => 200);
    s.setDemState("loading");
    setBody("moon");
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.ok(Math.max(...zs(onlyLayer(s))) > 5000, "nothing written yet");
    s.setDemState("loaded");
    s.setDrawnWhere(([lng]) => lng < 0.006);
    await refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(Math.max(...zs(onlyLayer(s))), 350);
  });

  it("leaves the plan of a project opened on another body alone", async () => {
    const s = setup();
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    resumeFlightPlan(s.app);
    await Promise.resolve();
    mock.timers.enable({ apis: ["setTimeout"] });
    setBody("moon");
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, height: 900 } });
    const updates = s.updates;
    mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(s.updates, updates);
  });

  it("does not write a line measured on the old body after a late ground sample", async () => {
    const s = setup();
    mock.timers.enable({ apis: ["setTimeout"] });
    let answer: ((heights: { height: number }[]) => void) | null = null;
    const app = {
      ...s.app,
      getMap: () => null,
      getCesiumScene: () => ({
        Cesium: {
          Cartographic: { fromDegrees: () => ({}) },
          sampleTerrainMostDetailed: () =>
            new Promise<{ height: number }[]>((resolve) => (answer = resolve)),
        },
        viewer: { terrainProvider: {} },
      }),
    } as unknown as GeoLibreAppAPI;
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN });
    const pending = refreshFlightPlanLayer(app);
    setBody("moon");
    assert.ok(answer, "the ground was asked for before the body changed");
    (answer as (heights: { height: number }[]) => void)([]);
    await pending;
    assert.equal(s.layers.size, 0);
  });

  it("does not select a plan reopened after its edit was superseded by another project", async () => {
    const s = setup();
    let answer: ((heights: { height: number }[]) => void) | null = null;
    const app = {
      ...s.app,
      getMap: () => null,
      getCesiumScene: () => ({
        Cesium: {
          Cartographic: { fromDegrees: () => ({}) },
          sampleTerrainMostDetailed: () =>
            new Promise<{ height: number }[]>((resolve) => (answer = resolve)),
        },
        viewer: { terrainProvider: {} },
      }),
    } as unknown as GeoLibreAppAPI;
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN, layerId: null });
    const pending = refreshFlightPlanLayer(app);
    // Another project opens while the edit's ground sample is pending.
    setRouteAnimationSettings({ flightPlan: { ...SAVED_PLAN, height: 900 } });
    assert.ok(answer, "the ground was asked for before the project changed");
    (answer as (heights: { height: number }[]) => void)([]);
    await pending;
    // The first project opens again: its line is built, not chosen as the route.
    setRouteAnimationSettings({ flightPlan: SAVED_PLAN, layerId: null });
    await refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(s.layers.size, 1);
    assert.equal(getRouteAnimationSettings().layerId, null);
  });

  it("builds the line on the active body's surface", () => {
    setActiveEllipsoidId("moon");
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const coords = (onlyLayer(s).features[0].geometry as { coordinates: number[][] }).coordinates;
    const moonLength = (0.1 * Math.PI * 1737400) / 180;
    // The landing ramp starts 500 m from the end on the Moon, which is a vertex of the line.
    const rampStart = 0.1 * (1 - 500 / moonLength);
    const vertex = coords.find((c) => Math.abs(c[0] - rampStart) < 1e-4);
    assert.ok(vertex, "a vertex where the landing ramp starts");
    assert.ok(vertex[2] >= 140, `ramp starts at ${vertex[2]}`);
  });
});

describe("a plan made zoomed out", () => {
  const REAL_M = 2200;
  const sourceLoaded = { sourceId: "dem", isSourceLoaded: true };
  /** Answer elevation requests with one height, or fail them; returns the requested URLs. */
  function serveElevation(height: number | null): string[] {
    const urls: string[] = [];
    mock.method(globalThis, "fetch", async (url: string) => {
      urls.push(url);
      if (height === null) throw new Error("offline");
      return new Response(JSON.stringify({ elevation: Array(pointsAsked(url)).fill(height) }));
    });
    return urls;
  }
  /** Hold every elevation request until the test answers it with one height. */
  function holdElevation() {
    const asks: {
      url: string;
      signal: AbortSignal;
      answer: (height: number) => void;
      fail: () => void;
    }[] = [];
    mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
      const signal = init!.signal!;
      return new Promise((resolve, reject) => {
        const answer = (height: number) =>
          resolve(
            new Response(JSON.stringify({ elevation: Array(pointsAsked(url)).fill(height) })),
          );
        const fail = () => resolve(new Response("", { status: 503 }));
        asks.push({ url, signal, answer, fail });
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    });
    return asks;
  }
  /** Let the timers of the tool run, then the promises behind them. */
  async function settle(ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += 100) {
      mock.timers.tick(Math.min(100, ms - passed));
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  function planAt(zoom: number, to = 0.1): Stub {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup(true);
    s.zoom = zoom;
    // A tile of a small zoom averages the ridges and valleys around.
    s.setTerrain(() => 3400);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(to, 0);
    return s;
  }
  const top = (s: Stub) => Math.round(Math.max(...zs(onlyLayer(s))));
  const pointsAsked = (url: string) => new URL(url).searchParams.get("latitude")!.split(",").length;

  afterEach(() => {
    // Run what is still waiting: a timer left over would upset the mocked ones of the next test.
    if (current) clearFlightPlan(current.app);
    mock.timers.tick(5000);
    mock.restoreAll();
    mock.timers.reset();
    setActiveEllipsoidId("earth");
  });

  it("takes the ground from the elevation service, once for a run of clicks", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    assert.equal(top(s), 3400 + 150, "the map's coarse ground until the answer is there");
    s.click(0.2, 0);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    assert.equal(zs(onlyLayer(s))[0], REAL_M);
    assert.equal(urls.length, 1);
    assert.ok(urls[0].startsWith("https://api.open-meteo.com/"));
  });

  it("follows the detailed terrain once the map is zoomed in, when the service does not answer", async () => {
    serveElevation(null);
    const s = planAt(5);
    await settle(2000);
    assert.equal(top(s), 3400 + 150);
    s.zoom = 13;
    s.setTerrain(() => REAL_M);
    s.fire("sourcedata", sourceLoaded);
    await settle(400);
    assert.equal(top(s), REAL_M + 150);
  });

  it("asks when terrain is switched on after the plan was made, and follows the map meanwhile", async () => {
    const urls = serveElevation(REAL_M);
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    s.zoom = 5;
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    await settle(2000);
    assert.equal(top(s), 150);
    assert.equal(urls.length, 0, "no terrain, so heights stay above sea level");
    s.setTerrain(() => 3400);
    s.fire("terrain");
    await settle(400);
    s.fire("terrain");
    await settle(301);
    assert.equal(top(s), 3400 + 150);
    await settle(1000);
    assert.equal(top(s), REAL_M + 150);
    await settle(5000);
    assert.equal(urls.length, 1);
  });

  it("asks nothing for a plan made zoomed in, or on another body", async () => {
    const urls = serveElevation(REAL_M);
    planAt(12);
    await settle(2000);
    clearFlightPlan(current!.app);
    mock.timers.reset();
    setActiveEllipsoidId("moon");
    planAt(5);
    await settle(2000);
    assert.equal(urls.length, 0);
  });

  it("asks once the project moves from another body to the Earth", async () => {
    const setBody = (ellipsoidId: string) => {
      const { preferences, setPreferences } = useAppStore.getState();
      setPreferences({ ...preferences, map: { ...preferences.map, ellipsoidId } });
    };
    const urls = serveElevation(REAL_M);
    setBody("moon");
    const s = planAt(5);
    await settle(2000);
    assert.equal(urls.length, 0);
    setBody("earth");
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    assert.equal(urls.length, 1);
  });

  it("drops an answer for the Earth when the project has moved to another body since", async () => {
    let answer: ((response: Response) => void) | null = null;
    mock.method(globalThis, "fetch", () => new Promise((resolve) => (answer = resolve)));
    // Short enough to have the same number of vertices on both bodies.
    const s = planAt(5, 0.008);
    await settle(2000);
    const count = zs(onlyLayer(s)).length;
    setActiveEllipsoidId("moon");
    answer!(new Response(JSON.stringify({ elevation: Array(count).fill(REAL_M) })));
    await settle(1);
    assert.equal(top(s), 3400 + 150);
  });

  it("drops an answer for a plan that has changed since", async () => {
    const answers: ((response: Response) => void)[] = [];
    mock.method(globalThis, "fetch", () => new Promise((resolve) => answers.push(resolve)));
    const s = planAt(5);
    await settle(2000);
    assert.equal(answers.length, 1);
    const points = (onlyLayer(s).features[0].geometry as { coordinates: number[][] }).coordinates;
    s.click(0.12, 0);
    answers[0](new Response(JSON.stringify({ elevation: points.map(() => REAL_M) })));
    await settle(1);
    assert.equal(top(s), 3400 + 150);
  });

  it("keeps the answer on its way when only the heights are edited", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    for (const edit of [
      { height: 200 },
      { mode: "msl" },
      { mode: "agl" },
      { height: 300 },
    ] as const) {
      updateFlightPlanOptions(s.app, edit);
      await settle(1000);
    }
    s.fire("sourcedata", sourceLoaded);
    await settle(2000);
    assert.equal(asks[0].signal.aborted, false);
    assert.equal(asks.length, 1);
    asks[0].answer(REAL_M);
    await settle(2000);
    assert.equal(top(s), REAL_M + 300);
    assert.equal(asks.length, 1);
  });

  it("asks only for the new corners when the stretches are edited before the answer", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    const segments = [3300, 5000].map((lengthMeters) => ({ lengthMeters, height: 150 }));
    updateFlightPlanOptions(s.app, { segments });
    updateFlightPlanOptions(s.app, { transitionMeters: 350 });
    await settle(2000);
    assert.equal(asks.length, 1);
    asks[0].answer(REAL_M);
    await settle(2000);
    assert.equal(asks.length, 2);
    const total = zs(onlyLayer(s)).length;
    assert.ok(pointsAsked(asks[1].url) < total / 2, `${pointsAsked(asks[1].url)} of ${total}`);
    asks[1].answer(REAL_M);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    assert.equal(asks.length, 2);
  });

  it("asks for the moved corners when the request they were waiting for fails", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    updateFlightPlanOptions(s.app, { transitionMeters: 350, takeoffMeters: 700 });
    await settle(2000);
    assert.equal(asks.length, 1);
    asks[0].fail();
    await settle(2000);
    assert.equal(asks.length, 2);
    asks[1].answer(REAL_M);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    // The same corners again: a service that is down is not asked on every event.
    updateFlightPlanOptions(s.app, { takeoffMeters: 900 });
    await settle(2000);
    assert.equal(asks.length, 3);
    asks[2].fail();
    s.fire("sourcedata", sourceLoaded);
    await settle(2000);
    assert.equal(asks.length, 3);
  });

  it("takes the answer for the ground off screen when the height is edited zoomed in", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    s.zoom = 13;
    s.setTerrain(() => 2300);
    s.setDrawnWhere(([lng]) => lng < 0.05);
    s.setCoarse(() => 3400);
    updateFlightPlanOptions(s.app, { height: 300 });
    asks[0].answer(REAL_M);
    await settle(1);
    const line = zs(onlyLayer(s));
    assert.equal(line[0], 2300);
    assert.equal(line[line.length - 1], REAL_M);
    // The rest of the detailed terrain comes on screen: it is better than the answer.
    s.setDrawnWhere(() => true);
    s.fire("sourcedata", sourceLoaded);
    await settle(1000);
    assert.equal(zs(onlyLayer(s)).at(-1), 2300);
  });

  it("takes the answer when the panel closes after a height edit", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    updateFlightPlanOptions(s.app, { height: 300 });
    clearFlightPlanMemos(s);
    asks[0].answer(REAL_M);
    await settle(1);
    assert.equal(top(s), REAL_M + 300);
  });

  it("asks again when a point is moved or removed before the answer", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    s.click(0.2, 0);
    await settle(2000);
    const [a, b, c] = plan()!.points;
    setRouteAnimationSettings({ flightPlan: { ...plan()!, points: [a, [b[0], 0.01], c] } });
    await refreshFlightPlanLayer(s.app);
    assert.equal(asks[0].signal.aborted, true);
    await settle(2000);
    assert.equal(asks.length, 2);
    removeLastFlightPlanPoint(s.app);
    assert.equal(asks[1].signal.aborted, true);
    await settle(2000);
    assert.equal(asks.length, 3);
    asks[2].answer(REAL_M);
    await settle(1);
    assert.equal(top(s), REAL_M + 150);
  });

  it("still cancels when the body or the terrain changed before a height edit", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    s.setTerrain(null);
    updateFlightPlanOptions(s.app, { height: 200 });
    assert.equal(asks[0].signal.aborted, true, "terrain off");
    s.setTerrain(() => 3400);
    updateFlightPlanOptions(s.app, { height: 300 });
    await settle(2000);
    assert.equal(asks.length, 2);
    setActiveEllipsoidId("moon");
    updateFlightPlanOptions(s.app, { height: 400 });
    assert.equal(asks[1].signal.aborted, true, "another body");
    await settle(2000);
    assert.equal(asks.length, 2);
  });

  it("does not write the answer when a project with the same points and other heights is opened", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    await settle(2000);
    const [id, saved] = [...s.layers][0];
    restoreRouteAnimation(s.app, {
      open: true,
      layerId: id,
      flightPlan: { ...plan(), height: 90 },
    });
    resumeFlightPlan(s.app);
    asks[0].answer(REAL_M);
    await settle(400);
    assert.equal(s.layers.get(id), saved, "not written");
  });

  it("keeps the answer for a point passed twice when only one of the two is answered", async () => {
    const asks = holdElevation();
    const s = planAt(5);
    // Out and back: the start is in the first request and again in the last.
    s.click(1, 0);
    s.click(0, 0);
    await settle(2000);
    assert.ok(asks.length > 1, "more than one request");
    asks[0].answer(REAL_M);
    asks.slice(1).forEach((ask) => ask.fail());
    await settle(400);
    const line = zs(onlyLayer(s));
    assert.equal(line[0], REAL_M);
    assert.equal(line.at(-1), REAL_M);
  });

  it("cancels the requests of an ask an edit has made useless", async () => {
    const signals: AbortSignal[] = [];
    mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    });
    const s = planAt(5);
    await settle(2000);
    assert.equal(signals.length, 1);
    s.click(0.12, 0);
    await settle(2000);
    assert.equal(signals.length, 2);
    assert.equal(signals[0].aborted, true);
    assert.equal(signals[1].aborted, false);
    clearFlightPlan(s.app);
    await settle(2000);
    assert.equal(signals[1].aborted, true);
  });

  it("keeps the timeout of each request when it can cancel them", async () => {
    const signals: AbortSignal[] = [];
    mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    });
    const s = planAt(5);
    await settle(2000);
    assert.equal(signals.length, 1);
    await settle(16000);
    assert.equal(signals[0].aborted, true, "timed out");
    assert.equal(top(s), 3400 + 150);
  });

  it("asks nothing when the map is zoomed in before the request goes out", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    s.zoom = 12;
    await settle(2000);
    assert.equal(urls.length, 0);
  });

  it("cancels the ask when undo leaves a single point", async () => {
    const signals: AbortSignal[] = [];
    mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
      signals.push(init!.signal!);
      return new Promise(() => {});
    });
    const s = planAt(5);
    await settle(2000);
    assert.equal(signals.length, 1);
    removeLastFlightPlanPoint(s.app);
    assert.equal(signals[0].aborted, true);
  });

  it("does not bring back the ground of the terrain before a change", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(12);
    await settle(2000);
    assert.equal(top(s), 3400 + 150);
    s.zoom = 5;
    s.setTerrain(() => 1000);
    await refreshFlightPlanLayer(s.app, { select: false, resampleAll: true });
    s.fire("sourcedata", sourceLoaded);
    await settle(2000);
    assert.equal(urls.length, 1);
    assert.equal(top(s), REAL_M + 150);
  });

  it("keeps the ground it has when only the height is edited", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    await settle(2000);
    updateFlightPlanOptions(s.app, { height: 300 });
    assert.equal(top(s), REAL_M + 300);
    await settle(2000);
    assert.equal(top(s), REAL_M + 300);
    assert.equal(urls.length, 1);
  });

  it("asks only for the new ground when a point is added", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    await settle(2000);
    s.click(0.12, 0);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    assert.equal(urls.length, 2);
    assert.ok(pointsAsked(urls[1]) < pointsAsked(urls[0]), `${urls.map(pointsAsked)}`);
  });

  it("keeps the ground it has off screen when the plan is edited zoomed in", async () => {
    serveElevation(REAL_M);
    const s = planAt(5);
    await settle(2000);
    s.zoom = 13;
    s.setTerrain(() => REAL_M);
    s.setDrawnWhere(([lng]) => lng < 0.05);
    s.setCoarse(() => 3400);
    updateFlightPlanOptions(s.app, { height: 200 });
    updateFlightPlanOptions(s.app, { height: 300 });
    assert.equal(top(s), REAL_M + 300);
    s.zoom = 5;
    s.setTerrain(() => 3400);
    s.setDrawnWhere(null);
    s.fire("sourcedata", sourceLoaded);
    await settle(400);
    assert.equal(top(s), REAL_M + 300, "and does not trade it for coarse ground on zooming out");
  });

  it("asks once for the ground that was off screen in a plan made zoomed in", async () => {
    const urls = serveElevation(REAL_M);
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup(true);
    s.setTerrain(() => REAL_M);
    s.setDrawnWhere(([lng]) => lng < 0.05);
    s.setCoarse(() => 3400);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    await settle(2000);
    assert.equal(top(s), 3400 + 150);
    assert.equal(urls.length, 0);
    s.zoom = 5;
    s.setTerrain(() => 3400);
    s.setDrawnWhere(null);
    for (let i = 0; i < 3; i += 1) {
      s.fire("sourcedata", sourceLoaded);
      await settle(400);
    }
    await settle(1000);
    assert.equal(top(s), REAL_M + 150);
    assert.equal(urls.length, 1);
  });

  it("asks nothing once the plan is cleared", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    clearFlightPlan(s.app);
    await settle(2000);
    assert.equal(urls.length, 0);
  });

  it("asks nothing for a path of more than 1000 points", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5, 12);
    await settle(2000);
    assert.equal(top(s), 3400 + 150);
    assert.equal(urls.length, 0);
  });

  it("still takes the answer when the panel closes while it waits", async () => {
    serveElevation(REAL_M);
    const s = planAt(5);
    clearFlightPlanMemos(s);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
  });

  it("keeps the ground of the whole plan when the panel closes after a point was added", async () => {
    serveElevation(REAL_M);
    const s = planAt(5);
    await settle(2000);
    s.click(0.2, 0);
    clearFlightPlanMemos(s);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
  });

  it("keeps the saved heights when the project is opened again zoomed out", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    await settle(2000);
    clearFlightPlanMemos(s);
    resumeFlightPlan(s.app);
    s.fire("sourcedata", sourceLoaded);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    s.fire("terrain");
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
    assert.equal(urls.length, 1);
    s.zoom = 13;
    s.setTerrain(() => 2300);
    s.fire("sourcedata", sourceLoaded);
    await settle(400);
    assert.equal(top(s), 2300 + 150);
  });

  /** Open a project with the same plan 1 degree further east, `lower` m lower than the open one. */
  function openOtherProject(s: Stub, lower: number): { id: string; geojson: FeatureCollection } {
    const [feature] = onlyLayer(s).features;
    const { coordinates } = feature.geometry as { coordinates: number[][] };
    const moved = coordinates.map(([lng, lat, z]) => [lng + 1, lat, z - lower]);
    const geojson = {
      ...onlyLayer(s),
      features: [{ ...feature, geometry: { type: "LineString", coordinates: moved } }],
    } as FeatureCollection;
    s.layers.clear();
    const id = useAppStore.getState().addGeoJsonLayer("Flight plan", geojson);
    s.layers.set(id, geojson);
    const points = plan()!.points.map(([lng, lat]) => [lng + 1, lat]);
    restoreRouteAnimation(s.app, { open: true, layerId: id, flightPlan: { ...plan(), points } });
    resumeFlightPlan(s.app);
    return { id, geojson };
  }

  it("keeps the saved heights of another project opened zoomed out", async () => {
    const urls = serveElevation(null);
    const s = planAt(5);
    await settle(2000);
    const { id, geojson } = openOtherProject(s, 700);
    s.fire("sourcedata", sourceLoaded);
    await settle(2000);
    useAppStore.getState().removeLayer(id);
    assert.equal(s.layers.get(id), geojson, "not written");
    assert.equal(urls.length, 1);
  });

  it("asks for a plan without ground in another project opened zoomed out", async () => {
    const urls = serveElevation(null);
    const s = planAt(5);
    await settle(2000);
    const { id } = openOtherProject(s, 3400);
    s.fire("sourcedata", sourceLoaded);
    await settle(2000);
    useAppStore.getState().removeLayer(id);
    assert.equal(top(s), 3400 + 150);
    assert.equal(urls.length, 2);
  });

  it("finds the ground of a saved plan that has none when terrain is switched on", async () => {
    serveElevation(REAL_M);
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup(true);
    s.zoom = 5;
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    clearFlightPlanMemos(s);
    resumeFlightPlan(s.app);
    s.setTerrain(() => 3400);
    s.fire("terrain");
    await settle(301);
    assert.equal(top(s), 3400 + 150);
    await settle(1000);
    assert.equal(top(s), REAL_M + 150);
  });

  it("asks for a missing plan layer that is built again on opening the panel", async () => {
    serveElevation(REAL_M);
    const s = planAt(5);
    await settle(2000);
    s.layers.clear();
    clearFlightPlanMemos(s);
    resumeFlightPlan(s.app);
    await settle(2000);
    assert.equal(top(s), REAL_M + 150);
  });

  it("does not trade the ground of a closer zoom for a coarser one without the service", async () => {
    serveElevation(null);
    const s = planAt(9);
    await settle(2000);
    s.zoom = 4;
    s.setTerrain(() => 1000);
    s.fire("sourcedata", sourceLoaded);
    await settle(400);
    assert.equal(top(s), 3400 + 150);
    s.zoom = 10;
    s.setTerrain(() => 2500);
    s.fire("sourcedata", sourceLoaded);
    await settle(400);
    assert.equal(top(s), 2500 + 150);
  });

  it("keeps the heights when terrain goes off before the answer, with the panel closed", async () => {
    let answer: ((response: Response) => void) | null = null;
    mock.method(globalThis, "fetch", () => new Promise((resolve) => (answer = resolve)));
    const s = planAt(5);
    await settle(1000);
    clearFlightPlanMemos(s);
    s.setTerrain(null);
    const count = zs(onlyLayer(s)).length;
    answer!(new Response(JSON.stringify({ elevation: Array(count).fill(REAL_M) })));
    await settle(400);
    assert.equal(top(s), 3400 + 150);
  });

  it("asks nothing when terrain is switched off before the request", async () => {
    const urls = serveElevation(REAL_M);
    const s = planAt(5);
    s.setTerrain(null);
    s.fire("terrain");
    await settle(2000);
    assert.equal(top(s), 150);
    assert.equal(urls.length, 0);
  });
});

describe("antimeridian sampling (C1)", () => {
  it("hands the ground sampler wrapped longitudes and draws the line continuously", () => {
    const s = setup();
    s.setTerrain(() => 100);
    startFlightPlan(s.app);
    s.click(179, 0);
    s.click(-179, 0);
    assert.ok(s.queried.length > 10);
    for (const [lng] of s.queried) assert.ok(lng >= -180 && lng <= 180, `lng ${lng}`);
    const coords = (onlyLayer(s).features[0].geometry as { coordinates: number[][] }).coordinates;
    for (let i = 1; i < coords.length; i += 1) {
      assert.ok(Math.abs(coords[i][0] - coords[i - 1][0]) <= 180);
    }
    assert.deepEqual(plan()?.points, [
      [179, 0],
      [-179, 0],
    ]);
  });
});

describe("clicks on another world copy", () => {
  it("stores the point wrapped into -180..180", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(181.5, -17);
    s.click(-178.5 - 360 * 2, -17.5);
    assert.deepEqual(plan()?.points, [
      [-178.5, -17],
      [-178.5, -17.5],
    ]);
  });
});

describe("passive refresh (I1)", () => {
  it("keeps a user's route and its progress when the panel resumes an existing plan", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const userId = useAppStore.getState().addGeoJsonLayer("My route", {
      type: "FeatureCollection",
      features: [],
    });
    s.extraIds.push(userId);
    setRouteAnimationSettings({ layerId: userId, progress: 0.4 });
    const updates = s.updates;
    resumeFlightPlan(s.app);
    assert.equal(getRouteAnimationSettings().layerId, userId);
    assert.equal(getRouteAnimationSettings().progress, 0.4);
    assert.equal(s.updates, updates, "an existing layer is not rebuilt on mount");
    void refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(getRouteAnimationSettings().layerId, userId);
    assert.equal(getRouteAnimationSettings().progress, 0.4);
    useAppStore.getState().removeLayer(userId);
  });

  it("builds a missing layer on resume without selecting it", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    finishFlightPlan();
    const [id] = [...s.layers.keys()];
    s.layers.delete(id);
    setRouteAnimationSettings({ layerId: null, progress: 0.3 });
    resumeFlightPlan(s.app);
    assert.equal(s.layers.size, 1);
    assert.equal(getRouteAnimationSettings().layerId, null);
    assert.equal(getRouteAnimationSettings().progress, 0.3);
  });

  it("still selects the plan layer for edits made in the tool", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    setRouteAnimationSettings({ layerId: null, progress: 0.4 });
    updateFlightPlanOptions(s.app, { height: 200 });
    assert.equal(getRouteAnimationSettings().layerId, [...s.layers.keys()][0]);
  });
});

describe("terrain loading (I2)", () => {
  const sourceLoaded = { sourceId: "dem", isSourceLoaded: true };

  afterEach(() => {
    mock.timers.reset();
  });

  it("does not turn an unloaded DEM into sea-level heights", () => {
    const s = setup();
    s.setTerrain(() => 500);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const good = zs(onlyLayer(s));
    assert.equal(good[0], 500);
    s.setDemState("loading");
    const updates = s.updates;
    void refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(s.updates, updates, "the layer keeps its previous Z");
    assert.deepEqual(zs(onlyLayer(s)), good);
    assert.equal(getFlightPlanGroundMissing(), false);
  });

  it("keeps the layer while part of the path is off screen or not drawn (passive refresh)", () => {
    const s = setup();
    s.setTerrain(() => 500);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.2, 0);
    const good = zs(onlyLayer(s));
    s.setTerrain(([lng]) => (lng < 0.1 ? 900 : 1500));
    s.setDrawnWhere(([lng]) => lng < 0.1);
    const updates = s.updates;
    void refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(s.updates, updates, "half the path is not drawn: keep the previous Z");
    assert.deepEqual(zs(onlyLayer(s)), good);
    void refreshFlightPlanLayer(s.app, { select: true });
    assert.equal(s.updates, updates + 1, "an edit still builds from what is known");
    s.setDrawnWhere(null);
    s.setTerrain(([lng]) => (lng < 0.1 ? 900 : 2000));
    void refreshFlightPlanLayer(s.app, { select: false });
    assert.equal(s.updates, updates + 2, "the whole path is drawn: the new ground is used");
    assert.ok(Math.max(...zs(onlyLayer(s))) > 2100, "the far half follows the new ground");
  });

  it("re-samples once, after a debounce, when the terrain source finishes loading", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    s.setTerrain(() => 0);
    s.setDemState("loading");
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const before = Math.max(...zs(onlyLayer(s)));
    s.setTerrain(() => 800);
    s.setDemState("loaded");
    const updates = s.updates;
    s.fire("sourcedata", { sourceId: "other", isSourceLoaded: true });
    s.fire("sourcedata", { sourceId: "dem", isSourceLoaded: false });
    mock.timers.tick(1000);
    assert.equal(s.updates, updates, "other sources and partial loads are ignored");
    s.fire("sourcedata", sourceLoaded);
    s.fire("sourcedata", sourceLoaded);
    s.fire("terrain");
    mock.timers.tick(299);
    assert.equal(s.updates, updates, "still waiting");
    mock.timers.tick(2);
    assert.equal(s.updates, updates + 1, "one write for the burst");
    const after = zs(onlyLayer(s));
    assert.equal(after[0], 800);
    assert.ok(Math.max(...after) > before + 600);
  });

  it("does not write the store when no Z moved by more than a metre", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    s.setTerrain(() => 500);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    const updates = s.updates;
    s.setTerrain(() => 500.4);
    s.fire("terrain");
    mock.timers.tick(400);
    assert.equal(s.updates, updates);
    s.setTerrain(() => 503);
    s.fire("terrain");
    mock.timers.tick(400);
    assert.equal(s.updates, updates + 1);
  });

  it("does not select the route when it re-samples", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    s.setTerrain(() => 500);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    setRouteAnimationSettings({ layerId: null, progress: 0.6 });
    s.setTerrain(() => 900);
    s.fire("terrain");
    mock.timers.tick(400);
    assert.equal(getRouteAnimationSettings().layerId, null);
    assert.equal(getRouteAnimationSettings().progress, 0.6);
  });

  it("removes the terrain listeners on clear", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    assert.equal(s.handlers.get("terrain")?.size, 1);
    assert.equal(s.handlers.get("sourcedata")?.size, 1);
    clearFlightPlan(s.app);
    assert.equal(s.handlers.get("terrain")?.size ?? 0, 0);
    assert.equal(s.handlers.get("sourcedata")?.size ?? 0, 0);
  });

  it("removes the terrain listeners when the engine detaches, and a pending refresh is dropped", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup(true);
    openRouteAnimationPanel(s.app);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    s.setTerrain(() => 900);
    s.fire("terrain");
    const updates = s.updates;
    closeRouteAnimationPanel(s.app);
    assert.equal(s.handlers.get("terrain")?.size ?? 0, 0);
    assert.equal(s.handlers.get("sourcedata")?.size ?? 0, 0);
    mock.timers.tick(1000);
    assert.equal(s.updates, updates);
  });

  it("keeps a single set of listeners however many edits are made", () => {
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    s.click(0.1, 0.1);
    updateFlightPlanOptions(s.app, { height: 250 });
    assert.equal(s.handlers.get("terrain")?.size, 1);
    assert.equal(s.handlers.get("sourcedata")?.size, 1);
  });
});

describe("heights fill in as terrain loads later", () => {
  const sourceLoaded = { sourceId: "dem", isSourceLoaded: true };

  afterEach(() => {
    mock.timers.reset();
  });

  /** A plan whose far half is off screen when it is built. */
  function longPlan(s: Stub): number[] {
    s.setTerrain(([lng]) => (lng < 0.1 ? 400 : 1200));
    s.setDrawnWhere(([lng]) => lng < 0.1);
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.2, 0);
    return zs(onlyLayer(s));
  }

  it("fills the unresolved points on a later DEM event without an edit", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    const before = longPlan(s);
    assert.ok(Math.max(...before) < 1000, "the far half had no ground yet");
    s.setDrawnWhere(null);
    const updates = s.updates;
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.equal(s.updates, updates + 1, "one write");
    assert.ok(Math.max(...zs(onlyLayer(s))) > 1300, "the far half now follows the DEM");
  });

  it("re-samples only the points that had no ground", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    longPlan(s);
    // The near part is drawn now; the far end stays unresolved.
    s.setDrawnWhere(([lng]) => lng < 0.15);
    s.setTerrain(([lng]) => (lng < 0.1 ? 400 : 1200));
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.equal(s.handlers.get("sourcedata")?.size, 1, "still waiting for the far end");
    const mid = zs(onlyLayer(s));
    // The near ground now reads differently, but a sampled point is not asked again.
    s.setTerrain(([lng]) => (lng < 0.1 ? 9000 : 3000));
    s.setDrawnWhere(([lng]) => lng < 0.15);
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    const after = zs(onlyLayer(s));
    assert.equal(after[0], mid[0], "the near point kept its height");
    s.setDrawnWhere(null);
    s.setTerrain(([lng]) => (lng < 0.1 ? 9000 : 3000));
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    const last = zs(onlyLayer(s));
    assert.equal(last[0], mid[0], "still not re-sampled");
    assert.ok(last[last.length - 1] >= 2999, "the far end took the new ground");
  });

  it("keeps a good height when a full re-sample finds nothing for that point", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    longPlan(s);
    const good = zs(onlyLayer(s));
    s.setDrawnWhere(() => false);
    s.fire("terrain");
    mock.timers.tick(400);
    assert.equal(zs(onlyLayer(s))[0], good[0]);
  });

  it("does not change heights when a passive event resolves nothing (coarse fallback kept)", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    s.setCoarse(() => 700);
    const before = longPlan(s);
    const updates = s.updates;
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.equal(s.updates, updates, "no write");
    assert.deepEqual(zs(onlyLayer(s)), before);
    // The far half stays above its coarse 700 m ground, not pulled down to the near 400 m.
    assert.ok(Math.max(...before) > 800);
  });

  it("keeps watching points the replacement terrain has not drawn yet", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    longPlan(s);
    s.setDrawnWhere(null);
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.equal(s.handlers.get("sourcedata")?.size ?? 0, 0, "all points known");
    const good = zs(onlyLayer(s));
    // A new DEM is switched on; none of its tiles is drawn yet.
    s.setTerrain(() => 3000);
    s.setDrawnWhere(() => false);
    s.fire("terrain");
    mock.timers.tick(400);
    assert.deepEqual(zs(onlyLayer(s)), good, "the old heights stand in meanwhile");
    assert.equal(s.handlers.get("sourcedata")?.size, 1, "still waiting for the new DEM");
    s.setDrawnWhere(null);
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.ok(Math.min(...zs(onlyLayer(s))) >= 3000, "the new terrain arrived");
  });

  it("keeps saved heights where a passive refresh has no ground yet", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    s.setTerrain(([lng]) => (lng < 0.1 ? 400 : 1200));
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.2, 0);
    const saved = zs(onlyLayer(s));
    finishFlightPlan();
    // As after a map swap: the samples are forgotten and the far half is not drawn.
    clearFlightPlanMemos(s);
    s.setTerrain(([lng]) => (lng < 0.1 ? 600 : 1200));
    s.setDrawnWhere(([lng]) => lng < 0.1);
    void refreshFlightPlanLayer(s.app, { select: false });
    const after = zs(onlyLayer(s));
    assert.equal(after[after.length - 2], saved[saved.length - 2], "the far half kept its height");
    assert.ok(after[1] > saved[1], "the near half followed the new ground");
  });

  it("never replaces a good height with a null sample", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    longPlan(s);
    const good = zs(onlyLayer(s));
    s.setDrawnWhere(() => false);
    const updates = s.updates;
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.equal(s.updates, updates, "nothing new, nothing written");
    assert.deepEqual(zs(onlyLayer(s)), good);
  });

  it("stops watching the DEM once all points are known, and a terrain event then writes nothing", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    longPlan(s);
    assert.equal(s.handlers.get("sourcedata")?.size, 1);
    s.setDrawnWhere(null);
    s.fire("sourcedata", sourceLoaded);
    mock.timers.tick(400);
    assert.equal(s.handlers.get("sourcedata")?.size ?? 0, 0, "nothing left unresolved");
    assert.equal(s.handlers.get("terrain")?.size, 1, "terrain switches are still followed");
    const updates = s.updates;
    s.fire("terrain");
    mock.timers.tick(400);
    assert.equal(s.updates, updates);
  });

  it("makes the no-terrain notice follow the terrain switch", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    assert.equal(getFlightPlanGroundMissing(), true);
    let notified = 0;
    const off = subscribeFlightPlanTool(() => (notified += 1));
    s.setTerrain(() => 300);
    s.fire("terrain");
    assert.equal(getFlightPlanGroundMissing(), false, "updates before the debounce");
    s.setTerrain(null);
    s.fire("terrain");
    assert.equal(getFlightPlanGroundMissing(), true);
    assert.ok(notified >= 2);
    off();
  });

  it("re-arms the watcher after the engine is swapped", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup(true);
    const terrainListeners = () => s.handlers.get("terrain")?.size ?? 0;
    openRouteAnimationPanel(s.app);
    const engineOnly = terrainListeners();
    startFlightPlan(s.app);
    s.click(0, 0);
    s.click(0.1, 0);
    assert.equal(terrainListeners(), engineOnly + 1);
    // Swap: the engine detaches, then a new one attaches to the same plan.
    closeRouteAnimationPanel(s.app);
    assert.equal(terrainListeners(), 0);
    openRouteAnimationPanel(s.app);
    assert.equal(terrainListeners(), engineOnly + 1, "watching again");
    s.setTerrain(() => 700);
    s.fire("terrain");
    mock.timers.tick(400);
    assert.ok(zs(onlyLayer(s))[0] >= 700, "heights follow the terrain again");
  });

  it("does not re-arm when no plan exists", () => {
    const s = setup(true);
    openRouteAnimationPanel(s.app);
    const engineOnly = s.handlers.get("terrain")?.size ?? 0;
    closeRouteAnimationPanel(s.app);
    openRouteAnimationPanel(s.app);
    assert.equal(s.handlers.get("terrain")?.size ?? 0, engineOnly);
  });
});

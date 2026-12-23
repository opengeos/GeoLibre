/**
 * The "Plan flight" tool of Route Animation: collects map clicks into a flight
 * plan, saves it in the Route Animation settings (so it travels with the
 * project) and keeps a "Flight plan" line layer with Z in step with it. Route
 * Animation flies that layer, so the aircraft follows the planned heights.
 *
 * The panel drives it through the exported functions only. Typical call
 * sequence: `startFlightPlan(app)`, the user clicks A, B and any waypoints,
 * `updateFlightPlanOptions(app, { height: 300 })` as the controls change,
 * `finishFlightPlan()` to stop collecting clicks, and `clearFlightPlan(app)` to
 * throw the plan away.
 */
import {
  ELLIPSOIDS,
  getActiveEllipsoid,
  getActiveMeanRadiusMeters,
  meanRadiusMeters,
  normalizeLongitude,
  sampleMapTerrain,
  sampleRemoteElevations,
  useAppStore,
  type FetchLike,
  type TerrainMapLike,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import type { GeoLibreAppAPI } from "../types";
import {
  getRouteAnimationSettings,
  setRouteAnimationSettings,
  subscribeRouteAnimationEngineAttach,
  subscribeRouteAnimationEngineDetach,
} from "./maplibre-route-animation";
import {
  FLIGHT_PLAN_DEFAULT_HEIGHT_M,
  FLIGHT_PLAN_DEFAULT_LANDING_M,
  FLIGHT_PLAN_DEFAULT_TAKEOFF_M,
  FLIGHT_PLAN_DEFAULT_TRANSITION_M,
  FLIGHT_PLAN_FLAG,
  FLIGHT_PLAN_LAYER_NAME,
  FLIGHT_PLAN_MAX_POINTS,
  FLIGHT_PLAN_MIN_POINT_GAP_M,
  buildFlightPlanFeature,
  flightPlanPath,
  flightPlansEqual,
  unwrapLongitudes,
  type FlightPlan,
} from "./route-flight-plan-feature";
import { haversineMeters } from "./route-flight-plan";
import { getStyleMap } from "./style-map";

type LngLat = [number, number];

/** The options the panel can change; the points change only through clicks. */
export type FlightPlanOptions = Partial<Omit<FlightPlan, "points">>;

/** Style of the plan line: a distinct colour, drawn in 3D from its Z values. */
const PLAN_LAYER_STYLE = {
  strokeColor: "#f97316",
  strokeWidth: 3,
  elevation3dEnabled: true,
  elevation3dVerticalScale: 1,
  elevation3dOffset: 0,
} as const;

let planning = false;
let layerId: string | null = null;
let groundMissing = false;
let generation = 0;
let detachClicks: (() => void) | null = null;
/**
 * The plan of a selecting refresh from its start until a refresh completes, so
 * a passive refresh that supersedes it still selects the layer. Another
 * project's plan does not match it.
 */
let pendingSelect: FlightPlan | null = null;
/** Drops the wait for the editor lock on the plan layer to end, if one is armed. */
let stopRetryWatch: (() => void) | null = null;
/** True from a write refused by an editor lock until a write succeeds. */
let writePending = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to changes of the planning flag and the terrain notice. */
export function subscribeFlightPlanTool(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True while map clicks are being collected as plan points. */
export function isFlightPlanning(): boolean {
  return planning;
}

/**
 * True when the last build found no terrain under the path, so the heights
 * count from sea level. The panel shows "No terrain: heights use sea level".
 */
export function getFlightPlanGroundMissing(): boolean {
  return groundMissing;
}

// ---------------------------------------------------------------------------
// Ground sampling
// ---------------------------------------------------------------------------

/**
 * Below this map zoom a DEM pixel is wider than about 100 m, so the drawn ground
 * averages ridges and valleys and can be a kilometre off in the mountains.
 */
const DETAILED_DEM_MIN_ZOOM = 11;

/** Zoom of the map; Infinity on the Cesium globe, which samples its most detailed ground. */
function mapZoom(app: GeoLibreAppAPI): number {
  return (getStyleMap(app) as unknown as TerrainMapLike | null)?.getZoom?.() ?? Infinity;
}

/** MapLibre is synchronous: null for every point when terrain is off, and for points whose DEM tile is not loaded. */
function sampleMapLibreGround(
  map: TerrainMapLike,
  path: LngLat[],
  drawnOnly: boolean,
): (number | null)[] {
  // Sample with wrapped longitudes; the plan line itself is drawn unwrapped.
  const wrapped = path.map(([lng, lat]): LngLat => [normalizeLongitude(lng), lat]);
  return sampleMapTerrain(map, wrapped, { drawnOnly }) ?? path.map(() => null);
}

interface CesiumLike {
  Cartographic: { fromDegrees: (lng: number, lat: number) => unknown };
  sampleTerrainMostDetailed: (
    provider: unknown,
    points: unknown[],
  ) => Promise<{ height: number }[]>;
}

/** Cesium is asynchronous. Any failure leaves the ground unknown (all null). */
async function sampleCesiumGround(app: GeoLibreAppAPI, path: LngLat[]): Promise<(number | null)[]> {
  const none = path.map(() => null);
  try {
    const handle = app.getCesiumScene?.();
    if (!handle) return none;
    const C = handle.Cesium as unknown as CesiumLike;
    const provider = (handle.viewer as unknown as { terrainProvider?: unknown }).terrainProvider;
    if (!provider || typeof C.sampleTerrainMostDetailed !== "function") return none;
    const sampled = await C.sampleTerrainMostDetailed(
      provider,
      path.map(([lng, lat]) => C.Cartographic.fromDegrees(lng, lat)),
    );
    return path.map((_, i) => {
      const h = sampled[i]?.height;
      return typeof h === "number" && Number.isFinite(h) ? h : null;
    });
  } catch {
    return none;
  }
}

function sampleGround(
  app: GeoLibreAppAPI,
  path: LngLat[],
  drawnOnly: boolean,
): (number | null)[] | Promise<(number | null)[]> {
  const map = getStyleMap(app);
  if (map) return sampleMapLibreGround(map as unknown as TerrainMapLike, path, drawnOnly);
  return sampleCesiumGround(app, path);
}

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

function layerExists(app: GeoLibreAppAPI, id: string | null): id is string {
  return id !== null && (app.getLayers?.() ?? []).includes(id);
}

/** True when the data carries the tool's flag on the collection or on its first feature. */
function hasPlanFlag(data: FeatureCollection | undefined): boolean {
  if (!data) return false;
  if ((data as unknown as Record<string, unknown>)[FLIGHT_PLAN_FLAG] === true) return true;
  return data.features?.[0]?.properties?.[FLIGHT_PLAN_FLAG] === true;
}

/**
 * The plan's layer: the one made in this session, else the saved route layer if
 * it carries our flag, else any layer that does (the route may have been moved
 * to another layer before the project was saved).
 */
function findPlanLayer(app: GeoLibreAppAPI): string | null {
  if (layerExists(app, layerId)) return layerId;
  const saved = getRouteAnimationSettings().layerId;
  const flagged = useAppStore
    .getState()
    .layers.filter((l) => l.type === "geojson" && hasPlanFlag(l.geojson))
    .map((l) => l.id);
  const found =
    saved !== null && flagged.includes(saved) && layerExists(app, saved)
      ? saved
      : (flagged.find((id) => layerExists(app, id)) ?? null);
  layerId = found;
  return found;
}

/** A feature collection carrying the tool's provenance flag, so the layer can be recognised later. */
function planCollection(features: FeatureCollection["features"]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features,
    [FLIGHT_PLAN_FLAG]: true,
  } as FeatureCollection;
}

/** Options of {@link refreshFlightPlanLayer}. */
export interface FlightPlanRefreshOptions {
  /**
   * True for clicks and edits made in the tool: the plan layer becomes the
   * Route Animation route. False for passive refreshes (the panel opening, the
   * terrain loading), which never move the selection or reset progress.
   */
  select: boolean;
  /**
   * Passive refreshes only: sample every point again instead of just the ones
   * that had no ground sample yet. Set when the terrain itself changed.
   */
  resampleAll?: boolean;
}

/**
 * The drawn ground sample of each densified path point, null where none was
 * available yet (off screen, or its DEM tile not loaded). Later passive
 * refreshes fill the nulls in and never replace a sample with null.
 */
let groundMemo: (number | null)[] | null = null;

/**
 * The detailed ground known at each path point {@link groundMemo} was sampled
 * at, null where there is none. It also keeps the points an edit made zoomed in
 * watches again, so the edit neither loses their ground nor asks for it twice.
 */
let knownGround = new Map<string, number | null>();

/** True when {@link knownGround} was built from this path, in this order. */
function sameOrder(path: LngLat[]): boolean {
  const keys = [...new Set(path.map((p) => p.join()))];
  const known = [...knownGround.keys()];
  return keys.length === known.length && keys.every((k, i) => k === known[i]);
}

/**
 * The coarse parent-tile height an edit used for points that were not drawn.
 * Kept beside {@link groundMemo} so a passive refresh that resolves nothing
 * builds the same heights instead of filling those points from their neighbours.
 */
let coarseMemo: (number | null)[] | null = null;

/** Map zoom {@link coarseMemo} was drawn at, so zooming out does not make it coarser. */
let coarseZoom = 0;

/** Radius of the body the samples above were taken on. */
let sampledOnM: number | null = null;

/** The plan whose line still has the heights of the body the project was on before. */
let oldBodyPlan: FlightPlan | null = null;

/** Wait this long after the last edit before asking the elevation service. */
const REMOTE_GROUND_DELAY_MS = 600;
/**
 * A path with more vertices keeps the ground of the map, to spare the free
 * service. The path has about one vertex per kilometre plus the corners of the
 * height profile, so this is about 1000 km, less for a plan with many stretches.
 */
const REMOTE_GROUND_MAX_POINTS = 1000;

let remoteTimer: ReturnType<typeof setTimeout> | undefined;
/** Cancels the requests of a previous ask, whose answer no longer matters. */
let remoteAbort: AbortController | undefined;
/**
 * The plan the service was last asked for, so a failure is not retried on every
 * DEM event. Follows edits of the heights while the answer is on its way.
 */
let remoteAsked: FlightPlan | null = null;

/** Drop a pending ask of the elevation service and cancel its requests in flight. */
function cancelRemoteGround(): void {
  clearTimeout(remoteTimer);
  remoteTimer = undefined;
  remoteAbort?.abort();
  remoteAbort = undefined;
}

/** A fetch aborted by either its own signal (the request timeout) or `cancel`. */
function fetchUntil(cancel: AbortSignal): FetchLike {
  return (url, init) => {
    const both = new AbortController();
    const stop = (): void => both.abort();
    init?.signal?.addEventListener("abort", stop, { once: true });
    cancel.addEventListener("abort", stop, { once: true });
    if (init?.signal?.aborted || cancel.aborted) stop();
    return fetch(url, { ...init, signal: both.signal });
  };
}

/**
 * Take the ground still missing under a plan from the public elevation service
 * the Measure tool uses too (Earth only). When it does not answer, the heights
 * still settle once the map is zoomed in on the path.
 *
 * The plan is read from {@link remoteAsked}, not passed in: the caller sets it
 * first, and an edit of the heights replaces it while the answer is on its way.
 */
function requestRemoteGround(app: GeoLibreAppAPI, path: LngLat[], ground: (number | null)[]): void {
  cancelRemoteGround();
  const missing = path.map((_, i) => i).filter((i) => ground[i] === null);
  if (missing.length === 0 || path.length > REMOTE_GROUND_MAX_POINTS) return;
  const wanted = (): boolean =>
    flightPlansEqual(getRouteAnimationSettings().flightPlan, remoteAsked) &&
    getActiveEllipsoid().id === "earth" &&
    terrainEnabled(app);
  remoteTimer = setTimeout(async () => {
    remoteTimer = undefined;
    if (!wanted()) return;
    // Zoomed in meanwhile: the map's ground is detailed, and a later zoomed-out refresh asks again.
    if (mapZoom(app) >= DETAILED_DEM_MIN_ZOOM) {
      remoteAsked = null;
      return;
    }
    const abort = new AbortController();
    remoteAbort = abort;
    const remote = await sampleRemoteElevations(
      missing.map((i) => path[i]),
      fetchUntil(abort.signal),
    );
    if (remoteAbort === abort) remoteAbort = undefined;
    const plan = remoteAsked;
    if (!plan || abort.signal.aborted || !wanted()) return;
    const answered = new Map(path.map((p, i) => [p.join(), ground[i]]));
    missing.forEach((i, k) => {
      // A path can pass a point twice, and only one of the two may be answered.
      if (remote[k] !== null) answered.set(path[i].join(), remote[k]);
    });
    // Heights edited meanwhile can move the corners of the path: ask for the new ones next.
    const now = flightPlanPath(plan, getActiveMeanRadiusMeters());
    const moved = now.some((p) => !answered.has(p.join()));
    if (moved) remoteAsked = null;
    if (remote.some((g) => g !== null)) {
      // The samples are gone when the panel closed meanwhile: go on from those of the request.
      const aligned = groundMemo !== null && sameOrder(now);
      const samples = (aligned && groundMemo) || [];
      const standIns = (aligned && coarseMemo) || [];
      const merged = now.map((p, i) => samples[i] ?? answered.get(p.join()) ?? null);
      // Zoomed in, the map has better ground to come for what it has not drawn
      // yet, so there the answer only stands in.
      const detailed = mapZoom(app) >= DETAILED_DEM_MIN_ZOOM;
      groundMemo = detailed ? now.map((_, i) => samples[i] ?? null) : merged;
      coarseMemo = groundMemo.map((g, i) =>
        g === null ? (merged[i] ?? standIns[i] ?? null) : null,
      );
      knownGround = new Map(now.map((p, i) => [p.join(), merged[i]]));
    } else if (!moved) {
      // Nothing answered (the service failed): keep the state as it is.
      return;
    }
    refreshQuietly(app, { select: false });
  }, REMOTE_GROUND_DELAY_MS);
}

/** Z values closer than this to the layer's current ones are not written again. */
const Z_CHANGE_TOLERANCE_M = 1;

/** The coordinates last written to the plan layer, to skip no-change writes when the store has no copy. */
let lastWritten: { id: string; coordinates: number[][] } | null = null;

function currentCoordinates(id: string): number[][] | null {
  const stored = useAppStore.getState().layers.find((l) => l.id === id);
  if (stored?.type === "geojson") {
    const geometry = stored.geojson?.features?.[0]?.geometry;
    return geometry?.type === "LineString" ? geometry.coordinates : null;
  }
  return lastWritten?.id === id ? lastWritten.coordinates : null;
}

/** True when both lines have the same vertices and no Z differs by more than the tolerance. */
function sameLine(a: number[][] | null, b: number[][]): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every(
    (c, i) =>
      Math.abs(c[0] - b[i][0]) < 1e-9 &&
      Math.abs(c[1] - b[i][1]) < 1e-9 &&
      Math.abs((c[2] ?? 0) - (b[i][2] ?? 0)) <= Z_CHANGE_TOLERANCE_M,
  );
}

/** True when terrain is switched on in a MapLibre map. */
function terrainEnabled(app: GeoLibreAppAPI): boolean {
  const map = getStyleMap(app) as unknown as TerrainMapLike | null;
  return Boolean(map?.getTerrain?.());
}

/**
 * Rebuild the plan layer from the saved plan: sample the ground along the
 * densified path, build the Z line and write it to the layer, creating the
 * layer once the plan has two points and (with `select`) making it the Route
 * Animation route. A plan below two points removes the layer. A newer call
 * supersedes an older one still waiting on an async ground sample.
 *
 * A passive refresh (`select: false`) leaves the selection and progress alone,
 * keeps the layer as it is while terrain is on but its DEM is not drawn under
 * the whole path, and skips the write when no Z moved by more than a metre.
 */
export async function refreshFlightPlanLayer(
  app: GeoLibreAppAPI,
  options: FlightPlanRefreshOptions = { select: true },
): Promise<void> {
  generation += 1;
  const mine = generation;
  const plan = getRouteAnimationSettings().flightPlan;
  if (options.select) pendingSelect = plan;
  // A selection left by a refresh of another plan (superseded by another
  // project) must not select this plan's layer later.
  else if (!flightPlansEqual(pendingSelect, plan)) pendingSelect = null;
  const radiusM = getActiveMeanRadiusMeters();
  const path = plan ? flightPlanPath(plan, radiusM) : [];
  if (!plan || path.length < 2) {
    cancelRemoteGround();
    // Only an edit removes the layer: a passive refresh may run after another
    // project has opened, on a layer that is not ours.
    const existing = options.select ? findPlanLayer(app) : null;
    if (existing) {
      deselectRoute(existing);
      app.removeLayer?.(existing);
    }
    if (writePending) stopRetryWatching();
    layerId = null;
    lastWritten = null;
    groundMemo = null;
    coarseMemo = null;
    pendingSelect = null;
    setMissing(false);
    return;
  }
  const samePlan = (): boolean => flightPlansEqual(getRouteAnimationSettings().flightPlan, plan);
  // A newer call, or a project or body changed while a sample was pending, wins.
  const stale = (): boolean =>
    mine !== generation || !samePlan() || getActiveMeanRadiusMeters() !== radiusM;
  // A newer call owns the pending selection; a plan replaced under this call
  // (another project) drops it. A body change keeps it for the rebuild.
  const dropStale = (): void => {
    if (mine === generation && !samePlan()) pendingSelect = null;
  };
  const terrainOn = terrainEnabled(app);
  // Zoomed far out, the drawn terrain is too coarse to trust and only stands in.
  const zoom = mapZoom(app);
  const tooCoarse = terrainOn && zoom < DETAILED_DEM_MIN_ZOOM;
  // False after the panel closed or another project opened: nothing is sampled yet.
  const sampled = groundMemo !== null && path.every((p) => knownGround.has(p.join()));
  // A passive refresh of a line the user has changed ends before sampling the
  // ground it would throw away. The same check runs again after the samples.
  if (!options.select && !flightPlansEqual(pendingSelect, plan)) {
    const changed = findPlanLayer(app);
    if (changed && !isUntouched(changed, plan)) {
      if (writePending) stopRetryWatching();
      return;
    }
    // Heights saved with the project are better than coarse ground.
    if (changed && tooCoarse && !sampled && hasGroundHeights(changed, plan, radiusM)) return;
  }
  // The terrain as drawn is the only ground a passive refresh trusts: elsewhere
  // MapLibre answers from a coarse parent tile. An edit also falls back to that
  // answer for the points that are not drawn, so a plan never starts blank.
  // Nothing sampled on another body says anything about this one.
  const movedBody = sampledOnM !== null && sampledOnM !== radiusM;
  if (movedBody) {
    groundMemo = null;
    coarseMemo = null;
    knownGround = new Map();
  }
  sampledOnM = radiusM;
  // The memo pairs heights with points by index, so it needs the same points in the same order.
  const memo = sampled && groundMemo?.length === path.length && sameOrder(path) ? groundMemo : null;
  // Ground of the terrain before a change says nothing about the new one.
  const known = path.map((p) =>
    terrainOn && groundMemo && !options.resampleAll ? (knownGround.get(p.join()) ?? null) : null,
  );
  let ground: (number | null)[];
  if (options.select) {
    // Arrays are used as they are: awaiting one would delay the MapLibre path by a tick.
    const drawnRaw = sampleGround(app, path, true);
    const drawn = Array.isArray(drawnRaw) ? drawnRaw : await drawnRaw;
    const looseRaw = getStyleMap(app) ? sampleGround(app, path, false) : drawn;
    const loose = Array.isArray(looseRaw) ? looseRaw : await looseRaw;
    if (stale()) return dropStale();
    // Zoomed in, the points off screen stay watched: what is known only stands in.
    const trusted = tooCoarse ? known : drawn;
    const standIn = drawn.map((g, i) => {
      const coarse = g ?? loose[i] ?? null;
      return coarse === null || tooCoarse ? coarse : (known[i] ?? coarse);
    });
    groundMemo = trusted;
    coarseMemo = trusted.map((g, i) => (g === null ? standIn[i] : null));
    coarseZoom = zoom;
    ground = trusted.map((g, i) => g ?? standIn[i]);
  } else {
    // Only the points still unknown are sampled again, unless the terrain changed.
    const todo = path
      .map((_, i) => i)
      .filter((i) => !memo || !terrainOn || options.resampleAll || memo[i] === null);
    const freshRaw = sampleGround(
      app,
      todo.map((i) => path[i]),
      true,
    );
    const fresh = Array.isArray(freshRaw) ? freshRaw : await freshRaw;
    if (stale()) return dropStale();
    const prev = memo && terrainOn ? memo : null;
    const before = prev && coarseMemo?.length === path.length ? coarseMemo : null;
    // After a terrain change every point starts unresolved, so the ones the new
    // terrain has not drawn yet stay watched. Their old samples only stand in
    // for the heights, like the coarse heights of an edit.
    const merged: (number | null)[] =
      prev && !options.resampleAll
        ? prev.map((g, i) => g ?? (tooCoarse ? known[i] : null))
        : path.map(() => null);
    const standIn = path.map((_, i) => prev?.[i] ?? before?.[i] ?? null);
    const coarser = zoom < coarseZoom && !options.resampleAll;
    todo.forEach((i, k) => {
      const sample = fresh[k] ?? null;
      if (sample === null) return;
      if (!tooCoarse) merged[i] = sample;
      else if (standIn[i] === null || (!coarser && (prev?.[i] ?? null) === null))
        standIn[i] = sample;
    });
    if (tooCoarse && !coarser) coarseZoom = zoom;
    groundMemo = merged;
    coarseMemo = merged.map((g, i) => (g === null ? standIn[i] : null));
    ground = merged.map((g, i) => g ?? standIn[i]);
  }
  const detailed = groundMemo;
  knownGround = new Map(path.map((p, i) => [p.join(), detailed[i] ?? known[i]]));
  const select = options.select || flightPlansEqual(pendingSelect, plan);
  syncDemWatch?.();
  const existing = findPlanLayer(app);
  // Only an edit of the plan replaces a layer the user has changed since.
  if (existing && !select && !isUntouched(existing, plan)) {
    if (writePending) stopRetryWatching();
    return;
  }
  if (
    options.select &&
    remoteAbort &&
    remoteAsked &&
    terrainOn &&
    !movedBody &&
    flightPlansEqual({ ...plan, points: remoteAsked.points }, plan)
  ) {
    // Only the heights were edited: the answer on its way still fits the points.
    remoteAsked = plan;
  } else if (
    options.select ||
    options.resampleAll ||
    !existing ||
    flightPlansEqual(oldBodyPlan, plan)
  ) {
    cancelRemoteGround();
    remoteAsked = null;
  }
  if (tooCoarse && !flightPlansEqual(remoteAsked, plan)) {
    remoteAsked = plan;
    requestRemoteGround(app, path, detailed);
  }
  // Terrain is on but nothing is drawn under the path yet (the DEM is still
  // loading): heights built now would count from sea level and overwrite good
  // ones. Keep the layer as it is; the next DEM event tries again.
  if (!options.select && existing && terrainOn && ground.every((g) => g === null)) {
    // An edit still waiting for the editor stays pending until it is written.
    if (!writePending) finishRefresh(existing, select);
    return;
  }
  const built = buildFlightPlanFeature(plan, ground, radiusM);
  if (!built.feature) return;
  const fc: FeatureCollection = {
    type: "FeatureCollection",
    features: [built.feature],
  };
  setMissing(built.groundMissing);

  let id = existing;
  if (id) {
    // Attributes the user added to the line survive the rebuild.
    const stored = useAppStore.getState().layers.find((l) => l.id === id);
    built.feature.properties = {
      ...stored?.geojson?.features?.[0]?.properties,
      ...built.feature.properties,
    };
    const bodyChanged = flightPlansEqual(oldBodyPlan, plan);
    if (!options.select && terrainOn && !bodyChanged) {
      keepSavedHeights(currentCoordinates(id), built.feature.geometry.coordinates, ground);
    }
    if (!options.select && sameLine(currentCoordinates(id), built.feature.geometry.coordinates)) {
      oldBodyPlan = null;
      finishRefresh(id, select);
      return;
    }
    if (app.updateGeoJsonLayer?.(id, planCollection(fc.features)) === false) {
      // GeoEditor holds the layer: write again once its session ends.
      retryWhenUnlocked(app);
      return;
    }
  } else {
    id = app.addGeoJsonLayer(FLIGHT_PLAN_LAYER_NAME, planCollection(fc.features));
    layerId = id;
    useAppStore.getState().setLayerStyle(id, { ...PLAN_LAYER_STYLE });
  }
  lastWritten = { id, coordinates: built.feature.geometry.coordinates };
  oldBodyPlan = null;
  if (writePending) stopRetryWatching();
  finishRefresh(id, select);
}

/**
 * End a refresh that ran to completion: with `select`, make the layer the
 * route, but only when it is not already, so editing heights never rewinds a
 * flight in progress.
 */
function finishRefresh(id: string, select: boolean): void {
  pendingSelect = null;
  if (select && getRouteAnimationSettings().layerId !== id) {
    setRouteAnimationSettings({ layerId: id, progress: 0, playing: false });
  }
}

/**
 * Where a passive refresh still has no ground for a point, keep the height the
 * layer already has there instead of one filled in from the neighbours. Only
 * when both lines have the same vertices (the plan did not change).
 */
function keepSavedHeights(
  saved: number[][] | null,
  next: number[][],
  ground: (number | null)[],
): void {
  if (!saved || saved.length !== next.length || ground.length !== next.length) return;
  const aligned = saved.every(
    (c, i) => Math.abs(c[0] - next[i][0]) < 1e-9 && Math.abs(c[1] - next[i][1]) < 1e-9,
  );
  if (!aligned) return;
  next.forEach((c, i) => {
    const z = saved[i][2];
    if (ground[i] === null && typeof z === "number" && Number.isFinite(z)) c[2] = z;
  });
}

/**
 * After a write refused by an editor lock, refresh again when a GeoEditor
 * session ends or the active map tool changes, until a write succeeds. A
 * passive refresh that does not write (terrain still loading) leaves the retry
 * armed. The retry runs after the event, once the host has released the lock.
 */
function retryWhenUnlocked(app: GeoLibreAppAPI): void {
  writePending = true;
  if (stopRetryWatch) return;
  const retry = (): void => {
    setTimeout(() => {
      if (writePending) refreshQuietly(app, { select: false });
    }, 0);
  };
  const unsubscribes = [
    app.onEditSessionChange?.((change) => {
      if (change.state === "ended") retry();
    }),
    app.onActiveMapToolChange?.(() => retry()),
  ].filter((u): u is () => void => typeof u === "function");
  stopRetryWatch = unsubscribes.length > 0 ? () => unsubscribes.forEach((u) => u()) : null;
}

function stopRetryWatching(): void {
  writePending = false;
  stopRetryWatch?.();
  stopRetryWatch = null;
}

/** Stop Route Animation using the plan layer as its route while the layer is empty. */
function deselectRoute(id: string): void {
  if (getRouteAnimationSettings().layerId === id) {
    setRouteAnimationSettings({ layerId: null, progress: 0, playing: false });
  }
}

function setMissing(value: boolean): void {
  if (groundMissing === value) return;
  groundMissing = value;
  notify();
}

// ---------------------------------------------------------------------------
// Plan edits
// ---------------------------------------------------------------------------

function savePlan(app: GeoLibreAppAPI, plan: FlightPlan | null): void {
  setRouteAnimationSettings({ flightPlan: plan });
  watchBody(app);
  if (plan) watchTerrain(app);
  else stopWatchingTerrain();
  refreshQuietly(app, { select: true });
}

function refreshQuietly(app: GeoLibreAppAPI, options: FlightPlanRefreshOptions): void {
  refreshFlightPlanLayer(app, options).catch((err) =>
    console.warn("Flight plan refresh failed", err),
  );
}

/**
 * The panel opened with a plan in the project: keep the plan fresh without
 * touching the user's route choice. A layer that already exists is left alone
 * (its saved heights are right) unless it was measured on another body; a
 * missing one is built, not selected. Either way the tool starts following the
 * terrain so heights catch up once the DEM loads.
 */
export function resumeFlightPlan(app: GeoLibreAppAPI): void {
  const plan = getRouteAnimationSettings().flightPlan;
  if (!plan) return;
  watchBody(app);
  watchTerrain(app);
  const existing = findPlanLayer(app);
  if (!existing || !isPlanLine(existing, plan, getActiveMeanRadiusMeters())) {
    refreshQuietly(app, { select: false });
  }
}

/**
 * True when the layer still holds nothing but the plan's line, as measured on
 * any body: the user neither reshaped it nor drew in the layer.
 */
function isUntouched(id: string, plan: FlightPlan): boolean {
  const stored = useAppStore.getState().layers.find((l) => l.id === id);
  if (stored?.type === "geojson" && (stored.geojson?.features?.length ?? 0) > 1) return false;
  return (
    isPlanLine(id, plan, getActiveMeanRadiusMeters()) ||
    ELLIPSOIDS.some((body) => isPlanLine(id, plan, meanRadiusMeters(body)))
  );
}

/**
 * True when the layer holds the plan's line on this body with heights that
 * follow some ground, not the ones counted from sea level without terrain.
 */
function hasGroundHeights(id: string, plan: FlightPlan, radiusM: number): boolean {
  if (flightPlansEqual(oldBodyPlan, plan) || !isPlanLine(id, plan, radiusM)) return false;
  const noGround = flightPlanPath(plan, radiusM).map(() => null);
  const { feature } = buildFlightPlanFeature(plan, noGround, radiusM);
  return feature !== null && !sameLine(currentCoordinates(id), feature.geometry.coordinates);
}

/** True when the layer holds the plan's line exactly as a body of this radius gives it. */
function isPlanLine(id: string, plan: FlightPlan, radiusM: number): boolean {
  const line = currentCoordinates(id);
  if (!line) return false;
  const path = unwrapLongitudes(flightPlanPath(plan, radiusM));
  return (
    path.length === line.length &&
    path.every(([lng, lat], i) => Math.hypot(lng - line[i][0], lat - line[i][1]) < 1e-6)
  );
}

// ---------------------------------------------------------------------------
// Terrain watch
// ---------------------------------------------------------------------------

/** Wait this long after the last terrain or DEM event before re-sampling. */
const TERRAIN_REFRESH_DEBOUNCE_MS = 300;

let bodyWatchApp: GeoLibreAppAPI | null = null;

/**
 * Build the plan again when the project moves to another body, whose radius
 * changes every distance along the line. Lasts for the session and does nothing
 * without a plan. Idempotent.
 */
function watchBody(app: GeoLibreAppAPI): void {
  const watching = bodyWatchApp !== null;
  bodyWatchApp = app;
  if (watching) return;
  let radiusM = getActiveMeanRadiusMeters();
  useAppStore.subscribe(() => {
    const next = getActiveMeanRadiusMeters();
    if (next === radiusM) return;
    radiusM = next;
    const { flightPlan } = getRouteAnimationSettings();
    oldBodyPlan = flightPlan;
    // Later, so that a project opened on another body has replaced the plan by
    // then: that plan comes with its own line.
    setTimeout(() => {
      if (!bodyWatchApp || !flightPlan) return;
      if (!flightPlansEqual(getRouteAnimationSettings().flightPlan, flightPlan)) return;
      refreshQuietly(bodyWatchApp, { select: false });
    }, TERRAIN_REFRESH_DEBOUNCE_MS);
  });
}

let stopWatch: (() => void) | null = null;
/** Attaches or drops the DEM listener to match whether any point is still unresolved. */
let syncDemWatch: (() => void) | null = null;
let stopAttachWatch: (() => void) | null = null;

/**
 * Stop following the terrain: drop the map listeners, the timer and the detach
 * subscription. The engine-attach subscription stays for the session (it does
 * nothing without a plan) so a later plan re-arms on a swapped map.
 */
function stopWatchingTerrain(): void {
  stopWatch?.();
  stopWatch = null;
  syncDemWatch = null;
}

/** True while some point of the plan path has no drawn ground sample. */
function hasUnresolved(): boolean {
  return !groundMemo || groundMemo.some((g) => g === null);
}

/**
 * While a plan exists, re-sample the ground when the terrain is switched on or
 * off or its DEM source finishes loading a tile (MapLibre reports 0 under an
 * unloaded tile, so the heights first built may be wrong). The DEM listener
 * stays on only while some point is still unresolved. After the map engine is
 * swapped the watcher is re-armed for the active plan. Idempotent.
 */
function watchTerrain(app: GeoLibreAppAPI): void {
  if (!stopAttachWatch) {
    stopAttachWatch = subscribeRouteAnimationEngineAttach((attachedApp) => {
      if (!getRouteAnimationSettings().flightPlan) return;
      watchTerrain(attachedApp);
    });
  }
  if (stopWatch) return;
  const found = getStyleMap(app);
  if (!found) return;
  const map = found;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let all = false;
  const schedule = (terrainChanged: boolean): void => {
    if (terrainChanged) all = true;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const resampleAll = all;
      all = false;
      refreshQuietly(app, { select: false, resampleAll });
    }, TERRAIN_REFRESH_DEBOUNCE_MS);
  };
  const onTerrain = (): void => {
    // The notice follows the terrain switch right away; the heights follow the debounce.
    if (getRouteAnimationSettings().flightPlan) setMissing(!terrainEnabled(app));
    attachDem();
    schedule(true);
  };
  const onSourceData = (e: { sourceId?: string; isSourceLoaded?: boolean }): void => {
    if (!e?.isSourceLoaded) return;
    const source = (
      map as unknown as { getTerrain?: () => { source?: string } | null | undefined }
    ).getTerrain?.()?.source;
    if (source && e.sourceId === source) schedule(false);
  };
  let demAttached = false;
  function attachDem(): void {
    if (demAttached) return;
    demAttached = true;
    map.on("sourcedata", onSourceData);
  }
  function detachDem(): void {
    if (!demAttached) return;
    demAttached = false;
    map.off("sourcedata", onSourceData);
  }
  map.on("terrain", onTerrain);
  attachDem();
  syncDemWatch = () => (hasUnresolved() ? attachDem() : detachDem());
  const unsubscribe = subscribeRouteAnimationEngineDetach(() => {
    // The old map's samples mean nothing on the next one.
    groundMemo = null;
    coarseMemo = null;
    stopWatchingTerrain();
  });
  stopWatch = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    map.off("terrain", onTerrain);
    detachDem();
    unsubscribe();
  };
}

const DEFAULT_PLAN_OPTIONS: Omit<FlightPlan, "points"> = {
  mode: "agl",
  height: FLIGHT_PLAN_DEFAULT_HEIGHT_M,
  takeoffMeters: FLIGHT_PLAN_DEFAULT_TAKEOFF_M,
  landingMeters: FLIGHT_PLAN_DEFAULT_LANDING_M,
  segments: [],
  transitionMeters: FLIGHT_PLAN_DEFAULT_TRANSITION_M,
};

/**
 * Add a point to the plan (A, then B, then waypoints in order). Does nothing
 * unless the tool is planning. A click calls this; the panel may too.
 */
export function addFlightPlanPoint(app: GeoLibreAppAPI, point: LngLat): void {
  if (!planning) return;
  const current = getRouteAnimationSettings().flightPlan;
  const base = current ?? { points: [], ...DEFAULT_PLAN_OPTIONS };
  // The plan keeps at most this many points, so a further click would vanish.
  if (base.points.length >= FLIGHT_PLAN_MAX_POINTS) return;
  const last = base.points[base.points.length - 1];
  if (
    last &&
    haversineMeters(last, point, getActiveMeanRadiusMeters()) < FLIGHT_PLAN_MIN_POINT_GAP_M
  )
    return;
  savePlan(app, { ...base, points: [...base.points, point] });
}

/** Remove the last point. The plan becomes null when no point is left. */
export function removeLastFlightPlanPoint(app: GeoLibreAppAPI): void {
  const current = getRouteAnimationSettings().flightPlan;
  if (!current) return;
  const points = current.points.slice(0, -1);
  savePlan(app, points.length > 0 ? { ...current, points } : null);
}

/**
 * Change height, mode, take-off and landing lengths, segments or transition
 * length. The values are normalised (clamped) on the way in. Without a plan
 * this does nothing, since the options belong to the plan.
 */
export function updateFlightPlanOptions(app: GeoLibreAppAPI, options: FlightPlanOptions): void {
  const current = getRouteAnimationSettings().flightPlan;
  if (!current) return;
  savePlan(app, { ...current, ...options });
}

// ---------------------------------------------------------------------------
// Click collection
// ---------------------------------------------------------------------------

interface CesiumClickHandler {
  setInputAction: (action: (m: { position: unknown }) => void, type: unknown) => void;
  destroy: () => void;
}

function attachClicks(app: GeoLibreAppAPI): (() => void) | null {
  const onPoint = (lng: number, lat: number): void => {
    // Another map tool (Identify, selection, GeoEditor) owns the pointer.
    if ((app.getActiveMapTool?.() ?? null) !== null) return;
    addFlightPlanPoint(app, [lng, lat]);
  };

  const map = getStyleMap(app);
  if (map) {
    const handler = (e: { lngLat: { lng: number; lat: number } }): void =>
      onPoint(e.lngLat.lng, e.lngLat.lat);
    map.on("click", handler);
    const canvas = map.getCanvas?.();
    const previous = canvas?.style.cursor ?? "";
    if (canvas) canvas.style.cursor = "crosshair";
    return () => {
      map.off("click", handler);
      if (canvas) canvas.style.cursor = previous;
    };
  }

  const globe = app.getCesiumScene?.();
  if (!globe) return null;
  const C = globe.Cesium as unknown as {
    ScreenSpaceEventHandler: new (canvas: unknown) => CesiumClickHandler;
    ScreenSpaceEventType: { LEFT_CLICK: unknown };
    Cartographic: {
      fromCartesian: (c: unknown) => { longitude: number; latitude: number };
    };
    Math: { toDegrees: (r: number) => number };
  };
  const screen = new C.ScreenSpaceEventHandler(globe.canvas);
  screen.setInputAction((m) => {
    const scene = globe.scene as unknown as { globe: { ellipsoid: unknown } };
    const cart = (
      globe.camera as unknown as {
        pickEllipsoid: (p: unknown, e: unknown) => unknown;
      }
    ).pickEllipsoid(m.position, scene.globe.ellipsoid);
    if (!cart) return;
    const geo = C.Cartographic.fromCartesian(cart);
    onPoint(C.Math.toDegrees(geo.longitude), C.Math.toDegrees(geo.latitude));
  }, C.ScreenSpaceEventType.LEFT_CLICK);
  return () => screen.destroy();
}

/**
 * Start collecting map clicks as plan points. Returns false when no map is
 * available. Clicks are ignored while another map tool is active.
 */
export function startFlightPlan(app: GeoLibreAppAPI): boolean {
  detachClicks?.();
  detachClicks = attachClicks(app);
  if (!detachClicks) {
    planning = false;
    notify();
    return false;
  }
  planning = true;
  notify();
  return true;
}

/** Stop collecting clicks and keep the plan. */
export function finishFlightPlan(): void {
  detachClicks?.();
  detachClicks = null;
  if (planning) {
    planning = false;
    notify();
  }
}

/** Stop planning, drop the plan and remove its layer (and the route selection on it). */
export function clearFlightPlan(app: GeoLibreAppAPI): void {
  finishFlightPlan();
  generation += 1;
  stopWatchingTerrain();
  setRouteAnimationSettings({ flightPlan: null });
  const id = findPlanLayer(app);
  if (id) {
    app.removeLayer?.(id);
    if (getRouteAnimationSettings().layerId === id) {
      setRouteAnimationSettings({ layerId: null, progress: 0, playing: false });
    }
  }
  layerId = null;
  lastWritten = null;
  groundMemo = null;
  coarseMemo = null;
  pendingSelect = null;
  cancelRemoteGround();
  stopRetryWatching();
  setMissing(false);
}

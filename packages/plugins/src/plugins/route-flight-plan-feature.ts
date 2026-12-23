/**
 * Flight plan shape, normalisation and the line feature built from it. Pure
 * functions only: the engine samples the ground and passes it in, so this file
 * has no map, DOM or store imports. It sits apart from route-flight-plan.ts
 * (path and height maths) so the saved-settings shape and its defensive
 * normalising stay in one small place that the settings code can import.
 */
import type { Feature, LineString } from "geojson";
import {
  EARTH_RADIUS_M,
  cumulativeDistances,
  densifyGreatCircle,
  haversineMeters,
  insertVerticesAtDistances,
  planHeights,
  profileBreakDistances,
} from "./route-flight-plan";

type LngLat = [number, number];

/** A stretch of the flight flown at one height, measured along the path from A. */
export interface FlightPlanSegment {
  lengthMeters: number;
  height: number;
}

/**
 * A flight plan as saved with the project. `points` are the clicked
 * waypoints (A, then B, then any others). A plan with one point is a draft:
 * it is kept so the user can carry on clicking, and draws nothing.
 */
export interface FlightPlan {
  points: LngLat[];
  /** "agl" heights are above ground, "msl" heights are absolute altitudes. */
  mode: "agl" | "msl";
  /** Height used where no segment covers the path. */
  height: number;
  takeoffMeters: number;
  landingMeters: number;
  segments: FlightPlanSegment[];
  /** Length of the smooth climb or descent between two segment heights. */
  transitionMeters: number;
}

/** Marks a feature collection as made by the flight plan tool. */
export const FLIGHT_PLAN_FLAG = "geolibreFlightPlan";

/** Name of the layer the plan is drawn on. */
export const FLIGHT_PLAN_LAYER_NAME = "Flight plan";

export const FLIGHT_PLAN_DEFAULT_HEIGHT_M = 150;
export const FLIGHT_PLAN_DEFAULT_TAKEOFF_M = 500;
export const FLIGHT_PLAN_DEFAULT_LANDING_M = 500;
export const FLIGHT_PLAN_DEFAULT_TRANSITION_M = 200;
export const FLIGHT_PLAN_HEIGHT_MIN_M = -500;
export const FLIGHT_PLAN_HEIGHT_MAX_M = 20000;
/** Never stored: the gap kept above the raw ground when flying above ground. */
export const FLIGHT_PLAN_CLEARANCE_M = 30;
/** Never stored: the moving-average window applied to the ground (agl). */
export const FLIGHT_PLAN_SMOOTHING_M = 500;
/** Spacing of the path points, which is also the ground sampling spacing. */
export const FLIGHT_PLAN_MAX_SEGMENT_M = 1000;
/**
 * Target size of the densified path, so sampling the ground stays cheap. Each
 * leg rounds its step count up, so the path can exceed this by up to one point
 * per extra leg (bounded by the 500 point limit). The corner points of the
 * height profile (about 9 per stretch boundary plus 2) are added on top.
 */
export const FLIGHT_PLAN_MAX_PATH_POINTS = 5000;
/** Clicks closer than this to the previous point (a double click) are ignored. */
export const FLIGHT_PLAN_MIN_POINT_GAP_M = 1;
/** Most waypoints a plan keeps; the tool ignores clicks past it. */
export const FLIGHT_PLAN_MAX_POINTS = 500;
/** Shortest height stretch a plan keeps; shorter ones are lengthened to this. */
export const FLIGHT_PLAN_MIN_SEGMENT_M = 0.1;
/** Most height stretches a plan keeps; the panel stops offering more. */
export const FLIGHT_PLAN_MAX_SEGMENTS = 100;
/** Longest take-off, landing, transition or stretch length a plan keeps. */
export const FLIGHT_PLAN_MAX_DISTANCE_M = 1e7;
const MAX_POINTS = FLIGHT_PLAN_MAX_POINTS;
const MAX_SEGMENTS = FLIGHT_PLAN_MAX_SEGMENTS;
const MAX_DISTANCE_M = FLIGHT_PLAN_MAX_DISTANCE_M;

function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function distance(v: unknown, fallback: number): number {
  return finite(v) ? clamp(v, 0, MAX_DISTANCE_M) : fallback;
}

function wrapLng(lng: number): number {
  if (lng >= -180 && lng < 180) return lng;
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/**
 * Coerce arbitrary saved input into a flight plan, or null when there is
 * nothing usable (not an object, or no valid point). Invalid points and
 * segments are dropped, numbers are clamped, and missing options get their
 * defaults, so a project saved before flight plans existed loads with null.
 */
export function normalizeFlightPlan(value: unknown): FlightPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>;
  if (!Array.isArray(c.points)) return null;

  const points: LngLat[] = [];
  for (const p of c.points) {
    if (points.length >= MAX_POINTS) break;
    if (!Array.isArray(p) || !finite(p[0]) || !finite(p[1])) continue;
    if (p[1] < -90 || p[1] > 90) continue;
    points.push([wrapLng(p[0]), p[1]]);
  }
  if (points.length === 0) return null;

  const mode: "agl" | "msl" = c.mode === "msl" ? "msl" : "agl";
  const minHeight = mode === "msl" ? FLIGHT_PLAN_HEIGHT_MIN_M : 0;
  const height = (v: unknown, fallback: number): number =>
    finite(v) ? clamp(v, minHeight, FLIGHT_PLAN_HEIGHT_MAX_M) : fallback;

  const segments: FlightPlanSegment[] = [];
  if (Array.isArray(c.segments)) {
    for (const s of c.segments) {
      if (segments.length >= MAX_SEGMENTS) break;
      if (!s || typeof s !== "object") continue;
      const seg = s as Record<string, unknown>;
      if (!finite(seg.lengthMeters) || seg.lengthMeters <= 0 || !finite(seg.height)) continue;
      segments.push({
        // At least 0.1 m, so a vertex lands inside even a stretch with no transition.
        lengthMeters: clamp(seg.lengthMeters, FLIGHT_PLAN_MIN_SEGMENT_M, MAX_DISTANCE_M),
        height: height(seg.height, FLIGHT_PLAN_DEFAULT_HEIGHT_M),
      });
    }
  }

  return {
    points,
    mode,
    height: height(c.height, FLIGHT_PLAN_DEFAULT_HEIGHT_M),
    takeoffMeters: distance(c.takeoffMeters, FLIGHT_PLAN_DEFAULT_TAKEOFF_M),
    landingMeters: distance(c.landingMeters, FLIGHT_PLAN_DEFAULT_LANDING_M),
    segments,
    transitionMeters: distance(c.transitionMeters, FLIGHT_PLAN_DEFAULT_TRANSITION_M),
  };
}

/** Deep equality for settings comparison. */
export function flightPlansEqual(a: FlightPlan | null, b: FlightPlan | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.mode === b.mode &&
    a.height === b.height &&
    a.takeoffMeters === b.takeoffMeters &&
    a.landingMeters === b.landingMeters &&
    a.transitionMeters === b.transitionMeters &&
    a.points.length === b.points.length &&
    a.points.every((p, i) => p[0] === b.points[i][0] && p[1] === b.points[i][1]) &&
    a.segments.length === b.segments.length &&
    a.segments.every(
      (s, i) => s.lengthMeters === b.segments[i].lengthMeters && s.height === b.segments[i].height,
    )
  );
}

/**
 * The densified great-circle path of a plan. The engine samples the ground at
 * exactly these points and hands the values to {@link buildFlightPlanFeature}.
 */
export function flightPlanPath(plan: FlightPlan, radiusM = EARTH_RADIUS_M): LngLat[] {
  let total = 0;
  for (let i = 1; i < plan.points.length; i += 1) {
    total += haversineMeters(plan.points[i - 1], plan.points[i], radiusM);
  }
  // Long legs get wider spacing so the path stays within about 5000 points.
  const spacing = Math.max(FLIGHT_PLAN_MAX_SEGMENT_M, total / (FLIGHT_PLAN_MAX_PATH_POINTS - 1));
  const base = densifyGreatCircle(plan.points, spacing, radiusM);
  if (base.length < 2) return base;
  // Add vertices where the height profile has corners, so a ramp or stretch
  // shorter than the spacing is not averaged away between two vertices.
  const length = cumulativeDistances(base, radiusM)[base.length - 1];
  return insertVerticesAtDistances(
    base,
    profileBreakDistances(length, {
      takeoffMeters: plan.takeoffMeters,
      landingMeters: plan.landingMeters,
      segments: plan.segments,
      transitionMeters: plan.transitionMeters,
    }),
    radiusM,
  );
}

/**
 * Longitudes made continuous along the path: from the second point on, 360 is
 * added or subtracted until each step is at most 180 degrees. A path across the
 * antimeridian then runs on past 180 (for example 179.9 to 180.1) instead of
 * jumping to -179.9, so MapLibre draws it the short way and the aircraft's
 * linear interpolation stays on the seam. The plan's own points stay in -180..180.
 */
export function unwrapLongitudes(path: LngLat[]): LngLat[] {
  const out: LngLat[] = [];
  for (let i = 0; i < path.length; i += 1) {
    let lng = path[i][0];
    if (i > 0) {
      const prev = out[i - 1][0];
      while (lng - prev > 180) lng -= 360;
      while (lng - prev < -180) lng += 360;
    }
    out.push([lng, path[i][1]]);
  }
  return out;
}

/**
 * The plan as a LineString with Z (`[lng, lat, height]`), or a null feature
 * when the path has fewer than two distinct points.
 *
 * @param plan - The flight plan
 * @param ground - Ground elevation for each point of {@link flightPlanPath},
 *   null where unknown
 * @param radiusM - Radius of the body the plan lies on, in metres (default Earth)
 * @returns The feature, and whether no ground value at all was known (heights
 *   then count from sea level)
 */
export function buildFlightPlanFeature(
  plan: FlightPlan,
  ground: (number | null)[],
  radiusM = EARTH_RADIUS_M,
): { feature: Feature<LineString> | null; groundMissing: boolean } {
  const path = flightPlanPath(plan, radiusM);
  if (path.length < 2) return { feature: null, groundMissing: false };
  const { heights, groundMissing } = planHeights(path, ground, {
    mode: plan.mode,
    height: plan.height,
    clearance: FLIGHT_PLAN_CLEARANCE_M,
    takeoffMeters: plan.takeoffMeters,
    landingMeters: plan.landingMeters,
    smoothingMeters: FLIGHT_PLAN_SMOOTHING_M,
    segments: plan.segments,
    transitionMeters: plan.transitionMeters,
    radiusM,
  });
  return {
    feature: {
      type: "Feature",
      properties: { name: FLIGHT_PLAN_LAYER_NAME, [FLIGHT_PLAN_FLAG]: true },
      geometry: {
        type: "LineString",
        coordinates: unwrapLongitudes(path).map(([lng, lat], i) => [lng, lat, heights[i]]),
      },
    },
    groundMissing,
  };
}

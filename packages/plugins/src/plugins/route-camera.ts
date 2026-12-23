/**
 * Camera views of the Route Animation follow camera: the pose of each view, the
 * ease between two views and the pilot view's look-ahead point. No map imports,
 * and the browser is only used for animation frames when there is one, so it can
 * be unit tested on its own.
 */

import { getActiveMeanRadiusMeters } from "@geolibre/core";
import { type LngLat, bearingBetween, pointAlongLine } from "./route-animation-geometry";

/** The follow camera's views, in the order the panel lists them. */
export const ROUTE_CAMERA_VIEWS = [
  "chase",
  "birdseye",
  "left",
  "right",
  "front",
  "orbit",
  "pilot",
] as const;

export type RouteCameraView = (typeof ROUTE_CAMERA_VIEWS)[number];

/** How long a change of view takes. */
export const ROUTE_CAMERA_EASE_MS = 600;
/** How far along the route the pilot looks. */
export const ROUTE_PILOT_LOOKAHEAD_M = 300;
/** Height of the pilot's eye above the aircraft position. */
export const ROUTE_PILOT_EYE_M = 2;
/** Seconds of travel before and after the aircraft that set the camera's heading. */
export const ROUTE_CAMERA_TURN_SEC = 3;
const TURN_SAMPLES = 16;
const ORBIT_DEG_PER_SEC = 12;
const SIDE_MIN_PITCH = 60;
const ORBIT_MIN_PITCH = 55;

export interface RouteCameraPose {
  center: LngLat;
  zoom: number;
  pitch: number;
  bearing: number;
  /** Absolute height of the point the camera looks at, in meters. */
  altitudeM: number;
}

export interface RouteCameraInput {
  coord: LngLat;
  headingDeg: number;
  altitudeM: number;
  followPitch: number;
  followZoom: number;
  followRotate: boolean;
  mapBearing: number;
  /** Playback time spent in the view; only the orbit uses it. */
  elapsedSec: number;
}

const wrap360 = (degrees: number): number => ((degrees % 360) + 360) % 360;

/**
 * The camera pose of a view. "pilot" is not a pose around the aircraft (the
 * engines place that camera themselves), so it returns what they fall back to:
 * the chase pose, always turning with the route.
 */
export function routeCameraPose(view: RouteCameraView, input: RouteCameraInput): RouteCameraPose {
  const { headingDeg, followPitch, followRotate, mapBearing } = input;
  const trackBearing = followRotate ? headingDeg : mapBearing;
  const sidePitch = Math.max(followPitch, SIDE_MIN_PITCH);
  const [pitch, bearing] = {
    chase: [followPitch, trackBearing],
    pilot: [followPitch, headingDeg],
    birdseye: [0, trackBearing],
    left: [sidePitch, headingDeg + 90],
    right: [sidePitch, headingDeg - 90],
    front: [sidePitch, headingDeg + 180],
    orbit: [
      Math.max(followPitch, ORBIT_MIN_PITCH),
      headingDeg + ORBIT_DEG_PER_SEC * input.elapsedSec,
    ],
  }[view];
  return {
    center: input.coord,
    zoom: input.followZoom,
    pitch,
    bearing: wrap360(bearing),
    altitudeM: input.altitudeM,
  };
}

/** The pose a fraction `t` of the way from `from` to `to`, turning the short way. */
export function blendCameraPose(
  from: RouteCameraPose,
  to: RouteCameraPose,
  t: number,
): RouteCameraPose {
  if (t <= 0) return from;
  if (t >= 1) return to;
  const mix = (a: number, b: number): number => a + (b - a) * t;
  const turn = (a: number, b: number): number => a + (wrap360(b - a + 180) - 180) * t;
  return {
    center: [turn(from.center[0], to.center[0]), mix(from.center[1], to.center[1])],
    zoom: mix(from.zoom, to.zoom),
    pitch: mix(from.pitch, to.pitch),
    bearing: wrap360(turn(from.bearing, to.bearing)),
    altitudeM: mix(from.altitudeM, to.altitudeM),
  };
}

/** The ease from the camera a view change started at to the new view. */
export class RouteCameraEase {
  private from: RouteCameraPose | null = null;
  /** The target when the ease began. */
  private firstTarget: RouteCameraPose | null = null;
  private startedAt = 0;
  private frame: number | null = null;

  get active(): boolean {
    return this.from !== null;
  }

  start(from: RouteCameraPose, now: number): void {
    this.from = from;
    this.firstTarget = null;
    this.startedAt = now;
  }

  cancel(): void {
    this.from = null;
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  /**
   * Call `redraw` on the next frame while the ease runs, so it also finishes
   * when playback is paused.
   */
  schedule(redraw: () => void): void {
    if (!this.from || this.frame !== null || !canAnimate()) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      redraw();
    });
  }

  /** The pose to show at `now` on the way to `target`, which may be moving. */
  apply(target: RouteCameraPose, now: number): RouteCameraPose {
    if (!this.from) return target;
    const first = (this.firstTarget ??= target);
    const t = (now - this.startedAt) / ROUTE_CAMERA_EASE_MS;
    if (t >= 1) {
      this.from = null;
      return target;
    }
    // Take the start along with the aircraft and its turns. Left where it was,
    // the aircraft would slip out of the middle and the turning would stop short.
    const from = {
      ...this.from,
      center: [
        this.from.center[0] + target.center[0] - first.center[0],
        this.from.center[1] + target.center[1] - first.center[1],
      ] as LngLat,
      bearing: this.from.bearing + target.bearing - first.bearing,
      altitudeM: this.from.altitudeM + target.altitudeM - first.altitudeM,
    };
    const clamped = Math.max(0, t);
    return blendCameraPose(from, target, clamped * clamped * (3 - 2 * clamped));
  }
}

const canAnimate = (): boolean =>
  typeof window !== "undefined" && typeof window.requestAnimationFrame === "function";

/**
 * Whether a view change should ease: there are animation frames to ease with,
 * and the user has not asked the system for less motion.
 */
export function shouldEaseRouteCamera(): boolean {
  return canAnimate() && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches !== true;
}

/**
 * The heading the camera takes at a place on the route. The line itself changes
 * direction at every vertex, which would jerk the camera, so this is the mean
 * direction of the line over `reachMeters` behind and ahead, with the nearest
 * parts counting most: the camera turns through a bend.
 *
 * The turns are added up rather than the directions averaged as vectors, which
 * cancel out where the route goes back the way it came and would flip there.
 * The pieces start at fixed places on the route, so each frame sees the same turns.
 */
export function cameraHeading(
  coords: LngLat[],
  cumulative: number[],
  distanceMeters: number,
  reachMeters: number,
): number {
  const step = reachMeters / TURN_SAMPLES;
  const place = (index: number): LngLat => pointAlongLine(coords, cumulative, index * step).coord;
  const first = Math.floor((distanceMeters - reachMeters) / step);
  let start = place(first);
  let heading: number | null = null;
  let sum = 0;
  let weights = 0;
  for (let i = first; i <= first + 2 * TURN_SAMPLES; i += 1) {
    const end = place(i + 1);
    const weight = reachMeters - Math.abs((i + 0.5) * step - distanceMeters);
    // Past the ends of the route there is no direction.
    if (weight > 0 && (start[0] !== end[0] || start[1] !== end[1])) {
      const bearing = bearingBetween(start, end);
      heading = heading === null ? bearing : heading + wrap360(bearing - heading + 180) - 180;
      sum += heading * weight;
      weights += weight;
    }
    start = end;
  }
  if (weights === 0) return pointAlongLine(coords, cumulative, distanceMeters).bearing;
  return wrap360(sum / weights);
}

/**
 * The point the pilot looks at: 300 m further along the route. Where less
 * remains, the rest runs past the end on the last heading, so the look moves on
 * smoothly to the finish. `distance` is the place on the route whose height the
 * point has.
 */
export function pilotLookAhead(
  coords: LngLat[],
  cumulative: number[],
  distanceMeters: number,
): { coord: LngLat; distance: number } {
  const reach = distanceMeters + ROUTE_PILOT_LOOKAHEAD_M;
  const distance = Math.min(reach, cumulative[cumulative.length - 1] ?? 0);
  const { coord, bearing } = pointAlongLine(coords, cumulative, distance);
  if (reach <= distance) return { coord, distance };
  // Along a great circle, on the body the route was measured on.
  const rad = Math.PI / 180;
  const angle = (reach - distance) / getActiveMeanRadiusMeters();
  const lat = coord[1] * rad;
  const heading = bearing * rad;
  const sinLat =
    Math.sin(lat) * Math.cos(angle) + Math.cos(lat) * Math.sin(angle) * Math.cos(heading);
  const turned = Math.atan2(
    Math.sin(heading) * Math.sin(angle) * Math.cos(lat),
    Math.cos(angle) - Math.sin(lat) * sinLat,
  );
  return {
    coord: [coord[0] + turned / rad, Math.asin(Math.max(-1, Math.min(1, sinLat))) / rad],
    distance,
  };
}

/**
 * Camera views of the Route Animation follow camera: the pose of each view, the
 * ease between two views and the pilot view's look-ahead point. No DOM or map
 * imports, so it can be unit tested on its own.
 */

import { type LngLat, pointAlongLine } from "./route-animation-geometry";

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
// Closer to the end than this, the last point gives no usable look direction.
const PILOT_MIN_LOOKAHEAD_M = 30;
const ORBIT_DEG_PER_SEC = 12;
const SIDE_MIN_PITCH = 60;
const ORBIT_MIN_PITCH = 55;
const METERS_PER_DEGREE = 111_320;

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
 * engines place that camera themselves), so it returns the chase pose, which is
 * also what they fall back to.
 */
export function routeCameraPose(view: RouteCameraView, input: RouteCameraInput): RouteCameraPose {
  const { headingDeg, followPitch, followRotate, mapBearing } = input;
  const trackBearing = followRotate ? headingDeg : mapBearing;
  const sidePitch = Math.max(followPitch, SIDE_MIN_PITCH);
  const [pitch, bearing] = {
    chase: [followPitch, trackBearing],
    pilot: [followPitch, trackBearing],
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
  private startedAt = 0;
  private frame: number | null = null;

  get active(): boolean {
    return this.from !== null;
  }

  start(from: RouteCameraPose, now: number): void {
    this.from = from;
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
    const t = (now - this.startedAt) / ROUTE_CAMERA_EASE_MS;
    if (t >= 1) {
      this.from = null;
      return target;
    }
    const clamped = Math.max(0, t);
    return blendCameraPose(this.from, target, clamped * clamped * (3 - 2 * clamped));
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
 * The point the pilot looks at: 300 m further along the route, or the end when
 * less remains. At the very end the point is straight ahead on the heading and
 * `distance` is null, for a level look.
 */
export function pilotLookAhead(
  coords: LngLat[],
  cumulative: number[],
  distanceMeters: number,
  headingDeg: number,
): { coord: LngLat; distance: number | null } {
  const total = cumulative[cumulative.length - 1] ?? 0;
  if (total - distanceMeters >= PILOT_MIN_LOOKAHEAD_M) {
    const distance = Math.min(total, distanceMeters + ROUTE_PILOT_LOOKAHEAD_M);
    return { coord: pointAlongLine(coords, cumulative, distance).coord, distance };
  }
  const [lng, lat] = pointAlongLine(coords, cumulative, distanceMeters).coord;
  const heading = (headingDeg * Math.PI) / 180;
  const step = ROUTE_PILOT_LOOKAHEAD_M / METERS_PER_DEGREE;
  return {
    coord: [
      lng + (step * Math.sin(heading)) / Math.cos((lat * Math.PI) / 180),
      lat + step * Math.cos(heading),
    ],
    distance: null,
  };
}

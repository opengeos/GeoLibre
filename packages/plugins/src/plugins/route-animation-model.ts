/**
 * Pure helpers for the Route Animation "model" marker: a user-supplied glTF/GLB
 * model that flies along the route (opengeos/GeoLibre#4225).
 *
 * No DOM, MapLibre, deck.gl or Cesium imports, so the orientation math can be
 * unit-tested without WebGL. Both render engines (deck.gl's ScenegraphLayer on
 * MapLibre/Mapbox and a Cesium model entity) take their attitude from here.
 *
 * Conventions, all in degrees:
 * - `heading` is the compass bearing of travel (0 = north, 90 = east, clockwise).
 * - `pitch` is positive nose-up, from the climb of the drawn line.
 * - `roll` is positive for a right bank (right wing down), which is what a right
 *   turn produces; a left turn gives a negative roll.
 * - Models follow the glTF axes: +Y up and the nose facing +Z. A model that faces
 *   another way is corrected with a heading offset (clockwise, seen from above).
 */

import type { RouteMarkerStyle } from "./maplibre-route-animation";
import {
  type AircraftKind,
  getAircraftHeightUnits,
  getAircraftMesh,
} from "./route-aircraft-meshes";
import { aircraftModelShape } from "./route-aircraft-models";
import {
  bearingBetween,
  haversineMeters,
  type LngLat,
  pointAlongLine,
} from "./route-animation-geometry";

/** Smallest and largest model size multiplier (1 = the model's own units as meters). */
export const ROUTE_MODEL_SCALE_MIN = 0.01;
export const ROUTE_MODEL_SCALE_MAX = 10000;

/** Bounds of the model heading offset, in degrees. */
export const ROUTE_MODEL_HEADING_OFFSET_MIN = -180;
export const ROUTE_MODEL_HEADING_OFFSET_MAX = 180;

/** Steepest bank the model rolls into a turn, in degrees. */
export const ROUTE_MODEL_MAX_BANK_DEG = 30;

/**
 * Degrees of bank per degree of heading change across the sample window. With
 * 1, a 10° turn banks 10° and anything from 30° up hits the clamp.
 */
const BANK_PER_TURN_DEGREE = 1;

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
const toDegrees = (radians: number): number => (radians * 180) / Math.PI;

/** Attitude of the model, in degrees (see the module conventions). */
export interface RouteModelAttitude {
  heading: number;
  pitch: number;
  roll: number;
}

/** A sampled route position with its drawn height in meters. */
export interface RouteModelSample {
  coord: LngLat;
  height: number;
}

/** Options for {@link modelAttitudeFromPositions}. */
export interface ModelAttitudeOptions {
  /** Roll into turns. When false the wings stay level. */
  bank: boolean;
  /** Largest bank in degrees; defaults to {@link ROUTE_MODEL_MAX_BANK_DEG}. */
  maxBankDeg?: number;
}

/** Wrap an angle in degrees into `(-180, 180]`. */
function wrap180(degrees: number): number {
  const wrapped = ((((degrees + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

function sameCoord(a: LngLat, b: LngLat): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Attitude of a model at `current`, from the positions a little behind and
 * ahead of it on the route.
 *
 * Heading is the bearing from `behind` to `ahead` (a centered tangent, so the
 * model turns smoothly through a corner instead of snapping at the vertex).
 * Pitch is the climb from `behind` to `ahead`. Roll is the change of heading
 * between the incoming (`behind` to `current`) and outgoing (`current` to
 * `ahead`) legs, clamped to the maximum bank.
 *
 * @param behind - Position before the model
 * @param current - The model's position
 * @param ahead - Position after the model
 * @param options - Whether to bank, and the bank limit
 * @returns The model attitude in degrees
 */
export function modelAttitudeFromPositions(
  behind: RouteModelSample,
  current: RouteModelSample,
  ahead: RouteModelSample,
  options: ModelAttitudeOptions,
): RouteModelAttitude {
  const hasIn = !sameCoord(behind.coord, current.coord);
  const hasOut = !sameCoord(current.coord, ahead.coord);

  let heading = 0;
  if (!sameCoord(behind.coord, ahead.coord)) heading = bearingBetween(behind.coord, ahead.coord);
  else if (hasOut) heading = bearingBetween(current.coord, ahead.coord);
  else if (hasIn) heading = bearingBetween(behind.coord, current.coord);

  const horizontal = haversineMeters(behind.coord, ahead.coord);
  const rise = ahead.height - behind.height;
  const pitch =
    horizontal > 0 && Number.isFinite(rise) ? toDegrees(Math.atan2(rise, horizontal)) : 0;

  let roll = 0;
  if (options.bank && hasIn && hasOut) {
    const turn = wrap180(
      bearingBetween(current.coord, ahead.coord) - bearingBetween(behind.coord, current.coord),
    );
    const max = Math.abs(options.maxBankDeg ?? ROUTE_MODEL_MAX_BANK_DEG);
    roll = Math.max(-max, Math.min(max, turn * BANK_PER_TURN_DEGREE));
  }

  return { heading, pitch, roll };
}

/**
 * Half-width of the window, in meters, sampled behind and ahead of the model to
 * work out its attitude: 1% of the route length, kept between 5 m and 1 km, so
 * a short walk and a long flight both turn and bank over a sensible distance.
 *
 * @param totalMeters - Route length in meters
 * @returns The sample distance in meters
 */
export function routeModelSampleWindow(totalMeters: number): number {
  const window = Number.isFinite(totalMeters) ? totalMeters * 0.01 : 0;
  return Math.max(5, Math.min(1000, window));
}

/** Options for {@link routeModelAttitude}. */
export interface RouteModelAttitudeOptions extends ModelAttitudeOptions {
  /** Raw Z per vertex. Omit (or pass undefined) for a flat route: pitch is 0. */
  elevations?: number[];
  /** Vertical exaggeration applied to the elevations when drawn. Defaults to 1. */
  verticalScale?: number;
  /** Sample distance behind and ahead; defaults to {@link routeModelSampleWindow}. */
  windowMeters?: number;
}

/**
 * Attitude of a model `distanceMeters` along a route, sampling the route a
 * window behind and ahead of it (see {@link modelAttitudeFromPositions}).
 *
 * @param coords - Route vertices as `[lng, lat]`
 * @param cumulative - Cumulative distances of the vertices, in meters
 * @param distanceMeters - Where the model is along the route
 * @param options - Banking, elevations and sampling options
 * @returns The model attitude in degrees
 */
export function routeModelAttitude(
  coords: LngLat[],
  cumulative: number[],
  distanceMeters: number,
  options: RouteModelAttitudeOptions,
): RouteModelAttitude {
  if (coords.length < 2) return { heading: 0, pitch: 0, roll: 0 };
  const total = cumulative[cumulative.length - 1] ?? 0;
  const window = options.windowMeters ?? routeModelSampleWindow(total);
  const scale = options.verticalScale ?? 1;
  const { elevations } = options;
  const sample = (distance: number): RouteModelSample => {
    const point = pointAlongLine(coords, cumulative, distance, elevations);
    return { coord: point.coord, height: elevations ? point.elevation * scale : 0 };
  };
  return modelAttitudeFromPositions(
    sample(distanceMeters - window),
    sample(distanceMeters),
    sample(distanceMeters + window),
    options,
  );
}

/**
 * Column-major 4x4 matrix that turns a glTF model (+Y up, nose on +Z, +X on its
 * left) to the given attitude in deck.gl's local east-north-up frame, for
 * ScenegraphLayer's `getTransformMatrix`. The heading offset first turns the
 * model clockwise (seen from above) about its own up axis, to correct a model
 * whose nose does not face +Z.
 *
 * @param attitude - Heading, pitch and roll in degrees
 * @param headingOffsetDeg - Clockwise correction about the model's up axis
 * @returns 16 numbers, column-major, with no translation
 */
export function routeModelTransformMatrix(
  attitude: RouteModelAttitude,
  headingOffsetDeg = 0,
): number[] {
  const b = toRadians(attitude.heading);
  const p = toRadians(attitude.pitch);
  const r = toRadians(attitude.roll);
  const sb = Math.sin(b);
  const cb = Math.cos(b);
  const sp = Math.sin(p);
  const cp = Math.cos(p);
  const sr = Math.sin(r);
  const cr = Math.cos(r);

  // World (east, north, up) directions of the aircraft's axes.
  const forward = [sb * cp, cb * cp, sp];
  const right0 = [cb, -sb, 0];
  // up0 = right0 x forward: the level-wings up vector.
  const up0 = [-sb * sp, -cb * sp, cp];
  const right = right0.map((v, i) => v * cr - up0[i] * sr);
  const up = up0.map((v, i) => v * cr + right0[i] * sr);
  const left = right.map((v) => -v);

  // Turn the model clockwise by the offset about its +Y axis (an angle of
  // -offset in the right-handed sense), then map glTF X/Y/Z to left/up/forward.
  const t = toRadians(-headingOffsetDeg);
  const st = Math.sin(t);
  const ct = Math.cos(t);
  // Images of the model's X and Z axes after the offset rotation.
  const colX = left.map((v, i) => v * ct - forward[i] * st);
  const colZ = left.map((v, i) => v * st + forward[i] * ct);
  const colY = up;

  return [
    colX[0],
    colX[1],
    colX[2],
    0,
    colY[0],
    colY[1],
    colY[2],
    0,
    colZ[0],
    colZ[1],
    colZ[2],
    0,
    0,
    0,
    0,
    1,
  ];
}

/**
 * The attitude as Cesium `HeadingPitchRoll` radians. Cesium turns a glTF
 * model's +Z nose to its local +X (east), and its heading turns clockwise from
 * there, so a compass bearing becomes `bearing - 90°`. Pitch (nose-up) and roll
 * (right bank) already match Cesium's signs.
 *
 * @param attitude - Heading, pitch and roll in degrees
 * @returns Heading, pitch and roll in radians for Cesium
 */
export function cesiumModelHeadingPitchRoll(attitude: RouteModelAttitude): RouteModelAttitude {
  return {
    heading: toRadians(attitude.heading - 90),
    pitch: toRadians(attitude.pitch),
    roll: toRadians(attitude.roll),
  };
}

/** Which aircraft the model marker draws: a built-in kind or the custom glTF link. */
export type RouteAircraftChoice = AircraftKind | "custom";

/** Every aircraft choice a saved project may hold. */
export const ROUTE_AIRCRAFT_CHOICES: readonly RouteAircraftChoice[] = [
  "drone",
  "plane",
  "helicopter",
  "custom",
];

/**
 * Real-world length in meters of each built-in aircraft from front to back,
 * rotors included. The models are one unit long, so they are drawn at this
 * length times the model scale. Sized after the DJI Matrice 350, the Bell 206
 * and the Cessna 172.
 */
export const AIRCRAFT_BASE_LENGTH_M: Record<AircraftKind, number> = {
  drone: 1,
  helicopter: 12,
  plane: 8.3,
};

/** Size multiplier range of a built-in aircraft, enforced when it is drawn. */
export const ROUTE_BUILTIN_MODEL_SCALE_MIN = 0.25;
export const ROUTE_BUILTIN_MODEL_SCALE_MAX = 4;

/**
 * Smallest on-screen length, in pixels, of the model marker, so an aircraft
 * stays visible when the map is zoomed out. Cesium's `minimumPixelSize` uses
 * it directly for a custom model; a built-in mesh multiplies it by the size
 * setting (see {@link aircraftDrawScale}).
 */
export const ROUTE_MODEL_MIN_PIXELS = 48;

/** The settings the marker-style resolution reads. */
export interface RouteModelSource {
  markerStyle: RouteMarkerStyle;
  aircraft: RouteAircraftChoice;
  modelUrl: string;
}

/** What the model marker draws: a built-in kind, or a custom glTF at `url`. */
export interface ResolvedAircraftModel {
  kind: RouteAircraftChoice;
  url?: string;
}

/** Link schemes a custom model may use. Anything else (javascript:, file:, ...) is refused. */
const ROUTE_MODEL_URL_SCHEME = /^(https?|data|blob):/i;

/**
 * Whether `url` is a link a custom model may be loaded from: http:, https:,
 * data: or blob:. An empty link is fine (the drone is drawn instead).
 *
 * @param url - The link as typed or saved
 * @returns True when the link is empty or uses an allowed scheme
 */
export function isAllowedRouteModelUrl(url: string): boolean {
  const trimmed = url.trim();
  return trimmed.length === 0 || ROUTE_MODEL_URL_SCHEME.test(trimmed);
}

/**
 * The model URL typed in the settings, or null when the marker is not a model
 * or the URL is empty. This is the one place that reads `modelUrl`.
 *
 * @param settings - Marker style and model URL
 * @returns The trimmed URL, or null
 */
export function resolveRouteModelUrl(
  settings: Pick<RouteModelSource, "markerStyle" | "modelUrl">,
): string | null {
  if (settings.markerStyle !== "model") return null;
  const url = typeof settings.modelUrl === "string" ? settings.modelUrl.trim() : "";
  return url.length > 0 ? url : null;
}

/**
 * Which aircraft to draw. A built-in choice gives that kind. "custom" gives the
 * typed URL, or the built-in drone when there is no usable URL or the URL is in
 * `failedUrls` (it failed to load).
 *
 * @param settings - Marker style, aircraft choice and model URL
 * @param failedUrls - Custom URLs that failed to load, which fall back to the drone
 * @returns The kind to draw and, for a custom model, its URL
 */
export function resolveAircraftModel(
  settings: RouteModelSource,
  failedUrls?: ReadonlySet<string>,
): ResolvedAircraftModel {
  if (settings.aircraft !== "custom") {
    const kind = ROUTE_AIRCRAFT_CHOICES.includes(settings.aircraft) ? settings.aircraft : "drone";
    return { kind };
  }
  const url = resolveRouteModelUrl(settings);
  if (!url || failedUrls?.has(url)) return { kind: "drone" };
  return { kind: "custom", url };
}

/** The size setting of a built-in aircraft, held to the range its slider has. */
function clampBuiltinScale(modelScale: number): number {
  return Math.max(
    ROUTE_BUILTIN_MODEL_SCALE_MIN,
    Math.min(ROUTE_BUILTIN_MODEL_SCALE_MAX, modelScale),
  );
}

/**
 * Meters per model unit to draw the model at. A built-in unit mesh is drawn at
 * its real length times `modelScale`, clamped to 0.25..4 so a size left over
 * from a custom model cannot draw a 1.7 km plane. A custom glTF multiplies its
 * own units by `modelScale` (glTF models are usually authored in meters).
 *
 * @param kind - The resolved aircraft kind
 * @param modelScale - The user's size multiplier
 * @returns Meters per model unit
 */
export function aircraftModelScale(kind: RouteAircraftChoice, modelScale: number): number {
  if (kind === "custom") return modelScale;
  return AIRCRAFT_BASE_LENGTH_M[kind] * clampBuiltinScale(modelScale);
}

/**
 * Half the drawn height of a built-in aircraft, in meters. The meshes are
 * centred on their bounding box, so a model resting on the ground is lifted by
 * this much to sit on it instead of half inside it.
 *
 * @param kind - Built-in aircraft kind
 * @param metersPerUnit - Meters per model unit as drawn (see {@link aircraftModelScale})
 * @returns The lift in meters
 */
export function aircraftHalfHeightMeters(kind: AircraftKind, metersPerUnit: number): number {
  // The detailed model's own extents once it has loaded, the generated mesh's
  // before: the lift changes once, when the file arrives.
  const height = aircraftModelShape(kind)?.height ?? getAircraftHeightUnits(kind);
  return (height * metersPerUnit) / 2;
}

/**
 * Vertical lift in meters so the lowest vertex of a built-in aircraft sits on
 * the ground after applying `attitude` and scaling by `metersPerUnit`. When
 * level (zero pitch and roll) this matches {@link aircraftHalfHeightMeters};
 * when banked into a turn it adds clearance so the dipped wingtip does not clip
 * below ground.
 *
 * @param kind - Built-in aircraft kind
 * @param metersPerUnit - Rendered meters per model unit
 * @param attitude - Aircraft attitude in degrees
 * @returns The lift in meters
 */
export function aircraftGroundLiftMeters(
  kind: AircraftKind,
  metersPerUnit: number,
  attitude: RouteModelAttitude,
): number {
  if (attitude.pitch === 0 && attitude.roll === 0) {
    return aircraftHalfHeightMeters(kind, metersPerUnit);
  }
  const m = routeModelTransformMatrix(attitude, 0);
  const { positions } = aircraftModelShape(kind) ?? getAircraftMesh(kind);
  let minUp = Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const up = m[2] * positions[i] + m[6] * positions[i + 1] + m[10] * positions[i + 2];
    if (up < minUp) minUp = up;
  }
  return Number.isFinite(minUp) && minUp < 0 ? -minUp * metersPerUnit : 0;
}

/** Meters per screen pixel of a 512 px-tile map at `zoom` and `latitude`. */
function metersPerPixel(zoom: number, latitude: number): number {
  const cos = Math.max(0.01, Math.cos(toRadians(latitude)));
  return (78271.51696402048 * cos) / 2 ** zoom;
}

/**
 * Size scale for a built-in mesh on deck.gl's SimpleMeshLayer, which has no
 * minimum-pixel option: the real size, or a length of
 * {@link ROUTE_MODEL_MIN_PIXELS} pixels times the size multiplier when that is
 * larger (zoomed out), so a small size can shrink the aircraft below the floor.
 *
 * @param kind - Built-in aircraft kind
 * @param modelScale - The user's size multiplier
 * @param zoom - Current map zoom
 * @param latitude - Latitude of the model, in degrees
 * @returns Meters per model unit
 */
export function aircraftDrawScale(
  kind: AircraftKind,
  modelScale: number,
  zoom: number,
  latitude: number,
): number {
  const real = aircraftModelScale(kind, modelScale);
  if (!Number.isFinite(zoom)) return real;
  const sizeFactor = clampBuiltinScale(modelScale);
  return Math.max(real, ROUTE_MODEL_MIN_PIXELS * sizeFactor * metersPerPixel(zoom, latitude));
}

/**
 * The attitude of the model on a route as drawn, from the settings and the
 * elevation mode. Both render engines call this, so they cannot drift apart.
 * A flat (not elevated) route stays level.
 *
 * @param coords - Route vertices
 * @param cumulative - Cumulative distances in meters
 * @param distanceMeters - Where the model is along the route
 * @param settings - Whether the model banks into turns
 * @param elevations - Raw Z per vertex
 * @param elevation - Whether the route is drawn elevated, and its exaggeration
 * @returns The model attitude in degrees
 */
export function routeModelAttitudeForRoute(
  coords: LngLat[],
  cumulative: number[],
  distanceMeters: number,
  settings: { modelBank: boolean },
  elevations: number[],
  elevation: { active: boolean; verticalScale: number },
): RouteModelAttitude {
  return routeModelAttitude(coords, cumulative, distanceMeters, {
    bank: settings.modelBank,
    // Pitch follows the line as drawn: flat routes stay level.
    elevations: elevation.active ? elevations : undefined,
    verticalScale: elevation.verticalScale,
  });
}

const LOG_URL_MAX = 100;

/** A URL cut to about 100 characters for a log line (a data: URI can be megabytes). */
function shortenForLog(url: string): string {
  return url.length > LOG_URL_MAX
    ? `${url.slice(0, LOG_URL_MAX)}... (${url.length} characters)`
    : url;
}

/**
 * Remembers custom model URLs that failed to load, so the marker falls back to
 * the built-in drone and the failure is reported once instead of every frame.
 */
export class RouteModelLoadFallback {
  private readonly failed = new Set<string>();
  private readonly warn: (...args: unknown[]) => void;

  constructor(warn: (...args: unknown[]) => void = (...args) => console.warn(...args)) {
    this.warn = warn;
  }

  /** The URLs that failed to load. */
  get failedUrls(): ReadonlySet<string> {
    return this.failed;
  }

  /**
   * Record a failed URL.
   *
   * @param url - The custom model URL
   * @param error - The load error, for the log
   * @returns True the first time this URL fails, false when it was already known
   */
  fail(url: string, error?: unknown): boolean {
    if (this.failed.has(url)) return false;
    this.failed.add(url);
    this.warn(
      `[GeoLibre] route-animation: could not load model ${shortenForLog(url)}; using the drone`,
      error,
    );
    return true;
  }

  /**
   * Forget a failed URL, so it is tried again the next time it is used.
   *
   * @param url - The custom model URL
   * @returns True when the URL was known
   */
  forget(url: string): boolean {
    return this.failed.delete(url);
  }
}

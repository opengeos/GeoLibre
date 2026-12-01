/**
 * Distances, areas, circles, sectors, and local azimuthal projections on the
 * active body's ellipsoid, for the Field Calculator, map derived geometry, and
 * processing tools.
 *
 * The geodesic math is Charles Karney's GeographicLib (`geographiclib-geodesic`,
 * MIT, no dependencies), the same algorithms PROJ's `geod` and pyproj use, with
 * errors of a few nanometres. This is the only module that imports it, so
 * replacing the package (for example with a vendored copy) touches this file
 * alone.
 *
 * Each helper takes an optional ellipsoid and defaults to the active one
 * (`ellipsoids.ts`), so the Moon and Mars are measured on their own figure
 * rather than on Earth scaled by a radius ratio. Positions are GeoJSON
 * `[lon, lat]` degrees; any Z is ignored.
 *
 * Workers import it as `@geolibre/core/geodesic` rather than through
 * `worker-safe`, so the workers that need no measurements don't bundle
 * GeographicLib.
 */
import geographiclib from "geographiclib-geodesic";
import type { Geometry, MultiPolygon, Polygon, Position } from "geojson";
import { wrapLongitude } from "./antimeridian";
import { getActiveEllipsoid, type Ellipsoid } from "./ellipsoids";

type GeodesicSolver = InstanceType<typeof geographiclib.Geodesic.Geodesic>;

// One solver per ellipsoid: construction precomputes series coefficients that
// every later call reuses.
const solvers = new WeakMap<Ellipsoid, GeodesicSolver>();

function solverFor(ellipsoid: Ellipsoid): GeodesicSolver {
  let solver = solvers.get(ellipsoid);
  if (!solver) {
    // `inverseFlattening: 0` marks a sphere, which GeographicLib takes as f = 0.
    const f = ellipsoid.inverseFlattening ? 1 / ellipsoid.inverseFlattening : 0;
    solver = new geographiclib.Geodesic.Geodesic(ellipsoid.semiMajorAxisMeters, f);
    solvers.set(ellipsoid, solver);
  }
  return solver;
}

/** Geodesic (shortest-path) distance in metres between two positions. */
export function geodesicDistance(
  from: Position,
  to: Position,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): number {
  return solverFor(ellipsoid).Inverse(
    from[1],
    from[0],
    to[1],
    to[0],
    geographiclib.Geodesic.DISTANCE,
  ).s12!;
}

const DEG_TO_RAD = Math.PI / 180;

/**
 * Central angle in radians between two positions, taking their geodetic
 * latitude and longitude as coordinates on a sphere. Much cheaper than
 * {@link geodesicDistance}; with {@link geodesicRadiusBounds} it bounds a
 * geodesic distance without computing it, which lets the O(n²) loops skip most
 * pairs.
 */
export function centralAngle(from: Position, to: Position): number {
  const lat1 = from[1] * DEG_TO_RAD;
  const lat2 = to[1] * DEG_TO_RAD;
  const dLon = (to[0] - from[0]) * DEG_TO_RAD;
  const h =
    Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  // The haversine is well conditioned up to 90° (h <= 0.5), the common case
  // in the neighbour searches. Beyond, asin loses precision towards the
  // antipode, so the atan2 form takes over.
  if (h <= 0.5) return 2 * Math.asin(Math.sqrt(h));
  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinLat2 = Math.sin(lat2);
  const cosLat2 = Math.cos(lat2);
  const cosDLon = Math.cos(dLon);
  const x = cosLat2 * Math.sin(dLon);
  const y = cosLat1 * sinLat2 - sinLat1 * cosLat2 * cosDLon;
  const z = sinLat1 * sinLat2 + cosLat1 * cosLat2 * cosDLon;
  return Math.atan2(Math.hypot(x, y), z);
}

/**
 * Radii in metres such that, for any two positions,
 * `min * centralAngle(p, q) <= geodesicDistance(p, q) <= max * centralAngle(p, q)`.
 *
 * Why it holds: send each point of the ellipsoid to the point of the unit
 * sphere with the same latitude and longitude. The line element is
 * ds² = M² dφ² + N² cos²φ dλ² on the ellipsoid and dφ² + cos²φ dλ² on the
 * sphere, and both radii of curvature M and N lie between b²/a (M at the
 * equator) and a²/b (both at the poles). Every curve on one surface is
 * therefore between b²/a and a²/b times as long as its image on the other, and
 * so are the shortest paths. On Earth that is 6,335,439 m to 6,399,594 m, within
 * 0.6 % of the mean radius; on a sphere both radii equal its radius. On a
 * prolate figure (b > a, a negative inverse flattening) the two swap, hence the
 * min and max. The 1e-9 margin covers rounding in the central angle and in
 * GeographicLib.
 */
export function geodesicRadiusBounds(ellipsoid: Ellipsoid = getActiveEllipsoid()): {
  min: number;
  max: number;
} {
  const a = ellipsoid.semiMajorAxisMeters;
  const b = ellipsoid.inverseFlattening ? a * (1 - 1 / ellipsoid.inverseFlattening) : a;
  const meridianAtEquator = (b * b) / a;
  const atPole = (a * a) / b;
  return {
    min: Math.min(meridianAtEquator, atPole) * (1 - 1e-9),
    max: Math.max(meridianAtEquator, atPole) * (1 + 1e-9),
  };
}

/**
 * Whether two positions are at most `meters` apart along the geodesic. The
 * answer is the same as comparing {@link geodesicDistance}, which is only
 * computed when the {@link geodesicRadiusBounds} cannot decide. A loop can pass
 * the bounds once, and the central angle when it already has it, so this stays
 * the one place the rule is written.
 */
export function withinGeodesicDistance(
  from: Position,
  to: Position,
  meters: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
  bounds: { min: number; max: number } = geodesicRadiusBounds(ellipsoid),
  angle: number = centralAngle(from, to),
): boolean {
  if (angle * bounds.max <= meters) return true;
  if (angle * bounds.min > meters) return false;
  return geodesicDistance(from, to, ellipsoid) <= meters;
}

/** Summed geodesic length in metres along a run of positions. */
export function geodesicLength(
  positions: readonly Position[],
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): number {
  let total = 0;
  for (let i = 1; i < positions.length; i += 1) {
    total += geodesicDistance(positions[i - 1], positions[i], ellipsoid);
  }
  return total;
}

/**
 * Area in square metres enclosed by one ring, whatever its winding order. The
 * ring may be open or closed. Edges are geodesics, so a ring that crosses the
 * antimeridian or encircles a pole is measured correctly.
 */
export function geodesicRingArea(
  ring: readonly Position[],
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): number {
  if (ring.length < 3) return 0;
  const polygon = solverFor(ellipsoid).Polygon(false);
  for (const position of ring) polygon.AddPoint(position[1], position[0]);
  // `sign = true` reports a signed area, counter-clockwise positive, in
  // (-half, +half] of the body. Its absolute value is the area the ring
  // encloses for either winding, including a ring around a pole; a ring that
  // bounds more than half the body is measured as the smaller side.
  return Math.abs(polygon.Compute(false, true).area ?? 0);
}

/**
 * Area in square metres of the box bounded by the meridians `west` and `east`
 * and the parallels `south` and `north` (degrees). `east - west` may span up
 * to 360°; a box with `east < west` crosses the antimeridian and spans
 * `east - west + 360`. Latitudes are clamped to ±90°.
 *
 * Its edges along parallels are not geodesics, so this is the closed form for
 * a zone of the ellipsoid, b² Δλ [F(φ₂) − F(φ₁)] with
 * F(φ) = sin φ / (2 (1 − e² sin² φ)) + atanh(e sin φ) / (2e), which reduces to
 * R² Δλ (sin φ₂ − sin φ₁) on a sphere and uses atan for a prolate figure
 * (e² < 0). It holds up to the whole body, unlike a ring of geodesics, which
 * would go the short way round a box wider than 180°.
 */
export function latLonBoxArea(
  west: number,
  south: number,
  east: number,
  north: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): number {
  const a = ellipsoid.semiMajorAxisMeters;
  const f = ellipsoid.inverseFlattening ? 1 / ellipsoid.inverseFlattening : 0;
  const b = a * (1 - f);
  const e2 = f * (2 - f);
  const e = Math.sqrt(Math.abs(e2));
  const zone = (lat: number): number => {
    const s = Math.sin(Math.max(-90, Math.min(90, lat)) * DEG_TO_RAD);
    if (e === 0) return s;
    const tail = e2 > 0 ? Math.atanh(e * s) : Math.atan(e * s);
    return s / (2 * (1 - e2 * s * s)) + tail / (2 * e);
  };
  // A negative span crosses the antimeridian; wrapping it into [0°, 360°)
  // also keeps unwrapped longitudes such as 200 to -200 from giving a
  // negative area.
  const span = east < west ? (((east - west) % 360) + 360) % 360 : east - west;
  const dLon = Math.min(360, span) * DEG_TO_RAD;
  return b * b * dLon * Math.abs(zone(north) - zone(south));
}

/**
 * Whether a position is a usable lon/lat: both finite and |lat| <= 90°.
 * GeographicLib returns NaN for latitudes beyond the poles.
 */
export function isLonLat(position: Position): boolean {
  const [lon, lat] = position;
  return Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lat) <= 90;
}

const RAD_TO_DEG = 180 / Math.PI;
const DIRECT_LON_LAT_MASK = geographiclib.Geodesic.LATITUDE | geographiclib.Geodesic.LONGITUDE;
const INVERSE_DIST_AZI_MASK = geographiclib.Geodesic.DISTANCE | geographiclib.Geodesic.AZIMUTH;

/**
 * Solve the direct geodesic problem: the `[lon, lat]` position reached by
 * travelling `distanceMeters` along the geodesic leaving `origin` at
 * `azimuthDegrees` (degrees clockwise from north).
 */
export function geodesicDestination(
  origin: Position,
  distanceMeters: number,
  azimuthDegrees: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): Position {
  if (!isLonLat(origin) || !Number.isFinite(distanceMeters) || !Number.isFinite(azimuthDegrees)) {
    return [Number.NaN, Number.NaN];
  }
  if (distanceMeters === 0) return [origin[0], origin[1]];
  const result = solverFor(ellipsoid).Direct(
    origin[1],
    origin[0],
    azimuthDegrees,
    distanceMeters,
    DIRECT_LON_LAT_MASK,
  );
  return [result.lon2!, result.lat2!];
}

/** Result of solving the inverse geodesic problem between two positions. */
export interface GeodesicInverseResult {
  /** Geodesic distance in metres. */
  distance: number;
  /** Initial forward azimuth at `from`, in degrees clockwise from north. */
  initialAzimuth: number;
  /** Final forward azimuth at `to`, in degrees clockwise from north. */
  finalAzimuth: number;
}

/** Solve the inverse geodesic problem between two positions on `ellipsoid`. */
export function geodesicInverse(
  from: Position,
  to: Position,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): GeodesicInverseResult {
  const result = solverFor(ellipsoid).Inverse(
    from[1],
    from[0],
    to[1],
    to[0],
    INVERSE_DIST_AZI_MASK,
  );
  return {
    distance: result.s12!,
    initialAzimuth: result.azi1!,
    finalAzimuth: result.azi2!,
  };
}

/** A precomputed geodesic segment that samples positions along it in O(1). */
export interface GeodesicSegment {
  /** Total geodesic length of the segment in metres. */
  length: number;
  /** Position `distanceMeters` along the segment from its start. */
  positionAt(distanceMeters: number): Position;
}

/**
 * Precompute the geodesic connecting `from` to `to` so repeated point sampling
 * (for example, Points along geometry) reuses the inverse solution.
 */
export function geodesicLine(
  from: Position,
  to: Position,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): GeodesicSegment {
  const line = solverFor(ellipsoid).InverseLine(from[1], from[0], to[1], to[0]);
  const length = line.s13 ?? Number.NaN;
  return {
    length,
    positionAt(distanceMeters: number): Position {
      if (!Number.isFinite(distanceMeters) || !Number.isFinite(length)) {
        return [Number.NaN, Number.NaN];
      }
      if (distanceMeters <= 0) return [from[0], from[1]];
      if (distanceMeters >= length) return [to[0], to[1]];
      const point = line.Position(distanceMeters, DIRECT_LON_LAT_MASK);
      return [point.lon2!, point.lat2!];
    },
  };
}

/** Options shared by {@link geodesicCircle} and {@link geodesicSector}. */
export interface GeodesicShapeOptions {
  /** Number of arc segments (defaults to 64). */
  steps?: number;
  /** Ellipsoid to trace geodesics on (defaults to the active body). */
  ellipsoid?: Ellipsoid;
}

/**
 * Closed linear ring tracing a geodesic circle of `radiusMeters` around
 * `center` on `ellipsoid` (counter-clockwise, RFC 7946 exterior winding).
 * Returns an empty array for invalid inputs.
 */
export function geodesicCircle(
  center: Position,
  radiusMeters: number,
  options: GeodesicShapeOptions = {},
): Position[] {
  const steps = options.steps ?? 64;
  const ellipsoid = options.ellipsoid ?? getActiveEllipsoid();
  if (
    !isLonLat(center) ||
    !Number.isFinite(radiusMeters) ||
    !(radiusMeters > 0) ||
    !Number.isFinite(steps) ||
    steps < 3
  ) {
    return [];
  }
  const count = Math.round(steps);
  const ring: Position[] = [];
  for (let i = 0; i < count; i += 1) {
    ring.push(geodesicDestination(center, radiusMeters, (i * -360) / count, ellipsoid));
  }
  ring.push([ring[0][0], ring[0][1]]);
  return ring;
}

function normalizeAzimuth360(angle: number): number {
  const wrapped = angle % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/**
 * Closed linear ring tracing a geodesic sector (wedge) of `radiusMeters` around
 * `center`, sweeping clockwise from `bearing1` to `bearing2` (degrees clockwise
 * from north). Emits counter-clockwise RFC 7946 exterior winding. When both
 * bearings normalize to the same direction, returns a full {@link geodesicCircle}.
 */
export function geodesicSector(
  center: Position,
  radiusMeters: number,
  bearing1: number,
  bearing2: number,
  options: GeodesicShapeOptions = {},
): Position[] {
  const steps = options.steps ?? 64;
  const ellipsoid = options.ellipsoid ?? getActiveEllipsoid();
  if (
    !isLonLat(center) ||
    !Number.isFinite(radiusMeters) ||
    !(radiusMeters > 0) ||
    !Number.isFinite(bearing1) ||
    !Number.isFinite(bearing2) ||
    !Number.isFinite(steps) ||
    steps < 1
  ) {
    return [];
  }
  const angle1 = normalizeAzimuth360(bearing1);
  const angle2 = normalizeAzimuth360(bearing2);
  if (angle1 === angle2) {
    return geodesicCircle(center, radiusMeters, options);
  }
  const sweep = angle1 < angle2 ? angle2 - angle1 : angle2 + 360 - angle1;
  const count = Math.max(1, Math.round(steps));
  const ring: Position[] = [[center[0], center[1]]];
  // Walk from angle2 back to angle1 so the wedge ring is counter-clockwise.
  for (let i = count; i >= 0; i -= 1) {
    const azimuth = i === count ? angle1 + sweep : i === 0 ? angle1 : angle1 + (i * sweep) / count;
    ring.push(geodesicDestination(center, radiusMeters, azimuth, ellipsoid));
  }
  ring.push([center[0], center[1]]);
  return ring;
}

/** Local ellipsoidal Azimuthal Equidistant projection in metres around a centre. */
export interface AzimuthalEquidistantProjection {
  /** Project `[lon, lat]` degrees into local `[x, y]` metres (east, north). */
  forward(position: Position): [number, number];
  /** Unproject local `[x, y]` metres back into `[lon, lat]` degrees. */
  inverse(point: [number, number]): Position;
}

/**
 * Build a local Azimuthal Equidistant projection on `ellipsoid` centred at
 * `center`. Every geodesic ray from `center` maps to a straight ray from the
 * origin with true geodesic length and initial azimuth, so planar operations
 * near `center` (such as line and polygon buffering) use true ellipsoidal
 * metres on Earth and other celestial bodies alike.
 */
export function createAzimuthalEquidistant(
  center: Position,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): AzimuthalEquidistantProjection {
  const solver = solverFor(ellipsoid);
  const [lon0, lat0] = center;
  const validCenter = isLonLat(center);
  return {
    forward(position: Position): [number, number] {
      if (!validCenter || !isLonLat(position)) return [Number.NaN, Number.NaN];
      const inv = solver.Inverse(lat0, lon0, position[1], position[0], INVERSE_DIST_AZI_MASK);
      const s = inv.s12!;
      if (!Number.isFinite(s)) return [Number.NaN, Number.NaN];
      if (s === 0) return [0, 0];
      const azi = inv.azi1! * DEG_TO_RAD;
      return [s * Math.sin(azi), s * Math.cos(azi)];
    },
    inverse(point: [number, number]): Position {
      const [x, y] = point;
      if (!validCenter || !Number.isFinite(x) || !Number.isFinite(y)) {
        return [Number.NaN, Number.NaN];
      }
      const s = Math.hypot(x, y);
      if (s === 0) return [lon0, lat0];
      const azi = Math.atan2(x, y) * RAD_TO_DEG;
      const dir = solver.Direct(lat0, lon0, azi, s, DIRECT_LON_LAT_MASK);
      return [dir.lon2!, dir.lat2!];
    },
  };
}

/** Options for {@link projectBufferGeometry}. */
export interface ProjectBufferOptions {
  /** Quadrant segments passed to the planar buffer engine (defaults to 8). */
  steps?: number;
  /** Ellipsoid to buffer on (defaults to the active body). */
  ellipsoid?: Ellipsoid;
}

/** Planar buffer callback operating on a projected metre-space GeoJSON geometry. */
export type PlanarBufferFn = (
  projected: Geometry,
  distanceMeters: number,
  steps: number,
) => Geometry | null | undefined;

function scanGeometryBounds(
  geometry: Geometry,
  bounds: {
    refLon: number;
    minLon: number;
    minLat: number;
    maxLon: number;
    maxLat: number;
    count: number;
    invalid: boolean;
  },
): void {
  if (geometry.type === "GeometryCollection") {
    for (const child of geometry.geometries) {
      scanGeometryBounds(child, bounds);
      if (bounds.invalid) return;
    }
    return;
  }
  const visit = (coords: unknown): void => {
    if (bounds.invalid || !Array.isArray(coords) || coords.length === 0) return;
    if (typeof coords[0] === "number") {
      const pos = coords as Position;
      if (!isLonLat(pos)) {
        bounds.invalid = true;
        return;
      }
      // Unwrap each longitude relative to the first scanned vertex so features
      // spanning ±180° (split or unsplit) centre on their contiguous extent
      // rather than on the far side of the globe.
      if (bounds.count === 0) {
        bounds.refLon = pos[0];
      }
      const delta = pos[0] - bounds.refLon;
      const lon =
        Math.abs(delta) <= 180
          ? pos[0]
          : bounds.refLon + ((((delta + 180) % 360) + 360) % 360) - 180;
      if (lon < bounds.minLon) bounds.minLon = lon;
      if (lon > bounds.maxLon) bounds.maxLon = lon;
      if (pos[1] < bounds.minLat) bounds.minLat = pos[1];
      if (pos[1] > bounds.maxLat) bounds.maxLat = pos[1];
      bounds.count += 1;
      return;
    }
    for (const item of coords) {
      visit(item);
      if (bounds.invalid) return;
    }
  };
  visit(geometry.coordinates);
}

function mapGeometryPositions(
  geometry: Geometry,
  fn: (position: Position) => Position,
  state: { count: number; invalid: boolean },
): Geometry {
  if (geometry.type === "GeometryCollection") {
    return {
      type: "GeometryCollection",
      geometries: geometry.geometries.map((child) => mapGeometryPositions(child, fn, state)),
    };
  }
  const transform = (coords: unknown): unknown => {
    if (!Array.isArray(coords)) return coords;
    if (coords.length === 0) return [];
    if (typeof coords[0] === "number") {
      const out = fn(coords as Position);
      if (!Number.isFinite(out[0]) || !Number.isFinite(out[1])) {
        state.invalid = true;
      }
      state.count += 1;
      return out;
    }
    return coords.map(transform);
  };
  return {
    type: geometry.type,
    coordinates: transform(geometry.coordinates),
  } as Geometry;
}

/**
 * Buffer a GeoJSON geometry in true metres on `ellipsoid`:
 * - a `Point` with a positive distance uses {@link geodesicCircle} directly
 *   (GeographicLib's direct problem, exact to nanometres);
 * - lines, polygons, multi-part geometries, and geometry collections project
 *   into a local ellipsoidal Azimuthal Equidistant plane centred on the
 *   geometry, run `planarBuffer` in metres, and project back.
 *
 * Keeps `@geolibre/core` free of planar geometry engines (such as JSTS) while
 * sharing one ellipsoidal projection path across processing, map, and plugins.
 */
export function projectBufferGeometry(
  geometry: Geometry,
  distanceMeters: number,
  planarBuffer: PlanarBufferFn,
  options: ProjectBufferOptions = {},
): Polygon | MultiPolygon | null {
  const steps = options.steps ?? 8;
  const ellipsoid = options.ellipsoid ?? getActiveEllipsoid();
  if (!Number.isFinite(distanceMeters) || !Number.isFinite(steps) || !(steps > 0)) {
    return null;
  }
  const quadrantSegments = Math.max(1, Math.round(steps));

  if (geometry.type === "Point") {
    if (distanceMeters <= 0) return null;
    const ring = geodesicCircle(geometry.coordinates, distanceMeters, {
      steps: Math.max(64, quadrantSegments * 4),
      ellipsoid,
    });
    return ring.length >= 4 ? { type: "Polygon", coordinates: [ring] } : null;
  }

  if (
    distanceMeters <= 0 &&
    (geometry.type === "MultiPoint" ||
      geometry.type === "LineString" ||
      geometry.type === "MultiLineString")
  ) {
    return null;
  }

  const bounds = {
    refLon: 0,
    minLon: Number.POSITIVE_INFINITY,
    minLat: Number.POSITIVE_INFINITY,
    maxLon: Number.NEGATIVE_INFINITY,
    maxLat: Number.NEGATIVE_INFINITY,
    count: 0,
    invalid: false,
  };
  scanGeometryBounds(geometry, bounds);
  if (bounds.invalid || bounds.count === 0) return null;

  const center: Position = [
    wrapLongitude((bounds.minLon + bounds.maxLon) / 2),
    Math.max(-90, Math.min(90, (bounds.minLat + bounds.maxLat) / 2)),
  ];
  const projection = createAzimuthalEquidistant(center, ellipsoid);

  const forwardState = { count: 0, invalid: false };
  const projected = mapGeometryPositions(geometry, (pos) => projection.forward(pos), forwardState);
  if (forwardState.invalid || forwardState.count === 0) return null;

  const buffered = planarBuffer(projected, distanceMeters, quadrantSegments);
  if (!buffered || (buffered.type !== "Polygon" && buffered.type !== "MultiPolygon")) {
    return null;
  }

  const inverseState = { count: 0, invalid: false };
  const unprojected = mapGeometryPositions(
    buffered,
    (pos) => projection.inverse([pos[0], pos[1]]),
    inverseState,
  ) as Polygon | MultiPolygon;
  if (inverseState.invalid || inverseState.count === 0) return null;

  return unprojected;
}

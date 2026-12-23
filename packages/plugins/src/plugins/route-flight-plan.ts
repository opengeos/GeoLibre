/**
 * Flight-plan maths for Route Animation: great-circle densifying and smooth
 * height profiles. Pure functions only (no DOM, map or rendering imports).
 */
import type { AircraftKind } from "./route-aircraft-meshes";

type LngLat = [number, number];

/** Mean spherical Earth radius in metres, used for haversine and slerp. */
export const EARTH_RADIUS_M = 6371008.8;

/** Default cruise speed for each aircraft, in metres per second. */
export const AIRCRAFT_DEFAULT_SPEED_MPS: Record<AircraftKind, number> = {
  drone: 10,
  helicopter: 40,
  plane: 70,
};

export interface FlightHeightSegment {
  lengthMeters: number;
  height: number;
}

export interface FlightHeightOptions {
  /**
   * "agl" heights are above ground, "msl" heights are absolute altitudes. In
   * both modes each path point outside the take-off and landing ramps is lifted
   * to at least ground + `clearance`, so a fixed altitude below a ridge climbs
   * over it. The ramps ease from the ground, and between two points the line is
   * straight, so a narrow ridge there is not cleared. Where a ground sample is
   * missing the nearest known one stands in.
   */
  mode: "agl" | "msl";
  /** Target height, used when there are no segments. */
  height: number;
  /** Minimum gap kept above the raw ground at each path point, in either mode. */
  clearance: number;
  takeoffMeters: number;
  landingMeters: number;
  /** Moving-average window applied to ground before adding the profile (agl). */
  smoothingMeters: number;
  /** Consecutive stretches measured along the path from A. */
  segments?: FlightHeightSegment[];
  /** Length of the cosine ease between two segment heights. */
  transitionMeters: number;
  /** Radius of the body the path lies on, in metres. Defaults to Earth. */
  radiusM?: number;
}

const DEG = Math.PI / 180;

/**
 * Distance from a height step with no transition to the vertex placed on each
 * side of it. It stays above the 0.01 m that {@link insertVerticesAtDistances}
 * merges, and clear of float error in the path length.
 */
const STEP_VERTEX_GAP_M = 0.05;

/** Points closer than this are treated as the same point. */
const MIN_SEGMENT_METERS = 1e-6;

/** Clamp a non-negative option: NaN, infinite and negative values become 0. */
const nonNeg = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0);

const finiteOr0 = (v: number): number => (Number.isFinite(v) ? v : 0);

/**
 * Wrap a longitude into [-180, 180), leaving other in-range values untouched.
 * +180 and -180 are the same meridian, so 180 maps to -180.
 */
function wrapLng(lng: number): number {
  if (lng >= -180 && lng < 180) return lng;
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

function toVec([lng, lat]: LngLat): [number, number, number] {
  const lo = lng * DEG;
  const la = lat * DEG;
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
}

function fromVec([x, y, z]: [number, number, number]): LngLat {
  return [wrapLng(Math.atan2(y, x) / DEG), Math.asin(Math.max(-1, Math.min(1, z))) / DEG];
}

/** Great-circle distance between two lng/lat points, in metres. */
export function haversineMeters(a: LngLat, b: LngLat, radiusM = EARTH_RADIUS_M): number {
  const dLat = (b[1] - a[1]) * DEG;
  const dLng = (b[0] - a[0]) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * DEG) * Math.cos(b[1] * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * radiusM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Cumulative haversine length from the first point to each point. */
export function cumulativeDistances(path: LngLat[], radiusM = EARTH_RADIUS_M): number[] {
  const out: number[] = new Array(path.length);
  let total = 0;
  for (let i = 0; i < path.length; i += 1) {
    if (i > 0) total += haversineMeters(path[i - 1], path[i], radiusM);
    out[i] = total;
  }
  return out;
}

/**
 * Insert points along the great circle between consecutive input points so no
 * segment is longer than `maxSegmentMeters`. Points closer than 1e-6 m to the
 * previous one are dropped as duplicates, +180 is returned as -180 (the same
 * place), and every other input point is kept unchanged. A leg from 179E to
 * 179W takes the short way.
 */
export function densifyGreatCircle(
  points: LngLat[],
  maxSegmentMeters = 1000,
  radiusM = EARTH_RADIUS_M,
): LngLat[] {
  const maxSeg =
    Number.isFinite(maxSegmentMeters) && maxSegmentMeters > 0 ? maxSegmentMeters : 1000;
  const clean: LngLat[] = [];
  for (const p of points) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const q: LngLat = [wrapLng(p[0]), Math.max(-90, Math.min(90, p[1]))];
    const last = clean[clean.length - 1];
    if (last && haversineMeters(last, q, radiusM) < MIN_SEGMENT_METERS) continue;
    clean.push(q);
  }
  if (clean.length < 2) return clean;

  const out: LngLat[] = [clean[0]];
  for (let i = 1; i < clean.length; i += 1) {
    appendLeg(out, clean[i - 1], clean[i], maxSeg, radiusM);
  }
  return out;
}

/**
 * Append the densified great-circle leg a -> b (excluding a, including b).
 * For exactly antipodal points the great circle is not unique, so the leg is
 * routed through the point 90 degrees from `a` towards the north pole's
 * perpendicular (cross(a, north); the x axis if `a` is at a pole). That makes
 * the choice deterministic and keeps every segment on a great circle.
 */
function appendLeg(out: LngLat[], a: LngLat, b: LngLat, maxSeg: number, radiusM: number): void {
  const va = toVec(a);
  const vb = toVec(b);
  const dot = va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2];
  // Component of B perpendicular to A: its length is sin(omega) and its
  // direction is the unit tangent at A pointing towards B.
  const wx = vb[0] - dot * va[0];
  const wy = vb[1] - dot * va[1];
  const wz = vb[2] - dot * va[2];
  const wLen = Math.hypot(wx, wy, wz);
  if (wLen < 1e-7 && dot < 0) {
    // Truly antipodal: no direction is defined, so use the fixed via point.
    let px = va[1];
    let py = -va[0];
    let pz = 0;
    let len = Math.hypot(px, py, pz);
    if (len < 1e-9) {
      px = 0;
      py = va[2];
      pz = -va[1];
      len = Math.hypot(px, py, pz) || 1;
    }
    const via = fromVec([px / len, py / len, pz / len]);
    appendLeg(out, a, via, maxSeg, radiusM);
    appendLeg(out, via, b, maxSeg, radiusM);
    return;
  }
  const omega = Math.atan2(wLen, dot);
  // The epsilon stops float noise in omega from adding a step to an exact multiple.
  const steps = Math.max(1, Math.ceil((omega * radiusM) / maxSeg - 1e-9));
  if (steps > 1 && wLen > 0) {
    // Tangent-basis form P(t) = cos(t*omega) A + sin(t*omega) w stays
    // well conditioned right up to the antipode (unlike the sin ratio slerp).
    const ux = wx / wLen;
    const uy = wy / wLen;
    const uz = wz / wLen;
    for (let s = 1; s < steps; s += 1) {
      const ang = (s / steps) * omega;
      const c = Math.cos(ang);
      const sn = Math.sin(ang);
      out.push(fromVec([c * va[0] + sn * ux, c * va[1] + sn * uy, c * va[2] + sn * uz]));
    }
  }
  out.push(b);
}

/**
 * Distances along the path where the planned height profile has a corner, or
 * needs extra points to look smooth: the end of the take-off ramp, the start
 * of the landing ramp, the two edges of each transition, and a point every
 * eighth of a transition in between. The path must carry a vertex at each, or
 * a short feature is lost between two widely spaced vertices.
 */
export function profileBreakDistances(
  total: number,
  opts: Pick<
    FlightHeightOptions,
    "takeoffMeters" | "landingMeters" | "segments" | "transitionMeters"
  >,
): number[] {
  if (!(total > 0)) return [];
  let takeoff = nonNeg(opts.takeoffMeters);
  let landing = nonNeg(opts.landingMeters);
  if (takeoff + landing > total) {
    const k = total / (takeoff + landing);
    takeoff *= k;
    landing *= k;
  }
  const out: number[] = [];
  if (takeoff > 0) out.push(takeoff);
  if (landing > 0) out.push(total - landing);

  const segs = (opts.segments ?? []).map((s) => nonNeg(s.lengthMeters)).filter((l) => l > 0);
  const transition = nonNeg(opts.transitionMeters);
  let acc = 0;
  for (let k = 0; k < segs.length - 1; k += 1) {
    acc += segs[k];
    const half = Math.min(transition, segs[k], segs[k + 1]) / 2;
    if (!(half > 0)) {
      // A step with no transition: a vertex just before and just after it, so
      // a stretch shorter than the path spacing still shows up in the line.
      out.push(acc - STEP_VERTEX_GAP_M, acc + STEP_VERTEX_GAP_M);
      continue;
    }
    for (let j = 0; j <= 8; j += 1) out.push(acc - half + (j * 2 * half) / 8);
  }
  return out.filter((d) => d > 0 && d < total);
}

/**
 * Insert a vertex at each given distance along the path (measured by summed
 * haversine length), placed on the great-circle segment it falls in. Distances
 * within 0.01 m of an existing vertex are skipped.
 */
export function insertVerticesAtDistances(
  path: LngLat[],
  distances: number[],
  radiusM = EARTH_RADIUS_M,
): LngLat[] {
  if (path.length < 2 || distances.length === 0) return path;
  const dist = cumulativeDistances(path, radiusM);
  const wanted = [...distances].sort((a, b) => a - b);
  const out: LngLat[] = [path[0]];
  let w = 0;
  for (let i = 1; i < path.length; i += 1) {
    const d0 = dist[i - 1];
    const d1 = dist[i];
    while (w < wanted.length && wanted[w] < d1) {
      const d = wanted[w];
      w += 1;
      if (d - d0 < 0.01 || d1 - d < 0.01) continue;
      out.push(interpolateGreatCircle(path[i - 1], path[i], (d - d0) / (d1 - d0)));
    }
    out.push(path[i]);
  }
  return dedupeConsecutive(out, radiusM);
}

function dedupeConsecutive(path: LngLat[], radiusM: number): LngLat[] {
  const out: LngLat[] = [];
  for (const p of path) {
    const last = out[out.length - 1];
    if (last && haversineMeters(last, p, radiusM) < 0.01) continue;
    out.push(p);
  }
  return out;
}

/** The point a fraction `t` of the way along the great circle from a to b. */
function interpolateGreatCircle(a: LngLat, b: LngLat, t: number): LngLat {
  const va = toVec(a);
  const vb = toVec(b);
  const dot = va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2];
  const w: [number, number, number] = [
    vb[0] - dot * va[0],
    vb[1] - dot * va[1],
    vb[2] - dot * va[2],
  ];
  const wLen = Math.hypot(w[0], w[1], w[2]);
  if (wLen < 1e-12) return a;
  const ang = t * Math.atan2(wLen, dot);
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  return fromVec([
    c * va[0] + (s * w[0]) / wLen,
    c * va[1] + (s * w[1]) / wLen,
    c * va[2] + (s * w[2]) / wLen,
  ]);
}

/** Fill unknown ground with the nearest known value (0 when none is known). */
function fillGround(ground: (number | null)[]): number[] {
  const isKnown = (g: number | null): g is number => g !== null && Number.isFinite(g);
  const out: number[] = new Array(ground.length).fill(0);
  let last: number | null = null;
  for (let i = 0; i < ground.length; i += 1) {
    const g = ground[i];
    if (isKnown(g)) last = g;
    if (last !== null) out[i] = last;
  }
  // Leading unknowns take the first known value.
  const first = ground.findIndex(isKnown);
  for (let i = 0; i < first; i += 1) out[i] = out[first];
  return out;
}

/**
 * Moving average of known ground values within +-window/2 metres. Each sample
 * is weighted by the stretch of path it stands for (half the distance to each
 * neighbour), so the extra vertices around height changes do not pull the
 * average towards the ground there.
 */
function smoothGround(
  dist: number[],
  ground: (number | null)[],
  filled: number[],
  windowMeters: number,
): number[] {
  if (windowMeters <= 0) return filled.slice();
  const n = dist.length;
  const prefix = new Float64Array(n + 1);
  const weight = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    const g = ground[i];
    const ok = g !== null && Number.isFinite(g);
    const w = ok ? (dist[Math.min(n - 1, i + 1)] - dist[Math.max(0, i - 1)]) / 2 : 0;
    prefix[i + 1] = prefix[i] + (ok ? (g as number) * w : 0);
    weight[i + 1] = weight[i] + w;
  }
  const half = windowMeters / 2;
  const out: number[] = new Array(n);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i += 1) {
    while (dist[lo] < dist[i] - half) lo += 1;
    while (hi < n && dist[hi] <= dist[i] + half) hi += 1;
    const w = weight[hi] - weight[lo];
    out[i] = w > 0 ? (prefix[hi] - prefix[lo]) / w : filled[i];
  }
  return out;
}

/** Build the target height at distance d from the segments (or the flat height). */
function makeProfile(
  height: number,
  rawSegments: FlightHeightSegment[] | undefined,
  transitionMeters: number,
): (d: number) => number {
  const segs = (rawSegments ?? [])
    .map((s) => ({ length: nonNeg(s.lengthMeters), height: finiteOr0(s.height) }))
    .filter((s) => s.length > 0);
  if (segs.length === 0) return () => height;

  const ends: number[] = [];
  let acc = 0;
  for (const s of segs) {
    acc += s.length;
    ends.push(acc);
  }
  // One ease per boundary, centred on it and clamped to the shorter neighbour.
  const eases = segs.slice(0, -1).map((s, k) => ({
    at: ends[k],
    half: Math.min(transitionMeters, s.length, segs[k + 1].length) / 2,
    from: s.height,
    to: segs[k + 1].height,
  }));

  return (d: number): number => {
    for (const e of eases) {
      if (e.half > 0 && d > e.at - e.half && d < e.at + e.half) {
        const s = (d - (e.at - e.half)) / (2 * e.half);
        return e.from + ((e.to - e.from) * (1 - Math.cos(Math.PI * s))) / 2;
      }
    }
    for (let k = 0; k < segs.length; k += 1) {
      if (d <= ends[k]) return segs[k].height;
    }
    return segs[segs.length - 1].height;
  };
}

/**
 * Heights along an already-densified path. `ground` holds one value per point
 * (null = unknown). Order of rules: smooth ground, add the target profile,
 * keep at least raw ground + clearance (in both modes), then apply takeoff and landing ramps.
 */
export function planHeights(
  path: LngLat[],
  ground: (number | null)[],
  opts: FlightHeightOptions,
): { heights: number[]; groundMissing: boolean } {
  if (path.length !== ground.length) {
    throw new Error(
      `planHeights: ground has ${ground.length} values but the path has ${path.length} points`,
    );
  }
  const n = path.length;
  if (n === 0) return { heights: [], groundMissing: false };

  const known = ground.some((g) => g !== null && Number.isFinite(g));
  const groundMissing = !known;
  const filled = fillGround(ground);
  if (n === 1) return { heights: [filled[0]], groundMissing };

  const dist = cumulativeDistances(path, opts.radiusM ?? EARTH_RADIUS_M);
  const total = dist[n - 1];
  if (!(total > 0)) {
    return { heights: filled.slice(), groundMissing };
  }

  const clearance = nonNeg(opts.clearance);
  let takeoff = nonNeg(opts.takeoffMeters);
  let landing = nonNeg(opts.landingMeters);
  if (takeoff + landing > total) {
    const k = total / (takeoff + landing);
    takeoff *= k;
    landing *= k;
  }
  const profile = makeProfile(finiteOr0(opts.height), opts.segments, nonNeg(opts.transitionMeters));
  const base =
    opts.mode === "agl" ? smoothGround(dist, ground, filled, nonNeg(opts.smoothingMeters)) : null;

  const heights: number[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const d = dist[i];
    let target = profile(d) + (base ? base[i] : 0);
    if (i > 0 && i < n - 1) target = Math.max(target, filled[i] + clearance);
    target = Math.max(target, filled[i]);

    let t = 1;
    if (i === 0 || i === n - 1) t = 0;
    else {
      if (takeoff > 0) t = Math.min(t, d / takeoff);
      if (landing > 0) t = Math.min(t, (total - d) / landing);
    }
    const h = filled[i] + (target - filled[i]) * Math.max(0, Math.min(1, t));
    heights[i] = Number.isFinite(h) ? h : 0;
  }
  return { heights, groundMissing };
}

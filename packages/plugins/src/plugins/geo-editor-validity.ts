/**
 * Geometry validity checks for the geo editor.
 *
 * Pure, dependency-free checks on GeoJSON geometries, run on the editor's own
 * collection after every draw/edit operation so a bow-tie polygon or an open
 * ring is flagged while the user can still fix it, not after the save. The
 * rules follow OGC Simple Features validity for the cases an editor produces:
 *
 * - every coordinate is a finite number pair (or triple);
 * - a LineString has at least 2 distinct positions, a ring at least 4 with
 *   the first equal to the last;
 * - a ring has no repeated consecutive vertex and no self-intersection,
 *   including a vertex touching another edge and a spike that folds back
 *   along an edge;
 * - a Polygon's rings do not cross one another.
 *
 * A LineString may cross itself (valid, merely not "simple"), so lines are
 * only checked for coordinates and length. Containment of holes within the
 * shell is left to the `check-validity` processing tool (GEOS), which is the
 * authoritative check before publishing.
 */
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";

export type GeometryValidityCode =
  | "invalid-coordinate"
  | "too-few-points"
  | "ring-not-closed"
  | "duplicate-vertex"
  | "self-intersection"
  | "ring-crossing";

export interface GeometryValidityIssue {
  code: GeometryValidityCode;
  /** Where the problem is, when known: a vertex or the intersection point. */
  location?: Position;
  /** Ring index inside a polygon (0 = shell) or part index inside a multi-geometry. */
  part?: number;
  ring?: number;
}

export interface FeatureValidityIssue extends GeometryValidityIssue {
  /** The feature's id, or its index in the collection when it has none. */
  featureKey: string;
}

export interface GeometryValidityReport {
  issues: FeatureValidityIssue[];
  /** Keys of the features with at least one issue. */
  invalidFeatures: string[];
  checkedFeatures: number;
  /**
   * Rings with more than {@link MAX_CHECKED_RING_VERTICES} vertices, whose
   * self-intersection and ring-crossing passes were skipped (their
   * coordinate, closure and repeated-vertex checks still ran).
   */
  uncheckedRings: number;
}

/**
 * The self-intersection pass compares every pair of edges, so it is quadratic
 * in the ring's vertex count: about 60 ms for 5,000 vertices on a laptop. The
 * check runs after every editor operation, so rings above this size skip the
 * quadratic passes and are counted in `uncheckedRings`; the `check-validity`
 * processing tool (GEOS) remains the authoritative check for such data.
 */
export const MAX_CHECKED_RING_VERTICES = 5000;

const EMPTY_REPORT: GeometryValidityReport = {
  issues: [],
  invalidFeatures: [],
  checkedFeatures: 0,
  uncheckedRings: 0,
};

function isFinitePosition(position: unknown): position is Position {
  return (
    Array.isArray(position) &&
    // 2 (XY), 3 (XYZ) or 4 (XYZM) numbers: GeoLibre's own linear-referencing
    // tools write an M value, which is not an invalid coordinate.
    position.length >= 2 &&
    position.length <= 4 &&
    position.every((value) => typeof value === "number" && Number.isFinite(value))
  );
}

function samePosition(a: Position, b: Position): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function cross(o: Position, a: Position, b: Position): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function onSegment(p: Position, a: Position, b: Position): boolean {
  return (
    Math.min(a[0], b[0]) <= p[0] &&
    p[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= p[1] &&
    p[1] <= Math.max(a[1], b[1])
  );
}

/**
 * Intersection point of segments ab and cd, or null when they do not meet.
 * Touching at an endpoint counts; collinear overlaps return the first shared
 * point found.
 */
export function segmentIntersection(
  a: Position,
  b: Position,
  c: Position,
  d: Position,
): Position | null {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const denominator = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
    const t = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / denominator;
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  }
  if (d1 === 0 && onSegment(a, c, d)) return a;
  if (d2 === 0 && onSegment(b, c, d)) return b;
  if (d3 === 0 && onSegment(c, a, b)) return c;
  if (d4 === 0 && onSegment(d, a, b)) return d;
  return null;
}

function coordinateIssues(
  positions: Position[],
  part?: number,
  ring?: number,
): GeometryValidityIssue[] {
  const issues: GeometryValidityIssue[] = [];
  positions.forEach((position, index) => {
    if (!isFinitePosition(position)) {
      issues.push({ code: "invalid-coordinate", part, ring, location: [index, Number.NaN] });
    }
  });
  return issues;
}

function distinctCount(positions: Position[]): number {
  let count = 0;
  for (let i = 0; i < positions.length; i += 1) {
    if (i === 0 || !samePosition(positions[i], positions[i - 1])) count += 1;
  }
  return count;
}

/** Validity issues of one linear ring (as stored: closed, first == last). */
export function validateRing(
  ring: Position[],
  part?: number,
  ringIndex?: number,
): GeometryValidityIssue[] {
  const bad = coordinateIssues(ring, part, ringIndex);
  if (bad.length > 0) return bad;
  const issues: GeometryValidityIssue[] = [];
  if (ring.length < 4 || distinctCount(ring) < 4) {
    issues.push({ code: "too-few-points", part, ring: ringIndex, location: ring[0] });
    return issues;
  }
  if (!samePosition(ring[0], ring[ring.length - 1])) {
    issues.push({
      code: "ring-not-closed",
      part,
      ring: ringIndex,
      location: ring[ring.length - 1],
    });
  }
  for (let i = 1; i < ring.length; i += 1) {
    if (samePosition(ring[i], ring[i - 1])) {
      issues.push({ code: "duplicate-vertex", part, ring: ringIndex, location: ring[i] });
    }
  }
  // Work on the de-duplicated open ring so a repeated vertex is reported once
  // above and does not also read as a zero-length "spike".
  const open: Position[] = [];
  for (let i = 0; i < ring.length - 1; i += 1) {
    if (open.length === 0 || !samePosition(open[open.length - 1], ring[i])) open.push(ring[i]);
  }
  if (open.length > 1 && samePosition(open[0], open[open.length - 1])) open.pop();
  const n = open.length;
  if (n < 3 || n > MAX_CHECKED_RING_VERTICES) return issues;
  // A vertex touching an edge is found from each of the edges that meet
  // there; report one problem per location.
  const reported = new Set<string>();
  const selfIntersection = (location: Position): void => {
    const at = `${location[0]},${location[1]}`;
    if (reported.has(at)) return;
    reported.add(at);
    issues.push({ code: "self-intersection", part, ring: ringIndex, location });
  };
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    // The next edge shares vertex b: only a fold-back (spike) is an error there.
    const c2 = open[(i + 2) % n];
    if (n > 3 || i === 0) {
      if (
        cross(a, b, c2) === 0 &&
        (c2[0] - b[0]) * (a[0] - b[0]) + (c2[1] - b[1]) * (a[1] - b[1]) > 0
      ) {
        selfIntersection(b);
      }
    }
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue; // closing edge is adjacent to the first
      const c = open[j];
      const d = open[(j + 1) % n];
      const hit = segmentIntersection(a, b, c, d);
      if (hit) selfIntersection(hit);
    }
  }
  return issues;
}

function validatePolygonRings(rings: Position[][], part?: number): GeometryValidityIssue[] {
  const issues: GeometryValidityIssue[] = [];
  rings.forEach((ring, index) => issues.push(...validateRing(ring, part, index)));
  if (issues.length > 0) return issues;
  if (rings.some((ring) => ring.length > MAX_CHECKED_RING_VERTICES)) return issues;
  // Rings must not cross each other (a hole cutting through the shell edge).
  for (let r = 0; r < rings.length; r += 1) {
    for (let s = r + 1; s < rings.length; s += 1) {
      const hit = ringsCross(rings[r], rings[s]);
      if (hit) issues.push({ code: "ring-crossing", part, ring: s, location: hit });
    }
  }
  return issues;
}

function ringsCross(a: Position[], b: Position[]): Position | null {
  for (let i = 0; i < a.length - 1; i += 1) {
    for (let j = 0; j < b.length - 1; j += 1) {
      const hit = segmentIntersection(a[i], a[i + 1], b[j], b[j + 1]);
      // Two rings may touch at a single point; a proper crossing is the error.
      if (hit && cross(a[i], a[i + 1], b[j]) * cross(a[i], a[i + 1], b[j + 1]) < 0) return hit;
    }
  }
  return null;
}

/** Validity issues of a geometry; an empty array means valid for these rules. */
export function validateGeometry(geometry: Geometry | null | undefined): GeometryValidityIssue[] {
  if (!geometry) return [];
  switch (geometry.type) {
    case "Point":
      return coordinateIssues([geometry.coordinates]);
    case "MultiPoint":
      return coordinateIssues(geometry.coordinates);
    case "LineString":
      return validateLine(geometry.coordinates);
    case "MultiLineString":
      return geometry.coordinates.flatMap((line, part) => validateLine(line, part));
    case "Polygon":
      return validatePolygonRings(geometry.coordinates);
    case "MultiPolygon":
      return geometry.coordinates.flatMap((rings, part) => validatePolygonRings(rings, part));
    case "GeometryCollection":
      return geometry.geometries.flatMap((member, part) =>
        validateGeometry(member).map((issue) => ({ ...issue, part: issue.part ?? part })),
      );
    default:
      return [];
  }
}

function validateLine(line: Position[], part?: number): GeometryValidityIssue[] {
  const bad = coordinateIssues(line, part);
  if (bad.length > 0) return bad;
  if (distinctCount(line) < 2) return [{ code: "too-few-points", part, location: line[0] }];
  return [];
}

/** Key the report uses for a feature: its id, else its index. */
export function validityFeatureKey(feature: Feature, index: number): string {
  return feature.id != null ? String(feature.id) : String(index);
}

/** Rings of a geometry above {@link MAX_CHECKED_RING_VERTICES}. */
export function ringsAboveCap(geometry: Geometry | null | undefined): number {
  if (!geometry) return 0;
  switch (geometry.type) {
    case "Polygon":
      return geometry.coordinates.filter((ring) => ring.length > MAX_CHECKED_RING_VERTICES).length;
    case "MultiPolygon":
      return geometry.coordinates.reduce(
        (sum, rings) =>
          sum + rings.filter((ring) => ring.length > MAX_CHECKED_RING_VERTICES).length,
        0,
      );
    case "GeometryCollection":
      return geometry.geometries.reduce((sum, member) => sum + ringsAboveCap(member), 0);
    default:
      return 0;
  }
}

interface FeatureValidity {
  /** `JSON.stringify` of the geometry: linear to build, so a re-check of an unchanged feature is linear too. */
  fingerprint: string;
  issues: FeatureValidityIssue[];
  uncheckedRings: number;
}

function validateFeature(feature: Feature, key: string, fingerprint: string): FeatureValidity {
  return {
    fingerprint,
    issues: validateGeometry(feature.geometry).map((issue) => ({ ...issue, featureKey: key })),
    uncheckedRings: ringsAboveCap(feature.geometry),
  };
}

function assembleReport(
  collection: FeatureCollection,
  validityOf: (feature: Feature, key: string) => FeatureValidity,
): GeometryValidityReport {
  const issues: FeatureValidityIssue[] = [];
  const invalid = new Set<string>();
  let uncheckedRings = 0;
  collection.features.forEach((feature, index) => {
    const key = validityFeatureKey(feature, index);
    const validity = validityOf(feature, key);
    for (const issue of validity.issues) {
      issues.push(issue);
      invalid.add(key);
    }
    uncheckedRings += validity.uncheckedRings;
  });
  return {
    issues,
    invalidFeatures: [...invalid],
    checkedFeatures: collection.features.length,
    uncheckedRings,
  };
}

/** Validate every feature of a collection. */
export function validateFeatureCollection(
  collection: FeatureCollection | null | undefined,
): GeometryValidityReport {
  if (!collection || collection.features.length === 0) return EMPTY_REPORT;
  return assembleReport(collection, (feature, key) =>
    validateFeature(feature, key, JSON.stringify(feature.geometry ?? null)),
  );
}

/**
 * A checker that remembers each feature's last geometry (by key and a
 * fingerprint of its coordinates) and re-validates only the features that
 * changed, so an edit to one parcel does not re-run the quadratic pass over
 * the whole layer. Issue objects of unchanged features are reused as they
 * were, and features that left the collection are forgotten.
 */
export function createValidityChecker(): (
  collection: FeatureCollection | null | undefined,
) => GeometryValidityReport {
  const cache = new Map<string, FeatureValidity>();
  return (collection) => {
    if (!collection || collection.features.length === 0) {
      cache.clear();
      return EMPTY_REPORT;
    }
    const seen = new Set<string>();
    const report = assembleReport(collection, (feature, key) => {
      seen.add(key);
      const fingerprint = JSON.stringify(feature.geometry ?? null);
      const cached = cache.get(key);
      if (cached && cached.fingerprint === fingerprint) return cached;
      const fresh = validateFeature(feature, key, fingerprint);
      cache.set(key, fresh);
      return fresh;
    });
    for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key);
    return report;
  };
}

/** Whether two reports describe the same problems (for change notifications). */
export function sameValidityReport(a: GeometryValidityReport, b: GeometryValidityReport): boolean {
  if (a === b) return true;
  if (
    a.issues.length !== b.issues.length ||
    a.checkedFeatures !== b.checkedFeatures ||
    a.uncheckedRings !== b.uncheckedRings
  )
    return false;
  return a.issues.every((issue, index) => {
    const other = b.issues[index];
    return (
      issue.code === other.code &&
      issue.featureKey === other.featureKey &&
      issue.part === other.part &&
      issue.ring === other.ring &&
      (issue.location?.[0] ?? null) === (other.location?.[0] ?? null) &&
      (issue.location?.[1] ?? null) === (other.location?.[1] ?? null)
    );
  });
}

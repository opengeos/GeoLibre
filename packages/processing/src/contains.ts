// "Contains" between two geometries with exact arithmetic, for Spatial join and Select by location.

import { orient2d } from "robust-predicates";
import type { Geometry, Position } from "geojson";
import { StaticRTree } from "./spatial-index";

type Point = readonly [number, number];

const OUTSIDE = 1;
const BOUNDARY = 2;
const INSIDE = 4;

/** A geometry as a list of points or of indexed edges. */
interface Shape {
  dimension: 0 | 1 | 2;
  points: Point[];
  /** Four numbers per edge: x1, y1, x2, y2. */
  edges: Float64Array;
  /** The line or polygon each edge belongs to. */
  parts: Int32Array;
  tree: StaticRTree;
  bbox: [number, number, number, number];
  /** Ends of lines, without those that an even number of lines share, as in GEOS. */
  ends: Set<string>;
}

/** The geometries a run has indexed, so that each is indexed only once. */
export type ShapeCache = WeakMap<Geometry, Shape>;

function toPoint(position: Position): Point {
  const [x, y] = position;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("coordinates must be numbers");
  return [x, y];
}

/** The corners of a ring, with the first one at the end too if the file left that out. */
function closedRing(ring: Position[]): Point[] {
  const path = ring.map(toPoint);
  const [first, last] = [path[0], path[path.length - 1]];
  if (first && (first[0] !== last[0] || first[1] !== last[1])) path.push(first);
  return path;
}

function buildShape(geometry: Geometry): Shape {
  let dimension: Shape["dimension"] = 0;
  let points: Point[] = [];
  let lines: { part: number; path: Point[] }[] = [];
  switch (geometry.type) {
    case "Point":
      points = [toPoint(geometry.coordinates)];
      break;
    case "MultiPoint":
      points = geometry.coordinates.map(toPoint);
      break;
    case "LineString":
    case "MultiLineString":
      dimension = 1;
      lines = (geometry.type === "LineString" ? [geometry.coordinates] : geometry.coordinates).map(
        (path, part) => ({ part, path: path.map(toPoint) }),
      );
      break;
    case "Polygon":
    case "MultiPolygon":
      dimension = 2;
      lines = (geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates).flatMap(
        (rings, part) => rings.map((ring) => ({ part, path: closedRing(ring) })),
      );
      break;
    default:
      throw new Error(`${geometry.type} geometry not supported`);
  }

  const count = lines.reduce((n, { path }) => n + Math.max(0, path.length - 1), 0);
  const edges = new Float64Array(count * 4);
  const parts = new Int32Array(count);
  const tree = new StaticRTree(count);
  const bbox: Shape["bbox"] = [Infinity, Infinity, -Infinity, -Infinity];
  const ends = new Set<string>();
  let edge = 0;
  for (const { part, path } of lines) {
    for (let i = 1; i < path.length; i += 1) {
      const [x1, y1] = path[i - 1];
      const [x2, y2] = path[i];
      edges.set([x1, y1, x2, y2], edge * 4);
      parts[edge] = part;
      tree.add(Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2), edge);
      edge += 1;
    }
    if (dimension === 1 && path.length > 1) {
      for (const [x, y] of [path[0], path[path.length - 1]]) {
        if (!ends.delete(`${x},${y}`)) ends.add(`${x},${y}`);
      }
    }
  }
  tree.finish();
  for (const [x, y] of lines.length ? lines.flatMap(({ path }) => path) : points) {
    bbox[0] = Math.min(bbox[0], x);
    bbox[1] = Math.min(bbox[1], y);
    bbox[2] = Math.max(bbox[2], x);
    bbox[3] = Math.max(bbox[3], y);
  }
  return { dimension, points, edges, parts, tree, bbox, ends };
}

/**
 * Where a point is, seen from a polygon. With `toward`, it is the point one
 * infinitely small step from there in that direction, which must not be along
 * an edge. That needs no rounded coordinates, so the answer is exact.
 */
function locateInPolygon(polygon: Shape, x: number, y: number, toward?: Point): number {
  const { edges, parts, tree, bbox } = polygon;
  const isAbove = (value: number) => value > y || (value === y && !!toward && toward[1] < y);
  // A ray to the right leaves a polygon once more than it enters it, if it starts inside.
  const inside = new Set<number>();
  for (const edge of tree.search(x, y, Math.max(x, bbox[2]), y)) {
    const [x1, y1, x2, y2] = edges.subarray(edge * 4, edge * 4 + 4);
    if (!toward) {
      if ((x1 === x && y1 === y) || (x2 === x && y2 === y)) return BOUNDARY;
      if (y1 === y && y2 === y && Math.min(x1, x2) <= x) return BOUNDARY;
    }
    if (isAbove(y1) === isAbove(y2)) continue;
    let side = orient2d(x1, y1, x2, y2, x, y);
    if (side === 0 && toward) side = orient2d(x1, y1, x2, y2, ...toward);
    if (side === 0) return BOUNDARY;
    // `orient2d` is negative for a point to the left of the edge.
    if (side < 0 === y2 > y1 && !inside.delete(parts[edge])) inside.add(parts[edge]);
  }
  return inside.size ? INSIDE : OUTSIDE;
}

/** Where a point is, seen from a line. Its ends are its boundary. */
function locateOnLine(line: Shape, x: number, y: number): number {
  for (const edge of line.tree.search(x, y, x, y)) {
    const [x1, y1, x2, y2] = line.edges.subarray(edge * 4, edge * 4 + 4);
    if (orient2d(x1, y1, x2, y2, x, y) === 0) {
      return line.ends.has(`${x},${y}`) ? BOUNDARY : INSIDE;
    }
  }
  return OUTSIDE;
}

/**
 * Where the parts of a segment are, seen from a polygon or a line: a sum of
 * OUTSIDE, BOUNDARY and INSIDE. The segment is cut at the corners it passes
 * through, so between two cuts it stays on one side of the boundary.
 */
function locateSegment(shape: Shape, segment: Float64Array): number {
  const [x1, y1, x2, y2] = segment;
  const locate = shape.dimension === 2 ? locateInPolygon : locateOnLine;
  if (x1 === x2 && y1 === y2) return locate(shape, x1, y1);

  // Positions along the segment are compared by the coordinate that changes most.
  const axis = Math.abs(x2 - x1) >= Math.abs(y2 - y1) ? 0 : 1;
  const low = Math.min(segment[axis], segment[axis + 2]);
  const high = Math.max(segment[axis], segment[axis + 2]);
  const cuts: Point[] = [
    [x1, y1],
    [x2, y2],
  ];
  const shared: Point[] = []; // from and to, where an edge runs along the segment
  const crossed: Float64Array[] = [];
  const cut = (x: number, y: number) => {
    const at = axis ? y : x;
    if (at > low && at < high) cuts.push([x, y]);
  };
  for (const edge of shape.tree.search(
    Math.min(x1, x2),
    Math.min(y1, y2),
    Math.max(x1, x2),
    Math.max(y1, y2),
  )) {
    const other = shape.edges.subarray(edge * 4, edge * 4 + 4);
    const [u1, v1, u2, v2] = other;
    const start = orient2d(x1, y1, x2, y2, u1, v1);
    const end = orient2d(x1, y1, x2, y2, u2, v2);
    if (start * end > 0) continue;
    if (start === 0) cut(u1, v1);
    if (end === 0) cut(u2, v2);
    if (start === 0 && end === 0) {
      shared.push([Math.min(other[axis], other[axis + 2]), Math.max(other[axis], other[axis + 2])]);
    } else if (start !== 0 && end !== 0 && shape.dimension === 2) {
      if (orient2d(u1, v1, u2, v2, x1, y1) * orient2d(u1, v1, u2, v2, x2, y2) < 0) {
        crossed.push(other);
      }
    }
  }
  // The segment leaves the polygon at an edge it crosses, unless a corner of
  // another part touches the edge there. The segment is cut at that corner.
  for (const [u1, v1, u2, v2] of crossed) {
    if (!cuts.some(([x, y]) => orient2d(u1, v1, u2, v2, x, y) === 0)) return OUTSIDE | INSIDE;
  }

  let found = 0;
  cuts.sort((a, b) => a[axis] - b[axis]);
  for (let i = 1; i < cuts.length; i += 1) {
    const [from, to] = [cuts[i - 1], cuts[i]];
    if (from[axis] === to[axis]) continue;
    if (shared.some(([a, b]) => a <= from[axis] && b >= to[axis])) {
      found |= shape.dimension === 2 ? BOUNDARY : INSIDE;
    } else if (shape.dimension === 2) {
      found |= locateInPolygon(shape, ...from, to);
    } else {
      found |= OUTSIDE;
    }
  }
  return found;
}

/** A point inside each polygon, halfway between two corners in y and two edges in x. */
function pointsInside(polygon: Shape): Point[] {
  const edgesOf = new Map<number, Float64Array[]>();
  polygon.parts.forEach((part, edge) => {
    const list = edgesOf.get(part) ?? [];
    list.push(polygon.edges.subarray(edge * 4, edge * 4 + 4));
    edgesOf.set(part, list);
  });
  const widest = (values: number[], step: number): Point | null => {
    let best: Point | null = null;
    values.sort((a, b) => a - b);
    for (let i = 1; i < values.length; i += step) {
      const width = values[i] - values[i - 1];
      if (width > (best ? best[1] : 0)) best = [values[i - 1] + width / 2, width];
    }
    return best;
  };
  const found: Point[] = [];
  for (const edges of edgesOf.values()) {
    const y = widest(
      edges.map((edge) => edge[1]),
      1,
    )?.[0];
    if (y === undefined) continue;
    const crossings = edges
      .filter(([, y1, , y2]) => y1 > y !== y2 > y)
      .map(([x1, y1, x2, y2]) => x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
    const x = widest(crossings, 2)?.[0];
    if (x !== undefined) found.push([x, y]);
  }
  return found;
}

/**
 * True when no point of `b` is outside `a` and their interiors meet, which is
 * what GEOS, and so GeoPandas in the sidecar, calls "a contains b".
 *
 * The parts of a valid MultiPolygon touch only in single points. Where two
 * parts of an invalid one share an edge, that edge counts as boundary.
 *
 * @param cache - Pass one per run to index each geometry only once.
 * @throws For a GeometryCollection and for coordinates that are not numbers.
 */
export function geometryContains(
  a: Geometry,
  b: Geometry,
  cache: ShapeCache = new WeakMap(),
): boolean {
  const shapeOf = (geometry: Geometry): Shape => {
    let shape = cache.get(geometry);
    if (!shape) {
      shape = buildShape(geometry);
      cache.set(geometry, shape);
    }
    return shape;
  };
  const outer = shapeOf(a);
  const inner = shapeOf(b);
  if (
    inner.dimension > outer.dimension ||
    inner.bbox[0] < outer.bbox[0] ||
    inner.bbox[1] < outer.bbox[1] ||
    inner.bbox[2] > outer.bbox[2] ||
    inner.bbox[3] > outer.bbox[3]
  ) {
    return false;
  }

  if (outer.dimension === 0) {
    return (
      inner.points.length > 0 &&
      inner.points.every(([x, y]) => outer.points.some(([u, v]) => u === x && v === y))
    );
  }

  const locate = outer.dimension === 2 ? locateInPolygon : locateOnLine;
  let found = 0;
  for (const [x, y] of inner.points) {
    found |= locate(outer, x, y);
    if (found & OUTSIDE) return false;
  }
  for (let at = 0; at < inner.edges.length; at += 4) {
    found |= locateSegment(outer, inner.edges.subarray(at, at + 4));
    if (found & OUTSIDE) return false;
  }
  if (inner.dimension < 2) return (found & INSIDE) !== 0;

  // The outline of `b` is in `a`. A hole of `a` can still be inside `b`,
  for (const edge of outer.tree.search(...inner.bbox)) {
    const segment = outer.edges.subarray(edge * 4, edge * 4 + 4);
    if (locateSegment(inner, segment) & INSIDE) return false;
  }
  // or be exactly filled by it, as Lesotho fills the hole in South Africa.
  const centers = pointsInside(inner);
  return centers.length > 0 && centers.every(([x, y]) => locateInPolygon(outer, x, y) === INSIDE);
}

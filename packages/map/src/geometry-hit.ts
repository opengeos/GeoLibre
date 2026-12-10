import type { Geometry, Position } from "geojson";

/**
 * Whether `lngLat` is on `geometry`, with `tolerance` in degrees of longitude
 * (already scaled for latitude by the caller) for points and lines. A pure
 * geometric test the engine uses for the synchronous identify, which the SDK
 * can only answer asynchronously.
 */
export function geometryContainsPoint(
  geometry: Geometry,
  lngLat: [number, number],
  tolerance: number,
): boolean {
  const [x, y] = lngLat;
  const near = (p: Position) => Math.hypot(p[0] - x, p[1] - y) <= tolerance;
  const nearSegment = (a: Position, b: Position) => {
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const length = dx * dx + dy * dy;
    const t =
      length === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length));
    return Math.hypot(a[0] + t * dx - x, a[1] + t * dy - y) <= tolerance;
  };
  const nearLine = (line: Position[]) => line.some((p, i) => i > 0 && nearSegment(line[i - 1], p));
  const onSegment = (a: Position, b: Position) => {
    const [p0, p1] = a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1]) ? [a, b] : [b, a];
    const minY = Math.min(p0[1], p1[1]),
      maxY = Math.max(p0[1], p1[1]);
    if (!(x >= p0[0] && x <= p1[0] && y >= minY && y <= maxY)) return false;
    const dx = p1[0] - p0[0],
      dy = p1[1] - p0[1];
    const cross = (x - p0[0]) * dy - (y - p0[1]) * dx;
    const scaleX = Math.max(Math.abs(p0[0]), Math.abs(p1[0]), Math.abs(x));
    const scaleY = Math.max(Math.abs(p0[1]), Math.abs(p1[1]), Math.abs(y));
    return Math.abs(cross) <= 4 * Number.EPSILON * (scaleX * Math.abs(dy) + scaleY * Math.abs(dx));
  };
  const onRing = (ring: Position[]) => {
    if (ring.length < 2) return false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      if (onSegment(ring[j], ring[i])) return true;
    }
    return false;
  };
  const inRing = (ring: Position[]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i],
        [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  // Ray casting uses a half-open boundary rule: a click exactly on a top/right
  // edge (or a shared corner) falls through and misses the feature. Test exact
  // ring boundaries separately so polygons do not inherit the point/line
  // selection tolerance.
  const inPolygon = (rings: Position[][]) =>
    rings.length > 0 &&
    (onRing(rings[0]) ||
      (inRing(rings[0]) && (rings.slice(1).some(onRing) || !rings.slice(1).some(inRing))));
  switch (geometry.type) {
    case "Point":
      return near(geometry.coordinates);
    case "MultiPoint":
      return geometry.coordinates.some(near);
    case "LineString":
      return nearLine(geometry.coordinates);
    case "MultiLineString":
      return geometry.coordinates.some(nearLine);
    case "Polygon":
      return inPolygon(geometry.coordinates);
    case "MultiPolygon":
      return geometry.coordinates.some(inPolygon);
    case "GeometryCollection":
      return geometry.geometries.some((g) => geometryContainsPoint(g, lngLat, tolerance));
    default:
      return false;
  }
}

/**
 * Pure helpers for the optional "Current map area" search filter.
 *
 * Kept out of the React search components so provider capability checks,
 * antimeridian handling, and notice resolution can be unit tested in isolation.
 */

import {
  type GeocodeBbox,
  type GeocoderConfig,
  geocoderSupportsBoundsFilter,
  getGeocodingProvider,
  normalizeSearchBounds,
  type SearchBoundsStatus,
} from "@geolibre/core";
import type { Geometry } from "geojson";

/** Reason the active place search cannot be restricted to the current map area. */
export type PlaceBoundsNotice =
  | { kind: "provider-unsupported"; providerLabel: string }
  | { kind: "antimeridian" }
  | { kind: "unavailable" };

/** Resolved spatial filter inputs and UI status for one search pass. */
export interface ResolvedSearchExtent {
  /** Normalized bounds to forward to the geocoding provider, when applicable. */
  placeBounds?: GeocodeBbox;
  /** Normalized bounds to apply to local vector layer feature search, when available. */
  featureBounds?: GeocodeBbox;
  /** True when the remote place search will actually be limited to the map area. */
  placeFilterApplied: boolean;
  /** Notice explaining why place search cannot apply the map-area filter, or null. */
  notice: PlaceBoundsNotice | null;
}

/**
 * Resolve how the optional map-area filter applies to both local feature search
 * and the configured geocoding provider for `rawBounds`.
 *
 * When `limitToMapArea` is false, returns an unfiltered state with no notice.
 * When true:
 * - If the provider does not support strict spatial filtering (for example
 *   Google, Mapricot, or CartoCiudad), returns a `provider-unsupported` notice
 *   for place search while still supplying `featureBounds` for local layers.
 * - If the map extent is unavailable or invalid, returns `unavailable`.
 * - If the map extent crosses the antimeridian, supplies `featureBounds` for
 *   local layers (which handle antimeridian boxes) and returns `antimeridian`
 *   for place search so remote providers are not sent inverted coordinates.
 * - Otherwise applies `placeBounds` and `featureBounds` with no notice.
 *
 * @param limitToMapArea - Whether the user enabled the map-area filter.
 * @param rawBounds - Current map viewport `[west, south, east, north]`, if known.
 * @param config - Active resolved geocoder configuration.
 * @returns The resolved bounds and optional UI notice.
 */
export function resolveSearchExtent(
  limitToMapArea: boolean,
  rawBounds: readonly number[] | null | undefined,
  config: GeocoderConfig,
): ResolvedSearchExtent {
  if (!limitToMapArea) {
    return { placeFilterApplied: false, notice: null };
  }
  const provider = getGeocodingProvider(config.providerId);
  const status: SearchBoundsStatus = normalizeSearchBounds(rawBounds);
  const featureBounds = status.kind === "invalid" ? undefined : status.bounds;

  if (!geocoderSupportsBoundsFilter(config)) {
    return {
      featureBounds,
      placeFilterApplied: false,
      notice: { kind: "provider-unsupported", providerLabel: provider.label },
    };
  }
  if (status.kind === "invalid") {
    return {
      placeFilterApplied: false,
      notice: { kind: "unavailable" },
    };
  }
  if (status.kind === "antimeridian") {
    return {
      featureBounds,
      placeFilterApplied: false,
      notice: { kind: "antimeridian" },
    };
  }
  return {
    placeBounds: status.bounds,
    featureBounds,
    placeFilterApplied: true,
    notice: null,
  };
}

/**
 * Stable string key for a raw map viewport extent so effects only re-run when
 * the normalized area changes meaningfully (rounded to 5 decimal places, ~1 m).
 *
 * @param rawBounds - Raw `[west, south, east, north]` viewport bounds.
 * @returns A compact key representing the extent status and coordinates.
 */
export function searchExtentKey(rawBounds: readonly number[] | null | undefined): string {
  const status = normalizeSearchBounds(rawBounds);
  if (status.kind === "invalid") return "invalid";
  const rounded = status.bounds.map((value) => Number(value.toFixed(5))).join(",");
  return `${status.kind}:${rounded}`;
}

/**
 * Validate that a GeoJSON geometry carries array-typed `coordinates` (or
 * `geometries` for a `GeometryCollection`) at every nesting level expected by
 * its type, so malformed inline data cannot throw inside coordinate walkers.
 */
export function isValidGeometryShape(geometry: unknown): geometry is Geometry {
  if (!geometry || typeof geometry !== "object") return false;
  const candidate = geometry as { type?: unknown; coordinates?: unknown; geometries?: unknown };
  switch (candidate.type) {
    case "Point":
      return Array.isArray(candidate.coordinates);
    case "MultiPoint":
    case "LineString":
      return (
        Array.isArray(candidate.coordinates) &&
        candidate.coordinates.every((entry) => Array.isArray(entry))
      );
    case "MultiLineString":
    case "Polygon":
      return (
        Array.isArray(candidate.coordinates) &&
        candidate.coordinates.every(
          (ring) => Array.isArray(ring) && ring.every((entry) => Array.isArray(entry)),
        )
      );
    case "MultiPolygon":
      return (
        Array.isArray(candidate.coordinates) &&
        candidate.coordinates.every(
          (poly) =>
            Array.isArray(poly) &&
            poly.every(
              (ring) => Array.isArray(ring) && ring.every((entry) => Array.isArray(entry)),
            ),
        )
      );
    case "GeometryCollection":
      return (
        Array.isArray(candidate.geometries) &&
        candidate.geometries.every((member) => isValidGeometryShape(member))
      );
    default:
      return false;
  }
}

type Rect = readonly [west: number, south: number, east: number, north: number];

/** Wrap a finite longitude into `[-180, 180]`, preserving in-range values verbatim. */
function wrapLon(lon: number): number {
  if (lon >= -180 && lon <= 180) return lon;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Read a finite `[lon, lat]` position with longitude wrapped into `[-180, 180]`. */
function readLonLat(pos: unknown): [number, number] | null {
  if (!Array.isArray(pos) || pos.length < 2) return null;
  const lon = pos[0];
  const lat = pos[1];
  if (typeof lon !== "number" || typeof lat !== "number") return null;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return [wrapLon(lon), lat];
}

/** Split a normalized search extent (possibly antimeridian-crossing) into 1 or 2 standard rects. */
function splitExtentRects(bounds: GeocodeBbox): Rect[] {
  const [west, south, east, north] = bounds;
  if (west <= east) return [[west, south, east, north]];
  return [
    [west, south, 180, north],
    [-180, south, east, north],
  ];
}

/** Whether `(lon, lat)` lies inside `rect`, treating `+180` and `-180` as the same meridian. */
function pointInRect(lon: number, lat: number, [minX, minY, maxX, maxY]: Rect): boolean {
  if (lat < minY || lat > maxY) return false;
  if (lon >= minX && lon <= maxX) return true;
  return (lon === 180 && minX === -180) || (lon === -180 && maxX === 180);
}

/** Liang-Barsky clip test for a non-wrapping segment against `rect`. */
function flatSegmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: Rect,
): boolean {
  if (pointInRect(x1, y1, rect) || pointInRect(x2, y2, rect)) return true;
  const [minX, minY, maxX, maxY] = rect;
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks: ReadonlyArray<readonly [number, number]> = [
    [-dx, x1 - minX],
    [dx, maxX - x1],
    [-dy, y1 - minY],
    [dy, maxY - y1],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

/** Whether a geographic segment `a -> b` (taking the short way across 180 deg) intersects `rect`. */
function segmentIntersectsRect(a: [number, number], b: [number, number], rect: Rect): boolean {
  const [ax, ay] = a;
  const [bx, by] = b;
  const diff = bx - ax;
  if (Math.abs(diff) <= 180) {
    return flatSegmentIntersectsRect(ax, ay, bx, by, rect);
  }
  // Short-way-round crossing of the antimeridian: split into two flat segments
  // meeting at the interpolated crossing latitude on +180 and -180.
  if (diff > 180) {
    const unwrappedBx = bx - 360;
    const t = (-180 - ax) / (unwrappedBx - ax);
    const crossY = ay + t * (by - ay);
    return (
      flatSegmentIntersectsRect(ax, ay, -180, crossY, rect) ||
      flatSegmentIntersectsRect(180, crossY, bx, by, rect)
    );
  }
  const unwrappedBx = bx + 360;
  const t = (180 - ax) / (unwrappedBx - ax);
  const crossY = ay + t * (by - ay);
  return (
    flatSegmentIntersectsRect(ax, ay, 180, crossY, rect) ||
    flatSegmentIntersectsRect(-180, crossY, bx, by, rect)
  );
}

/** Whether a polyline (array of positions) intersects any of `rects`. */
function lineIntersectsRects(coords: unknown, rects: readonly Rect[]): boolean {
  if (!Array.isArray(coords) || coords.length === 0) return false;
  let prev: [number, number] | null = null;
  for (const entry of coords) {
    const curr = readLonLat(entry);
    if (!curr) {
      prev = null;
      continue;
    }
    if (prev === null) {
      if (rects.some((rect) => pointInRect(curr[0], curr[1], rect))) return true;
    } else {
      const a = prev;
      if (rects.some((rect) => segmentIntersectsRect(a, curr, rect))) return true;
    }
    prev = curr;
  }
  return false;
}

/**
 * Ray-casting point-in-ring test for a polygon ring, unwrapping consecutive
 * vertices across the antimeridian so rings spanning 180 deg remain continuous.
 */
function unwrappedRingContains(ring: readonly [number, number][], px: number, py: number): boolean {
  if (ring.length < 3) return false;
  const unwrapped: Array<[number, number]> = [ring[0]];
  for (let i = 1; i < ring.length; i += 1) {
    const prevLon = unwrapped[i - 1][0];
    let lon = ring[i][0];
    while (lon - prevLon > 180) lon -= 360;
    while (lon - prevLon < -180) lon += 360;
    unwrapped.push([lon, ring[i][1]]);
  }
  const testX = (tx: number): boolean => {
    let inside = false;
    for (let i = 0, j = unwrapped.length - 1; i < unwrapped.length; j = i, i += 1) {
      const [xi, yi] = unwrapped[i];
      const [xj, yj] = unwrapped[j];
      if (yi > py !== yj > py) {
        const intersectX = ((xj - xi) * (py - yi)) / (yj - yi) + xi;
        if (tx < intersectX) inside = !inside;
      }
    }
    return inside;
  };
  return testX(px) || testX(px + 360) || testX(px - 360);
}

/** Whether a single polygon (array of rings: outer + optional holes) intersects any of `rects`. */
function polygonIntersectsRects(rings: unknown, rects: readonly Rect[]): boolean {
  if (!Array.isArray(rings) || rings.length === 0) return false;
  const parsedRings: Array<Array<[number, number]>> = [];
  for (const rawRing of rings) {
    if (!Array.isArray(rawRing)) continue;
    const pts: Array<[number, number]> = [];
    for (const entry of rawRing) {
      const pt = readLonLat(entry);
      if (pt) pts.push(pt);
    }
    if (pts.length > 0) parsedRings.push(pts);
  }
  if (parsedRings.length === 0) return false;

  // 1. If any boundary edge or vertex (outer ring or hole) intersects a rect,
  //    the polygon intersects that rect.
  for (const ring of parsedRings) {
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (rects.some((rect) => segmentIntersectsRect(a, b, rect))) return true;
    }
  }

  // 2. Otherwise each rect lies wholly inside one connected region of the plane
  //    relative to the polygon boundary, so testing its center distinguishes
  //    "rect inside filled polygon" from "rect in hole or outside".
  const [outer, ...holes] = parsedRings;
  for (const [minX, minY, maxX, maxY] of rects) {
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    if (
      unwrappedRingContains(outer, cx, cy) &&
      !holes.some((hole) => unwrappedRingContains(hole, cx, cy))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Exact intersection test between a validated GeoJSON `geometry` and a
 * normalized search extent `bounds` (including antimeridian-crossing extents).
 * Intended to run after a fast bounding-box rejection check so sparse
 * geometries such as `MultiPoint` or concave polygons do not falsely match
 * when their bounding box overlaps the viewport but their geometry does not.
 */
export function geometryIntersectsBounds(geometry: Geometry, bounds: GeocodeBbox): boolean {
  const rects = splitExtentRects(bounds);
  switch (geometry.type) {
    case "Point": {
      const pt = readLonLat(geometry.coordinates);
      return pt !== null && rects.some((rect) => pointInRect(pt[0], pt[1], rect));
    }
    case "MultiPoint":
      return (
        Array.isArray(geometry.coordinates) &&
        geometry.coordinates.some((entry) => {
          const pt = readLonLat(entry);
          return pt !== null && rects.some((rect) => pointInRect(pt[0], pt[1], rect));
        })
      );
    case "LineString":
      return lineIntersectsRects(geometry.coordinates, rects);
    case "MultiLineString":
      return (
        Array.isArray(geometry.coordinates) &&
        geometry.coordinates.some((line) => lineIntersectsRects(line, rects))
      );
    case "Polygon":
      return polygonIntersectsRects(geometry.coordinates, rects);
    case "MultiPolygon":
      return (
        Array.isArray(geometry.coordinates) &&
        geometry.coordinates.some((poly) => polygonIntersectsRects(poly, rects))
      );
    case "GeometryCollection":
      return (
        Array.isArray(geometry.geometries) &&
        geometry.geometries.some(
          (member) => isValidGeometryShape(member) && geometryIntersectsBounds(member, bounds),
        )
      );
    default:
      return false;
  }
}

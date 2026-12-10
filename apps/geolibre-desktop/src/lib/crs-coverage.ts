// Geometry for showing a CRS's area of use on a map.
//
// The registry gives the area as a box `[west, south, east, north]` in degrees,
// not an outline. The edges are drawn along meridians and parallels (densified),
// because a renderer bends a long edge along a great circle and a plain
// four-corner polygon would look like another shape. A box that crosses the
// antimeridian has west > east and is split in two at 180°.

import { wrapLongitude } from "@geolibre/core";
import type { Feature, MultiPolygon, Polygon } from "geojson";

/** `[west, south, east, north]` in degrees. */
export type CoverageBounds = readonly [number, number, number, number];

/** Maximum spacing between densified vertices, in degrees. */
export const COVERAGE_STEP_DEGREES = 2;

function span(from: number, to: number, step: number): number[] {
  if (!(step > 0)) throw new RangeError(`step must be positive, got ${step}`);
  const count = Math.max(1, Math.ceil(Math.abs(to - from) / step));
  // The last vertex is `to` itself: interpolating can land a hair off it.
  return Array.from({ length: count + 1 }, (_, i) =>
    i === count ? to : from + ((to - from) * i) / count,
  );
}

/** A closed ring for a non-crossing box, counter-clockwise. */
function boxRing(
  west: number,
  south: number,
  east: number,
  north: number,
  step: number,
): [number, number][] {
  const ring: [number, number][] = [];
  for (const lng of span(west, east, step)) ring.push([lng, south]); // south edge, eastward
  for (const lat of span(south, north, step).slice(1)) ring.push([east, lat]); // east edge, northward
  for (const lng of span(east, west, step).slice(1)) ring.push([lng, north]); // north edge, westward
  for (const lat of span(north, south, step).slice(1)) ring.push([west, lat]); // west edge, southward
  return ring;
}

/**
 * The area of use as a GeoJSON polygon whose edges follow meridians and parallels.
 *
 * @param bounds - `[west, south, east, north]` in degrees; west > east crosses the antimeridian.
 * @param step - Maximum spacing between vertices, in degrees.
 * @returns A `Polygon`, or a `MultiPolygon` split at 180° for a box that crosses it.
 */
export function coverageFeature(
  bounds: CoverageBounds,
  step: number = COVERAGE_STEP_DEGREES,
): Feature<Polygon | MultiPolygon> {
  const [west, south, east, north] = bounds;
  if (west <= east) {
    return {
      type: "Feature",
      properties: {},
      geometry: { type: "Polygon", coordinates: [boxRing(west, south, east, north, step)] },
    };
  }
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "MultiPolygon",
      coordinates: [
        [boxRing(west, south, 180, north, step)],
        [boxRing(-180, south, east, north, step)],
      ],
    },
  };
}

/**
 * The longitude width of a box in degrees, counting a box that crosses the
 * antimeridian the short way round.
 *
 * @param bounds - `[west, south, east, north]` in degrees.
 * @returns Width in degrees, 0..360.
 */
export function coverageWidth(bounds: CoverageBounds): number {
  const [west, , east] = bounds;
  return west <= east ? east - west : 360 - west + east;
}

/**
 * The box as a pair of corners a map can fit to. A box crossing the antimeridian
 * gets an east longitude above 180, which MapLibre accepts.
 *
 * @param bounds - `[west, south, east, north]` in degrees.
 * @returns `[[west, south], [east, north]]`.
 */
export function coverageFitBounds(bounds: CoverageBounds): [[number, number], [number, number]] {
  const [west, south, east, north] = bounds;
  return [
    [west, south],
    [west <= east ? east : east + 360, north],
  ];
}

/**
 * The centre of the box, on the antimeridian side when it crosses it.
 *
 * @param bounds - `[west, south, east, north]` in degrees.
 * @returns `[longitude, latitude]`, longitude wrapped into [-180, 180).
 */
export function coverageCenter(bounds: CoverageBounds): [number, number] {
  const [west, south, , north] = bounds;
  const lng = west + coverageWidth(bounds) / 2;
  return [wrapLongitude(lng), (south + north) / 2];
}

/** The latitude beyond which a GeoJSON source of the map clamps its geometry (the Web Mercator limit). */
const MAX_DRAWN_LATITUDE = 85.0511287798;

/**
 * Whether the box can be drawn on the globe. A box wholly beyond the Web
 * Mercator latitude limit (EPSG:3293, 88°S to 90°S) collapses to a line in the
 * map's GeoJSON source and draws nothing, so it is not offered a globe.
 *
 * @param bounds - `[west, south, east, north]` in degrees.
 * @returns False when the box lies wholly north of the limit or south of it.
 */
export function coverageIsDrawable(bounds: CoverageBounds): boolean {
  const [, south, , north] = bounds;
  return south < MAX_DRAWN_LATITUDE && north > -MAX_DRAWN_LATITUDE;
}

/**
 * Keep client-side buffers whole across the antimeridian.
 *
 * Local azimuthal buffering projects each feature onto an ellipsoidal
 * azimuthal plane centred on the midpoint of its coordinate extent, buffers it
 * there, and projects back with GeographicLib, which wraps every longitude into
 * ±180. Two things go wrong near the antimeridian (GeoLibre#3469):
 *
 * - A buffer that reaches across it comes back as one ring jumping from 179°
 *   to -179° and back, which renders as a band across the whole map.
 * - A feature already split at the antimeridian (Fiji, Russia, an Aleutian
 *   MultiPolygon) has a plain bounding box near 360° wide, so its "centre" lands
 *   on the far side of the planet and the projection distorts the buffer.
 *
 * {@link prepareAntimeridianInput} shifts such a feature onto one continuous
 * side before buffering, and {@link splitPolygonalAtAntimeridian} makes the
 * returned rings continuous again, closes a ring that went round a pole through
 * that pole, and cuts the result at ±180 into the parts RFC 7946 asks for.
 */

import intersect from "@turf/intersect";
import { featureCollection, polygon as turfPolygon } from "@turf/helpers";
import type { Feature, Geometry, MultiPolygon, Polygon, Position } from "geojson";
import {
  partLongitudeIntervals,
  shortestLongitudeExtent,
  splitPolygonalAtAntimeridian as coreSplitPolygonalAtAntimeridian,
  unwrapPolygonal,
} from "@geolibre/core/worker-safe";

export { unwrapPolygonal };

/**
 * Map every position of a coordinate array through `fn`, keeping its shape.
 *
 * @param coordinates - Any GeoJSON coordinate array.
 * @param fn - Rewrites one position.
 */
function mapPositions<T>(coordinates: T, fn: (position: Position) => Position): T {
  if (!Array.isArray(coordinates)) return coordinates;
  if (typeof coordinates[0] === "number") return fn(coordinates as Position) as T;
  return coordinates.map((member) => mapPositions(member, fn)) as T;
}

/**
 * Rewrite every position of a geometry, descending into collections.
 *
 * @param geometry - The geometry to rewrite.
 * @param fn - Rewrites one position.
 */
function mapGeometry(geometry: Geometry, fn: (position: Position) => Position): Geometry {
  if (geometry.type === "GeometryCollection") {
    return { ...geometry, geometries: geometry.geometries.map((g) => mapGeometry(g, fn)) };
  }
  return { ...geometry, coordinates: mapPositions(geometry.coordinates, fn) } as Geometry;
}

/**
 * Shift the parts of a feature that sit just east of the antimeridian a full
 * turn east, so a feature split there (`[177, 180]` and `[-180, -178]`) becomes
 * one continuous shape (`[177, 182]`) whose bounding-box centre is where the
 * feature really is.
 *
 * @param feature - The feature about to be buffered.
 * @returns The feature to buffer (the input itself when nothing needed moving)
 *   and the longitude of its centre, which may exceed 180 once shifted.
 */
export function prepareAntimeridianInput(feature: Feature): {
  feature: Feature;
  referenceLon: number;
} {
  if (!feature.geometry) return { feature, referenceLon: 0 };
  const extent = shortestLongitudeExtent(partLongitudeIntervals(feature.geometry));
  if (!extent) return { feature, referenceLon: 0 };
  const referenceLon = (extent[0] + extent[1]) / 2;
  if (extent[1] <= 180) return { feature, referenceLon };
  const west = extent[0];
  const geometry = mapGeometry(feature.geometry, (position) =>
    position[0] < west ? [position[0] + 360, ...position.slice(1)] : position,
  );
  // Drop any stored `bbox` because the source's box describes the unshifted
  // coordinates rather than the shifted geometry returned here.
  const shifted: Feature = { ...feature, geometry };
  delete shifted.bbox;
  delete geometry.bbox;
  return { feature: shifted, referenceLon };
}

function turfIntersectPolygons(
  subject: Position[][],
  clipBox: Position[][],
): Polygon | MultiPolygon | null | undefined {
  return intersect(featureCollection([turfPolygon(subject), turfPolygon(clipBox)]))?.geometry;
}

/**
 * Cut a polygonal geometry whose rings run past ±180 (or jump across it) into
 * parts that each stay within ±180, the RFC 7946 form every renderer and tool
 * draws correctly. Geometry that already stays within ±180 without a jump is
 * returned unchanged.
 *
 * @param geometry - A buffer result, wrapped or unwrapped.
 * @param referenceLon - Longitude the buffered feature sits near; it decides
 *   which side a wrapped ring is unwrapped onto.
 */
export function splitPolygonalAtAntimeridian(
  geometry: Polygon | MultiPolygon,
  referenceLon: number,
): Polygon | MultiPolygon {
  return coreSplitPolygonalAtAntimeridian(geometry, referenceLon, turfIntersectPolygons);
}

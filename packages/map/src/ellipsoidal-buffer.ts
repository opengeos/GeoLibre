/// <reference path="./turf-jsts.d.ts" />
/**
 * Ellipsoidal geometry buffering backed by `@geolibre/core/geodesic` and JSTS.
 *
 * Points use GeographicLib's direct geodesic problem directly; lines, polygons,
 * and multi-part geometries project onto a local ellipsoidal Azimuthal
 * Equidistant plane centred on the feature, run JSTS's planar `BufferOp` in
 * metres, and project back.
 */
import jsts from "@turf/jsts";
import { projectBufferGeometry, type ProjectBufferOptions } from "@geolibre/core/geodesic";
import type { Geometry, MultiPolygon, Polygon } from "geojson";

const { BufferOp, GeoJSONReader, GeoJSONWriter } = jsts;
const reader = new GeoJSONReader();
const writer = new GeoJSONWriter();

function jstsPlanarBuffer(
  projected: Geometry,
  distanceMeters: number,
  steps: number,
): Geometry | null {
  const geom = reader.read(projected);
  const buffered = BufferOp.bufferOp(geom, distanceMeters, steps);
  return writer.write(buffered);
}

/**
 * Buffer `geometry` by `distanceMeters` on `ellipsoid` (defaulting to the
 * active celestial body), returning the raw unsplit polygonal geometry so
 * callers (such as two-sided buffers or antimeridian splitters) can unwrap and
 * combine rings before splitting at ±180°. Positive distances grow; negative
 * distances erode polygons; returns `null` when nothing remains or input
 * coordinates are invalid.
 */
export function bufferGeometryEllipsoidalRaw(
  geometry: Geometry,
  distanceMeters: number,
  options?: ProjectBufferOptions,
): Polygon | MultiPolygon | null {
  return projectBufferGeometry(geometry, distanceMeters, jstsPlanarBuffer, options);
}

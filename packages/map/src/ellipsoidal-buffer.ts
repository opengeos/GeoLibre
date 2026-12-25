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
import type { Ellipsoid } from "@geolibre/core";
import { contiguousCenterLongitude, splitPolygonalAtAntimeridian } from "@geolibre/core";
import { projectBufferGeometry, type ProjectBufferOptions } from "@geolibre/core/geodesic";
import { featureCollection, polygon as turfPolygon } from "@turf/helpers";
import intersect from "@turf/intersect";
import type { Geometry, MultiPolygon, Polygon, Position } from "geojson";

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

function turfIntersectPolygons(
  subject: Position[][],
  clipBox: Position[][],
): Polygon | MultiPolygon | null | undefined {
  return intersect(featureCollection([turfPolygon(subject), turfPolygon(clipBox)]))?.geometry;
}

/**
 * Buffer `geometry` by `distanceMeters` on `ellipsoid` (defaulting to the
 * active celestial body), splitting rings that cross ±180° into RFC 7946 parts
 * while leaving non-crossing outputs unchanged. Shared by derived geometry
 * symbology and plugins.
 */
export function bufferGeometryEllipsoidal(
  geometry: Geometry,
  distanceMeters: number,
  options?: { steps?: number; ellipsoid?: Ellipsoid },
): Polygon | MultiPolygon | null {
  const raw = bufferGeometryEllipsoidalRaw(geometry, distanceMeters, options);
  if (!raw) return null;
  const referenceLon = contiguousCenterLongitude(geometry) ?? 0;
  const split = splitPolygonalAtAntimeridian(raw, referenceLon, turfIntersectPolygons);
  if (split.type === "MultiPolygon" && split.coordinates.length === 0) return null;
  return split;
}

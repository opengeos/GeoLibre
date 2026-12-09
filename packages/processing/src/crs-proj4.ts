/**
 * Client-side CRS resolution and GeoJSON coordinate reprojection backed by the
 * shared `@geolibre/map/epsg-proj4` resolver.
 */

import { resolveCrsDefinition, type ResolvedCrs } from "@geolibre/map/epsg-proj4";
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";

export { resolveCrsDefinition, type ResolvedCrs };

function transformPosition(
  pos: Position,
  forward: (coord: [number, number]) => [number, number],
): Position {
  const x = pos[0];
  const y = pos[1];
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Cannot reproject non-finite coordinate [${x}, ${y}].`);
  }
  const [lon, lat] = forward([x, y]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    throw new Error(`Reprojection produced non-finite coordinate from [${x}, ${y}].`);
  }
  return pos.length > 2 ? [lon, lat, ...pos.slice(2)] : [lon, lat];
}

function transformGeometry(
  geometry: Geometry,
  forward: (coord: [number, number]) => [number, number],
): Geometry {
  switch (geometry.type) {
    case "Point":
      return {
        type: "Point",
        coordinates: transformPosition(geometry.coordinates, forward),
      };
    case "MultiPoint":
      return {
        type: "MultiPoint",
        coordinates: geometry.coordinates.map((p) => transformPosition(p, forward)),
      };
    case "LineString":
      return {
        type: "LineString",
        coordinates: geometry.coordinates.map((p) => transformPosition(p, forward)),
      };
    case "MultiLineString":
      return {
        type: "MultiLineString",
        coordinates: geometry.coordinates.map((line) =>
          line.map((p) => transformPosition(p, forward)),
        ),
      };
    case "Polygon":
      return {
        type: "Polygon",
        coordinates: geometry.coordinates.map((ring) =>
          ring.map((p) => transformPosition(p, forward)),
        ),
      };
    case "MultiPolygon":
      return {
        type: "MultiPolygon",
        coordinates: geometry.coordinates.map((poly) =>
          poly.map((ring) => ring.map((p) => transformPosition(p, forward))),
        ),
      };
    case "GeometryCollection":
      return {
        type: "GeometryCollection",
        geometries: geometry.geometries.map((g) => transformGeometry(g, forward)),
      };
  }
}

/**
 * Reinterpret a FeatureCollection's coordinates in `sourceCrs` and transform
 * them to WGS84 (`EPSG:4326`), preserving feature properties and Z/M values.
 */
export async function reprojectFeatureCollectionToWgs84(
  fc: FeatureCollection,
  sourceCrs: string,
): Promise<FeatureCollection> {
  const resolved = await resolveCrsDefinition(sourceCrs);
  if (!resolved) {
    throw new Error(
      `Unsupported or unknown CRS "${sourceCrs}". Use an EPSG code (e.g. EPSG:3857, EPSG:32617) or PROJ string.`,
    );
  }
  const converter =
    resolved.definition === "EPSG:4326"
      ? (coord: [number, number]): [number, number] => [coord[0], coord[1]]
      : resolved.proj4(resolved.definition, "EPSG:4326").forward;

  // GeoJSON always stores coordinates in traditional GIS axis order [x, y]
  // (matching pyproj's `always_xy=True` in the Python sidecar), so `definition`
  // has `+axis` normalized to east-first.
  const features: Feature[] = fc.features.map((feature) => {
    const { bbox: _dropBbox, ...rest } = feature;
    return {
      ...rest,
      geometry: feature.geometry
        ? transformGeometry(feature.geometry, converter)
        : feature.geometry,
    };
  });
  return { type: "FeatureCollection", features };
}

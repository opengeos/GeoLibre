/**
 * Reprojecting CityJSON footprints to longitude/latitude, through the bundled
 * EPSG tables. Heights are kept as the file holds them.
 */
import { resolveEpsgProjection } from "@geolibre/map/epsg-proj4";
import type { FeatureCollection, Geometry, Position } from "geojson";

/**
 * The horizontal part of the compound and 3D systems city models commonly name,
 * which the EPSG tables don't resolve. Each pair follows the EPSG registry
 * (https://epsg.org): the compound system's horizontal component, or the 2D
 * form of a 3D geographic system.
 */
const HORIZONTAL_CODES: Record<number, number> = {
  4979: 4326,
  5498: 4269,
  5554: 25831,
  5555: 25832,
  5556: 25833,
  6697: 6668,
  7405: 27700,
  7415: 28992,
  7416: 25832,
  7417: 25833,
  9518: 4326,
};

/**
 * The horizontal EPSG code of a CRS name: `EPSG:n`, a bare number, an OGC URL or
 * a URN (a compound URN is read by its first part).
 *
 * @param name - The CRS name.
 * @returns The code, or null when the name holds none.
 */
export function cityJsonEpsgCode(name: string): number | null {
  const first = name.trim().replace(/^urn:ogc:def:crs,crs:([^,]+).*$/i, "urn:ogc:def:crs:$1");
  // OGC's name for longitude/latitude on WGS 84.
  if (
    /^(?:urn:ogc:def:crs:OGC:[^:]*:|https?:\/\/www\.opengis\.net\/def\/crs\/OGC\/[^/]+\/)CRS84$/i.test(
      first,
    )
  )
    return 4326;
  const match =
    /^(?:EPSG:{1,2})?(\d+)$/i.exec(first) ??
    /^urn:(?:x-)?ogc:def:crs:EPSG:(?:[^:]*:)?(\d+)$/i.exec(first) ??
    /^https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/[^/]+\/(\d+)$/i.exec(first);
  if (!match) return null;
  const code = Number(match[1]);
  return HORIZONTAL_CODES[code] ?? code;
}

/**
 * A converter from a CRS to longitude/latitude. CityJSON coordinates are always
 * X east, Y north.
 *
 * @param code - The horizontal EPSG code.
 * @returns The converter, or null when the tables don't know the code.
 */
export async function cityJsonConverter(
  code: number,
): Promise<((position: Position) => Position) | null> {
  if (code === 4326) return (position) => position;
  const projection = await resolveEpsgProjection(code);
  if (!projection) return null;
  const converter = projection.proj4(projection.definition, "EPSG:4326");
  const { x: scaleX, y: scaleY } = projection.conversionFactors;
  return ([x, y, ...rest]) => [
    ...(converter.forward([x * scaleX, y * scaleY]) as number[]).slice(0, 2),
    ...rest,
  ];
}

/**
 * Convert every position of a collection.
 *
 * @param collection - The features.
 * @param convert - The position converter.
 * @returns A converted copy.
 */
export function convertCollection<G extends Geometry | null>(
  collection: FeatureCollection<G>,
  convert: (position: Position) => Position,
): FeatureCollection<G> {
  const visit = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return typeof value[0] === "number" ? convert(value as Position) : value.map(visit);
  };
  const convertGeometry = (geometry: Geometry): Geometry =>
    geometry.type === "GeometryCollection"
      ? { ...geometry, geometries: geometry.geometries.map(convertGeometry) }
      : ({ ...geometry, coordinates: visit(geometry.coordinates) } as Geometry);
  return {
    ...collection,
    features: collection.features.map((feature) =>
      feature.geometry ? { ...feature, geometry: convertGeometry(feature.geometry) as G } : feature,
    ),
  };
}

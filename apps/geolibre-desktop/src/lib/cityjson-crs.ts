/**
 * Reprojecting CityJSON footprints to longitude/latitude, through the bundled
 * EPSG tables. Heights are kept as the file holds them.
 */
import { resolveEpsgProjection } from "@geolibre/map/epsg-proj4";
import type { FeatureCollection, Geometry, Position } from "geojson";

/**
 * The horizontal part of the compound and 3D systems city models commonly name.
 * The EPSG tables resolve them without the horizontal system's datum shift, which
 * can put data about a hundred metres off. A compound code missing here keeps
 * that offset; the horizontal code can be given instead. Each pair follows the
 * EPSG registry (https://epsg.org): the compound system's horizontal component,
 * or the 2D form of a 3D geographic system.
 */
const HORIZONTAL_CODES: Record<number, number> = {
  4979: 4326,
  5498: 4269,
  5554: 25831,
  5555: 25832,
  5556: 25833,
  6190: 31370,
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
 * @returns The converter, or null when the tables don't know the code or it is
 *   geocentric.
 */
export async function cityJsonConverter(
  code: number,
): Promise<((position: Position) => Position) | null> {
  if (code === 4326) return (position) => position;
  const projection = await resolveEpsgProjection(code);
  // Geocentric coordinates aren't a map position and a height.
  if (!projection || /\+proj=geocent\b/.test(projection.definition)) return null;
  const converter = projection.proj4(projection.definition, "EPSG:4326");
  const { x: scaleX, y: scaleY } = projection.conversionFactors;
  return ([x, y, ...rest]) => [
    ...(converter.forward([x * scaleX, y * scaleY]) as number[]).slice(0, 2),
    ...rest,
  ];
}

/**
 * Convert every position of a collection. A geometry with a position that doesn't
 * convert to finite numbers is dropped.
 *
 * @param collection - The features.
 * @param convert - The position converter.
 * @returns A converted copy.
 */
export function convertCollection<G extends Geometry | null>(
  collection: FeatureCollection<G>,
  convert: (position: Position) => Position,
): FeatureCollection<G> {
  let finite = true;
  const visit = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    if (typeof value[0] !== "number") return value.map(visit);
    const position = convert(value as Position);
    finite &&= position.every((item) => Number.isFinite(item));
    return position;
  };
  const convertGeometry = (geometry: Geometry): Geometry =>
    geometry.type === "GeometryCollection"
      ? { ...geometry, geometries: geometry.geometries.map(convertGeometry) }
      : ({ ...geometry, coordinates: visit(geometry.coordinates) } as Geometry);
  return {
    ...collection,
    features: collection.features.map((feature) => {
      if (!feature.geometry) return feature;
      finite = true;
      const geometry = convertGeometry(feature.geometry);
      return { ...feature, geometry: (finite ? geometry : null) as G };
    }),
  };
}

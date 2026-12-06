/**
 * The coordinate system of a CityGML model, made to match what the rest of the
 * city model pipeline expects: X east, Y north.
 */
import { resolveEpsgProjection } from "@geolibre/map/epsg-proj4";
import type { CityJsonModel, CityPoint } from "./cityjson";
import { cityJsonEpsgCode } from "./cityjson-crs";

/**
 * Put a model's coordinates in longitude-first order. GML 3 names of geographic
 * systems (URN and URL forms) are latitude first; projected coordinates are
 * read as written, X east, which is how city models are published.
 *
 * @param model - The model as read, in the file's axis order.
 * @returns The model, with X and Y swapped when the file is latitude first.
 */
export async function orientCityGml(model: CityJsonModel): Promise<CityJsonModel> {
  const name = model.referenceSystem;
  if (!name || !/^(urn:|https?:)/i.test(name) || /CRS:?84h?$/i.test(name)) return model;
  const code = cityJsonEpsgCode(name);
  if (code === null) return model;
  if (code !== 4326 && !(await resolveEpsgProjection(code))?.geographic) return model;
  const swap = ([x, y, z]: CityPoint): CityPoint => [y, x, z];
  let geographic = true;
  const line = (points: CityPoint[]) => {
    const out = points.map(swap);
    geographic &&= out.every(([x, y]) => Math.abs(x) <= 180 && Math.abs(y) <= 90);
    return out;
  };
  const objects = model.objects.map((object) => ({
    ...object,
    geometries: object.geometries.map((geometry) => ({
      ...geometry,
      faces: geometry.faces.map((face) => ({ ...face, rings: face.rings.map(line) })),
      lines: geometry.lines.map(line),
      points: line(geometry.points),
    })),
  }));
  return { ...model, objects, coordinatesLookGeographic: geographic };
}

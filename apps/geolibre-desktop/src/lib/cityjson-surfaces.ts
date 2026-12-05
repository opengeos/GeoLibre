/**
 * A CityJSON model as 3D surfaces: each object's faces, from its highest level
 * of detail, grouped by what they are, in the model's X/Y with Z measured from
 * the lowest point of the whole model, so the scene stands on the map keeping
 * every height difference in it. The absolute heights stay in `z_min` and
 * `z_max`.
 */
import type { Feature, FeatureCollection, MultiPolygon, Position } from "geojson";
import type { CityFace, CityJsonModel, CityObject } from "./cityjson";
import {
  cityJsonHeights,
  cityProperties,
  inSlices,
  lodRank,
  type SliceOptions,
} from "./cityjson-layers";

/** The surface groups, in the order their layers are added. */
export const CITY_SURFACE_KINDS = [
  "terrain",
  "water",
  "vegetation",
  "transport",
  "bridge",
  "tunnel",
  "furniture",
  "installation",
  "ground",
  "wall",
  "roof",
  "opening",
  "other",
] as const;

export type CitySurfaceKind = (typeof CITY_SURFACE_KINDS)[number];

export type CitySurfaces = Record<CitySurfaceKind, FeatureCollection<MultiPolygon>>;

const KIND_BY_SEMANTIC: Record<string, CitySurfaceKind> = {
  GroundSurface: "ground",
  WallSurface: "wall",
  RoofSurface: "roof",
  Window: "opening",
  Door: "opening",
};

/** Object types drawn as one group, whatever their surfaces say. */
const KIND_BY_TYPE: Record<string, CitySurfaceKind> = {
  TINRelief: "terrain",
  WaterBody: "water",
  SolitaryVegetationObject: "vegetation",
  PlantCover: "vegetation",
  Road: "transport",
  Railway: "transport",
  TransportSquare: "transport",
  Waterway: "transport",
  Bridge: "bridge",
  BridgePart: "bridge",
  BridgeInstallation: "bridge",
  BridgeConstructiveElement: "bridge",
  BridgeRoom: "bridge",
  BridgeFurniture: "bridge",
  Tunnel: "tunnel",
  TunnelPart: "tunnel",
  TunnelInstallation: "tunnel",
  TunnelConstructiveElement: "tunnel",
  TunnelHollowSpace: "tunnel",
  TunnelFurniture: "tunnel",
  CityFurniture: "furniture",
  BuildingInstallation: "installation",
};

function surfaceKind(type: string, semantic: string | null): CitySurfaceKind {
  if (Object.hasOwn(KIND_BY_TYPE, type)) return KIND_BY_TYPE[type];
  return semantic && Object.hasOwn(KIND_BY_SEMANTIC, semantic)
    ? KIND_BY_SEMANTIC[semantic]
    : "other";
}

/** The faces of an object's highest level of detail, and that level as written. */
function detailedFaces(object: CityObject): { lod: string | null; faces: CityFace[] } | null {
  const drawn = object.geometries.filter((geometry) => geometry.faces.length > 0);
  if (drawn.length === 0) return null;
  const rank = drawn.reduce((best, item) => Math.max(best, lodRank(item.lod)), -Infinity);
  const highest = drawn.filter((item) => lodRank(item.lod) === rank);
  return { lod: highest[0].lod, faces: highest.flatMap((item) => item.faces) };
}

/**
 * {@link cityJsonSurfaces} for the UI thread, built in slices (see {@link inSlices}).
 *
 * @param model - The parsed model.
 * @param options - Cancellation, progress and slice length.
 * @returns The features of each surface group.
 */
export async function cityJsonSurfacesInSlices(
  model: CityJsonModel,
  options: SliceOptions = {},
): Promise<CitySurfaces> {
  const builder = surfaceBuilder(model);
  await inSlices(model.objects, builder.add, options);
  return builder.result();
}

/**
 * Build the 3D surface features of a city model, in the model's coordinates:
 * one feature per object and surface group.
 *
 * @param model - The parsed model.
 * @returns The features of each surface group.
 */
export function cityJsonSurfaces(model: CityJsonModel): CitySurfaces {
  const builder = surfaceBuilder(model);
  for (const object of model.objects) builder.add(object);
  return builder.result();
}

/** Collects the surface features of a model, one object at a time. */
function surfaceBuilder(model: CityJsonModel) {
  const { ranges, grounds, standsInParts } = cityJsonHeights(model);
  // The one height subtracted from every point.
  let datum = Infinity;
  for (const [low] of ranges.values()) datum = Math.min(datum, low);
  const features = Object.fromEntries(
    CITY_SURFACE_KINDS.map((kind) => [kind, [] as Feature<MultiPolygon>[]]),
  ) as Record<CitySurfaceKind, Feature<MultiPolygon>[]>;
  const add = (object: CityObject) => {
    const detail = detailedFaces(object);
    if (!detail) return;
    // A flat outline of an object whose volume is in its parts would only
    // cover their ground.
    const rank = lodRank(detail.lod);
    if (standsInParts.has(object.id) && rank >= 0 && rank < 1) return;
    const range = ranges.get(object.id)!;
    const ground = grounds.get(object.id)!;
    const polygons: Partial<Record<CitySurfaceKind, Position[][][]>> = {};
    for (const face of detail.faces) {
      const rings: Position[][] = face.rings.map((ring) =>
        [...ring, ring[0]].map(([x, y, z]) => [x, y, z - datum]),
      );
      (polygons[surfaceKind(object.type, face.semantic)] ??= []).push(rings);
    }
    for (const kind of CITY_SURFACE_KINDS) {
      const coordinates = polygons[kind];
      if (!coordinates) continue;
      features[kind].push({
        type: "Feature",
        geometry: { type: "MultiPolygon", coordinates },
        properties: cityProperties(object.attributes, {
          id: object.id,
          type: object.type,
          parent: object.parents.join(", ") || null,
          lod: detail.lod,
          surface: kind,
          z_min: range[0],
          z_max: range[1],
          height: range[1] - range[0],
          base_height: range[0] - ground,
          roof_height: range[1] - ground,
        }),
      });
    }
  };
  const result = () =>
    Object.fromEntries(
      CITY_SURFACE_KINDS.map((kind) => [
        kind,
        { type: "FeatureCollection", features: features[kind] },
      ]),
    ) as CitySurfaces;
  return { add, result };
}

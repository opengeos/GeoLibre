/**
 * A CityJSON model as 3D surfaces: each object's faces, from one level of
 * detail (by default its highest), grouped by what they are, in the model's X/Y with Z measured from
 * the lowest point of the whole model, so the scene stands on the map keeping
 * every height difference in it. The absolute heights stay in `z_min` and
 * `z_max`.
 */
import earcut from "earcut";
import type {
  Feature,
  FeatureCollection,
  MultiLineString,
  MultiPoint,
  MultiPolygon,
  Position,
} from "geojson";
import type {
  CityColor,
  CityFace,
  CityGeometry,
  CityJsonModel,
  CityObject,
  CityUv,
} from "./cityjson";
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

export type CitySurfaces = Record<CitySurfaceKind, FeatureCollection<CityMultiPolygon>>;

const KIND_BY_SEMANTIC: Record<string, CitySurfaceKind> = {
  GroundSurface: "ground",
  WallSurface: "wall",
  RoofSurface: "roof",
  Window: "opening",
  Door: "opening",
  WindowSurface: "opening",
  DoorSurface: "opening",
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
  // CityGML's own names.
  Track: "transport",
  Square: "transport",
  TrafficSpace: "transport",
  AuxiliaryTrafficSpace: "transport",
  Section: "transport",
  Intersection: "transport",
  TrafficArea: "transport",
  AuxiliaryTrafficArea: "transport",
  BridgeConstructionElement: "bridge",
  IntBuildingInstallation: "installation",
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

/** The texture of a face, ready to be drawn. */
export interface CityDrawnTexture {
  /** The image's place in the model's `textures`. */
  image: number;
  /** One coordinate per point of the rings, left open, ring after ring. */
  uv: CityUv[];
  /** Places in `uv`, three per triangle. */
  triangles: number[];
}

/**
 * A surface group's faces. `faceColors` and `faceTextures`, one per polygon,
 * hold the file's own looks; they are not properties, so they stay out of
 * tables and popups.
 */
export type CityMultiPolygon = MultiPolygon & {
  faceColors?: (CityColor | null)[];
  faceTextures?: (CityDrawnTexture | null)[];
};

/**
 * A face's triangles, as places in its points taken ring after ring, found on
 * the axis plane the face lies most along. The points are the model's own, so
 * a small model keeps the precision a projected one would lose.
 */
function triangulate(rings: CityFace["rings"]): number[] {
  const normal = [0, 0, 0];
  const outer = rings[0];
  outer.forEach((a, index) => {
    const b = outer[(index + 1) % outer.length];
    normal[0] += (a[1] - b[1]) * (a[2] + b[2]);
    normal[1] += (a[2] - b[2]) * (a[0] + b[0]);
    normal[2] += (a[0] - b[0]) * (a[1] + b[1]);
  });
  const size = normal.map(Math.abs);
  const drop = size.indexOf(Math.max(...size));
  const [u, v] = [0, 1, 2].filter((axis) => axis !== drop);
  // Measured from a point of the face, so large coordinates keep their detail.
  const flat = rings.flat().flatMap((point) => [point[u] - outer[0][u], point[v] - outer[0][v]]);
  const holes: number[] = [];
  let at = 0;
  for (const ring of rings.slice(0, -1)) holes.push((at += ring.length));
  return earcut(flat, holes.length ? holes : undefined, 2);
}

/** A face's texture with its triangles; null without a texture, or when it has no area. */
function drawnTexture({
  rings,
  texture,
}: Pick<CityFace, "rings" | "texture">): CityDrawnTexture | null {
  if (!texture) return null;
  const triangles = triangulate(rings);
  return triangles.length ? { image: texture.index, uv: texture.uv.flat(), triangles } : null;
}

/** Whether any face of a model has a material color. */
export function cityJsonHasMaterials(model: CityJsonModel): boolean {
  return model.objects.some((object) =>
    object.geometries.some((geometry) =>
      geometry.faces.some((face) => face.color || face.looks?.some((look) => look.color)),
    ),
  );
}

/** The levels among some geometries, as written, by rank. */
function levelsOf(geometries: readonly CityGeometry[]): Map<number, string> {
  const levels = new Map<number, string>();
  for (const geometry of geometries) {
    const rank = lodRank(geometry.lod);
    if (rank >= 0) levels.set(rank, geometry.lod!);
  }
  return levels;
}

/**
 * The levels of detail to choose from, as written, lowest first: those of the
 * faces, and those of an object's lines and points when it has more than one,
 * since a single one is drawn whatever the choice.
 */
export function cityJsonLods(model: CityJsonModel): string[] {
  const byRank = new Map<number, string>();
  for (const object of model.objects) {
    const faces = levelsOf(object.geometries.filter((item) => item.faces.length > 0));
    const wires = levelsOf(
      object.geometries.filter((item) => item.lines.length + item.points.length > 0),
    );
    for (const levels of wires.size > 1 ? [faces, wires] : [faces]) {
      for (const [rank, lod] of levels) byRank.set(rank, lod);
    }
  }
  return [...byRank].sort(([a], [b]) => a - b).map(([, lod]) => lod);
}

/**
 * The geometries of one level of detail among `drawn`, and that level as
 * written: the highest not above `target`, or the lowest when all are above it,
 * so no object disappears for lacking a level.
 */
function atLevel(
  drawn: readonly CityGeometry[],
  target: number,
): { lod: string | null; geometries: CityGeometry[] } | null {
  if (drawn.length === 0) return null;
  const known = drawn.map((item) => lodRank(item.lod)).filter((rank) => rank >= 0);
  const below = known.filter((rank) => rank <= target);
  const pick = (ranks: number[], best: (a: number, b: number) => number) =>
    ranks.reduce((a, b) => best(a, b));
  const rank = below.length ? pick(below, Math.max) : known.length ? pick(known, Math.min) : -1;
  const geometries = drawn.filter((item) => lodRank(item.lod) === rank);
  return { lod: geometries[0].lod, geometries };
}

/** The faces of one level of detail of an object. */
function detailedFaces(object: CityObject, target: number) {
  const level = atLevel(
    object.geometries.filter((geometry) => geometry.faces.length > 0),
    target,
  );
  return level && { lod: level.lod, faces: level.geometries.flatMap((item) => item.faces) };
}

/** The properties of an object's drawn feature. */
function drawnProperties(
  object: CityObject,
  lod: string | null,
  surface: string,
  range: [number, number],
  ground: number,
) {
  return cityProperties(object.attributes, {
    id: object.id,
    type: object.type,
    parent: object.parents.join(", ") || null,
    lod,
    surface,
    z_min: range[0],
    z_max: range[1],
    height: range[1] - range[0],
    base_height: range[0] - ground,
    roof_height: range[1] - ground,
  });
}

export interface CityWires {
  lines: FeatureCollection<MultiLineString>;
  points: FeatureCollection<MultiPoint>;
}

/**
 * Build the line and point features of a city model, one per object, placed in
 * height like {@link cityJsonSurfaces}.
 *
 * @param model - The parsed model.
 * @param lod - The level of detail to draw; each object's highest when omitted.
 * @returns The line and point features.
 */
export function cityJsonWires(model: CityJsonModel, lod?: string): CityWires {
  // Most models have neither: spare them a second pass over every height.
  const wired = model.objects.some((object) =>
    object.geometries.some((item) => item.lines.length + item.points.length > 0),
  );
  if (!wired) {
    return {
      lines: { type: "FeatureCollection", features: [] },
      points: { type: "FeatureCollection", features: [] },
    };
  }
  const target = lod ? lodRank(lod) : Infinity;
  // Heights are drawn from the model's lowest point, so nothing is underground.
  const { ranges, lowest: datum, grounds } = cityJsonHeights(model);
  const place = ([x, y, z]: Position): Position => [x, y, z - datum];
  const lines: Feature<MultiLineString>[] = [];
  const points: Feature<MultiPoint>[] = [];
  for (const object of model.objects) {
    const level = atLevel(
      object.geometries.filter((item) => item.lines.length + item.points.length > 0),
      target,
    );
    if (!level) continue;
    const properties = (surface: string) =>
      drawnProperties(object, level.lod, surface, ranges.get(object.id)!, grounds.get(object.id)!);
    const paths = level.geometries.flatMap((item) => item.lines);
    if (paths.length) {
      lines.push({
        type: "Feature",
        geometry: { type: "MultiLineString", coordinates: paths.map((line) => line.map(place)) },
        properties: properties("lines"),
      });
    }
    const dots = level.geometries.flatMap((item) => item.points);
    if (dots.length) {
      points.push({
        type: "Feature",
        geometry: { type: "MultiPoint", coordinates: dots.map(place) },
        properties: properties("points"),
      });
    }
  }
  return {
    lines: { type: "FeatureCollection", features: lines },
    points: { type: "FeatureCollection", features: points },
  };
}

/**
 * {@link cityJsonSurfaces} for the UI thread, built in slices (see {@link inSlices}).
 *
 * @param model - The parsed model.
 * @param options - The level of detail, cancellation, progress and slice length.
 * @returns The features of each surface group.
 */
export async function cityJsonSurfacesInSlices(
  model: CityJsonModel,
  {
    lod,
    materials,
    images,
    theme,
    ...options
  }: SliceOptions & {
    lod?: string;
    materials?: boolean;
    images?: ReadonlySet<number>;
    theme?: string;
  } = {},
): Promise<CitySurfaces> {
  const builder = surfaceBuilder(model, lod, materials, images, theme);
  await inSlices(model.objects, builder.add, options);
  return builder.result();
}

/**
 * Build the 3D surface features of a city model, in the model's coordinates:
 * one feature per object and surface group.
 *
 * @param model - The parsed model.
 * @param lod - The level of detail to draw, as written; each object's highest
 *   when omitted.
 * @param materials - Whether to keep the faces' material colors.
 * @param images - The textures whose images are at hand; their faces keep them.
 * @param theme - One of the model's `themes` to draw the faces under; their default look when omitted.
 * @returns The features of each surface group.
 */
export function cityJsonSurfaces(
  model: CityJsonModel,
  lod?: string,
  materials?: boolean,
  images?: ReadonlySet<number>,
  theme?: string,
): CitySurfaces {
  const builder = surfaceBuilder(model, lod, materials, images, theme);
  for (const object of model.objects) builder.add(object);
  return builder.result();
}

/** Collects the surface features of a model, one object at a time. */
function surfaceBuilder(
  model: CityJsonModel,
  lod?: string,
  materials = true,
  images: ReadonlySet<number> = new Set(),
  theme?: string,
) {
  // A theme the model doesn't list draws the default look.
  const themed = theme === undefined ? -1 : (model.themes?.indexOf(theme) ?? -1);
  const target = lod ? lodRank(lod) : Infinity;
  const { ranges, lowest: datum, grounds, standsInParts } = cityJsonHeights(model);
  const features = Object.fromEntries(
    CITY_SURFACE_KINDS.map((kind) => [kind, [] as Feature<MultiPolygon>[]]),
  ) as Record<CitySurfaceKind, Feature<MultiPolygon>[]>;
  const add = (object: CityObject) => {
    const detail = detailedFaces(object, target);
    if (!detail) return;
    // A flat outline of an object whose volume is in its parts would only
    // cover their ground.
    const rank = lodRank(detail.lod);
    if (standsInParts.has(object.id) && rank >= 0 && rank < 1) return;
    const range = ranges.get(object.id)!;
    const ground = grounds.get(object.id)!;
    const polygons: Partial<Record<CitySurfaceKind, Position[][][]>> = {};
    const colors: Partial<Record<CitySurfaceKind, (CityColor | null)[]>> = {};
    const textures: Partial<Record<CitySurfaceKind, (CityDrawnTexture | null)[]>> = {};
    for (const face of detail.faces) {
      // The look under the theme, which holds no texture rather than the default's.
      const { color, texture } = (themed >= 0 ? face.looks?.[themed] : undefined) ?? face;
      const rings: Position[][] = face.rings.map((ring) =>
        [...ring, ring[0]].map(([x, y, z]) => [x, y, z - datum]),
      );
      const kind = surfaceKind(object.type, face.semantic);
      (polygons[kind] ??= []).push(rings);
      (colors[kind] ??= []).push(materials ? color : null);
      (textures[kind] ??= []).push(
        texture && images.has(texture.index) ? drawnTexture({ rings: face.rings, texture }) : null,
      );
    }
    for (const kind of CITY_SURFACE_KINDS) {
      const coordinates = polygons[kind];
      if (!coordinates) continue;
      features[kind].push({
        type: "Feature",
        geometry: {
          type: "MultiPolygon",
          coordinates,
          ...(colors[kind]!.some(Boolean) ? { faceColors: colors[kind] } : {}),
          ...(textures[kind]!.some(Boolean) ? { faceTextures: textures[kind] } : {}),
        } as CityMultiPolygon,
        properties: drawnProperties(object, detail.lod, kind, range, ground),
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

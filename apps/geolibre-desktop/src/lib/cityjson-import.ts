/**
 * What a CityJSON model becomes on the map: which coordinate system places it,
 * and the features and style of each layer. The Add Data dialog names the layers
 * and adds them to the project.
 */
import type { LayerStyle } from "@geolibre/core";
import type { FeatureCollection, Geometry } from "geojson";
import type { CityTextureImages } from "./city-model-zip";
import type { CityJsonModel, CityJsonSkipped } from "./cityjson";
import {
  cityJsonConverter,
  cityJsonEpsgCode,
  cityJsonHeightUnit,
  cityJsonInMetres,
  convertCollection,
} from "./cityjson-crs";
import {
  CITYJSON_VOLUME_STYLE,
  cityJsonFeaturesInSlices,
  type SliceOptions,
} from "./cityjson-layers";
import {
  CITY_SURFACE_KINDS,
  cityJsonSurfacesInSlices,
  cityJsonWires,
  type CityMultiPolygon,
  type CitySurfaceKind,
} from "./cityjson-surfaces";

export type CityJsonDisplay = "surfaces" | "footprints";

export type CityJsonLayerKind = CitySurfaceKind | "flat" | "volumes" | "lines" | "points";

export class CityJsonImportError extends Error {
  constructor(
    readonly code: "missingCrs" | "unknownCrs" | "nothingToDraw",
    /** The coordinate system as it was named. */
    readonly crs = "",
  ) {
    super(code);
    this.name = "CityJsonImportError";
  }
}

export interface CityJsonLayerSpec {
  kind: CityJsonLayerKind;
  /** In longitude/latitude, heights in metres. */
  geojson: FeatureCollection;
  style: Partial<LayerStyle>;
  /** How the layer is drawn, to add to its metadata. */
  metadata: Record<string, unknown>;
}

export interface CityJsonImport {
  /** The EPSG code the model was read in. */
  code: number;
  /** True when no coordinate system was named and longitude/latitude was assumed. */
  assumedLongitudeLatitude: boolean;
  /** In the order the layers are added: later ones draw above. */
  layers: CityJsonLayerSpec[];
  /** Footprints that are a convex hull, or incomplete; terrain left out of them. */
  hulls: number;
  partials: number;
  terrainLeftOut: number;
}

export interface CityJsonImportOptions extends SliceOptions {
  display: CityJsonDisplay;
  /** The level of detail of the 3D surfaces, as written; each object's highest when omitted. */
  lod?: string;
  /** Whether the 3D surfaces take the file's material colors; true when omitted. */
  materials?: boolean;
  /** The images of the model's textures, from a ZIP. */
  images?: CityTextureImages;
  /** A coordinate system given by the user, over the one the file names. */
  crs?: string;
}

const SURFACE_COLORS: Record<CitySurfaceKind, string> = {
  terrain: "#a3b18a",
  water: "#5b9bd5",
  vegetation: "#4d7c3a",
  transport: "#6b6f76",
  bridge: "#b08968",
  tunnel: "#7d6b91",
  furniture: "#e0a526",
  installation: "#c9ada7",
  ground: "#a8a29e",
  wall: "#e7e5e4",
  roof: "#dc6b4a",
  opening: "#3d7ea6",
  other: "#c4b5a5",
};

function surfaceStyle(kind: CitySurfaceKind): Partial<LayerStyle> {
  return {
    elevation3dEnabled: true,
    fillColor: SURFACE_COLORS[kind],
    fillOpacity: 1,
    strokeColor: "#57534e",
    // Faces are told apart by their shading; edges are opt-in.
    strokeWidth: 0,
  };
}

/**
 * The `cityTextures` metadata of a surface layer: the images its faces use, by
 * the place of the texture in the model's `textures`.
 */
function layerTextures(
  collection: FeatureCollection<CityMultiPolygon>,
  model: CityJsonModel,
  urls: Record<number, string>,
): Record<string, unknown> {
  const used = new Set<number>();
  for (const feature of collection.features) {
    for (const texture of feature.geometry.faceTextures ?? []) {
      if (texture) used.add(texture.image);
    }
  }
  if (used.size === 0) return {};
  return {
    cityTextures: Object.fromEntries(
      [...used].map((index) => [
        index,
        { url: urls[index], wrap: model.textures?.[index]?.wrap ?? null },
      ]),
    ),
  };
}

/**
 * The EPSG code to read a model in: the user's choice, else the file's, else
 * longitude/latitude when the coordinates fit it.
 */
function modelCode(model: CityJsonModel, given: string): { code: number; assumed: boolean } {
  const crs = given.trim() || model.referenceSystem;
  if (!crs) {
    if (!model.coordinatesLookGeographic) throw new CityJsonImportError("missingCrs");
    return { code: 4326, assumed: true };
  }
  const code = cityJsonEpsgCode(crs);
  if (code === null) throw new CityJsonImportError("unknownCrs", crs);
  return { code, assumed: false };
}

/**
 * Build the layers of a city model.
 *
 * @param model - The parsed model.
 * @param options - How to draw it, its coordinate system, cancellation and progress.
 * @returns The layers to add.
 * @throws {CityJsonImportError} When the model can't be placed or draws nothing.
 * @throws The signal's reason when cancelled.
 */
export async function buildCityJsonImport(
  model: CityJsonModel,
  { display, lod, materials = true, images, crs = "", ...slices }: CityJsonImportOptions,
): Promise<CityJsonImport> {
  const { code, assumed } = modelCode(model, crs);
  const convert = await cityJsonConverter(code);
  if (!convert) throw new CityJsonImportError("unknownCrs", crs.trim() || `EPSG:${code}`);
  const inMetres = cityJsonInMetres(model, await cityJsonHeightUnit(code));
  slices.signal?.throwIfAborted();

  const layers: CityJsonLayerSpec[] = [];
  const add = (
    kind: CityJsonLayerKind,
    collection: FeatureCollection<Geometry | null>,
    style: Partial<LayerStyle>,
    metadata: Record<string, unknown> = {},
  ) => {
    const geojson = convertCollection(collection, convert) as FeatureCollection;
    // After converting: a position that isn't finite drops its geometry.
    if (geojson.features.some((feature) => feature.geometry)) {
      layers.push({ kind, geojson, style, metadata });
    }
  };
  let hulls = 0;
  let partials = 0;
  let terrainLeftOut = 0;
  if (display === "surfaces") {
    const urls = images?.urls ?? {};
    const surfaces = await cityJsonSurfacesInSlices(inMetres, {
      ...slices,
      lod,
      materials,
      images: new Set(Object.keys(urls).map(Number)),
    });
    for (const kind of CITY_SURFACE_KINDS) {
      add(kind, surfaces[kind], surfaceStyle(kind), {
        shadeFaces: true,
        ...(lod ? { cityJsonLod: lod } : {}),
        ...layerTextures(surfaces[kind], model, urls),
      });
    }
  } else {
    const built = await cityJsonFeaturesInSlices(inMetres, slices);
    ({ hulls, partials } = built);
    terrainLeftOut = model.objects.filter((object) => object.type === "TINRelief").length;
    // Flat first, so the volumes draw above it.
    add("flat", built.flat, {});
    add("volumes", built.volumes, CITYJSON_VOLUME_STYLE);
  }
  // The lines and points are built in one pass: let a cancel in before it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  slices.signal?.throwIfAborted();
  // At their height beside the surfaces; flat beside the footprints.
  const in3d = display === "surfaces";
  const wires = cityJsonWires(inMetres, in3d ? lod : undefined);
  add("lines", wires.lines, { elevation3dEnabled: in3d, strokeColor: "#374151", strokeWidth: 2 });
  add("points", wires.points, {
    elevation3dEnabled: in3d,
    fillColor: "#d97706",
    fillOpacity: 1,
    circleRadius: 4,
  });
  // Converting blocks: a cancel made meanwhile is only seen after another pause.
  await new Promise((resolve) => setTimeout(resolve, 0));
  slices.signal?.throwIfAborted();
  if (layers.length === 0) throw new CityJsonImportError("nothingToDraw");
  return { code, assumedLongitudeLatitude: assumed, layers, hulls, partials, terrainLeftOut };
}

export type CityJsonNoticeKind =
  | "instances"
  | "invalidObjects"
  | "invalidGeometries"
  | "hulls"
  | "partials"
  | "terrain"
  | "textures"
  | "assumedCrs";

/**
 * What a person should know about a drawn model: what was left out of it or
 * assumed, with how many.
 *
 * @param skipped - What the reader left out.
 * @param built - What building the layers left out or assumed.
 * @returns Only the notices that apply.
 */
export function cityJsonNotices(
  skipped: CityJsonSkipped,
  built: Pick<CityJsonImport, "hulls" | "partials" | "terrainLeftOut" | "assumedLongitudeLatitude">,
): { kind: CityJsonNoticeKind; count: number }[] {
  const counts: [CityJsonNoticeKind, number][] = [
    ["assumedCrs", built.assumedLongitudeLatitude ? 1 : 0],
    ["instances", skipped.instances],
    ["invalidObjects", skipped.invalidObjects],
    ["invalidGeometries", skipped.invalidGeometries],
    ["terrain", built.terrainLeftOut],
    ["hulls", built.hulls],
    ["partials", built.partials],
    ["textures", skipped.textures ? 1 : 0],
  ];
  return counts.filter(([, count]) => count > 0).map(([kind, count]) => ({ kind, count }));
}

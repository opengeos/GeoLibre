/**
 * CityJSON 1.1 and 2.0 reader (https://www.cityjson.org/specs/).
 *
 * This module only reads a document into a city model that keeps every face in
 * 3D, in the document's own coordinates, with its level of detail and surface
 * semantics. Turning that model into map layers is a separate step
 * (`cityjson-layers.ts`), so a 3D renderer can reuse the faces as they are.
 *
 * A geometry instance is read as its template placed by its matrix at its
 * reference point.
 *
 * A face's material is read as its diffuse color, and its texture as an image
 * with coordinates for every point. Textures aren't drawn yet, which the
 * warnings report.
 */

/** A vertex: X, Y, Z. */
export type CityPoint = [number, number, number];

/** A texture coordinate: U, V, with V upwards. */
export type CityUv = [number, number];

/** An image faces are textured with. */
export interface CityTexture {
  /** The image's address as the document writes it, usually a relative path. */
  image: string;
  /** How coordinates outside 0 to 1 are read, e.g. `wrap`, which repeats the image. */
  wrap: string | null;
}

/** The texture on a face. */
export interface CityFaceTexture {
  /** The image's place in the model's `textures`. */
  index: number;
  /** One coordinate per point, ring by ring as in the face. */
  uv: CityUv[][];
}

/** What a face looks like under one appearance theme. */
export interface CityLook {
  color: CityColor | null;
  texture?: CityFaceTexture;
}

/** A face: its exterior ring first, then its holes. Rings are not closed. */
export interface CityFace {
  rings: CityPoint[][];
  /** The face's semantic surface type, e.g. `RoofSurface`. */
  semantic: string | null;
  /** The diffuse color of the face's material, when it has one. */
  color: CityColor | null;
  /** The face's texture, when every one of its points has coordinates. */
  texture?: CityFaceTexture;
  /** Its look under each of the model's `themes`, in their order, for a file with several. */
  looks?: CityLook[];
}

/** Red, green, blue and opacity, 0 to 255. */
export type CityColor = [number, number, number, number];

/** One geometry: the faces of a surface or solid, or its lines or points. */
export interface CityGeometry {
  /** The level of detail as the file writes it, e.g. `"2.2"`. */
  lod: string | null;
  faces: CityFace[];
  lines: CityPoint[][];
  points: CityPoint[];
}

export interface CityObject {
  id: string;
  type: string;
  parents: string[];
  attributes: Record<string, unknown>;
  geometries: CityGeometry[];
}

/** What a document holds that this reader leaves out, as counts. */
export interface CityJsonSkipped {
  /** Geometry instances that couldn't be placed. */
  instances: number;
  /** Entries of `CityObjects` that aren't objects. */
  invalidObjects: number;
  /** Geometries left out, or read without some of their rings. */
  invalidGeometries: number;
  textures: boolean;
}

export interface CityJsonModel {
  /** The format read; CityJSON when omitted. */
  format?: "citygml";
  version: string;
  /** `metadata.referenceSystem`, when the document names one. */
  referenceSystem: string | null;
  objects: CityObject[];
  /** The document's images, by the index a face's texture gives; null for one without an image. */
  textures?: (CityTexture | null)[];
  /** The appearance themes a CityGML file defines, "" for one without a theme, when it has more than one. */
  themes?: string[];
  /** True when every vertex and placed instance point fits longitude/latitude bounds. */
  coordinatesLookGeographic: boolean;
  skipped: CityJsonSkipped;
}

/** Whether a file's name says it is CityJSON. */
export function isCityJsonFileName(name: string): boolean {
  return /\.(city\.json|cityjson)$/i.test(name);
}

/** Whether the start of a document says it is a CityGML model. */
export function declaresCityGml(sample: string): boolean {
  // The root is the first element: not one named in a comment or further down.
  const start = sample.replace(
    /^(?:[\s\uFEFF]|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\]\s*)?>)*/i,
    "",
  );
  const tag = /^<(?:[\w.-]+:)?CityModel(?=[\s>/])[^>]*>/.exec(start)?.[0];
  return tag !== undefined && tag.includes("opengis.net/citygml");
}

/** How much of each end of a `.json`, `.gml` or `.xml` file is searched for the model's type. */
export const CITYJSON_SNIFF_BYTES = 64 * 1024;

/**
 * What a sample of a `.json` file says. True when it declares CityJSON; false
 * when it opens as a GeoJSON collection, which stays GeoJSON whatever it quotes
 * later; undefined when it says neither, so the file's end is worth a look.
 *
 * @param sample - The text of the start or the end of the file.
 * @param atStart - Whether it is the start.
 */
export function declaresCityJson(sample: string, atStart: boolean): boolean | undefined {
  const city = sample.search(/"type"\s*:\s*"CityJSON"/);
  const collection = atStart ? sample.search(/"type"\s*:\s*"FeatureCollection"/) : -1;
  if (collection >= 0 && (city < 0 || collection < city)) return false;
  return city >= 0 ? true : undefined;
}

/** The largest CityJSON file that is read. */
export const CITYJSON_MAX_BYTES = 200 * 1024 * 1024;

/** How to read a local file by its path. */
export interface LocalFileAccess {
  /** The size in bytes, or undefined when the metadata can't be read. */
  size: () => Promise<number | undefined>;
  range: (offset: number, length: number) => Promise<Uint8Array>;
  /** The whole file, by a route that also reaches paths the others are denied. */
  bytes: () => Promise<Uint8Array>;
}

/**
 * {@link isCityModelFile} for a file on disk. When its size or a range of it is
 * denied, the whole file is read once instead, unless it is known to be over
 * `maxBytes`.
 *
 * @param name - The file name or path.
 * @param access - The reads.
 * @param maxBytes - The largest file read whole.
 * @returns Whether it is a city model.
 */
export function isCityModelPath(
  name: string,
  access: LocalFileAccess,
  maxBytes: number,
): Promise<boolean> {
  let known: number | undefined;
  let whole: Promise<Uint8Array> | undefined;
  const xml = /\.(gml|xml)$/i.test(name);
  // Any XML file dropped comes here, and most are not city models: one whose
  // size is not known is not worth reading whole to find out.
  const readWhole = () =>
    xml && known === undefined
      ? Promise.reject(new Error("size unknown"))
      : (whole ??= access.bytes());
  return isCityModelFile(
    name,
    async () => (known = (await access.size()) ?? (await readWhole()).byteLength),
    async (offset, length) => {
      if (!whole) {
        try {
          return await access.range(offset, length);
        } catch (error) {
          if (known !== undefined && known > maxBytes) throw error;
        }
      }
      return (await readWhole()).subarray(offset, offset + length);
    },
  );
}

/**
 * Whether a file is a city model: CityJSON by its name or, for a plain `.json`,
 * by the type it declares near its start or its end (writers that sort keys put
 * it last); CityGML by the root of a `.gml` or `.xml`.
 *
 * @param name - The file name or path.
 * @param size - The file size in bytes, when known; asked only for a `.json`.
 * @param read - Reads a byte range of the file.
 * @returns False when the file can't be read, so the usual loader reports it.
 */
export async function isCityModelFile(
  name: string,
  size: () => number | undefined | Promise<number | undefined>,
  read: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<boolean> {
  if (isCityJsonFileName(name)) return true;
  const xml = /\.(gml|xml)$/i.test(name);
  if (!xml && !/\.json$/i.test(name)) return false;
  try {
    const total = await size();
    if (total === undefined) return false;
    const length = Math.min(total, CITYJSON_SNIFF_BYTES);
    for (const offset of new Set(xml ? [0] : [0, total - length])) {
      const sample = new TextDecoder().decode(await read(offset, length));
      if (xml) return declaresCityGml(sample);
      const declared = declaresCityJson(sample, offset === 0);
      if (declared !== undefined) return declared;
    }
  } catch {
    return false;
  }
  return false;
}

export type CityJsonErrorCode =
  | "invalidJson"
  | "notCityJson"
  | "version"
  | "transform"
  | "xml"
  | "notCityGml"
  | "gmlVersion"
  | "zip"
  | "zipNoModel"
  | "tooLarge";

export class CityJsonError extends Error {
  constructor(
    readonly code: CityJsonErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CityJsonError";
  }
}

/** How deep each surface geometry nests its surfaces. */
const SURFACE_DEPTH: Record<string, number> = {
  MultiSurface: 0,
  CompositeSurface: 0,
  Solid: 1,
  MultiSolid: 2,
  CompositeSolid: 2,
};

/**
 * Most points all instances of a document may place together, so a small file
 * can't repeat a large template without bound.
 */
export const MAX_INSTANCE_POINTS = 1_000_000;

type Json = Record<string, unknown>;

/** The document's materials and textures, and which theme of each to read. */
interface Appearance {
  colors: (CityColor | null)[];
  /** `default-theme-material`; a geometry without it uses its first theme. */
  theme: string | null;
  /** By index; null for a texture without an image. */
  textures: (CityTexture | null)[];
  textureTheme: string | null;
  uvs: unknown[];
}

/** A color from a diffuse color and transparency, each 0 to 1. */
export function materialColor([r, g, b]: CityPoint, transparency: number): CityColor {
  const scale = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255);
  return [scale(r), scale(g), scale(b), scale(1 - (transparency || 0))];
}

function readAppearance(appearance: unknown): Appearance {
  const block = isRecord(appearance) ? appearance : {};
  const theme = block["default-theme-material"];
  const textureTheme = block["default-theme-texture"];
  return {
    textures: (Array.isArray(block.textures) ? block.textures : []).map((texture) => {
      if (!isRecord(texture) || typeof texture.image !== "string" || !texture.image) return null;
      return {
        image: texture.image,
        wrap: typeof texture.wrapMode === "string" && texture.wrapMode ? texture.wrapMode : null,
      };
    }),
    textureTheme: typeof textureTheme === "string" ? textureTheme : null,
    uvs: Array.isArray(block["vertices-texture"]) ? block["vertices-texture"] : [],
    colors: (Array.isArray(block.materials) ? block.materials : []).map((material) => {
      if (!isRecord(material) || !isTriple(material.diffuseColor)) return null;
      return materialColor(material.diffuseColor, Number(material.transparency ?? 0));
    }),
    theme: typeof theme === "string" ? theme : null,
  };
}

/** A geometry's `material` or `texture` entry for a theme, else its first one. */
function themeEntry(themes: unknown, theme: string | null): Json | undefined {
  if (!isRecord(themes)) return undefined;
  const chosen =
    theme !== null && Object.hasOwn(themes, theme) ? themes[theme] : Object.values(themes)[0];
  return isRecord(chosen) ? chosen : undefined;
}

/**
 * A geometry's material indices: one for all of it, or nested like its
 * semantic values.
 */
function materialValues(geometry: Json, { theme }: Appearance): unknown {
  const chosen = themeEntry(geometry.material, theme);
  return typeof chosen?.value === "number" ? chosen.value : chosen?.values;
}

/**
 * The texture of a face from its `values`: for each ring, the texture's index
 * and one coordinate index per point. Undefined unless every ring has them all
 * for the same texture.
 */
function readFaceTexture(
  values: unknown,
  rings: { points: number; position: number }[],
  { textures, uvs }: Appearance,
): CityFaceTexture | undefined {
  if (!Array.isArray(values)) return undefined;
  let index: number | undefined;
  const uv: CityUv[][] = [];
  for (const { points, position } of rings) {
    const entry: unknown = values[position];
    if (!Array.isArray(entry) || entry.length !== points + 1) return undefined;
    const [texture, ...corners] = entry as unknown[];
    if (typeof texture !== "number" || !textures[texture]) return undefined;
    if (index !== undefined && index !== texture) return undefined;
    index = texture;
    const ring: CityUv[] = [];
    for (const corner of corners) {
      const pair = typeof corner === "number" ? uvs[corner] : undefined;
      if (!Array.isArray(pair) || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1])) {
        return undefined;
      }
      ring.push([pair[0], pair[1]] as CityUv);
    }
    uv.push(ring);
  }
  return index === undefined ? undefined : { index, uv };
}

/** The shapes geometry instances place, in their own coordinates. */
interface Templates {
  shapes: unknown[];
  vertices: (CityPoint | null)[];
  /** Each template as read, so many instances of one read it once. */
  read: Map<number, ReadTemplate | null>;
  /** Points instances may still place. */
  budget: number;
  /** True once a placed point falls outside longitude/latitude bounds. */
  beyondDegrees: boolean;
  /** The document's materials and textures, which templates use like any geometry. */
  appearance: Appearance;
}

function readTemplates(raw: unknown, appearance: Appearance): Templates {
  const block = isRecord(raw) ? raw : {};
  const vertices = Array.isArray(block["vertices-templates"]) ? block["vertices-templates"] : [];
  return {
    shapes: Array.isArray(block.templates) ? block.templates : [],
    // The document's `transform` doesn't apply to template vertices.
    vertices: vertices.map((vertex) => (isTriple(vertex) ? vertex : null)),
    read: new Map(),
    budget: MAX_INSTANCE_POINTS,
    beyondDegrees: false,
    appearance,
  };
}

/** Whether a point's X/Y fits longitude/latitude bounds. */
function looksGeographic([x, y]: CityPoint): boolean {
  return Math.abs(x) <= 180 && Math.abs(y) <= 90;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTriple(value: unknown): value is CityPoint {
  return Array.isArray(value) && value.length === 3 && value.every((item) => Number.isFinite(item));
}

/** The vertices with the document's `transform` applied. */
function readVertices(raw: unknown, transform: unknown): (CityPoint | null)[] {
  if (!isRecord(transform) || !isTriple(transform.scale) || !isTriple(transform.translate)) {
    throw new CityJsonError("transform", "CityJSON without a valid transform.");
  }
  const { scale, translate } = transform as { scale: CityPoint; translate: CityPoint };
  if (!Array.isArray(raw)) throw new CityJsonError("notCityJson", "CityJSON without vertices.");
  return raw.map((vertex) => {
    if (!isTriple(vertex)) return null;
    const point = vertex.map((value, axis) => value * scale[axis] + translate[axis]);
    // Large finite numbers can still overflow.
    return isTriple(point) ? point : null;
  });
}

/** A ring's points, or null when an index points at no vertex. */
function readRing(raw: unknown, vertices: (CityPoint | null)[]): CityPoint[] | null {
  if (!Array.isArray(raw)) return null;
  const points: CityPoint[] = [];
  for (const index of raw) {
    const point = Number.isInteger(index) ? vertices[index as number] : undefined;
    if (!point) return null;
    points.push(point);
  }
  return points;
}

/** What a surface geometry's faces are read from, and where they go. */
interface FaceSource {
  semantics: unknown[];
  appearance: Appearance;
  vertices: (CityPoint | null)[];
  out: CityFace[];
  dropped: { shortRings: number };
}

/** The values alongside a geometry's boundaries, nested as they are. */
interface FaceValues {
  semantic: unknown;
  material: unknown;
  texture: unknown;
}

/**
 * Collect the faces of `boundaries`, surfaces nested `depth` levels deep, with
 * their semantic values, material indices and texture values alongside.
 * Returns false when the nesting or an index is invalid. Rings too short to
 * enclose anything, and faces without rings, are left out and tallied.
 */
function readFaces(
  boundaries: unknown,
  values: FaceValues,
  depth: number,
  source: FaceSource,
): boolean {
  if (!Array.isArray(boundaries)) return false;
  const { semantics, appearance, vertices, out, dropped } = source;
  const at = (list: unknown, index: number): unknown =>
    Array.isArray(list) ? list[index] : undefined;
  return boundaries.every((part, index) => {
    const value = at(values.semantic, index);
    // A single material index applies to everything below it.
    const material = Array.isArray(values.material) ? values.material[index] : values.material;
    const texture = at(values.texture, index);
    if (depth > 0) {
      return readFaces(part, { semantic: value, material, texture }, depth - 1, source);
    }
    if (!Array.isArray(part)) return false;
    const rings: CityPoint[][] = [];
    for (const raw of part) {
      const ring = readRing(raw, vertices);
      if (!ring) return false;
      rings.push(ring);
    }
    // A ring of fewer than three points encloses nothing; without its exterior
    // ring, neither does the face.
    const kept = rings
      .map((ring, position) => ({ ring, points: ring.length, position }))
      .filter(({ points }) => points >= 3);
    dropped.shortRings += rings.length ? rings.length - kept.length : 1;
    if (!rings[0] || rings[0].length < 3) return true;
    const semantic = typeof value === "number" ? semantics[value] : undefined;
    const skin = readFaceTexture(texture, kept, appearance);
    out.push({
      rings: kept.map(({ ring }) => ring),
      semantic: isRecord(semantic) && typeof semantic.type === "string" ? semantic.type : null,
      color: typeof material === "number" ? (appearance.colors[material] ?? null) : null,
      ...(skin ? { texture: skin } : {}),
    });
    return true;
  });
}

/** A geometry as read, and whether some of its rings or lines had to be left out. */
interface ReadGeometry {
  geometry: CityGeometry;
  incomplete: boolean;
}

/**
 * A surface or solid geometry's faces, or null when it isn't one, can't be read
 * or has no face to draw.
 */
function readSurfaces(
  geometry: Json,
  vertices: (CityPoint | null)[],
  appearance: Appearance,
): ReadGeometry | null {
  const type = geometry.type as string;
  if (!Object.hasOwn(SURFACE_DEPTH, type)) return null;
  const semantics = isRecord(geometry.semantics) ? geometry.semantics : {};
  const faces: CityFace[] = [];
  const dropped = { shortRings: 0 };
  const read = readFaces(
    geometry.boundaries,
    {
      semantic: semantics.values,
      material: materialValues(geometry, appearance),
      texture: themeEntry(geometry.texture, appearance.textureTheme)?.values,
    },
    SURFACE_DEPTH[type],
    {
      semantics: Array.isArray(semantics.surfaces) ? semantics.surfaces : [],
      appearance,
      vertices,
      out: faces,
      dropped,
    },
  );
  if (!read || faces.length === 0) return null;
  return {
    geometry: { lod: readLod(geometry), faces, lines: [], points: [] },
    incomplete: dropped.shortRings > 0,
  };
}

function readLod({ lod }: Json): string | null {
  return typeof lod === "string" || typeof lod === "number" ? String(lod) : null;
}

/** Any geometry but an instance, or null when it can't be read or draws nothing. */
function readGeometry(
  geometry: Json,
  vertices: (CityPoint | null)[],
  appearance: Appearance,
): ReadGeometry | null {
  const lod = readLod(geometry);
  if (geometry.type === "MultiPoint") {
    const points = readRing(geometry.boundaries, vertices);
    if (!points?.length) return null;
    return { geometry: { lod, faces: [], lines: [], points }, incomplete: false };
  }
  if (geometry.type === "MultiLineString") {
    if (!Array.isArray(geometry.boundaries)) return null;
    const lines: CityPoint[][] = [];
    for (const raw of geometry.boundaries) {
      const line = readRing(raw, vertices);
      if (!line) return null;
      // A single point draws no line.
      if (line.length > 1) lines.push(line);
    }
    if (lines.length === 0) return null;
    return {
      geometry: { lod, faces: [], lines, points: [] },
      incomplete: lines.length < geometry.boundaries.length,
    };
  }
  return readSurfaces(geometry, vertices, appearance);
}

/** A read template, with how many points one instance of it places. */
interface ReadTemplate extends ReadGeometry {
  size: number;
}

/** A template as read, or null when the index names no readable geometry. */
function readTemplate(index: unknown, templates: Templates): ReadTemplate | null {
  if (!Number.isInteger(index)) return null;
  const key = index as number;
  let read = templates.read.get(key);
  if (read === undefined) {
    const shape = templates.shapes[key];
    const found =
      isRecord(shape) && typeof shape.type === "string"
        ? readGeometry(shape, templates.vertices, templates.appearance)
        : null;
    read = found && { ...found, size: pointCount(found.geometry) };
    templates.read.set(key, read);
  }
  return read;
}

/** How many points a geometry holds. */
function pointCount({ faces, lines, points }: CityGeometry): number {
  return [...faces.flatMap((face) => face.rings), ...lines].reduce(
    (sum, line) => sum + line.length,
    points.length,
  );
}

/**
 * A geometry instance: its template transformed by its row-major 4x4
 * matrix and moved to its reference point. The level of detail is the
 * template's. Null when it can't be placed.
 */
function readInstance(
  instance: Json,
  vertices: (CityPoint | null)[],
  templates: Templates,
): ReadGeometry | null {
  const reference = readRing(instance.boundaries, vertices)?.[0];
  const matrix = instance.transformationMatrix;
  if (
    !reference ||
    !Array.isArray(matrix) ||
    matrix.length !== 16 ||
    !matrix.every((value) => Number.isFinite(value)) ||
    matrix[12] !== 0 ||
    matrix[13] !== 0 ||
    matrix[14] !== 0 ||
    matrix[15] !== 1
  ) {
    return null;
  }
  const template = readTemplate(instance.template, templates);
  if (!template || template.size > templates.budget) return null;
  const { lod, faces, lines, points } = template.geometry;
  // Spent even if the placement overflows below: the work is what is bounded.
  templates.budget -= template.size;
  const m = matrix as number[];
  let finite = true;
  let beyondDegrees = false;
  const place = ([x, y, z]: CityPoint): CityPoint => {
    const point: CityPoint = [
      m[0] * x + m[1] * y + m[2] * z + m[3] + reference[0],
      m[4] * x + m[5] * y + m[6] * z + m[7] + reference[1],
      m[8] * x + m[9] * y + m[10] * z + m[11] + reference[2],
    ];
    // Large finite numbers can still overflow.
    finite &&= isTriple(point);
    beyondDegrees ||= !looksGeographic(point);
    return point;
  };
  const placed = {
    lod,
    faces: faces.map((face) => ({
      ...face,
      rings: face.rings.map((ring) => ring.map(place)),
    })),
    lines: lines.map((line) => line.map(place)),
    points: points.map(place),
  };
  if (!finite) return null;
  templates.beyondDegrees ||= beyondDegrees;
  return { geometry: placed, incomplete: template.incomplete };
}

function readObject(
  id: string,
  raw: Json,
  vertices: (CityPoint | null)[],
  templates: Templates,
  skipped: CityJsonSkipped,
): CityObject {
  const geometries: CityGeometry[] = [];
  for (const geometry of Array.isArray(raw.geometry) ? raw.geometry : []) {
    if (!isRecord(geometry) || typeof geometry.type !== "string") {
      skipped.invalidGeometries += 1;
      continue;
    }
    const instance = geometry.type === "GeometryInstance";
    const read = instance
      ? readInstance(geometry, vertices, templates)
      : readGeometry(geometry, vertices, templates.appearance);
    if (!read) {
      if (instance) skipped.instances += 1;
      else skipped.invalidGeometries += 1;
      continue;
    }
    // Its other faces are kept.
    if (read.incomplete) skipped.invalidGeometries += 1;
    geometries.push(read.geometry);
  }
  return {
    id,
    type: typeof raw.type === "string" && raw.type ? raw.type : "CityObject",
    parents: Array.isArray(raw.parents)
      ? raw.parents.filter((parent): parent is string => typeof parent === "string")
      : [],
    attributes: isRecord(raw.attributes) ? raw.attributes : {},
    geometries,
  };
}

/**
 * Read a CityJSON document.
 *
 * @param text - The document.
 * @returns The city model, in the document's coordinates.
 * @throws {CityJsonError} When the text is not a CityJSON 1.1 or 2.0 document.
 */
export function parseCityJson(text: string): CityJsonModel {
  let document: unknown;
  try {
    document = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new CityJsonError("invalidJson", "The file is not valid JSON.");
  }
  if (!isRecord(document) || document.type !== "CityJSON" || !isRecord(document.CityObjects)) {
    throw new CityJsonError("notCityJson", "The file is not a CityJSON document.");
  }
  const version = typeof document.version === "string" ? document.version : "";
  if (!/^(1\.1|2\.0)(\.\d+)?$/.test(version)) {
    throw new CityJsonError("version", `Unsupported CityJSON version "${version}".`);
  }
  const vertices = readVertices(document.vertices, document.transform);
  const skipped: CityJsonSkipped = {
    instances: 0,
    invalidObjects: 0,
    invalidGeometries: 0,
    textures:
      isRecord(document.appearance) &&
      Array.isArray(document.appearance.textures) &&
      document.appearance.textures.length > 0,
  };
  const appearance = readAppearance(document.appearance);
  const templates = readTemplates(document["geometry-templates"], appearance);
  const objects: CityObject[] = [];
  for (const [id, raw] of Object.entries(document.CityObjects)) {
    if (!isRecord(raw)) {
      skipped.invalidObjects += 1;
      continue;
    }
    objects.push(readObject(id, raw, vertices, templates, skipped));
  }
  const metadata = isRecord(document.metadata) ? document.metadata : {};
  return {
    version,
    referenceSystem:
      typeof metadata.referenceSystem === "string" && metadata.referenceSystem.trim()
        ? metadata.referenceSystem.trim()
        : null,
    objects,
    ...(appearance.textures.some(Boolean) ? { textures: appearance.textures } : {}),
    coordinatesLookGeographic:
      vertices.some(Boolean) &&
      vertices.every((vertex) => !vertex || looksGeographic(vertex)) &&
      !templates.beyondDegrees,
    skipped,
  };
}

/**
 * Whether a text takes more than `maxBytes` as UTF-8. A text read can't always be
 * limited by the file's size beforehand.
 */
export function exceedsByteLimit(text: string, maxBytes: number): boolean {
  // A UTF-16 unit takes one to three bytes: most texts are settled by length.
  if (text.length > maxBytes) return true;
  return text.length * 3 > maxBytes && new TextEncoder().encode(text).length > maxBytes;
}

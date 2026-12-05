/**
 * CityJSON 1.1 and 2.0 reader (https://www.cityjson.org/specs/).
 *
 * This module only reads a document into a city model that keeps every face in
 * 3D, in the document's own coordinates, with its level of detail and surface
 * semantics. Turning that model into map layers is a separate step
 * (`cityjson-layers.ts`), so a 3D renderer can reuse the faces as they are.
 *
 * Not read yet, and reported in the warnings: geometry instances
 * (`geometry-templates`), point and line geometries, `TINRelief` objects and
 * appearance (materials and textures).
 */

/** A vertex: X, Y, Z. */
export type CityPoint = [number, number, number];

/** A face: its exterior ring first, then its holes. Rings are not closed. */
export interface CityFace {
  rings: CityPoint[][];
  /** The face's semantic surface type, e.g. `RoofSurface`. */
  semantic: string | null;
}

/** The faces of one surface or solid geometry. */
export interface CityGeometry {
  /** The level of detail as the file writes it, e.g. `"2.2"`. */
  lod: string | null;
  faces: CityFace[];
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
  instances: number;
  pointsAndLines: number;
  terrain: number;
  /** Entries of `CityObjects` that aren't objects. */
  invalidObjects: number;
  /** Geometries left out, or read without some of their rings. */
  invalidGeometries: number;
  appearance: boolean;
}

export interface CityJsonModel {
  version: string;
  /** `metadata.referenceSystem`, when the document names one. */
  referenceSystem: string | null;
  objects: CityObject[];
  /** True when every vertex's X/Y fits longitude/latitude bounds. */
  coordinatesLookGeographic: boolean;
  skipped: CityJsonSkipped;
}

export type CityJsonErrorCode = "invalidJson" | "notCityJson" | "version" | "transform";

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

type Json = Record<string, unknown>;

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

/**
 * Collect the faces of `boundaries`, surfaces nested `depth` levels deep, with
 * their semantic `values` alongside. Returns false when the nesting or an index
 * is invalid. Rings too short to enclose anything, and faces without rings, are
 * left out and tallied.
 */
function readFaces(
  boundaries: unknown,
  values: unknown,
  depth: number,
  semantics: unknown[],
  vertices: (CityPoint | null)[],
  out: CityFace[],
  dropped: { shortRings: number },
): boolean {
  if (!Array.isArray(boundaries)) return false;
  return boundaries.every((part, index) => {
    const value: unknown = Array.isArray(values) ? values[index] : undefined;
    if (depth > 0) return readFaces(part, value, depth - 1, semantics, vertices, out, dropped);
    if (!Array.isArray(part)) return false;
    const rings: CityPoint[][] = [];
    for (const raw of part) {
      const ring = readRing(raw, vertices);
      if (!ring) return false;
      rings.push(ring);
    }
    // A ring of fewer than three points encloses nothing; without its exterior
    // ring, neither does the face.
    const closed = rings.filter((ring) => ring.length >= 3);
    dropped.shortRings += rings.length ? rings.length - closed.length : 1;
    if (!rings[0] || rings[0].length < 3) return true;
    const semantic = typeof value === "number" ? semantics[value] : undefined;
    out.push({
      rings: closed,
      semantic: isRecord(semantic) && typeof semantic.type === "string" ? semantic.type : null,
    });
    return true;
  });
}

function readObject(
  id: string,
  raw: Json,
  vertices: (CityPoint | null)[],
  skipped: CityJsonSkipped,
): CityObject {
  const geometries: CityGeometry[] = [];
  for (const geometry of Array.isArray(raw.geometry) ? raw.geometry : []) {
    if (!isRecord(geometry) || typeof geometry.type !== "string") {
      skipped.invalidGeometries += 1;
      continue;
    }
    if (geometry.type === "GeometryInstance") {
      skipped.instances += 1;
      continue;
    }
    if (geometry.type === "MultiPoint" || geometry.type === "MultiLineString") {
      skipped.pointsAndLines += 1;
      continue;
    }
    const depth = Object.hasOwn(SURFACE_DEPTH, geometry.type)
      ? SURFACE_DEPTH[geometry.type]
      : undefined;
    const semantics = isRecord(geometry.semantics) ? geometry.semantics : {};
    const faces: CityFace[] = [];
    const dropped = { shortRings: 0 };
    if (
      depth === undefined ||
      !readFaces(
        geometry.boundaries,
        semantics.values,
        depth,
        Array.isArray(semantics.surfaces) ? semantics.surfaces : [],
        vertices,
        faces,
        dropped,
      )
    ) {
      skipped.invalidGeometries += 1;
      continue;
    }
    // Its other faces are kept. A surface geometry without any face is invalid.
    if (dropped.shortRings > 0 || faces.length === 0) skipped.invalidGeometries += 1;
    if (faces.length === 0) continue;
    const lod = geometry.lod;
    geometries.push({
      lod: typeof lod === "string" || typeof lod === "number" ? String(lod) : null,
      faces,
    });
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
    pointsAndLines: 0,
    terrain: 0,
    invalidObjects: 0,
    invalidGeometries: 0,
    appearance: isRecord(document.appearance) && Object.keys(document.appearance).length > 0,
  };
  const objects: CityObject[] = [];
  for (const [id, raw] of Object.entries(document.CityObjects)) {
    if (!isRecord(raw)) {
      skipped.invalidObjects += 1;
      continue;
    }
    if (raw.type === "TINRelief") {
      skipped.terrain += 1;
      continue;
    }
    objects.push(readObject(id, raw, vertices, skipped));
  }
  const metadata = isRecord(document.metadata) ? document.metadata : {};
  return {
    version,
    referenceSystem:
      typeof metadata.referenceSystem === "string" && metadata.referenceSystem.trim()
        ? metadata.referenceSystem.trim()
        : null,
    objects,
    coordinatesLookGeographic:
      vertices.some((vertex) => vertex !== null) &&
      vertices.every(
        (vertex) => !vertex || (Math.abs(vertex[0]) <= 180 && Math.abs(vertex[1]) <= 90),
      ),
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

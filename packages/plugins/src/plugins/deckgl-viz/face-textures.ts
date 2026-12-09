/**
 * Textured faces of 3D surface layers (city models). Faces sharing an image are
 * drawn as one mesh. The GeoJSON layer stays over it, invisible there, so
 * Identify and the selection highlight work as on any other face.
 */
import type { Layer } from "@deck.gl/core";
import type { Feature, FeatureCollection, Position } from "geojson";
import type { GeoLibreDeckGL } from "../../types";
import type { ShadedFeature } from "./face-shading";

/** An image and how coordinates outside 0 to 1 read it. */
interface TextureImage {
  url: string;
  wrap: string | null;
}

export interface TextureMesh {
  image: number;
  url: string;
  wrap: string | null;
  /** The longitude and latitude the positions are offsets from. */
  origin: [number, number];
  mesh: { attributes: Record<string, { size: number; value: Float32Array }> };
}

export interface TexturedFaces {
  meshes: TextureMesh[];
  /** The faces the meshes draw. */
  drawn: ReadonlySet<Feature>;
}

/** The images in a layer's `cityTextures` metadata. A saved project may hold anything. */
function textureImages(value: unknown): Map<number, TextureImage> {
  const images = new Map<number, TextureImage>();
  if (typeof value !== "object" || value === null) return images;
  for (const [key, entry] of Object.entries(value)) {
    const { url, wrap } = (entry ?? {}) as { url?: unknown; wrap?: unknown };
    // Only images the layer carries: opening a project must not call out.
    // The kinds the importer emits, and no other.
    if (typeof url !== "string" || !/^data:image\/(jpeg|png|webp|gif|bmp);base64,/.test(url)) {
      continue;
    }
    images.set(Number(key), { url, wrap: typeof wrap === "string" ? wrap : null });
  }
  return images;
}

/** A face's corners and their texture coordinates, one per triangle corner. */
function faceTriangles(
  feature: ShadedFeature,
): { image: number; corners: { position: Position; uv: number[] }[] } | null {
  const geometry = feature.geometry;
  const texture = feature.texture as
    | { image?: unknown; uv?: unknown; triangles?: unknown }
    | null
    | undefined;
  if (geometry?.type !== "Polygon" || !texture || typeof texture.image !== "number") return null;
  // Rings are closed in GeoJSON; the coordinates are per distinct point.
  const points = geometry.coordinates.flatMap((ring) => ring.slice(0, -1));
  const { uv, triangles } = texture;
  if (!Array.isArray(uv) || uv.length !== points.length || !Array.isArray(triangles)) return null;
  if (triangles.length === 0 || triangles.length % 3 !== 0) return null;
  const corners: { position: Position; uv: number[] }[] = [];
  for (const index of triangles) {
    const position = points[index as number];
    const pair: unknown = uv[index as number];
    if (!position || !Array.isArray(pair) || pair.length < 2) return null;
    const [u, v]: unknown[] = pair;
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    corners.push({ position, uv: [u as number, v as number] });
  }
  return { image: texture.image, corners };
}

/** What a layer without usable metadata is cached under. */
const NO_METADATA = {};
/** By faces, then by the metadata they were built with: both decide the meshes. */
const cache = new WeakMap<FeatureCollection, WeakMap<object, TexturedFaces>>();

/**
 * Build one mesh per image from shaded faces.
 *
 * @param faces - The faces, from `shadeFaces`.
 * @param metadata - The layer's `cityTextures` metadata.
 * @returns The meshes and the faces in them, cached per collection and metadata
 *   so redraws keep the same buffers.
 */
export function texturedFaces(faces: FeatureCollection, metadata: unknown): TexturedFaces {
  const key = typeof metadata === "object" && metadata !== null ? metadata : NO_METADATA;
  const cached = cache.get(faces)?.get(key);
  if (cached) return cached;
  const images = textureImages(metadata);
  const drawn = new Set<Feature>();
  const groups = new Map<
    number,
    { origin: [number, number]; positions: number[]; texCoords: number[] }
  >();
  if (images.size > 0) {
    for (const feature of faces.features as ShadedFeature[]) {
      const face = faceTriangles(feature);
      if (!face || !images.has(face.image)) continue;
      let group = groups.get(face.image);
      if (!group) {
        const [lng, lat] = face.corners[0].position;
        group = { origin: [lng, lat], positions: [], texCoords: [] };
        groups.set(face.image, group);
      }
      for (const { position, uv } of face.corners) {
        const [lng, lat, z = 0] = position;
        group.positions.push(lng - group.origin[0], lat - group.origin[1], z);
        // Image rows run downwards; city model V runs upwards.
        group.texCoords.push(uv[0], 1 - uv[1]);
      }
      drawn.add(feature);
    }
  }
  const meshes = [...groups].map(([image, group]) => ({
    image,
    ...images.get(image)!,
    origin: group.origin,
    mesh: {
      attributes: {
        positions: { size: 3, value: new Float32Array(group.positions) },
        texCoords: { size: 2, value: new Float32Array(group.texCoords) },
      },
    },
  }));
  const out = { meshes, drawn };
  const byMetadata = cache.get(faces) ?? new WeakMap<object, TexturedFaces>();
  byMetadata.set(key, out);
  cache.set(faces, byMetadata);
  return out;
}

const INSTANCE: { position: [number, number, number] }[] = [{ position: [0, 0, 0] }];
const instancePosition = (datum: { position: [number, number, number] }) => datum.position;

function addressMode(wrap: string | null): "repeat" | "mirror-repeat" | "clamp-to-edge" {
  if (wrap === null || wrap === "wrap") return "repeat";
  return wrap === "mirror" ? "mirror-repeat" : "clamp-to-edge";
}

/**
 * The deck.gl layers drawing textured meshes. They are not pickable: the
 * GeoJSON layer over them is.
 */
export function textureMeshLayers(
  deckGL: GeoLibreDeckGL,
  id: string,
  meshes: readonly TextureMesh[],
  opacity: number,
): Layer[] {
  return meshes.map((item) => {
    const mode = addressMode(item.wrap);
    return new deckGL.meshLayers.SimpleMeshLayer<(typeof INSTANCE)[number]>({
      id: `${id}-texture-${item.image}`,
      data: INSTANCE,
      getPosition: instancePosition,
      // Offsets in degrees and metres, so the mesh lands on the GeoJSON faces.
      coordinateSystem: "lnglat-offsets" as never,
      coordinateOrigin: [item.origin[0], item.origin[1], 0],
      _instanced: false,
      mesh: item.mesh as never,
      texture: item.url,
      textureParameters: { addressModeU: mode, addressModeV: mode },
      getColor: [255, 255, 255, 255],
      opacity,
      pickable: false,
    });
  });
}

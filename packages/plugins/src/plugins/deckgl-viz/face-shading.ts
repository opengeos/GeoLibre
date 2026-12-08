/**
 * Flat shading for 3D surface layers. deck.gl lights only extruded polygons,
 * so a model made of faces would draw every wall and roof in one flat colour.
 * Each face gets a brightness from its orientation to a fixed light.
 */
import type { Feature, FeatureCollection, Position } from "geojson";

/**
 * A single face with the brightness to draw it at, 0 to 1, its own color
 * (red, green, blue, opacity, 0 to 255) and its texture, when the source gave them.
 */
export type ShadedFeature = Feature & { shade: number; color?: number[]; texture?: unknown };

const METRES_PER_DEGREE = 111_320;
/** Brightness of a face turned away from the light. */
const AMBIENT = 0.55;
/** Towards the light: south-west and above (east, north, up). */
const LIGHT = normalize(-0.4, -0.6, 0.7);

function normalize(x: number, y: number, z: number): [number, number, number] {
  const length = Math.hypot(x, y, z) || 1;
  return [x / length, y / length, z / length];
}

/**
 * The brightness of a face, from the normal of its exterior ring (Newell's
 * method). Positions are longitude, latitude and metres.
 *
 * @param ring - The exterior ring.
 * @returns A factor between the ambient level and 1.
 */
export function faceShade(ring: readonly Position[]): number {
  if (ring.length < 3) return 1;
  const [lng0, lat0, z0 = 0] = ring[0];
  const perLng = METRES_PER_DEGREE * Math.cos((lat0 * Math.PI) / 180);
  const local = ring.map(([lng, lat, z = 0]) => [
    (lng - lng0) * perLng,
    (lat - lat0) * METRES_PER_DEGREE,
    z - z0,
  ]);
  let x = 0;
  let y = 0;
  let z = 0;
  for (let index = 0; index < local.length; index += 1) {
    const [ax, ay, az] = local[index];
    const [bx, by, bz] = local[(index + 1) % local.length];
    x += (ay - by) * (az + bz);
    y += (az - bz) * (ax + bx);
    z += (ax - bx) * (ay + by);
  }
  const normal = normalize(x, y, z);
  const facing = normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2];
  return AMBIENT + (1 - AMBIENT) * Math.max(0, facing);
}

const cache = new WeakMap<FeatureCollection, FeatureCollection>();
const parents = new WeakMap<Feature, Feature>();

/** The feature a face of {@link shadeFaces} was split from. */
export function shadedFrom(face: Feature): Feature {
  return parents.get(face) ?? face;
}

/**
 * Split polygon features into one shaded feature per face, each keeping its
 * feature's properties. A MultiPolygon's `faceColors` and `faceTextures`
 * members, one entry per polygon, give faces their own color and texture. Used
 * only for drawing: the layer's data is untouched.
 * Other geometries pass through at full brightness.
 *
 * @param data - The features to draw.
 * @returns The per-face collection, cached per input.
 */
export function shadeFaces(data: FeatureCollection): FeatureCollection {
  const cached = cache.get(data);
  if (cached) return cached;
  const features: ShadedFeature[] = [];
  for (const feature of data.features) {
    const geometry = feature.geometry;
    if (geometry?.type !== "Polygon" && geometry?.type !== "MultiPolygon") {
      const whole = { ...feature, shade: 1 };
      parents.set(whole, feature);
      features.push(whole);
      continue;
    }
    const faces = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    const colors: unknown = (geometry as { faceColors?: unknown }).faceColors;
    const textures: unknown = (geometry as { faceTextures?: unknown }).faceTextures;
    for (const [index, coordinates] of faces.entries()) {
      const color: unknown = Array.isArray(colors) ? colors[index] : undefined;
      const texture: unknown = Array.isArray(textures) ? textures[index] : undefined;
      const face: ShadedFeature = {
        ...feature,
        // A saved project may hold anything here.
        ...(Array.isArray(color) &&
        color.length === 4 &&
        color.every((value) => Number.isFinite(value) && value >= 0 && value <= 255)
          ? { color: color as number[] }
          : {}),
        ...(texture ? { texture } : {}),
        geometry: { type: "Polygon", coordinates },
        shade: faceShade(coordinates[0] ?? []),
      };
      parents.set(face, feature);
      features.push(face);
    }
  }
  const out: FeatureCollection = { type: "FeatureCollection", features };
  cache.set(data, out);
  return out;
}

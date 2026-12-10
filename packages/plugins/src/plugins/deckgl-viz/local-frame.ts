import type { Feature, FeatureCollection, Polygon, Position } from "geojson";
import type { GeoLibreDeckGL } from "../../types";

/**
 * Drawing small models in meters.
 *
 * deck.gl triangulates the faces of a 3D model (`_full3d`) in the projected
 * coordinates of the whole world, where a model 12 m wide spans only a few
 * ten-thousandths of a unit. The plane of a face is found from its area there, and
 * the area of a small face is lost to rounding: the face gets no triangles and
 * is left as a hole. Given meters from a point of the layer instead, deck.gl
 * triangulates what it is given, with no loss.
 *
 * deck.gl's meters are its own: it places an offset with the scale of its
 * projection at the origin and a correction for the distance north, from a
 * rounded circumference of the Earth. The positions are found by inverting
 * that, with the scales deck.gl gives, so that a face lands where it would
 * have landed in longitude and latitude.
 */

/** The Earth's radius in spherical Mercator, in meters: only to tell how wide a layer is. */
const EARTH_RADIUS = 6378137;

/**
 * The largest layer drawn this way, in meters across. deck.gl places meter
 * offsets with a second-order approximation of the projection, meant for the
 * surroundings of their origin, so a wider layer keeps its geographic
 * coordinates.
 * shortcut: a wider layer can still lose its smallest faces; draw it in several
 * frames if that shows.
 */
export const LOCAL_FRAME_MAX_METERS = 10_000;

export interface LocalFaces {
  /** Longitude and latitude the meters are measured from. */
  origin: [number, number];
  /** The faces with their positions in meters east, meters north and height. */
  faces: FeatureCollection;
  /** The face each local one was made from. */
  sourceOf: ReadonlyMap<Feature, Feature>;
}

/** Whether every position of the faces is finite, and their extent. */
function extentOf(faces: readonly Feature[]): [number, number, number, number] | null {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  for (const { geometry } of faces) {
    if (geometry?.type !== "Polygon") return null;
    for (const ring of geometry.coordinates) {
      for (const [lng, lat, z = 0] of ring) {
        if (!Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(z)) return null;
        minLng = Math.min(minLng, lng);
        maxLng = Math.max(maxLng, lng);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
      }
    }
  }
  return minLng <= maxLng ? [minLng, minLat, maxLng, maxLat] : null;
}

const cache = new WeakMap<FeatureCollection, LocalFaces | null>();

/**
 * The polygons of a layer's faces in meters from the center of the layer.
 *
 * @param faces - Polygon faces, in longitude, latitude and height in meters.
 * @param core - `@deck.gl/core`, which knows how it places meter offsets.
 * @returns The faces in meters, cached per collection so redraws keep the same
 *   buffers; null when something is not a polygon, a position is not finite,
 *   the layer is wider than {@link LOCAL_FRAME_MAX_METERS} or deck.gl can't
 *   tell its scales, and the faces are drawn as they are.
 */
export function localFaces(
  faces: FeatureCollection,
  core: GeoLibreDeckGL["core"] | undefined,
): LocalFaces | null {
  // Before the cache: a call that can't ask deck.gl says nothing about these faces.
  if (typeof core?.WebMercatorViewport !== "function") return null;
  if (cache.has(faces)) return cache.get(faces) ?? null;
  const result = buildLocalFaces(faces, core);
  cache.set(faces, result);
  return result;
}

function buildLocalFaces(
  faces: FeatureCollection,
  core: GeoLibreDeckGL["core"],
): LocalFaces | null {
  const extent = extentOf(faces.features);
  if (!extent) return null;
  const [minLng, minLat, maxLng, maxLat] = extent;
  const origin: [number, number] = [(minLng + maxLng) / 2, (minLat + maxLat) / 2];
  const radians = Math.PI / 180;
  const width = (maxLng - minLng) * EARTH_RADIUS * radians * Math.cos(origin[1] * radians);
  const height = (maxLat - minLat) * EARTH_RADIUS * radians;
  if (Math.max(width, height) > LOCAL_FRAME_MAX_METERS) return null;
  // What deck.gl does with an offset of x and y meters: world units of
  // x * (ux + vx * y) and y * (uy + vy * y), from the origin.
  const viewport = new core.WebMercatorViewport({
    longitude: origin[0],
    latitude: origin[1],
    zoom: 12,
    width: 1,
    height: 1,
  });
  // The second-order scales are there at an origin, though deck.gl's types leave them out.
  const scales = viewport.getDistanceScales(origin) as {
    unitsPerMeter: number[];
    unitsPerMeter2?: number[];
  };
  const [ux, uy] = scales.unitsPerMeter;
  const [vx, vy] = scales.unitsPerMeter2 ?? [0, 0];
  if (![ux, uy, vx, vy].every(Number.isFinite) || ux <= 0 || uy <= 0) return null;
  const [originX, originY] = viewport.projectFlat(origin);
  const toMeters = ([lng, lat, z = 0]: Position): Position => {
    const [worldX, worldY] = viewport.projectFlat([lng, lat]);
    const dx = worldX - originX;
    const dy = worldY - originY;
    // Solves vy * y * y + uy * y = dy for the smaller y, the one that is near dy / uy.
    const north = (2 * dy) / (uy + Math.sqrt(uy * uy + 4 * vy * dy));
    return [dx / (ux + vx * north), north, z];
  };
  const sourceOf = new Map<Feature, Feature>();
  const local = faces.features.map((face) => {
    // extentOf has refused any layer with something else.
    const geometry = face.geometry as Polygon;
    const copy: Feature = {
      ...face,
      geometry: {
        ...geometry,
        coordinates: geometry.coordinates.map((ring) => ring.map(toMeters)),
      },
    };
    sourceOf.set(copy, face);
    return copy;
  });
  return { origin, faces: { ...faces, features: local }, sourceOf };
}

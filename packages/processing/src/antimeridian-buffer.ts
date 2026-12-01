/**
 * Keep client-side buffers whole across the antimeridian.
 *
 * Local azimuthal buffering projects each feature onto an ellipsoidal
 * azimuthal plane centred on the midpoint of its coordinate extent, buffers it
 * there, and projects back with GeographicLib, which wraps every longitude into
 * ±180. Two things go wrong near the antimeridian (GeoLibre#3469):
 *
 * - A buffer that reaches across it comes back as one ring jumping from 179°
 *   to -179° and back, which renders as a band across the whole map.
 * - A feature already split at the antimeridian (Fiji, Russia, an Aleutian
 *   MultiPolygon) has a plain bounding box near 360° wide, so its "centre" lands
 *   on the far side of the planet and the projection distorts the buffer.
 *
 * {@link prepareAntimeridianInput} shifts such a feature onto one continuous
 * side before buffering, and {@link splitPolygonalAtAntimeridian} makes the
 * returned rings continuous again, closes a ring that went round a pole through
 * that pole, and cuts the result at ±180 into the parts RFC 7946 asks for.
 */

import intersect from "@turf/intersect";
import { featureCollection, polygon as turfPolygon } from "@turf/helpers";
import type { Feature, Geometry, MultiPolygon, Polygon, Position } from "geojson";
import { partLongitudeIntervals, shortestLongitudeExtent } from "@geolibre/core/worker-safe";

/** A longitude step larger than this between neighbours is read as a wrap. */
const WRAP_JUMP = 180;

/**
 * Map every position of a coordinate array through `fn`, keeping its shape.
 *
 * @param coordinates - Any GeoJSON coordinate array.
 * @param fn - Rewrites one position.
 */
function mapPositions<T>(coordinates: T, fn: (position: Position) => Position): T {
  if (!Array.isArray(coordinates)) return coordinates;
  if (typeof coordinates[0] === "number") return fn(coordinates as Position) as T;
  return coordinates.map((member) => mapPositions(member, fn)) as T;
}

/**
 * Rewrite every position of a geometry, descending into collections.
 *
 * @param geometry - The geometry to rewrite.
 * @param fn - Rewrites one position.
 */
function mapGeometry(geometry: Geometry, fn: (position: Position) => Position): Geometry {
  if (geometry.type === "GeometryCollection") {
    return { ...geometry, geometries: geometry.geometries.map((g) => mapGeometry(g, fn)) };
  }
  return { ...geometry, coordinates: mapPositions(geometry.coordinates, fn) } as Geometry;
}

/**
 * Shift the parts of a feature that sit just east of the antimeridian a full
 * turn east, so a feature split there (`[177, 180]` and `[-180, -178]`) becomes
 * one continuous shape (`[177, 182]`) whose bounding-box centre is where the
 * feature really is.
 *
 * @param feature - The feature about to be buffered.
 * @returns The feature to buffer (the input itself when nothing needed moving)
 *   and the longitude of its centre, which may exceed 180 once shifted.
 */
export function prepareAntimeridianInput(feature: Feature): {
  feature: Feature;
  referenceLon: number;
} {
  if (!feature.geometry) return { feature, referenceLon: 0 };
  const extent = shortestLongitudeExtent(partLongitudeIntervals(feature.geometry));
  if (!extent) return { feature, referenceLon: 0 };
  const referenceLon = (extent[0] + extent[1]) / 2;
  if (extent[1] <= 180) return { feature, referenceLon };
  const west = extent[0];
  const geometry = mapGeometry(feature.geometry, (position) =>
    position[0] < west ? [position[0] + 360, ...position.slice(1)] : position,
  );
  // Drop any stored `bbox`: turf takes the buffer's projection centre from
  // `@turf/bbox`, which returns a stored member verbatim, and the source's box
  // describes the unshifted coordinates.
  const shifted: Feature = { ...feature, geometry };
  delete shifted.bbox;
  delete geometry.bbox;
  return { feature: shifted, referenceLon };
}

/**
 * Make a ring's longitudes continuous: each step to the next position takes the
 * short way round, so a ring that crosses the antimeridian runs past ±180
 * instead of jumping to the other side. The first position is placed within
 * half a turn of `referenceLon`, so every ring of one buffer lands on the same
 * side.
 *
 * @param ring - A closed linear ring.
 * @param referenceLon - Longitude the ring should sit near.
 */
function unwrapRing(ring: readonly Position[], referenceLon: number): Position[] {
  const out: Position[] = [];
  let previous = Number.NaN;
  for (const position of ring) {
    let lon = position[0];
    if (Number.isNaN(previous)) {
      lon += Math.round((referenceLon - lon) / 360) * 360;
    } else {
      lon += Math.round((previous - lon) / 360) * 360;
    }
    previous = lon;
    out.push([lon, ...position.slice(1)]);
  }
  return out;
}

/**
 * Close a ring that went once round a pole. Unwrapped, such a ring ends a full
 * turn east or west of where it started; it bounds the cap around the pole, so
 * it is closed by running down to the pole, back along it, and up again.
 *
 * The closing edges are placed on an antimeridian the ring crosses, not at the
 * ring's first position: closed at its start (wherever turf began the ring,
 * e.g. near the Antarctic Peninsula), the cap spanned two world copies and was
 * cut into pieces meeting along that meridian, which drew as a sliver from the
 * pole (#3492). Closed on an antimeridian, the cap fits one world copy and the
 * only cut is at ±180, where the source polygon has its own seam.
 *
 * @param ring - An unwrapped, closed ring.
 * @returns The ring, closed through a pole when it needed to be.
 */
function closeAroundPole(ring: Position[]): Position[] {
  if (ring.length < 2) return ring;
  const first = ring[0];
  const last = ring[ring.length - 1];
  const turn = last[0] - first[0];
  if (Math.abs(turn) < WRAP_JUMP) return ring;
  let latitudeSum = 0;
  for (const position of ring) latitudeSum += position[1];
  const pole = latitudeSum < 0 ? -90 : 90;
  const rotated = rotateOntoAntimeridian(ring, turn);
  const start = rotated[0];
  const end = rotated[rotated.length - 1];
  return [...rotated, [end[0], pole], [start[0], pole], [start[0], start[1]]];
}

/**
 * Restart an unwrapped ring that winds once round a pole where it crosses an
 * antimeridian (a longitude of 180° plus a whole number of turns), so it runs
 * from that antimeridian to the same one a turn later.
 *
 * @param ring - An unwrapped, closed ring whose last position is `turn`
 *   degrees of longitude from its first.
 * @param turn - The ring's net change in longitude, about ±360.
 * @returns The restarted ring (open: it ends a turn from where it starts), or
 *   the ring itself when no edge crosses an antimeridian.
 */
function rotateOntoAntimeridian(ring: Position[], turn: number): Position[] {
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i];
    const b = ring[i + 1];
    // The antimeridian copies lie at 180 + 360k; find one strictly inside, or
    // at the far end of, this edge.
    const low = Math.min(a[0], b[0]);
    const high = Math.max(a[0], b[0]);
    const meridian = Math.floor((high - 180) / 360) * 360 + 180;
    if (meridian <= low || meridian > high) continue;
    const t = (meridian - a[0]) / (b[0] - a[0]);
    const lat = a[1] + t * (b[1] - a[1]);
    const crossing: Position = [meridian, lat];
    const shift = Math.round(turn / 360) * 360;
    // From the crossing round to the ring's end, then on through its start,
    // shifted a turn so the walk stays continuous, back to the crossing.
    const head = ring.slice(i + 1, ring.length - 1);
    const tail = ring.slice(0, i + 1).map((p) => [p[0] + shift, ...p.slice(1)]);
    return [crossing, ...head, ...tail, [meridian + shift, lat]];
  }
  return ring;
}

/**
 * Whether an edge runs along a pole, where its longitudes are arbitrary: a cap
 * around a pole is closed by such an edge, and it is not a wrap.
 */
function alongPole(a: Position, b: Position): boolean {
  return Math.abs(a[1]) === 90 && a[1] === b[1];
}

/** Whether any ring of a polygonal geometry needs unwrapping or cutting. */
function crossesAntimeridian(polygons: readonly Position[][][]): boolean {
  for (const rings of polygons) {
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const lon = ring[i][0];
        if (lon < -180 || lon > 180) return true;
        if (
          i > 0 &&
          Math.abs(lon - ring[i - 1][0]) > WRAP_JUMP &&
          !alongPole(ring[i - 1], ring[i])
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Cut an unwrapped polygon into the world copies it overlaps and shift each
 * piece back into ±180.
 *
 * @param rings - The polygon's rings, continuous and possibly past ±180.
 * @param out - Receives the resulting polygons.
 */
function cutIntoWorld(rings: Position[][], out: Position[][][]): void {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const position of rings[0]) {
    if (position[0] < min) min = position[0];
    if (position[0] > max) max = position[0];
  }
  if (min >= -180 && max <= 180) {
    out.push(rings);
    return;
  }
  const subject = turfPolygon(rings);
  for (let copy = Math.floor((min + 180) / 360); copy <= Math.floor((max + 180) / 360); copy++) {
    const offset = copy * 360;
    const box = turfPolygon([
      [
        [offset - 180, -90],
        [offset + 180, -90],
        [offset + 180, 90],
        [offset - 180, 90],
        [offset - 180, -90],
      ],
    ]);
    const piece = intersect(featureCollection([subject, box]))?.geometry;
    if (!piece) continue;
    const pieces = piece.type === "Polygon" ? [piece.coordinates] : piece.coordinates;
    for (const part of pieces) {
      out.push(
        part.map((ring) =>
          ring.map((position) => [
            // Clamp the cut edge exactly onto ±180 after shifting back.
            Math.max(-180, Math.min(180, position[0] - offset)),
            ...position.slice(1),
          ]),
        ),
      );
    }
  }
}

/**
 * The middle of a ring's longitude range.
 *
 * @param ring - An unwrapped ring.
 * @param fallback - Returned for an empty ring.
 */
function longitudeMiddle(ring: readonly Position[], fallback: number): number {
  if (ring.length === 0) return fallback;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const position of ring) {
    if (position[0] < min) min = position[0];
    if (position[0] > max) max = position[0];
  }
  return (min + max) / 2;
}

/**
 * Make a buffered polygon continuous across the antimeridian. The result is
 * still unwrapped (it may run past ±180), so two buffers of one feature, such
 * as the grown and eroded shapes of a two-sided buffer, can be combined in the
 * plane before {@link splitPolygonalAtAntimeridian} cuts them.
 *
 * @param geometry - A buffer result.
 * @param referenceLon - Longitude the buffered feature sits near.
 * @returns The continuous geometry, or the input when it needs no change.
 */
export function unwrapPolygonal(
  geometry: Polygon | MultiPolygon,
  referenceLon: number,
): Polygon | MultiPolygon {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  // Nothing to do when no ring crosses and every ring already sits on the
  // reference side; a part of a split feature that turf wrapped to the other
  // side (-179° for a reference of 179.5°) must still be moved across.
  const onReferenceSide = polygons.every((rings) =>
    rings.every((ring) => ring.length === 0 || Math.abs(ring[0][0] - referenceLon) <= 180),
  );
  if (!crossesAntimeridian(polygons) && onReferenceSide) return geometry;
  const unwrapped = polygons.map((rings) => {
    const outer = closeAroundPole(unwrapRing(rings[0] ?? [], referenceLon));
    // Unwrap each hole near the outer ring's middle, not near the reference: a
    // cap closed round a pole can sit a world copy away from the reference,
    // and a hole left behind would fall outside it and be dropped on cutting.
    const middle = longitudeMiddle(outer, referenceLon);
    return [outer, ...rings.slice(1).map((ring) => closeAroundPole(unwrapRing(ring, middle)))];
  });
  return geometry.type === "Polygon"
    ? { type: "Polygon", coordinates: unwrapped[0] }
    : { type: "MultiPolygon", coordinates: unwrapped };
}

/**
 * Cut a polygonal geometry whose rings run past ±180 (or jump across it) into
 * parts that each stay within ±180, the RFC 7946 form every renderer and tool
 * draws correctly. Geometry that already stays within ±180 without a jump is
 * returned unchanged.
 *
 * @param geometry - A buffer result, wrapped or unwrapped.
 * @param referenceLon - Longitude the buffered feature sits near; it decides
 *   which side a wrapped ring is unwrapped onto.
 */
export function splitPolygonalAtAntimeridian(
  geometry: Polygon | MultiPolygon,
  referenceLon: number,
): Polygon | MultiPolygon {
  const continuous = unwrapPolygonal(geometry, referenceLon);
  if (continuous === geometry) return geometry;
  const polygons =
    continuous.type === "Polygon" ? [continuous.coordinates] : continuous.coordinates;
  const out: Position[][][] = [];
  for (const rings of polygons) {
    // A ring needs four positions; anything shorter is a degenerate leftover,
    // and a polygon whose outer ring is one has nothing left to cut.
    if ((rings[0]?.length ?? 0) < 4) continue;
    cutIntoWorld(
      rings.filter((ring) => ring.length >= 4),
      out,
    );
  }
  if (out.length === 1) return { type: "Polygon", coordinates: out[0] };
  return { type: "MultiPolygon", coordinates: out };
}

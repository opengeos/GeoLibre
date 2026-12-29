import centroid from "@turf/centroid";
import { feature as turfFeature, featureCollection } from "@turf/helpers";
import type { Feature, FeatureCollection, Geometry, MultiPolygon, Polygon } from "geojson";
import {
  geodesicDistance,
  geodesicRadiusBounds,
  isLonLat,
  latLonBoxArea,
  withinGeodesicDistance,
} from "@geolibre/core/geodesic";
import { UnitSphereKdTree, chordSqToCentralAngle } from "./spatial-index";
import {
  antimeridianAwareBbox,
  getActiveEllipsoid,
  getActiveMeanRadiusMeters,
  partLongitudeIntervals,
  shortestLongitudeExtent,
  type GeoLibreLayer,
} from "@geolibre/core/worker-safe";
import {
  createGeoArrowNumericReader,
  geoArrowFeatureCoord,
  geoArrowHasDefinedProperty,
  geoArrowHasOwnProperty,
  geoArrowSubsetBBox,
  materializeSourceFeature,
  materializeSourceFeatures,
  readGeoArrowNumericColumn,
  resolveLayerVectorSource,
  partTurns,
  type LayerVectorSource,
} from "./geoarrow-input";
import type {
  FieldDirection,
  FieldNormalization,
  FieldWeight,
  ProcessingAlgorithm,
  ProcessingContext,
} from "./types";
import {
  DistanceMatrix,
  dbscan,
  empiricalVariogram,
  fitVariogram,
  gwr,
  hdbscan,
  krigingLeaveOneOut,
  ols,
  searchGwrBandwidth,
  type GwrKernel,
  type KrigingCrossValidation,
  type VariogramFit,
  type VariogramModel,
} from "./spatial-models";
import { parseTimestamp } from "./vector-tools";

/**
 * Spatial Statistics processing tools (issue #342): global and local Moran's I
 * (LISA), Getis-Ord Gi* hotspot analysis, kernel density estimation, average
 * nearest neighbor, Emerging Hot Spot Analysis over a space-time cube, and the
 * composite score builder for suitability and index analysis. These
 * run entirely client-side in TypeScript — the spatial-weights matrices and
 * statistics are implemented here, with conditional-permutation inference for
 * the autocorrelation measures (matching PySAL's pseudo p-value convention).
 * They are NOT sidecar-capable.
 */

/** O(n²)-bounded tools (weights/nearest-neighbor) cap features to stay snappy. */
const MAX_WEIGHTS_FEATURES = 5000;
/** Hard cap on KDE grid cells so a tiny cell size can't allocate forever. */
const MAX_KDE_CELLS = 40000;
/**
 * Mean radius of the project's active body in kilometres, for the haversine
 * helper. Read lazily so the KDE bandwidth distances are correct on the
 * Moon/Mars, not just Earth.
 */
function activeMeanRadiusKm(): number {
  return getActiveMeanRadiusMeters() / 1000;
}

/**
 * Kilometres per degree of latitude on the project's active body, on the same
 * sphere the haversine helper uses.
 */
function kmPerDegreeLat(): number {
  return (activeMeanRadiusKm() * Math.PI) / 180;
}

const WEIGHTS_TYPE_OPTIONS = [
  { value: "knn", label: "K nearest neighbors" },
  { value: "distance", label: "Distance band" },
];

function getLayer(ctx: ProcessingContext, paramId = "layer"): GeoLibreLayer | undefined {
  const layerId = ctx.parameters[paramId] as string | undefined;
  return ctx.layers.find((layer) => layer.id === layerId);
}

/** Great-circle distance between two lon/lat points, in kilometres. */
function haversineKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * activeMeanRadiusKm() * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Change the longitudes in place to lie on the shortest arc that holds them
 * all, so points on both sides of ±180° lie next to each other in a grid. The
 * arc may end past 180°. Points that don't get closer that way keep their
 * longitude.
 */
function joinAcrossAntimeridian(points: Array<{ lon: number }>): void {
  const arc = shortestLongitudeExtent(points.map(({ lon }): [number, number] => [lon, lon]));
  if (!arc) return;
  for (const point of points) {
    // The margin keeps a point at the start of the arc there when rounding puts it just before.
    point.lon -= 360 * Math.floor((point.lon - arc[0] + 1e-9) / 360);
  }
}

/** A grid cell with its longitudes within ±180°, in two parts if it lies across it. */
function cellGeometry(
  west: number,
  south: number,
  east: number,
  north: number,
): Polygon | MultiPolygon {
  const ring = (from: number, to: number) => [
    [
      [from, south],
      [to, south],
      [to, north],
      [from, north],
      [from, south],
    ],
  ];
  const turn = 360 * Math.floor((west + 180) / 360);
  // Just below 180° the sum above rounds up to a full turn.
  const start = Math.max(-180, west - turn);
  const end = east - turn;
  if (end <= 180) return { type: "Polygon", coordinates: ring(start, end) };
  return { type: "MultiPolygon", coordinates: [ring(start, 180), ring(-180, end - 360)] };
}

/** Standard-normal CDF via an Abramowitz-Stegun erf approximation. */
function normalCdf(z: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(z)) / Math.SQRT2);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(z * z) / 2);
  const cdfAbs = 0.5 * (1 + y);
  return z >= 0 ? cdfAbs : 1 - cdfAbs;
}

/** Two-sided normal p-value for a z-score. */
function twoSidedP(z: number): number {
  return 2 * (1 - normalCdf(Math.abs(z)));
}

/**
 * Relative spread of equal values that were computed in different ways: 0.3 and 0.1 + 0.2.
 * It reaches 1 at about 5.6e14, so whole numbers up to there always stay different.
 */
const EQUAL_VALUES_TOLERANCE = 8 * Number.EPSILON;

/**
 * Whether the values are all equal, apart from a few rounding steps. True when
 * there are none.
 *
 * Their variance does not tell: the mean of a hundred values of 0.1 is not 0.1
 * but 0.09999999999999998, so each of them is one (tiny) standard deviation above
 * it, and all of them come out as a hot spot.
 */
function allEqual(values: ArrayLike<number>): boolean {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    if (values[i] < min) min = values[i];
    if (values[i] > max) max = values[i];
  }
  return max - min <= EQUAL_VALUES_TOLERANCE * Math.max(Math.abs(min), Math.abs(max));
}

/**
 * Area-weighted centroid of a polygon or multipolygon in lon/lat, holes
 * subtracted: the planar centroid GeoDa and PySAL use. Null when the area is
 * zero. Turf's `centroid` is the mean of the vertices, which a finely drawn
 * stretch of boundary pulls toward itself: kilometres off for an irregular
 * municipality, sometimes outside it, so its neighbors would be the wrong ones.
 * Parts on both sides of ±180° count as next to each other, not as on opposite
 * sides of the map, which would put the centroid near 0°.
 */
function polygonCentroid(geometry: Polygon | MultiPolygon): [number, number] | null {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const turns = polygons.length > 1 ? partTurns(partLongitudeIntervals(geometry)) : null;
  let totalArea = 0;
  let weightedX = 0;
  let weightedY = 0;
  for (const [part, rings] of polygons.entries()) {
    // Each part sums relative to its own first vertex, which keeps precision for
    // small parts: raw lon/lat products round away most of their area.
    const [originX, originY] = rings[0][0];
    let signedArea = 0;
    let sumX = 0;
    let sumY = 0;
    rings.forEach((ring, index) => {
      // Shoelace sums: twice the signed area and the centroid numerators.
      let twiceArea = 0;
      let x = 0;
      let y = 0;
      for (let i = 0; i < ring.length; i++) {
        const [lon0, lat0] = ring[i];
        const [lon1, lat1] = ring[(i + 1) % ring.length];
        const x0 = lon0 - originX;
        const y0 = lat0 - originY;
        const x1 = lon1 - originX;
        const y1 = lat1 - originY;
        const cross = x0 * y1 - x1 * y0;
        twiceArea += cross;
        x += (x0 + x1) * cross;
        y += (y0 + y1) * cross;
      }
      // An outer ring adds and a hole subtracts, whichever way it winds.
      const weight = (index === 0 ? 1 : -1) * Math.sign(twiceArea);
      signedArea += (weight * twiceArea) / 2;
      sumX += (weight * x) / 6;
      sumY += (weight * y) / 6;
    });
    // Parts combine by area: a part's area times its centroid, back in lon/lat.
    totalArea += signedArea;
    weightedX += (originX + (turns?.[part] ?? 0)) * signedArea + sumX;
    weightedY += originY * signedArea + sumY;
  }
  if (!(Math.abs(totalArea) > 0)) return null;
  const lon = weightedX / totalArea;
  const point: [number, number] = [turns && lon > 180 ? lon - 360 : lon, weightedY / totalArea];
  return Number.isFinite(point[0]) && Number.isFinite(point[1]) ? point : null;
}

/** Whether every position of a geometry is a lon/lat (see `isLonLat`). */
function allLonLat(geometry: Geometry): boolean {
  if (geometry.type === "GeometryCollection") return geometry.geometries.every(allLonLat);
  const walk = (value: unknown): boolean =>
    Array.isArray(value) && typeof value[0] === "number"
      ? isLonLat(value as [number, number])
      : Array.isArray(value) && value.every(walk);
  return walk(geometry.coordinates);
}

/**
 * Representative lon/lat for each feature: the point itself, a polygon's
 * area-weighted centroid, or Turf's centroid for other geometries.
 * Returns null entries for features whose geometry can't be located,
 * including positions with a non-finite coordinate or a latitude beyond ±90°.
 */
function featureCoords(features: Feature[]): ([number, number] | null)[] {
  return features.map((feature) => {
    const geometry = feature.geometry;
    if (!geometry) return null;
    if (geometry.type === "Point") {
      const [lon, lat] = geometry.coordinates;
      return isLonLat([lon, lat]) ? [lon, lat] : null;
    }
    try {
      // A vertex beyond the poles would drag the centroid too, so such a
      // feature cannot be located. Inside the `try`, so a malformed geometry
      // is left out as before rather than failing the tool.
      if (!allLonLat(geometry)) return null;
      if (geometry.type === "Polygon" || geometry.type === "MultiPolygon") {
        try {
          const point = polygonCentroid(geometry);
          if (point) return isLonLat(point) ? point : null;
        } catch {
          // A malformed part (e.g. an empty first polygon): use Turf's centroid below.
        }
      }
      const [lon, lat] = centroid(feature).geometry.coordinates;
      return isLonLat([lon, lat]) ? [lon, lat] : null;
    } catch {
      return null;
    }
  });
}

/**
 * The subset of features that have both a locatable position and a finite
 * numeric value for `field`, plus the aligned feature indices, coordinates,
 * and value arrays.
 */
interface NumericSample {
  indices: number[];
  coords: [number, number][];
  values: number[];
}

function sampleNumericValue(raw: unknown): number | null {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === "boolean" ||
    (typeof raw === "string" && raw.trim() === "")
  ) {
    return null;
  }
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) ? value : null;
}

function weightNumericValue(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) ? value : null;
}

function nonNegativeWeightValue(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function collectNumericSampleFromSource(
  source: LayerVectorSource,
  field: string,
  parser: (raw: unknown) => number | null = sampleNumericValue,
): NumericSample {
  const out: NumericSample = { indices: [], coords: [], values: [] };
  if (source.geoarrow) {
    const batch = source.geoarrow;
    const readVal = createGeoArrowNumericReader(batch, field, parser);
    for (let index = 0; index < batch.featureCount; index++) {
      const value = readVal(index);
      if (value === null) continue;
      const position = geoArrowFeatureCoord(batch, index);
      if (!position) continue;
      out.indices.push(index);
      out.coords.push(position);
      out.values.push(value);
    }
    return out;
  }
  const features = source.geojson!.features;
  const coords = featureCoords(features);
  for (let index = 0; index < features.length; index++) {
    const position = coords[index];
    if (!position) continue;
    const value = parser(features[index].properties?.[field]);
    if (value === null) continue;
    out.indices.push(index);
    out.coords.push(position);
    out.values.push(value);
  }
  return out;
}

/**
 * Compute a padded squared 3D chord bound on the unit sphere for a maximum
 * central angle. Padding linear chord length rather than squared chord avoids
 * inflating short (centimeter-scale) searches while still absorbing trig and
 * ellipsoid rounding errors across all scales.
 */
function paddedSearchChordSq(maxAngleRad: number): number {
  if (maxAngleRad >= Math.PI) return 4.0001;
  const angle = Math.max(0, maxAngleRad);
  const chord = 2 * Math.sin(angle * 0.5);
  const padded = chord * (1 + 1e-9) + 1e-13;
  // Allow floating-point headroom above 4 so near-antipodal unit-sphere
  // embeddings (whose squared chord can round slightly past 4) reach exact checks.
  return Math.min(4.0001, padded * padded);
}

/**
 * Prepare normalized coordinates in `[-180, 180] x [-90, 90]` for unit-sphere
 * KD-tree indexing while keeping original coordinates for exact geodesic checks.
 *
 * Returns `null` when any coordinate has an extreme unwrapped longitude
 * (`|lon| > 3600`) or out-of-range latitude (`|lat| > 90`) where floating-point
 * reduction could lose sub-degree precision relative to `paddedSearchChordSq`,
 * signaling callers to fall back to the exact direct scan.
 */
function prepareIndexCoords(coords: readonly [number, number][]): [number, number][] | null {
  let needsNormalization = false;
  for (let i = 0; i < coords.length; i += 1) {
    const [lon, lat] = coords[i];
    if (Math.abs(lon) > 3600 || Math.abs(lat) > 90) return null;
    if (lon < -180 || lon > 180) needsNormalization = true;
  }
  if (!needsNormalization) return coords as [number, number][];
  const normalized: [number, number][] = new Array(coords.length);
  for (let i = 0; i < coords.length; i += 1) {
    const [lon, lat] = coords[i];
    const wrapped = lon < -180 || lon > 180 ? lon - Math.round(lon / 360) * 360 : lon;
    normalized[i] = [wrapped, lat];
  }
  return normalized;
}

/**
 * Neighbor index lists for a set of points (excludes self), by geodesic
 * distance on the active body's ellipsoid.
 *
 * Uses a 3D unit-sphere KD-tree ({@link UnitSphereKdTree}) combined with
 * central-angle ellipsoid bounds ({@link geodesicRadiusBounds}) to prune
 * distant pairs before measuring exact ellipsoidal distances, preserving
 * deterministic index-order tie-breaking. The positions must pass `isLonLat`,
 * as those from `featureCoords` do, so every distance and bound is finite.
 */
export function buildNeighbors(
  coords: [number, number][],
  type: string,
  k: number,
  thresholdKm: number,
): number[][] {
  const n = coords.length;
  const ellipsoid = getActiveEllipsoid();
  const bounds = geodesicRadiusBounds(ellipsoid);
  const { min, max } = bounds;
  const thresholdM = thresholdKm * 1000;
  const kk = Math.max(0, Math.min(Math.trunc(k), n - 1));
  if (type === "knn" && kk === 0) {
    return Array.from({ length: n }, () => []);
  }
  if (n <= 1) {
    return Array.from({ length: n }, () => []);
  }
  const indexCoords = prepareIndexCoords(coords);
  if (!indexCoords) {
    const direct: number[][] = [];
    if (type === "distance") {
      for (let i = 0; i < n; i += 1) {
        const within: number[] = [];
        for (let j = 0; j < n; j += 1) {
          if (i === j) continue;
          if (withinGeodesicDistance(coords[i], coords[j], thresholdM, ellipsoid, bounds)) {
            within.push(j);
          }
        }
        direct.push(within);
      }
      return direct;
    }
    for (let i = 0; i < n; i += 1) {
      const candidates: { j: number; d: number }[] = [];
      for (let j = 0; j < n; j += 1) {
        if (i === j) continue;
        candidates.push({ j, d: geodesicDistance(coords[i], coords[j], ellipsoid) });
      }
      candidates.sort((a, b) => a.d - b.d || a.j - b.j);
      direct.push(candidates.slice(0, kk).map((e) => e.j));
    }
    return direct;
  }
  const tree = new UnitSphereKdTree(indexCoords);
  const neighbors: number[][] = [];

  if (type === "distance") {
    const maxAngle = thresholdM <= 0 ? 0 : thresholdM / min;
    const maxChordSq = paddedSearchChordSq(maxAngle);
    for (let i = 0; i < n; i++) {
      const candidateIndices = tree.withinChordSq(i, maxChordSq, i);
      candidateIndices.sort((a, b) => a - b);
      const within: number[] = [];
      for (const j of candidateIndices) {
        if (withinGeodesicDistance(coords[i], coords[j], thresholdM, ellipsoid, bounds)) {
          within.push(j);
        }
      }
      neighbors.push(within);
    }
    return neighbors;
  }

  for (let i = 0; i < n; i++) {
    // The k-th smallest central angle gives an exact upper bound `cutoff` on
    // the k-th smallest ellipsoidal distance. Every point that can belong to
    // (or tie with) the true geodesic k-NN must have central angle <= cutoff / min.
    const kthChordSq = tree.kthNearestChordSq(i, kk, i);
    const kthAngle = chordSqToCentralAngle(kthChordSq);
    const cutoff = kthAngle * max;
    const maxAngle = cutoff / min;
    const searchChordSq = paddedSearchChordSq(maxAngle);
    const candidateIndices = tree.withinChordSq(i, searchChordSq, i);
    const candidates: { j: number; d: number }[] = [];
    for (const j of candidateIndices) {
      candidates.push({
        j,
        d: geodesicDistance(coords[i], coords[j], ellipsoid),
      });
    }
    // Sort by exact ellipsoidal distance with deterministic index-order tie-breaking.
    candidates.sort((a, b) => a.d - b.d || a.j - b.j);
    neighbors.push(candidates.slice(0, kk).map((e) => e.j));
  }
  return neighbors;
}

/**
 * Mean geodesic distance in metres from each point to its nearest neighbor,
 * accelerated by a 3D unit-sphere KD-tree with exact ellipsoidal verification.
 */
export function meanNearestNeighborDistance(coords: [number, number][]): number {
  const n = coords.length;
  if (n === 0) return NaN;
  if (n === 1) return Infinity;
  const ellipsoid = getActiveEllipsoid();
  const indexCoords = prepareIndexCoords(coords);
  if (!indexCoords) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      let nearest = Infinity;
      for (let j = 0; j < n; j += 1) {
        if (i === j) continue;
        const d = geodesicDistance(coords[i], coords[j], ellipsoid);
        if (d < nearest) nearest = d;
      }
      sum += nearest;
    }
    return sum / n;
  }
  const { min, max } = geodesicRadiusBounds(ellipsoid);
  const tree = new UnitSphereKdTree(indexCoords);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const nearestChordSq = tree.kthNearestChordSq(i, 1, i);
    if (!Number.isFinite(nearestChordSq)) {
      sum += Infinity;
      continue;
    }
    const bestUpper = chordSqToCentralAngle(nearestChordSq) * max;
    const maxAngle = bestUpper / min;
    const searchChordSq = paddedSearchChordSq(maxAngle);
    const candidateIndices = tree.withinChordSq(i, searchChordSq, i);
    let nearest = Infinity;
    for (const j of candidateIndices) {
      const d = geodesicDistance(coords[i], coords[j], ellipsoid);
      if (d < nearest) nearest = d;
    }
    sum += nearest;
  }
  return sum / n;
}

/** Fisher-Yates in place; uses Math.random (browser runtime, deterministic seeding not required). */
function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// -- shared parameter fragments ----------------------------------------------

const WEIGHTS_PARAMS = [
  {
    id: "weightsType",
    label: "Spatial weights",
    type: "select" as const,
    default: "knn",
    options: WEIGHTS_TYPE_OPTIONS,
    description: "How neighbors are defined for each feature.",
  },
  {
    id: "k",
    label: "Neighbors (k)",
    type: "number" as const,
    default: 8,
    min: 1,
    step: 1,
    visibleWhen: { param: "weightsType", in: ["knn"] },
  },
  {
    id: "threshold",
    label: "Distance band (km)",
    type: "number" as const,
    default: 10,
    min: 0,
    step: 1,
    visibleWhen: { param: "weightsType", in: ["distance"] },
  },
];

const PERMUTATIONS_PARAM = {
  id: "permutations",
  label: "Permutations",
  type: "number" as const,
  default: 999,
  min: 99,
  max: 9999,
  step: 1,
  description: "Random permutations for the pseudo p-value.",
};

/** Pull and sanitize the weights/permutation parameters shared by tools. */
function readWeightsParams(ctx: ProcessingContext): {
  type: string;
  k: number;
  threshold: number;
  permutations: number;
} {
  const type = (ctx.parameters.weightsType as string) || "knn";
  const k = Math.max(1, Math.round(Number(ctx.parameters.k) || 8));
  // Fall back to the declared tool default (10 km) only when the value is
  // missing/non-numeric — an explicit 0 is preserved (the parameter allows
  // min: 0). Clamp permutations to the declared [99, 9999] bounds, since
  // scripting callers can bypass the UI's input constraints.
  const thresholdRaw = Number(ctx.parameters.threshold);
  const threshold = Number.isFinite(thresholdRaw) ? Math.max(0, thresholdRaw) : 10;
  const permutations = Math.min(
    9999,
    Math.max(99, Math.round(Number(ctx.parameters.permutations) || 999)),
  );
  return { type, k, threshold, permutations };
}

// -- permutation tests -------------------------------------------------------

/**
 * Largest gap between two permuted Moran's I values that still counts as equal.
 * I is dimensionless (products of deviations over their mean square), so one
 * absolute tolerance serves every field, and rounding in the sums stays far below
 * it. A value this close to the mean has an I of 0 in practice, so it ties too.
 * Otherwise the sign of the rounding error would pick the side of each permutation.
 */
const PERMUTATION_TIE_TOLERANCE = 1e-9;

/**
 * Pseudo p value of an observed statistic: the share of permutations that are at
 * least as large, or at least as small, whichever are fewer.
 *
 * A permutation that gives the observed value again counts on both sides. With
 * counts or 0/1 data most of them do, and leaving them out of the lower tail
 * would give the most ordinary value the smallest p there is.
 */
function permutationPValue(observed: number, permutations: number, permuted: () => number): number {
  let atLeast = 0;
  let atMost = 0;
  for (let p = 0; p < permutations; p++) {
    const value = permuted();
    if (value >= observed - PERMUTATION_TIE_TOLERANCE) atLeast++;
    if (value <= observed + PERMUTATION_TIE_TOLERANCE) atMost++;
  }
  return (Math.min(atLeast, atMost) + 1) / (permutations + 1);
}

// -- Global Moran's I --------------------------------------------------------

export const globalMoransITool: ProcessingAlgorithm = {
  id: "global-morans-i",
  name: "Global Moran's I",
  description:
    "Measure overall spatial autocorrelation of a numeric attribute across the whole layer.",
  group: "Spatial Statistics",
  parameters: [
    {
      id: "layer",
      label: "Layer",
      type: "layer",
      required: true,
      geometryFilter: ["point", "polygon"],
    },
    { id: "field", label: "Value field", type: "field", required: true },
    ...WEIGHTS_PARAMS,
    PERMUTATIONS_PARAM,
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const field = ctx.parameters.field as string;
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const sample = collectNumericSampleFromSource(source, field);
    const n = sample.values.length;
    if (n < 3) {
      ctx.log(`Error: need at least 3 features with a numeric "${field}".`);
      return;
    }
    if (n > MAX_WEIGHTS_FEATURES) {
      ctx.log(
        `Error: ${n} features exceeds the ${MAX_WEIGHTS_FEATURES}-feature limit for weights.`,
      );
      return;
    }
    const { type, k, threshold, permutations } = readWeightsParams(ctx);
    const neighbors = buildNeighbors(sample.coords, type, k, threshold);

    const mean = sample.values.reduce((a, b) => a + b, 0) / n;
    const z = sample.values.map((v) => v - mean);
    const m2 = z.reduce((acc, zi) => acc + zi * zi, 0);
    if (allEqual(sample.values) || m2 === 0) {
      ctx.log("Error: the value field is constant; Moran's I is undefined.");
      return;
    }

    // Row-standardized weights: numerator = Σ_i z_i * mean(neighbor z); islands
    // (no neighbors) contribute 0 and are excluded from S0.
    const moran = (zArr: number[]): number => {
      let numerator = 0;
      let s0 = 0;
      for (let i = 0; i < n; i++) {
        const nb = neighbors[i];
        if (!nb.length) continue;
        let lag = 0;
        for (const j of nb) lag += zArr[j];
        lag /= nb.length;
        numerator += zArr[i] * lag;
        s0 += 1;
      }
      return s0 === 0 ? Number.NaN : (n / s0) * (numerator / m2);
    };

    const observed = moran(z);
    if (!Number.isFinite(observed)) {
      ctx.log("Error: no feature has any neighbor under these weights.");
      return;
    }
    const expected = -1 / (n - 1);

    // Standard (unconditional) permutation test: freely shuffle all values and
    // recompute I. (The conditional variant — holding z_i fixed — is used for
    // the per-feature local statistic below.)
    const permValues = z.slice();
    const pSim = permutationPValue(observed, permutations, () => {
      shuffle(permValues);
      return moran(permValues);
    });
    const pattern =
      pSim > 0.05
        ? "no significant spatial autocorrelation"
        : observed > expected
          ? "clustered (positive autocorrelation)"
          : "dispersed (negative autocorrelation)";

    ctx.log(`Global Moran's I for "${field}" (n=${n}):`);
    ctx.log(`  Moran's I:   ${observed.toFixed(4)}`);
    ctx.log(`  Expected I:  ${expected.toFixed(4)}`);
    ctx.log(`  p (sim):     ${pSim.toFixed(4)} (${permutations} permutations)`);
    ctx.log(`  Pattern:     ${pattern}`);
  },
};

// -- Local Moran's I (LISA) --------------------------------------------------

const QUADRANT_LABEL: Record<number, string> = {
  1: "High-High",
  2: "Low-High",
  3: "Low-Low",
  4: "High-Low",
};

export const localMoransITool: ProcessingAlgorithm = {
  id: "local-morans-i",
  name: "Local Moran's I (LISA)",
  description:
    "Per-feature clusters and outliers (High-High, Low-Low, High-Low, Low-High) with pseudo significance.",
  group: "Spatial Statistics",
  parameters: [
    {
      id: "layer",
      label: "Layer",
      type: "layer",
      required: true,
      geometryFilter: ["point", "polygon"],
    },
    { id: "field", label: "Value field", type: "field", required: true },
    ...WEIGHTS_PARAMS,
    PERMUTATIONS_PARAM,
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const field = ctx.parameters.field as string;
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const sample = collectNumericSampleFromSource(source, field);
    const n = sample.values.length;
    if (n < 3) {
      ctx.log(`Error: need at least 3 features with a numeric "${field}".`);
      return;
    }
    if (n > MAX_WEIGHTS_FEATURES) {
      ctx.log(
        `Error: ${n} features exceeds the ${MAX_WEIGHTS_FEATURES}-feature limit for weights.`,
      );
      return;
    }
    const { type, k, threshold, permutations } = readWeightsParams(ctx);
    const neighbors = buildNeighbors(sample.coords, type, k, threshold);

    const mean = sample.values.reduce((a, b) => a + b, 0) / n;
    const z = sample.values.map((v) => v - mean);
    const m2 = z.reduce((acc, zi) => acc + zi * zi, 0) / n;
    if (allEqual(sample.values) || m2 === 0) {
      ctx.log("Error: the value field is constant; LISA is undefined.");
      return;
    }

    const out = materializeSourceFeatures(source, sample.indices);
    let significant = 0;
    // Index pool reused for conditional permutation (sample neighbors from the
    // other n-1 values, holding z_i fixed).
    const pool: number[] = [];
    for (let i = 0; i < n; i++) {
      const nb = neighbors[i];
      const props = out[i].properties as Record<string, unknown>;
      if (!nb.length) {
        props[`${field}_lisa_I`] = null;
        props[`${field}_lisa_p`] = null;
        props[`${field}_lisa_q`] = null;
        props[`${field}_lisa_cluster`] = "Not significant";
        continue;
      }
      let lagSum = 0;
      for (const j of nb) lagSum += z[j];
      const lag = lagSum / nb.length;
      const localI = (z[i] / m2) * lag;

      // Conditional permutation of the neighbor set.
      pool.length = 0;
      for (let j = 0; j < n; j++) if (j !== i) pool.push(j);
      const deg = nb.length;
      const pSim = permutationPValue(localI, permutations, () => {
        // Partial Fisher-Yates: draw `deg` indices from the pool.
        let permLagSum = 0;
        for (let s = 0; s < deg; s++) {
          const r = s + Math.floor(Math.random() * (pool.length - s));
          [pool[s], pool[r]] = [pool[r], pool[s]];
          permLagSum += z[pool[s]];
        }
        return (z[i] / m2) * (permLagSum / deg);
      });

      const quadrant = z[i] > 0 ? (lag > 0 ? 1 : 4) : lag > 0 ? 2 : 3;
      const isSig = pSim <= 0.05;
      if (isSig) significant++;

      props[`${field}_lisa_I`] = Number(localI.toFixed(6));
      props[`${field}_lisa_p`] = Number(pSim.toFixed(4));
      props[`${field}_lisa_q`] = quadrant;
      props[`${field}_lisa_cluster`] = isSig ? QUADRANT_LABEL[quadrant] : "Not significant";
    }

    ctx.log(
      `Local Moran's I for "${field}": ${significant} of ${n} features significant (p ≤ 0.05).`,
    );
    ctx.addResultLayer?.(`${layer.name} — LISA (${field})`, featureCollection(out));
  },
};

// -- Getis-Ord Gi* -----------------------------------------------------------

/** ArcGIS-style Gi_Bin: signed confidence level (-3..3, 0 = not significant). */
function giBin(zScore: number): { bin: number; label: string } {
  const abs = Math.abs(zScore);
  const sign = zScore >= 0 ? "Hot spot" : "Cold spot";
  if (abs >= 2.576) return { bin: zScore >= 0 ? 3 : -3, label: `${sign} 99%` };
  if (abs >= 1.96) return { bin: zScore >= 0 ? 2 : -2, label: `${sign} 95%` };
  if (abs >= 1.645) return { bin: zScore >= 0 ? 1 : -1, label: `${sign} 90%` };
  return { bin: 0, label: "Not significant" };
}

export const getisOrdTool: ProcessingAlgorithm = {
  id: "getis-ord-gi",
  name: "Getis-Ord Gi* hotspots",
  description:
    "Identify statistically significant hot spots and cold spots of a numeric attribute.",
  group: "Spatial Statistics",
  parameters: [
    {
      id: "layer",
      label: "Layer",
      type: "layer",
      required: true,
      geometryFilter: ["point", "polygon"],
    },
    { id: "field", label: "Value field", type: "field", required: true },
    ...WEIGHTS_PARAMS,
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const field = ctx.parameters.field as string;
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const sample = collectNumericSampleFromSource(source, field);
    const n = sample.values.length;
    if (n < 3) {
      ctx.log(`Error: need at least 3 features with a numeric "${field}".`);
      return;
    }
    if (n > MAX_WEIGHTS_FEATURES) {
      ctx.log(
        `Error: ${n} features exceeds the ${MAX_WEIGHTS_FEATURES}-feature limit for weights.`,
      );
      return;
    }
    const { type, k, threshold } = readWeightsParams(ctx);
    const neighbors = buildNeighbors(sample.coords, type, k, threshold);

    const x = sample.values;
    const mean = x.reduce((a, b) => a + b, 0) / n;
    const variance = x.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n;
    const s = Math.sqrt(variance);
    if (allEqual(x) || s === 0) {
      ctx.log("Error: the value field is constant; Gi* is undefined.");
      return;
    }

    const out = materializeSourceFeatures(source, sample.indices);
    const counts = { hot: 0, cold: 0 };
    for (let i = 0; i < n; i++) {
      // Gi* includes the focal feature itself (binary weights).
      const members = [i, ...neighbors[i]];
      const w = members.length;
      let sumWx = 0;
      for (const j of members) sumWx += x[j];
      const numerator = sumWx - mean * w;
      const denominator = s * Math.sqrt((n * w - w * w) / (n - 1)) || Number.NaN;
      const zScore = numerator / denominator;
      const props = out[i].properties as Record<string, unknown>;
      if (!Number.isFinite(zScore)) {
        props[`${field}_gi_z`] = null;
        props[`${field}_gi_p`] = null;
        props[`${field}_gi_bin`] = 0;
        props[`${field}_gi_class`] = "Not significant";
        continue;
      }
      const p = twoSidedP(zScore);
      const { bin, label } = giBin(zScore);
      if (bin > 0) counts.hot++;
      else if (bin < 0) counts.cold++;
      props[`${field}_gi_z`] = Number(zScore.toFixed(4));
      props[`${field}_gi_p`] = Number(p.toFixed(4));
      props[`${field}_gi_bin`] = bin;
      props[`${field}_gi_class`] = label;
    }

    ctx.log(
      `Getis-Ord Gi* for "${field}": ${counts.hot} hot-spot, ${counts.cold} cold-spot features (n=${n}).`,
    );
    ctx.addResultLayer?.(`${layer.name} — Gi* (${field})`, featureCollection(out));
  },
};

// -- Average nearest neighbor ------------------------------------------------

export const averageNearestNeighborTool: ProcessingAlgorithm = {
  id: "average-nearest-neighbor",
  name: "Average nearest neighbor",
  description:
    "Test whether points are clustered, dispersed, or randomly distributed (ANN ratio + z-score).",
  group: "Spatial Statistics",
  parameters: [
    {
      id: "layer",
      label: "Point layer",
      type: "layer",
      required: true,
      geometryFilter: ["point"],
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const locatedIndices: number[] = [];
    const coords: [number, number][] = [];
    if (source.geoarrow) {
      const batch = source.geoarrow;
      for (let i = 0; i < batch.featureCount; i++) {
        const position = geoArrowFeatureCoord(batch, i);
        if (!position) continue;
        locatedIndices.push(i);
        coords.push(position);
      }
    } else {
      const positions = featureCoords(source.geojson!.features);
      for (let i = 0; i < positions.length; i++) {
        const position = positions[i];
        if (!position) continue;
        locatedIndices.push(i);
        coords.push(position);
      }
    }
    const n = coords.length;
    if (n < 2) {
      ctx.log("Error: need at least 2 points.");
      return;
    }
    if (n > MAX_WEIGHTS_FEATURES) {
      ctx.log(`Error: ${n} points exceeds the ${MAX_WEIGHTS_FEATURES}-point limit.`);
      return;
    }

    // Mean observed nearest-neighbor distance (metres).
    const observedMean = meanNearestNeighborDistance(coords);

    // Study area = bounding-box area (m²) of the input extent, over the features
    // measured above, so one left out by `featureCoords` cannot stretch it.
    // A layer on both sides of ±180° gets the box across it, not one around the
    // globe, which would make any points look clustered.
    let extentBox = source.geoarrow ? geoArrowSubsetBBox(source.geoarrow, locatedIndices) : null;
    if (!extentBox || extentBox[2] - extentBox[0] > 180) {
      extentBox = antimeridianAwareBbox(
        featureCollection(
          source.geojson
            ? locatedIndices.map((i) => source.geojson!.features[i])
            : materializeSourceFeatures(source, locatedIndices),
        ),
      );
    }
    if (!extentBox) {
      ctx.log("Error: the layer has no usable extent.");
      return;
    }
    const [west, south, east, north] = extentBox;
    // The box is bounded by parallels, as Turf's formula assumed, so it is
    // measured with the exact zone area rather than as a ring of geodesics:
    // those would cut inside the parallels and, for an extent wider than 180°,
    // take the short way round. It is on the active body's ellipsoid, like the
    // distances above, so the NN ratio is meaningful off Earth too
    // (GeoLibre#1128).
    const studyArea = latLonBoxArea(west, south, east, north);
    if (!(studyArea > 0)) {
      ctx.log("Error: the point extent has zero area (all points coincide).");
      return;
    }
    const density = n / studyArea;
    const expectedMean = 0.5 / Math.sqrt(density);
    const ratio = observedMean / expectedMean;
    const se = 0.26136 / Math.sqrt(n * density);
    const zScore = (observedMean - expectedMean) / se;
    const p = twoSidedP(zScore);
    const pattern =
      p > 0.05 ? "random (no significant pattern)" : ratio < 1 ? "clustered" : "dispersed";

    ctx.log(`Average nearest neighbor (n=${n}):`);
    ctx.log(`  Observed mean distance: ${observedMean.toFixed(2)} m`);
    ctx.log(`  Expected mean distance: ${expectedMean.toFixed(2)} m`);
    ctx.log(`  NN ratio:               ${ratio.toFixed(4)}`);
    ctx.log(`  z-score:                ${zScore.toFixed(4)}`);
    ctx.log(`  p-value:                ${p.toFixed(4)}`);
    ctx.log(`  Pattern:                ${pattern}`);
  },
};

// -- Kernel density estimation ----------------------------------------------

export const kernelDensityTool: ProcessingAlgorithm = {
  id: "kernel-density",
  name: "Kernel density (heatmap)",
  description: "Estimate a density surface from points as a grid of cells, using a quartic kernel.",
  group: "Spatial Statistics",
  parameters: [
    {
      id: "layer",
      label: "Point layer",
      type: "layer",
      required: true,
      geometryFilter: ["point"],
    },
    {
      id: "weightField",
      label: "Weight field (optional)",
      type: "field",
      description: "Numeric field weighting each point; blank = equal weight.",
    },
    {
      id: "bandwidth",
      label: "Search radius / bandwidth (km)",
      type: "number",
      default: 5,
      min: 0,
      step: 0.5,
      required: true,
    },
    {
      id: "cellSize",
      label: "Cell size (km)",
      type: "number",
      default: 1,
      min: 0,
      step: 0.5,
      required: true,
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const weightField = (ctx.parameters.weightField as string) || "";
    const bandwidth = Number(ctx.parameters.bandwidth);
    const cellSize = Number(ctx.parameters.cellSize);
    if (!(bandwidth > 0) || !(cellSize > 0)) {
      ctx.log("Error: bandwidth and cell size must be positive.");
      return;
    }

    const points: { lon: number; lat: number; weight: number }[] = [];
    if (source.geoarrow) {
      const batch = source.geoarrow;
      const readWeight = weightField
        ? createGeoArrowNumericReader(batch, weightField, nonNegativeWeightValue)
        : null;
      for (let index = 0; index < batch.featureCount; index++) {
        const position = geoArrowFeatureCoord(batch, index);
        if (!position) continue;
        let weight = 1;
        if (readWeight) {
          const value = readWeight(index);
          if (value === null) continue;
          weight = value;
        }
        points.push({ lon: position[0], lat: position[1], weight });
      }
    } else {
      const features = source.geojson!.features;
      const allCoords = featureCoords(features);
      features.forEach((feature, index) => {
        const position = allCoords[index];
        if (!position) return;
        let weight = 1;
        if (weightField) {
          const raw = feature.properties?.[weightField];
          const value = typeof raw === "number" ? raw : Number(raw);
          // Skip non-finite and negative weights: a negative kernel contribution
          // would cancel density and could silently zero out a cell.
          if (!Number.isFinite(value) || value < 0) return;
          weight = value;
        }
        points.push({ lon: position[0], lat: position[1], weight });
      });
    }
    if (points.length > MAX_WEIGHTS_FEATURES) {
      ctx.log(
        `Error: ${points.length} points exceeds the ${MAX_WEIGHTS_FEATURES}-point limit. The grid loop is O(cells × points); reduce the input size.`,
      );
      return;
    }
    if (!points.length) {
      ctx.log("Error: no usable points in the layer.");
      return;
    }

    joinAcrossAntimeridian(points);

    // Build a grid over the extent of the points used, so one left out above
    // cannot stretch it, padded by one bandwidth so the kernel tails near the
    // edges are represented.
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const { lon, lat } of points) {
      if (lon < west) west = lon;
      if (lon > east) east = lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
    }
    const toRad = Math.PI / 180;
    const kmPerDegLat = kmPerDegreeLat();
    const padLat = bandwidth / kmPerDegLat;
    // A circle spans the most degrees of longitude around the point nearest a
    // pole: asin(sin r / cos lat) to each side, or all of them once it holds the
    // pole.
    const poleward = Math.max(Math.abs(south), Math.abs(north));
    const padLon =
      poleward + padLat < 90
        ? Math.asin(Math.min(1, Math.sin(padLat * toRad) / Math.cos(poleward * toRad))) / toRad
        : 180;
    const minLon = west - padLon;
    const maxLon = Math.min(east + padLon, minLon + 360);
    const minLat = Math.max(south - padLat, -90);
    const maxLat = Math.min(north + padLat, 90);
    // Every row has the width a cell takes at the grid's middle latitude, so cells
    // are narrower on the ground toward a pole. That latitude stays below 90° even
    // for a point on a pole, so the width is finite.
    const kmPerDegLon = kmPerDegLat * Math.cos(((minLat + maxLat) / 2) * toRad);
    const cellLon = cellSize / kmPerDegLon;
    const cellLat = cellSize / kmPerDegLat;
    const cols = Math.max(1, Math.ceil((maxLon - minLon) / cellLon));
    const rows = Math.max(1, Math.ceil((maxLat - minLat) / cellLat));
    if (cols * rows > MAX_KDE_CELLS) {
      ctx.log(
        `Error: ${cols}×${rows} = ${
          cols * rows
        } cells exceeds the ${MAX_KDE_CELLS}-cell limit. Increase the cell size or reduce the bandwidth.`,
      );
      return;
    }

    // Quartic (biweight) kernel; the 3/(π h²) factor makes it a proper 2D
    // density that integrates to the point weight.
    const norm = 3 / (Math.PI * bandwidth * bandwidth);
    const cells: Feature<Geometry>[] = [];
    let maxDensity = 0;
    for (let r = 0; r < rows; r++) {
      const cellSouth = minLat + r * cellLat;
      const cellNorth = Math.min(cellSouth + cellLat, 90);
      const centerLat = (cellSouth + cellNorth) / 2;
      for (let c = 0; c < cols; c++) {
        const cellWest = minLon + c * cellLon;
        // A grid around a pole ends where it began, not on top of its first column.
        const cellEast = Math.min(cellWest + cellLon, minLon + 360);
        const centerLon = (cellWest + cellEast) / 2;
        let density = 0;
        for (const point of points) {
          const d = haversineKm(centerLon, centerLat, point.lon, point.lat);
          if (d >= bandwidth) continue;
          const u = d / bandwidth;
          density += point.weight * norm * (1 - u * u) ** 2;
        }
        if (density <= 0) continue;
        if (density > maxDensity) maxDensity = density;
        cells.push(
          turfFeature(cellGeometry(cellWest, cellSouth, cellEast, cellNorth), { density }),
        );
      }
    }

    if (!cells.length) {
      ctx.log("No density produced — every cell is empty. Increase the bandwidth.");
      return;
    }
    // Add a normalized 0..1 density for easy styling. It comes from the unrounded
    // density, which keeps significant digits rather than decimals: a density per
    // km² gets tiny as the bandwidth grows (1e-6 for one point at 1000 km), so a
    // fixed number of decimals would leave a few steps, or 0.
    for (const cell of cells) {
      const props = cell.properties as Record<string, number>;
      props.density_norm = Number((props.density / maxDensity).toFixed(6));
      props.density = Number(props.density.toPrecision(6));
    }

    ctx.log(
      `Kernel density: ${cells.length} non-empty cells over a ${cols}×${rows} grid (${points.length} points).`,
    );
    ctx.addResultLayer?.(
      `${layer.name} — Kernel density`,
      featureCollection(cells) as FeatureCollection,
    );
  },
};

// -- Emerging Hot Spot Analysis (space-time cube) ----------------------------

/**
 * Milliseconds per supported time-step unit. Months/years are intentionally
 * omitted: they are not a fixed duration, and a fishnet cube needs uniform time
 * steps. Use days/weeks for those ranges.
 */
const TIME_STEP_MS: Record<string, number> = {
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000,
};

/** Critical z for a two-sided test at each confidence level. */
const CONFIDENCE_CRIT: Record<string, number> = {
  "90": 1.645,
  "95": 1.96,
  "99": 2.576,
};

/** Two-sided alpha matching a confidence level, for the Mann-Kendall trend. */
const CONFIDENCE_ALPHA: Record<string, number> = {
  "90": 0.1,
  "95": 0.05,
  "99": 0.01,
};

/** Cap on space-time bins (cols × rows × time steps) to bound the Gi* sweep. */
const MAX_STCUBE_BINS = 2_000_000;
/** Cap on input points so aggregation can't exhaust memory. */
const MAX_STCUBE_POINTS = 1_000_000;
/**
 * Cap on time steps, independent of the bins cap. `mannKendall` is O(steps²)
 * per cell, and the bins cap alone does not bound `timeSteps` — a coarse grid
 * with fine time granularity could push it into the millions and freeze the
 * (synchronous) run. 1000 steps is far more than any real trend analysis needs
 * (1000 daily steps ≈ 2.7 years) and keeps the per-cell trend test cheap.
 */
const MAX_STCUBE_STEPS = 1000;

/**
 * Share of a full step the trailing time step must cover to stand on its own.
 * A shorter trailing step is folded into the one before it.
 */
const MIN_TRAILING_STEP_FRACTION = 0.5;

/**
 * The coarsest of whole days or whole hours that every event's offset from the
 * earliest event is a multiple of, else 0 (continuous timestamps).
 *
 * Date-only data ("2025-03-04") is daily: its last timestamp stands for that
 * whole day, not an instant, which {@link spaceTimeCubeSteps} needs to know to
 * measure how much of the final step the data really covers. Instants that all
 * share one time of day (every event at 03:00) look the same and also count
 * as daily, so their trailing step reads up to a day fuller than it is.
 *
 * @param times Event timestamps in ms.
 * @param minTime The earliest of `times`.
 * @returns 86 400 000, 3 600 000, or 0.
 */
export function timestampResolutionMs(times: Iterable<number>, minTime: number): number {
  let daily = true;
  let hourly = true;
  for (const t of times) {
    const offset = t - minTime;
    if (daily && offset % TIME_STEP_MS.days !== 0) daily = false;
    if (hourly && offset % TIME_STEP_MS.hours !== 0) hourly = false;
    if (!hourly) return 0;
  }
  return daily ? TIME_STEP_MS.days : TIME_STEP_MS.hours;
}

/**
 * Number of equal time steps for a space-time cube spanning `spanMs`.
 *
 * Steps start at the earliest event, so the last one usually covers only the
 * remainder of the span. A sliver of a step (a year of data in weekly steps
 * leaves a one-day 53rd week) holds a handful of events against an otherwise
 * empty slice, which makes every cell with a late event read as a "New Hot
 * Spot" with the same final z-score (issue #3472). When the trailing step
 * covers less than {@link MIN_TRAILING_STEP_FRACTION} of a step and at least
 * two steps remain without it, it is merged into the step before (the caller
 * clamps those events into the last kept step).
 *
 * @param spanMs Time from the earliest to the latest event, in ms.
 * @param stepMs Length of one time step, in ms.
 * @param resolutionMs How long each timestamp stands for (from
 *   {@link timestampResolutionMs}); 0 for instants. Capped at one step.
 * @returns The step count, whether a short trailing step was merged, and the
 *   share of a step the trailing remainder covered.
 */
export function spaceTimeCubeSteps(
  spanMs: number,
  stepMs: number,
  resolutionMs = 0,
): { timeSteps: number; mergedTrailing: boolean; trailingFraction: number } {
  const resolution = Math.min(Math.max(0, resolutionMs), stepMs);
  // The latest event falls in the last step; how much of that step the data
  // covers is its offset into the step plus the span its timestamp stands for.
  const steps = Math.floor(spanMs / stepMs) + 1;
  const covered = spanMs - (steps - 1) * stepMs + resolution;
  const trailingFraction = Math.min(1, covered / stepMs);
  if (steps > 2 && trailingFraction < MIN_TRAILING_STEP_FRACTION) {
    return { timeSteps: steps - 1, mergedTrailing: true, trailingFraction };
  }
  return { timeSteps: steps, mergedTrailing: false, trailingFraction };
}

interface MannKendall {
  s: number;
  tau: number;
  z: number;
  p: number;
}

/**
 * Largest gap between two Gi* z-scores that still counts as equal. A cell that is
 * just as hot in two steps gets the same z-score, but the sums behind it round
 * differently when the other events lie in other cells. That noise stays below 1e-11
 * in the largest cube. A wider gap would hide real rises next to one very large weight,
 * which makes all z-scores close to each other.
 */
const Z_SCORE_TIE_TOLERANCE = 1e-11;

/**
 * The rank of each value, from 0. Values share a rank when they are at most
 * `tolerance` (an absolute difference) above the lowest value with that rank.
 */
function denseRanks(values: number[], tolerance: number): number[] {
  const order = values.map((_, index) => index).sort((a, b) => values[a] - values[b]);
  const ranks = new Array<number>(values.length).fill(0);
  let rank = 0;
  let lowest = values[order[0]];
  for (const index of order) {
    if (values[index] - lowest > tolerance) {
      rank++;
      lowest = values[index];
    }
    ranks[index] = rank;
  }
  return ranks;
}

/**
 * Sum of `term(value)` over the values, with Kahan's compensation. A plain sum
 * loses a little with every addition: over a hundred thousand cells that is
 * enough to move a Gi* z-score by more than {@link Z_SCORE_TIE_TOLERANCE}.
 */
function compensatedSum(values: ArrayLike<number>, term: (value: number) => number): number {
  let sum = 0;
  let lost = 0;
  for (let i = 0; i < values.length; i++) {
    const next = term(values[i]) - lost;
    const total = sum + next;
    lost = total - sum - next;
    sum = total;
  }
  return sum;
}

/**
 * Mann-Kendall trend test on an ordered series, with the standard tie
 * correction to the variance of S and the continuity correction on Z. Returns
 * S, Kendall's tau (S over the number of pairs), the normal Z, and its
 * two-sided p-value. A series shorter than 3 has no meaningful trend (Z = 0).
 * The S sum is O(n²); callers keep n bounded (see {@link MAX_STCUBE_STEPS}).
 */
function mannKendall(series: number[]): MannKendall {
  const n = series.length;
  if (n < 3) return { s: 0, tau: 0, z: 0, p: 1 };
  let s = 0;
  for (let i = 0; i < n - 1; i++) {
    for (let j = i + 1; j < n; j++) {
      const diff = series[j] - series[i];
      s += diff > 0 ? 1 : diff < 0 ? -1 : 0;
    }
  }
  // Tie correction: group equal values and subtract their contribution.
  const ties = new Map<number, number>();
  for (const v of series) ties.set(v, (ties.get(v) ?? 0) + 1);
  let tieTerm = 0;
  for (const t of ties.values()) tieTerm += t * (t - 1) * (2 * t + 5);
  const varS = (n * (n - 1) * (2 * n + 5) - tieTerm) / 18;
  let z = 0;
  if (varS > 0) {
    if (s > 0) z = (s - 1) / Math.sqrt(varS);
    else if (s < 0) z = (s + 1) / Math.sqrt(varS);
  }
  const pairs = (n * (n - 1)) / 2;
  const tau = pairs > 0 ? s / pairs : 0;
  return { s, tau, z, p: twoSidedP(z) };
}

/**
 * Classify a cell's per-time-step Gi* z-score series into an ArcGIS-style
 * emerging-hot-spot pattern. `crit` is the significance threshold for a bin to
 * count as a significant hot/cold spot; `mk` is the Mann-Kendall trend of the
 * z-series; `alpha` its significance. Returns a label and a signed bin code
 * (positive = hot family, negative = cold family, 0 = no pattern) for styling.
 */
export function emergingPattern(
  zSeries: number[],
  crit: number,
  mk: MannKendall,
  alpha: number,
): { pattern: string; bin: number } {
  const n = zSeries.length;
  const hot = zSeries.map((z) => z >= crit);
  const cold = zSeries.map((z) => z <= -crit);
  const hotCount = hot.filter(Boolean).length;
  const coldCount = cold.filter(Boolean).length;
  const finalHot = hot[n - 1];
  const finalCold = cold[n - 1];
  const trendUp = mk.p < alpha && mk.s > 0;
  const trendDown = mk.p < alpha && mk.s < 0;

  // Length of the significant run ending at the final step (for New/Consecutive).
  const trailingRun = (flags: boolean[]): number => {
    let run = 0;
    for (let i = flags.length - 1; i >= 0 && flags[i]; i--) run++;
    return run;
  };

  if (finalHot) {
    const run = trailingRun(hot);
    // The ≥90% "persistent family" takes priority: ArcGIS defines Oscillating
    // only for locations that are significant hot spots in < 90% of time steps,
    // so a cell hot in ≥90% of steps stays Persistent/Intensifying/Diminishing
    // even if it had a stray significant-cold bin earlier in its history.
    if (hotCount / n >= 0.9) {
      if (trendUp) return { pattern: "Intensifying Hot Spot", bin: 4 };
      if (trendDown) return { pattern: "Diminishing Hot Spot", bin: 4 };
      return { pattern: "Persistent Hot Spot", bin: 3 };
    }
    if (coldCount > 0) return { pattern: "Oscillating Hot Spot", bin: 2 };
    if (run === 1 && hotCount === 1) return { pattern: "New Hot Spot", bin: 1 };
    if (run === hotCount) return { pattern: "Consecutive Hot Spot", bin: 2 };
    return { pattern: "Sporadic Hot Spot", bin: 1 };
  }
  if (finalCold) {
    const run = trailingRun(cold);
    if (coldCount / n >= 0.9) {
      if (trendDown) return { pattern: "Intensifying Cold Spot", bin: -4 };
      if (trendUp) return { pattern: "Diminishing Cold Spot", bin: -4 };
      return { pattern: "Persistent Cold Spot", bin: -3 };
    }
    if (hotCount > 0) return { pattern: "Oscillating Cold Spot", bin: -2 };
    if (run === 1 && coldCount === 1) return { pattern: "New Cold Spot", bin: -1 };
    if (run === coldCount) return { pattern: "Consecutive Cold Spot", bin: -2 };
    return { pattern: "Sporadic Cold Spot", bin: -1 };
  }
  // Final step is not significant: it may still be a historical hot/cold spot.
  if (hotCount / n >= 0.9) return { pattern: "Historical Hot Spot", bin: 1 };
  if (coldCount / n >= 0.9) return { pattern: "Historical Cold Spot", bin: -1 };
  return { pattern: "No Pattern Detected", bin: 0 };
}

export const emergingHotSpotTool: ProcessingAlgorithm = {
  id: "emerging-hot-spot",
  name: "Emerging Hot Spot (space-time cube)",
  description:
    "Build a space-time cube from timestamped points (a fishnet grid × equal time steps) and classify each cell as a new, intensifying, persistent, diminishing, sporadic, oscillating, or historical hot/cold spot. Runs Getis-Ord Gi* per time slice, then a Mann-Kendall trend test on each cell's Gi* series. Client-side, like ArcGIS Emerging Hot Spot Analysis.",
  group: "Spatial Statistics",
  parameters: [
    {
      id: "layer",
      label: "Point layer",
      type: "layer",
      required: true,
      geometryFilter: ["point"],
    },
    {
      id: "timeField",
      label: "Time field",
      type: "field",
      required: true,
      description:
        "Timestamp per point: an ISO date/time string or an epoch (seconds or milliseconds).",
    },
    {
      id: "cellSize",
      label: "Cell size (km)",
      type: "number",
      default: 5,
      min: 0,
      step: 0.5,
      required: true,
      description: "Edge length of each square spatial bin, in kilometres.",
    },
    {
      id: "timeStep",
      label: "Time-step interval",
      type: "number",
      default: 1,
      min: 0,
      step: 1,
      required: true,
    },
    {
      id: "timeStepUnit",
      label: "Time-step unit",
      type: "select",
      default: "days",
      options: [
        { value: "hours", label: "Hours" },
        { value: "days", label: "Days" },
        { value: "weeks", label: "Weeks" },
      ],
    },
    {
      id: "weightField",
      label: "Weight field (optional)",
      type: "field",
      description:
        "Numeric field summed per space-time bin instead of counting points; blank = count points.",
    },
    {
      id: "confidence",
      label: "Confidence level",
      type: "select",
      default: "95",
      options: [
        { value: "90", label: "90%" },
        { value: "95", label: "95%" },
        { value: "99", label: "99%" },
      ],
      description:
        "Significance threshold for a bin to count as a hot/cold spot and for the trend.",
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const timeField = (ctx.parameters.timeField as string)?.trim();
    if (!timeField) {
      ctx.log("Error: a time field is required");
      return;
    }
    const cellSizeKm = Number(ctx.parameters.cellSize);
    const timeStep = Number(ctx.parameters.timeStep);
    const unit = (ctx.parameters.timeStepUnit as string) || "days";
    const stepMs = TIME_STEP_MS[unit] * timeStep;
    if (!(cellSizeKm > 0)) {
      ctx.log("Error: cell size must be positive.");
      return;
    }
    if (!(stepMs > 0)) {
      ctx.log("Error: time-step interval must be positive.");
      return;
    }
    const weightField = (ctx.parameters.weightField as string) || "";
    const confidence = (ctx.parameters.confidence as string) || "95";
    const crit = CONFIDENCE_CRIT[confidence] ?? 1.96;
    const alpha = CONFIDENCE_ALPHA[confidence] ?? 0.05;

    // Collect timed points with a location, timestamp, and (optional) weight.
    interface TimedEvent {
      lon: number;
      lat: number;
      time: number;
      weight: number;
    }
    const events: TimedEvent[] = [];
    let skipped = 0;
    if (source.geoarrow) {
      const batch = source.geoarrow;
      const readTime = createGeoArrowNumericReader(batch, timeField, parseTimestamp);
      const readWeight = weightField
        ? createGeoArrowNumericReader(batch, weightField, weightNumericValue)
        : null;
      for (let index = 0; index < batch.featureCount; index++) {
        const position = geoArrowFeatureCoord(batch, index);
        const time = readTime(index);
        if (!position || time === null) {
          skipped++;
          continue;
        }
        let weight = 1;
        if (readWeight) {
          const value = readWeight(index);
          if (value === null) {
            skipped++;
            continue;
          }
          weight = value;
        }
        events.push({ lon: position[0], lat: position[1], time, weight });
      }
    } else {
      const features = source.geojson!.features;
      const allCoords = featureCoords(features);
      features.forEach((feature, index) => {
        const position = allCoords[index];
        const time = parseTimestamp(feature.properties?.[timeField]);
        if (!position || time === null) {
          skipped++;
          return;
        }
        let weight = 1;
        if (weightField) {
          const raw = feature.properties?.[weightField];
          const value = typeof raw === "number" ? raw : Number(raw);
          // Count a bad weight as skipped so the end-of-run tally is accurate
          // (a feature dropped for a missing/non-numeric weight is still dropped).
          if (!Number.isFinite(value)) {
            skipped++;
            return;
          }
          weight = value;
        }
        events.push({ lon: position[0], lat: position[1], time, weight });
      });
    }
    if (events.length > MAX_STCUBE_POINTS) {
      ctx.log(
        `Error: ${
          events.length
        } timed points exceeds the ${MAX_STCUBE_POINTS.toLocaleString()}-point limit; filter or split the layer first.`,
      );
      return;
    }
    if (events.length < 3) {
      ctx.log(
        `Error: need at least 3 points with a location and a parseable "${timeField}" (found ${events.length}).`,
      );
      return;
    }

    joinAcrossAntimeridian(events);

    // Spatial extent → fishnet dimensions (km→degrees via the mid-latitude).
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    let minTime = Infinity;
    let maxTime = -Infinity;
    for (const e of events) {
      if (e.lon < minLon) minLon = e.lon;
      if (e.lon > maxLon) maxLon = e.lon;
      if (e.lat < minLat) minLat = e.lat;
      if (e.lat > maxLat) maxLat = e.lat;
      if (e.time < minTime) minTime = e.time;
      if (e.time > maxTime) maxTime = e.time;
    }
    // Reject only when every point shares one location (zero extent in both
    // dimensions). A collinear set (all one longitude or one latitude) still
    // yields a valid 1×N / N×1 fishnet — cols/rows clamp to at least 1 — so a
    // straight transect is analyzable rather than wrongly called "coincident".
    if (!(maxLon > minLon) && !(maxLat > minLat)) {
      ctx.log(
        "Error: all points share one location; a space-time cube needs points spread over space.",
      );
      return;
    }
    const midLat = (minLat + maxLat) / 2;
    const kmPerDegLat = kmPerDegreeLat();
    const kmPerDegLon = kmPerDegLat * Math.cos((midLat * Math.PI) / 180) || 1e-6;
    const cellLon = cellSizeKm / kmPerDegLon;
    const cellLat = cellSizeKm / kmPerDegLat;
    const cols = Math.max(1, Math.ceil((maxLon - minLon) / cellLon));
    const rows = Math.max(1, Math.ceil((maxLat - minLat) / cellLat));
    const { timeSteps, mergedTrailing, trailingFraction } = spaceTimeCubeSteps(
      maxTime - minTime,
      stepMs,
      timestampResolutionMs(
        events.map((e) => e.time),
        minTime,
      ),
    );
    if (timeSteps < 2) {
      ctx.log(
        "Error: the data spans fewer than 2 time steps; reduce the time-step interval so events fall into at least 2 bins.",
      );
      return;
    }
    if (timeSteps > MAX_STCUBE_STEPS) {
      ctx.log(
        `Error: ${timeSteps.toLocaleString()} time steps exceeds the ${MAX_STCUBE_STEPS.toLocaleString()}-step limit (the trend test is O(steps²) per cell); increase the time-step interval.`,
      );
      return;
    }
    const nCells = cols * rows;
    if (nCells * timeSteps > MAX_STCUBE_BINS) {
      ctx.log(
        `Error: ${cols}×${rows} cells × ${timeSteps} time steps = ${(
          nCells * timeSteps
        ).toLocaleString()} bins exceeds the ${MAX_STCUBE_BINS.toLocaleString()}-bin limit. Increase the cell size or the time-step interval.`,
      );
      return;
    }

    if (mergedTrailing) {
      ctx.log(
        `Merged a partial final time step (${Math.round(
          trailingFraction * 100,
        )}% of a step) into the previous one so a short tail is not analyzed as a full step.`,
      );
    }

    // Aggregate events into the cube: cube[step][cell] = summed count/weight.
    const cube: Float64Array[] = Array.from({ length: timeSteps }, () => new Float64Array(nCells));
    // How far rounding can put each of these totals from the true one.
    const rounding: Float64Array[] = Array.from(
      { length: timeSteps },
      () => new Float64Array(nCells),
    );
    const cellTotal = new Float64Array(nCells);
    // Presence is tracked separately from the summed weight: with a signed
    // weight field (a delta, an anomaly) a cell's events can sum to zero or a
    // negative total, so `cellTotal` alone can't tell "no events" from
    // "events that cancelled" — and a genuine cold spot must not be dropped.
    const cellHasEvent = new Uint8Array(nCells);
    for (const e of events) {
      const col = Math.min(cols - 1, Math.max(0, Math.floor((e.lon - minLon) / cellLon)));
      const row = Math.min(rows - 1, Math.max(0, Math.floor((e.lat - minLat) / cellLat)));
      const cell = row * cols + col;
      const step = Math.min(timeSteps - 1, Math.max(0, Math.floor((e.time - minTime) / stepMs)));
      const before = cube[step][cell];
      const after = before + e.weight;
      cube[step][cell] = after;
      // A weight is rounded when it is read, and a sum when it is stored, except that
      // adding to 0 is exact. Each step is off by at most half a unit in the last place.
      const rounded = Math.abs(e.weight) + (before === 0 ? 0 : Math.abs(after));
      rounding[step][cell] += (Number.EPSILON / 2) * rounded;
      cellTotal[cell] += e.weight;
      cellHasEvent[cell] = 1;
    }

    // Queen-contiguity neighbor offsets on the fishnet (self added in the loop).
    const gi = Array.from({ length: timeSteps }, () => new Float64Array(nCells));
    // How far the rounding of the totals can move the z-scores of a cell.
    const zRounding = new Float64Array(nCells);
    for (let s = 0; s < timeSteps; s++) {
      const slice = cube[s];
      // Constant slice (e.g. all empty) → z = 0 everywhere. It is constant when one
      // number is within the rounding of every total.
      let low = -Infinity;
      let high = Infinity;
      let largest = 0;
      for (let i = 0; i < nCells; i++) {
        largest = Math.max(largest, rounding[s][i]);
        low = Math.max(low, slice[i] - rounding[s][i]);
        high = Math.min(high, slice[i] + rounding[s][i]);
      }
      if (low <= high) continue;
      // Gi* doesn't change when all values shift by the same number. Around 0 the sums
      // below lose nothing when the values are large and close together. The subtraction
      // itself rounds by a share of the range of the values, which is far below a tie.
      const shift = slice[0];
      for (let i = 0; i < nCells; i++) slice[i] -= shift;
      // Gi* uses every cell in the study area, so mean/std cover empty cells too.
      const mean = compensatedSum(slice, (value) => value) / nCells;
      const std = Math.sqrt(compensatedSum(slice, (value) => (value - mean) ** 2) / nCells);
      if (std === 0) continue; // the squares of tiny weights can underflow to 0
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const i = row * cols + col;
          let localSum = 0;
          let w = 0;
          for (let dr = -1; dr <= 1; dr++) {
            const r = row + dr;
            if (r < 0 || r >= rows) continue;
            for (let dc = -1; dc <= 1; dc++) {
              const c = col + dc;
              if (c < 0 || c >= cols) continue;
              localSum += slice[r * cols + c];
              w += 1;
            }
          }
          const denom = std * Math.sqrt((nCells * w - w * w) / (nCells - 1));
          if (!(denom > 0)) continue;
          const z = (localSum - mean * w) / denom;
          gi[s][i] = z;
          // The local sum and the mean of w cells can each be off by w times the largest
          // rounding, and the standard deviation by that rounding.
          const error = (2 * w * largest) / denom + (Math.abs(z) * largest) / std;
          zRounding[i] = Math.max(zRounding[i], error);
        }
      }
    }

    // Per cell: Mann-Kendall on the Gi* series, then emerging classification.
    // Only cells that ever recorded an event are emitted (the meaningful ones).
    const cells: Feature<Geometry>[] = [];
    const patternCounts = new Map<string, number>();
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const i = row * cols + col;
        if (!cellHasEvent[i]) continue;
        const zSeries: number[] = [];
        for (let s = 0; s < timeSteps; s++) zSeries.push(gi[s][i]);
        // Both of two z-scores can be off.
        const tolerance = Math.max(Z_SCORE_TIE_TOLERANCE, 2 * zRounding[i]);
        const mk = mannKendall(denseRanks(zSeries, tolerance));
        const { pattern, bin } = emergingPattern(zSeries, crit, mk, alpha);
        patternCounts.set(pattern, (patternCounts.get(pattern) ?? 0) + 1);
        const cellWest = minLon + col * cellLon;
        // Near a pole a cell can come out wider than a full turn.
        const cellEast = Math.min(cellWest + cellLon, minLon + 360);
        const cellSouth = minLat + row * cellLat;
        const cellNorth = Math.min(cellSouth + cellLat, 90);
        cells.push(
          turfFeature(cellGeometry(cellWest, cellSouth, cellEast, cellNorth), {
            pattern,
            pattern_bin: bin,
            total: Number(cellTotal[i].toFixed(4)),
            time_steps: timeSteps,
            mk_tau: Number(mk.tau.toFixed(4)),
            mk_z: Number(mk.z.toFixed(4)),
            mk_p: Number(mk.p.toFixed(4)),
            final_gi_z: Number(zSeries[timeSteps - 1].toFixed(4)),
          }),
        );
      }
    }

    if (skipped)
      ctx.log(`Skipped ${skipped} feature(s) with no location, parseable time, or valid weight.`);
    ctx.log(
      `Emerging Hot Spot: ${cols}×${rows} cells × ${timeSteps} time steps; classified ${cells.length} non-empty cell(s).`,
    );
    for (const [pattern, n] of [...patternCounts].sort((a, b) => b[1] - a[1])) {
      ctx.log(`  ${pattern}: ${n}`);
    }
    if (!cells.length) {
      ctx.log("No cells to classify — check the time field and cell size.");
      return;
    }
    ctx.addResultLayer?.(
      `${layer.name} — Emerging Hot Spot`,
      featureCollection(cells) as FeatureCollection,
    );
  },
};

// -- Composite score ---------------------------------------------------------

/**
 * Value a component is clamped up to before entering a geometric mean.
 *
 * The geometric mean is zero as soon as one component is zero, and min-max
 * normalization gives the lowest feature in a field exactly zero — without a
 * floor, every feature that ranks last in any one field collapses onto the same
 * zero and the low end of the map stops carrying information. Composite-indicator
 * practice handles this by shifting the components off zero (the OECD handbook
 * rescales to a small positive floor before geometric aggregation); 0.01 keeps
 * the penalty severe while leaving the weakest features ranked against each
 * other rather than tied at the bottom.
 */
const GEOMETRIC_FLOOR = 0.01;

/** Aggregations the composite score offers. */
const AGGREGATION_OPTIONS = [
  { value: "weighted-mean", label: "Weighted arithmetic mean" },
  { value: "geometric-mean", label: "Weighted geometric mean" },
];

/** What to do with a feature that has no value for one of the scored fields. */
const NULL_HANDLING_OPTIONS = [
  { value: "drop", label: "Drop the feature from the result" },
  { value: "renormalize", label: "Renormalize weights over the fields it has" },
];

const SCORE_RANGE_OPTIONS = [
  { value: "0-100", label: "0 to 100" },
  { value: "0-1", label: "0 to 1" },
];

/** Round to `decimals` places, keeping the value a plain number. */
function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Mid-ranks (1-based) of the finite entries of `values`, aligned with the input.
 *
 * Ties share the average of the ranks they span — the same convention Spearman's
 * rho and PySAL use — so equal inputs always produce equal scores regardless of
 * their order in the file. Missing entries stay null.
 */
function midRanks(values: (number | null)[]): (number | null)[] {
  const present: number[] = [];
  values.forEach((value, index) => {
    if (value !== null) present.push(index);
  });
  present.sort((a, b) => (values[a] as number) - (values[b] as number));
  const ranks: (number | null)[] = values.map(() => null);
  let start = 0;
  while (start < present.length) {
    let end = start + 1;
    while (end < present.length && values[present[end]] === values[present[start]]) end++;
    // Ranks are 1-based, so the block spans [start + 1, end]; its mid-rank is
    // the average of those two endpoints.
    const midRank = (start + 1 + end) / 2;
    for (let i = start; i < end; i++) ranks[present[i]] = midRank;
    start = end;
  }
  return ranks;
}

/**
 * Rescale one field onto 0..1, where 1 is always the end that scores best.
 *
 * Every method is bounded so the components stay comparable across fields:
 *
 * - `min-max`: `(v - min) / (max - min)`, the plain linear rescale.
 * - `z-score`: the standard score passed through the normal CDF, which maps the
 *   unbounded z onto (0, 1) monotonically instead of clipping the tails.
 * - `rank`: mid-rank scaled to `[0, 1]` as `(r - 1) / (n - 1)`, so the extremes
 *   sit exactly on 0 and 1.
 * - `quantile`: the Hazen plotting position `(r - 0.5) / n` of the mid-rank, an
 *   empirical percentile that never reaches 0 or 1.
 *
 * A field with no spread (a single distinct value, or a single feature) has no
 * information to contribute, so every feature gets the neutral 0.5 rather than
 * an arbitrary 0 or 1.
 *
 * @param values - Field values, with null for features that have none.
 * @param method - Normalization to apply.
 * @param direction - `"lower"` flips the result so small inputs score high.
 * @returns Normalized values on 0..1, null where the input was null.
 */
export function normalizeFieldValues(
  values: (number | null)[],
  method: FieldNormalization,
  direction: FieldDirection = "higher",
): (number | null)[] {
  const present = values.filter((value): value is number => value !== null);
  const n = present.length;
  let normalized: (number | null)[];
  if (n === 0) {
    normalized = values.map(() => null);
  } else if (method === "rank" || method === "quantile") {
    const ranks = midRanks(values);
    normalized = ranks.map((rank) => {
      if (rank === null) return null;
      if (method === "quantile") return (rank - 0.5) / n;
      return n === 1 ? 0.5 : (rank - 1) / (n - 1);
    });
  } else if (method === "z-score") {
    const mean = present.reduce((acc, value) => acc + value, 0) / n;
    const variance = present.reduce((acc, value) => acc + (value - mean) ** 2, 0) / n;
    const sd = Math.sqrt(variance);
    normalized =
      allEqual(present) || sd === 0
        ? values.map((value) => (value === null ? null : 0.5))
        : values.map((value) => (value === null ? null : normalCdf((value - mean) / sd)));
  } else {
    // Looped rather than spread: a composite score is not capped at
    // MAX_WEIGHTS_FEATURES the way the weights-based tools are, and spreading a
    // per-feature array as call arguments blows the engine's argument limit on a
    // large layer.
    let min = Infinity;
    let max = -Infinity;
    for (const value of present) {
      if (value < min) min = value;
      if (value > max) max = value;
    }
    normalized = allEqual(present)
      ? values.map((value) => (value === null ? null : 0.5))
      : values.map((value) => (value === null ? null : (value - min) / (max - min)));
  }
  if (direction === "lower") {
    return normalized.map((value) => (value === null ? null : 1 - value));
  }
  return normalized;
}

/** How a composite score combines its normalized components. */
export type CompositeAggregation = "weighted-mean" | "geometric-mean";

/** What a composite score does with a feature missing one of its fields. */
export type CompositeNullHandling = "drop" | "renormalize";

/** Everything {@link computeCompositeScores} needs beyond the raw values. */
export interface CompositeScoreOptions {
  fields: FieldWeight[];
  aggregation: CompositeAggregation;
  nullHandling: CompositeNullHandling;
  /** Upper end of the output range (100 for a 0-100 index, 1 for a 0-1 one). */
  scale: number;
}

/**
 * How many decimals a composite score on this scale is rounded to.
 *
 * A 0-100 index carries its useful resolution in two; a 0-1 one needs four to
 * say the same thing. One definition, so the summary statistics the tool logs
 * round exactly the way the scores they describe were rounded.
 *
 * @param scale - Upper end of the output range.
 * @returns The decimal count to round to.
 */
function scoreDecimals(scale: number): number {
  return scale >= 100 ? 2 : 4;
}

/** Per-feature output of {@link computeCompositeScores}. */
export interface CompositeScoreResult {
  /** The composite score per feature, null where the feature was not scored. */
  scores: (number | null)[];
  /** Normalized, direction-corrected components per field, on the same scale. */
  components: Map<string, (number | null)[]>;
  /** Each field's weight after renormalizing the configured weights to sum to 1. */
  weights: Map<string, number>;
  /** Features that could not be scored (missing values under the chosen rule). */
  unscored: number;
}

/**
 * Normalize, weight, and combine several numeric fields into one score.
 *
 * Pure: it takes the raw per-field values already read off the features, so it
 * is exercised directly by the tests without building a layer.
 *
 * The configured weights are relative and get renormalized to sum to 1, which is
 * what makes the mean of the components an index on the same 0..1 scale they
 * live on. Under `"renormalize"` null handling that happens again per feature,
 * over the fields the feature actually has; under `"drop"` a feature missing any
 * field scores null and the caller leaves it out of the result.
 *
 * @param columns - Raw field values per scored field, aligned across features.
 * @param options - Fields with their weights, the aggregation, and null rule.
 * @returns Scores, components, effective weights, and the unscored count.
 */
export function computeCompositeScores(
  columns: Map<string, (number | null)[]>,
  options: CompositeScoreOptions,
): CompositeScoreResult {
  const { fields, aggregation, nullHandling, scale } = options;
  const featureCount = fields.length ? (columns.get(fields[0].field)?.length ?? 0) : 0;
  // A share below zero is not a weight, and it would push the combined mean
  // outside the [0, 1] the components live on, so the score would leave its
  // documented range. `readFieldWeights` already clamps on the dialog's path;
  // clamping here covers a caller reaching this exported function directly.
  const share = (entry: FieldWeight) =>
    Number.isFinite(entry.weight) ? Math.max(entry.weight, 0) : 0;
  const totalWeight = fields.reduce((acc, entry) => acc + share(entry), 0);

  const weights = new Map<string, number>();
  const components = new Map<string, (number | null)[]>();
  for (const entry of fields) {
    // Every weight at zero carries no information; the shares stay at zero
    // rather than becoming NaN, and every feature comes back unscored.
    weights.set(entry.field, totalWeight > 0 ? share(entry) / totalWeight : 0);
    components.set(
      entry.field,
      normalizeFieldValues(columns.get(entry.field) ?? [], entry.normalization, entry.direction),
    );
  }

  const decimals = scoreDecimals(scale);
  const scores: (number | null)[] = [];
  let unscored = 0;
  for (let index = 0; index < featureCount; index++) {
    let weightSum = 0;
    let arithmetic = 0;
    let logSum = 0;
    let missing = false;
    for (const entry of fields) {
      // A zero-weight field contributes nothing, so a null there is not a
      // missing value: reading it would drop the feature over a field the
      // user has already weighted out of the index.
      const weight = weights.get(entry.field) as number;
      if (weight === 0) continue;
      const value = components.get(entry.field)?.[index] ?? null;
      if (value === null) {
        missing = true;
        continue;
      }
      weightSum += weight;
      arithmetic += weight * value;
      logSum += weight * Math.log(Math.max(value, GEOMETRIC_FLOOR));
    }
    if ((missing && nullHandling === "drop") || weightSum === 0) {
      scores.push(null);
      unscored++;
      continue;
    }
    // Dividing by the weight sum is what "renormalize over the fields it has"
    // means; with every field present it is 1 and this is a plain weighted mean.
    const combined =
      aggregation === "geometric-mean" ? Math.exp(logSum / weightSum) : arithmetic / weightSum;
    scores.push(roundTo(combined * scale, decimals));
  }

  for (const [field, values] of components) {
    components.set(
      field,
      values.map((value) => (value === null ? null : roundTo(value * scale, decimals))),
    );
  }

  return { scores, components, weights, unscored };
}

/** Normalization ids a stored parameter value is validated against. */
const NORMALIZATION_VALUES: FieldNormalization[] = ["min-max", "z-score", "rank", "quantile"];

/**
 * Read the field-weight rows off a parameter value, dropping anything the
 * dialog left half-filled. Rows arrive as plain JSON (the dialog stores them in
 * the parameter map, and a saved History re-run replays them), so every entry is
 * validated rather than trusted.
 */
function readFieldWeights(value: unknown): FieldWeight[] {
  if (!Array.isArray(value)) return [];
  const rows: FieldWeight[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Partial<FieldWeight>;
    const field = typeof entry.field === "string" ? entry.field.trim() : "";
    if (!field) continue;
    const weight = Number(entry.weight);
    rows.push({
      field,
      normalization: NORMALIZATION_VALUES.includes(entry.normalization as FieldNormalization)
        ? (entry.normalization as FieldNormalization)
        : "min-max",
      // A zero weight means "no contribution", which is what the editor's share
      // preview already shows; only a missing or malformed weight falls back
      // to 1. Negatives are not a meaningful share, so they read as zero too.
      weight: Number.isFinite(weight) ? Math.max(weight, 0) : 1,
      direction: entry.direction === "lower" ? "lower" : "higher",
    });
  }
  return rows;
}

/**
 * The number a feature property holds for scoring, or null when it holds none.
 *
 * Quoted numbers count (GeoJSON exported from a CSV or a database routinely
 * carries them as strings), but a boolean or an array does not, even though
 * both survive `Number()`.
 *
 * Exported because the field picker has to offer exactly the values the tools
 * can score: sharing this one rule is what keeps the dropdown and the run from
 * disagreeing about what "numeric" means.
 *
 * @param value - Raw property value off a feature.
 * @returns The finite number it reads as, or null.
 */
export function numericFieldValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Read one field's values off the features, with null where there is none. */
function fieldColumn(features: Feature[], field: string): (number | null)[] {
  return features.map((feature) => numericFieldValue(feature.properties?.[field]));
}

export const compositeScoreTool: ProcessingAlgorithm = {
  id: "composite-score",
  name: "Composite score (suitability index)",
  description:
    "Normalize, weight, and combine several numeric fields into a single 0-100 index, then style the layer by it.",
  group: "Spatial Statistics",
  parameters: [
    { id: "layer", label: "Layer", type: "layer", required: true },
    {
      id: "fields",
      label: "Fields and weights",
      type: "field-weights",
      required: true,
      description:
        "Two or more numeric fields. Each gets a normalization, a relative weight, and the end of its range that scores well.",
    },
    {
      id: "aggregation",
      label: "Aggregation",
      type: "select",
      default: "weighted-mean",
      options: AGGREGATION_OPTIONS,
      description:
        "The geometric mean lets a weak field pull the score down: a strong field cannot fully compensate for it.",
    },
    {
      id: "nullHandling",
      label: "Features missing a value",
      type: "select",
      required: true,
      options: NULL_HANDLING_OPTIONS,
      description:
        "There is no safe default: dropping and renormalizing produce different maps, so choose which one this index means.",
    },
    {
      id: "scoreField",
      label: "Score field name",
      type: "string",
      default: "score",
      description: "Name of the numeric column the score is written to.",
    },
    {
      id: "scoreRange",
      label: "Score range",
      type: "select",
      default: "0-100",
      options: SCORE_RANGE_OPTIONS,
    },
    {
      id: "keepComponents",
      label: "Keep normalized components",
      type: "boolean",
      default: false,
      description:
        "Write each field's normalized value as its own column, so the score can be audited instead of taken on trust.",
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const fields = readFieldWeights(ctx.parameters.fields);
    if (fields.length < 2) {
      ctx.log("Error: choose at least two numeric fields to combine.");
      return;
    }
    const seen = new Set<string>();
    for (const entry of fields) {
      if (seen.has(entry.field)) {
        ctx.log(`Error: "${entry.field}" is listed more than once.`);
        return;
      }
      seen.add(entry.field);
    }
    if (fields.every((entry) => entry.weight <= 0)) {
      ctx.log("Error: give at least one field a weight above zero.");
      return;
    }
    const nullHandling = ctx.parameters.nullHandling as CompositeNullHandling;
    if (nullHandling !== "drop" && nullHandling !== "renormalize") {
      ctx.log("Error: choose how features missing a value are handled.");
      return;
    }
    const aggregation =
      ctx.parameters.aggregation === "geometric-mean" ? "geometric-mean" : "weighted-mean";
    const scale = ctx.parameters.scoreRange === "0-1" ? 1 : 100;
    const scoreField = ((ctx.parameters.scoreField as string) || "score").trim() || "score";
    const keepComponents = Boolean(ctx.parameters.keepComponents);

    const featureCount = source.featureCount;
    // The user names the score field, so unlike the fixed names the other tools
    // write it can collide with a column the layer already carries. The output
    // is a copy either way, but overwriting a column silently is the trap.
    const overwritten = [
      scoreField,
      ...(keepComponents ? fields.map((entry) => `${scoreField}_${entry.field}`) : []),
    ].filter((name) =>
      source.geoarrow
        ? geoArrowHasDefinedProperty(source.geoarrow, name)
        : source.geojson!.features.some((feature) => feature.properties?.[name] !== undefined),
    );
    if (overwritten.length) {
      ctx.log(
        `Note: "${overwritten.join('", "')}" already exists on this layer; ` +
          "the output layer's copy is overwritten.",
      );
    }
    const columns = new Map<string, (number | null)[]>();
    for (const entry of fields) {
      const column = source.geoarrow
        ? readGeoArrowNumericColumn(source.geoarrow, entry.field, numericFieldValue)
        : fieldColumn(source.geojson!.features, entry.field);
      if (!column.some((value) => value !== null)) {
        ctx.log(`Error: "${entry.field}" has no numeric values on this layer.`);
        return;
      }
      columns.set(entry.field, column);
    }

    const { scores, components, weights, unscored } = computeCompositeScores(columns, {
      fields,
      aggregation,
      nullHandling,
      scale,
    });

    const out: Feature[] = [];
    for (let index = 0; index < featureCount; index++) {
      const score = scores[index];
      if (score === null) continue;
      const feature = materializeSourceFeature(source, index);
      const props = feature.properties as Record<string, unknown>;
      props[scoreField] = score;
      if (keepComponents) {
        for (const entry of fields) {
          props[`${scoreField}_${entry.field}`] = components.get(entry.field)?.[index] ?? null;
        }
      }
      out.push(feature);
    }

    if (!out.length) {
      ctx.log("Error: no feature had enough values to score.");
      return;
    }

    const weightSummary = fields
      .map(
        (entry) =>
          `${entry.field} ${Math.round((weights.get(entry.field) as number) * 100)}%` +
          `${entry.direction === "lower" ? " (lower is better)" : ""}`,
      )
      .join(", ");
    // One pass, no spreading: `out` holds a score per surviving feature.
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const feature of out) {
      const score = (feature.properties as Record<string, number>)[scoreField];
      if (score < min) min = score;
      if (score > max) max = score;
      sum += score;
    }
    const decimals = scoreDecimals(scale);
    ctx.log(`Weights: ${weightSummary}.`);
    ctx.log(
      `Scored ${out.length} of ${featureCount} features — ` +
        `min ${min}, mean ${roundTo(sum / out.length, decimals)}, max ${max}.`,
    );
    if (unscored > 0) {
      ctx.log(
        nullHandling === "drop"
          ? `${unscored} feature(s) missing a value were dropped.`
          : `${unscored} feature(s) had no positively-weighted value and were dropped.`,
      );
    }
    ctx.addResultLayer?.(`${layer.name} — ${scoreField}`, featureCollection(out), {
      graduatedField: scoreField,
    });
  },
};

// -- Spatial regression (OLS / GWR) -----------------------------------------

/** OLS is O(n k²); the cap only guards against pathological layers. */
const MAX_OLS_FEATURES = 200_000;
/** GWR keeps an n x n distance matrix and refits n local models per bandwidth. */
const MAX_GWR_FEATURES = 1500;
/** HDBSCAN builds a dense O(n²) minimum spanning tree. */
const MAX_HDBSCAN_FEATURES = 5000;
/** DBSCAN uses a grid index, so it scales much further. */
const MAX_DBSCAN_FEATURES = 200_000;
/** Leave-one-out kriging inverts an (n + 1)² matrix per variogram model. */
const MAX_KRIGING_CV_FEATURES = 300;

/** Great-circle distance in metres on the active body. */
function greatCircleM(a: [number, number], b: [number, number]): number {
  return haversineKm(a[0], a[1], b[0], b[1]) * 1000;
}

/** Splits "a, b;c" into trimmed, de-duplicated field names. */
export function parseFieldList(value: unknown): string[] {
  if (Array.isArray(value)) return [...new Set(value.map((v) => String(v).trim()).filter(Boolean))];
  return [
    ...new Set(
      String(value ?? "")
        .split(/[,;]/)
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

interface RegressionSample {
  /** Indices into the layer's features. */
  indices: number[];
  coords: [number, number][];
  y: number[];
  x: number[][];
}

/** Features with a location and finite values for every model field. */
function collectRegressionSampleFromSource(
  source: LayerVectorSource,
  dependent: string,
  explanatory: string[],
  requireLocation = true,
): RegressionSample {
  const out: RegressionSample = { indices: [], coords: [], y: [], x: [] };
  if (source.geoarrow) {
    const batch = source.geoarrow;
    const readY = createGeoArrowNumericReader(batch, dependent, numericFieldValue);
    const readXs = explanatory.map((field) =>
      createGeoArrowNumericReader(batch, field, numericFieldValue),
    );
    for (let index = 0; index < batch.featureCount; index++) {
      const yv = readY(index);
      if (yv === null) continue;
      const row: number[] = [];
      let valid = true;
      for (let c = 0; c < readXs.length; c++) {
        const v = readXs[c](index);
        if (v === null) {
          valid = false;
          break;
        }
        row.push(v);
      }
      if (!valid) continue;
      let position: [number, number] | null = null;
      if (requireLocation) {
        position = geoArrowFeatureCoord(batch, index);
        if (!position) continue;
      }
      out.indices.push(index);
      if (position) out.coords.push(position);
      out.y.push(yv);
      out.x.push(row);
    }
    return out;
  }
  const features = source.geojson!.features;
  const coords = requireLocation ? featureCoords(features) : [];
  features.forEach((feature, index) => {
    const position = coords[index];
    if (!position && requireLocation) return;
    const yv = numericFieldValue(feature.properties?.[dependent]);
    if (yv === null) return;
    const row: number[] = [];
    for (const field of explanatory) {
      const v = numericFieldValue(feature.properties?.[field]);
      if (v === null) return;
      row.push(v);
    }
    out.indices.push(index);
    if (position) out.coords.push(position);
    out.y.push(yv);
    out.x.push(row);
  });
  return out;
}

/** Reads and validates the dependent / explanatory parameters. */
function readModelFields(ctx: ProcessingContext): {
  layer: GeoLibreLayer;
  source: LayerVectorSource;
  dependent: string;
  explanatory: string[];
} | null {
  const layer = getLayer(ctx);
  const source = resolveLayerVectorSource(layer);
  if (!layer || !source) {
    ctx.log("Error: layer has no GeoJSON data");
    return null;
  }
  const selected = String(ctx.parameters.dependent ?? "");
  const hasSelected = source.geoarrow
    ? geoArrowHasOwnProperty(source.geoarrow, selected)
    : source.geojson!.features.some((feature) => Object.hasOwn(feature.properties ?? {}, selected));
  const dependent = hasSelected ? selected : selected.trim();
  if (!dependent) {
    ctx.log("Error: choose the dependent variable");
    return null;
  }
  const explanatory = parseFieldList(ctx.parameters.explanatory).filter((f) => f !== dependent);
  if (!explanatory.length) {
    ctx.log("Error: list at least one explanatory field (comma-separated)");
    return null;
  }
  return { layer, source, dependent, explanatory };
}

/** Compact numeric formatting for log tables. */
function fmt(value: number, digits = 6): string {
  if (!Number.isFinite(value)) return String(value);
  if (value !== 0 && Math.abs(value) < 1e-4) return value.toExponential(3);
  return Number(value.toFixed(digits)).toString();
}

function pad(text: string, width: number): string {
  return text.length >= width ? `${text} ` : text + " ".repeat(width - text.length);
}

const MODEL_FIELD_PARAMS = [
  {
    id: "layer",
    label: "Layer",
    type: "layer" as const,
    required: true,
    geometryFilter: ["point" as const, "polygon" as const],
  },
  {
    id: "dependent",
    label: "Dependent variable",
    type: "field" as const,
    required: true,
  },
  {
    id: "explanatory",
    label: "Explanatory fields",
    type: "string" as const,
    required: true,
    description: "Comma-separated numeric fields, e.g. income, age, density.",
  },
];

/** Copies of the sampled features with new properties added. */
function withModelFieldsFromSource(
  source: LayerVectorSource,
  indices: readonly number[],
  fields: (row: number) => Record<string, number | string>,
): Feature[] {
  if (!indices.length) return [];
  const sampled = materializeSourceFeatures(source, indices);
  const generated = Object.keys(fields(0));
  const sourceNames = new Set<string>();
  for (let row = 0; row < sampled.length; row++) {
    for (const name of Object.keys(sampled[row].properties ?? {})) sourceNames.add(name);
  }
  const reserved = new Set([...sourceNames, ...generated]);
  const aliases = new Map<string, string>();
  for (const name of generated) {
    if (!sourceNames.has(name)) continue;
    let alias = name + "_source";
    for (let suffix = 2; reserved.has(alias); suffix++) alias = name + "_source_" + suffix;
    reserved.add(alias);
    aliases.set(name, alias);
  }
  return sampled.map((feature, row) => {
    const preserved: Record<string, unknown> = { ...feature.properties };
    for (const [name, alias] of aliases)
      if (Object.hasOwn(preserved, name)) preserved[alias] = preserved[name];
    return { ...feature, properties: { ...preserved, ...fields(row) } };
  });
}

export const olsRegressionTool: ProcessingAlgorithm = {
  id: "ols-regression",
  name: "Ordinary least squares (OLS)",
  description:
    "Global linear regression of a field on one or more explanatory fields: coefficients, standard errors, t and p values, R², AICc, and per-feature fitted values and residuals.",
  group: "Spatial Regression",
  parameters: MODEL_FIELD_PARAMS,
  run: (ctx) => {
    const fields = readModelFields(ctx);
    if (!fields) return;
    const { layer, source, dependent, explanatory } = fields;
    const sample = collectRegressionSampleFromSource(source, dependent, explanatory, false);
    const n = sample.y.length;
    if (n > MAX_OLS_FEATURES) {
      ctx.log(`Error: ${n} features exceeds the ${MAX_OLS_FEATURES}-feature limit.`);
      return;
    }
    if (n <= explanatory.length + 1) {
      ctx.log(
        `Error: need more than ${
          explanatory.length + 1
        } features with numeric values in every model field (found ${n}).`,
      );
      return;
    }
    const fit = ols(sample.x, sample.y);
    if (!fit) {
      ctx.log("Error: the explanatory fields are collinear (or constant); drop one and retry.");
      return;
    }
    const names = ["Intercept", ...explanatory];
    ctx.log(`OLS: ${dependent} ~ ${explanatory.join(" + ")} (n=${n})`);
    ctx.log(
      `  ${pad("Variable", 18)}${pad("Coefficient", 14)}${pad("Std. error", 14)}${pad("t", 12)}p`,
    );
    names.forEach((name, j) => {
      ctx.log(
        `  ${pad(name, 18)}${pad(fmt(fit.coefficients[j]), 14)}${pad(
          fmt(fit.standardErrors[j]),
          14,
        )}${pad(fmt(fit.tValues[j], 4), 12)}${fmt(fit.pValues[j], 4)}`,
      );
    });
    ctx.log(`  R²: ${fmt(fit.r2, 4)}   Adjusted R²: ${fmt(fit.adjR2, 4)}`);
    ctx.log(
      `  F(${fit.k - 1}, ${n - fit.k}): ${fmt(fit.fStatistic, 4)}   p: ${fmt(fit.fPValue, 4)}`,
    );
    ctx.log(
      `  Log-likelihood: ${fmt(fit.logLikelihood, 3)}   AIC: ${fmt(
        fit.aic,
        3,
      )}   AICc: ${fmt(fit.aicc, 3)}   σ: ${fmt(Math.sqrt(fit.sigma2), 4)}`,
    );
    if (n < source.featureCount) {
      ctx.log(
        `  ${
          source.featureCount - n
        } feature(s) without numeric values in every field were left out.`,
      );
    }
    const out = withModelFieldsFromSource(source, sample.indices, (row) => ({
      ols_pred: fit.fitted[row],
      ols_resid: fit.residuals[row],
      ols_std_resid: fit.standardizedResiduals[row],
    }));
    ctx.addResultLayer?.(`${layer.name} (OLS residuals)`, featureCollection(out), {
      graduatedField: "ols_std_resid",
    });
  },
};

export const gwrTool: ProcessingAlgorithm = {
  id: "gwr",
  name: "Geographically weighted regression (GWR)",
  description:
    "Local regression whose coefficients vary over space, with a bisquare or Gaussian kernel and a fixed (metres) or adaptive (nearest neighbors) bandwidth, chosen by AICc when left at 0. Writes local coefficients, t values, fitted values, residuals and local R² to each feature.",
  group: "Spatial Regression",
  parameters: [
    ...MODEL_FIELD_PARAMS,
    {
      id: "kernel",
      label: "Kernel",
      type: "select",
      default: "bisquare",
      options: [
        { value: "bisquare", label: "Bisquare" },
        { value: "gaussian", label: "Gaussian" },
      ],
    },
    {
      id: "bandwidthType",
      label: "Bandwidth type",
      type: "select",
      default: "adaptive",
      options: [
        { value: "adaptive", label: "Adaptive (nearest neighbors)" },
        { value: "fixed", label: "Fixed distance (metres)" },
      ],
    },
    {
      id: "bandwidth",
      label: "Bandwidth (0 = optimize by AICc)",
      type: "number",
      default: 0,
      min: 0,
      description:
        "Neighbor count for an adaptive kernel (the feature itself included), or a distance in metres for a fixed one.",
    },
  ],
  run: (ctx) => {
    const fields = readModelFields(ctx);
    if (!fields) return;
    const { layer, source, dependent, explanatory } = fields;
    const sample = collectRegressionSampleFromSource(source, dependent, explanatory);
    const n = sample.y.length;
    if (n < source.featureCount)
      ctx.log(
        `Skipped ${
          source.featureCount - n
        } feature(s) without a location or numeric values in every model field.`,
      );
    const k = explanatory.length + 1;
    if (n > MAX_GWR_FEATURES) {
      ctx.log(`Error: ${n} features exceeds the ${MAX_GWR_FEATURES}-feature limit for GWR.`);
      return;
    }
    if (n < k + 3) {
      ctx.log(
        `Error: need at least ${
          k + 3
        } features with numeric values in every model field (found ${n}).`,
      );
      return;
    }
    const kernel = (
      (ctx.parameters.kernel as string) === "gaussian" ? "gaussian" : "bisquare"
    ) as GwrKernel;
    const adaptive = (ctx.parameters.bandwidthType as string) !== "fixed";
    const options = { kernel, adaptive };
    const dm = new DistanceMatrix(n, (i, j) => greatCircleM(sample.coords[i], sample.coords[j]));
    let bandwidth = Number(ctx.parameters.bandwidth ?? 0);
    if (!Number.isFinite(bandwidth) || bandwidth < 0) bandwidth = 0;
    if (adaptive && bandwidth > 0) {
      bandwidth = Math.round(bandwidth);
      if (bandwidth < k + 1 || bandwidth > n) {
        ctx.log(`Error: an adaptive bandwidth must be between ${k + 1} and ${n} neighbors.`);
        return;
      }
    }
    if (bandwidth === 0) {
      const found = searchGwrBandwidth(sample.x, sample.y, dm, options);
      if (!Number.isFinite(found.aicc)) {
        ctx.log(
          "Error: no bandwidth gave a solvable model; check the explanatory fields for collinearity.",
        );
        return;
      }
      bandwidth = found.bandwidth;
      ctx.log(
        `Bandwidth by AICc golden-section search: ${
          adaptive ? `${bandwidth} neighbors` : `${fmt(bandwidth, 1)} m`
        } (${found.evaluations} fits).`,
      );
    }
    const fit = gwr(sample.x, sample.y, dm, bandwidth, options, true);
    if (!fit) {
      ctx.log(
        "Error: local inference is unavailable at this bandwidth (too few neighbors, collinear fields, or no residual degrees of freedom); widen the bandwidth.",
      );
      return;
    }
    const global = ols(sample.x, sample.y);
    const names = ["intercept", ...explanatory];
    ctx.log(`GWR: ${dependent} ~ ${explanatory.join(" + ")} (n=${n}, ${kernel} kernel)`);
    ctx.log(
      `  Bandwidth: ${
        adaptive ? `${bandwidth} neighbors (adaptive)` : `${fmt(bandwidth, 1)} m (fixed)`
      }`,
    );
    ctx.log(
      `  R²: ${fmt(fit.r2, 4)}   Adjusted R²: ${fmt(fit.adjR2, 4)}   AICc: ${fmt(fit.aicc, 3)}`,
    );
    ctx.log(
      `  Effective parameters tr(S): ${fmt(fit.traceS, 3)}   σ: ${fmt(
        Math.sqrt(fit.sigma2),
        4,
      )}   RSS: ${fmt(fit.rss, 4)}`,
    );
    if (global) {
      ctx.log(
        `  Global OLS AICc: ${fmt(global.aicc, 3)} (${
          fit.aicc < global.aicc - 3 ? "GWR fits better" : "no clear improvement over OLS"
        })`,
      );
    }
    ctx.log(`  ${pad("Local coefficient", 20)}${pad("Min", 12)}${pad("Median", 12)}Max`);
    names.forEach((name, j) => {
      const sorted = fit.coefficients.map((b) => b[j]).sort((a, b) => a - b);
      ctx.log(
        `  ${pad(name, 20)}${pad(fmt(sorted[0], 4), 12)}${pad(
          fmt(sorted[Math.floor(sorted.length / 2)], 4),
          12,
        )}${fmt(sorted[sorted.length - 1], 4)}`,
      );
    });
    const usedNames = new Set(["gwr_pred", "gwr_resid", "gwr_std_resid", "gwr_local_r2"]);
    const uniqueName = (base: string): string => {
      let name = base,
        suffix = 2;
      while (usedNames.has(name)) name = `${base}_${suffix++}`;
      usedNames.add(name);
      return name;
    };
    const outputNames = names.map((name) => ({
      coefficient: uniqueName(`gwr_${name}`),
      t: uniqueName(`gwr_t_${name}`),
    }));
    const out = withModelFieldsFromSource(source, sample.indices, (row) => {
      const props: Record<string, number> = {};
      outputNames.forEach(({ coefficient, t }, j) => {
        props[coefficient] = fit.coefficients[row][j];
        props[t] = fit.tValues[row][j];
      });
      props.gwr_pred = fit.fitted[row];
      props.gwr_resid = fit.residuals[row];
      props.gwr_std_resid = fit.standardizedResiduals[row];
      props.gwr_local_r2 = fit.localR2[row];
      return props;
    });
    ctx.addResultLayer?.(`${layer.name} (GWR)`, featureCollection(out), {
      graduatedField: "gwr_local_r2",
    });
  },
};

// -- Density clustering (DBSCAN / HDBSCAN) -----------------------------------

/** Unit-sphere-scaled 3D position: chord distances are monotone in arc length. */
function toChordSpace(coord: [number, number], radius: number): number[] {
  const lon = (coord[0] * Math.PI) / 180;
  const lat = (coord[1] * Math.PI) / 180;
  return [
    radius * Math.cos(lat) * Math.cos(lon),
    radius * Math.cos(lat) * Math.sin(lon),
    radius * Math.sin(lat),
  ];
}

/** Located features of a layer source, with their coordinates. */
function locatedFeaturesFromSource(source: LayerVectorSource): {
  indices: number[];
  coords: [number, number][];
} {
  const out = { indices: [] as number[], coords: [] as [number, number][] };
  if (source.geoarrow) {
    const batch = source.geoarrow;
    for (let i = 0; i < batch.featureCount; i++) {
      const c = geoArrowFeatureCoord(batch, i);
      if (!c) continue;
      out.indices.push(i);
      out.coords.push(c);
    }
    return out;
  }
  const coords = featureCoords(source.geojson!.features);
  coords.forEach((c, i) => {
    if (!c) return;
    out.indices.push(i);
    out.coords.push(c);
  });
  return out;
}

export const dbscanTool: ProcessingAlgorithm = {
  id: "dbscan",
  name: "DBSCAN clustering",
  description:
    "Density-based clusters: points with at least the minimum number of neighbors within the search distance seed clusters; isolated points are labelled noise (-1).",
  group: "Density Clustering",
  parameters: [
    {
      id: "layer",
      label: "Layer",
      type: "layer",
      required: true,
      geometryFilter: ["point", "polygon"],
    },
    {
      id: "eps",
      label: "Search distance (m)",
      type: "number",
      default: 500,
      min: 0,
    },
    {
      id: "minPoints",
      label: "Minimum points",
      type: "number",
      default: 5,
      min: 1,
      step: 1,
      description:
        "Neighbors within the search distance (the point itself included) a core point needs.",
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const eps = Number(ctx.parameters.eps);
    if (!(eps > 0)) {
      ctx.log("Error: the search distance must be positive");
      return;
    }
    const minPoints = Math.max(
      1,
      Number.isFinite(Number(ctx.parameters.minPoints ?? 5))
        ? Math.round(Number(ctx.parameters.minPoints ?? 5))
        : 5,
    );
    const located = locatedFeaturesFromSource(source);
    const n = located.coords.length;
    if (n < source.featureCount)
      ctx.log(`Skipped ${source.featureCount - n} feature(s) without a location.`);
    if (!n) {
      ctx.log("Error: the layer has no locatable features");
      return;
    }
    if (n > MAX_DBSCAN_FEATURES) {
      ctx.log(`Error: ${n} features exceeds the ${MAX_DBSCAN_FEATURES}-feature limit.`);
      return;
    }
    // Clustering in 3D chord space makes the eps test exact for great-circle
    // distance, at any latitude and across the antimeridian.
    const radius = getActiveMeanRadiusMeters();
    const chordEps = 2 * radius * Math.sin(Math.min(Math.PI / 2, eps / (2 * radius)));
    const result = dbscan(
      located.coords.map((c) => toChordSpace(c, radius)),
      chordEps,
      minPoints,
    );
    const noise = result.labels.filter((l) => l < 0).length;
    ctx.log(
      `DBSCAN (search distance ${eps} m, minimum ${minPoints} points): ${result.clusterCount} cluster(s), ${noise} noise point(s) of ${n}.`,
    );
    const out = withModelFieldsFromSource(source, located.indices, (row) => ({
      cluster: result.labels[row],
      cluster_type: result.labels[row] < 0 ? "noise" : result.core[row] ? "core" : "border",
    }));
    ctx.addResultLayer?.(`${layer.name} (DBSCAN)`, featureCollection(out), {
      graduatedField: "cluster",
    });
  },
};

export const hdbscanTool: ProcessingAlgorithm = {
  id: "hdbscan",
  name: "HDBSCAN clustering",
  description:
    "Hierarchical density-based clusters that adapt to varying density, with no search distance to tune: set the smallest cluster size. Writes each feature's cluster (-1 for noise) and membership probability.",
  group: "Density Clustering",
  parameters: [
    {
      id: "layer",
      label: "Layer",
      type: "layer",
      required: true,
      geometryFilter: ["point", "polygon"],
    },
    {
      id: "minClusterSize",
      label: "Minimum cluster size",
      type: "number",
      default: 5,
      min: 2,
      step: 1,
    },
    {
      id: "minSamples",
      label: "Minimum samples (0 = cluster size)",
      type: "number",
      default: 0,
      min: 0,
      step: 1,
      description:
        "Higher values make the clustering more conservative, labelling more points as noise.",
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const minClusterSize = Math.max(
      2,
      Number.isFinite(Number(ctx.parameters.minClusterSize ?? 5))
        ? Math.round(Number(ctx.parameters.minClusterSize ?? 5))
        : 5,
    );
    const rawSamples = Math.round(Number(ctx.parameters.minSamples ?? 0));
    const minSamples = rawSamples > 0 ? rawSamples : minClusterSize;
    const located = locatedFeaturesFromSource(source);
    const n = located.coords.length;
    if (n < source.featureCount)
      ctx.log(`Skipped ${source.featureCount - n} feature(s) without a location.`);
    if (minSamples > n) {
      ctx.log(`Error: minimum samples must not exceed the ${n} locatable features.`);
      return;
    }
    if (n < minClusterSize) {
      ctx.log(`Error: need at least ${minClusterSize} locatable features (found ${n}).`);
      return;
    }
    if (n > MAX_HDBSCAN_FEATURES) {
      ctx.log(
        `Error: ${n} features exceeds the ${MAX_HDBSCAN_FEATURES}-feature limit for HDBSCAN.`,
      );
      return;
    }
    const radius = getActiveMeanRadiusMeters();
    const xyz = located.coords.map((c) => toChordSpace(c, radius));
    // Arc length from the chord: cheap and exact on the sphere.
    const dist = (i: number, j: number): number => {
      const a = xyz[i];
      const b = xyz[j];
      const chord = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      return 2 * radius * Math.asin(Math.min(1, chord / (2 * radius)));
    };
    const result = hdbscan(n, dist, minClusterSize, minSamples);
    const noise = result.labels.filter((l) => l < 0).length;
    ctx.log(
      `HDBSCAN (minimum cluster size ${minClusterSize}, minimum samples ${minSamples}): ${result.clusterCount} cluster(s), ${noise} noise point(s) of ${n}.`,
    );
    const out = withModelFieldsFromSource(source, located.indices, (row) => ({
      cluster: result.labels[row],
      cluster_prob: result.probabilities[row],
    }));
    ctx.addResultLayer?.(`${layer.name} (HDBSCAN)`, featureCollection(out), {
      graduatedField: "cluster",
    });
  },
};

// -- Kriging variogram diagnostics and cross-validation ---------------------

const VARIOGRAM_MODELS: VariogramModel[] = ["spherical", "exponential", "gaussian", "linear"];

export const krigingDiagnosticsTool: ProcessingAlgorithm = {
  id: "kriging-diagnostics",
  name: "Kriging variogram and cross-validation",
  description:
    "Fit a semivariogram to a point field the way the Interpolation (IDW / Kriging) raster tool does, then leave-one-out cross-validate ordinary kriging: per-point predictions, errors and standardized errors, plus RMSE and RMSSE. Compare all models to pick one.",
  group: "Geostatistics",
  parameters: [
    {
      id: "layer",
      label: "Point layer",
      type: "layer",
      required: true,
      geometryFilter: ["point"],
    },
    { id: "field", label: "Value field", type: "field", required: true },
    {
      id: "model",
      label: "Variogram model",
      type: "select",
      default: "compare",
      options: [
        { value: "compare", label: "Compare all (keep lowest RMSE)" },
        { value: "spherical", label: "Spherical" },
        { value: "exponential", label: "Exponential" },
        { value: "gaussian", label: "Gaussian" },
        { value: "linear", label: "Linear" },
      ],
    },
    {
      id: "lags",
      label: "Lag bins",
      type: "number",
      default: 12,
      min: 3,
      max: 50,
      step: 1,
    },
    {
      id: "maxLag",
      label: "Maximum lag (m, 0 = full extent)",
      type: "number",
      default: 0,
      min: 0,
      description:
        "Pairs farther apart are left out of the semivariogram. Half the extent is a common choice.",
    },
  ],
  run: (ctx) => {
    const layer = getLayer(ctx);
    const field = String(ctx.parameters.field ?? "");
    const source = resolveLayerVectorSource(layer);
    if (!layer || !source) {
      ctx.log("Error: layer has no GeoJSON data");
      return;
    }
    const sample = collectNumericSampleFromSource(source, field, numericFieldValue);
    const skipped = source.featureCount - sample.indices.length;
    if (skipped)
      ctx.log(`Skipped ${skipped} feature(s) without a location or numeric "${field}" value.`);
    // Duplicate locations make the kriging matrix singular: average them.
    const byLocation = new Map<
      string,
      { coord: [number, number]; sum: number; count: number; indices: number[] }
    >();
    sample.coords.forEach((coord, i) => {
      const longitude = coord[0] === 180 ? -180 : coord[0];
      const key = `${longitude},${coord[1]}`;
      const entry = byLocation.get(key);
      if (entry) {
        entry.sum += sample.values[i];
        entry.count++;
        entry.indices.push(sample.indices[i]);
      } else {
        byLocation.set(key, {
          coord,
          sum: sample.values[i],
          count: 1,
          indices: [sample.indices[i]],
        });
      }
    });
    const sites = [...byLocation.values()];
    const n = sites.length;
    if (n < 4) {
      ctx.log(`Error: need at least 4 distinct locations with a numeric "${field}" (found ${n}).`);
      return;
    }
    if (n > MAX_KRIGING_CV_FEATURES) {
      ctx.log(
        `Error: ${n} locations exceeds the ${MAX_KRIGING_CV_FEATURES}-point limit for cross-validation.`,
      );
      return;
    }
    if (n < sample.values.length) {
      ctx.log(`Averaged ${sample.values.length - n} duplicate location(s).`);
    }
    const z = sites.map((s) => s.sum / s.count);
    const dist = (i: number, j: number): number => greatCircleM(sites[i].coord, sites[j].coord);
    const lags = Math.min(50, Math.max(3, Math.round(Number(ctx.parameters.lags ?? 12)) || 12));
    const rawMaxLag = Number(ctx.parameters.maxLag ?? 0);
    const empirical = empiricalVariogram(n, dist, z, lags, rawMaxLag > 0 ? rawMaxLag : undefined);
    if (!empirical.bins.length || !(empirical.maxLag > 0)) {
      ctx.log(
        "Error: could not build a semivariogram (all points coincide or no pairs within the maximum lag).",
      );
      return;
    }
    ctx.log(
      `Empirical semivariogram of "${field}" (n=${n}, ${lags} lags to ${fmt(
        empirical.maxLag,
        1,
      )} m):`,
    );
    ctx.log(`  ${pad("Lag (m)", 14)}${pad("Semivariance", 16)}Pairs`);
    for (const bin of empirical.bins) {
      ctx.log(`  ${pad(fmt(bin.lag, 1), 14)}${pad(fmt(bin.gamma, 4), 16)}${bin.pairs}`);
    }
    const choice = String(ctx.parameters.model ?? "compare");
    if (choice !== "compare" && !VARIOGRAM_MODELS.includes(choice as VariogramModel)) {
      ctx.log("Error: choose a supported variogram model or compare.");
      return;
    }
    const models = choice === "compare" ? VARIOGRAM_MODELS : [choice as VariogramModel];
    let best: { fit: VariogramFit; cv: KrigingCrossValidation } | null = null;
    ctx.log(
      `  ${pad("Model", 13)}${pad("Nugget", 12)}${pad("Partial sill", 14)}${pad(
        "Range (m)",
        12,
      )}${pad("ME", 11)}${pad("RMSE", 11)}RMSSE`,
    );
    for (const model of models) {
      if (ctx.signal?.aborted) return;
      const fit = fitVariogram(empirical.bins, model, empirical.maxLag);
      if (!fit) continue;
      const cv = krigingLeaveOneOut(n, dist, z, fit);
      if (!cv) {
        ctx.log(`  ${pad(model, 13)}singular kriging system; skipped`);
        continue;
      }
      if (!cv.variances.every((value) => Number.isFinite(value) && value > 0)) {
        ctx.log(`  ${pad(model, 13)}invalid prediction variances; skipped`);
        continue;
      }
      if (!Number.isFinite(cv.rmse) || !cv.predicted.every(Number.isFinite)) {
        ctx.log(`  ${pad(model, 13)}nonfinite predictions; skipped`);
        continue;
      }
      ctx.log(
        `  ${pad(model, 13)}${pad(fmt(fit.nugget, 4), 12)}${pad(
          fmt(fit.sill, 4),
          14,
        )}${pad(fmt(fit.range, 1), 12)}${pad(fmt(cv.meanError, 4), 11)}${pad(
          fmt(cv.rmse, 4),
          11,
        )}${fmt(cv.rmsse, 3)}`,
      );
      if (!best || cv.rmse < best.cv.rmse) best = { fit, cv };
    }
    if (!best) {
      ctx.log("Error: no variogram model could be cross-validated");
      return;
    }
    const { fit, cv } = best;
    ctx.log(
      `Leave-one-out cross-validation (${fit.model}): mean error ${fmt(
        cv.meanError,
        4,
      )}, RMSE ${fmt(cv.rmse, 4)}, mean standardized error ${fmt(
        cv.meanStandardizedError,
        4,
      )}, RMSSE ${fmt(cv.rmsse, 3)}, r ${fmt(cv.correlation, 3)}.`,
    );
    ctx.log(
      "  Mean error near 0 means unbiased; RMSSE near 1 means the kriging variance is realistic (above 1: underestimated, below 1: overestimated).",
    );
    const rows = sites.flatMap((site, siteIndex) =>
      site.indices.map((featureIndex) => ({ featureIndex, siteIndex })),
    );
    const out = withModelFieldsFromSource(
      source,
      rows.map((row) => row.featureIndex),
      (row) => {
        const i = rows[row].siteIndex;
        return {
          cv_observed: z[i],
          cv_pred: cv.predicted[i],
          cv_error: cv.errors[i],
          cv_variance: cv.variances[i],
          cv_std_error: cv.standardizedErrors[i],
        };
      },
    );
    ctx.addResultLayer?.(`${layer.name} (kriging cross-validation)`, featureCollection(out), {
      graduatedField: "cv_std_error",
    });
  },
};

export const STATISTICS_TOOLS: ProcessingAlgorithm[] = [
  globalMoransITool,
  localMoransITool,
  getisOrdTool,
  averageNearestNeighborTool,
  kernelDensityTool,
  emergingHotSpotTool,
  compositeScoreTool,
  olsRegressionTool,
  gwrTool,
  dbscanTool,
  hdbscanTool,
  krigingDiagnosticsTool,
];

export function getStatisticsTool(id: string): ProcessingAlgorithm | undefined {
  return STATISTICS_TOOLS.find((tool) => tool.id === id);
}

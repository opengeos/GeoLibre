/**
 * Length, perimeter, and area of GeoJSON geometries for the attribute table's
 * Field Calculator, in the same units as the Measure tool.
 *
 * By default (`"geodesic"`) lengths are summed geodesic distances between
 * consecutive vertices and areas are geodesic polygon areas, both on the
 * active body's ellipsoid (WGS 84 on Earth, the body's own figure on the Moon
 * or Mars) through the helpers in `@geolibre/core`. With `"planar"` the
 * vertices are projected onto a grid first: the project's map CRS
 * preset when it is a projected one, else the UTM zone of the geometry's
 * first vertex, and plane geometry is applied there, as the Measure panel's
 * planar method does. Coordinates are assumed to be lon/lat degrees
 * (EPSG:4326), which is what every layer in the store carries.
 */
import {
  geodesicLength,
  geodesicRingArea,
  getActiveEllipsoid,
  getMapCrsPreset,
  isLonLat,
  useAppStore,
} from "@geolibre/core";
import {
  createPlanarProjector,
  isMeasureMethod,
  MEASURE_METHODS,
  planarGridFor,
  planarLengthMeters,
  planarRingAreaMeters,
  type MeasureMethod,
  type PlanarGridSource,
  type PlanarProjector,
} from "@geolibre/plugins/planar-measure";
import type { Feature, Geometry, Position } from "geojson";

export type { MeasureMethod } from "@geolibre/plugins/planar-measure";

/** Length units, matching the Measure tool's `DistanceUnit` set. */
export type DistanceUnit = "meters" | "kilometers" | "miles" | "feet" | "yards" | "nautical-miles";

/** Area units, matching the Measure tool's `AreaUnit` set. */
export type AreaUnit =
  | "square-meters"
  | "square-kilometers"
  | "square-miles"
  | "hectares"
  | "acres"
  | "square-feet";

/** Multipliers from meters to each distance unit. */
const DISTANCE_FACTORS: Record<DistanceUnit, number> = {
  meters: 1,
  kilometers: 1 / 1000,
  miles: 1 / 1609.344,
  feet: 1 / 0.3048,
  yards: 1 / 0.9144,
  "nautical-miles": 1 / 1852,
};

/** Multipliers from square meters to each area unit. */
const AREA_FACTORS: Record<AreaUnit, number> = {
  "square-meters": 1,
  "square-kilometers": 1 / 1_000_000,
  "square-miles": 1 / 2_589_988.110336,
  hectares: 1 / 10_000,
  acres: 1 / 4046.8564224,
  "square-feet": 1 / 0.09290304,
};

/** Distance units in menu order (meters first, as the sensible default). */
export const DISTANCE_UNITS: readonly DistanceUnit[] = [
  "meters",
  "kilometers",
  "feet",
  "yards",
  "miles",
  "nautical-miles",
];

/** Area units in menu order (square meters first, as the sensible default). */
export const AREA_UNITS: readonly AreaUnit[] = [
  "square-meters",
  "square-kilometers",
  "hectares",
  "square-feet",
  "acres",
  "square-miles",
];

/** Short, language-neutral symbols for the unit dropdown (e.g. "km²", "ha"). */
export const UNIT_SYMBOLS: Record<DistanceUnit | AreaUnit, string> = {
  meters: "m",
  kilometers: "km",
  feet: "ft",
  yards: "yd",
  miles: "mi",
  "nautical-miles": "nmi",
  "square-meters": "m²",
  "square-kilometers": "km²",
  hectares: "ha",
  "square-feet": "ft²",
  acres: "ac",
  "square-miles": "mi²",
};

/** A geometry measurement the Field Calculator can insert. */
export type GeometryMetric = "length" | "perimeter" | "area";

/** A base geometry family a feature can contribute to a layer. */
export type GeometryFamily = "point" | "line" | "polygon";

/** Add every base family reachable from `geometry` (flattening collections). */
function collectBaseFamilies(
  geometry: Geometry | null | undefined,
  into: Set<GeometryFamily>,
): void {
  switch (geometry?.type) {
    case "Point":
    case "MultiPoint":
      into.add("point");
      break;
    case "LineString":
    case "MultiLineString":
      into.add("line");
      break;
    case "Polygon":
    case "MultiPolygon":
      into.add("polygon");
      break;
    case "GeometryCollection":
      // Collections are measurable (measure* recurse into them), so report the
      // families they actually contain.
      for (const member of geometry.geometries) {
        collectBaseFamilies(member, into);
      }
      break;
    default:
      break;
  }
}

/**
 * The set of geometry families actually present across a layer's features,
 * flattening GeometryCollections. An empty set means no measurable geometry
 * (e.g. a DuckDB query layer whose rows have no geometry); a set larger than one
 * is a mixed layer. Reporting the concrete families (rather than collapsing to a
 * single "mixed") lets the Field Calculator offer only the metrics that apply —
 * a point+line layer gets Length, not a no-op Area.
 */
export function detectGeometryFamilies(features: Feature[]): Set<GeometryFamily> {
  const families = new Set<GeometryFamily>();
  for (const feature of features) {
    collectBaseFamilies(feature.geometry, families);
  }
  return families;
}

/**
 * Look up a unit's conversion factor, throwing on an unrecognized unit. The
 * geometry helpers are called from free-text expressions, so a typo like
 * `$area("hectare")` or `$length("km")` must surface as a per-feature error
 * (null cell, counted in `errors`) rather than silently returning the base unit
 * — a mistake that can be off by orders of magnitude.
 */
function distanceFactor(unit: DistanceUnit): number {
  const factor = DISTANCE_FACTORS[unit];
  if (factor === undefined) throw new Error(`Unknown distance unit: "${unit}"`);
  return factor;
}

function areaFactor(unit: AreaUnit): number {
  const factor = AREA_FACTORS[unit];
  if (factor === undefined) throw new Error(`Unknown area unit: "${unit}"`);
  return factor;
}

/**
 * Validate a measurement method the same way units are validated: a typo in a
 * free-text expression (`$area("ha", "plannar")`) must become a per-feature
 * error, not a silent fall-back to the default method.
 */
function checkMethod(method: MeasureMethod): MeasureMethod {
  if (!isMeasureMethod(method)) {
    throw new Error(`Unknown measure method: "${method}" (use ${MEASURE_METHODS.join(" or ")})`);
  }
  return method;
}

/**
 * The map CRS preset of the project, for a planar measurement made on it so
 * the Field Calculator agrees with the Measure panel on the same map.
 * `planarGridFor` ignores a geographic preset (Plate Carrée, the planetary
 * cylindrical grids) and measures in UTM instead. An `EPSG:<code>` map CRS
 * needs the async EPSG tables and is not resolved here; planar then falls
 * back to the UTM zone as well.
 */
function projectMapGrid(): PlanarGridSource {
  const preset = getMapCrsPreset(useAppStore.getState().preferences.map.mapCrs);
  return preset ? { code: preset.code, definition: preset.definition } : null;
}

/** The projector for a planar measurement of a geometry starting at `first`. */
function planarProjectorFor(first: Position): PlanarProjector {
  const ellipsoid = getActiveEllipsoid();
  return createPlanarProjector(
    planarGridFor([first[0], first[1]], ellipsoid, projectMapGrid()),
    ellipsoid,
  );
}

/**
 * Checks that every position is a lon/lat and returns them unchanged, for
 * chaining. A latitude beyond ±90° has no geodesic
 * (GeographicLib returns NaN), so it throws: in a Field Calculator expression
 * that becomes a per-feature error, a null cell counted in `errors`, like an
 * unknown unit, rather than a NaN in the column.
 */
function assertLonLat(positions: Position[]): Position[] {
  for (const position of positions) {
    if (!isLonLat(position)) {
      throw new Error(
        `Invalid position [${position[0]}, ${position[1]}]: latitude must be within ±90°`,
      );
    }
  }
  return positions;
}

/**
 * Absolute polygon area (outer ring minus holes) in square meters. Each ring is
 * measured as the smaller side it bounds: a hole enclosing more than half the
 * body would be measured as its complement and subtracted wrongly. Such holes
 * are not expected in practice.
 */
function polygonAreaMeters(rings: Position[][], method: MeasureMethod): number {
  if (rings.length === 0) return 0;
  if (method === "planar" && rings[0].length > 0) {
    const projector = planarProjectorFor(rings[0][0]);
    let planar = planarRingAreaMeters(assertLonLat(rings[0]), projector);
    for (let i = 1; i < rings.length; i += 1) {
      planar -= planarRingAreaMeters(assertLonLat(rings[i]), projector);
    }
    return Math.max(0, planar);
  }
  let area = geodesicRingArea(assertLonLat(rings[0]));
  for (let i = 1; i < rings.length; i += 1) {
    area -= geodesicRingArea(assertLonLat(rings[i]));
  }
  return Math.max(0, area);
}

/** Length of a run of positions by the chosen method, in metres. */
function runLengthMeters(positions: Position[], method: MeasureMethod): number {
  if (positions.length < 2) return 0;
  if (method === "planar") {
    return planarLengthMeters(assertLonLat(positions), planarProjectorFor(positions[0]));
  }
  return geodesicLength(assertLonLat(positions));
}

/** Summed perimeter in meters of a polygon's rings (outer + holes). */
function polygonPerimeterMeters(rings: Position[][], method: MeasureMethod): number {
  let total = 0;
  for (const ring of rings) {
    // Close the ring so the final vertex→first vertex segment is counted even
    // when the source coordinates are not explicitly closed. Compare endpoints
    // by coordinate value, not array identity — GeoJSON rings never reuse the
    // same Position instance for their first and last point.
    const first = ring[0];
    const last = ring.at(-1);
    const isClosed = !!last && first[0] === last[0] && first[1] === last[1];
    const closed = ring.length > 0 && !isClosed ? [...ring, first] : ring;
    total += runLengthMeters(closed, method);
  }
  return total;
}

/**
 * Length in the given unit of a line geometry (meters by default), geodesic
 * unless `method` is `"planar"`. Returns 0 for geometries that have no linear
 * extent (points, polygons — use `measurePerimeter` for a polygon's boundary).
 * GeometryCollections sum their members.
 */
export function measureLength(
  geometry: Geometry | null | undefined,
  unit: DistanceUnit = "meters",
  method: MeasureMethod = "geodesic",
): number {
  const factor = distanceFactor(unit);
  checkMethod(method);
  if (!geometry) return 0;
  return lengthMeters(geometry, method) * factor;
}

function lengthMeters(geometry: Geometry, method: MeasureMethod): number {
  switch (geometry.type) {
    case "LineString":
      return runLengthMeters(geometry.coordinates, method);
    case "MultiLineString":
      return geometry.coordinates.reduce((sum, line) => sum + runLengthMeters(line, method), 0);
    case "GeometryCollection":
      return geometry.geometries.reduce((sum, g) => sum + lengthMeters(g, method), 0);
    default:
      return 0;
  }
}

/**
 * Perimeter in the given unit of a polygon geometry (meters by default),
 * geodesic unless `method` is `"planar"`. Returns 0 for non-polygon
 * geometries. GeometryCollections sum their members.
 */
export function measurePerimeter(
  geometry: Geometry | null | undefined,
  unit: DistanceUnit = "meters",
  method: MeasureMethod = "geodesic",
): number {
  const factor = distanceFactor(unit);
  checkMethod(method);
  if (!geometry) return 0;
  return perimeterMeters(geometry, method) * factor;
}

function perimeterMeters(geometry: Geometry, method: MeasureMethod): number {
  switch (geometry.type) {
    case "Polygon":
      return polygonPerimeterMeters(geometry.coordinates, method);
    case "MultiPolygon":
      return geometry.coordinates.reduce(
        (sum, rings) => sum + polygonPerimeterMeters(rings, method),
        0,
      );
    case "GeometryCollection":
      return geometry.geometries.reduce((sum, g) => sum + perimeterMeters(g, method), 0);
    default:
      return 0;
  }
}

/**
 * Area in the given unit of a polygon geometry (square meters by default),
 * geodesic unless `method` is `"planar"`. Returns 0 for non-polygon
 * geometries. GeometryCollections sum their members.
 */
export function measureArea(
  geometry: Geometry | null | undefined,
  unit: AreaUnit = "square-meters",
  method: MeasureMethod = "geodesic",
): number {
  const factor = areaFactor(unit);
  checkMethod(method);
  if (!geometry) return 0;
  return areaMeters(geometry, method) * factor;
}

function areaMeters(geometry: Geometry, method: MeasureMethod): number {
  switch (geometry.type) {
    case "Polygon":
      return polygonAreaMeters(geometry.coordinates, method);
    case "MultiPolygon":
      return geometry.coordinates.reduce((sum, rings) => sum + polygonAreaMeters(rings, method), 0);
    case "GeometryCollection":
      return geometry.geometries.reduce((sum, g) => sum + areaMeters(g, method), 0);
    default:
      return 0;
  }
}

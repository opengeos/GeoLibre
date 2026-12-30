/**
 * Planar (grid) measurement, the explicit alternative to the geodesic
 * measurements GeoLibre makes by default.
 *
 * A planar measurement projects the lon/lat vertices into a projected CRS and
 * applies plane geometry there: Euclidean distance, the shoelace area, a grid
 * bearing from grid north. It is what a surveyor or a cadastre reads off a
 * plan, and it differs from the geodesic value by the projection's scale
 * distortion (about 0.04 % at a UTM central meridian, growing away from it).
 *
 * The grid is the map's own projected CRS when one is active (a Swiss map
 * measures in CH1903+/LV95), else the UTM zone of the segment's or ring's
 * first vertex on the active body's ellipsoid, which on Earth is the usual
 * EPSG:326xx / 327xx zone. Earth lon/lat are treated as WGS 84.
 */
import type { Ellipsoid } from "@geolibre/core";
import type { MeasureGeometryCalculator, MeasurePoint } from "maplibre-gl-components";
import proj4 from "proj4";

export type MeasureMethod = "geodesic" | "planar";

export const MEASURE_METHODS = ["geodesic", "planar"] as const satisfies readonly MeasureMethod[];

export function isMeasureMethod(value: unknown): value is MeasureMethod {
  return (MEASURE_METHODS as readonly unknown[]).includes(value);
}

/** A projected CRS planar measurements are made in. */
export interface PlanarGrid {
  /** Authority code (`EPSG:32638`) or, off Earth, a descriptive id (`TM:38N`). */
  code: string;
  /** Short label for the UI (`UTM 38N`, `EPSG:2056`). */
  label: string;
  /** PROJ string of the grid. */
  definition: string;
}

/** Lon/lat ⇄ grid converter for one {@link PlanarGrid}. */
export interface PlanarProjector {
  grid: PlanarGrid;
  forward: (lon: number, lat: number) => [number, number];
  inverse: (x: number, y: number) => [number, number];
}

/** A projected map CRS the host reports as active; `null`/`undefined` means Mercator/globe. */
export type PlanarGridSource = Pick<PlanarGrid, "code" | "definition"> | null | undefined;

/**
 * The map CRS a calculator measures on, or a function that reads it when a
 * measurement is made, so a map CRS switch applies to the next measurement
 * without rebuilding the calculator.
 */
export type PlanarGridResolver = PlanarGridSource | (() => PlanarGridSource);

function resolveGrid(mapCrs: PlanarGridResolver): PlanarGridSource {
  return typeof mapCrs === "function" ? mapCrs() : mapCrs;
}

/** WGS 84 as `@geolibre/core` describes Earth. */
const WGS84 = { semiMajorAxisMeters: 6378137, inverseFlattening: 298.257223563 };

function ellipsoidParams(ellipsoid: Ellipsoid): string {
  const a = ellipsoid.semiMajorAxisMeters;
  return ellipsoid.inverseFlattening > 0
    ? `+a=${a} +rf=${ellipsoid.inverseFlattening}`
    : `+a=${a} +b=${a}`;
}

function isWgs84(ellipsoid: Ellipsoid): boolean {
  return (
    Math.abs(ellipsoid.semiMajorAxisMeters - WGS84.semiMajorAxisMeters) < 0.5 &&
    Math.abs(ellipsoid.inverseFlattening - WGS84.inverseFlattening) < 1e-6
  );
}

/** The UTM zone number (1–60) whose 6° strip holds `lon`. */
export function utmZoneFor(lon: number): number {
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  return Math.min(60, Math.max(1, Math.floor((wrapped + 180) / 6) + 1));
}

/**
 * The UTM zone grid of a position on `ellipsoid`: EPSG:326xx/327xx on Earth,
 * the same transverse Mercator parameters on another body's figure (no
 * authority defines UTM there, so the code is descriptive).
 */
export function utmGridFor(lon: number, lat: number, ellipsoid: Ellipsoid): PlanarGrid {
  const zone = utmZoneFor(lon);
  const south = lat < 0;
  const hemisphere = south ? "S" : "N";
  const definition =
    `+proj=tmerc +lat_0=0 +lon_0=${zone * 6 - 183} +k=0.9996 +x_0=500000 ` +
    `+y_0=${south ? 10000000 : 0} ${ellipsoidParams(ellipsoid)} +units=m +no_defs`;
  if (isWgs84(ellipsoid)) {
    return {
      code: `EPSG:${(south ? 32700 : 32600) + zone}`,
      label: `UTM ${zone}${hemisphere}`,
      definition,
    };
  }
  return {
    code: `TM:${zone}${hemisphere}`,
    label: `UTM ${zone}${hemisphere} (${ellipsoid.name})`,
    definition,
  };
}

/**
 * Whether a PROJ definition describes a projected CRS in metres, which is
 * what a planar measurement needs. A geographic CRS (`+proj=longlat`, as the
 * Plate Carrée and planetary cylindrical presets are) would make proj4 hand
 * back degrees, and a grid in feet would be summed as metres; neither is a
 * grid to measure on, so the UTM fallback is used instead.
 */
export function isMetricGridDefinition(definition: string): boolean {
  if (/\+proj=(longlat|latlong|lonlat|latlon|geocent)\b/.test(definition)) return false;
  const units = /\+units=(\S+)/.exec(definition)?.[1];
  if (units !== undefined && units !== "m") return false;
  return !/\+to_meter=/.test(definition);
}

/**
 * The grid for a measurement starting at `first`: the active map CRS when it
 * is a projected one in metres, else the UTM zone of `first`.
 */
export function planarGridFor(
  first: readonly [number, number] | { lng: number; lat: number },
  ellipsoid: Ellipsoid,
  mapCrs?: PlanarGridSource,
): PlanarGrid {
  if (mapCrs && isMetricGridDefinition(mapCrs.definition)) {
    return { code: mapCrs.code, label: mapCrs.code, definition: mapCrs.definition };
  }
  const [lon, lat] = "lng" in first ? [first.lng, first.lat] : [first[0], first[1]];
  return utmGridFor(lon, lat, ellipsoid);
}

const projectors = new Map<string, PlanarProjector>();

/** A cached lon/lat ⇄ grid converter; lon/lat are on `ellipsoid`. */
export function createPlanarProjector(grid: PlanarGrid, ellipsoid: Ellipsoid): PlanarProjector {
  const key = `${grid.definition}|${ellipsoidParams(ellipsoid)}`;
  const cached = projectors.get(key);
  if (cached) return cached;
  const source = isWgs84(ellipsoid)
    ? "+proj=longlat +datum=WGS84 +no_defs"
    : `+proj=longlat ${ellipsoidParams(ellipsoid)} +no_defs`;
  const converter = proj4(source, grid.definition);
  const projector: PlanarProjector = {
    grid,
    forward: (lon, lat) => {
      const [x, y] = converter.forward([lon, lat]) as [number, number];
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error(`Position [${lon}, ${lat}] cannot be projected to ${grid.label}`);
      }
      return [x, y];
    },
    inverse: (x, y) => converter.inverse([x, y]) as [number, number],
  };
  projectors.set(key, projector);
  return projector;
}

/** Summed Euclidean length in metres of a run of lon/lat positions on the grid. */
export function planarLengthMeters(
  positions: readonly (readonly [number, number] | number[])[],
  projector: PlanarProjector,
): number {
  let total = 0;
  let previous: [number, number] | null = null;
  for (const position of positions) {
    const point = projector.forward(position[0], position[1]);
    if (previous) total += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
    previous = point;
  }
  return total;
}

/** Absolute shoelace area in square metres of a ring (closed or not) on the grid. */
export function planarRingAreaMeters(
  ring: readonly (readonly [number, number] | number[])[],
  projector: PlanarProjector,
): number {
  if (ring.length < 3) return 0;
  const points = ring.map((position) => projector.forward(position[0], position[1]));
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) points.push(first);
  let twice = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    twice += points[i][0] * points[i + 1][1] - points[i + 1][0] * points[i][1];
  }
  return Math.abs(twice) / 2;
}

/**
 * A `MeasureControl` calculator that measures on a grid: distance, area and
 * grid bearing in the active map CRS, or the UTM zone of each segment's or
 * ring's first vertex. The grid in use is reported through `onGrid`, so the
 * panel can name it.
 */
export function createPlanarMeasureCalculator(
  ellipsoid: Ellipsoid,
  mapCrs?: PlanarGridResolver,
  onGrid?: (grid: PlanarGrid) => void,
): MeasureGeometryCalculator {
  const projectorFor = (first: MeasurePoint): PlanarProjector => {
    const projector = createPlanarProjector(
      planarGridFor(first, ellipsoid, resolveGrid(mapCrs)),
      ellipsoid,
    );
    onGrid?.(projector.grid);
    return projector;
  };
  return {
    distance: (from, to) => {
      const projector = projectorFor(from);
      return planarLengthMeters(
        [
          [from.lng, from.lat],
          [to.lng, to.lat],
        ],
        projector,
      );
    },
    area: (points) => {
      if (points.length < 3) return 0;
      const projector = projectorFor(points[0]);
      return planarRingAreaMeters(
        points.map((point) => [point.lng, point.lat] as [number, number]),
        projector,
      );
    },
    bearing: (from, to) => {
      const projector = projectorFor(from);
      const [x1, y1] = projector.forward(from.lng, from.lat);
      const [x2, y2] = projector.forward(to.lng, to.lat);
      const degrees = (Math.atan2(x2 - x1, y2 - y1) * 180) / Math.PI;
      return ((degrees % 360) + 360) % 360;
    },
    destination: (start, distanceMeters, bearingDegrees) => {
      const projector = projectorFor(start);
      const [x, y] = projector.forward(start.lng, start.lat);
      const radians = (bearingDegrees * Math.PI) / 180;
      const [lng, lat] = projector.inverse(
        x + distanceMeters * Math.sin(radians),
        y + distanceMeters * Math.cos(radians),
      );
      return { lng, lat };
    },
    circleArea: (_center, radiusMeters) => Math.PI * radiusMeters * radiusMeters,
  };
}

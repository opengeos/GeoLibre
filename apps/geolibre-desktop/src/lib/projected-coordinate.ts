import {
  getMapCrsPreset,
  MAP_CRS_PRESETS,
  parseMapCrsEpsgCode,
  type ProjectPreferences,
} from "@geolibre/core";
import { resolveEpsgProjection } from "@geolibre/map/epsg-proj4";
import { formatLatLon } from "./coordinates";

export interface ProjectedCoordinateMatch {
  kind: "epsg";
  code: number;
  x: number;
  y: number;
  lat: number;
  lon: number;
  /** Human-readable label shown in place search and notifications. */
  displayName: string;
}

// Linear-time number token: avoid backtracking on long digit strings and
// enforce 3-digit apostrophe grouping (e.g. `2'600'000` valid, `2'60'0000` invalid).
const NUMBER_TOKEN = String.raw`[+-]?(?:\d{1,3}(?:['\u2019]\d{3})+|\d+)(?:\.\d+)?`;
const SEPARATOR = String.raw`(?:\s*[,;/]\s*|\s+)`;
const PAIR_RE = new RegExp(`^(${NUMBER_TOKEN})${SEPARATOR}(${NUMBER_TOKEN})$`);
// Linear-time prefix tag match: slice the coordinate body after the delimiter
// instead of running a backtracking `.+` across whitespace/line separators.
const EPSG_PREFIX_TAG_RE = /^\(?EPSG\s*:\s*(\d{1,6})\)?[\s:,]+/i;
// Anchored suffix match (linear time, no quadratic backtracking on long whitespace).
const EPSG_TRAILING_TAG_RE = /\(?EPSG\s*:\s*(\d{1,6})\)?$/i;

function parseNumberToken(token: string): number {
  const cleaned = token.replace(/['\u2019]/g, "");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Determine the active projected EPSG code from the project's map preferences
 * and active rendering engine so bare coordinate pairs (e.g. `2600000, 1200000`
 * in LV95) resolve in the CRS the user is currently viewing or reading out.
 *
 * Precedence: an explicit EPSG coordinate readout (`coordinateFormat === "epsg"`)
 * wins first; otherwise the active rendering engine's projected CRS (`mapCrs`
 * for MapLibre, `arcgisWkid` for ArcGIS) is used. Geographic WGS84 (4326) and
 * global Web Mercator (3857/900913/102100/102113) are excluded so ordinary
 * two-number search queries do not hijack geocoder lookups.
 */
const EXCLUDED_IMPLICIT_EPSG_CODES = new Set([4326, 3857, 900913, 102100, 102113]);

export function activeSearchEpsgCode(
  preferences: Pick<ProjectPreferences, "map"> | undefined,
  primaryRenderer?: string,
): number | null {
  const map = preferences?.map;
  if (!map) return null;
  if (
    map.coordinateFormat === "epsg" &&
    typeof map.coordinateEpsgCode === "number" &&
    Number.isInteger(map.coordinateEpsgCode) &&
    map.coordinateEpsgCode > 0
  ) {
    // If the user explicitly chose an excluded readout CRS (e.g. 4326 or 3857),
    // return null rather than silently falling back to a different map CRS.
    return EXCLUDED_IMPLICIT_EPSG_CODES.has(map.coordinateEpsgCode) ? null : map.coordinateEpsgCode;
  }
  const mapCrsEpsg = (() => {
    if (!map.mapCrs) return null;
    const direct = parseMapCrsEpsgCode(map.mapCrs);
    if (direct && !EXCLUDED_IMPLICIT_EPSG_CODES.has(direct)) return direct;
    const preset = getMapCrsPreset(map.mapCrs);
    const presetEpsg = preset ? parseMapCrsEpsgCode(preset.code) : null;
    return presetEpsg && !EXCLUDED_IMPLICIT_EPSG_CODES.has(presetEpsg) ? presetEpsg : null;
  })();
  const arcgisEpsg =
    typeof map.arcgisWkid === "number" &&
    Number.isInteger(map.arcgisWkid) &&
    map.arcgisWkid > 0 &&
    !EXCLUDED_IMPLICIT_EPSG_CODES.has(map.arcgisWkid)
      ? map.arcgisWkid
      : null;

  if (primaryRenderer !== undefined) {
    const epsgByRenderer: Record<string, number | null> = {
      arcgis: arcgisEpsg,
      maplibre: mapCrsEpsg,
    };
    return Object.prototype.hasOwnProperty.call(epsgByRenderer, primaryRenderer)
      ? (epsgByRenderer[primaryRenderer] ?? null)
      : null;
  }
  return mapCrsEpsg ?? arcgisEpsg;
}

function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1];
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "," ||
      ch === ";" ||
      ch === "/" ||
      ch === "-"
    ) {
      end -= 1;
    } else {
      break;
    }
  }
  return value.slice(0, end).trim();
}

function extractCodeAndPair(
  trimmed: string,
  defaultEpsgCode?: number | null,
): { code: number; pairText: string; explicit: boolean } | null {
  let code: number | null = null;
  let pairText = trimmed;
  let explicit = false;

  const prefixMatch = EPSG_PREFIX_TAG_RE.exec(trimmed);
  if (prefixMatch) {
    code = Number(prefixMatch[1]);
    pairText = trimmed.slice(prefixMatch[0].length).trim();
    explicit = true;
  } else {
    const suffixMatch = EPSG_TRAILING_TAG_RE.exec(trimmed);
    if (suffixMatch && suffixMatch.index > 0) {
      pairText = trimTrailingSeparators(trimmed.slice(0, suffixMatch.index));
      code = Number(suffixMatch[1]);
      explicit = true;
    } else if (
      typeof defaultEpsgCode === "number" &&
      Number.isInteger(defaultEpsgCode) &&
      defaultEpsgCode > 0
    ) {
      code = defaultEpsgCode;
    }
  }

  if (!code || !Number.isInteger(code) || code <= 0) return null;
  if (!PAIR_RE.test(pairText)) return null;
  return { code, pairText, explicit };
}

/**
 * Synchronous pre-check so callers can skip async EPSG resolution for ordinary
 * place names (e.g. `"Zurich"`) without delaying geocoder debounce.
 */
export function looksLikeProjectedCoordinate(
  text: string,
  defaultEpsgCode?: number | null,
): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && extractCodeAndPair(trimmed, defaultEpsgCode) !== null;
}

const proj4ToWgs84Cache = new Map<
  string,
  {
    forward: (coords: [number, number]) => [number, number];
    inverse: (coords: [number, number]) => [number, number];
  }
>();

function getProj4ToWgs84Converter(
  proj4Fn: (
    from: string,
    to: string,
  ) => {
    forward: (coords: [number, number]) => [number, number];
    inverse: (coords: [number, number]) => [number, number];
  },
  definition: string,
) {
  let converter = proj4ToWgs84Cache.get(definition);
  if (!converter) {
    converter = proj4Fn(definition, "EPSG:4326");
    proj4ToWgs84Cache.set(definition, converter);
  }
  return converter;
}

/**
 * Parse a projected or explicitly EPSG-tagged coordinate string into WGS84 `(lat, lon)`.
 *
 * Coordinates follow GeoLibre's status-bar `(x, y)` / `(easting, northing)` /
 * `(lon, lat)` order (matching `formatCoordinate`), so pasting
 * `2600000.00, 1200000.00 (EPSG:2056)` or `7.438632, 46.951083 (EPSG:4326)`
 * round-trips directly back to the exact map point.
 *
 * Accepts:
 * - Explicit EPSG-tagged inputs matching the status bar format and common variants:
 *   `2600000.00, 1200000.00 (EPSG:2056)`, `EPSG:2056 2600000 1200000`,
 *   `EPSG:3857 -8237642 4970351`, `2'600'000, 1'200'000 EPSG:2056`
 * - Bare numeric pairs (`2600000, 1200000`, `2'600'000 1'200'000`) when
 *   `defaultEpsgCode` is provided (from the active Map CRS or EPSG readout).
 */
export async function parseProjectedCoordinate(
  text: string,
  options: { defaultEpsgCode?: number | null } = {},
): Promise<ProjectedCoordinateMatch | null> {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const extracted = extractCodeAndPair(trimmed, options.defaultEpsgCode);
  if (!extracted) return null;
  const { code, pairText, explicit } = extracted;

  const pairMatch = PAIR_RE.exec(pairText);
  if (!pairMatch) return null;

  const x = parseNumberToken(pairMatch[1]);
  const y = parseNumberToken(pairMatch[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

  let lon: number;
  let lat: number;
  let geographic = false;
  try {
    const projection = await resolveEpsgProjection(code);
    if (!projection) return null;
    geographic = projection.geographic;

    // Match `createProjectedReadout` in `coordinate-format.ts`, which displays
    // native CRS units (applying `conversionFactors`, e.g. grads in EPSG:4807),
    // so pasted status-bar readouts always round-trip in identical units.
    const { x: fx, y: fy } = projection.conversionFactors;
    const converter = getProj4ToWgs84Converter(projection.proj4, projection.definition);
    const result = converter.forward([x * fx, y * fy]);
    lon = result[0];
    lat = result[1];
    if (
      !Number.isFinite(lon) ||
      !Number.isFinite(lat) ||
      lon < -180 ||
      lon > 180 ||
      lat < -90 ||
      lat > 90
    ) {
      return null;
    }
    // Check numerical invertibility in native units (catches singular/wrapped
    // inputs where proj4 folds extreme coordinates into a different spot).
    const back = converter.inverse([lon, lat]);
    if (!back || !Number.isFinite(back[0]) || !Number.isFinite(back[1])) return null;
    const backX = back[0] / fx;
    const backY = back[1] / fy;
    const tol = Math.max(1e-3, 1e-6 * Math.max(Math.abs(x), Math.abs(y)));
    if (Math.hypot(backX - x, backY - y) > tol) return null;

    // For bare numeric pairs without an explicit `EPSG:` tag, reject inputs
    // that fall outside the CRS's expected domain (e.g. `150, 200` when
    // EPSG:2056 is active) so ordinary numbers do not hijack place search.
    if (!explicit && !geographic) {
      const epsgTag = `EPSG:${code}`;
      const preset = MAP_CRS_PRESETS.find((candidate) => candidate.code.toUpperCase() === epsgTag);
      if (preset?.bounds) {
        const [west, south, east, north] = preset.bounds;
        if (lon < west - 5 || lon > east + 5 || lat < south - 5 || lat > north + 5) {
          return null;
        }
      } else {
        const projMatch = /\+proj=(\S+)/.exec(projection.definition);
        const projName = projMatch?.[1]?.toLowerCase() ?? "";
        const isGlobalProj =
          projName === "merc" ||
          projName === "webmerc" ||
          projName === "eqc" ||
          projName === "robin" ||
          projName === "moll" ||
          projName === "eck4" ||
          projName === "eqearth";
        if (!isGlobalProj) {
          const lon0Match = /\+lon_0=([+-]?\d+(?:\.\d+)?)/.exec(projection.definition);
          const lat0Match = /\+lat_0=([+-]?\d+(?:\.\d+)?)/.exec(projection.definition);
          const zoneMatch = /\+zone=(\d+)/.exec(projection.definition);
          const lat0 = lat0Match ? Number(lat0Match[1]) : null;
          const isPolarProj =
            lat0 !== null &&
            Math.abs(lat0) >= 60 &&
            (projName === "stere" ||
              projName === "laea" ||
              projName === "aeqd" ||
              projName === "ortho" ||
              projName === "gnom" ||
              projName === "nsper");
          const centralLon = lon0Match
            ? Number(lon0Match[1])
            : zoneMatch
              ? Number(zoneMatch[1]) * 6 - 183
              : null;
          // Skip the longitude window for polar projections where meridians
          // converge around the pole (e.g. EPSG:3995 / Arctic stereographic).
          if (centralLon !== null && !isPolarProj) {
            const dLon = Math.abs(((lon - centralLon + 540) % 360) - 180);
            if (dLon > 25) return null;
          }
          // Only enforce a latitude window around `+lat_0` when the projection
          // has a non-equatorial latitude of origin (e.g. national grids like
          // LV95). UTM and equator-origin transverse Mercator zones have
          // `+lat_0=0` yet validly span up to +/-84 degrees latitude.
          if (lat0 !== null && Math.abs(lat0) > 1e-6 && Math.abs(lat - lat0) > 20) {
            return null;
          }
          const x0Match = /\+x_0=([+-]?\d+(?:\.\d+)?)/.exec(projection.definition);
          const y0Match = /\+y_0=([+-]?\d+(?:\.\d+)?)/.exec(projection.definition);
          const hasLargeFalseOrigin =
            (x0Match && Math.abs(Number(x0Match[1])) >= 10_000) ||
            (y0Match && Math.abs(Number(y0Match[1])) >= 10_000);
          if (hasLargeFalseOrigin && Math.abs(x) < 1000 && Math.abs(y) < 1000) {
            return null;
          }
        }
      }
    }
  } catch {
    return null;
  }

  const digits = geographic ? 6 : 2;
  const formatted = `${x.toFixed(digits)}, ${y.toFixed(digits)} (EPSG:${code})`;
  return {
    kind: "epsg",
    code,
    x,
    y,
    lat,
    lon,
    displayName: `${formatted} (${formatLatLon({ lat, lon })})`,
  };
}

import {
  getMapCrsPreset,
  parseMapCrsEpsgCode,
  type PrimaryRenderer,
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

const NUMBER_TOKEN = String.raw`[+-]?\d(?:[\d'\u2019]*\d)?(?:\.\d+)?`;
const SEPARATOR = String.raw`(?:\s*[,;/]\s*|\s+)`;
const PAIR_RE = new RegExp(`^(${NUMBER_TOKEN})${SEPARATOR}(${NUMBER_TOKEN})$`);
// Do not consume `-` in the prefix delimiter so negative coordinates such as
// `EPSG:3857 -8237642 4970351` preserve their sign.
const EPSG_PREFIX_RE = /^\(?EPSG\s*:\s*(\d{1,6})\)?[\s:,]+(.+)$/i;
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
 */
export function activeSearchEpsgCode(
  preferences: Pick<ProjectPreferences, "map"> | undefined,
  primaryRenderer?: PrimaryRenderer,
): number | null {
  const map = preferences?.map;
  if (!map) return null;
  if (
    map.coordinateFormat === "epsg" &&
    typeof map.coordinateEpsgCode === "number" &&
    Number.isInteger(map.coordinateEpsgCode) &&
    map.coordinateEpsgCode > 0 &&
    map.coordinateEpsgCode !== 4326
  ) {
    return map.coordinateEpsgCode;
  }
  const mapCrsEpsg = (() => {
    if (!map.mapCrs) return null;
    const direct = parseMapCrsEpsgCode(map.mapCrs);
    if (direct && direct !== 4326) return direct;
    const preset = getMapCrsPreset(map.mapCrs);
    const presetEpsg = preset ? parseMapCrsEpsgCode(preset.code) : null;
    return presetEpsg && presetEpsg !== 4326 ? presetEpsg : null;
  })();
  const arcgisEpsg =
    typeof map.arcgisWkid === "number" &&
    Number.isInteger(map.arcgisWkid) &&
    map.arcgisWkid > 0 &&
    map.arcgisWkid !== 4326 &&
    map.arcgisWkid !== 3857 &&
    map.arcgisWkid !== 102100
      ? map.arcgisWkid
      : null;

  // eslint-disable-next-line local/no-renderer-kind-checks -- selects ArcGIS's arcgisWkid preference field when ArcGIS is active
  if (primaryRenderer === "arcgis") {
    return arcgisEpsg;
  }
  // eslint-disable-next-line local/no-renderer-kind-checks -- selects MapLibre's mapCrs preference field when MapLibre is active
  if (primaryRenderer === "maplibre") {
    return mapCrsEpsg;
  }
  return mapCrsEpsg ?? arcgisEpsg;
}

function extractCodeAndPair(
  trimmed: string,
  defaultEpsgCode?: number | null,
): { code: number; pairText: string } | null {
  let code: number | null = null;
  let pairText = trimmed;

  const prefixMatch = EPSG_PREFIX_RE.exec(trimmed);
  if (prefixMatch) {
    code = Number(prefixMatch[1]);
    pairText = prefixMatch[2].trim();
  } else {
    const suffixMatch = EPSG_TRAILING_TAG_RE.exec(trimmed);
    if (suffixMatch && suffixMatch.index > 0) {
      pairText = trimmed
        .slice(0, suffixMatch.index)
        .replace(/[\s,;/-]+$/, "")
        .trim();
      code = Number(suffixMatch[1]);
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
  return { code, pairText };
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
  const { code, pairText } = extracted;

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

    const scaledX = x * projection.conversionFactors.x;
    const scaledY = y * projection.conversionFactors.y;
    const converter = projection.proj4(projection.definition, "EPSG:4326");
    const result = converter.forward([scaledX, scaledY]);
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
    // Check numerical invertibility (catches singular/wrapped inputs where
    // proj4 folds extreme coordinates into a different spot on the sphere).
    const back = converter.inverse([lon, lat]);
    if (!back || !Number.isFinite(back[0]) || !Number.isFinite(back[1])) return null;
    const backX = back[0] / projection.conversionFactors.x;
    const backY = back[1] / projection.conversionFactors.y;
    const tol = Math.max(1, 1e-3 * Math.max(Math.abs(x), Math.abs(y)));
    if (Math.hypot(backX - x, backY - y) > tol) return null;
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

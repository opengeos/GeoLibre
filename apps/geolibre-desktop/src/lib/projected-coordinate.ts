import { getMapCrsPreset, parseMapCrsEpsgCode, type ProjectPreferences } from "@geolibre/core";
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
const EPSG_PREFIX_RE = /^\(?EPSG\s*:\s*(\d{1,6})\)?[\s:,-]+(.+)$/i;
const EPSG_SUFFIX_RE = /^(.+?)[\s,;/-]*\(?EPSG\s*:\s*(\d{1,6})\)?$/i;

function parseNumberToken(token: string): number {
  const cleaned = token.replace(/['\u2019]/g, "");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Determine the active projected EPSG code from the project's map preferences
 * so bare coordinate pairs (e.g. `2600000, 1200000` in LV95) resolve in the
 * CRS the user is currently viewing or reading out.
 */
export function activeSearchEpsgCode(
  preferences: Pick<ProjectPreferences, "map"> | undefined,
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
  if (map.mapCrs) {
    const direct = parseMapCrsEpsgCode(map.mapCrs);
    if (direct && direct !== 4326) return direct;
    const preset = getMapCrsPreset(map.mapCrs);
    const presetEpsg = preset ? parseMapCrsEpsgCode(preset.code) : null;
    if (presetEpsg && presetEpsg !== 4326) return presetEpsg;
  }
  if (
    typeof map.arcgisWkid === "number" &&
    Number.isInteger(map.arcgisWkid) &&
    map.arcgisWkid > 0 &&
    map.arcgisWkid !== 4326 &&
    map.arcgisWkid !== 3857 &&
    map.arcgisWkid !== 102100
  ) {
    return map.arcgisWkid;
  }
  return null;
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
    const suffixMatch = EPSG_SUFFIX_RE.exec(trimmed);
    if (suffixMatch) {
      pairText = suffixMatch[1].trim();
      code = Number(suffixMatch[2]);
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
 * Parse a projected EPSG coordinate string into WGS84 `(lat, lon)`.
 *
 * Accepts:
 * - Explicit EPSG-tagged inputs matching the status bar format and common variants:
 *   `2600000.00, 1200000.00 (EPSG:2056)`, `EPSG:2056 2600000 1200000`,
 *   `2'600'000, 1'200'000 EPSG:2056`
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

  // Reject bare geographic-range pairs when no explicit EPSG tag was supplied,
  // unless the caller already failed WGS84 parsing. When an explicit EPSG:4326
  // tag is given, treat it directly as lon/lat only if in range.
  const projection = await resolveEpsgProjection(code);
  if (!projection) return null;

  const scaledX = x * projection.conversionFactors.x;
  const scaledY = y * projection.conversionFactors.y;

  let lon: number;
  let lat: number;
  try {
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
    // Verify the point round-trips cleanly back into the CRS so out-of-domain
    // numbers do not silently jump to an unrelated spot on Earth.
    const back = converter.inverse([lon, lat]);
    if (!back || !Number.isFinite(back[0]) || !Number.isFinite(back[1])) return null;
    const backX = back[0] / projection.conversionFactors.x;
    const backY = back[1] / projection.conversionFactors.y;
    const tol = Math.max(1, 1e-3 * Math.max(Math.abs(x), Math.abs(y)));
    if (Math.hypot(backX - x, backY - y) > tol) return null;
  } catch {
    return null;
  }

  const digits = projection.geographic ? 6 : 2;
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

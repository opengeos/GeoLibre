import { parseLatLon, parseDirectionalOffset, destinationPoint } from "./coordinate-input";
import { normalizeIndicDigits, normalizeIndianPin } from "./indic-input";
import type { Polygon } from "geojson";

/**
 * Pure TypeScript spatial location codecs & structured handle parser:
 *
 * 1. Open Location Code (Plus Code) — matching the Google OLC specification
 *    across lengths 2..15, including short-code recovery around a reference point.
 * 2. India Post DIGIPIN — official 4x4 hierarchical grid over
 *    `[2.5..38.5°N, 63.5..99.5°E]` across levels 1..10, tolerant of 3-4-3 and
 *    3-3-4 hyphen/space formatting.
 * 3. CoRE Stack entity location handles (`CS-<TYPE>[:<id>]@<code_or_coords>`) and
 *    the unified `parseSpatialCodeOrCoords` resolver.
 */

// ---------------------------------------------------------------------------
// Open Location Code (Plus Code)
// ---------------------------------------------------------------------------

export const OLC_ALPHABET = "23456789CFGHJMPQRVWX";
export const OLC_SEPARATOR = "+";
export const OLC_SEPARATOR_POSITION = 8;
export const OLC_PADDING_CHAR = "0";

const OLC_ENCODING_BASE = OLC_ALPHABET.length; // 20
const OLC_LATITUDE_MAX = 90;
const OLC_LONGITUDE_MAX = 180;
const OLC_PAIR_CODE_LENGTH = 10;
const OLC_MAX_DIGIT_COUNT = 15;
const OLC_GRID_CODE_LENGTH = OLC_MAX_DIGIT_COUNT - OLC_PAIR_CODE_LENGTH; // 5
const OLC_GRID_ROWS = 5;
const OLC_GRID_COLUMNS = 4;

// Exact integer precision multipliers for OLC v2:
// Pair precision = 20^3 = 8000; grid multiplies lat by 5^5 = 3125 and lon by 4^5 = 1024.
const OLC_PAIR_PRECISION = OLC_ENCODING_BASE ** 3; // 8_000
const OLC_FINAL_LAT_PRECISION = OLC_PAIR_PRECISION * OLC_GRID_ROWS ** OLC_GRID_CODE_LENGTH; // 25_000_000
const OLC_FINAL_LON_PRECISION = OLC_PAIR_PRECISION * OLC_GRID_COLUMNS ** OLC_GRID_CODE_LENGTH; // 8_192_000

const OLC_CHAR_VALUES = new Map<string, number>(
  Array.from(OLC_ALPHABET).map((ch, idx) => [ch, idx]),
);

/** Decoded Open Location Code cell bounds and center. */
export interface OlcCodeArea {
  latitudeLo: number;
  longitudeLo: number;
  latitudeHi: number;
  longitudeHi: number;
  latitudeCenter: number;
  longitudeCenter: number;
  codeLength: number;
}

function clipLatitude(latitude: number): number {
  return Math.min(OLC_LATITUDE_MAX, Math.max(-OLC_LATITUDE_MAX, latitude));
}

function normalizeLongitude(longitude: number): number {
  let lon = longitude;
  while (lon < -OLC_LONGITUDE_MAX) lon += 360;
  while (lon >= OLC_LONGITUDE_MAX) lon -= 360;
  return lon;
}

function computeOlcLatitudePrecision(codeLength: number): number {
  if (codeLength <= OLC_PAIR_CODE_LENGTH) {
    return OLC_ENCODING_BASE ** Math.floor(codeLength / -2 + 2);
  }
  return OLC_ENCODING_BASE ** -3 / OLC_GRID_ROWS ** (codeLength - OLC_PAIR_CODE_LENGTH);
}

/**
 * Determine if `code` is syntactically a valid Open Location Code (full or short).
 * Mirrors the official Google Open Location Code validation rules.
 */
export function isValidOlc(code: string): boolean {
  if (typeof code !== "string" || code.length <= 1) return false;
  const sepIndex = code.indexOf(OLC_SEPARATOR);
  if (sepIndex === -1 || sepIndex !== code.lastIndexOf(OLC_SEPARATOR)) return false;
  if (sepIndex > OLC_SEPARATOR_POSITION || sepIndex % 2 === 1) return false;
  // Cannot have a single character after the separator.
  if (code.length - sepIndex - 1 === 1) return false;

  const upper = code.toUpperCase();
  const padIndex = upper.indexOf(OLC_PADDING_CHAR);
  if (padIndex !== -1) {
    // Padding is only valid in full codes with separator at index 8, never at index 0,
    // must be an even-length run extending right up to the separator, and nothing may follow '+'.
    if (sepIndex < OLC_SEPARATOR_POSITION) return false;
    if (padIndex === 0 || padIndex % 2 === 1) return false;
    if (upper.length !== sepIndex + 1) return false;
    for (let i = padIndex; i < sepIndex; i += 1) {
      if (upper[i] !== OLC_PADDING_CHAR) return false;
    }
  }

  for (let i = 0; i < upper.length; i += 1) {
    const ch = upper[i];
    if (ch !== OLC_SEPARATOR && ch !== OLC_PADDING_CHAR && !OLC_CHAR_VALUES.has(ch)) {
      return false;
    }
  }
  return true;
}

/** Determine if `code` is a valid short Open Location Code (missing prefix pairs). */
export function isShortOlc(code: string): boolean {
  if (!isValidOlc(code)) return false;
  const sepIndex = code.indexOf(OLC_SEPARATOR);
  return sepIndex >= 0 && sepIndex < OLC_SEPARATOR_POSITION;
}

/** Determine if `code` is a valid full Open Location Code within WGS84 bounds. */
export function isFullOlc(code: string): boolean {
  if (!isValidOlc(code) || isShortOlc(code)) return false;
  const upper = code.toUpperCase();
  const firstLatValue = (OLC_CHAR_VALUES.get(upper[0]) ?? 0) * OLC_ENCODING_BASE;
  if (firstLatValue >= OLC_LATITUDE_MAX * 2) return false;
  if (upper.length > 1) {
    const firstLonValue = (OLC_CHAR_VALUES.get(upper[1]) ?? 0) * OLC_ENCODING_BASE;
    if (firstLonValue >= OLC_LONGITUDE_MAX * 2) return false;
  }
  return true;
}

function locationToOlcIntegers(
  latitude: number,
  longitude: number,
  codeLength: number,
): [number, number] {
  let lat = clipLatitude(latitude);
  const lon = normalizeLongitude(longitude);
  if (lat === OLC_LATITUDE_MAX) {
    lat -= computeOlcLatitudePrecision(codeLength);
  }
  // Round at 1e-6 of a final grid unit so exact cell boundaries don't drift down by 1 ULP,
  // while midpoints (.5) stay exact for Math.floor.
  let latVal = Math.floor(
    Math.round((lat + OLC_LATITUDE_MAX) * OLC_FINAL_LAT_PRECISION * 1e6) / 1e6,
  );
  let lonVal = Math.floor(
    Math.round((lon + OLC_LONGITUDE_MAX) * OLC_FINAL_LON_PRECISION * 1e6) / 1e6,
  );
  const maxLatInt = OLC_LATITUDE_MAX * 2 * OLC_FINAL_LAT_PRECISION;
  if (latVal >= maxLatInt) latVal = maxLatInt - 1;
  if (latVal < 0) latVal = 0;
  const maxLonInt = OLC_LONGITUDE_MAX * 2 * OLC_FINAL_LON_PRECISION;
  lonVal = ((lonVal % maxLonInt) + maxLonInt) % maxLonInt;
  return [latVal, lonVal];
}

function encodeOlcIntegers(latIntInput: number, lonIntInput: number, codeLength: number): string {
  let latInt = latIntInput;
  let lonInt = lonIntInput;
  const digits = new Array<string>(OLC_MAX_DIGIT_COUNT);

  // Extract grid steps from least significant (14) down to 10.
  for (let i = OLC_MAX_DIGIT_COUNT - 1; i >= OLC_PAIR_CODE_LENGTH; i -= 1) {
    const latDigit = latInt % OLC_GRID_ROWS;
    const lonDigit = lonInt % OLC_GRID_COLUMNS;
    digits[i] = OLC_ALPHABET[latDigit * OLC_GRID_COLUMNS + lonDigit];
    latInt = Math.floor(latInt / OLC_GRID_ROWS);
    lonInt = Math.floor(lonInt / OLC_GRID_COLUMNS);
  }

  // Extract 5 coordinate pairs from pair 4 (digits 8,9) down to pair 0 (digits 0,1).
  for (let pos = OLC_PAIR_CODE_LENGTH - 2; pos >= 0; pos -= 2) {
    const latDigit = latInt % OLC_ENCODING_BASE;
    const lonDigit = lonInt % OLC_ENCODING_BASE;
    digits[pos] = OLC_ALPHABET[latDigit];
    digits[pos + 1] = OLC_ALPHABET[lonDigit];
    latInt = Math.floor(latInt / OLC_ENCODING_BASE);
    lonInt = Math.floor(lonInt / OLC_ENCODING_BASE);
  }

  if (codeLength < OLC_SEPARATOR_POSITION) {
    const prefix = digits.slice(0, codeLength).join("");
    return prefix.padEnd(OLC_SEPARATOR_POSITION, OLC_PADDING_CHAR) + OLC_SEPARATOR;
  }
  return (
    digits.slice(0, OLC_SEPARATOR_POSITION).join("") +
    OLC_SEPARATOR +
    digits.slice(OLC_SEPARATOR_POSITION, codeLength).join("")
  );
}

/**
 * Encode WGS84 latitude/longitude into a canonical Open Location Code (Plus Code).
 * Supports lengths 2, 4, 6, 8, 10, 11, 12, 13, 14, and 15 (default 10).
 */
export function encodeOlc(
  latitude: number,
  longitude: number,
  codeLength = OLC_PAIR_CODE_LENGTH,
): string {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error("encodeOlc: latitude and longitude must be finite numbers");
  }
  if (
    !Number.isInteger(codeLength) ||
    codeLength < 2 ||
    (codeLength < OLC_PAIR_CODE_LENGTH && codeLength % 2 === 1)
  ) {
    throw new Error(`Invalid Open Location Code length: ${codeLength}`);
  }
  const len = Math.min(codeLength, OLC_MAX_DIGIT_COUNT);
  const [latVal, lonVal] = locationToOlcIntegers(latitude, longitude, len);
  return encodeOlcIntegers(latVal, lonVal, len);
}

/** Decode a full Open Location Code into its exact bounding box and center. */
export function decodeOlc(code: string): OlcCodeArea {
  if (!isFullOlc(code)) {
    throw new Error(`Invalid full Open Location Code: ${code}`);
  }
  const clean = code.toUpperCase().replace(/[+0]/g, "").slice(0, OLC_MAX_DIGIT_COUNT);
  const codeLength = clean.length;

  let latRes = OLC_ENCODING_BASE * OLC_FINAL_LAT_PRECISION; // 20° in final units
  let lonRes = OLC_ENCODING_BASE * OLC_FINAL_LON_PRECISION; // 20° in final units
  let latInt = 0;
  let lonInt = 0;

  const pairCount = Math.min(codeLength, OLC_PAIR_CODE_LENGTH);
  for (let i = 0; i < pairCount; i += 2) {
    if (i > 0) {
      latRes /= OLC_ENCODING_BASE;
      lonRes /= OLC_ENCODING_BASE;
    }
    latInt += (OLC_CHAR_VALUES.get(clean[i]) ?? 0) * latRes;
    lonInt += (OLC_CHAR_VALUES.get(clean[i + 1]) ?? 0) * lonRes;
  }

  for (let i = OLC_PAIR_CODE_LENGTH; i < codeLength; i += 1) {
    latRes /= OLC_GRID_ROWS;
    lonRes /= OLC_GRID_COLUMNS;
    const digit = OLC_CHAR_VALUES.get(clean[i]) ?? 0;
    const row = Math.floor(digit / OLC_GRID_COLUMNS);
    const col = digit % OLC_GRID_COLUMNS;
    latInt += row * latRes;
    lonInt += col * lonRes;
  }

  const latitudeLo = -OLC_LATITUDE_MAX + latInt / OLC_FINAL_LAT_PRECISION;
  const latitudeHi = -OLC_LATITUDE_MAX + (latInt + latRes) / OLC_FINAL_LAT_PRECISION;
  const longitudeLo = -OLC_LONGITUDE_MAX + lonInt / OLC_FINAL_LON_PRECISION;
  const longitudeHi = -OLC_LONGITUDE_MAX + (lonInt + lonRes) / OLC_FINAL_LON_PRECISION;

  return {
    latitudeLo,
    longitudeLo,
    latitudeHi,
    longitudeHi,
    latitudeCenter: Math.min(latitudeLo + (latitudeHi - latitudeLo) / 2, OLC_LATITUDE_MAX),
    longitudeCenter: Math.min(longitudeLo + (longitudeHi - longitudeLo) / 2, OLC_LONGITUDE_MAX),
    codeLength,
  };
}

/**
 * Recover the nearest full Open Location Code from a short OLC and a reference
 * latitude/longitude. If `shortCode` is already full, returns it uppercased.
 */
export function recoverNearestOlc(
  shortCode: string,
  referenceLatitude: number,
  referenceLongitude: number,
): string {
  if (!Number.isFinite(referenceLatitude) || !Number.isFinite(referenceLongitude)) {
    throw new Error("recoverNearestOlc: reference coordinates must be finite numbers");
  }
  if (isFullOlc(shortCode)) return shortCode.toUpperCase();
  if (!isShortOlc(shortCode)) {
    throw new Error(`Invalid short Open Location Code: ${shortCode}`);
  }

  const refLat = clipLatitude(referenceLatitude);
  const refLon = normalizeLongitude(referenceLongitude);
  const upperShort = shortCode.toUpperCase();
  const paddingLength = OLC_SEPARATOR_POSITION - upperShort.indexOf(OLC_SEPARATOR);
  const resolution = OLC_ENCODING_BASE ** (2 - paddingLength / 2);
  const halfResolution = resolution / 2;

  const refFull = encodeOlc(refLat, refLon, OLC_PAIR_CODE_LENGTH);
  const recovered = refFull.slice(0, paddingLength) + upperShort;
  const area = decodeOlc(recovered);

  let latCenter = area.latitudeCenter;
  let lonCenter = area.longitudeCenter;

  if (refLat + halfResolution < latCenter && latCenter - resolution >= -OLC_LATITUDE_MAX) {
    latCenter -= resolution;
  } else if (refLat - halfResolution > latCenter && latCenter + resolution <= OLC_LATITUDE_MAX) {
    latCenter += resolution;
  }

  if (refLon + halfResolution < lonCenter) {
    lonCenter -= resolution;
  } else if (refLon - halfResolution > lonCenter) {
    lonCenter += resolution;
  }

  return encodeOlc(latCenter, lonCenter, area.codeLength);
}

// ---------------------------------------------------------------------------
// India Post DIGIPIN
// ---------------------------------------------------------------------------

export const DIGIPIN_BOUNDS = {
  minLat: 2.5,
  maxLat: 38.5,
  minLon: 63.5,
  maxLon: 99.5,
} as const;

export const DIGIPIN_GRID: readonly (readonly [string, string, string, string])[] = [
  ["F", "C", "9", "8"],
  ["J", "3", "2", "7"],
  ["K", "4", "5", "6"],
  ["L", "M", "P", "T"],
] as const;

const DIGIPIN_MAX_LEVEL = 10;
const DIGIPIN_CELL_MAP = new Map<string, readonly [number, number]>(
  DIGIPIN_GRID.flatMap((row, r) => row.map((ch, c) => [ch, [r, c]] as const)),
);

/** Decoded India Post DIGIPIN bounding box and center. */
export interface DigipinArea {
  code: string;
  displayCode: string;
  level: number;
  lat: number;
  lon: number;
  south: number;
  north: number;
  west: number;
  east: number;
  bbox: [number, number, number, number];
}

/**
 * Normalize a DIGIPIN string (levels 1..10, tolerant of optional `DIGIPIN:`
 * prefix, spaces, and hyphens such as `3-4-3` or `3-3-4`). Returns the
 * uppercase 1..10-character canonical code, or null if invalid.
 */
export function normalizeDigipin(input: string): string | null {
  if (typeof input !== "string") return null;
  let body = normalizeIndicDigits(input).trim().replace(/\./g, "-");
  if (!body) return null;
  body = body.replace(/^digipin\s*:\s*/i, "").trim();
  if (!body) return null;
  // Reject malformed separator placements (leading/trailing hyphen or consecutive hyphens).
  if (/^-|-$|--/.test(body)) return null;
  if (!/^[23456789CFJKLMPT\s-]+$/i.test(body)) return null;

  const compact = body.replace(/[\s-]+/g, "").toUpperCase();
  if (compact.length < 1 || compact.length > DIGIPIN_MAX_LEVEL) return null;
  for (let i = 0; i < compact.length; i += 1) {
    if (!DIGIPIN_CELL_MAP.has(compact[i])) return null;
  }
  return compact;
}

/** Whether `input` is a valid India Post DIGIPIN (levels 1..10). */
export function isValidDigipin(input: string): boolean {
  return normalizeDigipin(input) !== null;
}

/**
 * Format a valid DIGIPIN in `3-4-3` hyphenated groups for display
 * (e.g. `39J49LL8T4` → `39J-49LL-8T4`, `39J49` → `39J-49`).
 */
export function formatDigipinDisplay(input: string): string {
  const code = normalizeDigipin(input);
  if (!code) {
    throw new Error(`Invalid DIGIPIN code: ${input}`);
  }
  if (code.length <= 3) return code;
  if (code.length <= 7) return `${code.slice(0, 3)}-${code.slice(3)}`;
  return `${code.slice(0, 3)}-${code.slice(3, 7)}-${code.slice(7)}`;
}

/**
 * Encode WGS84 `(lat, lon)` inside `[2.5..38.5°N, 63.5..99.5°E]` into a
 * canonical DIGIPIN string of `level` characters (default 10).
 */
export function encodeDigipin(lat: number, lon: number, level = DIGIPIN_MAX_LEVEL): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error("encodeDigipin: latitude and longitude must be finite numbers");
  }
  if (
    lat < DIGIPIN_BOUNDS.minLat ||
    lat > DIGIPIN_BOUNDS.maxLat ||
    lon < DIGIPIN_BOUNDS.minLon ||
    lon > DIGIPIN_BOUNDS.maxLon
  ) {
    throw new Error(
      `encodeDigipin: coordinates (${lat}, ${lon}) fall outside DIGIPIN bounds [${DIGIPIN_BOUNDS.minLat}..${DIGIPIN_BOUNDS.maxLat}, ${DIGIPIN_BOUNDS.minLon}..${DIGIPIN_BOUNDS.maxLon}]`,
    );
  }
  if (!Number.isInteger(level) || level < 1 || level > DIGIPIN_MAX_LEVEL) {
    throw new Error(`encodeDigipin: level must be an integer between 1 and ${DIGIPIN_MAX_LEVEL}`);
  }

  let minLat: number = DIGIPIN_BOUNDS.minLat;
  let maxLat: number = DIGIPIN_BOUNDS.maxLat;
  let minLon: number = DIGIPIN_BOUNDS.minLon;
  let maxLon: number = DIGIPIN_BOUNDS.maxLon;
  let code = "";

  for (let l = 1; l <= level; l += 1) {
    const latDiv = (maxLat - minLat) / 4;
    const lonDiv = (maxLon - minLon) / 4;

    let row = 3;
    let nextMaxLat = maxLat;
    let nextMinLat = maxLat - latDiv;
    for (let r = 0; r < 4; r += 1) {
      if (lat >= nextMinLat && lat <= nextMaxLat) {
        row = r;
        break;
      }
      nextMaxLat = nextMinLat;
      nextMinLat = nextMaxLat - latDiv;
    }
    if (row === 3 && nextMinLat < minLat) {
      nextMinLat = minLat;
    }

    let col = 3;
    let nextMinLon = minLon;
    let nextMaxLon = minLon + lonDiv;
    for (let c = 0; c < 4; c += 1) {
      if (lon >= nextMinLon && lon <= nextMaxLon) {
        col = c;
        break;
      }
      nextMinLon = nextMaxLon;
      nextMaxLon = nextMinLon + lonDiv;
    }
    if (col === 3 && nextMaxLon > maxLon) {
      nextMaxLon = maxLon;
    }

    code += DIGIPIN_GRID[row][col];
    minLat = nextMinLat;
    maxLat = nextMaxLat;
    minLon = nextMinLon;
    maxLon = nextMaxLon;
  }

  return code;
}

/** Decode a DIGIPIN (levels 1..10, hyphen/space tolerant) into its bounds and center. */
export function decodeDigipin(input: string): DigipinArea {
  const code = normalizeDigipin(input);
  if (!code) {
    throw new Error(`Invalid DIGIPIN code: ${input}`);
  }

  let minLat: number = DIGIPIN_BOUNDS.minLat;
  let maxLat: number = DIGIPIN_BOUNDS.maxLat;
  let minLon: number = DIGIPIN_BOUNDS.minLon;
  let maxLon: number = DIGIPIN_BOUNDS.maxLon;

  for (let i = 0; i < code.length; i += 1) {
    const cell = DIGIPIN_CELL_MAP.get(code[i])!;
    const [row, col] = cell;
    const latDiv = (maxLat - minLat) / 4;
    const lonDiv = (maxLon - minLon) / 4;

    const newMaxLat = maxLat - row * latDiv;
    const newMinLat = newMaxLat - latDiv;
    const newMinLon = minLon + col * lonDiv;
    const newMaxLon = newMinLon + lonDiv;

    minLat = newMinLat;
    maxLat = newMaxLat;
    minLon = newMinLon;
    maxLon = newMaxLon;
  }

  return {
    code,
    displayCode: formatDigipinDisplay(code),
    level: code.length,
    lat: (minLat + maxLat) / 2,
    lon: (minLon + maxLon) / 2,
    south: minLat,
    north: maxLat,
    west: minLon,
    east: maxLon,
    bbox: [minLon, minLat, maxLon, maxLat],
  };
}

// ---------------------------------------------------------------------------
// CoRE Stack Structured Spatial Entity Handles & Unified Resolver
// ---------------------------------------------------------------------------

export const CORE_STACK_ENTITY_TYPES = [
  "STATE",
  "DIST",
  "TEH",
  "GP",
  "BASIN",
  "SUBBASIN",
  "MWS",
  "VIL",
  "WB",
  "ZOI",
  "PLAN",
  "PT",
] as const;

export type CoreStackEntityType = (typeof CORE_STACK_ENTITY_TYPES)[number];

export type SpatialCodeKind = "olc" | "olc-short" | "digipin" | "coords";

export interface SpatialCodeParseOptions {
  referenceLat?: number;
  referenceLon?: number;
}

export interface ParsedSpatialCode {
  kind: SpatialCodeKind;
  code: string;
  label: string;
  lat: number;
  lon: number;
  bbox: [number, number, number, number]; // [west, south, east, north]
  polygon: Polygon;
  isCoarse: boolean;
  entityType?: CoreStackEntityType;
  entityId?: string;
}

function bboxToPolygon(west: number, south: number, east: number, north: number): Polygon {
  return {
    type: "Polygon",
    coordinates: [
      [
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
      ],
    ],
  };
}

function formatCoordValue(value: number): string {
  return Number(value.toFixed(6)).toString();
}

function olcAreaToParsed(
  code: string,
  kind: "olc" | "olc-short",
  area: OlcCodeArea,
): ParsedSpatialCode {
  return {
    kind,
    code,
    label: `Plus Code ${code}`,
    lat: area.latitudeCenter,
    lon: area.longitudeCenter,
    bbox: [area.longitudeLo, area.latitudeLo, area.longitudeHi, area.latitudeHi],
    polygon: bboxToPolygon(area.longitudeLo, area.latitudeLo, area.longitudeHi, area.latitudeHi),
    isCoarse: area.codeLength <= 6,
  };
}

function digipinAreaToParsed(area: DigipinArea): ParsedSpatialCode {
  return {
    kind: "digipin",
    code: area.code,
    label: `DIGIPIN ${area.displayCode} (L${area.level})`,
    lat: area.lat,
    lon: area.lon,
    bbox: area.bbox,
    polygon: bboxToPolygon(area.west, area.south, area.east, area.north),
    isCoarse: area.level <= 5,
  };
}

const ENTITY_HANDLE_RE =
  /^CS-(STATE|DIST|TEH|GP|BASIN|SUBBASIN|MWS|VIL|WB|ZOI|PLAN|PT)(?::([^@\s]+))?@(.+)$/i;

/**
 * Parse a CoRE Stack structured spatial entity location handle of the form
 * `CS-(STATE|DIST|TEH|GP|BASIN|SUBBASIN|MWS|VIL|WB|ZOI|PLAN|PT)[:<id>]@<code_or_coords>`.
 */
export function parseEntityLocationHandle(
  input: string,
  options: SpatialCodeParseOptions = {},
): (ParsedSpatialCode & { entityType: CoreStackEntityType }) | null {
  if (typeof input !== "string") return null;
  const trimmed = normalizeIndicDigits(input).trim();
  const match = ENTITY_HANDLE_RE.exec(trimmed);
  if (!match) return null;

  const entityType = match[1].toUpperCase() as CoreStackEntityType;
  const entityId = match[2]?.trim() || undefined;
  const target = match[3].trim();
  if (!target) return null;

  // Inside an explicit CS-*@ handle, allow any valid DIGIPIN level 1..10,
  // full OLC, short OLC (with reference), or decimal lat/lon coordinates.
  let resolved: ParsedSpatialCode | null = null;
  if (isFullOlc(target)) {
    const code = target.toUpperCase();
    resolved = olcAreaToParsed(code, "olc", decodeOlc(code));
  } else if (
    isShortOlc(target) &&
    Number.isFinite(options.referenceLat) &&
    Number.isFinite(options.referenceLon)
  ) {
    const recovered = recoverNearestOlc(
      target,
      options.referenceLat as number,
      options.referenceLon as number,
    );
    resolved = olcAreaToParsed(recovered, "olc-short", decodeOlc(recovered));
  } else if (isValidDigipin(target)) {
    resolved = digipinAreaToParsed(decodeDigipin(target));
  } else {
    const coords = parseLatLon(target);
    if (coords) {
      const formatted = `${formatCoordValue(coords.lat)}, ${formatCoordValue(coords.lon)}`;
      resolved = {
        kind: "coords",
        code: formatted,
        label: formatted,
        lat: coords.lat,
        lon: coords.lon,
        bbox: [coords.lon, coords.lat, coords.lon, coords.lat],
        polygon: bboxToPolygon(coords.lon, coords.lat, coords.lon, coords.lat),
        isCoarse: false,
      };
    }
  }

  if (!resolved) return null;
  const handlePrefix = entityId ? `CS-${entityType}:${entityId}` : `CS-${entityType}`;
  return {
    ...resolved,
    label: `${handlePrefix} (${resolved.label})`,
    entityType,
    ...(entityId ? { entityId } : {}),
  };
}

/**
 * Determine whether an unprefixed string looks intentionally like a DIGIPIN
 * rather than a 2-letter state code (`KL`, `JK`) or short number (`456`).
 */
function shouldAcceptUnprefixedDigipin(raw: string, normalized: string): boolean {
  if (/^\s*digipin\s*:/i.test(raw)) return true;
  const hasSeparator = /[.\s-]/.test(raw.trim());
  const hasDigipinLetter = /[CFJKLMPT]/.test(normalized);
  if (normalized.length === DIGIPIN_MAX_LEVEL) {
    return hasDigipinLetter || hasSeparator;
  }
  return hasSeparator && normalized.length >= 4 && hasDigipinLetter;
}

/**
 * Unified resolver for Open Location Codes (full or viewport-recovered short),
 * India Post DIGIPIN (L1..L10, with or without `DIGIPIN:` prefix), CoRE Stack
 * `CS-*` entity handles, and decimal `lat, lon` coordinates.
 */
export function parseSpatialCodeOrCoords(
  input: string,
  options: SpatialCodeParseOptions = {},
): ParsedSpatialCode | null {
  if (typeof input !== "string") return null;
  const trimmed = normalizeIndicDigits(input).trim();
  if (!trimmed || normalizeIndianPin(trimmed)) return null;
  const offset = parseDirectionalOffset(trimmed);
  if (offset) {
    if (parseDirectionalOffset(offset.target)) return null;
    const origin = parseSpatialCodeOrCoords(offset.target, options);
    if (!origin) return null;
    const { lat, lon } = destinationPoint(origin, offset);
    return {
      kind: "coords",
      lat,
      lon,
      label: trimmed,
      code: trimmed,
      bbox: [lon, lat, lon, lat],
      polygon: bboxToPolygon(lon, lat, lon, lat),
      isCoarse: false,
    };
  }

  if (/^CS-/i.test(trimmed)) {
    return parseEntityLocationHandle(trimmed, options);
  }

  if (isFullOlc(trimmed)) {
    const code = trimmed.toUpperCase();
    return olcAreaToParsed(code, "olc", decodeOlc(code));
  }

  if (
    isShortOlc(trimmed) &&
    Number.isFinite(options.referenceLat) &&
    Number.isFinite(options.referenceLon)
  ) {
    const recovered = recoverNearestOlc(
      trimmed,
      options.referenceLat as number,
      options.referenceLon as number,
    );
    return olcAreaToParsed(recovered, "olc-short", decodeOlc(recovered));
  }

  const normalizedDigipin = normalizeDigipin(trimmed);
  if (normalizedDigipin && shouldAcceptUnprefixedDigipin(trimmed, normalizedDigipin)) {
    return digipinAreaToParsed(decodeDigipin(normalizedDigipin));
  }

  const coords = parseLatLon(trimmed);
  if (coords) {
    const formatted = `${formatCoordValue(coords.lat)}, ${formatCoordValue(coords.lon)}`;
    return {
      kind: "coords",
      code: formatted,
      label: formatted,
      lat: coords.lat,
      lon: coords.lon,
      bbox: [coords.lon, coords.lat, coords.lon, coords.lat],
      polygon: bboxToPolygon(coords.lon, coords.lat, coords.lon, coords.lat),
      isCoarse: false,
    };
  }

  return null;
}

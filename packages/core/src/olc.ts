/**
 * Pure TypeScript Open Location Code (Plus Code) codec matching the Google OLC
 * specification across lengths 2..15, including short-code recovery around a
 * WGS84 reference point.
 */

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
  const wrapped = ((longitude % 360) + 360) % 360;
  return wrapped >= OLC_LONGITUDE_MAX ? wrapped - 360 : wrapped;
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
  // Cannot have a single character after the separator, nor exceed the 15-digit spec cap
  // (at most 7 characters after '+' so even short codes cannot recover past 15 digits).
  const afterSep = code.length - sepIndex - 1;
  if (afterSep === 1 || afterSep > OLC_MAX_DIGIT_COUNT - OLC_SEPARATOR_POSITION) return false;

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

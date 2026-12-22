/** India Post's final DIGIPIN extent (EPSG:4326). */
export const DIGIPIN_BOUNDS = [63.5, 2.5, 99.5, 38.5] as const;

/** The final 4×4 anticlockwise spiral, stored north-to-south. */
export const DIGIPIN_GRID = [
  ["F", "C", "9", "8"],
  ["J", "3", "2", "7"],
  ["K", "4", "5", "6"],
  ["L", "M", "P", "T"],
] as const;

export const DIGIPIN_ALPHABET = "23456789CFJKLMPT";
const DIGIPIN_CODE = /^[23456789CFJKLMPT]+$/;
export const MIN_DIGIPIN_LEVEL = 1;
export const MAX_DIGIPIN_LEVEL = 10;
export const DIGIPIN_CHILDREN_PER_CELL = 16;

export interface DigipinCell {
  code: string;
  level: number;
  bbox: [number, number, number, number];
  latitudeCenter: number;
  longitudeCenter: number;
}

function validLevel(level: number): boolean {
  return Number.isInteger(level) && level >= MIN_DIGIPIN_LEVEL && level <= MAX_DIGIPIN_LEVEL;
}

function assertLevel(level: number): void {
  if (!validLevel(level)) {
    throw new RangeError(`DIGIPIN level must be an integer from 1 to 10: ${level}`);
  }
}

export function isInDigipinBounds(latitude: number, longitude: number): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= DIGIPIN_BOUNDS[1] &&
    latitude <= DIGIPIN_BOUNDS[3] &&
    longitude >= DIGIPIN_BOUNDS[0] &&
    longitude <= DIGIPIN_BOUNDS[2]
  );
}

/** Width and height in degrees of a cell at a DIGIPIN level. */
export function digipinCellSize(level: number): number {
  assertLevel(level);
  return 36 / 4 ** level;
}

/**
 * Encode a WGS84 coordinate using India Post's final DIGIPIN grid.
 *
 * Coordinates on internal grid lines select the eastward/northward cell. The
 * outer north/east edges select the adjoining cell inside the official extent.
 */
export function encodeDigipin(latitude: number, longitude: number, level = 10): string | null {
  assertLevel(level);
  if (!isInDigipinBounds(latitude, longitude)) return null;

  let south: number = DIGIPIN_BOUNDS[1];
  let north: number = DIGIPIN_BOUNDS[3];
  let west: number = DIGIPIN_BOUNDS[0];
  let east: number = DIGIPIN_BOUNDS[2];
  let code = "";

  for (let index = 0; index < level; index += 1) {
    const height = (north - south) / 4;
    const width = (east - west) / 4;
    const rowFromSouth =
      latitude === DIGIPIN_BOUNDS[3]
        ? 3
        : Math.max(0, Math.min(3, Math.floor((latitude - south) / height)));
    const column =
      longitude === DIGIPIN_BOUNDS[2]
        ? 3
        : Math.max(0, Math.min(3, Math.floor((longitude - west) / width)));
    code += DIGIPIN_GRID[3 - rowFromSouth][column];
    south += rowFromSouth * height;
    north = south + height;
    west += column * width;
    east = west + width;
  }
  return code;
}

/** Decode a 1–10 character DIGIPIN prefix to its exact cell bounds and center. */
export function decodeDigipin(input: string): DigipinCell | null {
  const code = input.trim().toUpperCase();
  if (!validLevel(code.length) || !DIGIPIN_CODE.test(code)) return null;

  let south: number = DIGIPIN_BOUNDS[1];
  let north: number = DIGIPIN_BOUNDS[3];
  let west: number = DIGIPIN_BOUNDS[0];
  let east: number = DIGIPIN_BOUNDS[2];

  for (const character of code) {
    let row = -1;
    let column = -1;
    for (let candidateRow = 0; candidateRow < 4 && row < 0; candidateRow += 1) {
      const candidateColumn = (DIGIPIN_GRID[candidateRow] as readonly string[]).indexOf(character);
      if (candidateColumn >= 0) {
        row = candidateRow;
        column = candidateColumn;
      }
    }
    if (row < 0 || column < 0) return null;
    const height = (north - south) / 4;
    const width = (east - west) / 4;
    const nextSouth = north - height * (row + 1);
    const nextNorth = north - height * row;
    const nextWest = west + width * column;
    const nextEast = west + width * (column + 1);
    south = nextSouth;
    north = nextNorth;
    west = nextWest;
    east = nextEast;
  }

  return {
    code,
    level: code.length,
    bbox: [west, south, east, north],
    latitudeCenter: (south + north) / 2,
    longitudeCenter: (west + east) / 2,
  };
}

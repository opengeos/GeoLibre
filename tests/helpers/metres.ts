/**
 * Metres between two lon/lat points, for small distances (an equirectangular
 * approximation, 111320 m per degree).
 */
export const metres = ([x1, y1]: number[], [x2, y2]: number[]): number =>
  Math.hypot((x1 - x2) * 111320 * Math.cos((y1 * Math.PI) / 180), (y1 - y2) * 111320);

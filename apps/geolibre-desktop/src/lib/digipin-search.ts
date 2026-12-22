import { decodeDigipin } from "@geolibre/plugins/digipin";

/** A resolved, full India Post DIGIPIN cell. */
export interface DigipinCellMatch {
  code: string;
  lat: number;
  lon: number;
  level: 10;
  bbox: [number, number, number, number];
  boundary: [number, number][];
}

const DIGIPIN_CODE = /^[2-9CFJKLMPT]{10}$/i;
const DIGIPIN_GROUPED =
  /^(?:[2-9CFJKLMPT]{3}[- ]?[2-9CFJKLMPT]{3}[- ]?[2-9CFJKLMPT]{4}|[2-9CFJKLMPT]{3} [2-9CFJKLMPT]{4} [2-9CFJKLMPT]{3})$/i;

/** Resolve standalone full DIGIPIN text locally, without a geocoder request. */
export function parseDigipinCell(input: string): DigipinCellMatch | null {
  const stripped = input
    .trim()
    .replace(/^digipin\s*:\s*/i, "")
    .trim();
  if (!DIGIPIN_CODE.test(stripped) && !DIGIPIN_GROUPED.test(stripped)) return null;
  const code = stripped.replace(/[- ]/g, "").toUpperCase();
  const cell = decodeDigipin(code);
  if (!cell || cell.level !== 10) return null;
  const [west, south, east, north] = cell.bbox;
  return {
    code,
    lat: cell.latitudeCenter,
    lon: cell.longitudeCenter,
    level: 10,
    bbox: cell.bbox,
    boundary: [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ],
  };
}

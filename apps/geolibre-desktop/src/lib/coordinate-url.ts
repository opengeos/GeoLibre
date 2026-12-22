import { parseOlcCell } from "./olc-search";
import { parseDigipinCell } from "./digipin-search";

/** A geographic location supplied by a web link or Android geo URI. */
export interface CoordinateTarget {
  center: [number, number];
  zoom: number;
}

const DEFAULT_LOCATION_ZOOM = 14;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function decimal(value: string | null): number | null {
  if (value === null || !DECIMAL.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function target(
  lat: string | null,
  lon: string | null,
  zoom: string | null,
): CoordinateTarget | null {
  const latitude = decimal(lat);
  const longitude = decimal(lon);
  const level = zoom === null ? DEFAULT_LOCATION_ZOOM : decimal(zoom);
  if (
    latitude === null ||
    Math.abs(latitude) > 90 ||
    longitude === null ||
    Math.abs(longitude) > 180 ||
    level === null ||
    level < 0 ||
    level > 24
  )
    return null;
  return { center: [longitude, latitude], zoom: level };
}

function zoomFromBbox(bbox: readonly [number, number, number, number]): number {
  const span = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
  if (!Number.isFinite(span) || span <= 1e-9) return DEFAULT_LOCATION_ZOOM;
  const zoom = Math.round(Math.log2(360 / span) - 1);
  return Math.max(4, Math.min(18, zoom));
}

function resolveZoomParam(zoomParam: string | null, fallbackZoom: number): number | null {
  if (zoomParam === null) return fallbackZoom;
  const level = decimal(zoomParam);
  if (level === null || level < 0 || level > 24) return null;
  return level;
}

/**
 * `URLSearchParams` decodes unencoded `+` characters as spaces, so
 * `?olc=849VCWC8+R9`, `?olc=+R9`, and `?olc=849V0000+` arrive with spaces where
 * `+` was written. Restore the OLC `+` separator cleanly.
 */
function restoreUrlOlcPlus(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("+")) return trimmed;
  const midRestored = trimmed.replace(
    /^([23456789CFGHJMPQRVWX0]{2,8})\s+([23456789CFGHJMPQRVWX]{2,7})$/i,
    "$1+$2",
  );
  if (midRestored !== trimmed) return midRestored;
  const leadingMatch = raw.match(/^\s+([23456789CFGHJMPQRVWX]{2,7})\s*$/i);
  if (leadingMatch) return `+${leadingMatch[1]}`;
  const trailingMatch = raw.match(/^\s*([23456789CFGHJMPQRVWX0]{2,8})\s+$/i);
  if (trailingMatch) return `${trailingMatch[1]}+`;
  return trimmed;
}

/**
 * Accept `?lat=40.7&lon=-74&zoom=12`, the compact `?12/40.7/-74` form, and
 * Open Location Code (Plus Code) links via `?olc=849VCWC8+R9` (plus optional
 * `lat`/`lon` reference coordinates when resolving a short Plus Code), and
 * India Post DIGIPIN links via `?digipin=39J49LL8T4`.
 */
export function coordinateTargetFromSearch(search: string): CoordinateTarget | null {
  const params = new URLSearchParams(search);
  if (params.has("digipin")) {
    const cell = parseDigipinCell(params.get("digipin") ?? "");
    if (!cell) return null;
    const zoom = resolveZoomParam(params.get("zoom"), zoomFromBbox(cell.bbox));
    return zoom === null ? null : { center: [cell.lon, cell.lat], zoom };
  }
  // An explicit `?olc=` parameter commits to the OLC branch (matching `lat`/`lon`
  // below) so an invalid or malformed Plus Code returns `null` instead of silently
  // falling back to coarse reference coordinates or a compact token.
  if (params.has("olc")) {
    const raw = params.get("olc") ?? "";
    if (!raw.trim()) return null;
    const candidate = restoreUrlOlcPlus(raw);
    const refLat = decimal(params.get("lat"));
    const refLon = decimal(params.get("lon"));
    const referenceCenter: [number, number] | null =
      refLat !== null && refLon !== null && Math.abs(refLat) <= 90 && Math.abs(refLon) <= 180
        ? [refLon, refLat]
        : null;
    const cell = parseOlcCell(candidate, referenceCenter);
    if (!cell) return null;
    const zoom = resolveZoomParam(params.get("zoom"), zoomFromBbox(cell.bbox));
    if (zoom === null) return null;
    return { center: [cell.lon, cell.lat], zoom };
  }
  if (params.has("lat") || params.has("lon")) {
    return target(params.get("lat"), params.get("lon"), params.get("zoom"));
  }
  const compact = search.replace(/^\?/, "").split("&", 1)[0].split("/");
  return compact.length === 3 ? target(compact[1], compact[2], compact[0]) : null;
}

/** Numeric geo queries only; address searches require a separate geocoder. */
export function coordinateTargetFromGeoUri(uri: string): CoordinateTarget | null {
  if (!/^geo:/i.test(uri)) return null;
  const [position, query = ""] = uri.slice(4).split("?");
  const params = new URLSearchParams(query);
  // Android's q=lat,lon(label) takes precedence over its 0,0 placeholder.
  const coordinates = params.has("q")
    ? params
        .get("q")!
        .replace(/\([^()]*\)$/, "")
        .trim()
    : position;
  const parts = coordinates.split(",");
  // A direct geo URI may carry altitude in meters, which does not set zoom.
  if (parts.length === 3 && !params.has("q")) {
    if (decimal(parts[2]) === null) return null;
  } else if (parts.length !== 2) return null;
  return target(parts[0], parts[1], params.get("z"));
}

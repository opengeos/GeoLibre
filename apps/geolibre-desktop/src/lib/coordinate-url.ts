import { decodeDigipin, parseSpatialCodeOrCoords } from "@geolibre/core";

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
 * URLSearchParams decodes unencoded `+` characters as spaces, so `?olc=7JWV439J+26`
 * arrives as `"7JWV439J 26"`. Restore the OLC `+` separator cleanly.
 */
function restoreUrlOlcPlus(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("+")) return trimmed;
  return trimmed.replace(
    /^([23456789CFGHJMPQRVWX0]{0,8})\s+([23456789CFGHJMPQRVWX]{2,7})$/i,
    "$1+$2",
  );
}

/**
 * Accept `?lat=40.7&lon=-74&zoom=12`, the compact `?12/40.7/-74` form,
 * and spatial code parameters `?olc=`, `?digipin=`, and `?code=`.
 */
export function coordinateTargetFromSearch(search: string): CoordinateTarget | null {
  const params = new URLSearchParams(search);
  const refLat = decimal(params.get("lat"));
  const refLon = decimal(params.get("lon"));
  const refOptions =
    refLat !== null && refLon !== null && Math.abs(refLat) <= 90 && Math.abs(refLon) <= 180
      ? { referenceLat: refLat, referenceLon: refLon }
      : undefined;

  if (params.has("olc")) {
    const raw = params.get("olc")?.trim() ?? "";
    if (!raw) return null;
    const candidate = restoreUrlOlcPlus(raw);
    const parsed = parseSpatialCodeOrCoords(candidate, refOptions);
    if (!parsed || (parsed.kind !== "olc" && parsed.kind !== "olc-short")) return null;
    const zoom = resolveZoomParam(params.get("zoom"), zoomFromBbox(parsed.bbox));
    if (zoom === null) return null;
    return { center: [parsed.lon, parsed.lat], zoom };
  }

  if (params.has("digipin")) {
    const raw = params.get("digipin")?.trim() ?? "";
    if (!raw) return null;
    try {
      const area = decodeDigipin(raw);
      const zoom = resolveZoomParam(params.get("zoom"), zoomFromBbox(area.bbox));
      if (zoom === null) return null;
      return { center: [area.lon, area.lat], zoom };
    } catch {
      return null;
    }
  }

  if (params.has("code")) {
    const raw = params.get("code")?.trim() ?? "";
    if (!raw) return null;
    let parsed = parseSpatialCodeOrCoords(raw, refOptions);
    if (!parsed) {
      const restored = raw.replace(
        /([23456789CFGHJMPQRVWX0]{0,8})\s+([23456789CFGHJMPQRVWX]{2,7})$/i,
        "$1+$2",
      );
      if (restored !== raw) {
        parsed = parseSpatialCodeOrCoords(restored, refOptions);
      }
    }
    if (!parsed) return null;
    const zoom = resolveZoomParam(params.get("zoom"), zoomFromBbox(parsed.bbox));
    if (zoom === null) return null;
    return { center: [parsed.lon, parsed.lat], zoom };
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

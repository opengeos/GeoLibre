/**
 * Recognizes an Open Location Code (Plus Code) typed into the place-search box
 * so the map can jump straight to that cell and outline it without a geocoder
 * round-trip.
 *
 * - Full Plus Codes (e.g. `849VCWC8+R9`, `849V0000+`, `849VCWC8+R94`) resolve
 *   globally.
 * - Short Plus Codes (e.g. `CWC8+R9`, `+R9`) recover relative to the supplied
 *   `referenceCenter` (`[lon, lat]`).
 * - Locality-suffixed queries (e.g. `CWC8+R9 Mountain View`) return `null` so
 *   the geocoder can resolve the named locality first.
 */

import OpenLocationCodeModule from "open-location-code-typescript";

// CommonJS with an `exports.default` class: depending on the loader, the default
// import is the class or the exports object wrapping it (see `maplibre-olc.ts`).
const OpenLocationCode = ((OpenLocationCodeModule as { default?: unknown }).default ??
  OpenLocationCodeModule) as typeof OpenLocationCodeModule;

/**
 * The shape of a Plus Code of at most 15 digits. The library neither caps the
 * length nor rejects characters that only become valid once uppercased (the
 * ligature "\ufb00" turns into "FF"), so both are checked here first.
 */
const OLC_SHAPE = /^[02-9CFGHJMPQRVWX]{0,8}\+[2-9CFGHJMPQRVWX]{0,7}$/i;

/** A resolved Open Location Code cell: canonical code, center, bounds, and outline. */
export interface OlcCellMatch {
  /** Canonical uppercase full Open Location Code (recovered if input was short). */
  code: string;
  /** Whether the input was a short Plus Code recovered relative to a reference center. */
  wasShort: boolean;
  /** Cell center latitude in signed decimal degrees. */
  lat: number;
  /** Cell center longitude in signed decimal degrees. */
  lon: number;
  /** Effective precision length (2..15). */
  codeLength: number;
  /** Cell bounding box `[minLon, minLat, maxLon, maxLat]`. */
  bbox: [number, number, number, number];
  /** Closed polygon ring of `[lon, lat]` positions outlining the cell. */
  boundary: [number, number][];
}

function toValidReference(
  referenceCenter?: readonly [number, number] | null,
): readonly [number, number] | null {
  if (!referenceCenter || referenceCenter.length < 2) return null;
  const [lon, lat] = referenceCenter;
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90) {
    return null;
  }
  const wrapped = ((lon % 360) + 360) % 360;
  return [wrapped >= 180 ? wrapped - 360 : wrapped, lat];
}

/**
 * Parse free text as an Open Location Code (Plus Code) and resolve it to its
 * canonical full code, center, bounding box, and closed outline ring.
 *
 * @param input Raw text such as `849VCWC8+R9`, `CWC8+R9`, or `OLC: 849VCWC8+R9`.
 * @param referenceCenter Optional `[lon, lat]` map center used to recover short
 *   Plus Codes.
 * @returns The resolved cell, or `null` if the text is not a standalone Plus Code.
 */
export function parseOlcCell(
  input: string,
  referenceCenter?: readonly [number, number] | null,
): OlcCellMatch | null {
  const stripped = input
    .trim()
    .replace(/^olc\s*:\s*/i, "")
    .trim();
  // Reject empty input or locality-suffixed codes (e.g. "CWC8+R9 Mountain View").
  if (!OLC_SHAPE.test(stripped)) return null;

  let fullCode: string;
  let wasShort = false;

  if (OpenLocationCode.isFull(stripped)) {
    fullCode = stripped.toUpperCase();
  } else if (OpenLocationCode.isShort(stripped)) {
    const ref = toValidReference(referenceCenter);
    if (!ref) return null;
    try {
      // `referenceCenter` is `[lon, lat]`; `recoverNearest` expects `(code, lat, lon)`.
      fullCode = OpenLocationCode.recoverNearest(stripped, ref[1], ref[0]);
      wasShort = true;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  let area;
  try {
    area = OpenLocationCode.decode(fullCode);
  } catch {
    return null;
  }

  const bbox: [number, number, number, number] = [
    area.longitudeLo,
    area.latitudeLo,
    area.longitudeHi,
    area.latitudeHi,
  ];
  const boundary: [number, number][] = [
    [area.longitudeLo, area.latitudeLo],
    [area.longitudeHi, area.latitudeLo],
    [area.longitudeHi, area.latitudeHi],
    [area.longitudeLo, area.latitudeHi],
    [area.longitudeLo, area.latitudeLo],
  ];

  return {
    code: fullCode,
    wasShort,
    lat: area.latitudeCenter,
    lon: area.longitudeCenter,
    codeLength: area.codeLength,
    bbox,
    boundary,
  };
}

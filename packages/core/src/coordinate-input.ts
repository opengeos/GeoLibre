import { normalizeIndicDigits, normalizeIndianPin } from "./indic-input";
/**
 * A tolerant parser for free-text geographic coordinates pasted into the Set
 * View dialog. It recognizes the three notations field workers and GIS users
 * commonly copy from external sources and returns signed decimal degrees:
 *
 * - Decimal degrees (DD):              `51.5074, -0.1278`  ·  `35.475317 -97.514272`
 * - Degrees, minutes, seconds (DMS):   `51°30'26"N, 0°07'39"W`
 * - Degrees and decimal minutes (DDM): `51°30.44'N, 0°07.65'W`
 *
 * Kept separate from the React component so the parsing can be unit tested in
 * isolation.
 */

/** A parsed geographic coordinate as signed decimal degrees. */
export interface LatLon {
  lat: number;
  lon: number;
}

/** Maps a hemisphere letter to the axis it names and the sign it implies. */
const HEMISPHERE: Record<string, { axis: "lat" | "lon"; sign: 1 | -1 }> = {
  N: { axis: "lat", sign: 1 },
  S: { axis: "lat", sign: -1 },
  E: { axis: "lon", sign: 1 },
  W: { axis: "lon", sign: -1 },
};

/** One axis component: its signed decimal value and the axis the letter names. */
interface Component {
  value: number;
  axis: "lat" | "lon" | null;
}

/**
 * Parse a single axis token (one of the two halves of a coordinate string) into
 * signed decimal degrees. Handles a bare decimal, a hemisphere-tagged decimal,
 * and degrees/minutes/seconds groupings whatever separators (°, ', ", spaces)
 * are used between them.
 */
function parseComponent(raw: string): Component | null {
  const text = raw.trim();
  if (
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[°º\s]+\d+(?:\.\d+)?(?:[′\x27\s]+\d+(?:\.\d+)?)?)?[°º′″\x27"\s]*[NSEW]?$/i.test(
      text,
    )
  )
    return null;
  const hemiMatch = text.match(/[NSEW]/i);
  const hemi = hemiMatch ? hemiMatch[0].toUpperCase() : null;
  const negative = /^\s*-/.test(text);
  // Numbers in order are degrees, then optional minutes, then optional seconds.
  const numbers = text.match(/(?:\d+(?:\.\d*)?|\.\d+)/g);
  if (!numbers || numbers.length === 0 || numbers.length > 3) return null;
  // Real DMS/DDM always has a whole-number degrees field; only DD (a single
  // number) legitimately carries a fractional degree. Reject e.g. "51.5 30 26N".
  if (numbers.length > 1 && !Number.isInteger(Number(numbers[0]))) return null;
  const [deg, min = "0", sec = "0"] = numbers;
  const minutes = Number(min);
  const seconds = Number(sec);
  // Minutes/seconds are sub-degree subdivisions, so values >= 60 are malformed.
  if (minutes >= 60 || seconds >= 60) return null;
  const magnitude = Number(deg) + minutes / 60 + seconds / 3600;
  if (!Number.isFinite(magnitude)) return null;
  // A leading "-" and a positive hemisphere (N/E) contradict each other (e.g.
  // "-51.5N"), so reject rather than silently letting the sign win.
  const signFromHemi = hemi ? HEMISPHERE[hemi].sign : null;
  if (negative && signFromHemi === 1) return null;
  const sign = negative || signFromHemi === -1 ? -1 : 1;
  return { value: sign * magnitude, axis: hemi ? HEMISPHERE[hemi].axis : null };
}

export function isShortMapLink(text: string): boolean {
  return /^(?:https?:\/\/)?maps\.app\.goo\.gl(?:\/|$)/i.test(text.trim());
}

function mapPair(text: string): string | null {
  if (/^geo:/i.test(text)) {
    const [position, params] = text.slice(4).split("?");
    const q = new URLSearchParams(params).get("q")?.split("(")[0];
    return q?.includes(",") ? q : position.split(";")[0].split(",").slice(0, 2).join(",");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const p = url.searchParams;
  if (/(^|\.)openstreetmap\.org$/.test(url.hostname)) {
    if (p.has("mlat") && p.has("mlon")) return p.get("mlat") + "," + p.get("mlon");
    const map = url.hash.match(/#map=[\d.]+\/([\d.-]+)\/([\d.-]+)/);
    return map ? map[1] + "," + map[2] : null;
  }
  if (!/(^|\.)google\.(com|co\.in|[a-z]{2}|co\.uk)$/.test(url.hostname)) return null;
  const pin = url.pathname.match(/!3d([\d.-]+)!4d([\d.-]+)/);
  if (pin) return pin[1] + "," + pin[2];
  return (
    p.get("query") ??
    p.get("q") ??
    p.get("ll") ??
    p.get("destination") ??
    url.pathname.match(/(?:@|\/search\/|\/place\/)([-.\d]+,[-.\d]+)/)?.[1] ??
    null
  );
}

export function parseLatLon(input: string): LatLon | null {
  let text = normalizeIndicDigits(input).trim();
  if (!text || normalizeIndianPin(text)) return null;
  const linked = /^(?:geo:|https?:\/\/)/i.test(text);
  if (linked) text = mapPair(text)?.trim() ?? "";
  const labelled = text.match(
    /^lat(?:itude)?\s*[:=]?\s*([+\d.-]+)[,\s]+(?:lon(?:gitude)?|lng)\s*[:=]?\s*([+\d.-]+)$/i,
  );
  if (labelled) text = labelled[1] + "," + labelled[2];
  if (/^[NSEW]/i.test(text)) text = text.replace(/([NSEW])\s*([^NSEW,]+)/gi, "$2$1 ");
  const parts = /[NSEW]/i.test(text)
    ? text
        .split(/(?<=[NSEW])/i)
        .map((x) => x.replace(/^[\s,]+/, "").trim())
        .filter(Boolean)
    : text.split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 2) return null;

  const first = parseComponent(parts[0]);
  const second = parseComponent(parts[1]);
  if (!first || !second) return null;

  let lat: number;
  let lon: number;
  if (first.axis && second.axis) {
    if (first.axis === second.axis) return null; // two of the same axis
    lat = first.axis === "lat" ? first.value : second.value;
    lon = first.axis === "lon" ? first.value : second.value;
  } else if (!first.axis && !second.axis) {
    let a = first.value;
    let b = second.value;
    if (
      !linked &&
      !labelled &&
      ((Math.abs(a) > 90 && Math.abs(b) <= 90) || (a >= 68 && a <= 98.5 && b >= 6 && b <= 38.5))
    ) {
      [a, b] = [b, a];
    }
    lat = a;
    lon = b;
  } else {
    // A mix of one tagged and one bare token is ambiguous; reject it.
    return null;
  }

  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

const bearings = [
  "north",
  "northeast",
  "east",
  "southeast",
  "south",
  "southwest",
  "west",
  "northwest",
];
export function parseDirectionalOffset(input: string) {
  const match = normalizeIndicDigits(input)
    .trim()
    .match(
      /^(\d+(?:\.\d+)?)\s*(km|m|kilomet(?:er|re)s?|met(?:er|re)s?)\s+(north|south|east|west|(?:north|south)[ -]?(?:east|west))\s+of\s+(.+)$/i,
    );
  if (!match || !Number.isFinite(Number(match[1]))) return null;
  return {
    target: match[4],
    distanceKm: Number(match[1]) * (/^m/i.test(match[2]) ? 0.001 : 1),
    bearing: 45 * bearings.indexOf(match[3].toLowerCase().replace(/[ -]/g, "")),
  };
}

export function destinationPoint(
  origin: LatLon,
  offset: { distanceKm: number; bearing: number },
): LatLon {
  const rad = Math.PI / 180,
    d = offset.distanceKm / 6371.0088,
    b = offset.bearing * rad,
    lat = origin.lat * rad;
  const sin = Math.sin(lat) * Math.cos(d) + Math.cos(lat) * Math.sin(d) * Math.cos(b);
  const result = Math.asin(Math.max(-1, Math.min(1, sin)));
  const delta = Math.atan2(
    Math.sin(b) * Math.sin(d) * Math.cos(lat),
    Math.cos(d) - Math.sin(lat) * Math.sin(result),
  );
  return {
    lat: result / rad,
    lon: ((origin.lon + delta / rad + 540) % 360) - 180,
  };
}

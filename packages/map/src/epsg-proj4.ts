// Offline EPSG code and CRS string -> proj4 definition lookup, shared by the
// map CRS (map-crs.ts), desktop WMS/GML/CityJSON reprojection, and client-side
// processing tools (@geolibre/processing). The EPSG tables come from
// geotiff-geokeys-to-proj4; both it and proj4 are loaded on first use, so a
// session that never needs them never pays for them.

import { normalizeProj4Definition } from "@geolibre/core/worker-safe";
import type proj4Type from "proj4";
import { NORTH_FIRST_EPSG_RUNS } from "./epsg-north-first";

/** A resolved EPSG CRS. */
export interface EpsgProjection {
  /** The proj4 definition with any `+axis` term removed (x = east, y = north). */
  definition: string;
  /**
   * Whether the EPSG axis order is north-first (latitude or northing first),
   * from PROJ's database (see epsg-north-first.ts).
   */
  northFirst: boolean;
  /** Whether the CRS is geographic (`+proj=longlat`), in degrees. */
  geographic: boolean;
  /**
   * Native-unit to proj4-unit coordinate scale factors (e.g. `0.9` for grads
   * to degrees in EPSG:4807, or `1` for degree/metre CRSes). Multiply native
   * coordinates before passing to proj4, and divide proj4 outputs to return
   * to native units.
   */
  conversionFactors: { x: number; y: number };
  /** The proj4 library, already loaded, for building converters. */
  proj4: typeof proj4Type;
}

/** A resolved CRS definition string (EPSG code, CRS84, or raw PROJ string). */
export interface ResolvedCrs {
  /** Normalized proj4 definition string (with any `+axis` stripped so coordinates are east-first). */
  definition: string;
  /** The loaded proj4 instance. */
  proj4: typeof proj4Type;
}

const EPSG_RE = /^EPSG\s*:\s*(\d+)$/i;
const CRS84_RE = /^(?:OGC:)?CRS84$/i;
const MAX_CRS_CACHE_ENTRIES = 128;

const epsgCache = new Map<number, Promise<EpsgProjection | null>>();
const crsCache = new Map<string, Promise<ResolvedCrs | null>>();

let northFirstRuns: Int32Array | null = null;

/**
 * Whether an EPSG CRS lists a northing or a latitude first, per PROJ's
 * database in EPSG's axis order. Unknown codes read as east-first.
 *
 * @param code - The numeric EPSG code, e.g. 2180.
 * @returns True for a north-first CRS.
 */
export function isEpsgNorthFirst(code: number): boolean {
  if (!northFirstRuns) {
    const parts = NORTH_FIRST_EPSG_RUNS.split(",");
    const runs = new Int32Array(parts.length * 2);
    parts.forEach((part, i) => {
      const [first, last = first] = part.split("-");
      runs[i * 2] = Number(first);
      runs[i * 2 + 1] = Number(last);
    });
    northFirstRuns = runs;
  }
  // Binary search for the last run starting at or before `code`.
  let lo = 0;
  let hi = northFirstRuns.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (northFirstRuns[mid * 2] <= code) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi >= 0 && code <= northFirstRuns[hi * 2 + 1];
}

/**
 * Whether an EPSG CRS is north-first, given the proj4 string the tables built
 * for it. geotiff-geokeys-to-proj4 stopped writing `+axis=ne` in 2026.12.12,
 * so the generated table decides; the flag still counts if the tables carry it
 * again.
 *
 * @param code - The numeric EPSG code.
 * @param proj4Definition - The tables' proj4 string for it.
 * @returns True for a north-first CRS.
 */
export function isNorthFirstDefinition(code: number, proj4Definition: string): boolean {
  return isEpsgNorthFirst(code) || /\+axis=ne/.test(proj4Definition);
}

/**
 * Resolve an EPSG code from the bundled tables, or null when the tables do not
 * know it or proj4 cannot build a converter for its definition. Results
 * (including failures) are cached per code: both packages are bundled, so an
 * import error is not transient.
 *
 * @param code - The numeric EPSG code, e.g. 2180.
 * @returns The projection, or null for an unknown code.
 */
export function resolveEpsgProjection(code: number): Promise<EpsgProjection | null> {
  const existing = epsgCache.get(code);
  if (existing) {
    // Refresh recency for LRU eviction.
    epsgCache.delete(code);
    epsgCache.set(code, existing);
    return existing;
  }

  const projection = (async () => {
    const [{ toProj4 }, { default: proj4 }] = await Promise.all([
      import("geotiff-geokeys-to-proj4"),
      import("proj4"),
    ]);
    // geotiff-geokeys-to-proj4 resolves geographic codes through
    // ProjectedCSTypeGeoKey too (EPSG:4269 gives +proj=longlat).
    // tests/wms-projected.test.ts covers both kinds, so a dependency bump
    // that changes this fails there.
    if (!Number.isInteger(code) || code <= 0 || code === 32767) return null;
    const resolved = toProj4({ ProjectedCSTypeGeoKey: code });
    const raw = resolved.proj4 ?? "";
    if (!raw || resolved.errors?.CRSNotSupported) return null;
    // The tables leave some datums' shifts out (the British National Grid,
    // DHDN, Amersfoort...): add them, or data lands up to a few hundred
    // metres off.
    const definition = normalizeProj4Definition(raw, code);
    // The tables also name projections proj4js does not implement
    // (EPSG:6244 is +proj=col_urban), so build a converter once here. A WMS
    // can advertise dozens of them, so this is unsupported, not a warning.
    try {
      proj4("EPSG:4326", definition);
    } catch {
      return null;
    }
    const rawConv = resolved.conversionParameters;
    const xFactor =
      typeof rawConv?.x === "number" && Number.isFinite(rawConv.x) && rawConv.x !== 0
        ? rawConv.x
        : 1;
    const yFactor =
      typeof rawConv?.y === "number" && Number.isFinite(rawConv.y) && rawConv.y !== 0
        ? rawConv.y
        : 1;
    return {
      definition,
      northFirst: isNorthFirstDefinition(code, raw),
      geographic: /\+proj=longlat\b/.test(raw),
      conversionFactors: { x: xFactor, y: yFactor },
      proj4,
    };
  })().catch((error) => {
    console.warn(`Could not resolve EPSG:${code} to a projection`, error);
    return null;
  });

  if (epsgCache.size >= MAX_CRS_CACHE_ENTRIES) {
    const oldest = epsgCache.keys().next().value;
    if (oldest !== undefined) epsgCache.delete(oldest);
  }
  epsgCache.set(code, projection);
  return projection;
}

/**
 * Resolve a CRS string (such as `"EPSG:3857"`, `"EPSG:32617"`, `"CRS84"`, or a
 * raw PROJ string) into a proj4 definition validated against WGS84.
 *
 * @param crsInput - CRS authority code or PROJ definition string.
 * @returns The resolved definition and proj4 instance, or null if unsupported.
 */
export function resolveCrsDefinition(crsInput: string): Promise<ResolvedCrs | null> {
  const trimmed = crsInput.trim();
  if (!trimmed) return Promise.resolve(null);
  const cacheKey = trimmed.toUpperCase().startsWith("EPSG")
    ? trimmed.replace(/\s+/g, "").toUpperCase()
    : trimmed;

  const existing = crsCache.get(cacheKey);
  if (existing) {
    // Refresh recency for LRU eviction.
    crsCache.delete(cacheKey);
    crsCache.set(cacheKey, existing);
    return existing;
  }

  const pending = (async (): Promise<ResolvedCrs | null> => {
    if (CRS84_RE.test(trimmed) || cacheKey === "EPSG:4326") {
      const { default: proj4 } = await import("proj4");
      return { definition: "EPSG:4326", proj4 };
    }
    if (cacheKey === "EPSG:3857" || cacheKey === "EPSG:900913" || cacheKey === "EPSG:102100") {
      const { default: proj4 } = await import("proj4");
      return { definition: "EPSG:3857", proj4 };
    }

    const epsgMatch = EPSG_RE.exec(trimmed);
    if (epsgMatch) {
      const resolved = await resolveEpsgProjection(Number(epsgMatch[1]));
      return resolved ? { definition: resolved.definition, proj4: resolved.proj4 } : null;
    }

    const { default: proj4 } = await import("proj4");
    const definition = normalizeProj4Definition(trimmed);
    try {
      proj4(definition, "EPSG:4326");
    } catch {
      return null;
    }
    return { definition, proj4 };
  })().catch((error) => {
    console.warn(`Could not resolve CRS "${trimmed}" to a projection`, error);
    return null;
  });

  if (crsCache.size >= MAX_CRS_CACHE_ENTRIES) {
    const oldest = crsCache.keys().next().value;
    if (oldest !== undefined) crsCache.delete(oldest);
  }
  crsCache.set(cacheKey, pending);
  return pending;
}

export {
  evaluateCrsTransform,
  extractTopLevelWktEpsgCode,
  type EvaluateCrsTransformOptions,
} from "./crs-transform-eval";

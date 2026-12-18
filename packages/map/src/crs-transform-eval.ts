/**
 * Async CRS transformation evaluator bridging raw CRS inputs (EPSG codes, OGC
 * URNs, WKT strings, raw PROJ strings) with the bundled EPSG tables and proj4
 * (issue #4169).
 */

import {
  analyzeProj4Transform,
  normalizeProj4Definition,
  withWktDatumShift,
  type CrsTransformEvaluation,
} from "@geolibre/core/worker-safe";

const EPSG_CODE_RE = /^(?:urn:ogc:def:crs:EPSG:[\d.]*:|EPSG\s*:\s*)(\d+)$/i;
const CRS84_RE = /^(?:urn:ogc:def:crs:OGC:[\d.]*:CRS84|(?:OGC:)?CRS84)$/i;
const PLANETARY_RE = /^IAU(?:_\d+)?\s*:/i;
const WKT_ROOT_RE =
  /^(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS|COMPD_CS|COMPOUNDCRS|ENGCRS|LOCAL_CS)\s*\[\s*"([^"]*)"/i;
const WEB_MERCATOR_CODES = new Set([3857, 900913, 102100, 102113]);

export interface EvaluateCrsTransformOptions {
  /** Target CRS identifier; defaults to `"EPSG:4326"`. */
  targetCrs?: string;
  /** Optional human-readable label for the target CRS. */
  targetCrsLabel?: string;
  /** Optional accuracy threshold in metres (`null` disables approximate warnings). */
  thresholdMeters?: number | null;
  /** Optional resolver turning a canonical CRS id (e.g. `"EPSG:27700"`) into a display label. */
  resolveLabel?: (crsId: string) => string | undefined;
}

/**
 * Extract the top-level (depth-1) EPSG code from a WKT 1 or WKT 2 CRS string,
 * ignoring nested `AUTHORITY`/`ID` nodes on ellipsoids, datums, or units.
 */
export function extractTopLevelWktEpsgCode(wkt: string): number | null {
  const open = wkt.indexOf("[");
  if (open < 0) return null;
  let depth = 0;
  let inQuotes = false;
  let topLevelChunks = "";
  for (let i = open; i < wkt.length; i += 1) {
    const ch = wkt[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      if (depth === 1) topLevelChunks += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "[") {
        depth += 1;
        if (depth === 2) {
          // Capture nested AUTHORITY[...] / ID[...] nodes that sit directly under root.
          const tail = wkt.slice(i - 9, i + 40);
          const authMatch = /\b(?:AUTHORITY|ID)\s*\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]/i.exec(
            wkt.slice(Math.max(0, i - 10), i + 64),
          );
          if (authMatch && tail) {
            // Confirm this bracket starts right after AUTHORITY or ID at depth 1.
            const before = wkt.slice(Math.max(0, i - 12), i).trimEnd();
            if (/\b(?:AUTHORITY|ID)$/i.test(before)) {
              const code = Number(authMatch[1]);
              if (Number.isInteger(code) && code > 0) return code;
            }
          }
        }
        continue;
      }
      if (ch === "]") {
        depth -= 1;
        continue;
      }
    }
    if (depth === 1) topLevelChunks += ch;
  }
  void topLevelChunks;
  return null;
}

function extractWktName(wkt: string): string | null {
  const match = WKT_ROOT_RE.exec(wkt.trim());
  return match?.[1]?.trim() || null;
}

function isWktString(value: string): boolean {
  return WKT_ROOT_RE.test(value.trim());
}

function labelFor(
  crsId: string,
  resolveLabel?: (id: string) => string | undefined,
): string | undefined {
  const resolved = resolveLabel?.(crsId);
  if (resolved) return resolved;
  if (crsId === "EPSG:4326") return "WGS 84 (EPSG:4326)";
  if (crsId === "EPSG:3857") return "WGS 84 / Pseudo-Mercator (EPSG:3857)";
  return undefined;
}

/**
 * Evaluate the coordinate transformation from `sourceCrs` to `targetCrs`
 * (default `EPSG:4326`) against the selected accuracy threshold.
 *
 * Returns source and target CRS identifiers/labels, the selected operation,
 * known accuracy in metres (or null for ballpark/unavailable), limitation text,
 * and whether the user should be warned before placing data.
 */
export async function evaluateCrsTransform(
  sourceCrs: string | null | undefined,
  options: EvaluateCrsTransformOptions = {},
): Promise<CrsTransformEvaluation> {
  const trimmed = (sourceCrs ?? "").trim();
  const targetCrs = (options.targetCrs ?? "EPSG:4326").trim() || "EPSG:4326";
  const targetCrsLabel = options.targetCrsLabel ?? labelFor(targetCrs, options.resolveLabel);
  const thresholdMeters = options.thresholdMeters;

  // Fast path: blank, already WGS84, or identical to target CRS.
  if (!trimmed || CRS84_RE.test(trimmed)) {
    return analyzeProj4Transform({
      sourceCrs: trimmed || targetCrs,
      sourceCrsLabel: labelFor("EPSG:4326", options.resolveLabel),
      targetCrs,
      targetCrsLabel,
      thresholdMeters,
    });
  }

  // Planetary IAU CRS mismatch when targeting an Earth CRS.
  if (PLANETARY_RE.test(trimmed) && !PLANETARY_RE.test(targetCrs)) {
    return analyzeProj4Transform({
      sourceCrs: trimmed,
      targetCrs,
      targetCrsLabel,
      resolutionError: "planetary-body-mismatch",
      thresholdMeters,
    });
  }

  // Normalize EPSG codes and OGC URNs.
  const epsgMatch = EPSG_CODE_RE.exec(trimmed);
  let epsgCode = epsgMatch ? Number(epsgMatch[1]) : null;
  let wkt: string | null = null;
  let canonicalSource = trimmed;
  let explicitSourceLabel: string | undefined;

  if (isWktString(trimmed)) {
    wkt = trimmed;
    const wktName = extractWktName(trimmed);
    const wktEpsg = extractTopLevelWktEpsgCode(trimmed);
    if (wktEpsg !== null) {
      epsgCode = wktEpsg;
      canonicalSource = `EPSG:${wktEpsg}`;
      explicitSourceLabel =
        labelFor(canonicalSource, options.resolveLabel) ??
        (wktName ? `${wktName} (${canonicalSource})` : undefined);
    } else {
      canonicalSource = wktName ?? "WKT CRS";
      explicitSourceLabel = wktName ?? undefined;
    }
  } else if (epsgCode !== null) {
    canonicalSource = `EPSG:${epsgCode}`;
    explicitSourceLabel = labelFor(canonicalSource, options.resolveLabel);
  } else if (/^ESRI\s*:\s*102100$/i.test(trimmed)) {
    epsgCode = 3857;
    canonicalSource = "ESRI:102100";
    explicitSourceLabel = labelFor("EPSG:3857", options.resolveLabel);
  }

  if (epsgCode === 4326) {
    return analyzeProj4Transform({
      sourceCrs: "EPSG:4326",
      sourceCrsLabel: explicitSourceLabel ?? labelFor("EPSG:4326", options.resolveLabel),
      targetCrs,
      targetCrsLabel,
      thresholdMeters,
    });
  }

  if (epsgCode !== null && WEB_MERCATOR_CODES.has(epsgCode)) {
    return analyzeProj4Transform({
      sourceCrs: canonicalSource,
      sourceCrsLabel: explicitSourceLabel ?? labelFor("EPSG:3857", options.resolveLabel),
      targetCrs,
      targetCrsLabel,
      epsgCode,
      proj4Definition: "EPSG:3857",
      thresholdMeters,
    });
  }

  // EPSG code resolution through the bundled geotiff-geokeys-to-proj4 tables + proj4.
  if (epsgCode !== null) {
    if (!Number.isInteger(epsgCode) || epsgCode <= 0 || epsgCode === 32767) {
      return analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: explicitSourceLabel,
        targetCrs,
        targetCrsLabel,
        epsgCode,
        resolutionError: "crs-not-found",
        thresholdMeters,
      });
    }
    const [{ toProj4 }, { default: proj4 }] = await Promise.all([
      import("geotiff-geokeys-to-proj4"),
      import("proj4"),
    ]);
    const resolved = toProj4({ ProjectedCSTypeGeoKey: epsgCode });
    const raw = resolved.proj4 ?? "";
    if (!raw || resolved.errors?.CRSNotSupported) {
      return analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: explicitSourceLabel,
        targetCrs,
        targetCrsLabel,
        epsgCode,
        wkt,
        resolutionError: "crs-not-found",
        thresholdMeters,
      });
    }
    const definition = normalizeProj4Definition(raw, epsgCode);
    try {
      proj4("EPSG:4326", definition);
    } catch {
      return analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: explicitSourceLabel,
        targetCrs,
        targetCrsLabel,
        epsgCode,
        wkt,
        resolutionError: "projection-unsupported",
        thresholdMeters,
      });
    }
    return analyzeProj4Transform({
      sourceCrs: canonicalSource,
      sourceCrsLabel: explicitSourceLabel,
      targetCrs,
      targetCrsLabel,
      epsgCode,
      wkt,
      proj4Definition: definition,
      thresholdMeters,
    });
  }

  // WKT without a top-level EPSG code (e.g. ESRI .prj files).
  if (wkt !== null) {
    const shiftedWkt = withWktDatumShift(wkt);
    const { default: proj4 } = await import("proj4");
    try {
      proj4(shiftedWkt, "EPSG:4326");
    } catch {
      return analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: explicitSourceLabel,
        targetCrs,
        targetCrsLabel,
        wkt: shiftedWkt,
        resolutionError: "invalid-crs-definition",
        thresholdMeters,
      });
    }
    return analyzeProj4Transform({
      sourceCrs: canonicalSource,
      sourceCrsLabel: explicitSourceLabel,
      targetCrs,
      targetCrsLabel,
      wkt: shiftedWkt,
      thresholdMeters,
    });
  }

  // Raw PROJ string (e.g. "+proj=tmerc ...").
  if (/(?:^|\s)\+proj=/.test(trimmed)) {
    const definition = normalizeProj4Definition(trimmed);
    const { default: proj4 } = await import("proj4");
    // Check explicit required +nadgrids (without `@` optional prefix) before proj4.
    const nadgridsMatch = /(?:^|\s)\+nadgrids=([^\s]+)/i.exec(definition);
    if (nadgridsMatch) {
      const grids = nadgridsMatch[1]
        .split(",")
        .map((g) => g.trim())
        .filter((g) => g && g !== "@null" && g !== "null");
      const requiredGrid = grids.find((g) => !g.startsWith("@"));
      if (requiredGrid) {
        return analyzeProj4Transform({
          sourceCrs: canonicalSource,
          targetCrs,
          targetCrsLabel,
          proj4Definition: definition,
          missingGrid: requiredGrid,
          resolutionError: "grid-required-unavailable",
          thresholdMeters,
        });
      }
    }
    try {
      proj4(definition, "EPSG:4326");
    } catch {
      return analyzeProj4Transform({
        sourceCrs: canonicalSource,
        targetCrs,
        targetCrsLabel,
        resolutionError: "projection-unsupported",
        thresholdMeters,
      });
    }
    return analyzeProj4Transform({
      sourceCrs: canonicalSource,
      targetCrs,
      targetCrsLabel,
      proj4Definition: definition,
      thresholdMeters,
    });
  }

  // Fallback for unknown authority codes or strings: test proj4 built-ins, else unavailable.
  const { default: proj4 } = await import("proj4");
  try {
    proj4(trimmed, "EPSG:4326");
    return analyzeProj4Transform({
      sourceCrs: canonicalSource,
      sourceCrsLabel: labelFor(canonicalSource, options.resolveLabel),
      targetCrs,
      targetCrsLabel,
      proj4Definition: trimmed,
      thresholdMeters,
    });
  } catch {
    return analyzeProj4Transform({
      sourceCrs: canonicalSource,
      sourceCrsLabel: labelFor(canonicalSource, options.resolveLabel),
      targetCrs,
      targetCrsLabel,
      resolutionError: "crs-not-found",
      thresholdMeters,
    });
  }
}

/**
 * Async CRS transformation evaluator bridging raw CRS inputs (EPSG codes, OGC
 * URNs, WKT strings, raw PROJ strings) with the bundled EPSG tables and proj4
 * (issue #4169).
 */

import {
  analyzeProj4Transform,
  DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS,
  evaluateNadgridsList,
  isWgs84Canonical,
  normalizeProj4Definition,
  parseProjParams,
  shouldWarnForCrsTransform,
  withWktDatumShift,
  type CrsTransformEvaluation,
  type CrsTransformLegLimitation,
} from "@geolibre/core/worker-safe";

const EPSG_CODE_RE = /^(?:urn:ogc:def:crs:EPSG:[\d.]*:|EPSG\s*:\s*)(\d+)$/i;
const PLANETARY_RE = /^IAU(?:_\d+)?\s*:/i;
const WKT_ROOT_RE =
  /^(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS|COMPD_CS|COMPOUNDCRS|ENGCRS|LOCAL_CS)\s*[[(]\s*"([^"]*)"/i;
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
  /** True when the data extent has been verified inside the operation's area of use. */
  extentInOperationArea?: boolean;
}

/**
 * Extract the top-level (depth-1) EPSG code from a WKT 1 or WKT 2 CRS string
 * (supporting both `[...]` and `(...)` delimiters), ignoring nested
 * `AUTHORITY`/`ID` nodes on ellipsoids, datums, or units.
 */
export function extractTopLevelWktEpsgCode(wkt: string): number | null {
  const firstOpen = wkt.search(/[[(]/);
  if (firstOpen < 0) return null;

  let depth = 0;
  let inQuotes = false;
  let lastKeyword = "";
  let currentToken = "";

  for (let i = firstOpen; i < wkt.length; i += 1) {
    const ch = wkt[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      currentToken = "";
      continue;
    }
    if (inQuotes) continue;

    if (ch === "[" || ch === "(") {
      const keyword = (currentToken || lastKeyword).toUpperCase();
      currentToken = "";
      lastKeyword = "";
      depth += 1;
      if (depth === 2 && (keyword === "AUTHORITY" || keyword === "ID")) {
        const closeChar = ch === "(" ? ")" : "]";
        const closeIndex = wkt.indexOf(closeChar, i + 1);
        if (closeIndex > i) {
          const inner = wkt.slice(i + 1, closeIndex).trim();
          const match = /^"EPSG"\s*,\s*"?(\d+)"?$/i.exec(inner);
          if (match) {
            const code = Number(match[1]);
            if (Number.isInteger(code) && code > 0) return code;
          }
        }
      }
      continue;
    }
    if (ch === "]" || ch === ")") {
      depth -= 1;
      currentToken = "";
      lastKeyword = "";
      continue;
    }
    if (depth === 1) {
      if (/[A-Za-z0-9_]/.test(ch)) {
        currentToken += ch;
      } else if (/\s/.test(ch)) {
        if (currentToken) {
          lastKeyword = currentToken;
          currentToken = "";
        }
      } else {
        currentToken = "";
        lastKeyword = "";
      }
    }
  }
  return null;
}

function extractWktName(wkt: string): string | null {
  const match = WKT_ROOT_RE.exec(wkt.trim());
  return match?.[1]?.trim() || null;
}

function isWktString(value: string): boolean {
  return WKT_ROOT_RE.test(value.trim());
}

function isWgs84String(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed || isWgs84Canonical(trimmed);
}

function labelFor(
  crsId: string,
  resolveLabel?: (id: string) => string | undefined,
): string | undefined {
  const resolved = resolveLabel?.(crsId);
  if (resolved) return resolved;
  if (isWgs84Canonical(crsId)) return "WGS 84 (EPSG:4326)";
  if (crsId === "EPSG:3857") return "WGS 84 / Pseudo-Mercator (EPSG:3857)";
  return undefined;
}

interface LegResult {
  evaluation: CrsTransformEvaluation;
  /** Definition string suitable for `proj4(sourceDef, targetDef)`, when resolved. */
  proj4Input: string | null;
  /** Canonical authority id (e.g. `"EPSG:27700"`), null for unauthored WKT/PROJ. */
  canonicalId: string | null;
}

interface Proj4Converter {
  forward: (coord: [number, number]) => [number, number];
  inverse?: (coord: [number, number]) => [number, number];
}

function isFiniteCoord(pt: unknown): pt is [number, number] {
  return Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]);
}

function hasInvalidProjectionParams(definition: string | null | undefined): boolean {
  if (!definition) return false;
  if (/(?:^|\s)\+proj=/i.test(definition)) {
    const params = parseProjParams(definition);
    for (const key of ["k", "k_0", "a", "b", "r"]) {
      const raw = params.get(key);
      if (raw !== undefined && raw !== "") {
        const val = Number(raw);
        if (!Number.isFinite(val) || val <= 0) return true;
      }
    }
    return false;
  }
  const scaleMatch = /\bPARAMETER\s*[[(]\s*"scale_factor"\s*,\s*([^,\])]+)/i.exec(definition);
  if (scaleMatch) {
    const val = Number(scaleMatch[1].trim());
    if (!Number.isFinite(val) || val <= 0) return true;
  }
  return false;
}

function extractProjectionCenter(definition: string | null | undefined): {
  lon0: number;
  lat0: number;
  x0: number;
  y0: number;
} {
  let lon0 = 0;
  let lat0 = 0;
  let x0 = 0;
  let y0 = 0;
  if (!definition) return { lon0, lat0, x0, y0 };
  if (/(?:^|\s)\+proj=/i.test(definition)) {
    const params = parseProjParams(definition);
    const num = (key: string): number | null => {
      const raw = params.get(key);
      if (raw === undefined || raw === "") return null;
      const v = Number(raw);
      return Number.isFinite(v) ? v : null;
    };
    lon0 = num("lon_0") ?? 0;
    lat0 = num("lat_0") ?? 0;
    x0 = num("x_0") ?? 0;
    y0 = num("y_0") ?? 0;
    const zone = num("zone");
    if (params.get("proj")?.toLowerCase() === "utm" && zone !== null) {
      if (num("lon_0") === null) lon0 = (zone - 1) * 6 - 177;
      if (num("x_0") === null) x0 = 500000;
      if (num("y_0") === null && params.has("south")) y0 = 10000000;
    }
    return { lon0, lat0, x0, y0 };
  }
  const wktParam = (name: string): number | null => {
    const re = new RegExp(`\\bPARAMETER\\s*[[(]\\s*"${name}"\\s*,\\s*([^,\\])]+)`, "i");
    const m = re.exec(definition);
    if (!m) return null;
    const v = Number(m[1].trim());
    return Number.isFinite(v) ? v : null;
  };
  lon0 = wktParam("central_meridian") ?? wktParam("longitude_of_center") ?? 0;
  lat0 = wktParam("latitude_of_origin") ?? wktParam("latitude_of_center") ?? 0;
  x0 = wktParam("false_easting") ?? 0;
  y0 = wktParam("false_northing") ?? 0;
  return { lon0, lat0, x0, y0 };
}

function isValidProj4Converter(
  converter: Proj4Converter,
  sourceDef?: string | null,
  targetDef?: string | null,
): boolean {
  if (hasInvalidProjectionParams(sourceDef) || hasInvalidProjectionParams(targetDef)) {
    return false;
  }
  const { lon0, lat0, x0, y0 } = extractProjectionCenter(sourceDef);
  const candidates: Array<[number, number]> = [];
  if (converter.inverse && !targetDef) {
    try {
      const projectedCenter = converter.inverse([lon0, lat0]);
      if (isFiniteCoord(projectedCenter)) {
        candidates.push(projectedCenter);
      }
    } catch {
      // Fall through to explicit false-easting/northing and origin samples.
    }
  }
  candidates.push([x0, y0]);
  if (x0 !== 0 || y0 !== 0) {
    candidates.push([0, 0]);
  }
  for (const sample of candidates) {
    try {
      if (isFiniteCoord(converter.forward(sample))) {
        return true;
      }
    } catch {
      // Try next in-domain sample.
    }
  }
  return false;
}

async function evaluateLegToWgs84(
  sourceCrs: string,
  options: {
    targetCrs: string;
    targetCrsLabel?: string;
    thresholdMeters: number | null;
    resolveLabel?: (crsId: string) => string | undefined;
    extentInOperationArea?: boolean;
  },
): Promise<LegResult> {
  const trimmed = sourceCrs.trim();
  const { targetCrs, targetCrsLabel, thresholdMeters, resolveLabel, extentInOperationArea } =
    options;

  // Fast path: blank or canonical WGS 84 / CRS84 identifier (never WKT).
  if (!trimmed || isWgs84Canonical(trimmed)) {
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: trimmed || targetCrs,
        sourceCrsLabel: labelFor("EPSG:4326", resolveLabel),
        targetCrs,
        targetCrsLabel,
        thresholdMeters,
      }),
      proj4Input: "EPSG:4326",
      canonicalId: "EPSG:4326",
    };
  }

  // Planetary IAU CRS mismatch when targeting an Earth CRS.
  if (PLANETARY_RE.test(trimmed) && !PLANETARY_RE.test(targetCrs)) {
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: trimmed,
        targetCrs,
        targetCrsLabel,
        resolutionError: "planetary-body-mismatch",
        thresholdMeters,
      }),
      proj4Input: null,
      canonicalId: trimmed.toUpperCase(),
    };
  }

  // Normalize EPSG codes and OGC URNs.
  const epsgMatch = EPSG_CODE_RE.exec(trimmed);
  let epsgCode = epsgMatch ? Number(epsgMatch[1]) : null;
  let wkt: string | null = null;
  let canonicalSource = trimmed;
  let explicitSourceLabel: string | undefined;
  let canonicalId: string | null = null;

  if (isWktString(trimmed)) {
    wkt = trimmed;
    const wktName = extractWktName(trimmed);
    const wktEpsg = extractTopLevelWktEpsgCode(trimmed);
    if (wktEpsg !== null) {
      epsgCode = wktEpsg;
      canonicalSource = `EPSG:${wktEpsg}`;
      canonicalId = canonicalSource;
      explicitSourceLabel =
        labelFor(canonicalSource, resolveLabel) ??
        (wktName ? `${wktName} (${canonicalSource})` : undefined);
    } else {
      // WKT display name is a label only, never a canonical CRS identity.
      canonicalSource = wktName ?? "WKT CRS";
      explicitSourceLabel = wktName ?? undefined;
    }
  } else if (epsgCode !== null) {
    canonicalSource = `EPSG:${epsgCode}`;
    canonicalId = canonicalSource;
    explicitSourceLabel = labelFor(canonicalSource, resolveLabel);
  } else if (/^ESRI\s*:\s*102100$/i.test(trimmed)) {
    epsgCode = 3857;
    canonicalSource = "ESRI:102100";
    canonicalId = "EPSG:3857";
    explicitSourceLabel = labelFor("EPSG:3857", resolveLabel);
  }

  // Plain EPSG shortcuts apply ONLY when no WKT definition was supplied; a WKT
  // carrying root AUTHORITY["EPSG","4326"] or ["EPSG","3857"] may still declare
  // an explicit TOWGS84 shift, non-Greenwich PRIMEM, or broken projection.
  if (wkt === null && epsgCode === 4326) {
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: "EPSG:4326",
        sourceCrsLabel: explicitSourceLabel ?? labelFor("EPSG:4326", resolveLabel),
        targetCrs,
        targetCrsLabel,
        epsgCode: 4326,
        thresholdMeters,
      }),
      proj4Input: "EPSG:4326",
      canonicalId: "EPSG:4326",
    };
  }

  if (wkt === null && epsgCode !== null && WEB_MERCATOR_CODES.has(epsgCode)) {
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: explicitSourceLabel ?? labelFor("EPSG:3857", resolveLabel),
        targetCrs,
        targetCrsLabel,
        epsgCode,
        proj4Definition: "EPSG:3857",
        thresholdMeters,
      }),
      proj4Input: "EPSG:3857",
      canonicalId: "EPSG:3857",
    };
  }

  // Always validate and classify supplied WKT definitions directly (using any
  // root EPSG code for identification without skipping WKT shifts or PRIMEM).
  if (wkt !== null) {
    const shiftedWkt = withWktDatumShift(wkt);
    const { default: proj4 } = await import("proj4");
    let converter: Proj4Converter;
    try {
      converter = proj4(shiftedWkt, "EPSG:4326");
    } catch {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          sourceCrsLabel: explicitSourceLabel,
          targetCrs,
          targetCrsLabel,
          epsgCode,
          wkt: shiftedWkt,
          resolutionError: "invalid-crs-definition",
          thresholdMeters,
          extentInOperationArea,
        }),
        proj4Input: null,
        canonicalId: null,
      };
    }
    const evaluation = analyzeProj4Transform({
      sourceCrs: canonicalSource,
      sourceCrsLabel: explicitSourceLabel,
      targetCrs,
      targetCrsLabel,
      epsgCode,
      wkt: shiftedWkt,
      thresholdMeters,
      extentInOperationArea,
    });
    if (evaluation.status !== "unavailable" && !isValidProj4Converter(converter, shiftedWkt)) {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          sourceCrsLabel: explicitSourceLabel,
          targetCrs,
          targetCrsLabel,
          epsgCode,
          wkt: shiftedWkt,
          resolutionError: "projection-unsupported",
          thresholdMeters,
          extentInOperationArea,
        }),
        proj4Input: null,
        canonicalId: null,
      };
    }
    return {
      evaluation,
      proj4Input: shiftedWkt,
      canonicalId: evaluation.status === "none" ? "EPSG:4326" : null,
    };
  }

  // EPSG code resolution through the bundled geotiff-geokeys-to-proj4 tables + proj4.
  if (epsgCode !== null) {
    if (!Number.isInteger(epsgCode) || epsgCode <= 0 || epsgCode === 32767) {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          sourceCrsLabel: explicitSourceLabel,
          targetCrs,
          targetCrsLabel,
          epsgCode,
          resolutionError: "crs-not-found",
          thresholdMeters,
        }),
        proj4Input: null,
        canonicalId,
      };
    }
    const [{ toProj4 }, { default: proj4 }] = await Promise.all([
      import("geotiff-geokeys-to-proj4"),
      import("proj4"),
    ]);
    const resolved = toProj4({ ProjectedCSTypeGeoKey: epsgCode });
    const raw = resolved.proj4 ?? "";
    if (!raw || resolved.errors?.CRSNotSupported) {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          sourceCrsLabel: explicitSourceLabel,
          targetCrs,
          targetCrsLabel,
          epsgCode,
          wkt,
          resolutionError: "crs-not-found",
          thresholdMeters,
        }),
        proj4Input: null,
        canonicalId,
      };
    }
    const definition = normalizeProj4Definition(raw, epsgCode);
    try {
      const converter = proj4(definition, "EPSG:4326");
      if (!isValidProj4Converter(converter, definition)) {
        throw new Error("Non-finite projection transform");
      }
    } catch {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          sourceCrsLabel: explicitSourceLabel,
          targetCrs,
          targetCrsLabel,
          epsgCode,
          wkt,
          resolutionError: "projection-unsupported",
          thresholdMeters,
        }),
        proj4Input: null,
        canonicalId,
      };
    }
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: explicitSourceLabel,
        targetCrs,
        targetCrsLabel,
        epsgCode,
        wkt,
        proj4Definition: definition,
        thresholdMeters,
        extentInOperationArea,
      }),
      proj4Input: definition,
      canonicalId,
    };
  }

  // Raw PROJ string (e.g. "+proj=tmerc ...").
  if (/(?:^|\s)\+proj=/.test(trimmed)) {
    const definition = normalizeProj4Definition(trimmed);
    const { default: proj4 } = await import("proj4");
    const params = parseProjParams(definition);
    if (params.has("nadgrids")) {
      const nadgridsRaw = params.get("nadgrids") ?? "";
      if (nadgridsRaw === "") {
        return {
          evaluation: analyzeProj4Transform({
            sourceCrs: canonicalSource,
            targetCrs,
            targetCrsLabel,
            proj4Definition: definition,
            resolutionError: "invalid-crs-definition",
            thresholdMeters,
          }),
          proj4Input: null,
          canonicalId: null,
        };
      }
      const gridEval = evaluateNadgridsList(nadgridsRaw);
      if (gridEval?.kind === "invalid") {
        return {
          evaluation: analyzeProj4Transform({
            sourceCrs: canonicalSource,
            targetCrs,
            targetCrsLabel,
            proj4Definition: definition,
            resolutionError: "invalid-crs-definition",
            thresholdMeters,
          }),
          proj4Input: null,
          canonicalId: null,
        };
      }
      if (gridEval?.kind === "unavailable") {
        return {
          evaluation: analyzeProj4Transform({
            sourceCrs: canonicalSource,
            targetCrs,
            targetCrsLabel,
            proj4Definition: definition,
            missingGrid: gridEval.missingGrid,
            resolutionError: "grid-required-unavailable",
            thresholdMeters,
          }),
          proj4Input: null,
          canonicalId: null,
        };
      }
    }
    let converter: Proj4Converter;
    try {
      converter = proj4(definition, "EPSG:4326");
    } catch {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          targetCrs,
          targetCrsLabel,
          resolutionError: "projection-unsupported",
          thresholdMeters,
        }),
        proj4Input: null,
        canonicalId: null,
      };
    }
    const evaluation = analyzeProj4Transform({
      sourceCrs: canonicalSource,
      targetCrs,
      targetCrsLabel,
      proj4Definition: definition,
      thresholdMeters,
    });
    if (evaluation.status !== "unavailable" && !isValidProj4Converter(converter, definition)) {
      return {
        evaluation: analyzeProj4Transform({
          sourceCrs: canonicalSource,
          targetCrs,
          targetCrsLabel,
          proj4Definition: definition,
          resolutionError: "projection-unsupported",
          thresholdMeters,
        }),
        proj4Input: null,
        canonicalId: null,
      };
    }
    return {
      evaluation,
      proj4Input: definition,
      canonicalId: null,
    };
  }

  // Fallback for unknown authority codes or strings: test proj4 built-ins, else unavailable.
  const { default: proj4 } = await import("proj4");
  try {
    const converter = proj4(trimmed, "EPSG:4326");
    if (!isValidProj4Converter(converter, trimmed)) {
      throw new Error("Non-finite projection transform");
    }
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: labelFor(canonicalSource, resolveLabel),
        targetCrs,
        targetCrsLabel,
        proj4Definition: trimmed,
        thresholdMeters,
      }),
      proj4Input: trimmed,
      canonicalId: null,
    };
  } catch {
    return {
      evaluation: analyzeProj4Transform({
        sourceCrs: canonicalSource,
        sourceCrsLabel: labelFor(canonicalSource, resolveLabel),
        targetCrs,
        targetCrsLabel,
        resolutionError: "crs-not-found",
        thresholdMeters,
      }),
      proj4Input: null,
      canonicalId: null,
    };
  }
}

function describeTargetLegOperation(operationName: string | null): string | null {
  if (!operationName) return null;
  if (operationName === "Inverse map projection on WGS 84") {
    return "Map projection on WGS 84";
  }
  if (operationName.startsWith("Inverse ")) {
    return operationName.slice("Inverse ".length);
  }
  return `Inverse ${operationName}`;
}

function combineLegs(
  sourceLeg: LegResult,
  targetLeg: LegResult,
  thresholdMeters: number | null,
): CrsTransformEvaluation {
  const s = sourceLeg.evaluation;
  const t = targetLeg.evaluation;
  const sourceCrs = s.sourceCrs;
  const sourceCrsLabel = s.sourceCrsLabel;
  const targetCrs = t.sourceCrs;
  const targetCrsLabel = t.sourceCrsLabel;

  // Check endpoint availability BEFORE comparing canonicalId values so an
  // unknown code pair like EPSG:999999 -> EPSG:999999 reports unavailable.
  if (s.status === "unavailable") {
    const { targetCrsLabel: _intermediateTargetLabel, ...sourceRest } = s;
    return {
      ...sourceRest,
      targetCrs,
      ...(targetCrsLabel ? { targetCrsLabel } : {}),
      requiresConfirmation: true,
      thresholdMeters,
    };
  }

  if (t.status === "unavailable") {
    return {
      sourceCrs,
      ...(sourceCrsLabel ? { sourceCrsLabel } : {}),
      targetCrs,
      ...(targetCrsLabel ? { targetCrsLabel } : {}),
      status: "unavailable",
      reasonCode: t.reasonCode,
      operationName: null,
      accuracyMeters: null,
      ...(t.missingGrid ? { missingGrid: t.missingGrid } : {}),
      isBallpark: false,
      limitation: t.limitation,
      requiresConfirmation: true,
      thresholdMeters,
    };
  }

  // Same resolved canonical CRS or identical resolved PROJ/WKT definition -> no-op.
  const sameCanonical =
    sourceLeg.canonicalId !== null &&
    targetLeg.canonicalId !== null &&
    sourceLeg.canonicalId === targetLeg.canonicalId;
  const sameResolvedDefinition =
    sourceLeg.proj4Input !== null &&
    targetLeg.proj4Input !== null &&
    sourceLeg.proj4Input.trim() === targetLeg.proj4Input.trim();
  if (sameCanonical || sameResolvedDefinition) {
    return {
      sourceCrs,
      ...(sourceCrsLabel ? { sourceCrsLabel } : {}),
      targetCrs,
      ...(targetCrsLabel ? { targetCrsLabel } : {}),
      status: "none",
      reasonCode: "same-crs",
      operationName: null,
      accuracyMeters: 0,
      isBallpark: false,
      limitation: null,
      requiresConfirmation: false,
      thresholdMeters,
    };
  }

  const targetOpName = describeTargetLegOperation(t.operationName);
  const ops = [s.operationName, targetOpName].filter((op): op is string => Boolean(op));
  const operationName = ops.length > 0 ? ops.join(" -> ") : null;

  if (s.status !== "approximate" && t.status !== "approximate") {
    return {
      sourceCrs,
      ...(sourceCrsLabel ? { sourceCrsLabel } : {}),
      targetCrs,
      ...(targetCrsLabel ? { targetCrsLabel } : {}),
      status: s.status === "none" && t.status === "none" ? "none" : "exact",
      reasonCode:
        s.status === "none" && t.status === "none" ? "same-crs" : "exact-wgs84-projection",
      operationName,
      accuracyMeters: 0,
      isBallpark: false,
      limitation: null,
      requiresConfirmation: false,
      thresholdMeters,
    };
  }

  // At least one leg is approximate. Combine known bounds conservatively; if
  // either approximate leg has unknown accuracy, combined accuracy is unknown.
  const sAcc = s.status === "approximate" ? s.accuracyMeters : 0;
  const tAcc = t.status === "approximate" ? t.accuracyMeters : 0;
  const accuracyMeters = sAcc === null || tAcc === null ? null : Number((sAcc + tAcc).toFixed(3));
  const primaryApprox =
    s.status === "approximate" && (t.status !== "approximate" || s.isBallpark || sAcc === null)
      ? s
      : t;
  const missingGrids = [s.missingGrid, t.missingGrid].filter(
    (grid, index, all): grid is string => Boolean(grid) && all.indexOf(grid) === index,
  );
  const missingGrid = missingGrids.length > 0 ? missingGrids.join(", ") : undefined;
  // Never present a forward EPSG authority code as the code for a reversed target leg.
  const operationCode =
    s.status === "approximate" && t.status !== "approximate" ? s.operationCode : undefined;
  const limitations = [s.limitation, t.limitation].filter((text): text is string => Boolean(text));
  const legLimitations: CrsTransformLegLimitation[] = [];
  if (s.status === "approximate" && s.limitation) {
    legLimitations.push({
      reasonCode: s.reasonCode,
      operationName: s.operationName,
      accuracyMeters: s.accuracyMeters,
      ...(s.missingGrid ? { missingGrid: s.missingGrid } : {}),
      limitation: s.limitation,
    });
  }
  if (t.status === "approximate" && t.limitation) {
    legLimitations.push({
      reasonCode: t.reasonCode,
      operationName: targetOpName,
      accuracyMeters: t.accuracyMeters,
      ...(t.missingGrid ? { missingGrid: t.missingGrid } : {}),
      limitation: t.limitation,
    });
  }
  const isBallpark = s.isBallpark || t.isBallpark;

  return {
    sourceCrs,
    ...(sourceCrsLabel ? { sourceCrsLabel } : {}),
    targetCrs,
    ...(targetCrsLabel ? { targetCrsLabel } : {}),
    status: "approximate",
    reasonCode: primaryApprox.reasonCode,
    operationName,
    ...(operationCode ? { operationCode } : {}),
    accuracyMeters,
    ...(missingGrid ? { missingGrid } : {}),
    isBallpark,
    limitation: limitations.length > 0 ? limitations.join(" ") : primaryApprox.limitation,
    ...(legLimitations.length > 0 ? { legLimitations } : {}),
    requiresConfirmation: shouldWarnForCrsTransform("approximate", accuracyMeters, thresholdMeters),
    thresholdMeters,
  };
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
  const trimmedSource = (sourceCrs ?? "").trim();
  const targetCrs = (options.targetCrs ?? "EPSG:4326").trim() || "EPSG:4326";
  const targetCrsLabel = options.targetCrsLabel ?? labelFor(targetCrs, options.resolveLabel);
  const thresholdMeters =
    options.thresholdMeters === undefined
      ? DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS
      : options.thresholdMeters;

  // Default fast path: target is WGS 84 (EPSG:4326 / CRS84 / versioned URN).
  if (isWgs84String(targetCrs)) {
    const leg = await evaluateLegToWgs84(trimmedSource, {
      targetCrs,
      targetCrsLabel,
      thresholdMeters,
      resolveLabel: options.resolveLabel,
      extentInOperationArea: options.extentInOperationArea,
    });
    return leg.evaluation;
  }

  // Non-WGS84 target CRS: evaluate both source -> WGS84 and target -> WGS84 legs.
  const [sourceLeg, targetLeg] = await Promise.all([
    evaluateLegToWgs84(trimmedSource, {
      targetCrs: "EPSG:4326",
      targetCrsLabel: labelFor("EPSG:4326", options.resolveLabel),
      thresholdMeters,
      resolveLabel: options.resolveLabel,
      extentInOperationArea: options.extentInOperationArea,
    }),
    evaluateLegToWgs84(targetCrs, {
      targetCrs: "EPSG:4326",
      targetCrsLabel: labelFor("EPSG:4326", options.resolveLabel),
      thresholdMeters,
      resolveLabel: options.resolveLabel,
    }),
  ]);

  if (options.targetCrsLabel) {
    targetLeg.evaluation = { ...targetLeg.evaluation, sourceCrsLabel: options.targetCrsLabel };
  }

  const combined = combineLegs(sourceLeg, targetLeg, thresholdMeters);
  if (
    combined.status !== "unavailable" &&
    combined.status !== "none" &&
    sourceLeg.proj4Input &&
    targetLeg.proj4Input
  ) {
    const { default: proj4 } = await import("proj4");
    try {
      const converter = proj4(sourceLeg.proj4Input, targetLeg.proj4Input);
      // Both legs already passed parameter and in-domain WGS84 validation; also
      // verify invalid-parameter guards on the direct pair and avoid rejecting
      // valid projections merely because [0, 0] is outside one projection's domain.
      if (
        hasInvalidProjectionParams(sourceLeg.proj4Input) ||
        hasInvalidProjectionParams(targetLeg.proj4Input)
      ) {
        throw new Error("Invalid projection parameters");
      }
      void converter;
    } catch {
      return {
        ...combined,
        status: "unavailable",
        reasonCode: "projection-unsupported",
        operationName: null,
        accuracyMeters: null,
        isBallpark: false,
        limitation: "Transformation between the selected source and target CRS is not supported.",
        requiresConfirmation: true,
      };
    }
  }
  return combined;
}

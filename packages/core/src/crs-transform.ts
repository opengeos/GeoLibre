/**
 * CRS transformation quality assessment and operation metadata (issue #4169).
 *
 * Pure domain types, accuracy threshold preferences, and deterministic
 * classification of PROJ/WKT transformations to WGS 84 (`EPSG:4326`) or a
 * target CRS. Kept worker-safe and free of DOM/MapLibre dependencies so it can
 * be shared by `@geolibre/map`, the desktop shell, layer metadata dialogs, and
 * project serialization.
 */

import { datumShiftInfoFor, datumShiftInfoForWkt, type DatumShiftInfo } from "./datum-shift";
import type { MapPreferences } from "./types/view";

/** Default accuracy threshold in metres above which approximate CRS transforms warn. */
export const DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS = 1;

/** Standard preset thresholds (in metres) offered in Settings -> Map. */
export const CRS_TRANSFORM_THRESHOLD_PRESETS = [0, 0.5, 1, 2, 5, 10] as const;

/** Overall quality classification for a required CRS transformation. */
export type CrsTransformStatus = "none" | "exact" | "approximate" | "unavailable";

/** Structured reason code explaining the chosen operation or limitation. */
export type CrsTransformReasonCode =
  | "same-crs"
  | "exact-wgs84-projection"
  | "geocentric-null-shift"
  | "grid-unavailable-helmert-fallback"
  | "helmert-7param"
  | "helmert-3param"
  | "ballpark-no-datum-shift"
  | "missing-grid-ballpark"
  | "grid-required-unavailable"
  | "crs-not-found"
  | "projection-unsupported"
  | "invalid-crs-definition"
  | "planetary-body-mismatch";

/** Recorded user/system decision for how the layer was placed. */
export type CrsTransformDecision = "automatic" | "continued-approximate" | "continued-unavailable";

/** Result of evaluating a CRS transformation against the selected accuracy threshold. */
export interface CrsTransformEvaluation {
  /** Canonical or raw source CRS identifier (e.g. `"EPSG:27700"` or WKT CRS name). */
  sourceCrs: string;
  /** Optional human-readable source CRS label when known. */
  sourceCrsLabel?: string;
  /** Target CRS identifier (typically `"EPSG:4326"`). */
  targetCrs: string;
  /** Optional human-readable target CRS label when known. */
  targetCrsLabel?: string;
  /** Quality classification of the transformation. */
  status: CrsTransformStatus;
  /** Structured reason explaining the selected operation or limitation. */
  reasonCode: CrsTransformReasonCode;
  /** Selected transformation operation name, or null when unavailable. */
  operationName: string | null;
  /** Optional EPSG/authority operation code (e.g. `"EPSG:1314"`). */
  operationCode?: string;
  /** Known accuracy in metres (`0` = exact), or null when unknown/unavailable. */
  accuracyMeters: number | null;
  /** Higher-accuracy grid unavailable in this runtime (e.g. `"OSTN15"`), when known. */
  missingGrid?: string;
  /** True when a non-WGS84 datum lacks datum shift parameters (ballpark transform). */
  isBallpark: boolean;
  /** Human-readable English summary of the limitation, or null when exact/none. */
  limitation: string | null;
  /** True when the user should be prompted before placing data. */
  requiresConfirmation: boolean;
  /** Effective threshold in metres used for this decision (`null` = approximate warnings off). */
  thresholdMeters: number | null;
}

/**
 * Operation details persisted in `layer.metadata.crsTransform` so the user's
 * choice and transformation limitations remain visible in Layer Metadata and
 * saved projects.
 */
export interface CrsTransformMetadataRecord {
  sourceCrs: string;
  sourceCrsLabel?: string;
  targetCrs: string;
  targetCrsLabel?: string;
  status: Exclude<CrsTransformStatus, "none">;
  reasonCode: CrsTransformReasonCode;
  operationName: string | null;
  operationCode?: string;
  accuracyMeters: number | null;
  missingGrid?: string;
  isBallpark: boolean;
  limitation: string | null;
  thresholdMeters: number | null;
  decision: CrsTransformDecision;
  userApprovedApproximation: boolean;
  recordedAt: string;
}

/** Inputs to the pure {@link analyzeProj4Transform} classifier. */
export interface AnalyzeProj4TransformInput {
  /** Canonical or display source CRS identifier. */
  sourceCrs: string;
  /** Optional display label for the source CRS. */
  sourceCrsLabel?: string;
  /** Target CRS identifier; defaults to `"EPSG:4326"`. */
  targetCrs?: string;
  /** Optional display label for the target CRS. */
  targetCrsLabel?: string;
  /** Resolved proj4 definition string, when resolution succeeded. */
  proj4Definition?: string | null;
  /** Numeric EPSG code of the source CRS, when known. */
  epsgCode?: number | null;
  /** Raw WKT string (e.g. shapefile `.prj`), when the source CRS was WKT. */
  wkt?: string | null;
  /** Failure classification when resolution could not produce a working converter. */
  resolutionError?:
    | "crs-not-found"
    | "projection-unsupported"
    | "invalid-crs-definition"
    | "grid-required-unavailable"
    | "planetary-body-mismatch";
  /** Missing grid name associated with a resolution error, if any. */
  missingGrid?: string;
  /** Effective threshold in metres (`null` disables warnings for approximate transforms). */
  thresholdMeters?: number | null;
}

const VALID_STATUSES: ReadonlySet<string> = new Set(["exact", "approximate", "unavailable"]);
const VALID_DECISIONS: ReadonlySet<string> = new Set([
  "automatic",
  "continued-approximate",
  "continued-unavailable",
]);
const VALID_REASON_CODES: ReadonlySet<string> = new Set([
  "same-crs",
  "exact-wgs84-projection",
  "geocentric-null-shift",
  "grid-unavailable-helmert-fallback",
  "helmert-7param",
  "helmert-3param",
  "ballpark-no-datum-shift",
  "missing-grid-ballpark",
  "grid-required-unavailable",
  "crs-not-found",
  "projection-unsupported",
  "invalid-crs-definition",
  "planetary-body-mismatch",
]);

/**
 * Normalize a persisted or user-entered CRS transform accuracy threshold.
 *
 * - `null` explicitly disables warnings for approximate transforms.
 * - A finite non-negative number sets the threshold in metres (`0` = exact only).
 * - Anything else returns `undefined`, meaning use the default threshold.
 */
export function normalizeCrsTransformAccuracyThreshold(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

/**
 * Resolve the effective CRS transform accuracy threshold in metres from map
 * preferences (`undefined` falls back to {@link DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS};
 * `null` keeps approximate warnings disabled).
 */
export function effectiveCrsTransformAccuracyThreshold(
  map: Pick<MapPreferences, "crsTransformAccuracyThresholdMeters"> | undefined,
): number | null {
  const normalized = normalizeCrsTransformAccuracyThreshold(
    map?.crsTransformAccuracyThresholdMeters,
  );
  return normalized === undefined ? DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS : normalized;
}

/**
 * Determine whether a transformation requires a confirmation warning under the
 * selected accuracy threshold.
 *
 * Unavailable transformations always warn. Approximate transformations warn
 * when approximate warnings are enabled (`thresholdMeters !== null`) and either
 * the accuracy is unknown/ballpark (`accuracyMeters === null`) or exceeds the
 * selected threshold (`accuracyMeters > thresholdMeters`).
 */
export function shouldWarnForCrsTransform(
  status: CrsTransformStatus,
  accuracyMeters: number | null,
  thresholdMeters: number | null,
): boolean {
  if (status === "unavailable") return true;
  if (status !== "approximate") return false;
  if (thresholdMeters === null) return false;
  if (accuracyMeters === null) return true;
  return accuracyMeters > thresholdMeters;
}

function isWgs84Canonical(crs: string): boolean {
  const compact = crs.replace(/\s+/g, "").toUpperCase();
  return (
    compact === "EPSG:4326" ||
    compact === "CRS84" ||
    compact === "OGC:CRS84" ||
    compact.endsWith(":EPSG::4326") ||
    compact.endsWith(":CRS84")
  );
}

function parseParamValue(definition: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)\\+${name}=([^\\s]+)`, "i").exec(definition);
  return match ? match[1] : null;
}

function parseNumericParam(definition: string, name: string): number | null {
  const raw = parseParamValue(definition, name);
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function parseTowgs84Values(raw: string): number[] | null {
  const parts = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isFinite(value));
  return parts.length >= 3 ? parts : null;
}

function isWgs84Ellipsoid(definition: string): boolean {
  const datum = parseParamValue(definition, "datum")?.toLowerCase();
  if (datum === "wgs84") return true;
  if (datum && datum !== "wgs84") return false;
  const ellps = parseParamValue(definition, "ellps")?.toLowerCase();
  if (ellps === "wgs84") return true;
  // An explicit non-WGS84 ellipsoid (such as GRS80, whose semi-minor axis
  // differs from WGS84 by only 0.1 mm) must not fall through to the numeric check.
  if (ellps && ellps !== "wgs84") return false;
  const a = parseNumericParam(definition, "a");
  const b = parseNumericParam(definition, "b");
  const rf = parseNumericParam(definition, "rf");
  if (a !== null && Math.abs(a - 6378137) < 0.01) {
    // WGS 84 ellipsoid (b=6356752.314245) or Web Mercator sphere (b=6378137).
    if (b !== null && (Math.abs(b - 6356752.314245) < 0.00005 || Math.abs(b - 6378137) < 0.01)) {
      return true;
    }
    if (rf !== null && Math.abs(rf - 298.257223563) < 0.0000005) {
      return true;
    }
  }
  return false;
}

function isGrs80EllipsoidOrGeocentric(definition: string): boolean {
  const datum = parseParamValue(definition, "datum")?.toLowerCase();
  if (datum === "nad83" || datum === "etrs89" || datum === "gda94" || datum === "gda2020") {
    return true;
  }
  const ellps = parseParamValue(definition, "ellps")?.toLowerCase();
  if (ellps === "grs80") return true;
  const a = parseNumericParam(definition, "a");
  const b = parseNumericParam(definition, "b");
  const rf = parseNumericParam(definition, "rf");
  if (a !== null && Math.abs(a - 6378137) < 0.01) {
    if (b !== null && Math.abs(b - 6356752.31414) < 0.01) return true;
    if (rf !== null && Math.abs(rf - 298.257222101) < 0.0005) return true;
  }
  return false;
}

function isWgs84Wkt(wkt: string): boolean {
  const datum = /\bDATUM\s*\[\s*"([^"]*)"/i.exec(wkt)?.[1] ?? "";
  return /wgs[_ ]?1?9?84/i.test(datum);
}

function isGeocentricGrs80Wkt(wkt: string): boolean {
  const datum = /\bDATUM\s*\[\s*"([^"]*)"/i.exec(wkt)?.[1] ?? "";
  if (
    /nad[_ ]?83|north_american_datum_1983|etrs[_ ]?1?9?89|european_terrestrial_reference_system_1989|rgf[_ ]?93|gda[_ ]?94|gda[_ ]?2020|sirgas|jgd[_ ]?20\d\d|nzgd[_ ]?2000|cgcs[_ ]?2000|itrf|magna/i.test(
      datum,
    )
  ) {
    return true;
  }
  const spheroid = /\bSPHEROID\s*\[\s*"([^"]*)"/i.exec(wkt)?.[1] ?? "";
  return /grs[_ ]?1?9?80/i.test(spheroid);
}

function extractWktTowgs84(wkt: string): number[] | null {
  const match = /\bTOWGS84\s*\[\s*([^\]]+)\]/i.exec(wkt);
  return match ? parseTowgs84Values(match[1]) : null;
}

function classifyTowgs84Params(
  values: number[],
  wgs84Ellipsoid: boolean,
  grs80Ellipsoid: boolean,
): {
  status: CrsTransformStatus;
  reasonCode: CrsTransformReasonCode;
  operationName: string;
  accuracyMeters: number | null;
  isBallpark: boolean;
  limitation: string | null;
} {
  const allZero = values.every((v) => Math.abs(v) < 1e-12);
  if (allZero) {
    if (wgs84Ellipsoid) {
      return {
        status: "exact",
        reasonCode: "exact-wgs84-projection",
        operationName: "Inverse map projection on WGS 84",
        accuracyMeters: 0,
        isBallpark: false,
        limitation: null,
      };
    }
    if (grs80Ellipsoid) {
      return {
        status: "approximate",
        reasonCode: "geocentric-null-shift",
        operationName: "Geocentric datum equivalence (GRS80 to WGS 84)",
        accuracyMeters: 1,
        isBallpark: false,
        limitation:
          "Uses a null datum shift between a GRS80-based geocentric datum and WGS 84 (approximately 1 m accuracy).",
      };
    }
    return {
      status: "approximate",
      reasonCode: "ballpark-no-datum-shift",
      operationName: "Ballpark ellipsoid-only transformation (zero datum shift)",
      accuracyMeters: null,
      isBallpark: true,
      limitation:
        "No non-zero datum shift parameters are available for this ellipsoid; coordinates may be displaced by tens to hundreds of metres.",
    };
  }

  const hasRotationOrScale =
    values.length >= 7 && values.slice(3, 7).some((v) => Math.abs(v) > 1e-12);
  if (hasRotationOrScale) {
    return {
      status: "approximate",
      reasonCode: "helmert-7param",
      operationName: "7-parameter Helmert datum transformation",
      accuracyMeters: 2,
      isBallpark: false,
      limitation:
        "Uses a 7-parameter Helmert approximation (~2 m typical accuracy) instead of a local datum shift grid.",
    };
  }

  return {
    status: "approximate",
    reasonCode: "helmert-3param",
    operationName: "3-parameter geocentric translation",
    accuracyMeters: 10,
    isBallpark: false,
    limitation:
      "Uses a 3-parameter geocentric translation (~10 m typical accuracy) instead of a higher-accuracy datum shift grid.",
  };
}

function buildFromShiftInfo(
  shift: DatumShiftInfo,
  base: {
    sourceCrs: string;
    sourceCrsLabel?: string;
    targetCrs: string;
    targetCrsLabel?: string;
    thresholdMeters: number | null;
  },
): CrsTransformEvaluation {
  const reasonCode: CrsTransformReasonCode = shift.preferredGrid
    ? "grid-unavailable-helmert-fallback"
    : shift.accuracyMeters >= 5
      ? "helmert-3param"
      : "helmert-7param";
  const limitation = shift.preferredGrid
    ? `Grid transformation (${shift.preferredGrid}) is not available in this runtime; using ${shift.operationName} (~${shift.accuracyMeters} m accuracy).`
    : `Uses ${shift.operationName} (~${shift.accuracyMeters} m accuracy).`;
  return {
    sourceCrs: base.sourceCrs,
    ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
    targetCrs: base.targetCrs,
    ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
    status: "approximate",
    reasonCode,
    operationName: shift.operationName,
    ...(shift.operationCode ? { operationCode: shift.operationCode } : {}),
    accuracyMeters: shift.accuracyMeters,
    ...(shift.preferredGrid ? { missingGrid: shift.preferredGrid } : {}),
    isBallpark: false,
    limitation,
    requiresConfirmation: shouldWarnForCrsTransform(
      "approximate",
      shift.accuracyMeters,
      base.thresholdMeters,
    ),
    thresholdMeters: base.thresholdMeters,
  };
}

function unavailableLimitation(
  reason: NonNullable<AnalyzeProj4TransformInput["resolutionError"]>,
  missingGrid?: string,
): string {
  switch (reason) {
    case "crs-not-found":
      return "Coordinate reference system was not found in the bundled CRS tables.";
    case "projection-unsupported":
      return "Projection method is not supported by the in-browser transformation engine.";
    case "grid-required-unavailable":
      return missingGrid
        ? `Required transformation grid (${missingGrid}) is not available in this runtime.`
        : "A required transformation grid is not available in this runtime.";
    case "planetary-body-mismatch":
      return "Source CRS belongs to a different celestial body than the target map CRS.";
    case "invalid-crs-definition":
      return "Coordinate reference system definition could not be parsed.";
  }
}

/**
 * Pure classifier that determines the quality, operation name, known accuracy,
 * limitation, and confirmation requirement of a CRS transformation.
 */
export function analyzeProj4Transform(input: AnalyzeProj4TransformInput): CrsTransformEvaluation {
  const sourceCrs = input.sourceCrs.trim();
  const targetCrs = (input.targetCrs ?? "EPSG:4326").trim() || "EPSG:4326";
  const thresholdMeters =
    input.thresholdMeters === undefined
      ? DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS
      : input.thresholdMeters;
  const base = {
    sourceCrs,
    sourceCrsLabel: input.sourceCrsLabel,
    targetCrs,
    targetCrsLabel: input.targetCrsLabel,
    thresholdMeters,
  };

  if (
    !sourceCrs ||
    sourceCrs.replace(/\s+/g, "").toUpperCase() === targetCrs.replace(/\s+/g, "").toUpperCase() ||
    (isWgs84Canonical(sourceCrs) && isWgs84Canonical(targetCrs))
  ) {
    return {
      sourceCrs: sourceCrs || targetCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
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

  if (input.resolutionError) {
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: "unavailable",
      reasonCode: input.resolutionError,
      operationName: null,
      accuracyMeters: null,
      ...(input.missingGrid ? { missingGrid: input.missingGrid } : {}),
      isBallpark: false,
      limitation: unavailableLimitation(input.resolutionError, input.missingGrid),
      requiresConfirmation: true,
      thresholdMeters,
    };
  }

  // Known national datum shifts added by GeoLibre (whose finer shift grids are
  // not bundled in the browser runtime).
  const shiftFromEpsg = input.epsgCode != null ? datumShiftInfoFor(input.epsgCode) : null;
  if (shiftFromEpsg) {
    return buildFromShiftInfo(shiftFromEpsg, base);
  }
  const shiftFromWkt = input.wkt ? datumShiftInfoForWkt(input.wkt) : null;
  if (shiftFromWkt) {
    return buildFromShiftInfo(shiftFromWkt, base);
  }

  const def = input.proj4Definition?.trim() ?? "";

  // Check explicit +nadgrids references in PROJ strings.
  const nadgrids = def ? parseParamValue(def, "nadgrids") : null;
  if (nadgrids) {
    const grids = nadgrids
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const nonNullGrids = grids.filter((g) => g !== "@null" && g !== "null");
    if (nonNullGrids.length > 0) {
      const hasOptional = nonNullGrids.some((g) => g.startsWith("@"));
      const gridName = nonNullGrids[0].replace(/^@/, "");
      if (hasOptional) {
        return {
          sourceCrs,
          ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
          targetCrs,
          ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
          status: "approximate",
          reasonCode: "missing-grid-ballpark",
          operationName: "Ballpark fallback (optional grid unavailable)",
          accuracyMeters: null,
          missingGrid: gridName,
          isBallpark: true,
          limitation: `Grid transformation (${gridName}) is not available in this runtime; falling back to an unshifted ballpark transform.`,
          requiresConfirmation: shouldWarnForCrsTransform("approximate", null, thresholdMeters),
          thresholdMeters,
        };
      }
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        status: "unavailable",
        reasonCode: "grid-required-unavailable",
        operationName: null,
        accuracyMeters: null,
        missingGrid: gridName,
        isBallpark: false,
        limitation: unavailableLimitation("grid-required-unavailable", gridName),
        requiresConfirmation: true,
        thresholdMeters,
      };
    }
  }

  // Classify WKT directly when no PROJ definition string was supplied.
  if (!def && input.wkt) {
    const wkt = input.wkt;
    const wktTowgs84 = extractWktTowgs84(wkt);
    const wgs84 = isWgs84Wkt(wkt);
    const grs80 = isGeocentricGrs80Wkt(wkt);
    if (wktTowgs84) {
      const classified = classifyTowgs84Params(wktTowgs84, wgs84, grs80);
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        ...classified,
        requiresConfirmation: shouldWarnForCrsTransform(
          classified.status,
          classified.accuracyMeters,
          thresholdMeters,
        ),
        thresholdMeters,
      };
    }
    if (wgs84) {
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        status: "exact",
        reasonCode: "exact-wgs84-projection",
        operationName: "Inverse map projection on WGS 84",
        accuracyMeters: 0,
        isBallpark: false,
        limitation: null,
        requiresConfirmation: false,
        thresholdMeters,
      };
    }
    if (grs80) {
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        status: "approximate",
        reasonCode: "geocentric-null-shift",
        operationName: "Geocentric datum equivalence (GRS80 to WGS 84)",
        accuracyMeters: 1,
        isBallpark: false,
        limitation:
          "Uses a null datum shift between a GRS80-based geocentric datum and WGS 84 (approximately 1 m accuracy).",
        requiresConfirmation: shouldWarnForCrsTransform("approximate", 1, thresholdMeters),
        thresholdMeters,
      };
    }
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: "approximate",
      reasonCode: "ballpark-no-datum-shift",
      operationName: "Ballpark ellipsoid-only transformation (no datum shift)",
      accuracyMeters: null,
      isBallpark: true,
      limitation:
        "No datum shift parameters or grid are available for this datum; placement may be displaced by tens to hundreds of metres.",
      requiresConfirmation: shouldWarnForCrsTransform("approximate", null, thresholdMeters),
      thresholdMeters,
    };
  }

  // Built-in Web Mercator shortcut.
  if (
    def === "EPSG:3857" ||
    input.epsgCode === 3857 ||
    input.epsgCode === 900913 ||
    input.epsgCode === 102100
  ) {
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: "exact",
      reasonCode: "exact-wgs84-projection",
      operationName: "Inverse Pseudo-Mercator on WGS 84",
      accuracyMeters: 0,
      isBallpark: false,
      limitation: null,
      requiresConfirmation: false,
      thresholdMeters,
    };
  }

  if (def === "EPSG:4326") {
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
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

  const wgs84Ellipsoid = isWgs84Ellipsoid(def);
  const grs80Ellipsoid = isGrs80EllipsoidOrGeocentric(def);
  const rawTowgs84 = parseParamValue(def, "towgs84");
  if (rawTowgs84) {
    const values = parseTowgs84Values(rawTowgs84);
    if (values) {
      const classified = classifyTowgs84Params(values, wgs84Ellipsoid, grs80Ellipsoid);
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        ...classified,
        requiresConfirmation: shouldWarnForCrsTransform(
          classified.status,
          classified.accuracyMeters,
          thresholdMeters,
        ),
        thresholdMeters,
      };
    }
  }

  if (wgs84Ellipsoid) {
    const isLongLat = /\+proj=longlat\b/i.test(def);
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: isLongLat ? "none" : "exact",
      reasonCode: isLongLat ? "same-crs" : "exact-wgs84-projection",
      operationName: isLongLat ? null : "Inverse map projection on WGS 84",
      accuracyMeters: 0,
      isBallpark: false,
      limitation: null,
      requiresConfirmation: false,
      thresholdMeters,
    };
  }

  if (grs80Ellipsoid) {
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: "approximate",
      reasonCode: "geocentric-null-shift",
      operationName: "Geocentric datum equivalence (GRS80 to WGS 84)",
      accuracyMeters: 1,
      isBallpark: false,
      limitation:
        "Uses a null datum shift between a GRS80-based geocentric datum and WGS 84 (approximately 1 m accuracy).",
      requiresConfirmation: shouldWarnForCrsTransform("approximate", 1, thresholdMeters),
      thresholdMeters,
    };
  }

  // Non-WGS84/non-GRS80 ellipsoid with no datum shift parameters -> ballpark.
  return {
    sourceCrs,
    ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
    targetCrs,
    ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
    status: "approximate",
    reasonCode: "ballpark-no-datum-shift",
    operationName: "Ballpark ellipsoid-only transformation (no datum shift)",
    accuracyMeters: null,
    isBallpark: true,
    limitation:
      "No datum shift parameters or grid are available for this datum; placement may be displaced by tens to hundreds of metres.",
    requiresConfirmation: shouldWarnForCrsTransform("approximate", null, thresholdMeters),
    thresholdMeters,
  };
}

/**
 * Build a persistable layer metadata record from a transform evaluation and the
 * user/system decision. Returns `null` when no transformation occurred
 * (`status === "none"`).
 */
export function buildCrsTransformRecord(
  evaluation: CrsTransformEvaluation,
  decision: CrsTransformDecision,
  recordedAt: string = new Date().toISOString(),
): CrsTransformMetadataRecord | null {
  if (evaluation.status === "none") return null;
  return {
    sourceCrs: evaluation.sourceCrs,
    ...(evaluation.sourceCrsLabel ? { sourceCrsLabel: evaluation.sourceCrsLabel } : {}),
    targetCrs: evaluation.targetCrs,
    ...(evaluation.targetCrsLabel ? { targetCrsLabel: evaluation.targetCrsLabel } : {}),
    status: evaluation.status,
    reasonCode: evaluation.reasonCode,
    operationName: evaluation.operationName,
    ...(evaluation.operationCode ? { operationCode: evaluation.operationCode } : {}),
    accuracyMeters: evaluation.accuracyMeters,
    ...(evaluation.missingGrid ? { missingGrid: evaluation.missingGrid } : {}),
    isBallpark: evaluation.isBallpark,
    limitation: evaluation.limitation,
    thresholdMeters: evaluation.thresholdMeters,
    decision,
    userApprovedApproximation:
      decision === "continued-approximate" || decision === "continued-unavailable",
    recordedAt,
  };
}

/**
 * Safely parse a persisted {@link CrsTransformMetadataRecord} from a layer's
 * `metadata` bag, returning `null` when absent or malformed.
 */
export function parseCrsTransformMetadata(
  metadata: Record<string, unknown> | undefined,
): CrsTransformMetadataRecord | null {
  const raw = metadata?.crsTransform;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const sourceCrs = typeof candidate.sourceCrs === "string" ? candidate.sourceCrs.trim() : "";
  const targetCrs = typeof candidate.targetCrs === "string" ? candidate.targetCrs.trim() : "";
  if (!sourceCrs || !targetCrs) return null;
  if (typeof candidate.status !== "string" || !VALID_STATUSES.has(candidate.status)) return null;
  if (typeof candidate.decision !== "string" || !VALID_DECISIONS.has(candidate.decision)) {
    return null;
  }
  const reasonCode =
    typeof candidate.reasonCode === "string" && VALID_REASON_CODES.has(candidate.reasonCode)
      ? (candidate.reasonCode as CrsTransformReasonCode)
      : "ballpark-no-datum-shift";
  const accuracyMeters =
    typeof candidate.accuracyMeters === "number" &&
    Number.isFinite(candidate.accuracyMeters) &&
    candidate.accuracyMeters >= 0
      ? candidate.accuracyMeters
      : null;
  const thresholdMeters =
    candidate.thresholdMeters === null
      ? null
      : typeof candidate.thresholdMeters === "number" &&
          Number.isFinite(candidate.thresholdMeters) &&
          candidate.thresholdMeters >= 0
        ? candidate.thresholdMeters
        : null;
  return {
    sourceCrs,
    ...(typeof candidate.sourceCrsLabel === "string" && candidate.sourceCrsLabel.trim()
      ? { sourceCrsLabel: candidate.sourceCrsLabel.trim() }
      : {}),
    targetCrs,
    ...(typeof candidate.targetCrsLabel === "string" && candidate.targetCrsLabel.trim()
      ? { targetCrsLabel: candidate.targetCrsLabel.trim() }
      : {}),
    status: candidate.status as CrsTransformMetadataRecord["status"],
    reasonCode,
    operationName:
      typeof candidate.operationName === "string" && candidate.operationName.trim()
        ? candidate.operationName.trim()
        : null,
    ...(typeof candidate.operationCode === "string" && candidate.operationCode.trim()
      ? { operationCode: candidate.operationCode.trim() }
      : {}),
    accuracyMeters,
    ...(typeof candidate.missingGrid === "string" && candidate.missingGrid.trim()
      ? { missingGrid: candidate.missingGrid.trim() }
      : {}),
    isBallpark: candidate.isBallpark === true,
    limitation:
      typeof candidate.limitation === "string" && candidate.limitation.trim()
        ? candidate.limitation.trim()
        : null,
    thresholdMeters,
    decision: candidate.decision as CrsTransformDecision,
    userApprovedApproximation: candidate.userApprovedApproximation === true,
    recordedAt: typeof candidate.recordedAt === "string" ? candidate.recordedAt : "",
  };
}

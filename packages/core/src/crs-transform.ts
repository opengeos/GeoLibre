/**
 * CRS transformation quality assessment and operation metadata (issue #4169).
 *
 * Pure domain types, accuracy threshold preferences, and deterministic
 * classification of PROJ/WKT transformations to WGS 84 (`EPSG:4326`) or a
 * target CRS. Kept worker-safe and free of DOM/MapLibre dependencies so it can
 * be shared by `@geolibre/map`, the desktop shell, layer metadata dialogs, and
 * project serialization.
 */

import {
  datumShiftInfoFor,
  datumShiftInfoForWkt,
  extractWktFirstQuotedString,
  extractWktNodeContent,
  skipWktQuotedString,
  type DatumShiftInfo,
} from "./datum-shift";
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

/** Per-leg limitation details preserved for multi-leg transforms so formatters can localize every leg. */
export interface CrsTransformLegLimitation {
  reasonCode: CrsTransformReasonCode;
  operationName: string | null;
  accuracyMeters: number | null;
  missingGrid?: string;
  limitation: string | null;
}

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
  /** Per-leg limitation metadata when a multi-leg transform has limitations on more than one leg. */
  legLimitations?: CrsTransformLegLimitation[];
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
  /** Per-leg limitation metadata when a multi-leg transform has limitations on more than one leg. */
  legLimitations?: CrsTransformLegLimitation[];
  /** Threshold in metres (`null` = warnings off; `undefined` = unknown/missing in persisted metadata). */
  thresholdMeters?: number | null;
  decision: CrsTransformDecision;
  userApprovedApproximation: boolean;
  recordedAt: string;
}

/** Result of evaluating an ordered PROJ `+nadgrids=` grid list. */
export type NadgridsEvaluation =
  | { kind: "required-null-shift" }
  | { kind: "optional-null-shift" }
  | { kind: "ballpark-fallback"; missingGrid: string }
  | { kind: "unavailable"; missingGrid: string }
  | { kind: "invalid" };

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
  /** True when the data extent has been verified inside the bundled operation's area of use. */
  extentInOperationArea?: boolean;
}

interface KnownNullShiftOperation {
  operationName: string;
  operationCode: string;
  accuracyMeters: number;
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

const ETRS89_NULL_SHIFT: KnownNullShiftOperation = {
  operationName: "ETRS89 to WGS 84 (1) (null datum shift)",
  operationCode: "EPSG:1149",
  accuracyMeters: 1,
};

const RGF93_NULL_SHIFT: KnownNullShiftOperation = {
  operationName: "RGF93 to WGS 84 (1) (null datum shift)",
  operationCode: "EPSG:1671",
  accuracyMeters: 1,
};

const GDA2020_NULL_SHIFT: KnownNullShiftOperation = {
  operationName: "GDA2020 to WGS 84 (2) (null datum shift)",
  operationCode: "EPSG:8450",
  accuracyMeters: 3,
};

const NAD83_NULL_SHIFT: KnownNullShiftOperation = {
  operationName: "NAD83 to WGS 84 (1) (null datum shift)",
  operationCode: "EPSG:1188",
  accuracyMeters: 4,
};

/** Known EPSG shifts emitted directly by `geotiff-geokeys-to-proj4` tables. */
const TABLE_SHIFT_ED50: DatumShiftInfo = {
  datum: "ED50",
  method: "helmert-3",
  operationName: "ED50 to WGS 84 (1) (3-parameter geocentric translation)",
  operationCode: "EPSG:1133",
  accuracyMeters: 10,
  towgs84: "-87,-98,-121",
};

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

/**
 * Evaluate an ordered PROJ `+nadgrids=` grid list against the browser runtime
 * (where external shift grid files are not bundled).
 *
 * - Entries are NOT trimmed because Proj4 splits on `,` literally (so
 *   `@missing, null` looks for a literal `" null"` grid and fails).
 * - Leading literal `null` produces `required-null-shift` (in Proj4, `+nadgrids=null`
 *   sets `PJD_NODATUM` and overrides `+towgs84`).
 * - Leading `@null` produces `optional-null-shift` (in Proj4, `@null` still lets
 *   `+towgs84` apply when present).
 * - One or more optional `@<grid>` entries followed by `null` or `@null` skip
 *   the missing grid and fall back to a ballpark null shift.
 * - Any required grid (no `@` prefix) before a `null` fallback, or optional
 *   `@<grid>` entries with no `null` fallback at all, cannot execute in Proj4
 *   (which either throws or yields `[NaN, NaN]`) and are classified unavailable.
 */
export function evaluateNadgridsList(nadgridsRaw: string): NadgridsEvaluation | null {
  if (nadgridsRaw === "") return null;
  const entries = nadgridsRaw.split(",");

  let firstSkippedOptional: string | null = null;
  for (const entry of entries) {
    if (entry === "") {
      return { kind: "invalid" };
    }
    if (entry === "null") {
      return firstSkippedOptional
        ? { kind: "ballpark-fallback", missingGrid: firstSkippedOptional }
        : { kind: "required-null-shift" };
    }
    if (entry === "@null") {
      return firstSkippedOptional
        ? { kind: "ballpark-fallback", missingGrid: firstSkippedOptional }
        : { kind: "optional-null-shift" };
    }
    if (entry.startsWith("@")) {
      const name = entry.slice(1);
      if (!name) return { kind: "invalid" };
      if (!firstSkippedOptional) firstSkippedOptional = name;
      continue;
    }
    return { kind: "unavailable", missingGrid: entry };
  }

  return {
    kind: "unavailable",
    missingGrid: firstSkippedOptional ?? entries[0],
  };
}

/**
 * Canonical WGS 84 geographic CRS check shared by dispatch and identity rules
 * (handles `EPSG:4326`, `WGS84`, `CRS84`, `CRS:84`, `OGC:CRS84`, and versioned
 * or unversioned OGC URNs such as `urn:ogc:def:crs:EPSG:9.9:4326`).
 */
export function isWgs84Canonical(crs: string): boolean {
  const compact = crs.replace(/\s+/g, "").toUpperCase();
  return (
    compact === "EPSG:4326" ||
    compact === "WGS84" ||
    compact === "CRS84" ||
    compact === "CRS:84" ||
    compact === "OGC:CRS84" ||
    compact === "OGC:1.3:CRS84" ||
    /^URN:OGC:DEF:CRS:EPSG:[^:]*:4326$/.test(compact) ||
    /^URN:OGC:DEF:CRS:OGC:[^:]*:CRS84$/.test(compact)
  );
}

/**
 * Parse a PROJ.4 definition string in a single linear pass into a lowercase
 * parameter map matching Proj4's parameter boundaries (including adjacent
 * `+key=val+next=...` tokens and spaces inside values before the next `+<key>`
 * token, while leaving signed numeric signs like `+1` or `1e+5` intact) and
 * last-wins precedence for duplicate keys.
 *
 * Present-but-empty assignments (e.g. `+towgs84=`) map to `""`, distinguishing
 * them from absent parameters (`!map.has(key)`).
 */
export function parseProjParams(definition: string): Map<string, string> {
  const params = new Map<string, string>();
  const len = definition.length;
  const isKeyStart = (ch: string | undefined): boolean =>
    ch !== undefined && ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_");
  const isKeyChar = (ch: string | undefined): boolean =>
    isKeyStart(ch) || (ch !== undefined && ch >= "0" && ch <= "9");

  let i = 0;
  while (i < len) {
    if (definition[i] !== "+" || !isKeyStart(definition[i + 1])) {
      i += 1;
      continue;
    }
    const keyStart = i + 1;
    let j = keyStart + 1;
    while (j < len && isKeyChar(definition[j])) j += 1;
    const key = definition.slice(keyStart, j).toLowerCase();
    if (definition[j] === "=") {
      const valStart = j + 1;
      let k = valStart;
      while (k < len && !(definition[k] === "+" && isKeyStart(definition[k + 1]))) {
        k += 1;
      }
      params.set(key, definition.slice(valStart, k).trim());
      i = k;
    } else {
      params.set(key, "");
      i = j;
    }
  }
  return params;
}

function parseParamValue(definition: string, name: string): string | null {
  const params = parseProjParams(definition);
  const key = name.toLowerCase();
  return params.has(key) ? (params.get(key) ?? "") : null;
}

function parseNumericParam(definition: string, name: string): number | null {
  const raw = parseParamValue(definition, name);
  if (raw === null || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

type ParsedTowgs84 = { ok: true; values: number[] } | { ok: false };

const STRICT_PROJ_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseTowgs84Values(raw: string): ParsedTowgs84 {
  const rawParts = raw.split(",");
  if (rawParts.length !== 3 && rawParts.length !== 7) return { ok: false };
  const values: number[] = [];
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed || !STRICT_PROJ_DECIMAL_RE.test(trimmed)) return { ok: false };
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { ok: false };
    values.push(num);
  }
  return { ok: true, values };
}

function normalizeTo7Params(values: number[]): number[] {
  const out = [0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < Math.min(values.length, 7); i += 1) {
    out[i] = values[i];
  }
  return out;
}

function towgs84ParamsMatch(actual: number[], expectedStr: string): boolean {
  const parsedExpected = parseTowgs84Values(expectedStr);
  if (!parsedExpected.ok) return false;
  const a = normalizeTo7Params(actual);
  const b = normalizeTo7Params(parsedExpected.values);
  return a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
}

function extractWktPrimemLongitude(wkt: string): number | null {
  const content = extractWktNodeContent(wkt, "PRIMEM");
  if (!content) return null;
  let i = 0;
  while (i < content.length && /\s/.test(content[i])) i += 1;
  if (content[i] === '"') {
    i = skipWktQuotedString(content, i);
  }
  const comma = content.indexOf(",", i);
  if (comma === -1) return null;
  let end = content.indexOf(",", comma + 1);
  if (end === -1) end = content.length;
  const value = Number(content.slice(comma + 1, end).trim());
  return Number.isFinite(value) ? value : null;
}

function hasNonGreenwichPrimeMeridian(definition: string, wkt?: string | null): boolean {
  if (definition) {
    const params = parseProjParams(definition);
    const pm = params.get("pm");
    if (pm !== undefined && pm !== "") {
      const lower = pm.toLowerCase();
      if (lower !== "greenwich") {
        const numeric = Number(pm);
        if (!Number.isFinite(numeric) || Math.abs(numeric) > 1e-12) return true;
      }
    }
    const fromGreenwich = params.get("from_greenwich");
    if (fromGreenwich !== undefined && fromGreenwich !== "") {
      const numeric = Number(fromGreenwich);
      if (!Number.isFinite(numeric) || Math.abs(numeric) > 1e-12) return true;
    }
  }
  if (wkt) {
    const value = extractWktPrimemLongitude(wkt);
    if (value !== null && Math.abs(value) > 1e-12) return true;
  }
  return false;
}

function isWgs84Ellipsoid(definition: string): boolean {
  const a = parseNumericParam(definition, "a");
  const b = parseNumericParam(definition, "b");
  const rf = parseNumericParam(definition, "rf");
  const proj = parseParamValue(definition, "proj")?.toLowerCase();
  const nadgrids = parseParamValue(definition, "nadgrids");
  const isWebMercatorSphere =
    proj === "merc" &&
    a !== null &&
    Math.abs(a - 6378137) < 0.01 &&
    b !== null &&
    Math.abs(b - 6378137) < 0.01 &&
    nadgrids !== null &&
    evaluateNadgridsList(nadgrids)?.kind === "optional-null-shift";
  if (isWebMercatorSphere) {
    return true;
  }

  // Explicit ellipsoid dimensions override named ellipsoid/datum labels in Proj4,
  // so conflicting +a / +b / +rf must prevent classifying a definition as WGS 84.
  if (a !== null && Math.abs(a - 6378137) >= 0.01) return false;
  if (b !== null && Math.abs(b - 6356752.314245) >= 0.00005) return false;
  if (rf !== null && Math.abs(rf - 298.257223563) >= 0.0000005) return false;

  const datum = parseParamValue(definition, "datum")?.toLowerCase();
  if (datum === "wgs84") return true;
  if (datum && datum !== "wgs84") return false;
  const ellps = parseParamValue(definition, "ellps")?.toLowerCase();
  if (ellps === "wgs84") return true;
  // An explicit non-WGS84 ellipsoid (such as GRS80, whose semi-minor axis
  // differs from WGS84 by only 0.1 mm) must not fall through to the numeric check.
  if (ellps && ellps !== "wgs84") return false;
  if (a !== null && Math.abs(a - 6378137) < 0.01) {
    if (b !== null && Math.abs(b - 6356752.314245) < 0.00005) {
      return true;
    }
    if (rf !== null && Math.abs(rf - 298.257223563) < 0.0000005) {
      return true;
    }
  }
  return false;
}

function knownGeocentricNullShift(
  epsgCode: number | null | undefined,
  definition: string,
  wkt?: string | null,
): KnownNullShiftOperation | null {
  // Only infer null-shift accuracy from an EPSG code when no explicit WKT was
  // supplied; an explicit WKT with root AUTHORITY["EPSG","4258"] may still
  // declare a custom non-ETRS89 datum and must be classified from its DATUM node.
  if (!wkt && epsgCode != null) {
    if (
      epsgCode === 4258 ||
      epsgCode === 3035 ||
      (epsgCode >= 25828 && epsgCode <= 25838) ||
      (epsgCode >= 3038 && epsgCode <= 3051)
    ) {
      return ETRS89_NULL_SHIFT;
    }
    if (epsgCode === 4171 || epsgCode === 2154 || (epsgCode >= 3942 && epsgCode <= 3950)) {
      return RGF93_NULL_SHIFT;
    }
    if (epsgCode === 7844 || epsgCode === 7845 || (epsgCode >= 7846 && epsgCode <= 7859)) {
      return GDA2020_NULL_SHIFT;
    }
    if (
      epsgCode === 4269 ||
      epsgCode === 5070 ||
      (epsgCode >= 26901 && epsgCode <= 26923) ||
      (epsgCode >= 2225 && epsgCode <= 2284) ||
      (epsgCode >= 32100 && epsgCode <= 32161)
    ) {
      return NAD83_NULL_SHIFT;
    }
  }

  if (definition) {
    const datum = parseParamValue(definition, "datum")?.toLowerCase();
    if (datum === "etrs89") return ETRS89_NULL_SHIFT;
    if (datum === "nad83") return NAD83_NULL_SHIFT;
    if (datum === "gda2020") return GDA2020_NULL_SHIFT;
  }

  if (wkt) {
    const datumName =
      extractWktFirstQuotedString(wkt, "DATUM") ??
      extractWktFirstQuotedString(wkt, "ENSEMBLE") ??
      "";
    if (/etrs[_ ]?1?9?89|european[_ ]terrestrial[_ ]reference[_ ]system[_ ]1989/i.test(datumName)) {
      return ETRS89_NULL_SHIFT;
    }
    if (/rgf[_ ]?1?9?93|r[eé]seau[_ ]g[eé]od[eé]sique[_ ]fran[cç]ais[_ ]1993/i.test(datumName)) {
      return RGF93_NULL_SHIFT;
    }
    if (/gda[_ ]?2020|geocentric[_ ]datum[_ ]of[_ ]australia[_ ]2020/i.test(datumName)) {
      return GDA2020_NULL_SHIFT;
    }
    // NAD83(2011) / CORS96 / NSRS2007 / HARN realizations have their own
    // transformations (not EPSG:1188 for original NAD83); leave unknown.
    if (
      /2011|cors96|nsrs2007|harn|fbn|national[_ ]spatial[_ ]reference[_ ]system/i.test(datumName)
    ) {
      return null;
    }
    if (/nad[_ ]?83|north[_ ]american(?:[_ ]datum)?[_ ]1983/i.test(datumName)) {
      return NAD83_NULL_SHIFT;
    }
  }

  return null;
}

function isWgs84Wkt(wkt: string): boolean {
  const datum = extractWktFirstQuotedString(wkt, "DATUM") ?? "";
  const ensemble = extractWktFirstQuotedString(wkt, "ENSEMBLE") ?? "";
  const wgs84Re = /wgs[_ ]?1?9?84|world[_ ]geodetic[_ ]system[_ ]1984/i;
  return wgs84Re.test(datum) || wgs84Re.test(ensemble);
}

function isGeographicWkt(wkt: string): boolean {
  return /^(?:GEOGCS|GEOGCRS|GEODCRS)\s*[[(]/i.test(wkt.trim());
}

function extractRawWktTowgs84(wkt: string): string | null {
  return extractWktNodeContent(wkt, "TOWGS84");
}

function classifyExplicitTowgs84(
  values: number[],
  wgs84Ellipsoid: boolean,
  knownNullShift: KnownNullShiftOperation | null,
  knownEpsgShift: DatumShiftInfo | null,
  epsgCode: number | null | undefined,
  nonGreenwichPm: boolean,
  isGeographic: boolean,
): {
  status: CrsTransformStatus;
  reasonCode: CrsTransformReasonCode;
  operationName: string | null;
  operationCode?: string;
  accuracyMeters: number | null;
  missingGrid?: string;
  isBallpark: boolean;
  limitation: string | null;
} {
  // If the effective parameters match a bundled/known EPSG shift, report its provenance.
  if (knownEpsgShift && towgs84ParamsMatch(values, knownEpsgShift.towgs84)) {
    const reasonCode: CrsTransformReasonCode = knownEpsgShift.preferredGrid
      ? "grid-unavailable-helmert-fallback"
      : knownEpsgShift.method === "helmert-3"
        ? "helmert-3param"
        : "helmert-7param";
    const limitation = formatShiftLimitation(knownEpsgShift);
    return {
      status: "approximate",
      reasonCode,
      operationName: knownEpsgShift.operationName,
      ...(knownEpsgShift.operationCode ? { operationCode: knownEpsgShift.operationCode } : {}),
      accuracyMeters: knownEpsgShift.accuracyMeters,
      ...(knownEpsgShift.preferredGrid ? { missingGrid: knownEpsgShift.preferredGrid } : {}),
      isBallpark: false,
      limitation,
    };
  }

  // Known ED50 shift emitted directly by geotiff-geokeys-to-proj4.
  if (
    epsgCode != null &&
    (epsgCode === 4230 || (epsgCode >= 23028 && epsgCode <= 23038)) &&
    towgs84ParamsMatch(values, TABLE_SHIFT_ED50.towgs84)
  ) {
    return {
      status: "approximate",
      reasonCode: "helmert-3param",
      operationName: TABLE_SHIFT_ED50.operationName,
      operationCode: TABLE_SHIFT_ED50.operationCode,
      accuracyMeters: TABLE_SHIFT_ED50.accuracyMeters,
      isBallpark: false,
      limitation: formatShiftLimitation(TABLE_SHIFT_ED50),
    };
  }

  const allZero = values.every((v) => Math.abs(v) < 1e-12);
  if (allZero) {
    if (wgs84Ellipsoid) {
      if (isGeographic && !nonGreenwichPm) {
        return {
          status: "none",
          reasonCode: "same-crs",
          operationName: null,
          accuracyMeters: 0,
          isBallpark: false,
          limitation: null,
        };
      }
      return {
        status: "exact",
        reasonCode: "exact-wgs84-projection",
        operationName:
          isGeographic && nonGreenwichPm
            ? "Prime meridian shift on WGS 84"
            : "Inverse map projection on WGS 84",
        accuracyMeters: 0,
        isBallpark: false,
        limitation: null,
      };
    }
    if (knownNullShift) {
      return {
        status: "approximate",
        reasonCode: "geocentric-null-shift",
        operationName: knownNullShift.operationName,
        operationCode: knownNullShift.operationCode,
        accuracyMeters: knownNullShift.accuracyMeters,
        isBallpark: false,
        limitation: `Uses ${knownNullShift.operationName} (~${knownNullShift.accuracyMeters} m accuracy).`,
      };
    }
    return {
      status: "approximate",
      reasonCode: "ballpark-no-datum-shift",
      operationName: "Ballpark ellipsoid-only transformation (zero datum shift)",
      accuracyMeters: null,
      isBallpark: true,
      limitation:
        "No non-zero datum shift parameters are available for this datum; coordinates may be displaced by tens to hundreds of metres.",
    };
  }

  const hasRotationOrScale =
    values.length >= 7 && values.slice(3, 7).some((v) => Math.abs(v) > 1e-12);
  if (hasRotationOrScale) {
    return {
      status: "approximate",
      reasonCode: "helmert-7param",
      operationName: "7-parameter Helmert datum transformation",
      accuracyMeters: null,
      isBallpark: false,
      limitation:
        "Uses a 7-parameter Helmert approximation with unverified accuracy instead of a local datum shift grid.",
    };
  }

  return {
    status: "approximate",
    reasonCode: "helmert-3param",
    operationName: "3-parameter geocentric translation",
    accuracyMeters: null,
    isBallpark: false,
    limitation:
      "Uses a 3-parameter geocentric translation with unverified accuracy instead of a higher-accuracy datum shift grid.",
  };
}

function formatShiftLimitation(shift: DatumShiftInfo): string {
  const accuracyPart =
    shift.accuracyMeters !== null
      ? ` (~${shift.accuracyMeters} m accuracy)`
      : " (accuracy varies by region and is unverified)";
  if (shift.preferredGrid) {
    return `Grid transformation (${shift.preferredGrid}) is not available in this runtime; using ${shift.operationName}${accuracyPart}.`;
  }
  return `Uses ${shift.operationName}${accuracyPart}.`;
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
    : shift.method === "helmert-3"
      ? "helmert-3param"
      : "helmert-7param";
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
    limitation: formatShiftLimitation(shift),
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

function makeUnavailable(
  base: {
    sourceCrs: string;
    sourceCrsLabel?: string;
    targetCrs: string;
    targetCrsLabel?: string;
    thresholdMeters: number | null;
  },
  reason: NonNullable<AnalyzeProj4TransformInput["resolutionError"]>,
  missingGrid?: string,
): CrsTransformEvaluation {
  return {
    sourceCrs: base.sourceCrs,
    ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
    targetCrs: base.targetCrs,
    ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
    status: "unavailable",
    reasonCode: reason,
    operationName: null,
    accuracyMeters: null,
    ...(missingGrid ? { missingGrid } : {}),
    isBallpark: false,
    limitation: unavailableLimitation(reason, missingGrid),
    requiresConfirmation: true,
    thresholdMeters: base.thresholdMeters,
  };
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

  if (input.resolutionError) {
    return makeUnavailable(base, input.resolutionError, input.missingGrid);
  }

  const def = input.proj4Definition?.trim() ?? "";
  const wkt = input.wkt?.trim() ?? null;
  const hasWkt = Boolean(wkt);
  // Fast path only for plain identifiers with no WKT and no explicit PROJ definition
  // (so explicit WKT TOWGS84/PRIMEM or PROJ +towgs84/+from_greenwich are always inspected).
  const canUsePlainIdentity = !hasWkt && !def;

  if (
    !sourceCrs ||
    (canUsePlainIdentity &&
      (sourceCrs.replace(/\s+/g, "").toUpperCase() ===
        targetCrs.replace(/\s+/g, "").toUpperCase() ||
        (isWgs84Canonical(sourceCrs) && isWgs84Canonical(targetCrs))))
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

  const nonGreenwichPm = hasNonGreenwichPrimeMeridian(def, wkt);

  // Check explicit +nadgrids references in PROJ strings (ordered list semantics).
  const nadgridsRaw = def ? parseParamValue(def, "nadgrids") : null;
  let nadgridsOverridesTowgs84 = false;
  if (nadgridsRaw !== null) {
    if (nadgridsRaw === "") {
      return makeUnavailable(base, "invalid-crs-definition");
    }
    const gridEval = evaluateNadgridsList(nadgridsRaw);
    if (gridEval?.kind === "invalid") {
      return makeUnavailable(base, "invalid-crs-definition");
    }
    if (gridEval?.kind === "unavailable") {
      return makeUnavailable(base, "grid-required-unavailable", gridEval.missingGrid);
    }
    if (gridEval?.kind === "required-null-shift") {
      nadgridsOverridesTowgs84 = true;
    }
    if (gridEval?.kind === "ballpark-fallback") {
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        status: "approximate",
        reasonCode: "missing-grid-ballpark",
        operationName: "Ballpark fallback (optional grid unavailable)",
        accuracyMeters: null,
        missingGrid: gridEval.missingGrid,
        isBallpark: true,
        limitation: `Grid transformation (${gridEval.missingGrid}) is not available in this runtime; falling back to an unshifted ballpark transform.`,
        requiresConfirmation: shouldWarnForCrsTransform("approximate", null, thresholdMeters),
        thresholdMeters,
      };
    }
  }

  const bundledShift =
    (input.epsgCode != null
      ? datumShiftInfoFor(input.epsgCode, null, {
          extentInOperationArea: input.extentInOperationArea,
        })
      : null) ?? (wkt ? datumShiftInfoForWkt(wkt) : null);
  const knownNullShift = knownGeocentricNullShift(input.epsgCode, def, wkt);

  // Classify WKT directly when no PROJ definition string was supplied.
  if (!def && wkt) {
    const rawWktTowgs84 = extractRawWktTowgs84(wkt);
    const wgs84 = isWgs84Wkt(wkt);
    const isGeographic = isGeographicWkt(wkt);
    if (rawWktTowgs84 !== null) {
      const parsed = parseTowgs84Values(rawWktTowgs84);
      if (!parsed.ok) {
        return makeUnavailable(base, "invalid-crs-definition");
      }
      const classified = classifyExplicitTowgs84(
        parsed.values,
        wgs84,
        knownNullShift,
        bundledShift,
        input.epsgCode,
        nonGreenwichPm,
        isGeographic,
      );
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
      if (isGeographic && !nonGreenwichPm) {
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
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        status: "exact",
        reasonCode: "exact-wgs84-projection",
        operationName:
          isGeographic && nonGreenwichPm
            ? "Prime meridian shift on WGS 84"
            : "Inverse map projection on WGS 84",
        accuracyMeters: 0,
        isBallpark: false,
        limitation: null,
        requiresConfirmation: false,
        thresholdMeters,
      };
    }
    if (knownNullShift) {
      return {
        sourceCrs,
        ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
        targetCrs,
        ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
        status: "approximate",
        reasonCode: "geocentric-null-shift",
        operationName: knownNullShift.operationName,
        operationCode: knownNullShift.operationCode,
        accuracyMeters: knownNullShift.accuracyMeters,
        isBallpark: false,
        limitation: `Uses ${knownNullShift.operationName} (~${knownNullShift.accuracyMeters} m accuracy).`,
        requiresConfirmation: shouldWarnForCrsTransform(
          "approximate",
          knownNullShift.accuracyMeters,
          thresholdMeters,
        ),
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
  const isLongLat = parseParamValue(def, "proj")?.toLowerCase() === "longlat";
  const rawTowgs84 = nadgridsOverridesTowgs84 ? null : parseParamValue(def, "towgs84");
  if (rawTowgs84 !== null) {
    const parsed = parseTowgs84Values(rawTowgs84);
    if (!parsed.ok) {
      return makeUnavailable(base, "invalid-crs-definition");
    }
    const classified = classifyExplicitTowgs84(
      parsed.values,
      wgs84Ellipsoid,
      knownNullShift,
      bundledShift,
      input.epsgCode,
      nonGreenwichPm,
      isLongLat,
    );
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

  // Only apply bundledShift when no conflicting explicit +datum= or +nadgrids=null was present.
  if (!nadgridsOverridesTowgs84 && bundledShift && !parseParamValue(def, "datum")) {
    return buildFromShiftInfo(bundledShift, base);
  }

  if (wgs84Ellipsoid) {
    if (isLongLat && !nonGreenwichPm) {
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
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: "exact",
      reasonCode: "exact-wgs84-projection",
      operationName:
        isLongLat && nonGreenwichPm
          ? "Prime meridian shift on WGS 84"
          : "Inverse map projection on WGS 84",
      accuracyMeters: 0,
      isBallpark: false,
      limitation: null,
      requiresConfirmation: false,
      thresholdMeters,
    };
  }

  if (knownNullShift) {
    return {
      sourceCrs,
      ...(base.sourceCrsLabel ? { sourceCrsLabel: base.sourceCrsLabel } : {}),
      targetCrs,
      ...(base.targetCrsLabel ? { targetCrsLabel: base.targetCrsLabel } : {}),
      status: "approximate",
      reasonCode: "geocentric-null-shift",
      operationName: knownNullShift.operationName,
      operationCode: knownNullShift.operationCode,
      accuracyMeters: knownNullShift.accuracyMeters,
      isBallpark: false,
      limitation: `Uses ${knownNullShift.operationName} (~${knownNullShift.accuracyMeters} m accuracy).`,
      requiresConfirmation: shouldWarnForCrsTransform(
        "approximate",
        knownNullShift.accuracyMeters,
        thresholdMeters,
      ),
      thresholdMeters,
    };
  }

  // Non-WGS84 datum without verified shift parameters -> ballpark.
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
    ...(evaluation.legLimitations && evaluation.legLimitations.length > 0
      ? { legLimitations: evaluation.legLimitations }
      : {}),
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
  // Reject contradictory status/decision pairs (e.g. "exact" with "continued-unavailable").
  if (
    (candidate.status === "exact" && candidate.decision !== "automatic") ||
    (candidate.status === "approximate" && candidate.decision === "continued-unavailable") ||
    (candidate.status === "unavailable" && candidate.decision !== "continued-unavailable")
  ) {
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
  const thresholdMeters: number | null | undefined =
    candidate.thresholdMeters === null
      ? null
      : typeof candidate.thresholdMeters === "number" &&
          Number.isFinite(candidate.thresholdMeters) &&
          candidate.thresholdMeters >= 0
        ? candidate.thresholdMeters
        : undefined;
  const legLimitations = Array.isArray(candidate.legLimitations)
    ? candidate.legLimitations
        .map((entry): CrsTransformLegLimitation | null => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
          const leg = entry as Record<string, unknown>;
          if (typeof leg.reasonCode !== "string" || !VALID_REASON_CODES.has(leg.reasonCode)) {
            return null;
          }
          const legAcc =
            typeof leg.accuracyMeters === "number" &&
            Number.isFinite(leg.accuracyMeters) &&
            leg.accuracyMeters >= 0
              ? leg.accuracyMeters
              : null;
          return {
            reasonCode: leg.reasonCode as CrsTransformReasonCode,
            operationName:
              typeof leg.operationName === "string" && leg.operationName.trim()
                ? leg.operationName.trim()
                : null,
            accuracyMeters: legAcc,
            ...(typeof leg.missingGrid === "string" && leg.missingGrid.trim()
              ? { missingGrid: leg.missingGrid.trim() }
              : {}),
            limitation:
              typeof leg.limitation === "string" && leg.limitation.trim()
                ? leg.limitation.trim()
                : null,
          };
        })
        .filter((leg): leg is CrsTransformLegLimitation => leg !== null)
    : [];
  const decision = candidate.decision as CrsTransformDecision;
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
    ...(legLimitations.length > 0 ? { legLimitations } : {}),
    ...(thresholdMeters !== undefined ? { thresholdMeters } : {}),
    decision,
    userApprovedApproximation:
      decision === "continued-approximate" || decision === "continued-unavailable",
    recordedAt: typeof candidate.recordedAt === "string" ? candidate.recordedAt : "",
  };
}

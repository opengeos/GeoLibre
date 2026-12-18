import {
  getMapCrsPreset,
  METERS_PER_FOOT,
  METERS_PER_MILE,
  METERS_PER_NAUTICAL_MILE,
  parseMapCrsEpsgCode,
  scaleDenomination,
  type MapScaleUnit,
  type ProjectPreferences,
} from "@geolibre/core";
import type { FlyToCamera } from "@geolibre/map";
import {
  createProjectedReadout,
  formatCoordinate,
  parseEpsgCodeInput,
  type CoordinateFormat,
  type ProjectedReadout,
} from "./coordinate-format";
import { parseLatLon } from "./coordinates";
import { parseGridReference, type LocationInputMatch } from "./grid-reference";
import { readEngineMapCrsSnapshot, type MapCrsReadableEngine } from "./map-crs-label";
import { parseProjectedCoordinate } from "./projected-coordinate";

export type StatusReadoutField = "coords" | "zoom" | "altitude" | "bearing" | "pitch";

export const ALTITUDE_UNITS = ["m", "km", "ft", "mi", "nmi"] as const;
export type AltitudeUnit = (typeof ALTITUDE_UNITS)[number];

/** Maximum accepted eye altitude in metres (1,000,000 km). */
export const MAX_CAMERA_ALTITUDE_METERS = 1_000_000_000;

/** Web Mercator latitude clamp matching MapLibre and Cesium scale math. */
const MAX_MERCATOR_LAT = 85.051129;
/** Maximum camera tilt in degrees. */
const MAX_CAMERA_PITCH = 85;

export interface StatusReadoutSnapshot {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  cameraAltitude: number | null;
  /**
   * Center terrain elevation (m) included in `cameraAltitude` on Mercator maps,
   * `0` when flat or vertical-perspective, or `null` when unreadable.
   */
  centerElevation?: number | null;
  /** Whether altitude scales with `cos(latitude)` at fixed zoom (false in Mercator Columbus view). */
  latitudeScaledAltitude?: boolean;
  /** Whether the active scene honors heading/bearing and pitch edits (false in Cesium 2D). */
  supportsOrientation?: boolean;
}

export interface StatusReadoutBounds {
  minZoom: number;
  maxZoom: number;
  maxPitch: number;
}

export interface StatusReadoutCoordinateInput {
  format: CoordinateFormat;
  epsgCode: number;
  epsgText: string;
  x: string;
  y: string;
  text: string;
}

export interface StatusReadoutDirtyFlags {
  coords: boolean;
  zoom: boolean;
  altitude: boolean;
  bearing: boolean;
  pitch: boolean;
}

export interface StatusReadoutDraft {
  coords: StatusReadoutCoordinateInput;
  zoom: string;
  altitude: string;
  /** Unrounded physical altitude (m) tracked purely in state for lossless unit switching. */
  altitudeMeters: number | null;
  altitudeUnit: AltitudeUnit;
  bearing: string;
  pitch: string;
  dirty: StatusReadoutDirtyFlags;
  zoomSource: "zoom" | "altitude" | null;
}

export type StatusReadoutFieldError =
  | { code: "invalidLongitude" }
  | { code: "invalidLatitude" }
  | { code: "invalidProjectedCoordinates"; crs: string }
  | { code: "unknownEpsg"; crs: string }
  | { code: "invalidCoordinateText" }
  | { code: "invalidZoom"; min: number; max: number }
  | { code: "invalidAltitude" }
  | { code: "altitudeOutOfRange" }
  | { code: "terrainElevationUnavailable" }
  | { code: "invalidBearing" }
  | { code: "invalidPitch"; max: number };

export type StatusReadoutValidationResult =
  | { ok: true; cameraPatch: FlyToCamera }
  | { ok: false; errors: Partial<Record<StatusReadoutField, StatusReadoutFieldError>> };

const METERS_PER_ALTITUDE_UNIT: Record<AltitudeUnit, number> = {
  m: 1,
  km: 1000,
  ft: METERS_PER_FOOT,
  mi: METERS_PER_MILE,
  nmi: METERS_PER_NAUTICAL_MILE,
};

const ALTITUDE_INPUT_RE =
  /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(m|meters?|metres?|km|kilometers?|kilometres?|ft|feet|foot|mi|miles?|nmi|nm)?\s*$/i;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Round a finite number to at most `digits` fractional places without trailing zeros. */
export function roundDisplayNumber(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "";
  const rounded = Number(value.toFixed(digits));
  return Object.is(rounded, -0) ? "0" : rounded.toString();
}

/** Wrap a longitude into [-180, 180] for clean display seeding. */
export function wrapLongitude(rawLng: number): number {
  if (!Number.isFinite(rawLng)) return 0;
  const wrapped = ((((rawLng + 180) % 360) + 360) % 360) - 180;
  return Object.is(wrapped, -0) ? 0 : wrapped;
}

/** Normalize any finite bearing in degrees to [-180, 180]. */
export function normalizeBearingDegrees(deg: number): number {
  let bearing = deg % 360;
  if (bearing > 180) bearing -= 360;
  if (bearing < -180) bearing += 360;
  return Object.is(bearing, -0) ? 0 : bearing;
}

const PLAIN_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const GROUPED_NUMBER_RE = /^[+-]?\d{1,3}(?:['\u2019]\d{3})+(?:\.\d+)?$/;

/**
 * Parse a strict finite number string (rejecting empty text and malformed
 * apostrophe grouping such as `"2'60'0000"`).
 */
export function parseStrictNumber(raw: string, allowApostropheGrouping = false): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let cleaned = trimmed;
  if (allowApostropheGrouping && /['\u2019]/.test(trimmed)) {
    if (!GROUPED_NUMBER_RE.test(trimmed)) return null;
    cleaned = trimmed.replace(/['\u2019]/g, "");
  } else if (!PLAIN_NUMBER_RE.test(trimmed)) {
    return null;
  }
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/**
 * Resolve the active map display CRS EPSG code from the live engine or stored
 * map preferences. Returns null for globe views, ESRI-only WKIDs, or
 * non-EPSG presets.
 */
export function resolveActiveMapEpsgCode(
  engine: MapCrsReadableEngine | null | undefined,
  preferences?: Pick<ProjectPreferences, "map">,
  primaryRenderer?: string,
): number | null {
  const snapshot = readEngineMapCrsSnapshot(engine);
  if (snapshot.activeMapCrs) {
    const code = parseMapCrsEpsgCode(snapshot.activeMapCrs.code);
    if (code !== null) return code;
    const preset = getMapCrsPreset(snapshot.activeMapCrs.id);
    if (preset) {
      const presetCode = parseMapCrsEpsgCode(preset.code);
      if (presetCode !== null) return presetCode;
    }
    return null;
  }

  const map = preferences?.map;
  if (!map) return null;

  const arcgisCode =
    typeof map.arcgisWkid === "number" &&
    Number.isInteger(map.arcgisWkid) &&
    map.arcgisWkid > 0 &&
    map.arcgisWkid < 32768
      ? map.arcgisWkid
      : null;

  const mapCrsCode = (() => {
    if (!map.mapCrs) return null;
    const direct = parseMapCrsEpsgCode(map.mapCrs);
    if (direct !== null) return direct;
    const preset = getMapCrsPreset(map.mapCrs);
    return preset ? parseMapCrsEpsgCode(preset.code) : null;
  })();

  if (primaryRenderer !== undefined) {
    const epsgByRenderer: Record<string, number | null> = {
      arcgis: arcgisCode,
      maplibre: mapCrsCode,
    };
    return Object.prototype.hasOwnProperty.call(epsgByRenderer, primaryRenderer)
      ? (epsgByRenderer[primaryRenderer] ?? null)
      : null;
  }
  return mapCrsCode ?? arcgisCode;
}

/** Default altitude unit matching the status bar's current denomination. */
export function defaultAltitudeUnit(altitudeMeters: number, scaleUnit: MapScaleUnit): AltitudeUnit {
  const { label } = scaleDenomination(Math.abs(altitudeMeters), scaleUnit);
  if (label === "km" || label === "ft" || label === "mi" || label === "nmi") {
    return label;
  }
  return "m";
}

/** Convert metres into the requested altitude unit. */
export function altitudeMetersToUnit(meters: number, unit: AltitudeUnit): number {
  return meters / METERS_PER_ALTITUDE_UNIT[unit];
}

/** Convert a value in `unit` into metres. */
export function altitudeUnitToMeters(value: number, unit: AltitudeUnit): number {
  return value * METERS_PER_ALTITUDE_UNIT[unit];
}

/** Format an altitude in metres as a clean, editable number in `unit`. */
export function formatAltitudeValueForInput(meters: number, unit: AltitudeUnit): string {
  const converted = altitudeMetersToUnit(meters, unit);
  if (!Number.isFinite(converted)) return "";
  const abs = Math.abs(converted);
  if (abs > 0 && abs < 0.01) {
    return Number(converted.toPrecision(3)).toString();
  }
  const digits = abs < 10 ? 2 : abs < 100 ? 1 : 0;
  return roundDisplayNumber(converted, digits);
}

function normalizeAltitudeUnitToken(token: string): AltitudeUnit | null {
  const lower = token.toLowerCase();
  if (
    lower === "m" ||
    lower === "meter" ||
    lower === "meters" ||
    lower === "metre" ||
    lower === "metres"
  ) {
    return "m";
  }
  if (
    lower === "km" ||
    lower === "kilometer" ||
    lower === "kilometers" ||
    lower === "kilometre" ||
    lower === "kilometres"
  ) {
    return "km";
  }
  if (lower === "ft" || lower === "feet" || lower === "foot") {
    return "ft";
  }
  if (lower === "mi" || lower === "mile" || lower === "miles") {
    return "mi";
  }
  if (lower === "nmi" || lower === "nm") {
    return "nmi";
  }
  return null;
}

/**
 * Parse an altitude string such as `"12.5"`, `"500 m"`, `"3.4 mi"`, or `"6 nmi"`.
 * When no unit suffix is typed, `fallbackUnit` is applied.
 */
export function parseAltitudeInput(
  raw: string,
  fallbackUnit: AltitudeUnit,
): { meters: number; unit: AltitudeUnit } | null {
  const match = ALTITUDE_INPUT_RE.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = match[2] ? normalizeAltitudeUnitToken(match[2]) : fallbackUnit;
  if (!unit) return null;
  const meters = altitudeUnitToMeters(value, unit);
  if (!Number.isFinite(meters)) return null;
  return { meters, unit };
}

export interface AltitudeZoomContext {
  referenceZoom: number;
  referenceAltitudeMeters: number;
  referenceLat: number;
  referencePitch: number;
  targetLat?: number;
  targetPitch?: number;
  /** Terrain elevation (m) at the reference center (`0` when no offset, `null` when unavailable). */
  referenceElevationMeters?: number | null;
  /** Terrain elevation (m) at the target center (`0` when no offset, `null` when unavailable). */
  targetElevationMeters?: number | null;
  /** Whether camera range scales with `cos(latitude)` (true except Mercator Columbus view). */
  latitudeScaled?: boolean;
}

function resolveElevationSample(value: number | null | undefined, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (value === null || !Number.isFinite(value)) return null;
  return value;
}

/**
 * True when the snapshot has a usable camera altitude above a known reference
 * ground elevation (`centerElevation === null` means terrain is enabled but
 * unreadable, so altitude conversion is unavailable until elevation loads).
 */
export function hasEditableCameraAltitude(snapshot: StatusReadoutSnapshot): boolean {
  if (snapshot.cameraAltitude === null || !Number.isFinite(snapshot.cameraAltitude)) return false;
  const refElevation = resolveElevationSample(snapshot.centerElevation, 0);
  if (refElevation === null) return false;
  return snapshot.cameraAltitude - refElevation > 0;
}

function cameraGeometryFactor(
  referenceLat: number,
  referencePitch: number,
  targetLat: number,
  targetPitch: number,
  latitudeScaled = true,
): number {
  const cosRefPitch = Math.cos((clamp(referencePitch, 0, MAX_CAMERA_PITCH) * Math.PI) / 180);
  const cosTargetPitch = Math.cos((clamp(targetPitch, 0, MAX_CAMERA_PITCH) * Math.PI) / 180);
  if (!latitudeScaled) {
    return cosTargetPitch / cosRefPitch;
  }
  const cosRefLat = Math.cos(
    (clamp(referenceLat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT) * Math.PI) / 180,
  );
  const cosTargetLat = Math.cos(
    (clamp(targetLat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT) * Math.PI) / 180,
  );
  return (cosTargetLat * cosTargetPitch) / (cosRefLat * cosRefPitch);
}

/**
 * Convert a desired camera altitude (metres) to the corresponding zoom level
 * relative to the current camera snapshot, accounting for terrain elevation
 * offset (including below-datum cameras above sub-sea-level ground) and
 * whether the active scene scales range with latitude.
 */
export function altitudeToZoom(
  targetAltitudeMeters: number,
  context: AltitudeZoomContext,
): number | null {
  if (
    !Number.isFinite(targetAltitudeMeters) ||
    !Number.isFinite(context.referenceZoom) ||
    !Number.isFinite(context.referenceAltitudeMeters)
  ) {
    return null;
  }
  const refElevation = resolveElevationSample(context.referenceElevationMeters, 0);
  if (refElevation === null) return null;
  const targetElevation = resolveElevationSample(context.targetElevationMeters, refElevation);
  if (targetElevation === null) return null;
  const refVertical = context.referenceAltitudeMeters - refElevation;
  const targetVertical = targetAltitudeMeters - targetElevation;
  if (!(refVertical > 0) || !(targetVertical > 0)) return null;

  const factor = cameraGeometryFactor(
    context.referenceLat,
    context.referencePitch,
    context.targetLat ?? context.referenceLat,
    context.targetPitch ?? context.referencePitch,
    context.latitudeScaled ?? true,
  );
  const ratio = (refVertical / targetVertical) * factor;
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  const targetZoom = context.referenceZoom + Math.log2(ratio);
  return Number.isFinite(targetZoom) ? targetZoom : null;
}

/** Inverse of {@link altitudeToZoom}: estimate eye altitude (metres) for a target zoom. */
export function zoomToAltitude(targetZoom: number, context: AltitudeZoomContext): number | null {
  if (
    !Number.isFinite(targetZoom) ||
    !Number.isFinite(context.referenceZoom) ||
    !Number.isFinite(context.referenceAltitudeMeters)
  ) {
    return null;
  }
  const refElevation = resolveElevationSample(context.referenceElevationMeters, 0);
  if (refElevation === null) return null;
  const targetElevation = resolveElevationSample(context.targetElevationMeters, refElevation);
  if (targetElevation === null) return null;
  const refVertical = context.referenceAltitudeMeters - refElevation;
  if (!(refVertical > 0)) return null;

  const factor = cameraGeometryFactor(
    context.referenceLat,
    context.referencePitch,
    context.targetLat ?? context.referenceLat,
    context.targetPitch ?? context.referencePitch,
    context.latitudeScaled ?? true,
  );
  const altitude =
    refVertical * Math.pow(2, context.referenceZoom - targetZoom) * factor + targetElevation;
  return Number.isFinite(altitude) ? altitude : null;
}

/** Normalize project zoom and pitch limits to safe numeric bounds. */
export function normalizeReadoutBounds(bounds?: Partial<StatusReadoutBounds>): StatusReadoutBounds {
  const minZoom =
    typeof bounds?.minZoom === "number" && Number.isFinite(bounds.minZoom) && bounds.minZoom >= 0
      ? bounds.minZoom
      : 0;
  const maxZoom =
    typeof bounds?.maxZoom === "number" &&
    Number.isFinite(bounds.maxZoom) &&
    bounds.maxZoom >= minZoom
      ? bounds.maxZoom
      : Math.max(24, minZoom);
  const maxPitch =
    typeof bounds?.maxPitch === "number" && Number.isFinite(bounds.maxPitch)
      ? clamp(bounds.maxPitch, 0, MAX_CAMERA_PITCH)
      : MAX_CAMERA_PITCH;
  return { minZoom, maxZoom, maxPitch };
}

/** Seed coordinate fields from a WGS84 center `[lng, lat]` in the active format/CRS. */
export function seedCoordinateInput(
  center: [number, number],
  format: CoordinateFormat,
  epsgCode: number,
  projected: ProjectedReadout | null,
): StatusReadoutCoordinateInput {
  const lng = wrapLongitude(center[0]);
  const lat = clamp(Number.isFinite(center[1]) ? center[1] : 0, -90, 90);
  const epsgText = String(epsgCode);

  if (format === "dd") {
    return {
      format,
      epsgCode,
      epsgText,
      x: roundDisplayNumber(lng, 6),
      y: roundDisplayNumber(lat, 6),
      text: "",
    };
  }

  if (format === "epsg") {
    if (projected && projected.code === epsgCode) {
      try {
        const [x, y] = projected.forward(lng, lat);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          const digits = projected.geographic ? 6 : 2;
          return {
            format,
            epsgCode,
            epsgText,
            x: roundDisplayNumber(x, digits),
            y: roundDisplayNumber(y, digits),
            text: "",
          };
        }
      } catch {
        // Fall through to blank projected inputs when the center lies outside the CRS domain.
      }
    }
    return {
      format,
      epsgCode,
      epsgText,
      x: "",
      y: "",
      text: "",
    };
  }

  const formatted = formatCoordinate(lng, lat, format);
  // UTM, MGRS, and USNG fall back to untagged longitude-first DD outside their
  // latitude range (e.g. near the poles). Seed a hemisphere-tagged DMS string
  // instead so editing and applying never swaps latitude and longitude.
  const isGridFormat = format === "utm" || format === "mgrs" || format === "usng";
  const text =
    isGridFormat && formatted === formatCoordinate(lng, lat, "dd")
      ? formatCoordinate(lng, lat, "dms")
      : formatted;

  return {
    format,
    epsgCode,
    epsgText,
    x: "",
    y: "",
    text,
  };
}

/** Create an initial editor draft from the current camera snapshot. */
export function createStatusReadoutDraft(
  snapshot: StatusReadoutSnapshot,
  coordinateFormat: CoordinateFormat,
  coordinateEpsgCode: number,
  projected: ProjectedReadout | null,
  scaleUnit: MapScaleUnit,
): StatusReadoutDraft {
  const editableAlt = hasEditableCameraAltitude(snapshot);
  const altitudeUnit =
    editableAlt && snapshot.cameraAltitude !== null
      ? defaultAltitudeUnit(snapshot.cameraAltitude, scaleUnit)
      : scaleUnit === "imperial"
        ? "ft"
        : scaleUnit === "nautical"
          ? "nmi"
          : "m";

  return {
    coords: seedCoordinateInput(snapshot.center, coordinateFormat, coordinateEpsgCode, projected),
    zoom: roundDisplayNumber(snapshot.zoom, 2),
    altitude:
      editableAlt && snapshot.cameraAltitude !== null
        ? formatAltitudeValueForInput(snapshot.cameraAltitude, altitudeUnit)
        : "",
    altitudeMeters: editableAlt ? snapshot.cameraAltitude : null,
    altitudeUnit,
    bearing: roundDisplayNumber(normalizeBearingDegrees(snapshot.bearing), 1),
    pitch: roundDisplayNumber(snapshot.pitch, 1),
    dirty: {
      coords: false,
      zoom: false,
      altitude: false,
      bearing: false,
      pitch: false,
    },
    zoomSource: null,
  };
}

// Non-overlapping comma or whitespace separator prevents quadratic backtracking
// on malformed inputs containing long whitespace runs.
const BARE_DECIMAL_PAIR_RE =
  /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(?:\s*,\s*|\s+)([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/;

// Linear-time O(n) hemisphere component validators: require a non-digit
// separator (symbol or whitespace) between degrees, minutes, and seconds so
// malformed long digit runs never trigger polynomial backtracking.
const HEMISPHERE_DD_RE = /^[+-]?\d+(?:\.\d+)?(?:\s*°)?\s*[NSEW]$/i;
const HEMISPHERE_DDM_RE = /^[+-]?\d+(?:\s*°\s*|\s+)\d+(?:\.\d+)?(?:\s*['\u2032])?\s*[NSEW]$/i;
const HEMISPHERE_DMS_RE =
  /^[+-]?\d+(?:\s*°\s*|\s+)\d+(?:\s*['\u2032]\s*|\s+)\d+(?:\.\d+)?(?:\s*["\u2033])?\s*[NSEW]$/i;

function isValidHemisphereComponent(part: string): boolean {
  return (
    HEMISPHERE_DD_RE.test(part) || HEMISPHERE_DDM_RE.test(part) || HEMISPHERE_DMS_RE.test(part)
  );
}

/**
 * Parse a location string strictly so unparsed trailing or embedded garbage
 * (such as `"12abc, 34"`) is rejected in linear time while preserving DD,
 * DMS, DDM, UTM, MGRS, and USNG support.
 */
function parseStrictLocationInput(trimmed: string): LocationInputMatch | null {
  const grid = parseGridReference(trimmed);
  if (grid) return { kind: grid.kind, lat: grid.lat, lon: grid.lon };

  if (/[NSEW]/i.test(trimmed)) {
    const parts = trimmed
      .split(/(?<=[NSEW])/i)
      .map((part) => part.replace(/^[\s,]+/, "").trim())
      .filter(Boolean);
    if (parts.length !== 2 || !parts.every((part) => isValidHemisphereComponent(part))) {
      return null;
    }
  } else if (!BARE_DECIMAL_PAIR_RE.test(trimmed)) {
    return null;
  }

  const coord = parseLatLon(trimmed);
  return coord ? { kind: "latlon", lat: coord.lat, lon: coord.lon } : null;
}

/**
 * Parse and validate the coordinate input in the active format or CRS,
 * returning WGS84 `[lon, lat]` for camera navigation.
 */
export async function resolveCoordinateInput(
  input: StatusReadoutCoordinateInput,
  projected?: ProjectedReadout | null,
): Promise<{ ok: true; center: [number, number] } | { ok: false; error: StatusReadoutFieldError }> {
  if (input.format === "dd") {
    const lon = parseStrictNumber(input.x);
    if (lon === null || lon < -180 || lon > 180) {
      return { ok: false, error: { code: "invalidLongitude" } };
    }
    const lat = parseStrictNumber(input.y);
    if (lat === null || lat < -90 || lat > 90) {
      return { ok: false, error: { code: "invalidLatitude" } };
    }
    return { ok: true, center: [lon, lat] };
  }

  if (input.format === "epsg") {
    const parsedCode = parseEpsgCodeInput(input.epsgText);
    const code =
      parsedCode ??
      (Number.isInteger(input.epsgCode) && input.epsgCode > 0 ? input.epsgCode : null);
    if (parsedCode === null || code === null) {
      return {
        ok: false,
        error: { code: "unknownEpsg", crs: input.epsgText.trim() || `EPSG:${input.epsgCode}` },
      };
    }
    const crsLabel = `EPSG:${code}`;
    const readout =
      projected && projected.code === code ? projected : await createProjectedReadout(code);
    if (!readout) {
      return { ok: false, error: { code: "unknownEpsg", crs: crsLabel } };
    }

    const x = parseStrictNumber(input.x, !readout.geographic);
    const y = parseStrictNumber(input.y, !readout.geographic);
    if (x === null || y === null) {
      return { ok: false, error: { code: "invalidProjectedCoordinates", crs: crsLabel } };
    }
    if (readout.geographic) {
      const xDeg = x * readout.conversionFactors.x;
      const yDeg = y * readout.conversionFactors.y;
      if (xDeg < -180 || xDeg > 180) return { ok: false, error: { code: "invalidLongitude" } };
      if (yDeg < -90 || yDeg > 90) return { ok: false, error: { code: "invalidLatitude" } };
    }

    try {
      const [lon, lat] = readout.inverse(x, y);
      if (
        !Number.isFinite(lon) ||
        !Number.isFinite(lat) ||
        lon < -180 ||
        lon > 180 ||
        lat < -90 ||
        lat > 90
      ) {
        return { ok: false, error: { code: "invalidProjectedCoordinates", crs: crsLabel } };
      }
      const [backX, backY] = readout.forward(lon, lat);
      if (!Number.isFinite(backX) || !Number.isFinite(backY)) {
        return { ok: false, error: { code: "invalidProjectedCoordinates", crs: crsLabel } };
      }
      const tol = Math.max(1e-3, 1e-6 * Math.max(Math.abs(x), Math.abs(y)));
      if (Math.hypot(backX - x, backY - y) > tol) {
        return { ok: false, error: { code: "invalidProjectedCoordinates", crs: crsLabel } };
      }
      return { ok: true, center: [lon, lat] };
    } catch {
      return { ok: false, error: { code: "invalidProjectedCoordinates", crs: crsLabel } };
    }
  }

  const trimmed = input.text.trim();
  if (!trimmed) {
    return { ok: false, error: { code: "invalidCoordinateText" } };
  }
  const location = parseStrictLocationInput(trimmed);
  if (location) {
    return { ok: true, center: [location.lon, location.lat] };
  }
  const explicitProjected = await parseProjectedCoordinate(trimmed);
  if (explicitProjected) {
    return { ok: true, center: [explicitProjected.lon, explicitProjected.lat] };
  }
  return { ok: false, error: { code: "invalidCoordinateText" } };
}

/**
 * Synchronously extract a valid WGS84 `[lon, lat]` center from an in-progress
 * coordinate input when possible.
 */
export function tryResolveCoordinateCenter(
  input: StatusReadoutCoordinateInput,
  projected?: ProjectedReadout | null,
): [number, number] | null {
  if (input.format === "dd") {
    const lon = parseStrictNumber(input.x);
    const lat = parseStrictNumber(input.y);
    if (lon === null || lon < -180 || lon > 180) return null;
    if (lat === null || lat < -90 || lat > 90) return null;
    return [lon, lat];
  }

  if (input.format === "epsg") {
    const parsedCode = parseEpsgCodeInput(input.epsgText);
    if (parsedCode === null || !projected || projected.code !== parsedCode) {
      return null;
    }
    const x = parseStrictNumber(input.x, !projected.geographic);
    const y = parseStrictNumber(input.y, !projected.geographic);
    if (x === null || y === null) return null;
    if (projected.geographic) {
      const xDeg = x * projected.conversionFactors.x;
      const yDeg = y * projected.conversionFactors.y;
      if (xDeg < -180 || xDeg > 180 || yDeg < -90 || yDeg > 90) return null;
    }
    try {
      const [lon, lat] = projected.inverse(x, y);
      if (
        !Number.isFinite(lon) ||
        !Number.isFinite(lat) ||
        lon < -180 ||
        lon > 180 ||
        lat < -90 ||
        lat > 90
      ) {
        return null;
      }
      return [lon, lat];
    } catch {
      return null;
    }
  }

  const trimmed = input.text.trim();
  if (!trimmed) return null;
  const location = parseStrictLocationInput(trimmed);
  return location ? [location.lon, location.lat] : null;
}

/**
 * Synchronously extract a valid WGS84 latitude from an in-progress coordinate
 * input when possible, so live zoom/altitude previews match what Apply computes.
 */
export function tryResolveCoordinateLatitude(
  input: StatusReadoutCoordinateInput,
  projected?: ProjectedReadout | null,
): number | null {
  if (input.format === "dd") {
    const lat = parseStrictNumber(input.y);
    return lat !== null && lat >= -90 && lat <= 90 ? lat : null;
  }
  const center = tryResolveCoordinateCenter(input, projected);
  return center ? center[1] : null;
}

/**
 * Resolve the physical altitude (metres) represented by `draft`. Preserves the
 * exact unrounded `altitudeMeters` value whenever the display input still
 * matches its unit-formatted representation (e.g. after switching `5432 m` to
 * `5.43 km`), and parses `draft.altitude` otherwise.
 */
function resolveDraftAltitudeMeters(draft: StatusReadoutDraft): number | null {
  if (
    draft.altitudeMeters !== null &&
    Number.isFinite(draft.altitudeMeters) &&
    formatAltitudeValueForInput(draft.altitudeMeters, draft.altitudeUnit) === draft.altitude.trim()
  ) {
    return draft.altitudeMeters;
  }
  return parseAltitudeInput(draft.altitude, draft.altitudeUnit)?.meters ?? null;
}

/**
 * Recompute the linked zoom or eye-altitude preview field using the current
 * edited target latitude, pitch, scene latitude scaling, and the best
 * currently available terrain elevation sample.
 */
export function syncLinkedZoomAltitude(
  draft: StatusReadoutDraft,
  snapshot: StatusReadoutSnapshot,
  rawBounds?: Partial<StatusReadoutBounds>,
  projected?: ProjectedReadout | null,
  overrideTargetCenter?: [number, number] | number | null,
  readElevation?: (center: [number, number]) => number | null,
): Pick<StatusReadoutDraft, "zoom" | "altitude" | "altitudeMeters"> {
  if (!hasEditableCameraAltitude(snapshot) || snapshot.cameraAltitude === null) {
    return { zoom: draft.zoom, altitude: draft.altitude, altitudeMeters: draft.altitudeMeters };
  }
  const referenceElevationMeters = resolveElevationSample(snapshot.centerElevation, 0);
  if (referenceElevationMeters === null) {
    return { zoom: draft.zoom, altitude: draft.altitude, altitudeMeters: draft.altitudeMeters };
  }
  const bounds = normalizeReadoutBounds(rawBounds);
  const overrideCenter = Array.isArray(overrideTargetCenter) ? overrideTargetCenter : null;
  const resolvedOverrideLat =
    overrideCenter !== null &&
    Number.isFinite(overrideCenter[1]) &&
    overrideCenter[1] >= -90 &&
    overrideCenter[1] <= 90
      ? overrideCenter[1]
      : typeof overrideTargetCenter === "number" &&
          Number.isFinite(overrideTargetCenter) &&
          overrideTargetCenter >= -90 &&
          overrideTargetCenter <= 90
        ? overrideTargetCenter
        : null;
  const syncCenter = draft.dirty.coords
    ? (overrideCenter ?? tryResolveCoordinateCenter(draft.coords, projected))
    : null;
  const targetLat = draft.dirty.coords
    ? (resolvedOverrideLat ??
      syncCenter?.[1] ??
      tryResolveCoordinateLatitude(draft.coords, projected) ??
      snapshot.center[1])
    : snapshot.center[1];
  const targetElevationMeters =
    draft.dirty.coords && syncCenter && readElevation
      ? readElevation(syncCenter)
      : referenceElevationMeters;
  const latitudeScaled = snapshot.latitudeScaledAltitude ?? true;
  const supportsOrientation = snapshot.supportsOrientation ?? true;
  const parsedPitch =
    supportsOrientation && draft.dirty.pitch ? parseStrictNumber(draft.pitch) : null;
  const targetPitch =
    parsedPitch !== null && parsedPitch >= 0 && parsedPitch <= bounds.maxPitch
      ? parsedPitch
      : snapshot.pitch;

  if (draft.zoomSource === "altitude") {
    const resolvedMeters = resolveDraftAltitudeMeters(draft);
    if (targetElevationMeters === null || !Number.isFinite(targetElevationMeters)) {
      return {
        zoom: draft.zoom,
        altitude: draft.altitude,
        altitudeMeters: resolvedMeters,
      };
    }
    const nextMeters =
      resolvedMeters !== null && resolvedMeters > targetElevationMeters ? resolvedMeters : null;
    if (
      resolvedMeters !== null &&
      resolvedMeters > targetElevationMeters &&
      Math.abs(resolvedMeters) <= MAX_CAMERA_ALTITUDE_METERS
    ) {
      const estZoom = altitudeToZoom(resolvedMeters, {
        referenceZoom: snapshot.zoom,
        referenceAltitudeMeters: snapshot.cameraAltitude,
        referenceLat: snapshot.center[1],
        referencePitch: snapshot.pitch,
        targetLat,
        targetPitch,
        referenceElevationMeters,
        targetElevationMeters,
        latitudeScaled,
      });
      if (estZoom !== null && estZoom >= bounds.minZoom && estZoom <= bounds.maxZoom) {
        return {
          zoom: roundDisplayNumber(estZoom, 2),
          altitude: draft.altitude,
          altitudeMeters: nextMeters,
        };
      }
    }
    return {
      zoom: draft.zoom,
      altitude: draft.altitude,
      altitudeMeters: nextMeters,
    };
  } else if (draft.zoomSource === "zoom") {
    if (targetElevationMeters === null || !Number.isFinite(targetElevationMeters)) {
      return { zoom: draft.zoom, altitude: draft.altitude, altitudeMeters: draft.altitudeMeters };
    }
    const parsedZoom = parseStrictNumber(draft.zoom);
    if (parsedZoom !== null && parsedZoom >= bounds.minZoom && parsedZoom <= bounds.maxZoom) {
      const estAlt = zoomToAltitude(parsedZoom, {
        referenceZoom: snapshot.zoom,
        referenceAltitudeMeters: snapshot.cameraAltitude,
        referenceLat: snapshot.center[1],
        referencePitch: snapshot.pitch,
        targetLat,
        targetPitch,
        referenceElevationMeters,
        targetElevationMeters,
        latitudeScaled,
      });
      if (estAlt !== null) {
        return {
          zoom: draft.zoom,
          altitude: formatAltitudeValueForInput(estAlt, draft.altitudeUnit),
          altitudeMeters: estAlt,
        };
      }
    }
  }

  return { zoom: draft.zoom, altitude: draft.altitude, altitudeMeters: draft.altitudeMeters };
}

/**
 * Validate all edited fields in a status-readout draft and build the partial
 * {@link FlyToCamera} update for smooth map navigation.
 */
export async function validateStatusReadoutDraft(
  draft: StatusReadoutDraft,
  snapshot: StatusReadoutSnapshot,
  rawBounds?: Partial<StatusReadoutBounds>,
  projected?: ProjectedReadout | null,
  exactEditedCenter?: [number, number] | null,
  readElevation?: (center: [number, number]) => number | null,
): Promise<StatusReadoutValidationResult> {
  const bounds = normalizeReadoutBounds(rawBounds);
  const errors: Partial<Record<StatusReadoutField, StatusReadoutFieldError>> = {};
  const cameraPatch: FlyToCamera = {};

  let targetCenter: [number, number] | null = null;
  let targetLat = snapshot.center[1];
  let targetPitch = snapshot.pitch;

  if (draft.dirty.coords) {
    if (
      exactEditedCenter &&
      Number.isFinite(exactEditedCenter[0]) &&
      Number.isFinite(exactEditedCenter[1])
    ) {
      cameraPatch.center = exactEditedCenter;
      targetCenter = exactEditedCenter;
      targetLat = exactEditedCenter[1];
    } else {
      const coordResult = await resolveCoordinateInput(draft.coords, projected);
      if (!coordResult.ok) {
        errors.coords = coordResult.error;
      } else {
        cameraPatch.center = coordResult.center;
        targetCenter = coordResult.center;
        targetLat = coordResult.center[1];
      }
    }
  }

  const supportsOrientation = snapshot.supportsOrientation ?? true;

  if (supportsOrientation && draft.dirty.bearing) {
    const bearing = parseStrictNumber(draft.bearing);
    if (bearing === null) {
      errors.bearing = { code: "invalidBearing" };
    } else {
      cameraPatch.bearing = normalizeBearingDegrees(bearing);
    }
  }

  if (supportsOrientation && draft.dirty.pitch) {
    const pitch = parseStrictNumber(draft.pitch);
    if (pitch === null || pitch < 0 || pitch > bounds.maxPitch) {
      errors.pitch = { code: "invalidPitch", max: bounds.maxPitch };
    } else {
      cameraPatch.pitch = pitch;
      targetPitch = pitch;
    }
  }

  if (draft.zoomSource === "zoom" && draft.dirty.zoom) {
    const zoom = parseStrictNumber(draft.zoom);
    if (zoom === null || zoom < bounds.minZoom || zoom > bounds.maxZoom) {
      errors.zoom = { code: "invalidZoom", min: bounds.minZoom, max: bounds.maxZoom };
    } else {
      cameraPatch.zoom = zoom;
    }
  } else if (draft.zoomSource === "altitude" && draft.dirty.altitude) {
    const resolvedMeters = resolveDraftAltitudeMeters(draft);
    const referenceElevationMeters = resolveElevationSample(snapshot.centerElevation, 0);
    const targetElevationMeters =
      targetCenter && readElevation ? readElevation(targetCenter) : referenceElevationMeters;
    if (
      referenceElevationMeters === null ||
      targetElevationMeters === null ||
      !Number.isFinite(targetElevationMeters)
    ) {
      errors.altitude = { code: "terrainElevationUnavailable" };
    } else if (resolvedMeters === null || resolvedMeters <= targetElevationMeters) {
      errors.altitude = { code: "invalidAltitude" };
    } else if (Math.abs(resolvedMeters) > MAX_CAMERA_ALTITUDE_METERS) {
      errors.altitude = { code: "altitudeOutOfRange" };
    } else if (!hasEditableCameraAltitude(snapshot) || snapshot.cameraAltitude === null) {
      errors.altitude = { code: "invalidAltitude" };
    } else {
      const computedZoom = altitudeToZoom(resolvedMeters, {
        referenceZoom: snapshot.zoom,
        referenceAltitudeMeters: snapshot.cameraAltitude,
        referenceLat: snapshot.center[1],
        referencePitch: snapshot.pitch,
        targetLat,
        targetPitch,
        referenceElevationMeters,
        targetElevationMeters,
        latitudeScaled: snapshot.latitudeScaledAltitude ?? true,
      });
      if (computedZoom === null || computedZoom < bounds.minZoom || computedZoom > bounds.maxZoom) {
        errors.altitude = { code: "altitudeOutOfRange" };
      } else {
        cameraPatch.zoom = computedZoom;
      }
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, cameraPatch };
}

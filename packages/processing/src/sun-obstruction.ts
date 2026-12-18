/**
 * Terrain obstruction of the Sun at a selected observer location and time
 * (issue #4178).
 *
 * Casts a great-circle ray from the observer along the Sun's azimuth, samples
 * ground elevations from the selected {@link TerrainElevationProvider}, and
 * estimates the local terrain horizon elevation angle with Earth curvature and
 * atmospheric refraction (`earth-curvature.ts`). Comparing that horizon angle
 * with the Sun's apparent elevation (`@geolibre/core`'s shared solar ephemeris)
 * classifies the Sun as visible, terrain-blocked, below the astronomical
 * horizon, or undetermined when elevation data is missing.
 *
 * Limited to the Sun; Moon analysis is out of scope for this module.
 */

import {
  curvatureDrop,
  EARTH_RADIUS_METERS,
  resolveCurvature,
  type CurvatureOptions,
  type ResolvedCurvature,
} from "./earth-curvature";
import {
  createTileElevationSampler,
  DEFAULT_LOS_OBSERVER_HEIGHT_METERS,
  greatCircleDistance,
  planLineOfSightSampling,
  sampleGreatCircleProfile,
  type LngLat,
  type ProfileSample,
} from "./line-of-sight";
import { sunPosition, type SunPosition } from "./solar-position";
import {
  TerrainSourceError,
  type TerrainElevationProvider,
  type TerrainElevationSourceMetadata,
} from "./terrain-source";
import {
  decodeTile,
  TERRARIUM_MAX_ZOOM,
  TERRARIUM_TILE_SIZE,
  TERRARIUM_TILE_URL,
} from "./terrain-viewshed";

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const WEB_MERCATOR_MAX_LAT = 85;
const SUN_HORIZON_TOLERANCE_DEG = 1e-6;

/** Default observer height above ground (1.7 m, matching Line of Sight). */
export const DEFAULT_SUN_OBSERVER_HEIGHT_METERS = DEFAULT_LOS_OBSERVER_HEIGHT_METERS;
/** Default distance searched along the Sun's azimuth for terrain horizon estimation (25 km). */
export const DEFAULT_SUN_OBSTRUCTION_DISTANCE_METERS = 25_000;
/** Minimum search distance along the Sun's azimuth, in metres. */
export const MIN_SUN_OBSTRUCTION_DISTANCE_METERS = 500;
/** Maximum search distance along the Sun's azimuth, in metres. */
export const MAX_SUN_OBSTRUCTION_DISTANCE_METERS = 100_000;

/** Classification of solar visibility against the surrounding terrain horizon. */
export type SunObstructionStatus = "visible" | "terrain-blocked" | "below-horizon" | "undetermined";

/** Machine-readable reason when solar terrain obstruction cannot be determined. */
export type SunObstructionUndeterminedReason =
  | "missing-observer-elevation"
  | "missing-ray-elevation"
  | "incomplete-ray-elevation"
  | "no-terrain-data"
  | "out-of-bounds";

/** A sampled terrain crest along the Sun's azimuth. */
export interface SunHorizonPoint extends LngLat {
  /** Great-circle distance from the observer, in metres. */
  distanceMeters: number;
  /** Ground elevation in metres. */
  elevationMeters: number;
  /** Apparent elevation angle above the observer's tangent plane, in degrees. */
  elevationAngleDeg: number;
}

/** Observer location and ground/eye elevation recorded with the result. */
export interface SunObstructionObserverInfo extends LngLat {
  /** Ground elevation under the observer in metres, or null when missing or not sampled. */
  groundMeters: number | null;
  /** Observer height above ground in metres. */
  heightMeters: number;
  /** Eye elevation (`groundMeters + heightMeters`), or null when ground elevation is unknown. */
  eyeMeters: number | null;
}

/** Sampling resolution and coverage metrics recorded with the result. */
export interface SunObstructionSamplingInfo {
  /** Distance sampled along the Sun's azimuth, in metres. */
  distanceMeters: number;
  /** Ground pixel resolution at the sampled zoom and mid-latitude in metres, or null if not sampled. */
  resolutionMeters: number | null;
  /** Web Mercator tile zoom sampled, or null if not sampled. */
  zoom: number | null;
  /** Total profile samples (including observer), or 0 if not sampled. */
  sampleCount: number;
  /** Non-observer ray samples with finite elevation values. */
  validSampleCount: number;
  /** Non-observer ray samples with missing (`NaN`) elevation values. */
  missingSampleCount: number;
}

/** Complete Sun terrain-obstruction evaluation with full provenance. */
export interface SunObstructionResult {
  status: SunObstructionStatus;
  /** Why `status` is `"undetermined"`, or null otherwise. */
  undeterminedReason: SunObstructionUndeterminedReason | null;
  /** Analysis instant as epoch milliseconds (UTC). */
  timestampMs: number;
  /** Analysis instant as ISO 8601 UTC string. */
  timestampIso: string;
  /** Sun position at the observer location and instant. */
  sun: SunPosition;
  /** Observer coordinates and elevation metadata. */
  observer: SunObstructionObserverInfo;
  /** Endpoint of the sampled ray along the Sun's azimuth. */
  rayEnd: LngLat;
  /** Highest terrain elevation angle sampled along the Sun's azimuth, in degrees. */
  horizonAngleDeg: number | null;
  /**
   * `sun.elevation - horizonAngleDeg` in degrees: positive when clear above the
   * terrain horizon, negative when blocked by terrain, null when undetermined
   * or below the astronomical horizon.
   */
  clearanceDeg: number | null;
  /** Terrain sample that defines `horizonAngleDeg`, if any valid ray sample exists. */
  horizonPoint: SunHorizonPoint | null;
  /** Blocking terrain crest when `status === "terrain-blocked"`, or null otherwise. */
  blockingPoint: SunHorizonPoint | null;
  /** Nearest terrain sample rising above the Sun's elevation when blocked, or null otherwise. */
  firstBlockingPoint: SunHorizonPoint | null;
  /** Sampling distance, resolution, zoom, and coverage recorded with the result. */
  sampling: SunObstructionSamplingInfo;
  /** Terrain elevation source recorded with the result. */
  terrainSource: TerrainElevationSourceMetadata;
  /** Earth curvature and refraction settings used for the evaluation. */
  curvature: ResolvedCurvature;
}

/**
 * Normalize a longitude in degrees to `[-180, 180)`.
 */
function normalizeLongitude(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/**
 * Compute the spherical destination point from `origin` along `bearingDegrees`
 * (degrees clockwise from true north) at great-circle distance `distanceMeters`.
 */
export function destinationPoint(
  origin: LngLat,
  bearingDegrees: number,
  distanceMeters: number,
  earthRadiusMeters = EARTH_RADIUS_METERS,
): LngLat {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    return { lng: normalizeLongitude(origin.lng), lat: origin.lat };
  }
  const lat1 = origin.lat * RAD;
  const lng1 = origin.lng * RAD;
  const bearing = bearingDegrees * RAD;
  const angularDistance = distanceMeters / earthRadiusMeters;
  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinD = Math.sin(angularDistance);
  const cosD = Math.cos(angularDistance);
  const sinLat2 = Math.min(1, Math.max(-1, sinLat1 * cosD + cosLat1 * sinD * Math.cos(bearing)));
  const lat2 = Math.asin(sinLat2);
  const lng2 = lng1 + Math.atan2(Math.sin(bearing) * sinD * cosLat1, cosD - sinLat1 * sinLat2);
  return {
    lng: normalizeLongitude(lng2 * DEG),
    lat: lat2 * DEG,
  };
}

/**
 * Shorten a ray if its endpoint would cross the +/-85 deg Web Mercator tile limit.
 */
function clampRayEndToMercatorBounds(
  origin: LngLat,
  bearingDegrees: number,
  requestedDistanceMeters: number,
  earthRadiusMeters: number,
): { rayEnd: LngLat; distanceMeters: number; truncated: boolean } {
  const fullEnd = destinationPoint(
    origin,
    bearingDegrees,
    requestedDistanceMeters,
    earthRadiusMeters,
  );
  if (Math.abs(fullEnd.lat) <= WEB_MERCATOR_MAX_LAT) {
    return { rayEnd: fullEnd, distanceMeters: requestedDistanceMeters, truncated: false };
  }
  let low = 0;
  let high = requestedDistanceMeters;
  for (let i = 0; i < 30; i += 1) {
    const mid = (low + high) / 2;
    const candidate = destinationPoint(origin, bearingDegrees, mid, earthRadiusMeters);
    if (Math.abs(candidate.lat) <= WEB_MERCATOR_MAX_LAT) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return {
    rayEnd: destinationPoint(origin, bearingDegrees, low, earthRadiusMeters),
    distanceMeters: low,
    truncated: true,
  };
}

export interface EvaluateSunObstructionOptions extends CurvatureOptions {
  /** Observer coordinates in WGS84 degrees. */
  observer: LngLat;
  /** Sampled elevation profile along the Sun's azimuth, starting at the observer. */
  profile: ProfileSample[];
  /** Analysis instant in epoch milliseconds (UTC). */
  timestampMs: number;
  /** Optional pre-computed Sun position; computed from `observer` and `timestampMs` if omitted. */
  sun?: SunPosition;
  /** Observer eye height above ground in metres. Defaults to 1.7 m. */
  observerHeightMeters?: number;
  /** Provenance metadata for the terrain source that produced `profile`. */
  terrainSource: TerrainElevationSourceMetadata;
  /** Planned sampling distance in metres (defaults to profile length). */
  samplingDistanceMeters?: number;
  /** Ground pixel resolution of the sampled tiles in metres, or null if not sampled. */
  samplingResolutionMeters?: number | null;
  /** Slippy-map tile zoom used for sampling, or null if not sampled. */
  samplingZoom?: number | null;
  /** Endpoint of the ray along the Sun's azimuth (defaults to last profile sample or destinationPoint). */
  rayEnd?: LngLat;
  /** True when the ray was truncated at the Web Mercator latitude limit. */
  rayTruncated?: boolean;
}

/**
 * Pure classification of Sun visibility against a sampled terrain elevation
 * profile along the Sun's azimuth.
 */
export function evaluateSunObstruction(
  options: EvaluateSunObstructionOptions,
): SunObstructionResult {
  const {
    observer,
    profile,
    timestampMs,
    terrainSource,
    samplingResolutionMeters = null,
    samplingZoom = null,
    rayTruncated = false,
  } = options;
  const resolvedCurvature = resolveCurvature(options);
  const heightMeters =
    typeof options.observerHeightMeters === "number" &&
    Number.isFinite(options.observerHeightMeters)
      ? Math.max(0, options.observerHeightMeters)
      : DEFAULT_SUN_OBSERVER_HEIGHT_METERS;
  const sun = options.sun ?? sunPosition(timestampMs, observer.lat, observer.lng);
  const timestampIso = new Date(timestampMs).toISOString();

  const lastSample = profile.length > 0 ? profile[profile.length - 1] : null;
  const distanceMeters =
    typeof options.samplingDistanceMeters === "number" &&
    Number.isFinite(options.samplingDistanceMeters) &&
    options.samplingDistanceMeters >= 0
      ? options.samplingDistanceMeters
      : lastSample
        ? lastSample.distance
        : DEFAULT_SUN_OBSTRUCTION_DISTANCE_METERS;
  const rayEnd =
    options.rayEnd ??
    (lastSample
      ? { lng: lastSample.lng, lat: lastSample.lat }
      : destinationPoint(
          observer,
          sun.azimuth,
          distanceMeters,
          resolvedCurvature.earthRadiusMeters,
        ));

  const observerGround =
    profile.length > 0 && Number.isFinite(profile[0].elevation) ? profile[0].elevation : null;
  const observerEye = observerGround !== null ? observerGround + heightMeters : null;
  const observerInfo: SunObstructionObserverInfo = {
    lng: observer.lng,
    lat: observer.lat,
    groundMeters: observerGround,
    heightMeters,
    eyeMeters: observerEye,
  };

  const drop = (distance: number) =>
    resolvedCurvature.curvature
      ? curvatureDrop(
          distance,
          resolvedCurvature.refractionCoefficient,
          resolvedCurvature.earthRadiusMeters,
        )
      : 0;

  let validSampleCount = 0;
  let missingSampleCount = 0;
  let horizonPoint: SunHorizonPoint | null = null;
  let firstBlockingPoint: SunHorizonPoint | null = null;

  if (profile.length >= 2 && observerEye !== null) {
    for (let i = 1; i < profile.length; i += 1) {
      const sample = profile[i];
      if (!Number.isFinite(sample.distance) || sample.distance <= 0) continue;
      if (!Number.isFinite(sample.elevation)) {
        missingSampleCount += 1;
        continue;
      }
      validSampleCount += 1;
      const apparentElevation = sample.elevation - drop(sample.distance);
      const angleDeg = Math.atan2(apparentElevation - observerEye, sample.distance) * DEG;
      const point: SunHorizonPoint = {
        lng: sample.lng,
        lat: sample.lat,
        distanceMeters: sample.distance,
        elevationMeters: sample.elevation,
        elevationAngleDeg: angleDeg,
      };
      if (horizonPoint === null || angleDeg > horizonPoint.elevationAngleDeg) {
        horizonPoint = point;
      }
      if (firstBlockingPoint === null && angleDeg > sun.elevation + SUN_HORIZON_TOLERANCE_DEG) {
        firstBlockingPoint = point;
      }
    }
  } else if (profile.length >= 2) {
    for (let i = 1; i < profile.length; i += 1) {
      const sample = profile[i];
      if (!Number.isFinite(sample.distance) || sample.distance <= 0) continue;
      if (Number.isFinite(sample.elevation)) validSampleCount += 1;
      else missingSampleCount += 1;
    }
  }

  const sampling: SunObstructionSamplingInfo = {
    distanceMeters,
    resolutionMeters: samplingResolutionMeters,
    zoom: samplingZoom,
    sampleCount: profile.length,
    validSampleCount,
    missingSampleCount,
  };

  const base = {
    timestampMs,
    timestampIso,
    sun,
    observer: observerInfo,
    rayEnd,
    sampling,
    terrainSource: { ...terrainSource },
    curvature: resolvedCurvature,
  };

  if (sun.elevation <= 0) {
    return {
      ...base,
      status: "below-horizon",
      undeterminedReason: null,
      horizonAngleDeg: horizonPoint ? horizonPoint.elevationAngleDeg : null,
      clearanceDeg: null,
      horizonPoint,
      blockingPoint: null,
      firstBlockingPoint: null,
    };
  }

  if (profile.length < 2) {
    return {
      ...base,
      status: "undetermined",
      undeterminedReason: "no-terrain-data",
      horizonAngleDeg: null,
      clearanceDeg: null,
      horizonPoint: null,
      blockingPoint: null,
      firstBlockingPoint: null,
    };
  }

  if (observerGround === null) {
    return {
      ...base,
      status: "undetermined",
      undeterminedReason: "missing-observer-elevation",
      horizonAngleDeg: null,
      clearanceDeg: null,
      horizonPoint: null,
      blockingPoint: null,
      firstBlockingPoint: null,
    };
  }

  if (validSampleCount === 0 || horizonPoint === null) {
    return {
      ...base,
      status: "undetermined",
      undeterminedReason: "missing-ray-elevation",
      horizonAngleDeg: null,
      clearanceDeg: null,
      horizonPoint: null,
      blockingPoint: null,
      firstBlockingPoint: null,
    };
  }

  // A verified terrain ridge rising above the Sun guarantees obstruction even
  // if distant samples beyond the ridge are missing.
  if (horizonPoint.elevationAngleDeg > sun.elevation + SUN_HORIZON_TOLERANCE_DEG) {
    return {
      ...base,
      status: "terrain-blocked",
      undeterminedReason: null,
      horizonAngleDeg: horizonPoint.elevationAngleDeg,
      clearanceDeg: sun.elevation - horizonPoint.elevationAngleDeg,
      horizonPoint,
      blockingPoint: horizonPoint,
      firstBlockingPoint: firstBlockingPoint ?? horizonPoint,
    };
  }

  // Without a blocking ridge, any missing elevation data along the ray means
  // an unmeasured mountain could still block the Sun.
  if (missingSampleCount > 0) {
    return {
      ...base,
      status: "undetermined",
      undeterminedReason: "incomplete-ray-elevation",
      horizonAngleDeg: horizonPoint.elevationAngleDeg,
      clearanceDeg: null,
      horizonPoint,
      blockingPoint: null,
      firstBlockingPoint: null,
    };
  }

  if (rayTruncated) {
    return {
      ...base,
      status: "undetermined",
      undeterminedReason: "out-of-bounds",
      horizonAngleDeg: horizonPoint.elevationAngleDeg,
      clearanceDeg: null,
      horizonPoint,
      blockingPoint: null,
      firstBlockingPoint: null,
    };
  }

  return {
    ...base,
    status: "visible",
    undeterminedReason: null,
    horizonAngleDeg: horizonPoint.elevationAngleDeg,
    clearanceDeg: sun.elevation - horizonPoint.elevationAngleDeg,
    horizonPoint,
    blockingPoint: null,
    firstBlockingPoint: null,
  };
}

export interface AnalyzeSunObstructionOptions extends CurvatureOptions {
  /** Observer coordinates in WGS84 degrees. */
  observer: LngLat;
  /** Analysis instant as a Date or UTC epoch milliseconds. */
  date: Date | number;
  /** Observer height above ground in metres. Defaults to 1.7 m. */
  observerHeightMeters?: number;
  /** Search radius along the Sun's azimuth in metres. Defaults to 25,000 m. */
  maxDistanceMeters?: number;
  /** Configurable elevation provider (takes precedence over `tileUrl`). */
  terrainSource?: TerrainElevationProvider;
  /** Fallback tile URL template when `terrainSource` is omitted. */
  tileUrl?: string;
  /** Maximum terrain tiles to fetch along the azimuth ray. */
  maxTiles?: number;
  /** Optional abort signal to cancel in-flight tile requests. */
  signal?: AbortSignal;
}

/**
 * Fetch terrain elevations along the Sun's azimuth from `observer` at `date`
 * and determine whether the Sun is visible, blocked by terrain, below the
 * astronomical horizon, or undetermined because elevation data is missing.
 *
 * Returns `null` only when aborted via `signal` or given non-finite inputs.
 * Fatal source errors (`TerrainSourceError`) propagate to the caller.
 */
export async function analyzeSunObstruction(
  options: AnalyzeSunObstructionOptions,
): Promise<SunObstructionResult | null> {
  const {
    observer,
    date,
    observerHeightMeters = DEFAULT_SUN_OBSERVER_HEIGHT_METERS,
    terrainSource,
    tileUrl = TERRARIUM_TILE_URL,
    maxTiles,
    signal,
  } = options;
  const timestampMs = typeof date === "number" ? date : date.getTime();
  if (
    signal?.aborted ||
    !Number.isFinite(timestampMs) ||
    !Number.isFinite(observer.lng) ||
    !Number.isFinite(observer.lat) ||
    Math.abs(observer.lat) > 90
  ) {
    return null;
  }

  const resolvedCurvature = resolveCurvature(options);
  const requestedDistance =
    typeof options.maxDistanceMeters === "number" && Number.isFinite(options.maxDistanceMeters)
      ? Math.min(
          MAX_SUN_OBSTRUCTION_DISTANCE_METERS,
          Math.max(MIN_SUN_OBSTRUCTION_DISTANCE_METERS, options.maxDistanceMeters),
        )
      : DEFAULT_SUN_OBSTRUCTION_DISTANCE_METERS;
  const terrainSourceMeta: TerrainElevationSourceMetadata = terrainSource
    ? { ...terrainSource.metadata }
    : { identifier: "terrarium", urlTemplate: tileUrl };
  const sun = sunPosition(timestampMs, observer.lat, observer.lng);

  // Short-circuit when the Sun is already below the astronomical horizon so
  // nighttime scrubbing does not issue unnecessary elevation tile fetches.
  if (sun.elevation <= 0) {
    return evaluateSunObstruction({
      observer,
      profile: [],
      timestampMs,
      sun,
      observerHeightMeters,
      terrainSource: terrainSourceMeta,
      samplingDistanceMeters: requestedDistance,
      samplingResolutionMeters: null,
      samplingZoom: null,
      ...resolvedCurvature,
    });
  }

  // Web Mercator elevation tiles stop at +/-85 degrees latitude.
  if (Math.abs(observer.lat) > WEB_MERCATOR_MAX_LAT) {
    return {
      ...evaluateSunObstruction({
        observer,
        profile: [],
        timestampMs,
        sun,
        observerHeightMeters,
        terrainSource: terrainSourceMeta,
        samplingDistanceMeters: requestedDistance,
        samplingResolutionMeters: null,
        samplingZoom: null,
        ...resolvedCurvature,
      }),
      status: "undetermined",
      undeterminedReason: "out-of-bounds",
    };
  }

  const clamped = clampRayEndToMercatorBounds(
    observer,
    sun.azimuth,
    requestedDistance,
    resolvedCurvature.earthRadiusMeters,
  );
  if (clamped.distanceMeters < MIN_SUN_OBSTRUCTION_DISTANCE_METERS) {
    return {
      ...evaluateSunObstruction({
        observer,
        profile: [],
        timestampMs,
        sun,
        observerHeightMeters,
        terrainSource: terrainSourceMeta,
        samplingDistanceMeters: clamped.distanceMeters,
        samplingResolutionMeters: null,
        samplingZoom: null,
        rayEnd: clamped.rayEnd,
        ...resolvedCurvature,
      }),
      status: "undetermined",
      undeterminedReason: "out-of-bounds",
    };
  }

  const tileSize = terrainSource?.tileSize ?? TERRARIUM_TILE_SIZE;
  const maxZoom = terrainSource?.maxZoom ?? TERRARIUM_MAX_ZOOM;
  const plan = planLineOfSightSampling(observer, clamped.rayEnd, maxTiles, maxZoom, tileSize);
  const tiles = new Map<string, Float32Array>();

  await Promise.all(
    [...plan.tiles].map(async (key) => {
      const [xStr, yStr] = key.split("/");
      const tile = terrainSource
        ? await terrainSource
            .fetchTile(plan.zoom, Number(xStr), Number(yStr), signal)
            .catch((error: unknown) => {
              if (error instanceof TerrainSourceError) throw error;
              return null;
            })
        : await decodeTile(
            tileUrl.replace("{z}", String(plan.zoom)).replace("{x}", xStr).replace("{y}", yStr),
            signal,
          );
      if (!tile || tile.width !== tileSize || tile.height !== tileSize) {
        return;
      }
      tiles.set(key, tile.values);
    }),
  );

  if (signal?.aborted) return null;

  if (tiles.size === 0) {
    return evaluateSunObstruction({
      observer,
      profile: [],
      timestampMs,
      sun,
      observerHeightMeters,
      terrainSource: terrainSourceMeta,
      samplingDistanceMeters: greatCircleDistance(observer, clamped.rayEnd),
      samplingResolutionMeters: plan.resolutionMeters,
      samplingZoom: plan.zoom,
      rayEnd: clamped.rayEnd,
      ...resolvedCurvature,
    });
  }

  const elevationAt = createTileElevationSampler(plan.zoom, tiles, tileSize);
  const samples = sampleGreatCircleProfile(
    observer,
    clamped.rayEnd,
    plan.points.length,
    elevationAt,
  );

  return evaluateSunObstruction({
    observer,
    profile: samples,
    timestampMs,
    sun,
    observerHeightMeters,
    terrainSource: terrainSourceMeta,
    samplingDistanceMeters: samples[samples.length - 1]?.distance ?? clamped.distanceMeters,
    samplingResolutionMeters: plan.resolutionMeters,
    samplingZoom: plan.zoom,
    rayEnd: clamped.rayEnd,
    rayTruncated: clamped.truncated,
    ...resolvedCurvature,
  });
}

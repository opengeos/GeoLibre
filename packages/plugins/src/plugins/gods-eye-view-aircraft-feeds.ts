import type { CzmlPacket } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { isViteDevServer, type CzmlTimeWindow } from "./gods-eye-view-feeds";
import type { GodsEyeViewFeedPayload } from "./gods-eye-view-catalog-feeds";
import { aircraftOrientationQuaternion, getAircraftModelUri } from "./gods-eye-view-aircraft-model";

export const OPEN_SKY_EDGE_URL = "https://tiles.geolibre.app/opensky/states";
export const ADSB_LOL_EDGE_URL = "https://tiles.geolibre.app/adsb-lol/military";
export const OPEN_SKY_DEV_URL = "/opensky/states";
export const ADSB_LOL_DEV_URL = "/adsb-lol/military";
export const ADSBDB_EDGE_BASE = "https://tiles.geolibre.app/adsbdb/aircraft";
export const ADSBDB_DEV_BASE = "/adsbdb/aircraft";
export const AIRCRAFT_ENRICHMENT_BUDGET = 8;

/** How flights render on the globe: plain points, nearest 3D models, or all (capped). */
export const AIRCRAFT_MODEL_MODES = ["off", "proximity", "all"] as const;
export type AircraftModelMode = (typeof AIRCRAFT_MODEL_MODES)[number];
export const AIRCRAFT_MODEL_PROXIMITY_LIMIT = 40;
export const AIRCRAFT_MODEL_ALL_LIMIT = 250;

/**
 * Short per-fetcher observation caches (below each feed's refresh interval) so
 * switching 3D model modes or panning in proximity mode rebuilds CZML packets
 * instantaneously without re-querying upstream rate-limited endpoints.
 */
export const OPEN_SKY_CACHE_MS = 25_000;
export const ADSB_LOL_CACHE_MS = 12_000;

const AIRCRAFT_MODEL_MINIMUM_PIXEL_SIZE = 28;
const AIRCRAFT_MODEL_MAXIMUM_SCALE = 20_000;
const AIRCRAFT_MODEL_COLOR_BLEND_AMOUNT = 0.65;
const MIN_VELOCITY_ORIENTATION_SPEED_MPS = 1;

const EARTH_RADIUS_METERS = 6_378_137;
const KNOTS_TO_METERS_PER_SECOND = 0.514444;
const FEET_TO_METERS = 0.3048;
const FEET_PER_MINUTE_TO_METERS_PER_SECOND = FEET_TO_METERS / 60;
const ENRICHMENT_TTL_MS = 24 * 60 * 60_000;

interface CachedAircraftObservations {
  expiresAt: number;
  fetchedAtMs: number;
  observations: AircraftObservation[];
}

// Isolated per fetcher so injected test fetchers never share cached snapshots.
const aircraftFeedCaches = new WeakMap<
  typeof fetch,
  Map<"opensky" | "military", CachedAircraftObservations>
>();

export interface AircraftObservation {
  id: string;
  longitude: number;
  latitude: number;
  altitudeM: number;
  speedMps: number;
  courseDeg: number;
  observedAtMs: number;
  onGround: boolean;
  callsign?: string;
  originCountry?: string;
  verticalRateMps?: number;
  typeCode?: string;
  registration?: string;
  operator?: string;
}

interface AircraftEnrichment {
  typeCode?: string;
  registration?: string;
  manufacturer?: string;
  model?: string;
}

interface CachedEnrichment {
  expiresAt: number;
  value: AircraftEnrichment | null;
}

const enrichmentCache = new Map<string, CachedEnrichment>();

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function normalizeOpenSkyAircraft(
  row: unknown,
  snapshotTimeMs: number,
): AircraftObservation | null {
  if (!Array.isArray(row)) return null;
  const id = text(row[0])?.toLowerCase();
  const longitude = finite(row[5]);
  const latitude = finite(row[6]);
  if (!id || longitude === null || latitude === null) return null;
  const contactSeconds = finite(row[4]) ?? finite(row[3]);
  const altitudeM = finite(row[13]) ?? finite(row[7]) ?? 0;
  const speedMps = Math.max(0, finite(row[9]) ?? 0);
  const courseDeg = (((finite(row[10]) ?? 0) % 360) + 360) % 360;
  return {
    id,
    longitude,
    latitude,
    altitudeM,
    speedMps,
    courseDeg,
    observedAtMs: contactSeconds === null ? snapshotTimeMs : contactSeconds * 1000,
    onGround: row[8] === true,
    ...(text(row[1]) ? { callsign: text(row[1]) } : {}),
    ...(text(row[2]) ? { originCountry: text(row[2]) } : {}),
    ...(finite(row[11]) !== null ? { verticalRateMps: finite(row[11]) as number } : {}),
  };
}

export function normalizeAdsbLolAircraft(
  row: unknown,
  snapshotTimeMs: number,
): AircraftObservation | null {
  if (!row || typeof row !== "object") return null;
  const aircraft = row as Record<string, unknown>;
  const id = text(aircraft.hex)?.replace(/^~/, "").toLowerCase();
  const longitude = finite(aircraft.lon);
  const latitude = finite(aircraft.lat);
  if (!id || longitude === null || latitude === null) return null;
  const seenSeconds = finite(aircraft.seen_pos) ?? finite(aircraft.seen) ?? 0;
  const altitudeFeet = finite(aircraft.alt_geom) ?? finite(aircraft.alt_baro) ?? 0;
  return {
    id,
    longitude,
    latitude,
    altitudeM: altitudeFeet * FEET_TO_METERS,
    speedMps: Math.max(0, (finite(aircraft.gs) ?? 0) * KNOTS_TO_METERS_PER_SECOND),
    courseDeg: (((finite(aircraft.track) ?? 0) % 360) + 360) % 360,
    observedAtMs: snapshotTimeMs - Math.max(0, seenSeconds) * 1000,
    onGround: aircraft.alt_baro === "ground",
    ...(text(aircraft.flight) ? { callsign: text(aircraft.flight) } : {}),
    ...(finite(aircraft.baro_rate) !== null
      ? {
          verticalRateMps:
            (finite(aircraft.baro_rate) as number) * FEET_PER_MINUTE_TO_METERS_PER_SECOND,
        }
      : {}),
    ...(text(aircraft.t) ? { typeCode: text(aircraft.t) } : {}),
    ...(text(aircraft.r) ? { registration: text(aircraft.r) } : {}),
    ...(text(aircraft.ownOp) ? { operator: text(aircraft.ownOp) } : {}),
  };
}

/** Advance a WGS84 point along a great-circle course for dead reckoning. */
export function predictAircraftPosition(
  aircraft: AircraftObservation,
  elapsedSeconds: number,
): [longitude: number, latitude: number, altitude: number] {
  const seconds = Math.max(0, elapsedSeconds);
  const angularDistance = (aircraft.speedMps * seconds) / EARTH_RADIUS_METERS;
  const bearing = (aircraft.courseDeg * Math.PI) / 180;
  const latitude = (aircraft.latitude * Math.PI) / 180;
  const longitude = (aircraft.longitude * Math.PI) / 180;
  const predictedLatitude = Math.asin(
    Math.sin(latitude) * Math.cos(angularDistance) +
      Math.cos(latitude) * Math.sin(angularDistance) * Math.cos(bearing),
  );
  const predictedLongitude =
    longitude +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(latitude),
      Math.cos(angularDistance) - Math.sin(latitude) * Math.sin(predictedLatitude),
    );
  const longitudeDeg = (((((predictedLongitude * 180) / Math.PI + 180) % 360) + 360) % 360) - 180;
  return [
    longitudeDeg,
    (predictedLatitude * 180) / Math.PI,
    Math.max(0, aircraft.altitudeM + (aircraft.verticalRateMps ?? 0) * seconds),
  ];
}

function aircraftProperties(aircraft: AircraftObservation, enrichment?: AircraftEnrichment) {
  return {
    icao24: aircraft.id,
    ...(aircraft.callsign ? { callsign: aircraft.callsign } : {}),
    ...(aircraft.originCountry ? { originCountry: aircraft.originCountry } : {}),
    ...(aircraft.registration || enrichment?.registration
      ? { registration: aircraft.registration ?? enrichment?.registration }
      : {}),
    ...(aircraft.typeCode || enrichment?.typeCode
      ? { typeCode: aircraft.typeCode ?? enrichment?.typeCode }
      : {}),
    ...(aircraft.operator ? { operator: aircraft.operator } : {}),
    ...(enrichment?.manufacturer ? { manufacturer: enrichment.manufacturer } : {}),
    ...(enrichment?.model ? { model: enrichment.model } : {}),
    altitudeM: Math.round(aircraft.altitudeM),
    speedMps: Math.round(aircraft.speedMps * 10) / 10,
    courseDeg: Math.round(aircraft.courseDeg),
    onGround: aircraft.onGround,
    observedAt: new Date(aircraft.observedAtMs).toISOString(),
  };
}

const DEG_TO_RAD = Math.PI / 180;

/** Monotonic great-circle distance score (haversine `a` in `[0, 1]`) honoring antimeridian wrap. */
function greatCircleDistanceScore(
  longitude: number,
  latitude: number,
  centerLon: number,
  centerLat: number,
): number {
  const dLat = (latitude - centerLat) * DEG_TO_RAD;
  const dLon = wrappedLongitudeDelta(longitude, centerLon) * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  return (
    sinLat * sinLat +
    Math.cos(latitude * DEG_TO_RAD) * Math.cos(centerLat * DEG_TO_RAD) * sinLon * sinLon
  );
}

interface PositionedAircraft {
  aircraft: AircraftObservation;
  ageSeconds: number;
  current: [longitude: number, latitude: number, altitude: number];
}

function selectModelAircraftIdsFromPositions(
  entries: readonly PositionedAircraft[],
  mode: AircraftModelMode,
  bounds: [number, number, number, number] | null,
): Set<string> {
  if (mode === "off" || entries.length === 0) return new Set();
  const limit = mode === "proximity" ? AIRCRAFT_MODEL_PROXIMITY_LIMIT : AIRCRAFT_MODEL_ALL_LIMIT;
  if (entries.length <= limit) return new Set(entries.map((entry) => entry.aircraft.id));
  const [centerLon, centerLat] = viewportCenter(bounds);
  return new Set(
    entries
      .map((entry) => ({
        id: entry.aircraft.id,
        score: greatCircleDistanceScore(entry.current[0], entry.current[1], centerLon, centerLat),
      }))
      .sort((a, b) => a.score - b.score)
      .slice(0, limit)
      .map((entry) => entry.id),
  );
}

/**
 * Choose which aircraft render as 3D models in this snapshot.
 *
 * In `proximity` mode, the nearest {@link AIRCRAFT_MODEL_PROXIMITY_LIMIT}
 * aircraft to the viewport center (by great-circle distance) get 3D models; in
 * `all` mode, up to {@link AIRCRAFT_MODEL_ALL_LIMIT} aircraft get 3D models
 * (prioritized nearest to the viewport center to keep GPU draw calls bounded
 * on global snapshots). When `now` is provided, aircraft are ranked by their
 * age-advanced rendered positions.
 */
export function selectModelAircraftIds(
  observations: readonly AircraftObservation[],
  mode: AircraftModelMode,
  bounds: [number, number, number, number] | null,
  now?: Date,
): Set<string> {
  const entries: PositionedAircraft[] = observations.map((aircraft) => {
    const ageSeconds = now
      ? Math.max(0, Math.min(120, (now.getTime() - aircraft.observedAtMs) / 1000))
      : 0;
    const current: [number, number, number] = now
      ? predictAircraftPosition(aircraft, ageSeconds)
      : [aircraft.longitude, aircraft.latitude, aircraft.altitudeM];
    return { aircraft, ageSeconds, current };
  });
  return selectModelAircraftIdsFromPositions(entries, mode, bounds);
}

export function aircraftToCzml(
  observations: readonly AircraftObservation[],
  now: Date,
  options: {
    name: string;
    idPrefix: string;
    color: [number, number, number, number];
    coastSeconds: number;
    enrichment?: ReadonlyMap<string, AircraftEnrichment>;
    modelMode?: AircraftModelMode;
    bounds?: [number, number, number, number] | null;
  },
): GodsEyeViewFeedPayload {
  const positioned: PositionedAircraft[] = observations.map((aircraft) => {
    const ageSeconds = Math.max(0, Math.min(120, (now.getTime() - aircraft.observedAtMs) / 1000));
    return {
      aircraft,
      ageSeconds,
      current: predictAircraftPosition(aircraft, ageSeconds),
    };
  });
  const modelIds = selectModelAircraftIdsFromPositions(
    positioned,
    options.modelMode ?? "off",
    options.bounds ?? null,
  );
  const modelUri = modelIds.size > 0 ? getAircraftModelUri() : null;
  const packets: CzmlPacket[] = [
    {
      id: "document",
      name: options.name,
      version: "1.0",
      clock: {
        interval: `${now.toISOString()}/${new Date(
          now.getTime() + options.coastSeconds * 1000,
        ).toISOString()}`,
        currentTime: now.toISOString(),
        multiplier: 1,
        range: "CLAMPED",
        step: "SYSTEM_CLOCK_MULTIPLIER",
      },
    },
  ];
  const features: FeatureCollection["features"] = [];
  for (const { aircraft, ageSeconds, current } of positioned) {
    const future = predictAircraftPosition(aircraft, ageSeconds + options.coastSeconds);
    const properties = aircraftProperties(aircraft, options.enrichment?.get(aircraft.id));
    const id = `${options.idPrefix}-${aircraft.id}`;
    const useModel = modelUri !== null && modelIds.has(aircraft.id);
    // Cesium's `velocityReference` produces a degenerate orientation when the
    // sampled start and end positions coincide; fall back to a static heading
    // quaternion for stationary aircraft or zero-length coast intervals.
    const hasDistinctFuturePosition =
      current[0] !== future[0] || current[1] !== future[1] || current[2] !== future[2];
    const isMoving =
      aircraft.speedMps >= MIN_VELOCITY_ORIENTATION_SPEED_MPS && hasDistinctFuturePosition;
    packets.push({
      id,
      name: aircraft.callsign ?? aircraft.registration ?? aircraft.id.toUpperCase(),
      availability: `${now.toISOString()}/${new Date(
        now.getTime() + options.coastSeconds * 1000,
      ).toISOString()}`,
      position: {
        epoch: now.toISOString(),
        cartographicDegrees: [0, ...current, options.coastSeconds, ...future],
        interpolationAlgorithm: "LINEAR",
        interpolationDegree: 1,
      },
      properties,
      ...(useModel
        ? {
            orientation: isMoving
              ? { velocityReference: "#position" }
              : {
                  unitQuaternion: aircraftOrientationQuaternion(
                    current[0],
                    current[1],
                    aircraft.courseDeg,
                  ),
                },
            model: {
              gltf: modelUri,
              scale: 1,
              minimumPixelSize: AIRCRAFT_MODEL_MINIMUM_PIXEL_SIZE,
              maximumScale: AIRCRAFT_MODEL_MAXIMUM_SCALE,
              color: { rgba: options.color },
              colorBlendMode: "MIX",
              colorBlendAmount: AIRCRAFT_MODEL_COLOR_BLEND_AMOUNT,
            },
          }
        : {
            point: {
              pixelSize: aircraft.onGround ? 5 : 7,
              color: { rgba: options.color },
              outlineColor: { rgba: [0, 0, 0, 190] },
              outlineWidth: 1,
            },
          }),
    });
    features.push({
      type: "Feature",
      id,
      geometry: { type: "Point", coordinates: current },
      properties,
    });
  }
  return { packets, attributes: { type: "FeatureCollection", features } };
}

export function viewportCenter(bounds: [number, number, number, number] | null): [number, number] {
  if (!bounds) return [0, 0];
  const [west, south, east, north] = bounds;
  const unwrappedEast = east < west ? east + 360 : east;
  return [(((west + unwrappedEast) / 2 + 180) % 360) - 180, (south + north) / 2];
}

export function wrappedLongitudeDelta(longitude: number, center: number): number {
  return ((longitude - center + 540) % 360) - 180;
}

function readCachedObservations(
  fetcher: typeof fetch,
  kind: "opensky" | "military",
): { observations: AircraftObservation[]; fetchedAtMs: number } | null {
  const entry = aircraftFeedCaches.get(fetcher)?.get(kind);
  return entry && entry.expiresAt > Date.now()
    ? { observations: entry.observations, fetchedAtMs: entry.fetchedAtMs }
    : null;
}

function writeCachedObservations(
  fetcher: typeof fetch,
  kind: "opensky" | "military",
  observations: AircraftObservation[],
  ttlMs: number,
  fetchedAtMs: number,
): void {
  let cache = aircraftFeedCaches.get(fetcher);
  if (!cache) {
    cache = new Map();
    aircraftFeedCaches.set(fetcher, cache);
  }
  cache.set(kind, { expiresAt: fetchedAtMs + ttlMs, fetchedAtMs, observations });
}

async function enrichAircraft(
  observations: readonly AircraftObservation[],
  bounds: [number, number, number, number] | null,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Map<string, AircraftEnrichment>> {
  const now = Date.now();
  const [centerLon, centerLat] = viewportCenter(bounds);
  const candidates = observations
    .filter((aircraft) => /^[0-9a-f]{6}$/.test(aircraft.id))
    .sort(
      (a, b) =>
        greatCircleDistanceScore(a.longitude, a.latitude, centerLon, centerLat) -
        greatCircleDistanceScore(b.longitude, b.latitude, centerLon, centerLat),
    )
    .slice(0, AIRCRAFT_ENRICHMENT_BUDGET);
  const values = new Map<string, AircraftEnrichment>();
  await Promise.all(
    candidates.map(async (aircraft) => {
      const cached = enrichmentCache.get(aircraft.id);
      if (cached && cached.expiresAt > now) {
        if (cached.value) values.set(aircraft.id, cached.value);
        return;
      }
      try {
        const base = isViteDevServer() ? ADSBDB_DEV_BASE : ADSBDB_EDGE_BASE;
        const response = await fetcher(`${base}/${aircraft.id}`, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as {
          response?: { aircraft?: Record<string, unknown> };
        };
        const source = payload.response?.aircraft;
        const value: AircraftEnrichment | null = source
          ? {
              ...(text(source.icao_type) ? { typeCode: text(source.icao_type) } : {}),
              ...(text(source.registration) ? { registration: text(source.registration) } : {}),
              ...(text(source.manufacturer) ? { manufacturer: text(source.manufacturer) } : {}),
              ...(text(source.type) ? { model: text(source.type) } : {}),
            }
          : null;
        enrichmentCache.set(aircraft.id, {
          value,
          expiresAt: now + ENRICHMENT_TTL_MS,
        });
        if (value) values.set(aircraft.id, value);
      } catch (error) {
        if (signal?.aborted) throw error;
        // A transport error, throttle, or upstream outage is not a confirmed
        // negative lookup. Leave it uncached so the next feed refresh retries.
      }
    }),
  );
  return values;
}

export function buildAircraftFeedUrl(
  kind: "opensky" | "military",
  dev = isViteDevServer(),
): string {
  if (kind === "opensky") return dev ? OPEN_SKY_DEV_URL : OPEN_SKY_EDGE_URL;
  return dev ? ADSB_LOL_DEV_URL : ADSB_LOL_EDGE_URL;
}

export async function fetchOpenSkyCzml(
  window: CzmlTimeWindow,
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    bounds?: [number, number, number, number] | null;
    modelMode?: AircraftModelMode;
  } = {},
): Promise<GodsEyeViewFeedPayload> {
  const fetcher = options.fetch ?? fetch;
  const cached = readCachedObservations(fetcher, "opensky");
  let observations = cached?.observations ?? null;
  let fetchedAtMs = cached?.fetchedAtMs ?? 0;
  if (!observations) {
    const response = await fetcher(buildAircraftFeedUrl("opensky"), {
      signal: options.signal,
    });
    if (!response.ok) throw new Error(`OpenSky feed failed (${response.status})`);
    const payload = (await response.json()) as {
      time?: unknown;
      states?: unknown;
    };
    if (!Array.isArray(payload.states)) throw new Error("OpenSky returned a malformed response");
    const snapshotTimeMs =
      (finite(payload.time) ?? (window.current?.getTime() ?? Date.now()) / 1000) * 1000;
    observations = payload.states.flatMap((row) => {
      const value = normalizeOpenSkyAircraft(row, snapshotTimeMs);
      return value ? [value] : [];
    });
    fetchedAtMs = Date.now();
    writeCachedObservations(fetcher, "opensky", observations, OPEN_SKY_CACHE_MS, fetchedAtMs);
  }
  const enrichment = await enrichAircraft(
    observations,
    options.bounds ?? null,
    fetcher,
    options.signal,
  );
  const result = aircraftToCzml(observations, window.current ?? new Date(), {
    name: "Live Flights",
    idPrefix: "opensky",
    color: [53, 208, 255, 255],
    coastSeconds: 45,
    enrichment,
    modelMode: options.modelMode,
    bounds: options.bounds,
  });
  return { ...result, fetchedAt: new Date(fetchedAtMs) };
}

export async function fetchMilitaryFlightsCzml(
  window: CzmlTimeWindow,
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    bounds?: [number, number, number, number] | null;
    modelMode?: AircraftModelMode;
  } = {},
): Promise<GodsEyeViewFeedPayload> {
  const fetcher = options.fetch ?? fetch;
  const cached = readCachedObservations(fetcher, "military");
  let observations = cached?.observations ?? null;
  let fetchedAtMs = cached?.fetchedAtMs ?? 0;
  if (!observations) {
    const response = await fetcher(buildAircraftFeedUrl("military"), {
      signal: options.signal,
    });
    if (!response.ok) throw new Error(`adsb.lol feed failed (${response.status})`);
    const payload = (await response.json()) as {
      now?: unknown;
      total?: unknown;
      ac?: unknown;
    };
    if (!Array.isArray(payload.ac)) throw new Error("adsb.lol returned a malformed response");
    const nowValue = finite(payload.now);
    const snapshotTimeMs =
      nowValue === null
        ? (window.current?.getTime() ?? Date.now())
        : nowValue > 1e12
          ? nowValue
          : nowValue * 1000;
    observations = payload.ac.flatMap((row) => {
      const value = normalizeAdsbLolAircraft(row, snapshotTimeMs);
      return value ? [value] : [];
    });
    fetchedAtMs = Date.now();
    writeCachedObservations(fetcher, "military", observations, ADSB_LOL_CACHE_MS, fetchedAtMs);
  }
  const enrichment = await enrichAircraft(
    observations,
    options.bounds ?? null,
    fetcher,
    options.signal,
  );
  const result = aircraftToCzml(observations, window.current ?? new Date(), {
    name: "Military Flights",
    idPrefix: "adsblol",
    color: [255, 179, 0, 255],
    coastSeconds: 30,
    enrichment,
    modelMode: options.modelMode,
    bounds: options.bounds,
  });
  return { ...result, fetchedAt: new Date(fetchedAtMs) };
}

/**
 * Universal Streaming / Digital Twin Layer Primitive (Pillar 4.2).
 *
 * Pure-TypeScript core state machine for real-time geospatial feeds over
 * WebSocket, Server-Sent Events (SSE), MQTT, and OGC SensorThings API:
 * - Bounded per-entity ring-buffered trails (`StreamingRingBuffer`)
 * - Live temporal sliding-window filtering
 * - Polygon & radius geofence enter / exit alert evaluation
 * - Zero-dependency payload normalizers for all four streaming protocols
 */

import type { Feature, FeatureCollection, LineString, Point, Position } from "geojson";

export const STREAMING_PROTOCOLS = ["websocket", "sse", "mqtt", "sensorthings"] as const;
export type StreamingProtocol = (typeof STREAMING_PROTOCOLS)[number];

export interface StreamingGeofencePolygon {
  readonly id: string;
  readonly name: string;
  readonly kind: "polygon";
  /** Exterior ring `[lon, lat][]` (closed or unclosed). */
  readonly ring: readonly [number, number][];
}

export interface StreamingGeofenceCircle {
  readonly id: string;
  readonly name: string;
  readonly kind: "circle";
  readonly center: readonly [number, number];
  readonly radiusMeters: number;
}

export type StreamingGeofence = StreamingGeofencePolygon | StreamingGeofenceCircle;

export interface StreamingLayerConfig {
  readonly protocol: StreamingProtocol;
  readonly url: string;
  /** MQTT topic or SensorThings datastream filter path. */
  readonly topic?: string;
  /** Property name identifying each moving entity / sensor (defaults to `"id"`). */
  readonly entityIdField?: string;
  /** Property name containing observation timestamp (defaults to `"timestamp"`). */
  readonly timestampField?: string;
  /** Maximum trail positions retained per entity in the ring buffer (defaults to 64). */
  readonly trailMaxPoints?: number;
  /** Maximum distinct entities tracked simultaneously (defaults to 5000). */
  readonly maxEntities?: number;
  /** Optional sliding temporal window in milliseconds; older samples are hidden. */
  readonly temporalWindowMs?: number;
  /** Optional poll interval in milliseconds for SensorThings HTTP polling. */
  readonly pollIntervalMs?: number;
  /** Optional geofences monitored for enter / exit transitions. */
  readonly geofences?: readonly StreamingGeofence[];
}

export interface StreamObservation {
  readonly entityId: string;
  readonly lon: number;
  readonly lat: number;
  readonly altitude?: number;
  readonly timestampMs: number;
  readonly properties: Record<string, unknown>;
}

export interface GeofenceAlertEvent {
  readonly geofenceId: string;
  readonly geofenceName: string;
  readonly entityId: string;
  readonly transition: "enter" | "exit";
  readonly lon: number;
  readonly lat: number;
  readonly timestampMs: number;
}

interface TrailSample {
  readonly lon: number;
  readonly lat: number;
  readonly altitude?: number;
  readonly timestampMs: number;
}

interface EntityTrack {
  readonly entityId: string;
  /** Fixed-capacity circular buffer storing the last `trailMaxPoints` samples. */
  readonly samples: (TrailSample | undefined)[];
  head: number;
  size: number;
  lastTimestampMs: number;
  lastProperties: Record<string, unknown>;
  readonly activeGeofences: Set<string>;
}

const EARTH_RADIUS_M = 6_371_008.8;

function haversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Ray-casting point-in-polygon check for `[lon, lat]` against a linear ring. */
export function pointInRing(lon: number, lat: number, ring: readonly [number, number][]): boolean {
  if (ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Test whether a coordinate lies inside a {@link StreamingGeofence}. */
export function isInsideGeofence(lon: number, lat: number, fence: StreamingGeofence): boolean {
  if (fence.kind === "circle") {
    return haversineMeters(lon, lat, fence.center[0], fence.center[1]) <= fence.radiusMeters;
  }
  return pointInRing(lon, lat, fence.ring);
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Handle Unix seconds vs milliseconds heuristically.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function extractLonLatAlt(obj: Record<string, unknown>): [number, number, number?] | null {
  const lon =
    typeof obj.lon === "number"
      ? obj.lon
      : typeof obj.lng === "number"
        ? obj.lng
        : typeof obj.longitude === "number"
          ? obj.longitude
          : undefined;
  const lat =
    typeof obj.lat === "number"
      ? obj.lat
      : typeof obj.latitude === "number"
        ? obj.latitude
        : undefined;
  if (lon === undefined || lat === undefined || !Number.isFinite(lon) || !Number.isFinite(lat)) {
    return null;
  }
  const alt =
    typeof obj.alt === "number"
      ? obj.alt
      : typeof obj.altitude === "number"
        ? obj.altitude
        : undefined;
  return alt !== undefined && Number.isFinite(alt) ? [lon, lat, alt] : [lon, lat];
}

function observationFromFeature(
  feature: Feature,
  entityIdField: string,
  timestampField: string,
  nowMs: number,
  fallbackId: string,
): StreamObservation | null {
  if (!feature.geometry || feature.geometry.type !== "Point") return null;
  const coords = feature.geometry.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const [lon, lat, alt] = coords;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const props =
    feature.properties && typeof feature.properties === "object"
      ? ({ ...feature.properties } as Record<string, unknown>)
      : {};
  const rawId = props[entityIdField] ?? feature.id ?? fallbackId;
  const entityId = String(rawId);
  const timestampMs = parseTimestampMs(props[timestampField], nowMs);
  return {
    entityId,
    lon,
    lat,
    ...(typeof alt === "number" && Number.isFinite(alt) ? { altitude: alt } : {}),
    timestampMs,
    properties: props,
  };
}

/**
 * Normalize an incoming WebSocket, SSE, MQTT, or OGC SensorThings JSON payload
 * into zero or more {@link StreamObservation} records.
 */
export function normalizeStreamPayload(
  protocol: StreamingProtocol,
  payload: unknown,
  options: {
    entityIdField?: string;
    timestampField?: string;
    topic?: string;
    nowMs?: number;
  } = {},
): StreamObservation[] {
  const entityIdField = options.entityIdField ?? "id";
  const timestampField = options.timestampField ?? "timestamp";
  const nowMs = options.nowMs ?? Date.now();

  let data = payload;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return [];
    }
  }
  if (!data || typeof data !== "object") return [];

  // OGC SensorThings API v1.1 (`value: [...]` or single Observation/Location)
  if (protocol === "sensorthings") {
    const rec = data as Record<string, unknown>;
    const items = Array.isArray(rec.value) ? rec.value : [rec];
    const results: StreamObservation[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;
      const obs = item as Record<string, unknown>;
      const foi = obs.FeatureOfInterest as Record<string, unknown> | undefined;
      const locations = obs.Locations as Array<Record<string, unknown>> | undefined;
      const geomCandidate =
        (foi?.feature as Feature | undefined) ??
        (locations?.[0]?.location as Feature | undefined) ??
        (obs.location as Feature | undefined);

      const iotId =
        (obs.Thing as Record<string, unknown> | undefined)?.["@iot.id"] ??
        foi?.["@iot.id"] ??
        obs[entityIdField] ??
        obs["@iot.id"] ??
        `st-${i}`;
      const ts = parseTimestampMs(
        obs.phenomenonTime ?? obs.resultTime ?? obs[timestampField],
        nowMs,
      );

      if (geomCandidate && typeof geomCandidate === "object") {
        const asRecord = geomCandidate as unknown as Record<string, unknown>;
        const geom =
          asRecord.type === "Feature"
            ? (geomCandidate as Feature).geometry
            : asRecord.type === "Point"
              ? (geomCandidate as unknown as Point)
              : null;
        if (
          geom &&
          geom.type === "Point" &&
          Array.isArray(geom.coordinates) &&
          geom.coordinates.length >= 2
        ) {
          const [lon, lat, alt] = geom.coordinates;
          if (Number.isFinite(lon) && Number.isFinite(lat)) {
            results.push({
              entityId: String(iotId),
              lon,
              lat,
              ...(typeof alt === "number" && Number.isFinite(alt) ? { altitude: alt } : {}),
              timestampMs: ts,
              properties: {
                result: obs.result,
                phenomenonTime: obs.phenomenonTime ?? new Date(ts).toISOString(),
                ...(typeof obs.name === "string" ? { name: obs.name } : {}),
              },
            });
          }
        }
      }
    }
    return results;
  }

  // Standard GeoJSON FeatureCollection / Feature / plain telemetry object
  const rec = data as Record<string, unknown>;
  if (rec.type === "FeatureCollection" && Array.isArray(rec.features)) {
    const out: StreamObservation[] = [];
    for (let i = 0; i < rec.features.length; i++) {
      const obs = observationFromFeature(
        rec.features[i] as Feature,
        entityIdField,
        timestampField,
        nowMs,
        `entity-${i}`,
      );
      if (obs) {
        if (options.topic) obs.properties.__mqttTopic = options.topic;
        out.push(obs);
      }
    }
    return out;
  }

  if (rec.type === "Feature") {
    const obs = observationFromFeature(
      data as Feature,
      entityIdField,
      timestampField,
      nowMs,
      "entity-0",
    );
    if (obs && options.topic) obs.properties.__mqttTopic = options.topic;
    return obs ? [obs] : [];
  }

  if (Array.isArray(data)) {
    return data.flatMap((entry) => normalizeStreamPayload(protocol, entry, options));
  }

  const coords = extractLonLatAlt(rec);
  if (!coords) return [];
  const rawId = rec[entityIdField] ?? options.topic ?? "entity-0";
  const ts = parseTimestampMs(rec[timestampField], nowMs);
  const props: Record<string, unknown> = { ...rec };
  if (options.topic) props.__mqttTopic = options.topic;
  return [
    {
      entityId: String(rawId),
      lon: coords[0],
      lat: coords[1],
      ...(coords[2] !== undefined ? { altitude: coords[2] } : {}),
      timestampMs: ts,
      properties: props,
    },
  ];
}

/**
 * Bounded per-entity ring buffer managing live entity positions, sliding
 * temporal windows, LineString trails, and geofence enter/exit alerts.
 */
export class StreamingRingBuffer {
  private readonly trailCapacity: number;
  private readonly maxEntities: number;
  private readonly tracks = new Map<string, EntityTrack>();
  private geofences: readonly StreamingGeofence[];
  private temporalWindowMs: number | null;

  constructor(
    options: {
      trailMaxPoints?: number;
      maxEntities?: number;
      temporalWindowMs?: number;
      geofences?: readonly StreamingGeofence[];
    } = {},
  ) {
    this.trailCapacity = Math.max(1, Math.min(2048, Math.floor(options.trailMaxPoints ?? 64)));
    this.maxEntities = Math.max(1, Math.min(100_000, Math.floor(options.maxEntities ?? 5000)));
    this.temporalWindowMs =
      typeof options.temporalWindowMs === "number" && options.temporalWindowMs > 0
        ? options.temporalWindowMs
        : null;
    this.geofences = options.geofences ?? [];
  }

  get entityCount(): number {
    return this.tracks.size;
  }

  setTemporalWindowMs(windowMs: number | null): void {
    this.temporalWindowMs = typeof windowMs === "number" && windowMs > 0 ? windowMs : null;
  }

  setGeofences(geofences: readonly StreamingGeofence[]): void {
    this.geofences = geofences;
  }

  clear(): void {
    this.tracks.clear();
  }

  /**
   * Ingest one observation into the ring buffer, evicting the oldest entity if
   * `maxEntities` is exceeded, and returning any geofence enter/exit alerts.
   */
  ingest(observation: StreamObservation): GeofenceAlertEvent[] {
    let track = this.tracks.get(observation.entityId);
    if (!track) {
      if (this.tracks.size >= this.maxEntities) {
        // Evict the least-recently-updated entity (first key in insertion/LRU order).
        const oldestKey = this.tracks.keys().next().value;
        if (oldestKey !== undefined) {
          this.tracks.delete(oldestKey);
        }
      }
      track = {
        entityId: observation.entityId,
        samples: new Array<TrailSample | undefined>(this.trailCapacity),
        head: 0,
        size: 0,
        lastTimestampMs: observation.timestampMs,
        lastProperties: {},
        activeGeofences: new Set(),
      };
      this.tracks.set(observation.entityId, track);
    } else {
      // Refresh LRU insertion order.
      this.tracks.delete(observation.entityId);
      this.tracks.set(observation.entityId, track);
    }

    const sample: TrailSample = {
      lon: observation.lon,
      lat: observation.lat,
      ...(observation.altitude !== undefined ? { altitude: observation.altitude } : {}),
      timestampMs: observation.timestampMs,
    };
    track.samples[track.head] = sample;
    track.head = (track.head + 1) % this.trailCapacity;
    if (track.size < this.trailCapacity) {
      track.size += 1;
    }
    track.lastTimestampMs = Math.max(track.lastTimestampMs, observation.timestampMs);
    track.lastProperties = { ...observation.properties };

    const alerts: GeofenceAlertEvent[] = [];
    for (const fence of this.geofences) {
      const inside = isInsideGeofence(observation.lon, observation.lat, fence);
      const wasInside = track.activeGeofences.has(fence.id);
      if (inside && !wasInside) {
        track.activeGeofences.add(fence.id);
        alerts.push({
          geofenceId: fence.id,
          geofenceName: fence.name,
          entityId: observation.entityId,
          transition: "enter",
          lon: observation.lon,
          lat: observation.lat,
          timestampMs: observation.timestampMs,
        });
      } else if (!inside && wasInside) {
        track.activeGeofences.delete(fence.id);
        alerts.push({
          geofenceId: fence.id,
          geofenceName: fence.name,
          entityId: observation.entityId,
          transition: "exit",
          lon: observation.lon,
          lat: observation.lat,
          timestampMs: observation.timestampMs,
        });
      }
    }
    return alerts;
  }

  /** Ordered trail samples for an entity, filtered by the active temporal window. */
  getEntityTrail(entityId: string, nowMs = Date.now()): TrailSample[] {
    const track = this.tracks.get(entityId);
    if (!track || track.size === 0) return [];
    const cutoff = this.temporalWindowMs !== null ? nowMs - this.temporalWindowMs : -Infinity;
    const start = track.size < this.trailCapacity ? 0 : track.head;
    const result: TrailSample[] = [];
    for (let i = 0; i < track.size; i++) {
      const sample = track.samples[(start + i) % this.trailCapacity];
      if (sample && sample.timestampMs >= cutoff) {
        result.push(sample);
      }
    }
    return result;
  }

  /**
   * Build a GeoJSON {@link FeatureCollection} containing current entity Point
   * features and ring-buffered trail LineString features within the active
   * temporal window.
   */
  toFeatureCollection(nowMs = Date.now()): FeatureCollection {
    const features: Feature[] = [];
    for (const track of this.tracks.values()) {
      const trail = this.getEntityTrail(track.entityId, nowMs);
      if (trail.length === 0) continue;

      if (trail.length >= 2) {
        const coords: Position[] = trail.map((s) =>
          s.altitude !== undefined ? [s.lon, s.lat, s.altitude] : [s.lon, s.lat],
        );
        const trailFeature: Feature<LineString> = {
          type: "Feature",
          id: `${track.entityId}::trail`,
          geometry: { type: "LineString", coordinates: coords },
          properties: {
            entityId: track.entityId,
            __geolibre_stream_kind: "trail",
            pointCount: trail.length,
          },
        };
        features.push(trailFeature);
      }

      const latest = trail[trail.length - 1];
      const pointFeature: Feature<Point> = {
        type: "Feature",
        id: track.entityId,
        geometry: {
          type: "Point",
          coordinates:
            latest.altitude !== undefined
              ? [latest.lon, latest.lat, latest.altitude]
              : [latest.lon, latest.lat],
        },
        properties: {
          ...track.lastProperties,
          entityId: track.entityId,
          timestampMs: latest.timestampMs,
          __geolibre_stream_kind: "entity",
          geofences: [...track.activeGeofences],
        },
      };
      features.push(pointFeature);
    }
    return { type: "FeatureCollection", features };
  }
}

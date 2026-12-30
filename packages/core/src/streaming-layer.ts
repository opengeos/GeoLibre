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
  readonly properties: Record<string, unknown>;
  readonly seq: number;
}

interface EntityTrack {
  readonly entityId: string;
  /** Fixed-capacity circular buffer storing the last `trailMaxPoints` samples. */
  readonly samples: (TrailSample | undefined)[];
  head: number;
  size: number;
  nextSeq: number;
  lastTimestampMs: number;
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

const MAX_JS_DATE_MS = 8.64e15;

function isValidWgs84Coord(lon: number, lat: number): boolean {
  return (
    Number.isFinite(lon) &&
    Number.isFinite(lat) &&
    lon >= -180 &&
    lon <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

function clampDateMs(ms: number, fallbackMs: number): number {
  if (Number.isFinite(ms) && Math.abs(ms) <= MAX_JS_DATE_MS) return ms;
  return Number.isFinite(fallbackMs) && Math.abs(fallbackMs) <= MAX_JS_DATE_MS ? fallbackMs : 0;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  const safeFallback = clampDateMs(fallbackMs, 0);
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Handle Unix seconds vs milliseconds heuristically, rejecting out-of-range values.
    const candidate = Math.abs(raw) < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    return Math.abs(candidate) <= MAX_JS_DATE_MS ? candidate : safeFallback;
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    // SensorThings 1.1 permits ISO 8601 time intervals (`start/end`); prefer end instant.
    if (trimmed.includes("/")) {
      const parts = trimmed.split("/");
      const endParsed = Date.parse(parts[parts.length - 1] ?? "");
      if (Number.isFinite(endParsed) && Math.abs(endParsed) <= MAX_JS_DATE_MS) return endParsed;
      const startParsed = Date.parse(parts[0] ?? "");
      if (Number.isFinite(startParsed) && Math.abs(startParsed) <= MAX_JS_DATE_MS) {
        return startParsed;
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_JS_DATE_MS) return parsed;
  }
  return safeFallback;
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
  if (lon === undefined || lat === undefined || !isValidWgs84Coord(lon, lat)) {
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
  feature: Feature | null | undefined,
  entityIdField: string,
  timestampField: string,
  nowMs: number,
  fallbackId: string,
): StreamObservation | null {
  if (
    !feature ||
    typeof feature !== "object" ||
    !feature.geometry ||
    feature.geometry.type !== "Point"
  ) {
    return null;
  }
  const coords = feature.geometry.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const [lon, lat, alt] = coords;
  if (!isValidWgs84Coord(lon, lat)) return null;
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

const MAX_STREAM_PAYLOAD_ARRAY_DEPTH = 4;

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
  return normalizeStreamPayloadAtDepth(protocol, payload, options, 0);
}

function normalizeStreamPayloadAtDepth(
  protocol: StreamingProtocol,
  payload: unknown,
  options: {
    entityIdField?: string;
    timestampField?: string;
    topic?: string;
    nowMs?: number;
  },
  depth: number,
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

      const explicitId =
        options.entityIdField &&
        obs[options.entityIdField] !== undefined &&
        obs[options.entityIdField] !== null &&
        obs[options.entityIdField] !== ""
          ? obs[options.entityIdField]
          : undefined;
      const iotId =
        explicitId ??
        (obs.Thing as Record<string, unknown> | undefined)?.["@iot.id"] ??
        foi?.["@iot.id"] ??
        obs[entityIdField] ??
        obs["@iot.id"] ??
        `st-${i}`;
      const rawTime =
        options.timestampField && obs[options.timestampField] !== undefined
          ? obs[options.timestampField]
          : (obs.phenomenonTime ?? obs.resultTime ?? obs[timestampField]);
      const ts = parseTimestampMs(rawTime, nowMs);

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
          if (isValidWgs84Coord(lon, lat)) {
            const isoTime =
              typeof obs.phenomenonTime === "string"
                ? obs.phenomenonTime
                : new Date(clampDateMs(ts, 0)).toISOString();
            const rawIotId = obs["@iot.id"];
            const validIotId =
              typeof rawIotId === "string" || typeof rawIotId === "number" ? rawIotId : undefined;
            results.push({
              entityId: String(iotId),
              lon,
              lat,
              ...(typeof alt === "number" && Number.isFinite(alt) ? { altitude: alt } : {}),
              timestampMs: ts,
              properties: {
                result: obs.result,
                phenomenonTime: isoTime,
                ...(validIotId !== undefined ? { "@iot.id": validIotId } : {}),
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
        options.topic ? `${options.topic}#${i}` : `entity-${i}`,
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
      options.topic ?? "entity-0",
    );
    if (obs && options.topic) obs.properties.__mqttTopic = options.topic;
    return obs ? [obs] : [];
  }

  if (Array.isArray(data)) {
    if (depth >= MAX_STREAM_PAYLOAD_ARRAY_DEPTH) return [];
    const out: StreamObservation[] = [];
    for (let i = 0; i < data.length; i++) {
      const items = normalizeStreamPayloadAtDepth(protocol, data[i], options, depth + 1);
      for (let j = 0; j < items.length; j++) {
        out.push(items[j]);
      }
    }
    return out;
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
    const rawTrail =
      typeof options.trailMaxPoints === "number" && Number.isFinite(options.trailMaxPoints)
        ? options.trailMaxPoints
        : 64;
    const rawMaxEntities =
      typeof options.maxEntities === "number" && Number.isFinite(options.maxEntities)
        ? options.maxEntities
        : 5000;
    this.trailCapacity = Math.max(1, Math.min(2048, Math.floor(rawTrail)));
    this.maxEntities = Math.max(1, Math.min(100_000, Math.floor(rawMaxEntities)));
    this.temporalWindowMs =
      typeof options.temporalWindowMs === "number" &&
      Number.isFinite(options.temporalWindowMs) &&
      options.temporalWindowMs > 0
        ? options.temporalWindowMs
        : null;
    this.geofences = options.geofences ?? [];
  }

  get entityCount(): number {
    return this.tracks.size;
  }

  setTemporalWindowMs(windowMs: number | null): void {
    this.temporalWindowMs =
      typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0 ? windowMs : null;
  }

  setGeofences(geofences: readonly StreamingGeofence[]): void {
    this.geofences = geofences;
    const validIds = new Set(geofences.map((g) => g.id));
    for (const track of this.tracks.values()) {
      for (const id of track.activeGeofences) {
        if (!validIds.has(id)) {
          track.activeGeofences.delete(id);
        }
      }
    }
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
        nextSeq: 0,
        lastTimestampMs: observation.timestampMs,
        activeGeofences: new Set(),
      };
      this.tracks.set(observation.entityId, track);
    } else {
      // Refresh LRU insertion order.
      this.tracks.delete(observation.entityId);
      this.tracks.set(observation.entityId, track);
    }

    const isOlderThanLatest = track.size > 0 && observation.timestampMs < track.lastTimestampMs;
    const sample: TrailSample = {
      lon: observation.lon,
      lat: observation.lat,
      ...(observation.altitude !== undefined ? { altitude: observation.altitude } : {}),
      timestampMs: observation.timestampMs,
      properties: { ...observation.properties },
      seq: track.nextSeq++,
    };
    // Maintain retained samples in chronological order (timestampMs ascending,
    // with equal-timestamp arrivals inserted after existing ones to preserve
    // seq order) so bursts of late out-of-order observations can never evict
    // the newest sample or desynchronize `lastTimestampMs`.
    if (!isOlderThanLatest) {
      track.samples[track.head] = sample;
      track.head = (track.head + 1) % this.trailCapacity;
      if (track.size < this.trailCapacity) {
        track.size += 1;
      }
      track.lastTimestampMs = observation.timestampMs;
    } else if (track.size < this.trailCapacity) {
      let insertAt = track.size;
      while (insertAt > 0) {
        const prev = track.samples[insertAt - 1]!;
        if (prev.timestampMs <= sample.timestampMs) break;
        track.samples[insertAt] = prev;
        insertAt -= 1;
      }
      track.samples[insertAt] = sample;
      track.size += 1;
      track.head = track.size % this.trailCapacity;
    } else {
      const start = track.head;
      const oldest = track.samples[start];
      if (!oldest || sample.timestampMs >= oldest.timestampMs) {
        let pos = 1;
        while (pos < track.size) {
          const cur = track.samples[(start + pos) % this.trailCapacity]!;
          if (cur.timestampMs > sample.timestampMs) break;
          track.samples[(start + pos - 1) % this.trailCapacity] = cur;
          pos += 1;
        }
        track.samples[(start + pos - 1) % this.trailCapacity] = sample;
      }
    }

    const alerts: GeofenceAlertEvent[] = [];
    // Only evaluate current-position geofence transitions for non-stale samples.
    if (!isOlderThanLatest) {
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
    }
    return alerts;
  }

  private getOrderedSamples(entityId: string, nowMs: number): TrailSample[] {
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
    result.sort((a, b) => a.timestampMs - b.timestampMs || a.seq - b.seq);
    return result;
  }

  /** Ordered trail positions for an entity, filtered by the active temporal window. */
  getEntityTrail(
    entityId: string,
    nowMs = Date.now(),
  ): Array<{ lon: number; lat: number; altitude?: number; timestampMs: number }> {
    return this.getOrderedSamples(entityId, nowMs).map((s) => ({
      lon: s.lon,
      lat: s.lat,
      ...(s.altitude !== undefined ? { altitude: s.altitude } : {}),
      timestampMs: s.timestampMs,
    }));
  }

  /**
   * Build a GeoJSON {@link FeatureCollection} containing current entity Point
   * features and ring-buffered trail LineString features within the active
   * temporal window.
   */
  toFeatureCollection(nowMs = Date.now()): FeatureCollection {
    const features: Feature[] = [];
    for (const track of this.tracks.values()) {
      const trail = this.getOrderedSamples(track.entityId, nowMs);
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
          ...latest.properties,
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

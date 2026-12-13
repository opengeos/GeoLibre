/**
 * Live Streaming Layer Controller (`@geolibre/map`) for WebSocket, SSE, MQTT,
 * and OGC SensorThings feeds (Pillar 4.2).
 *
 * Bridges live transport events into a {@link StreamingRingBuffer}, throttles
 * GeoJSON snapshot emissions to the caller's `onSnapshot` handler (which can
 * update the map layer store via `withoutHistory` so live ticks never pollute
 * undo history), and dispatches geofence alerts.
 */

import {
  StreamingRingBuffer,
  normalizeStreamPayload,
  type GeofenceAlertEvent,
  type StreamingLayerConfig,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";

export type StreamingConnectionStatus = "idle" | "connecting" | "connected" | "error" | "closed";

export interface StreamingSubscriptionHandle {
  close(): void;
}

export interface StreamingTransportAdapters {
  createWebSocket?: (url: string) => {
    onmessage: ((event: { data: unknown }) => void) | null;
    onopen: (() => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: (() => void) | null;
    close: () => void;
  };
  createEventSource?: (url: string) => {
    onmessage: ((event: { data: unknown }) => void) | null;
    onopen: (() => void) | null;
    onerror: ((event: unknown) => void) | null;
    close: () => void;
  };
  /** Pluggable MQTT-over-WebSocket subscriber for broker topics. */
  subscribeMqtt?: (
    url: string,
    topic: string,
    onMessage: (payload: unknown, topic: string) => void,
    onError: (error: unknown) => void,
    onReady?: () => void,
  ) => StreamingSubscriptionHandle;
  fetchImpl?: typeof fetch;
}

const MAX_SEEN_SENSORTHINGS_KEYS = 10_000;
const SENSORTHINGS_POLL_TIMEOUT_MS = 30_000;

function resolveSensorThingsUrl(baseUrl: string, topic?: string): string {
  const trimmedTopic = topic?.trim();
  if (!trimmedTopic) return baseUrl;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedTopic) || trimmedTopic.startsWith("//")) {
    throw new Error("SensorThings topic must be a relative path or query, not an absolute URL.");
  }
  const DUMMY_ORIGIN = "http://geolibre.invalid";
  let isRelative = false;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    isRelative = true;
    parsed = new URL(baseUrl, DUMMY_ORIGIN);
  }
  if (trimmedTopic.startsWith("?")) {
    const extra = new URLSearchParams(trimmedTopic.slice(1));
    extra.forEach((v, k) => parsed.searchParams.set(k, v));
  } else {
    const [pathPart, queryPart] = trimmedTopic.split("?", 2);
    const basePath = parsed.pathname.replace(/\/+$/, "");
    const relPath = pathPart.replace(/^\/+/, "");
    parsed.pathname = relPath ? `${basePath}/${relPath}` : basePath || "/";
    if (queryPart) {
      const extra = new URLSearchParams(queryPart);
      extra.forEach((v, k) => parsed.searchParams.set(k, v));
    }
  }
  if (isRelative) {
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return parsed.toString();
}

export interface StreamingLayerControllerCallbacks {
  onSnapshot: (geojson: FeatureCollection) => void;
  onGeofenceAlert?: (alert: GeofenceAlertEvent) => void;
  onStatusChange?: (status: StreamingConnectionStatus, error?: string) => void;
  /** Called immediately on ingestion with the exact number of accepted observations. */
  onIngest?: (count: number, nowMs: number) => void;
}

/**
 * Manages one live `"streaming"` layer subscription with throttled GeoJSON
 * flushes, ring-buffered trails, temporal filtering, and geofence alerting.
 */
export class StreamingLayerController {
  private readonly config: StreamingLayerConfig;
  private readonly buffer: StreamingRingBuffer;
  private readonly callbacks: StreamingLayerControllerCallbacks;
  private readonly adapters: StreamingTransportAdapters;
  private readonly flushIntervalMs: number;
  private status: StreamingConnectionStatus = "idle";
  private handle: StreamingSubscriptionHandle | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private sessionId = 0;
  private lastIngestNowMs: number | null = null;
  private seenSensorThingsKeys = new Set<string>();
  private pollAbortController: AbortController | null = null;

  constructor(
    config: StreamingLayerConfig,
    callbacks: StreamingLayerControllerCallbacks,
    options: { flushIntervalMs?: number; adapters?: StreamingTransportAdapters } = {},
  ) {
    this.config = config;
    this.callbacks = callbacks;
    this.adapters = options.adapters ?? {};
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? 100);
    this.buffer = new StreamingRingBuffer({
      trailMaxPoints: config.trailMaxPoints,
      maxEntities: config.maxEntities,
      temporalWindowMs: config.temporalWindowMs,
      geofences: config.geofences,
    });
  }

  getStatus(): StreamingConnectionStatus {
    return this.status;
  }

  getRingBuffer(): StreamingRingBuffer {
    return this.buffer;
  }

  private setStatus(status: StreamingConnectionStatus, error?: string): void {
    this.status = status;
    this.callbacks.onStatusChange?.(status, error);
  }

  private safeIngestFromTransport(
    payload: unknown,
    topic: string | undefined,
    runId: number,
  ): void {
    try {
      const ingested = this.ingestRawPayload(payload, topic, Date.now(), { runId });
      if (ingested > 0 && runId === this.sessionId && this.status === "error") {
        this.setStatus("connected");
      }
    } catch (err) {
      if (runId !== this.sessionId) return;
      this.setStatus("error", err instanceof Error ? err.message : String(err));
    }
  }

  /** Directly ingest a raw protocol payload (useful for testing or external bridges). */
  ingestRawPayload(
    payload: unknown,
    topic?: string,
    nowMs = Date.now(),
    options?: { deduplicateSensorThings?: boolean; runId?: number },
  ): number {
    const runId = options?.runId;
    const observations = normalizeStreamPayload(this.config.protocol, payload, {
      entityIdField: this.config.entityIdField,
      timestampField: this.config.timestampField,
      topic: topic ?? this.config.topic,
      nowMs,
    });
    let ingested = 0;
    for (const obs of observations) {
      if (runId !== undefined && runId !== this.sessionId) break;
      if (options?.deduplicateSensorThings) {
        const iotId = obs.properties["@iot.id"];
        const dedupKey =
          iotId !== undefined
            ? `iot:${String(iotId)}`
            : `obs:${obs.entityId}:${obs.timestampMs}:${obs.lon}:${obs.lat}`;
        if (this.seenSensorThingsKeys.has(dedupKey)) continue;
        if (this.seenSensorThingsKeys.size >= MAX_SEEN_SENSORTHINGS_KEYS) {
          const oldest = this.seenSensorThingsKeys.values().next().value;
          if (oldest !== undefined) this.seenSensorThingsKeys.delete(oldest);
        }
        this.seenSensorThingsKeys.add(dedupKey);
      }
      const alerts = this.buffer.ingest(obs);
      ingested += 1;
      for (const alert of alerts) {
        if (runId !== undefined && runId !== this.sessionId) break;
        this.callbacks.onGeofenceAlert?.(alert);
      }
      if (runId !== undefined && runId !== this.sessionId) break;
    }
    if (ingested > 0 && (runId === undefined || runId === this.sessionId)) {
      this.callbacks.onIngest?.(ingested, nowMs);
      this.scheduleFlush(nowMs);
    }
    return ingested;
  }

  private scheduleFlush(nowMs = Date.now()): void {
    this.lastIngestNowMs = nowMs;
    if (this.flushIntervalMs === 0) {
      this.callbacks.onSnapshot(this.buffer.toFeatureCollection(nowMs));
      return;
    }
    this.dirty = true;
    if (this.flushTimer !== null) return;
    const runId = this.sessionId;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (runId !== this.sessionId || !this.dirty) return;
      this.dirty = false;
      this.callbacks.onSnapshot(
        this.buffer.toFeatureCollection(this.lastIngestNowMs ?? Date.now()),
      );
    }, this.flushIntervalMs);
  }

  /** Force an immediate GeoJSON flush (e.g. after changing the temporal window). */
  flushNow(nowMs = Date.now()): FeatureCollection {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.dirty = false;
    const fc = this.buffer.toFeatureCollection(nowMs);
    this.callbacks.onSnapshot(fc);
    return fc;
  }

  /** Start streaming from the configured protocol endpoint. */
  start(): void {
    const beforeStopSession = this.sessionId;
    this.stop();
    // If stop()'s `closed` callback re-entrantly called start(), do not
    // overwrite the newer session it created.
    if (this.sessionId !== beforeStopSession + 1) return;
    const runId = ++this.sessionId;
    this.setStatus("connecting");
    if (runId !== this.sessionId) return;

    try {
      switch (this.config.protocol) {
        case "websocket": {
          const wsFactory =
            this.adapters.createWebSocket ??
            (typeof WebSocket !== "undefined" ? (url: string) => new WebSocket(url) : undefined);
          if (!wsFactory) {
            this.setStatus("error", "WebSocket is not available in this runtime.");
            return;
          }
          const ws = wsFactory(this.config.url);
          ws.onopen = () => {
            if (runId !== this.sessionId) return;
            this.setStatus("connected");
          };
          ws.onmessage = (ev: { data: unknown }) => {
            if (runId !== this.sessionId) return;
            this.safeIngestFromTransport(ev.data, undefined, runId);
          };
          ws.onerror = () => {
            if (runId !== this.sessionId) return;
            this.setStatus("error", "WebSocket stream error.");
          };
          ws.onclose = () => {
            if (runId !== this.sessionId) return;
            if (this.status !== "closed") this.setStatus("closed");
          };
          this.handle = {
            close: () => {
              ws.onopen = null;
              ws.onmessage = null;
              ws.onerror = null;
              ws.onclose = null;
              ws.close();
            },
          };
          return;
        }

        case "sse": {
          const esFactory =
            this.adapters.createEventSource ??
            (typeof EventSource !== "undefined"
              ? (url: string) => new EventSource(url)
              : undefined);
          if (!esFactory) {
            this.setStatus("error", "EventSource (SSE) is not available in this runtime.");
            return;
          }
          const es = esFactory(this.config.url);
          es.onopen = () => {
            if (runId !== this.sessionId) return;
            this.setStatus("connected");
          };
          es.onmessage = (ev: { data: unknown }) => {
            if (runId !== this.sessionId) return;
            this.safeIngestFromTransport(ev.data, undefined, runId);
          };
          es.onerror = () => {
            if (runId !== this.sessionId) return;
            this.setStatus("error", "SSE stream error.");
          };
          this.handle = {
            close: () => {
              es.onopen = null;
              es.onmessage = null;
              es.onerror = null;
              es.close();
            },
          };
          return;
        }

        case "mqtt": {
          if (!this.adapters.subscribeMqtt) {
            this.setStatus("error", "No MQTT transport adapter configured.");
            return;
          }
          const topic = this.config.topic ?? "#";
          const supportsReadyCallback = this.adapters.subscribeMqtt.length >= 5;
          const handle = this.adapters.subscribeMqtt(
            this.config.url,
            topic,
            (payload, msgTopic) => {
              if (runId !== this.sessionId) return;
              if (this.status !== "connected") {
                this.setStatus("connected");
                if (runId !== this.sessionId) return;
              }
              this.safeIngestFromTransport(payload, msgTopic, runId);
            },
            (err) => {
              if (runId !== this.sessionId) return;
              this.setStatus("error", err instanceof Error ? err.message : String(err));
            },
            () => {
              if (runId !== this.sessionId) return;
              this.setStatus("connected");
            },
          );
          if (runId !== this.sessionId) {
            handle.close();
            return;
          }
          this.handle = handle;
          if (!supportsReadyCallback && this.status === "connecting") {
            this.setStatus("connected");
          }
          return;
        }

        case "sensorthings": {
          const fetchImpl = this.adapters.fetchImpl ?? fetch;
          const requestUrl = resolveSensorThingsUrl(this.config.url, this.config.topic);
          let pollInFlight = false;
          const pollOnce = async () => {
            if (runId !== this.sessionId || pollInFlight) return;
            pollInFlight = true;
            const reqAbort = new AbortController();
            this.pollAbortController = reqAbort;
            const timeoutId = setTimeout(() => reqAbort.abort(), SENSORTHINGS_POLL_TIMEOUT_MS);
            try {
              const resp = await fetchImpl(requestUrl, {
                headers: { Accept: "application/json" },
                signal: reqAbort.signal,
              });
              if (runId !== this.sessionId) return;
              if (!resp.ok) {
                this.setStatus("error", `SensorThings HTTP ${resp.status}`);
                return;
              }
              const json = await resp.json();
              if (runId !== this.sessionId) return;
              if (this.status !== "connected") {
                this.setStatus("connected");
                if (runId !== this.sessionId) return;
              }
              this.ingestRawPayload(json, undefined, Date.now(), {
                deduplicateSensorThings: true,
                runId,
              });
            } catch (err) {
              if (runId !== this.sessionId) return;
              this.setStatus("error", err instanceof Error ? err.message : String(err));
            } finally {
              clearTimeout(timeoutId);
              if (this.pollAbortController === reqAbort) {
                this.pollAbortController = null;
              }
              pollInFlight = false;
            }
          };
          void pollOnce();
          if (runId !== this.sessionId) return;
          const intervalMs = Math.max(500, this.config.pollIntervalMs ?? 5000);
          this.pollTimer = setInterval(() => {
            if (runId !== this.sessionId) return;
            void pollOnce();
          }, intervalMs);
          this.handle = {
            close: () => {
              if (this.pollAbortController) {
                this.pollAbortController.abort();
                this.pollAbortController = null;
              }
              if (this.pollTimer !== null) {
                clearInterval(this.pollTimer);
                this.pollTimer = null;
              }
            },
          };
        }
      }
    } catch (err) {
      if (runId === this.sessionId) {
        this.setStatus("error", err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** Disconnect and release timers. */
  stop(): void {
    this.sessionId += 1;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.dirty = false;
    if (this.pollAbortController) {
      this.pollAbortController.abort();
      this.pollAbortController = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const activeHandle = this.handle;
    this.handle = null;
    try {
      activeHandle?.close();
    } catch {
      // Complete controller shutdown even if an adapter close hook throws.
    }
    if (this.status !== "idle") {
      this.setStatus("closed");
    }
  }
}

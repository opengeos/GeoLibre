/**
 * Live Streaming Layer Controller (`@geolibre/map`) for WebSocket, SSE, MQTT,
 * and OGC SensorThings feeds (Pillar 4.2).
 *
 * Bridges live transport events into a {@link StreamingRingBuffer}, throttles
 * GeoJSON snapshot emissions onto the map layer store via `withoutHistory` so
 * live ticks never pollute undo history, and dispatches geofence alerts.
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
  ) => StreamingSubscriptionHandle;
  fetchImpl?: typeof fetch;
}

export interface StreamingLayerControllerCallbacks {
  onSnapshot: (geojson: FeatureCollection) => void;
  onGeofenceAlert?: (alert: GeofenceAlertEvent) => void;
  onStatusChange?: (status: StreamingConnectionStatus, error?: string) => void;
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

  /** Directly ingest a raw protocol payload (useful for testing or external bridges). */
  ingestRawPayload(payload: unknown, topic?: string, nowMs = Date.now()): number {
    const observations = normalizeStreamPayload(this.config.protocol, payload, {
      entityIdField: this.config.entityIdField,
      timestampField: this.config.timestampField,
      topic: topic ?? this.config.topic,
      nowMs,
    });
    for (const obs of observations) {
      const alerts = this.buffer.ingest(obs);
      for (const alert of alerts) {
        this.callbacks.onGeofenceAlert?.(alert);
      }
    }
    if (observations.length > 0) {
      this.scheduleFlush(nowMs);
    }
    return observations.length;
  }

  private scheduleFlush(nowMs = Date.now()): void {
    if (this.flushIntervalMs === 0) {
      this.callbacks.onSnapshot(this.buffer.toFeatureCollection(nowMs));
      return;
    }
    this.dirty = true;
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!this.dirty) return;
      this.dirty = false;
      this.callbacks.onSnapshot(this.buffer.toFeatureCollection(Date.now()));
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
    this.stop();
    this.setStatus("connecting");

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
        ws.onopen = () => this.setStatus("connected");
        ws.onmessage = (ev: { data: unknown }) => {
          this.ingestRawPayload(ev.data);
        };
        ws.onerror = () => this.setStatus("error", "WebSocket stream error.");
        ws.onclose = () => {
          if (this.status !== "closed") this.setStatus("closed");
        };
        this.handle = { close: () => ws.close() };
        return;
      }

      case "sse": {
        const esFactory =
          this.adapters.createEventSource ??
          (typeof EventSource !== "undefined" ? (url: string) => new EventSource(url) : undefined);
        if (!esFactory) {
          this.setStatus("error", "EventSource (SSE) is not available in this runtime.");
          return;
        }
        const es = esFactory(this.config.url);
        es.onopen = () => this.setStatus("connected");
        es.onmessage = (ev: { data: unknown }) => {
          this.ingestRawPayload(ev.data);
        };
        es.onerror = () => this.setStatus("error", "SSE stream error.");
        this.handle = { close: () => es.close() };
        return;
      }

      case "mqtt": {
        if (!this.adapters.subscribeMqtt) {
          this.setStatus("error", "No MQTT transport adapter configured.");
          return;
        }
        const topic = this.config.topic ?? "#";
        this.setStatus("connected");
        this.handle = this.adapters.subscribeMqtt(
          this.config.url,
          topic,
          (payload, msgTopic) => {
            this.ingestRawPayload(payload, msgTopic);
          },
          (err) => {
            this.setStatus("error", err instanceof Error ? err.message : String(err));
          },
        );
        return;
      }

      case "sensorthings": {
        const fetchImpl = this.adapters.fetchImpl ?? fetch;
        const pollOnce = async () => {
          try {
            const resp = await fetchImpl(this.config.url, {
              headers: { Accept: "application/json" },
            });
            if (!resp.ok) {
              this.setStatus("error", `SensorThings HTTP ${resp.status}`);
              return;
            }
            const json = await resp.json();
            if (this.status === "connecting") this.setStatus("connected");
            this.ingestRawPayload(json);
          } catch (err) {
            this.setStatus("error", err instanceof Error ? err.message : String(err));
          }
        };
        void pollOnce();
        const intervalMs = Math.max(500, this.config.pollIntervalMs ?? 5000);
        this.pollTimer = setInterval(() => {
          void pollOnce();
        }, intervalMs);
        this.handle = {
          close: () => {
            if (this.pollTimer !== null) {
              clearInterval(this.pollTimer);
              this.pollTimer = null;
            }
          },
        };
      }
    }
  }

  /** Disconnect and release timers. */
  stop(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.handle) {
      this.handle.close();
      this.handle = null;
    }
    if (this.status !== "idle") {
      this.setStatus("closed");
    }
  }
}

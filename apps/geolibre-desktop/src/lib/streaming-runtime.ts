/**
 * Client-side runtime state and validation helpers for live `"streaming"` layers
 * (WebSocket, SSE, MQTT over WebSocket, and OGC SensorThings API).
 *
 * Kept outside the undo-tracked project store because live connection status,
 * throughput counters, pause toggles, and transient geofence alert logs are
 * session-only operational state.
 */

import {
  STREAMING_PROTOCOLS,
  type GeofenceAlertEvent,
  type StreamingGeofence,
  type StreamingLayerConfig,
  type StreamingProtocol,
} from "@geolibre/core";
import type { StreamingConnectionStatus } from "@geolibre/map";
import { create } from "zustand";

export const MAX_RECENT_GEOFENCE_ALERTS = 50;

export interface StreamingAlertRecord extends GeofenceAlertEvent {
  readonly id: string;
  readonly layerId: string;
  readonly layerName: string;
}

export interface StreamingLayerRuntimeState {
  readonly layerId: string;
  readonly status: StreamingConnectionStatus;
  readonly paused: boolean;
  readonly error?: string;
  readonly entityCount: number;
  readonly eventsPerSecond: number;
  readonly totalEvents: number;
  readonly lastEventAtMs?: number;
}

interface StreamingRuntimeStoreState {
  layers: Record<string, StreamingLayerRuntimeState>;
  alerts: StreamingAlertRecord[];
  /** Monotonic counter bumped per layer when the user requests Clear Trails. */
  clearTrailSeq: Record<string, number>;
  setLayerStatus: (
    layerId: string,
    status: StreamingConnectionStatus,
    error?: string,
  ) => void;
  setLayerPaused: (layerId: string, paused: boolean) => void;
  recordLayerSnapshot: (
    layerId: string,
    metrics: { entityCount: number; eventsPerSecond: number; totalEvents: number; nowMs: number },
  ) => void;
  requestClearTrails: (layerId: string) => void;
  pushAlert: (layerId: string, layerName: string, alert: GeofenceAlertEvent) => void;
  clearAlerts: () => void;
  removeLayer: (layerId: string) => void;
  reset: () => void;
}

let alertSequence = 0;

function defaultRuntimeState(layerId: string): StreamingLayerRuntimeState {
  return {
    layerId,
    status: "idle",
    paused: false,
    entityCount: 0,
    eventsPerSecond: 0,
    totalEvents: 0,
  };
}

export const useStreamingRuntimeStore = create<StreamingRuntimeStoreState>((set) => ({
  layers: {},
  alerts: [],
  clearTrailSeq: {},

  setLayerStatus: (layerId, status, error) =>
    set((state) => {
      const current = state.layers[layerId] ?? defaultRuntimeState(layerId);
      return {
        layers: {
          ...state.layers,
          [layerId]: { ...current, status, error },
        },
      };
    }),

  setLayerPaused: (layerId, paused) =>
    set((state) => {
      const current = state.layers[layerId] ?? defaultRuntimeState(layerId);
      return {
        layers: {
          ...state.layers,
          [layerId]: { ...current, paused },
        },
      };
    }),

  recordLayerSnapshot: (layerId, metrics) =>
    set((state) => {
      const current = state.layers[layerId] ?? defaultRuntimeState(layerId);
      return {
        layers: {
          ...state.layers,
          [layerId]: {
            ...current,
            entityCount: metrics.entityCount,
            eventsPerSecond: metrics.eventsPerSecond,
            totalEvents: metrics.totalEvents,
            lastEventAtMs: metrics.nowMs,
          },
        },
      };
    }),

  requestClearTrails: (layerId) =>
    set((state) => ({
      clearTrailSeq: {
        ...state.clearTrailSeq,
        [layerId]: (state.clearTrailSeq[layerId] ?? 0) + 1,
      },
    })),

  pushAlert: (layerId, layerName, alert) =>
    set((state) => {
      const entry: StreamingAlertRecord = {
        ...alert,
        id: `geo-alert-${alert.timestampMs}-${++alertSequence}`,
        layerId,
        layerName,
      };
      return {
        alerts: [entry, ...state.alerts].slice(0, MAX_RECENT_GEOFENCE_ALERTS),
      };
    }),

  clearAlerts: () => set({ alerts: [] }),

  removeLayer: (layerId) =>
    set((state) => {
      if (!(layerId in state.layers) && !(layerId in state.clearTrailSeq)) return state;
      const { [layerId]: _dropped, ...restLayers } = state.layers;
      const { [layerId]: _droppedSeq, ...restSeq } = state.clearTrailSeq;
      return {
        layers: restLayers,
        clearTrailSeq: restSeq,
        alerts: state.alerts.filter((alert) => alert.layerId !== layerId),
      };
    }),

  reset: () => set({ layers: {}, alerts: [], clearTrailSeq: {} }),
}));

/** Validate that a streaming endpoint URL uses a protocol scheme matching `protocol`. */
export function validateStreamingUrl(
  protocol: StreamingProtocol,
  rawUrl: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "Enter a streaming endpoint URL." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Enter a valid endpoint URL." };
  }
  if (protocol === "websocket" || protocol === "mqtt") {
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return {
        ok: false,
        reason: "WebSocket and MQTT streams require a ws:// or wss:// URL.",
      };
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "SSE and SensorThings streams require an http:// or https:// URL.",
    };
  }
  return { ok: true, url: trimmed };
}

export interface StreamingConfigDraft {
  protocol: StreamingProtocol;
  url: string;
  topic?: string;
  entityIdField?: string;
  timestampField?: string;
  trailMaxPoints?: string | number;
  maxEntities?: string | number;
  temporalWindowSeconds?: string | number;
  pollIntervalSeconds?: string | number;
  geofences?: readonly StreamingGeofence[];
}

function parsePositiveInt(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n);
}

/**
 * Validate and build a {@link StreamingLayerConfig} from Add Data form inputs.
 */
export function buildStreamingLayerConfig(
  draft: StreamingConfigDraft,
): { ok: true; config: StreamingLayerConfig } | { ok: false; error: string } {
  if (!STREAMING_PROTOCOLS.includes(draft.protocol)) {
    return { ok: false, error: `Unsupported streaming protocol "${String(draft.protocol)}".` };
  }
  const urlCheck = validateStreamingUrl(draft.protocol, draft.url);
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.reason };
  }
  const topic = draft.topic?.trim();
  if (draft.protocol === "mqtt" && !topic) {
    return { ok: false, error: "MQTT streams require a topic filter (for example, fleet/#)." };
  }
  if (
    draft.protocol === "sensorthings" &&
    topic &&
    (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(topic) || topic.startsWith("//"))
  ) {
    return {
      ok: false,
      error: "SensorThings path/query filter must be relative, not an absolute URL.",
    };
  }

  const trailMaxPoints = parsePositiveInt(draft.trailMaxPoints);
  const maxEntities = parsePositiveInt(draft.maxEntities);
  const temporalWindowSec = parsePositiveInt(draft.temporalWindowSeconds);
  const pollIntervalSec = parsePositiveInt(draft.pollIntervalSeconds);

  const config: StreamingLayerConfig = {
    protocol: draft.protocol,
    url: urlCheck.url,
    ...(topic ? { topic } : {}),
    ...(draft.entityIdField?.trim() ? { entityIdField: draft.entityIdField.trim() } : {}),
    ...(draft.timestampField?.trim() ? { timestampField: draft.timestampField.trim() } : {}),
    ...(trailMaxPoints ? { trailMaxPoints: Math.min(2000, trailMaxPoints) } : {}),
    ...(maxEntities ? { maxEntities: Math.min(50_000, maxEntities) } : {}),
    ...(temporalWindowSec ? { temporalWindowMs: temporalWindowSec * 1000 } : {}),
    ...(draft.protocol === "sensorthings" && pollIntervalSec
      ? { pollIntervalMs: Math.max(1000, pollIntervalSec * 1000) }
      : {}),
    ...(draft.geofences && draft.geofences.length > 0 ? { geofences: [...draft.geofences] } : {}),
  };

  return { ok: true, config };
}

/** Build a circular geofence from user inputs, returning null if invalid. */
export function buildCircleGeofence(params: {
  id: string;
  name: string;
  lon: number;
  lat: number;
  radiusMeters: number;
}): StreamingGeofence | null {
  const name = params.name.trim();
  if (!name) return null;
  if (
    !Number.isFinite(params.lon) ||
    !Number.isFinite(params.lat) ||
    params.lon < -180 ||
    params.lon > 180 ||
    params.lat < -90 ||
    params.lat > 90
  ) {
    return null;
  }
  if (!Number.isFinite(params.radiusMeters) || params.radiusMeters <= 0) return null;
  return {
    id: params.id,
    name,
    kind: "circle",
    center: [params.lon, params.lat],
    radiusMeters: Math.round(params.radiusMeters),
  };
}

/** Create a stable JSON fingerprint for detecting streaming config edits. */
export function streamingConfigSignature(config: StreamingLayerConfig): string {
  return JSON.stringify(config);
}

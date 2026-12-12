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
  setLayerStatus: (layerId: string, status: StreamingConnectionStatus, error?: string) => void;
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

export type StreamingValidationErrorCode =
  | "emptyUrl"
  | "invalidUrl"
  | "wsSchemeRequired"
  | "httpSchemeRequired"
  | "unsupportedProtocol"
  | "mqttTopicRequired"
  | "sensorThingsRelativeTopic";

/** Validate that a streaming endpoint URL uses a protocol scheme matching `protocol`. */
export function validateStreamingUrl(
  protocol: StreamingProtocol,
  rawUrl: string,
): { ok: true; url: string } | { ok: false; code: StreamingValidationErrorCode } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, code: "emptyUrl" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "invalidUrl" };
  }
  if (protocol === "websocket" || protocol === "mqtt") {
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return { ok: false, code: "wsSchemeRequired" };
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "httpSchemeRequired" };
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
): { ok: true; config: StreamingLayerConfig } | { ok: false; code: StreamingValidationErrorCode } {
  if (!STREAMING_PROTOCOLS.includes(draft.protocol)) {
    return { ok: false, code: "unsupportedProtocol" };
  }
  const urlCheck = validateStreamingUrl(draft.protocol, draft.url);
  if (!urlCheck.ok) {
    return { ok: false, code: urlCheck.code };
  }
  const topic = draft.topic?.trim();
  if (draft.protocol === "mqtt" && !topic) {
    return { ok: false, code: "mqttTopicRequired" };
  }
  if (
    draft.protocol === "sensorthings" &&
    topic &&
    (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(topic) || topic.startsWith("//"))
  ) {
    return { ok: false, code: "sensorThingsRelativeTopic" };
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
  if (!Number.isFinite(params.radiusMeters) || params.radiusMeters < 1) return null;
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

/**
 * Fixed-memory O(1) 5-second rolling throughput tracker (one bucket per second)
 * so high-frequency streams never scan or allocate per-message arrays.
 */
export class StreamingRateTracker {
  private readonly windowSeconds: number;
  private readonly buckets: Uint32Array;
  private readonly bucketSecs: Float64Array;
  private totalEvents = 0;

  constructor(windowSeconds = 5) {
    this.windowSeconds = Math.max(1, Math.round(windowSeconds));
    this.buckets = new Uint32Array(this.windowSeconds);
    this.bucketSecs = new Float64Array(this.windowSeconds).fill(-1);
  }

  record(count: number, nowMs = Date.now()): void {
    if (!Number.isFinite(count) || count <= 0) return;
    const sec = Math.floor(nowMs / 1000);
    const slot = ((sec % this.windowSeconds) + this.windowSeconds) % this.windowSeconds;
    if (this.bucketSecs[slot] !== sec) {
      this.bucketSecs[slot] = sec;
      this.buckets[slot] = 0;
    }
    this.buckets[slot] += count;
    this.totalEvents += count;
  }

  getTotal(): number {
    return this.totalEvents;
  }

  getEventsPerSecond(nowMs = Date.now()): number {
    const curSec = Math.floor(nowMs / 1000);
    const minSec = curSec - this.windowSeconds + 1;
    let sum = 0;
    for (let i = 0; i < this.windowSeconds; i++) {
      if (this.bucketSecs[i] >= minSec && this.bucketSecs[i] <= curSec) {
        sum += this.buckets[i];
      }
    }
    return Number((sum / this.windowSeconds).toFixed(1));
  }

  resetWindow(): void {
    this.buckets.fill(0);
    this.bucketSecs.fill(-1);
  }
}

const approvedStreamLayerIds = new Set<string>();

/** Mark a streaming layer as user-created/approved to connect immediately in this session. */
export function approveStreamAutoConnect(layerId: string): void {
  approvedStreamLayerIds.add(layerId);
}

/** Whether a streaming layer is approved to auto-connect (false for newly opened project files). */
export function isStreamAutoConnectApproved(layerId: string): boolean {
  return approvedStreamLayerIds.has(layerId);
}

/** Clear session stream auto-connect approvals on project switch or reset. */
export function clearStreamAutoConnectApprovals(): void {
  approvedStreamLayerIds.clear();
}

function encodeMqttRemainingLength(length: number): number[] {
  const bytes: number[] = [];
  let x = length;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 128;
    bytes.push(encoded);
  } while (x > 0);
  return bytes;
}

function encodeMqttUtf8(text: string): Uint8Array {
  const utf8 = new TextEncoder().encode(text);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

/** Build a minimal MQTT 3.1.1 CONNECT packet (clean session, keepalive 60s). */
export function buildMqttConnectPacket(clientId: string): Uint8Array<ArrayBuffer> {
  const proto = encodeMqttUtf8("MQTT");
  const cid = encodeMqttUtf8(clientId);
  const variableHeaderLen = proto.length + 4; // level + flags + keepalive(2)
  const remaining = encodeMqttRemainingLength(variableHeaderLen + cid.length);
  const packet = new Uint8Array(
    new ArrayBuffer(1 + remaining.length + variableHeaderLen + cid.length),
  );
  let offset = 0;
  packet[offset++] = 0x10; // CONNECT
  packet.set(remaining, offset);
  offset += remaining.length;
  packet.set(proto, offset);
  offset += proto.length;
  packet[offset++] = 0x04; // Protocol level 4 (MQTT 3.1.1)
  packet[offset++] = 0x02; // Clean session
  packet[offset++] = 0x00;
  packet[offset++] = 60; // Keepalive = 60s
  packet.set(cid, offset);
  return packet;
}

/** Build a minimal MQTT 3.1.1 SUBSCRIBE packet for `topic` at QoS 0. */
export function buildMqttSubscribePacket(
  packetId: number,
  topic: string,
): Uint8Array<ArrayBuffer> {
  const topicBytes = encodeMqttUtf8(topic);
  const bodyLen = 2 + topicBytes.length + 1;
  const remaining = encodeMqttRemainingLength(bodyLen);
  const packet = new Uint8Array(new ArrayBuffer(1 + remaining.length + bodyLen));
  let offset = 0;
  packet[offset++] = 0x82; // SUBSCRIBE (QoS 1 required by spec)
  packet.set(remaining, offset);
  offset += remaining.length;
  packet[offset++] = (packetId >> 8) & 0xff;
  packet[offset++] = packetId & 0xff;
  packet.set(topicBytes, offset);
  offset += topicBytes.length;
  packet[offset] = 0x00; // Requested QoS 0
  return packet;
}

/** Decode one or more MQTT 3.1.1 PUBLISH frames from a binary WebSocket message. */
export function decodeMqttPublishPackets(
  bytes: Uint8Array,
): Array<{ topic: string; payload: string }> {
  const messages: Array<{ topic: string; payload: string }> = [];
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset + 2 <= bytes.length) {
    const header = bytes[offset++];
    const packetType = (header >> 4) & 0x0f;
    const qos = (header >> 1) & 0x03;

    let multiplier = 1;
    let remainingLength = 0;
    let validLength = false;
    for (let i = 0; i < 4 && offset < bytes.length; i++) {
      const encoded = bytes[offset++];
      remainingLength += (encoded & 127) * multiplier;
      multiplier *= 128;
      if ((encoded & 128) === 0) {
        validLength = true;
        break;
      }
    }
    if (!validLength || offset + remainingLength > bytes.length) break;
    const end = offset + remainingLength;
    if (packetType === 3 && remainingLength >= 2) {
      const topicLen = (bytes[offset] << 8) | bytes[offset + 1];
      offset += 2;
      if (offset + topicLen <= end) {
        const topic = decoder.decode(bytes.subarray(offset, offset + topicLen));
        offset += topicLen;
        if (qos > 0 && offset + 2 <= end) offset += 2; // Skip packet identifier
        const payload = decoder.decode(bytes.subarray(offset, end));
        messages.push({ topic, payload });
      }
    }
    offset = end;
  }
  return messages;
}

/**
 * Browser-native MQTT 3.1.1 over WebSocket subscriber adapter for
 * `StreamingLayerController`. Uses the standard `"mqtt"` WebSocket subprotocol
 * with QoS 0 subscriptions and zero external dependencies.
 */
export function subscribeMqttOverWebSocket(
  url: string,
  topic: string,
  onMessage: (payload: unknown, topic: string) => void,
  onError: (error: unknown) => void,
  onReady?: () => void,
): { close(): void } {
  if (typeof WebSocket === "undefined") {
    onError(new Error("WebSocket is not available in this runtime."));
    return { close: () => {} };
  }
  const ws = new WebSocket(url, ["mqtt"]);
  ws.binaryType = "arraybuffer";
  let closed = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const clientId = `geolibre-${Math.random().toString(36).slice(2, 10)}`;

  ws.onopen = () => {
    if (closed) return;
    ws.send(buildMqttConnectPacket(clientId));
  };

  ws.onmessage = (event) => {
    if (closed) return;
    if (!(event.data instanceof ArrayBuffer)) return;
    const bytes = new Uint8Array(event.data);
    if (bytes.length >= 4 && ((bytes[0] >> 4) & 0x0f) === 2) {
      // CONNACK
      if (bytes[3] !== 0) {
        onError(new Error(`MQTT broker rejected connection (code ${bytes[3]}).`));
        ws.close();
        return;
      }
      ws.send(buildMqttSubscribePacket(1, topic));
      onReady?.();
      pingTimer = setInterval(() => {
        if (!closed && ws.readyState === WebSocket.OPEN) {
          ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
        }
      }, 30_000);
      return;
    }
    for (const msg of decodeMqttPublishPackets(bytes)) {
      onMessage(msg.payload, msg.topic);
    }
  };

  ws.onerror = (err) => {
    if (!closed) onError(err);
  };

  return {
    close: () => {
      closed = true;
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
    },
  };
}

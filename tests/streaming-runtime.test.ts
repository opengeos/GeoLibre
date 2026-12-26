import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { useAppStore } from "@geolibre/core";
import { StreamingLayerController } from "../packages/map/src/streaming-controller";
import {
  approveStreamAutoConnect,
  buildCircleGeofence,
  buildMqttConnectPacket,
  buildMqttSubscribePacket,
  buildStreamingLayerConfig,
  clearStreamAutoConnectApprovals,
  decodeMqttPublishPackets,
  isStreamAutoConnectApproved,
  MAX_RECENT_GEOFENCE_ALERTS,
  parseMqttFrames,
  streamingConfigSignature,
  StreamingRateTracker,
  subscribeMqttOverWebSocket,
  useStreamingRuntimeStore,
  validateStreamingUrl,
} from "../apps/geolibre-desktop/src/lib/streaming-runtime";

afterEach(() => {
  useStreamingRuntimeStore.getState().reset();
  clearStreamAutoConnectApprovals();
});

describe("streaming-runtime", () => {
  it("validates protocol-matched endpoint URLs", () => {
    assert.equal(validateStreamingUrl("websocket", "wss://stream.example.com/live").ok, true);
    assert.equal(validateStreamingUrl("websocket", "https://stream.example.com/live").ok, false);
    assert.equal(validateStreamingUrl("mqtt", "ws://broker.example.com:8083/mqtt").ok, true);
    assert.equal(validateStreamingUrl("sse", "https://stream.example.com/events").ok, true);
    assert.equal(validateStreamingUrl("sensorthings", "wss://frost.example.com").ok, false);
    assert.deepEqual(validateStreamingUrl("websocket", null), { ok: false, code: "emptyUrl" });
    assert.deepEqual(validateStreamingUrl("websocket", 12345), { ok: false, code: "invalidUrl" });
  });

  it("builds valid streaming configs and rejects invalid MQTT/SensorThings inputs", () => {
    const missingTopic = buildStreamingLayerConfig({
      protocol: "mqtt",
      url: "wss://broker.example.com/mqtt",
    });
    assert.equal(missingTopic.ok, false);

    const badStFilter = buildStreamingLayerConfig({
      protocol: "sensorthings",
      url: "https://frost.example.com/v1.1/Observations",
      topic: "https://evil.example.com/other",
    });
    assert.equal(badStFilter.ok, false);

    const fence = buildCircleGeofence({
      id: "z1",
      name: "Port Zone",
      lon: -122.4,
      lat: 37.8,
      radiusMeters: 450,
    });
    assert.ok(fence);

    const valid = buildStreamingLayerConfig({
      protocol: "websocket",
      url: "wss://stream.example.com/live",
      entityIdField: "vessel_id",
      trailMaxPoints: "100",
      maxEntities: "500",
      temporalWindowSeconds: "60",
      geofences: [fence],
    });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.config.entityIdField, "vessel_id");
      assert.equal(valid.config.trailMaxPoints, 100);
      assert.equal(valid.config.temporalWindowMs, 60_000);
      assert.equal(valid.config.geofences?.length, 1);
      const identical = buildStreamingLayerConfig({
        protocol: "websocket",
        url: "wss://stream.example.com/live",
        entityIdField: "vessel_id",
        trailMaxPoints: "100",
        maxEntities: "500",
        temporalWindowSeconds: "60",
        geofences: [fence],
      });
      const changed = buildStreamingLayerConfig({
        protocol: "websocket",
        url: "wss://stream.example.com/live",
        entityIdField: "vessel_id",
        trailMaxPoints: "101",
        maxEntities: "500",
        temporalWindowSeconds: "60",
        geofences: [fence],
      });
      assert.ok(identical.ok && changed.ok);
      if (identical.ok && changed.ok) {
        assert.equal(
          streamingConfigSignature(valid.config),
          streamingConfigSignature(identical.config),
        );
        assert.notEqual(
          streamingConfigSignature(valid.config),
          streamingConfigSignature(changed.config),
        );
      }
    }
  });

  it("tracks runtime status, pause, clear trails, and bounded geofence alert history", () => {
    const store = useStreamingRuntimeStore.getState();
    store.setLayerStatus("s1", "connected");
    store.recordLayerSnapshot("s1", {
      entityCount: 12,
      eventsPerSecond: 4.2,
      totalEvents: 21,
      nowMs: 1000,
    });
    assert.equal(useStreamingRuntimeStore.getState().layers.s1.status, "connected");
    assert.equal(useStreamingRuntimeStore.getState().layers.s1.entityCount, 12);

    store.setLayerPaused("s1", true);
    assert.equal(useStreamingRuntimeStore.getState().layers.s1.paused, true);

    store.requestClearTrails("s1");
    assert.equal(useStreamingRuntimeStore.getState().clearTrailSeq.s1, 1);

    for (let i = 0; i < MAX_RECENT_GEOFENCE_ALERTS + 10; i++) {
      store.pushAlert("s1", "Fleet", {
        geofenceId: "z1",
        geofenceName: "Harbor",
        entityId: `v-${i}`,
        transition: "enter",
        lon: -122.4,
        lat: 37.8,
        timestampMs: 1000 + i,
      });
    }
    assert.equal(useStreamingRuntimeStore.getState().alerts.length, MAX_RECENT_GEOFENCE_ALERTS);

    store.removeLayer("s1");
    assert.equal(useStreamingRuntimeStore.getState().layers.s1, undefined);
    assert.equal(useStreamingRuntimeStore.getState().alerts.length, 0);
  });

  it("rejects out-of-range circular geofences", () => {
    assert.equal(
      buildCircleGeofence({ id: "bad", name: "", lon: 0, lat: 0, radiusMeters: 100 }),
      null,
    );
    assert.equal(
      buildCircleGeofence({ id: "bad", name: "X", lon: 200, lat: 0, radiusMeters: 100 }),
      null,
    );
    assert.equal(
      buildCircleGeofence({ id: "bad", name: "X", lon: 0, lat: 0, radiusMeters: -5 }),
      null,
    );
    assert.equal(
      buildCircleGeofence({ id: "too-small", name: "X", lon: 0, lat: 0, radiusMeters: 0.1 }),
      null,
    );
  });

  it("tracks rolling throughput in O(1) buckets and decays to zero when idle", () => {
    const tracker = new StreamingRateTracker(5);
    tracker.record(10, 10_000);
    tracker.record(5, 11_000);
    assert.equal(tracker.getTotal(), 15);
    assert.equal(tracker.getEventsPerSecond(11_500), 3);
    assert.equal(tracker.getEventsPerSecond(20_000), 0);
  });

  it("encodes MQTT 3.1.1 CONNECT/SUBSCRIBE and decodes PUBLISH packets", () => {
    const connect = buildMqttConnectPacket("geolibre-test");
    assert.equal(connect[0], 0x10);
    const sub = buildMqttSubscribePacket(1, "fleet/+/pos");
    assert.equal(sub[0], 0x82);

    const topic = new TextEncoder().encode("fleet/1/pos");
    const payload = new TextEncoder().encode('{"id":"1","lon":-122.4,"lat":37.8}');
    const remLen = 2 + topic.length + payload.length;
    const frame = new Uint8Array(2 + remLen);
    frame[0] = 0x30; // PUBLISH QoS 0
    frame[1] = remLen;
    frame[2] = (topic.length >> 8) & 0xff;
    frame[3] = topic.length & 0xff;
    frame.set(topic, 4);
    frame.set(payload, 4 + topic.length);

    const decoded = decodeMqttPublishPackets(frame);
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0].topic, "fleet/1/pos");
    assert.equal(decoded[0].payload, '{"id":"1","lon":-122.4,"lat":37.8}');

    // Fragmented frame preserves trailing incomplete bytes until the next chunk arrives.
    const half1 = frame.slice(0, 6);
    const half2 = frame.slice(6);
    const partial = parseMqttFrames(half1);
    assert.equal(partial.packets.length, 0);
    assert.equal(partial.remainder.length, 6);
    const merged = new Uint8Array(partial.remainder.length + half2.length);
    merged.set(partial.remainder, 0);
    merged.set(half2, partial.remainder.length);
    const complete = parseMqttFrames(merged);
    assert.equal(complete.packets.length, 1);
    assert.equal(complete.remainder.length, 0);

    // 4 remaining-length bytes all with continuation bit set are rejected as malformed.
    const malformed = parseMqttFrames(new Uint8Array([0x30, 0x80, 0x80, 0x80, 0x80, 0x00]));
    assert.equal(malformed.malformed, true);
    assert.equal(malformed.remainder.length, 0);
  });

  it("reports exact ingested observation counts via StreamingLayerController.onIngest", () => {
    const counts: number[] = [];
    const controller = new StreamingLayerController(
      { protocol: "websocket", url: "wss://stream.example.com/live" },
      {
        onSnapshot: () => {},
        onIngest: (count) => counts.push(count),
      },
      { flushIntervalMs: 100 },
    );
    controller.ingestRawPayload([
      { id: "a", lon: -122.4, lat: 37.8, timestamp: 1000 },
      { id: "b", lon: -122.3, lat: 37.7, timestamp: 1001 },
      { id: "c", lon: -122.2, lat: 37.6, timestamp: 1002 },
    ]);
    assert.deepEqual(counts, [3]);
    controller.stop();
  });

  it("binds stream auto-connect approvals to the exact config signature", () => {
    const config = {
      protocol: "websocket" as const,
      url: "wss://stream.example.com/live",
      topic: "fleet/#",
    };
    approveStreamAutoConnect("layer-1", config);
    assert.equal(isStreamAutoConnectApproved("layer-1", config), true);
    assert.equal(
      isStreamAutoConnectApproved("layer-1", {
        ...config,
        url: "wss://other.example.com/live",
      }),
      false,
    );
    assert.equal(
      isStreamAutoConnectApproved("layer-1", {
        ...config,
        protocol: "mqtt",
      }),
      false,
    );
    assert.equal(
      isStreamAutoConnectApproved("layer-1", {
        ...config,
        topic: "other/#",
      }),
      false,
    );
    clearStreamAutoConnectApprovals();
    assert.equal(isStreamAutoConnectApproved("layer-1", config), false);
  });

  it("invalidates stream auto-connect approvals when switching projects", () => {
    const config = {
      protocol: "websocket" as const,
      url: "wss://stream.example.com/live",
    };
    useAppStore.getState().newProject({ name: "Project A" });
    approveStreamAutoConnect("layer-1", config);
    assert.equal(isStreamAutoConnectApproved("layer-1", config), true);

    useAppStore.getState().newProject({ name: "Project B" });
    assert.equal(isStreamAutoConnectApproved("layer-1", config), false);
  });

  it("rejects oversized MQTT chunks before allocating a combined buffer", () => {
    const MAX_PENDING = 2 * 1024 * 1024;
    const prevWebSocket = globalThis.WebSocket;
    const prevUint8Array = globalThis.Uint8Array;

    const sockets: FakeWebSocket[] = [];

    class FakeWebSocket {
      static readonly OPEN = 1;
      binaryType = "";
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      closed = false;
      constructor() {
        sockets.push(this);
      }
      send() {}
      close() {
        this.closed = true;
      }
    }

    const errors: string[] = [];
    let maxAllocatedLength = 0;
    const TrackedUint8Array = new Proxy(prevUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === "number" && args[0] > maxAllocatedLength) {
          maxAllocatedLength = args[0];
        }
        return Reflect.construct(target, args, newTarget);
      },
    });

    try {
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        writable: true,
        value: FakeWebSocket,
      });

      const sub = subscribeMqttOverWebSocket(
        "wss://broker.example.com/mqtt",
        "fleet/#",
        () => {},
        (err) => errors.push(err instanceof Error ? err.message : String(err)),
      );
      const activeSocket = sockets[0];
      assert.ok(activeSocket);

      // Seed an incomplete MQTT PUBLISH header (declares 200-byte remaining length, only 4 bytes supplied).
      const partialBuf = new Uint8Array([0x30, 0xc8, 0x01, 0x00]).buffer;
      activeSocket.onmessage?.({ data: partialBuf });
      assert.equal(errors.length, 0);
      assert.equal(activeSocket.closed, false);

      // Deliver a chunk whose combined size exceeds MAX_MQTT_PENDING_BYTES and verify no oversized copy is allocated.
      const largeBuf = new ArrayBuffer(MAX_PENDING);
      Object.defineProperty(globalThis, "Uint8Array", {
        configurable: true,
        writable: true,
        value: TrackedUint8Array,
      });
      activeSocket.onmessage?.({ data: largeBuf });
      Object.defineProperty(globalThis, "Uint8Array", {
        configurable: true,
        writable: true,
        value: prevUint8Array,
      });

      assert.equal(maxAllocatedLength, 0);
      assert.equal(activeSocket.closed, true);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /exceeded maximum size/);
      sub.close();

      // A single complete PUBLISH packet larger than MAX_PENDING when pending is empty
      // requires no combined allocation and should still parse and deliver normally.
      const delivered: Array<{ payload: unknown; topic: string }> = [];
      const largeErrors: string[] = [];
      const largeSub = subscribeMqttOverWebSocket(
        "wss://broker.example.com/mqtt",
        "fleet/#",
        (payload, topic) => delivered.push({ payload, topic }),
        (err) => largeErrors.push(err instanceof Error ? err.message : String(err)),
      );
      const largeSocket = sockets[1];
      assert.ok(largeSocket);

      const topicBytes = new TextEncoder().encode("fleet/batch");
      const payloadLen = MAX_PENDING + 1024;
      const remLen = 2 + topicBytes.length + payloadLen;
      const remBytes: number[] = [];
      let rem = remLen;
      do {
        let encoded = rem % 128;
        rem = Math.floor(rem / 128);
        if (rem > 0) encoded |= 128;
        remBytes.push(encoded);
      } while (rem > 0);
      const packet = new Uint8Array(1 + remBytes.length + remLen);
      let off = 0;
      packet[off++] = 0x30;
      packet.set(remBytes, off);
      off += remBytes.length;
      packet[off++] = (topicBytes.length >> 8) & 0xff;
      packet[off++] = topicBytes.length & 0xff;
      packet.set(topicBytes, off);
      off += topicBytes.length;
      packet.fill(0x61, off); // 'a'

      largeSocket.onmessage?.({ data: packet.buffer });
      assert.equal(largeSocket.closed, false);
      assert.equal(largeErrors.length, 0);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]?.topic, "fleet/batch");
      assert.equal(String(delivered[0]?.payload).length, payloadLen);
      largeSub.close();
    } finally {
      Object.defineProperty(globalThis, "Uint8Array", {
        configurable: true,
        writable: true,
        value: prevUint8Array,
      });
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        writable: true,
        value: prevWebSocket,
      });
    }
  });
});

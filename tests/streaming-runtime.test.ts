import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { StreamingLayerController } from "../packages/map/src/streaming-controller";
import {
  buildCircleGeofence,
  buildStreamingLayerConfig,
  MAX_RECENT_GEOFENCE_ALERTS,
  streamingConfigSignature,
  useStreamingRuntimeStore,
  validateStreamingUrl,
} from "../apps/geolibre-desktop/src/lib/streaming-runtime";

afterEach(() => {
  useStreamingRuntimeStore.getState().reset();
});

describe("streaming-runtime", () => {
  it("validates protocol-matched endpoint URLs", () => {
    assert.equal(validateStreamingUrl("websocket", "wss://stream.example.com/live").ok, true);
    assert.equal(validateStreamingUrl("websocket", "https://stream.example.com/live").ok, false);
    assert.equal(validateStreamingUrl("mqtt", "ws://broker.example.com:8083/mqtt").ok, true);
    assert.equal(validateStreamingUrl("sse", "https://stream.example.com/events").ok, true);
    assert.equal(validateStreamingUrl("sensorthings", "wss://frost.example.com").ok, false);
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
      assert.equal(streamingConfigSignature(valid.config), streamingConfigSignature(valid.config));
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
});

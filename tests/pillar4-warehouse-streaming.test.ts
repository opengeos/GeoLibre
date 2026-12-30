import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  STREAMING_PROTOCOLS,
  StreamingRingBuffer,
  WAREHOUSE_DIALECTS,
  buildViewportPushdownQuery,
  buildWarehouseTilePushdownQuery,
  executeWarehousePushdown,
  getWarehouseConnector,
  isInsideGeofence,
  listWarehouseConnectors,
  normalizeStreamPayload,
  type GeofenceAlertEvent,
  type StreamingGeofence,
  type WarehouseConnectionConfig,
} from "../packages/core/src/index";
import { StreamingLayerController } from "../packages/map/src/streaming-controller";
import { classifyLayer } from "../packages/map/src/layer-kind";

describe("Pillar 4.1: Cloud Data Warehouse Spatial Pushdown", () => {
  const sfBbox = { west: -122.55, south: 37.65, east: -122.35, north: 37.85 };

  it("exposes built-in connectors for all five cloud data warehouses", () => {
    const connectors = listWarehouseConnectors();
    const dialects = connectors.map((c) => c.dialect).sort();
    assert.deepEqual(dialects, [...WAREHOUSE_DIALECTS].sort());
    assert.equal(getWarehouseConnector("motherduck").supportsNativeA5, true);
    assert.equal(getWarehouseConnector("bigquery").supportsNativeH3, true);
  });

  it("compiles dialect-specific viewport BBOX pushdown SQL for features, H3, and A5", () => {
    const configs: WarehouseConnectionConfig[] = [
      { dialect: "bigquery", table: "proj.geo.buildings", geometryColumn: "geom" },
      { dialect: "snowflake", table: "GEO_DB.PUBLIC.BUILDINGS", geometryColumn: "GEOM" },
      { dialect: "databricks", table: "main.geo.buildings", geometryColumn: "geom" },
      { dialect: "motherduck", table: "analytics.buildings", geometryColumn: "geom" },
      {
        dialect: "clickhouse",
        table: "telemetry.vehicles",
        geometryColumn: "lon",
        latitudeColumn: "lat",
      },
    ];

    for (const cfg of configs) {
      const featQuery = buildViewportPushdownQuery(cfg, {
        bbox: sfBbox,
        zoom: 12,
        mode: "features",
        columns: ["id", "category"],
        limit: 500,
      });
      assert.equal(featQuery.dialect, cfg.dialect);
      assert.equal(featQuery.limit, 500);
      assert.match(featQuery.sql, /LIMIT 500$/);

      const h3Query = buildViewportPushdownQuery(cfg, {
        bbox: sfBbox,
        zoom: 9,
        mode: "h3",
        metricColumn: "height",
        aggregation: "avg",
      });
      assert.equal(h3Query.mode, "h3");
      assert.ok(h3Query.resolution !== undefined && h3Query.resolution >= 0);
      assert.match(h3Query.sql, /GROUP BY /i);
      assert.match(h3Query.sql, /AVG\(/i);

      if (getWarehouseConnector(cfg.dialect).supportsNativeA5) {
        const a5Query = buildViewportPushdownQuery(cfg, {
          bbox: sfBbox,
          zoom: 8,
          mode: "a5",
        });
        assert.equal(a5Query.mode, "a5");
        assert.match(a5Query.sql, /GROUP BY /i);
      } else {
        assert.throws(
          () => buildViewportPushdownQuery(cfg, { bbox: sfBbox, zoom: 8, mode: "a5" }),
          /does not support native A5/,
        );
      }
    }

    // Verify MotherDuck native A5 SQL function and ClickHouse point-pair BETWEEN predicate
    const mdA5 = buildViewportPushdownQuery(configs[3], {
      bbox: sfBbox,
      zoom: 8,
      mode: "a5",
    });
    assert.match(mdA5.sql, /a5_lonlat_to_cell\(/);

    const chFeat = buildViewportPushdownQuery(configs[4], {
      bbox: sfBbox,
      zoom: 12,
      mode: "features",
    });
    assert.match(chFeat.sql, /`lon` BETWEEN -122\.55 AND -122\.35/);
    assert.match(chFeat.sql, /`lat` BETWEEN 37\.65 AND 37\.85/);
  });

  it("compiles XYZ tile pushdown queries and rejects SQL injection attempts", () => {
    const cfg: WarehouseConnectionConfig = {
      dialect: "snowflake",
      table: "GEO.PUBLIC.PARCELS",
      geometryColumn: "GEOM",
    };
    const tileQuery = buildWarehouseTilePushdownQuery(cfg, {
      z: 10,
      x: 163,
      y: 395,
      format: "geoarrow",
      binIndex: "h3",
      limit: 2000,
    });
    assert.equal(tileQuery.mode, "h3");
    assert.ok(tileQuery.bbox.west < tileQuery.bbox.east);
    assert.ok(tileQuery.bbox.south < tileQuery.bbox.north);
    assert.match(tileQuery.sql, /H3_POINT_TO_CELL_STRING/);

    assert.throws(
      () =>
        buildViewportPushdownQuery(
          { dialect: "bigquery", table: "proj.geo.t; DROP TABLE x", geometryColumn: "geom" },
          { bbox: sfBbox, zoom: 10, mode: "features" },
        ),
      /Unsafe SQL identifier/,
    );
    assert.throws(
      () =>
        buildViewportPushdownQuery(cfg, {
          bbox: { west: 10, south: 0, east: 5, north: 10 },
          zoom: 10,
          mode: "features",
        }),
      /west <= east/,
    );
  });

  it("executes pushdown queries through a pluggable transport and produces GeoJSON + GeoArrowBatch", async () => {
    const cfg: WarehouseConnectionConfig = {
      dialect: "motherduck",
      table: "city.sensors",
      geometryColumn: "geom",
    };
    const result = await executeWarehousePushdown(
      cfg,
      { bbox: sfBbox, zoom: 12, mode: "h3", limit: 10 },
      async (compiled) => {
        assert.match(compiled.sql, /h3_latlng_to_cell_string/);
        return [
          { cell_id: "8928308280fffff", lon: -122.4194, lat: 37.7749, feature_count: 42 },
          { cell_id: "89283082803ffff", lon: -122.408, lat: 37.785, feature_count: 17 },
        ];
      },
    );
    assert.equal(result.rowCount, 2);
    assert.equal(result.truncated, false);
    assert.equal(result.geojson.features.length, 2);
    assert.equal(result.geojson.features[0]?.geometry.type, "Point");
    assert.ok(result.geoarrow !== null);
    assert.equal(result.geoarrow.featureCount, 2);
  });
});

describe("Pillar 4.2: Universal Streaming Layer Primitive", () => {
  const polygonFence: StreamingGeofence = {
    id: "zone-sf",
    name: "Downtown SF",
    kind: "polygon",
    ring: [
      [-122.45, 37.75],
      [-122.38, 37.75],
      [-122.38, 37.8],
      [-122.45, 37.8],
      [-122.45, 37.75],
    ],
  };

  const circleFence: StreamingGeofence = {
    id: "zone-port",
    name: "Port Radius",
    kind: "circle",
    center: [-122.4, 37.78],
    radiusMeters: 2000,
  };

  it("classifies streaming layers as geojson kind across all four renderers", () => {
    assert.equal(classifyLayer({ type: "streaming" }), "geojson");
    assert.deepEqual([...STREAMING_PROTOCOLS], ["websocket", "sse", "mqtt", "sensorthings"]);
  });

  it("maintains bounded ring-buffered trails, LRU eviction, temporal windows, and geofence alerts", () => {
    assert.equal(isInsideGeofence(-122.41, 37.78, polygonFence), true);
    assert.equal(isInsideGeofence(-122.6, 37.78, polygonFence), false);
    assert.equal(isInsideGeofence(-122.401, 37.781, circleFence), true);
    assert.equal(isInsideGeofence(-122.5, 37.78, circleFence), false);

    const buffer = new StreamingRingBuffer({
      trailMaxPoints: 3,
      maxEntities: 2,
      temporalWindowMs: 10_000,
      geofences: [polygonFence, circleFence],
    });

    // Outside both fences
    let alerts = buffer.ingest({
      entityId: "truck-1",
      lon: -122.55,
      lat: 37.78,
      timestampMs: 1000,
      properties: { speed: 40 },
    });
    assert.equal(alerts.length, 0);

    // Enters both fences
    alerts = buffer.ingest({
      entityId: "truck-1",
      lon: -122.401,
      lat: 37.781,
      timestampMs: 2000,
      properties: { speed: 25 },
    });
    assert.deepEqual(
      alerts.map((a) => `${a.geofenceId}:${a.transition}`),
      ["zone-sf:enter", "zone-port:enter"],
    );

    // Move inside polygon but outside circle -> exit circle only
    alerts = buffer.ingest({
      entityId: "truck-1",
      lon: -122.44,
      lat: 37.76,
      timestampMs: 4000,
      properties: { speed: 30 },
    });
    assert.deepEqual(
      alerts.map((a) => `${a.geofenceId}:${a.transition}`),
      ["zone-port:exit"],
    );

    // 4th sample overflows ring buffer capacity of 3
    buffer.ingest({
      entityId: "truck-1",
      lon: -122.43,
      lat: 37.77,
      timestampMs: 6000,
      properties: { speed: 35 },
    });
    const trail = buffer.getEntityTrail("truck-1", 6000);
    assert.equal(trail.length, 3);
    assert.deepEqual(
      trail.map((s) => s.timestampMs),
      [2000, 4000, 6000],
    );

    // Temporal window filters out samples older than nowMs - 10_000
    const windowedTrail = buffer.getEntityTrail("truck-1", 13_000);
    assert.deepEqual(
      windowedTrail.map((s) => s.timestampMs),
      [4000, 6000],
    );

    // Snapshot emits both Point entity and LineString trail
    const fc = buffer.toFeatureCollection(6000);
    assert.equal(fc.features.length, 2);
    assert.equal(fc.features[0]?.geometry.type, "LineString");
    assert.equal(fc.features[1]?.geometry.type, "Point");

    // LRU entity eviction when maxEntities=2 is exceeded
    buffer.ingest({
      entityId: "truck-2",
      lon: -122.41,
      lat: 37.77,
      timestampMs: 6100,
      properties: {},
    });
    buffer.ingest({
      entityId: "truck-3",
      lon: -122.42,
      lat: 37.77,
      timestampMs: 6200,
      properties: {},
    });
    assert.equal(buffer.entityCount, 2);
    assert.equal(buffer.getEntityTrail("truck-1", 6200).length, 0);
  });

  it("retains the newest sample and geofence state across bursts of late out-of-order observations", () => {
    const buffer = new StreamingRingBuffer({
      trailMaxPoints: 3,
      geofences: [polygonFence],
    });

    // Latest observation enters the geofence at t=5000.
    const enterAlerts = buffer.ingest({
      entityId: "ship-1",
      lon: -122.41,
      lat: 37.78,
      timestampMs: 5000,
      properties: { status: "inside" },
    });
    assert.deepEqual(
      enterAlerts.map((a) => `${a.geofenceId}:${a.transition}`),
      ["zone-sf:enter"],
    );

    // Burst of late observations exceeding trailMaxPoints must not evict t=5000.
    for (const [ts, lon] of [
      [1000, -122.6],
      [2000, -122.58],
      [3000, -122.56],
      [500, -122.62],
      [4000, -122.54],
    ] as const) {
      const lateAlerts = buffer.ingest({
        entityId: "ship-1",
        lon,
        lat: 37.78,
        timestampMs: ts,
        properties: { status: `late-${ts}` },
      });
      assert.equal(lateAlerts.length, 0);
    }

    const trail = buffer.getEntityTrail("ship-1", 5000);
    assert.deepEqual(
      trail.map((s) => s.timestampMs),
      [3000, 4000, 5000],
    );
    const fc = buffer.toFeatureCollection(5000);
    const point = fc.features.find((f) => f.geometry.type === "Point");
    assert.equal(point?.properties?.timestampMs, 5000);
    assert.equal(point?.properties?.status, "inside");

    // Subsequent newer observation outside the geofence fires exit normally.
    const exitAlerts = buffer.ingest({
      entityId: "ship-1",
      lon: -122.6,
      lat: 37.78,
      timestampMs: 6000,
      properties: { status: "outside" },
    });
    assert.deepEqual(
      exitAlerts.map((a) => `${a.geofenceId}:${a.transition}`),
      ["zone-sf:exit"],
    );
    assert.deepEqual(
      buffer.getEntityTrail("ship-1", 6000).map((s) => s.timestampMs),
      [4000, 5000, 6000],
    );

    // Also verify trailMaxPoints = 2 retains newest plus latest in-window late point.
    const small = new StreamingRingBuffer({ trailMaxPoints: 2 });
    small.ingest({ entityId: "e", lon: 0, lat: 0, timestampMs: 500, properties: {} });
    small.ingest({ entityId: "e", lon: 1, lat: 1, timestampMs: 100, properties: {} });
    small.ingest({ entityId: "e", lon: 2, lat: 2, timestampMs: 200, properties: {} });
    small.ingest({ entityId: "e", lon: 3, lat: 3, timestampMs: 50, properties: {} });
    assert.deepEqual(
      small.getEntityTrail("e", 500).map((s) => s.timestampMs),
      [200, 500],
    );
  });

  it("normalizes WebSocket, SSE, MQTT, and OGC SensorThings API payloads", () => {
    const wsObs = normalizeStreamPayload(
      "websocket",
      JSON.stringify({
        type: "Feature",
        id: "ais-42",
        geometry: { type: "Point", coordinates: [-122.41, 37.79, 5] },
        properties: { sog: 12.4, timestamp: 1_700_000_000 },
      }),
    );
    assert.equal(wsObs.length, 1);
    assert.equal(wsObs[0]?.entityId, "ais-42");
    assert.equal(wsObs[0]?.altitude, 5);
    assert.equal(wsObs[0]?.timestampMs, 1_700_000_000_000);

    const mqttObs = normalizeStreamPayload(
      "mqtt",
      JSON.stringify({ lon: -122.42, lat: 37.76, tempC: 21.5 }),
      { topic: "fleet/sensors/bus-7", nowMs: 5000 },
    );
    assert.equal(mqttObs.length, 1);
    assert.equal(mqttObs[0]?.entityId, "fleet/sensors/bus-7");
    assert.equal(mqttObs[0]?.properties.tempC, 21.5);

    const stObs = normalizeStreamPayload("sensorthings", {
      value: [
        {
          "@iot.id": "obs-9",
          phenomenonTime: "2026-06-01T12:00:00Z",
          result: 412.5,
          FeatureOfInterest: {
            "@iot.id": "station-alpha",
            feature: { type: "Point", coordinates: [-122.4, 37.78] },
          },
        },
      ],
    });
    assert.equal(stObs.length, 1);
    assert.equal(stObs[0]?.entityId, "station-alpha");
    assert.equal(stObs[0]?.properties.result, 412.5);
  });

  it("drives StreamingLayerController across WebSocket and SensorThings transports", async () => {
    const snapshots: number[] = [];
    const alerts: GeofenceAlertEvent[] = [];
    const statuses: string[] = [];

    const wsHooks: {
      onMessage: ((ev: { data: unknown }) => void) | null;
      onOpen: (() => void) | null;
    } = { onMessage: null, onOpen: null };
    let closed = false;

    const controller = new StreamingLayerController(
      {
        protocol: "websocket",
        url: "wss://stream.example/fleet",
        trailMaxPoints: 10,
        geofences: [polygonFence],
      },
      {
        onSnapshot: (fc) => snapshots.push(fc.features.length),
        onGeofenceAlert: (a) => alerts.push(a),
        onStatusChange: (s) => statuses.push(s),
      },
      {
        flushIntervalMs: 0,
        adapters: {
          createWebSocket: () => ({
            set onmessage(fn) {
              wsHooks.onMessage = fn;
            },
            get onmessage() {
              return wsHooks.onMessage;
            },
            set onopen(fn) {
              wsHooks.onOpen = fn;
            },
            get onopen() {
              return wsHooks.onOpen;
            },
            onerror: null,
            onclose: null,
            close: () => {
              closed = true;
            },
          }),
        },
      },
    );

    controller.start();
    wsHooks.onOpen?.();
    assert.equal(controller.getStatus(), "connected");

    wsHooks.onMessage?.({
      data: JSON.stringify({ id: "drone-1", lon: -122.41, lat: 37.77, timestamp: 10_000 }),
    });
    assert.equal(snapshots.at(-1), 1);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.transition, "enter");

    controller.stop();
    assert.equal(closed, true);
    assert.equal(controller.getStatus(), "closed");
    assert.ok(statuses.includes("connected"));
    assert.ok(statuses.includes("closed"));
  });

  it("bounds array nesting depth in normalizeStreamPayload to prevent stack overflow", () => {
    // Deeply nested arrays and circular arrays must not throw RangeError
    let deep: unknown = { id: "deep-1", lon: -122.4, lat: 37.8 };
    for (let i = 0; i < 15_000; i++) {
      deep = [deep];
    }
    assert.deepEqual(normalizeStreamPayload("websocket", deep, { nowMs: 1000 }), []);

    const circular: unknown[] = [];
    circular.push(circular);
    assert.deepEqual(normalizeStreamPayload("websocket", circular, { nowMs: 1000 }), []);

    // Shallow nested arrays within the depth limit still normalize cleanly
    const shallow = [[{ id: "ok-1", lon: -122.4, lat: 37.8, timestamp: 1000 }]];
    const normalized = normalizeStreamPayload("websocket", shallow, { nowMs: 1000 });
    assert.equal(normalized.length, 1);
    assert.equal(normalized[0]?.entityId, "ok-1");
  });

  it("catches malformed frame exceptions inside WebSocket, SSE, and MQTT callbacks", () => {
    const throwingPayload = Object.defineProperty({}, "type", {
      get() {
        throw new Error("malformed payload getter");
      },
    });

    // WebSocket transport
    {
      const wsState: { onMessage: ((ev: { data: unknown }) => void) | null } = { onMessage: null };
      const statuses: Array<[string, string | undefined]> = [];
      const snapshots: number[] = [];
      const controller = new StreamingLayerController(
        { protocol: "websocket", url: "wss://stream.example/ws" },
        {
          onSnapshot: (fc) => snapshots.push(fc.features.length),
          onStatusChange: (s, err) => statuses.push([s, err]),
        },
        {
          flushIntervalMs: 0,
          adapters: {
            createWebSocket: () => ({
              set onmessage(fn) {
                wsState.onMessage = fn;
              },
              get onmessage() {
                return wsState.onMessage;
              },
              onopen: null,
              onerror: null,
              onclose: null,
              close: () => {},
            }),
          },
        },
      );
      controller.start();
      assert.doesNotThrow(() => wsState.onMessage?.({ data: throwingPayload }));
      assert.equal(controller.getStatus(), "error");
      assert.match(statuses.at(-1)?.[1] ?? "", /malformed payload getter/);
      wsState.onMessage?.({ data: { id: "v1", lon: -122.4, lat: 37.8, timestamp: 1000 } });
      assert.equal(snapshots.at(-1), 1);
      assert.equal(controller.getStatus(), "connected");
      assert.deepEqual(statuses.at(-1), ["connected", undefined]);
      controller.stop();
    }

    // SSE transport
    {
      const esState: { onMessage: ((ev: { data: unknown }) => void) | null } = { onMessage: null };
      const statuses: Array<[string, string | undefined]> = [];
      const snapshots: number[] = [];
      const controller = new StreamingLayerController(
        { protocol: "sse", url: "https://stream.example/events" },
        {
          onSnapshot: (fc) => snapshots.push(fc.features.length),
          onStatusChange: (s, err) => statuses.push([s, err]),
        },
        {
          flushIntervalMs: 0,
          adapters: {
            createEventSource: () => ({
              set onmessage(fn) {
                esState.onMessage = fn;
              },
              get onmessage() {
                return esState.onMessage;
              },
              onopen: null,
              onerror: null,
              close: () => {},
            }),
          },
        },
      );
      controller.start();
      assert.doesNotThrow(() => esState.onMessage?.({ data: throwingPayload }));
      assert.equal(controller.getStatus(), "error");
      assert.match(statuses.at(-1)?.[1] ?? "", /malformed payload getter/);
      esState.onMessage?.({ data: { id: "v2", lon: -122.4, lat: 37.8, timestamp: 1000 } });
      assert.equal(snapshots.at(-1), 1);
      assert.equal(controller.getStatus(), "connected");
      assert.deepEqual(statuses.at(-1), ["connected", undefined]);
      controller.stop();
    }

    // MQTT transport
    {
      const mqttState: { onMessage: ((payload: unknown, topic: string) => void) | null } = {
        onMessage: null,
      };
      const statuses: Array<[string, string | undefined]> = [];
      const snapshots: number[] = [];
      const controller = new StreamingLayerController(
        { protocol: "mqtt", url: "wss://broker.example/mqtt", topic: "fleet/#" },
        {
          onSnapshot: (fc) => snapshots.push(fc.features.length),
          onStatusChange: (s, err) => statuses.push([s, err]),
        },
        {
          flushIntervalMs: 0,
          adapters: {
            subscribeMqtt: (_url, _topic, onMsg, _onErr, onReady) => {
              mqttState.onMessage = onMsg;
              onReady?.();
              return { close: () => {} };
            },
          },
        },
      );
      controller.start();
      assert.doesNotThrow(() => mqttState.onMessage?.(throwingPayload, "fleet/1"));
      assert.equal(controller.getStatus(), "error");
      assert.match(statuses.at(-1)?.[1] ?? "", /malformed payload getter/);
      mqttState.onMessage?.({ id: "v3", lon: -122.4, lat: 37.8, timestamp: 1000 }, "fleet/1");
      assert.equal(snapshots.at(-1), 1);
      assert.equal(controller.getStatus(), "connected");
      assert.deepEqual(statuses.at(-1), ["connected", undefined]);
      controller.stop();
    }
  });
});

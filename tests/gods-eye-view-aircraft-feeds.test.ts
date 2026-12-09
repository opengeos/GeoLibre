import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADSB_LOL_EDGE_URL,
  AIRCRAFT_MODEL_ALL_LIMIT,
  AIRCRAFT_MODEL_PROXIMITY_LIMIT,
  OPEN_SKY_EDGE_URL,
  aircraftToCzml,
  buildAircraftFeedUrl,
  fetchMilitaryFlightsCzml,
  fetchOpenSkyCzml,
  normalizeAdsbLolAircraft,
  normalizeOpenSkyAircraft,
  predictAircraftPosition,
  type AircraftObservation,
} from "../packages/plugins/src/plugins/gods-eye-view-aircraft-feeds";
import {
  aircraftOrientationQuaternion,
  buildAircraftGlb,
  getAircraftModelDataUri,
  getAircraftModelUri,
} from "../packages/plugins/src/plugins/gods-eye-view-aircraft-model";

const observation: AircraftObservation = {
  id: "abc123",
  callsign: "TEST1",
  longitude: 0,
  latitude: 0,
  altitudeM: 1_000,
  speedMps: 100,
  courseDeg: 90,
  verticalRateMps: 2,
  observedAtMs: Date.parse("2026-09-20T12:00:00Z"),
  onGround: false,
};

describe("God's Eye View aircraft feeds", () => {
  it("normalizes OpenSky array records and their Unix timestamps", () => {
    const row = [
      "ABC123",
      " TEST1 ",
      "United States",
      1_795_000_000,
      1_795_000_005,
      -77,
      39,
      9_000,
      false,
      210,
      270,
      -3,
      null,
      9_200,
    ];
    const value = normalizeOpenSkyAircraft(row, 0);
    assert.equal(value?.id, "abc123");
    assert.equal(value?.callsign, "TEST1");
    assert.equal(value?.altitudeM, 9_200);
    assert.equal(value?.observedAtMs, 1_795_000_005_000);
    assert.equal(value?.verticalRateMps, -3);
  });

  it("normalizes adsb.lol readsb units and age fields", () => {
    const value = normalizeAdsbLolAircraft(
      {
        hex: "~AE1234",
        flight: " RCH123 ",
        lon: -77,
        lat: 39,
        alt_baro: 10_000,
        gs: 200,
        track: 450,
        baro_rate: 600,
        seen_pos: 2,
        t: "C17",
        r: "01-0001",
      },
      1_000_000,
    );
    assert.equal(value?.id, "ae1234");
    assert.equal(value?.observedAtMs, 998_000);
    assert.ok(Math.abs((value?.altitudeM ?? 0) - 3_048) < 0.001);
    assert.ok(Math.abs((value?.speedMps ?? 0) - 102.8888) < 0.001);
    assert.equal(value?.courseDeg, 90);
    assert.ok(Math.abs((value?.verticalRateMps ?? 0) - 3.048) < 0.001);
  });

  it("dead-reckons position and altitude into unique CZML samples", () => {
    const east = predictAircraftPosition(observation, 60);
    assert.ok(east[0] > 0.05 && east[0] < 0.06);
    assert.ok(Math.abs(east[1]) < 0.001);
    assert.equal(east[2], 1_120);

    const now = new Date("2026-09-20T12:00:10Z");
    const payload = aircraftToCzml([observation], now, {
      name: "Test Flights",
      idPrefix: "test",
      color: [1, 2, 3, 255],
      coastSeconds: 45,
    });
    assert.equal(payload.packets.length, 2);
    assert.equal(payload.attributes.features.length, 1);
    assert.deepEqual(
      (payload.packets[1].position as { cartographicDegrees: number[] }).cartographicDegrees.filter(
        (_, index) => index % 4 === 0,
      ),
      [0, 45],
    );
  });

  it("selects matching local and edge proxy routes", () => {
    assert.equal(buildAircraftFeedUrl("opensky", false), OPEN_SKY_EDGE_URL);
    assert.equal(buildAircraftFeedUrl("military", false), ADSB_LOL_EDGE_URL);
    assert.equal(buildAircraftFeedUrl("opensky", true), "/opensky/states");
    assert.equal(buildAircraftFeedUrl("military", true), "/adsb-lol/military");
  });

  it("bounds ADSBDB enrichment to the nearest aircraft budget", async () => {
    const calls: string[] = [];
    const states = Array.from({ length: 12 }, (_, index) => [
      (0x100000 + index).toString(16),
      `TEST${index}`,
      "US",
      null,
      1_795_000_000,
      index,
      0,
      1_000,
      false,
      100,
      90,
      0,
      null,
      1_000,
    ]);
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url === OPEN_SKY_EDGE_URL) {
        return new Response(JSON.stringify({ time: 1_795_000_000, states }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          response: { aircraft: { registration: "N1", manufacturer: "Test" } },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const payload = await fetchOpenSkyCzml(
      { start: new Date(), stop: new Date(), current: new Date() },
      { fetch: fetcher, bounds: [-1, -1, 1, 1] },
    );
    assert.equal(payload.attributes.features.length, 12);
    assert.equal(
      calls.filter((url) => url.startsWith("https://tiles.geolibre.app/adsbdb/")).length,
      8,
    );
  });

  it("selects nearby enrichment candidates across the antimeridian", async () => {
    const enriched: string[] = [];
    const states = Array.from({ length: 9 }, (_, index) => [
      (0x200000 + index).toString(16),
      `DATE${index}`,
      "US",
      null,
      1_795_000_000,
      index === 8 ? -179.9 : 170 + index,
      0,
      1_000,
      false,
      100,
      90,
      0,
      null,
      1_000,
    ]);
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === OPEN_SKY_EDGE_URL) {
        return new Response(JSON.stringify({ time: 1_795_000_000, states }), { status: 200 });
      }
      enriched.push(url.split("/").at(-1) ?? "");
      return new Response('{"response":{"aircraft":null}}', { status: 200 });
    }) as typeof fetch;

    await fetchOpenSkyCzml(
      { start: new Date(), stop: new Date(), current: new Date() },
      { fetch: fetcher, bounds: [179.7, -1, -179.7, 1] },
    );

    assert.equal(enriched.length, 8);
    assert.ok(enriched.includes("200008"));
  });

  it("retries transient ADSBDB enrichment failures on the next refresh", async () => {
    let enrichmentCalls = 0;
    const states = [["300000", "RETRY", "US", null, 1_795_000_000, 0, 0, 1_000, false, 100, 90, 0]];
    const fetcher = (async (input: string | URL | Request) => {
      if (String(input) === OPEN_SKY_EDGE_URL) {
        return new Response(JSON.stringify({ time: 1_795_000_000, states }), { status: 200 });
      }
      enrichmentCalls += 1;
      if (enrichmentCalls === 1) return new Response("unavailable", { status: 503 });
      return new Response('{"response":{"aircraft":{"registration":"N300"}}}', {
        status: 200,
      });
    }) as typeof fetch;
    const window = { start: new Date(), stop: new Date(), current: new Date() };

    await fetchOpenSkyCzml(window, { fetch: fetcher, bounds: [-1, -1, 1, 1] });
    const retried = await fetchOpenSkyCzml(window, { fetch: fetcher, bounds: [-1, -1, 1, 1] });

    assert.equal(enrichmentCalls, 2);
    assert.equal(retried.attributes.features[0].properties?.registration, "N300");
  });

  it("builds a structurally valid glTF 2.0 GLB aircraft oriented +Z forward and +Y up", () => {
    const glb = buildAircraftGlb();
    assert.equal(glb.byteLength % 4, 0);
    const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
    assert.equal(view.getUint32(0, true), 0x46546c67, "GLB magic is 'glTF'");
    assert.equal(view.getUint32(4, true), 2, "GLB version is 2");
    assert.equal(view.getUint32(8, true), glb.byteLength, "header length matches byteLength");

    const jsonChunkLen = view.getUint32(12, true);
    assert.equal(view.getUint32(16, true), 0x4e4f534a, "first chunk is JSON");
    assert.equal(jsonChunkLen % 4, 0);
    const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonChunkLen))) as {
      asset: { version: string };
      scenes: Array<{ nodes: number[] }>;
      nodes: Array<{ mesh: number }>;
      meshes: Array<{ primitives: Array<{ attributes: { POSITION: number; NORMAL: number } }> }>;
      buffers: Array<{ byteLength: number }>;
      bufferViews: Array<{ byteOffset: number; byteLength: number }>;
      accessors: Array<{
        bufferView: number;
        count: number;
        type: string;
        componentType: number;
        min?: [number, number, number];
        max?: [number, number, number];
      }>;
    };
    assert.equal(gltf.asset.version, "2.0");
    assert.equal(gltf.scenes.length, 1);
    assert.equal(gltf.nodes.length, 1);
    assert.equal(gltf.meshes.length, 1);

    const binChunkStart = 20 + jsonChunkLen;
    const binChunkLen = view.getUint32(binChunkStart, true);
    assert.equal(view.getUint32(binChunkStart + 4, true), 0x004e4942, "second chunk is BIN");
    assert.equal(binChunkStart + 8 + binChunkLen, glb.byteLength);
    assert.ok(binChunkLen >= gltf.buffers[0].byteLength);

    const posAccessor = gltf.accessors[gltf.meshes[0].primitives[0].attributes.POSITION];
    const normAccessor = gltf.accessors[gltf.meshes[0].primitives[0].attributes.NORMAL];
    assert.equal(posAccessor.type, "VEC3");
    assert.equal(normAccessor.type, "VEC3");
    assert.equal(posAccessor.count, normAccessor.count);
    assert.equal(posAccessor.count % 3, 0);
    assert.ok(posAccessor.count >= 60, "aircraft mesh contains multiple facets");

    // Verify nose (+Z), symmetric wingspan (+/-X), and dorsal tailfin (+Y).
    const [minX, minY, minZ] = posAccessor.min ?? [0, 0, 0];
    const [maxX, maxY, maxZ] = posAccessor.max ?? [0, 0, 0];
    assert.ok(maxZ > 15 && minZ < -15, "fuselage spans +Z nose to -Z tail");
    assert.ok(maxX > 15 && Math.abs(minX + maxX) < 1e-4, "wingspan is symmetric along X");
    assert.ok(maxY > 5 && maxY > Math.abs(minY) * 2, "vertical tailfin extends along +Y");

    const binDataStart = binChunkStart + 8;
    const posView = gltf.bufferViews[posAccessor.bufferView];
    const normView = gltf.bufferViews[normAccessor.bufferView];
    let signedVolume = 0;
    for (let v = 0; v < posAccessor.count; v += 1) {
      const po = binDataStart + posView.byteOffset + v * 12;
      const no = binDataStart + normView.byteOffset + v * 12;
      const px = view.getFloat32(po, true);
      const py = view.getFloat32(po + 4, true);
      const pz = view.getFloat32(po + 8, true);
      const nx = view.getFloat32(no, true);
      const ny = view.getFloat32(no + 4, true);
      const nz = view.getFloat32(no + 8, true);
      assert.ok(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz));
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-4, "normals are unit length");
    }
    for (let t = 0; t < posAccessor.count / 3; t += 1) {
      const o = binDataStart + posView.byteOffset + t * 36;
      const ax = view.getFloat32(o, true);
      const ay = view.getFloat32(o + 4, true);
      const az = view.getFloat32(o + 8, true);
      const bx = view.getFloat32(o + 12, true);
      const by = view.getFloat32(o + 16, true);
      const bz = view.getFloat32(o + 20, true);
      const cx = view.getFloat32(o + 24, true);
      const cy = view.getFloat32(o + 28, true);
      const cz = view.getFloat32(o + 32, true);
      signedVolume +=
        (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
    assert.ok(signedVolume > 0, "closed aircraft mesh triangles face outward");

    const uri = getAircraftModelDataUri();
    assert.ok(uri.startsWith("data:model/gltf-binary;base64,"));
    assert.equal(uri, getAircraftModelDataUri(), "data URI is cached");
    const decoded = Buffer.from(uri.slice("data:model/gltf-binary;base64,".length), "base64");
    assert.deepEqual(new Uint8Array(decoded), glb);

    const compactUri = getAircraftModelUri();
    assert.equal(compactUri, getAircraftModelUri(), "model URI is cached");
    assert.ok(
      compactUri.startsWith("blob:") || compactUri === uri,
      "compact model URI uses a blob object URL when available",
    );
  });

  it("computes Earth-fixed heading quaternions matching Cesium ENU axes", () => {
    const rotate = (q: [number, number, number, number], v: [number, number, number]) => {
      const [qx, qy, qz, qw] = q;
      const [vx, vy, vz] = v;
      const tx = 2 * (qy * vz - qz * vy);
      const ty = 2 * (qz * vx - qx * vz);
      const tz = 2 * (qx * vy - qy * vx);
      return [
        vx + qw * tx + (qy * tz - qz * ty),
        vy + qw * ty + (qz * tx - qx * tz),
        vz + qw * tz + (qx * ty - qy * tx),
      ];
    };

    // At (lon=0, lat=0): ECEF +X is Up, +Y is East, +Z is North.
    const qNorth = aircraftOrientationQuaternion(0, 0, 0);
    assert.ok(Math.abs(Math.hypot(...qNorth) - 1) < 1e-6);
    const noseN = rotate(qNorth, [1, 0, 0]);
    const portN = rotate(qNorth, [0, 1, 0]);
    const upN = rotate(qNorth, [0, 0, 1]);
    assert.ok(Math.abs(noseN[2] - 1) < 1e-6, "heading 0 points nose due north");
    assert.ok(Math.abs(portN[1] + 1) < 1e-6, "heading 0 points port wing due west");
    assert.ok(Math.abs(upN[0] - 1) < 1e-6, "heading 0 keeps tailfin pointing up");

    const qEast = aircraftOrientationQuaternion(0, 0, 90);
    assert.ok(Math.abs(Math.hypot(...qEast) - 1) < 1e-6);
    const noseE = rotate(qEast, [1, 0, 0]);
    const portE = rotate(qEast, [0, 1, 0]);
    const upE = rotate(qEast, [0, 0, 1]);
    assert.ok(Math.abs(noseE[1] - 1) < 1e-6, "heading 90 points nose due east");
    assert.ok(Math.abs(portE[2] - 1) < 1e-6, "heading 90 points port wing due north");
    assert.ok(Math.abs(upE[0] - 1) < 1e-6, "heading 90 keeps tailfin pointing up");

    const qArbitrary = aircraftOrientationQuaternion(-77, 39, 225);
    assert.ok(qArbitrary.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...qArbitrary) - 1) < 1e-6);
  });

  it("emits point-only packets when modelMode is off", () => {
    const now = new Date("2026-09-20T12:00:10Z");
    const payload = aircraftToCzml([observation], now, {
      name: "Test Flights",
      idPrefix: "test",
      color: [53, 208, 255, 255],
      coastSeconds: 45,
      modelMode: "off",
      bounds: [-5, -5, 5, 5],
    });
    const packet = payload.packets[1];
    assert.ok(packet.point);
    assert.equal("model" in packet, false);
    assert.equal("orientation" in packet, false);
  });

  it("assigns 3D models to the nearest proximity aircraft, including across the antimeridian", () => {
    const now = new Date("2026-09-20T12:00:10Z");
    const count = AIRCRAFT_MODEL_PROXIMITY_LIMIT + 15;
    const observations: AircraftObservation[] = Array.from({ length: count }, (_, index) => ({
      ...observation,
      id: `ac${String(index).padStart(4, "0")}`,
      // Index 0 sits at -179.9 (0.1 deg from antimeridian center 180), rest spread westward.
      longitude: index === 0 ? -179.9 : 179.5 - index * 0.5,
      latitude: 0,
    }));
    const payload = aircraftToCzml(observations, now, {
      name: "Test Flights",
      idPrefix: "opensky",
      color: [53, 208, 255, 255],
      coastSeconds: 45,
      modelMode: "proximity",
      bounds: [179.5, -2, -179.5, 2],
    });
    const entityPackets = payload.packets.slice(1);
    const modelPackets = entityPackets.filter((packet) => "model" in packet);
    const pointPackets = entityPackets.filter((packet) => "point" in packet);
    assert.equal(modelPackets.length, AIRCRAFT_MODEL_PROXIMITY_LIMIT);
    assert.equal(pointPackets.length, 15);
    assert.ok(
      modelPackets.some((packet) => packet.id === "opensky-ac0000"),
      "aircraft across the antimeridian is promoted to a 3D model",
    );
    assert.ok(
      pointPackets.some(
        (packet) => packet.id === `opensky-ac${String(count - 1).padStart(4, "0")}`,
      ),
      "distant aircraft remains a point marker",
    );
    for (const packet of modelPackets) {
      assert.equal("point" in packet, false, "3D model packets omit the point dot");
      const model = packet.model as Record<string, unknown>;
      assert.equal(model.gltf, getAircraftModelUri());
      assert.equal(model.scale, 1);
      assert.equal(model.minimumPixelSize, 28);
      assert.equal(model.maximumScale, 20_000);
      assert.deepEqual(model.color, { rgba: [53, 208, 255, 255] });
      assert.equal(model.colorBlendMode, "MIX");
      assert.equal(model.colorBlendAmount, 0.65);
    }
  });

  it("caps 3D models in all mode to the safety limit prioritized by proximity", () => {
    const now = new Date("2026-09-20T12:00:10Z");
    const total = AIRCRAFT_MODEL_ALL_LIMIT + 30;
    const observations: AircraftObservation[] = Array.from({ length: total }, (_, index) => ({
      ...observation,
      id: `f${String(index).padStart(4, "0")}`,
      longitude: -100 + index * 0.5,
      latitude: 0,
    }));
    const payload = aircraftToCzml(observations, now, {
      name: "Test Flights",
      idPrefix: "opensky",
      color: [53, 208, 255, 255],
      coastSeconds: 45,
      modelMode: "all",
      bounds: [-101, -1, -99, 1],
    });
    const entityPackets = payload.packets.slice(1);
    const modelPackets = entityPackets.filter((packet) => "model" in packet);
    const pointPackets = entityPackets.filter((packet) => "point" in packet);
    assert.equal(modelPackets.length, AIRCRAFT_MODEL_ALL_LIMIT);
    assert.equal(pointPackets.length, 30);
    assert.ok(modelPackets.some((packet) => packet.id === "opensky-f0000"));
    assert.ok(
      pointPackets.some((packet) => packet.id === `opensky-f${String(total - 1).padStart(4, "0")}`),
    );
  });

  it("uses velocityReference for moving aircraft and unitQuaternion for stationary aircraft", () => {
    const now = new Date("2026-09-20T12:00:10Z");
    const stationary: AircraftObservation = {
      ...observation,
      id: "parked1",
      speedMps: 0,
      courseDeg: 135,
      onGround: true,
    };
    const payload = aircraftToCzml([observation, stationary], now, {
      name: "Test Flights",
      idPrefix: "test",
      color: [255, 179, 0, 255],
      coastSeconds: 30,
      modelMode: "all",
    });
    const movingPacket = payload.packets[1];
    const parkedPacket = payload.packets[2];
    assert.deepEqual(movingPacket.orientation, { velocityReference: "#position" });
    const parkedOrientation = parkedPacket.orientation as {
      unitQuaternion?: number[];
      velocityReference?: string;
    };
    assert.equal(parkedOrientation.velocityReference, undefined);
    assert.equal(parkedOrientation.unitQuaternion?.length, 4);
    assert.ok(parkedOrientation.unitQuaternion?.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...(parkedOrientation.unitQuaternion ?? [])) - 1) < 1e-6);
  });

  it("reuses cached aircraft observations when switching model modes", async () => {
    let openSkyCalls = 0;
    let militaryCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === OPEN_SKY_EDGE_URL) {
        openSkyCalls += 1;
        return new Response(
          JSON.stringify({
            time: 1_795_000_000,
            states: [
              ["400001", "CACHE1", "US", null, 1_795_000_000, 0, 0, 1_000, false, 120, 90, 0],
            ],
          }),
          { status: 200 },
        );
      }
      if (url === ADSB_LOL_EDGE_URL) {
        militaryCalls += 1;
        return new Response(
          JSON.stringify({
            now: 1_795_000_000_000,
            ac: [
              {
                hex: "ae9999",
                flight: "MIL1",
                lon: 0,
                lat: 0,
                alt_baro: 10_000,
                gs: 200,
                track: 90,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{"response":{"aircraft":null}}', { status: 200 });
    }) as typeof fetch;

    const window = { start: new Date(), stop: new Date(), current: new Date() };
    const offOpenSky = await fetchOpenSkyCzml(window, {
      fetch: fetcher,
      bounds: [-1, -1, 1, 1],
      modelMode: "off",
    });
    const proxOpenSky = await fetchOpenSkyCzml(window, {
      fetch: fetcher,
      bounds: [-1, -1, 1, 1],
      modelMode: "proximity",
    });
    const allOpenSky = await fetchOpenSkyCzml(window, {
      fetch: fetcher,
      bounds: [-1, -1, 1, 1],
      modelMode: "all",
    });
    assert.equal(openSkyCalls, 1);
    assert.ok("point" in offOpenSky.packets[1]);
    assert.ok("model" in proxOpenSky.packets[1]);
    assert.ok("model" in allOpenSky.packets[1]);

    const offMil = await fetchMilitaryFlightsCzml(window, {
      fetch: fetcher,
      bounds: [-1, -1, 1, 1],
      modelMode: "off",
    });
    const allMil = await fetchMilitaryFlightsCzml(window, {
      fetch: fetcher,
      bounds: [-1, -1, 1, 1],
      modelMode: "all",
    });
    assert.equal(militaryCalls, 1);
    assert.ok("point" in offMil.packets[1]);
    assert.ok("model" in allMil.packets[1]);
    assert.ok(offOpenSky.fetchedAt instanceof Date);
    assert.equal(
      proxOpenSky.fetchedAt?.getTime(),
      offOpenSky.fetchedAt?.getTime(),
      "cached OpenSky redraw preserves the original upstream fetch timestamp",
    );
    assert.equal(
      allMil.fetchedAt?.getTime(),
      offMil.fetchedAt?.getTime(),
      "cached military redraw preserves the original upstream fetch timestamp",
    );
  });

  it("ranks proximity models by great-circle distance and age-predicted rendered position", () => {
    const now = new Date("2026-09-20T12:02:00Z");
    // Viewport centered at (0, 80): 39 filler aircraft right at center, plus:
    // - highLatClose at (2, 80): ~39 km great-circle distance (2 deg lon at 80N)
    // - highLatFar at (0, 81): ~111 km great-circle distance (1 deg lat)
    const fillers: AircraftObservation[] = Array.from(
      { length: AIRCRAFT_MODEL_PROXIMITY_LIMIT - 1 },
      (_, index) => ({
        ...observation,
        id: `fill${String(index).padStart(2, "0")}`,
        longitude: 0,
        latitude: 80,
        speedMps: 0,
        observedAtMs: now.getTime(),
      }),
    );
    const highLatClose: AircraftObservation = {
      ...observation,
      id: "near80",
      longitude: 2,
      latitude: 80,
      speedMps: 0,
      observedAtMs: now.getTime(),
    };
    const highLatFar: AircraftObservation = {
      ...observation,
      id: "far81",
      longitude: 0,
      latitude: 81,
      speedMps: 0,
      observedAtMs: now.getTime(),
    };
    const polarPayload = aircraftToCzml([...fillers, highLatFar, highLatClose], now, {
      name: "Polar Flights",
      idPrefix: "opensky",
      color: [53, 208, 255, 255],
      coastSeconds: 45,
      modelMode: "proximity",
      bounds: [-1, 79, 1, 81],
    });
    const polarById = new Map(polarPayload.packets.slice(1).map((p) => [p.id, p]));
    assert.ok(
      "model" in (polarById.get("opensky-near80") ?? {}),
      "aircraft 39 km east at 80N beats aircraft 111 km north",
    );
    assert.ok("point" in (polarById.get("opensky-far81") ?? {}));

    // Age-predicted position test: viewport at (0, 0), 39 stationary fillers at (0, 0).
    // - inbound was observed 120 s ago at (-0.25, 0) flying east at 250 m/s (~30 km = 0.27 deg),
    //   so its rendered position at `now` is ~(+0.02, 0), right next to center!
    // - staticMid sits at (0.15, 0) (closer by raw observation than -0.25, farther at `now`).
    const eqFillers: AircraftObservation[] = Array.from(
      { length: AIRCRAFT_MODEL_PROXIMITY_LIMIT - 1 },
      (_, index) => ({
        ...observation,
        id: `eq${String(index).padStart(2, "0")}`,
        longitude: 0,
        latitude: 0,
        speedMps: 0,
        observedAtMs: now.getTime(),
      }),
    );
    const inbound: AircraftObservation = {
      ...observation,
      id: "inbound",
      longitude: -0.25,
      latitude: 0,
      speedMps: 250,
      courseDeg: 90,
      observedAtMs: now.getTime() - 120_000,
    };
    const staticMid: AircraftObservation = {
      ...observation,
      id: "staticm",
      longitude: 0.15,
      latitude: 0,
      speedMps: 0,
      observedAtMs: now.getTime(),
    };
    const predPayload = aircraftToCzml([...eqFillers, staticMid, inbound], now, {
      name: "Predicted Flights",
      idPrefix: "opensky",
      color: [53, 208, 255, 255],
      coastSeconds: 0,
      modelMode: "proximity",
      bounds: [-1, -1, 1, 1],
    });
    const predById = new Map(predPayload.packets.slice(1).map((p) => [p.id, p]));
    const inboundPacket = predById.get("opensky-inbound") ?? {};
    assert.ok("model" in inboundPacket, "inbound aircraft promoted using its rendered position");
    assert.ok("point" in (predById.get("opensky-staticm") ?? {}));
    // With coastSeconds === 0, start and end positions coincide so orientation uses unitQuaternion.
    assert.ok(
      "unitQuaternion" in ((inboundPacket.orientation as Record<string, unknown>) ?? {}),
      "zero-motion coast falls back to static heading quaternion",
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AIRCRAFT_BASE_LENGTH_M,
  ROUTE_MODEL_MAX_BANK_DEG,
  ROUTE_MODEL_MIN_PIXELS,
  RouteModelLoadFallback,
  aircraftDrawScale,
  aircraftGroundLiftMeters,
  aircraftHalfHeightMeters,
  aircraftModelScale,
  cesiumModelHeadingPitchRoll,
  modelAttitudeFromPositions,
  resolveAircraftModel,
  resolveRouteModelUrl,
  routeModelAttitude,
  routeModelAttitudeForRoute,
  routeModelSampleWindow,
  routeModelTransformMatrix,
} from "../packages/plugins/src/plugins/route-animation-model";
import { measureLine, type LngLat } from "../packages/plugins/src/plugins/route-animation-geometry";

const near = (actual: number, expected: number, tolerance = 1e-6, label = ""): void => {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} expected ${expected} ± ${tolerance}, got ${actual}`,
  );
};

const flat = (coord: LngLat) => ({ coord, height: 0 });

describe("modelAttitudeFromPositions", () => {
  it("heads 90° when flying straight east, level and unbanked", () => {
    const a = modelAttitudeFromPositions(flat([-0.01, 0]), flat([0, 0]), flat([0.01, 0]), {
      bank: true,
    });
    near(a.heading, 90, 1e-6, "heading");
    near(a.pitch, 0, 1e-9, "pitch");
    near(a.roll, 0, 1e-9, "roll");
  });

  it("heads 0° when flying straight north", () => {
    const a = modelAttitudeFromPositions(flat([0, -0.01]), flat([0, 0]), flat([0, 0.01]), {
      bank: true,
    });
    near(a.heading, 0, 1e-6, "heading");
    near(a.roll, 0, 1e-9, "roll");
  });

  it("banks left (negative roll) in a left turn and right (positive) in a right turn", () => {
    // Northbound, then veering ~10° to the west (left) or east (right).
    const left = modelAttitudeFromPositions(
      flat([0, -0.01]),
      flat([0, 0]),
      flat([-0.001763, 0.01]),
      { bank: true },
    );
    const right = modelAttitudeFromPositions(
      flat([0, -0.01]),
      flat([0, 0]),
      flat([0.001763, 0.01]),
      { bank: true },
    );
    assert.ok(left.roll < 0, `left turn should roll negative, got ${left.roll}`);
    assert.ok(right.roll > 0, `right turn should roll positive, got ${right.roll}`);
    near(left.roll, -10, 0.1, "left roll");
    near(right.roll, 10, 0.1, "right roll");
  });

  it("clamps the bank to the maximum", () => {
    // A 90° left turn (north, then west).
    const hard = modelAttitudeFromPositions(flat([0, -0.01]), flat([0, 0]), flat([-0.01, 0]), {
      bank: true,
    });
    near(hard.roll, -ROUTE_MODEL_MAX_BANK_DEG, 1e-9, "default clamp");
    assert.equal(ROUTE_MODEL_MAX_BANK_DEG, 30);
    const custom = modelAttitudeFromPositions(flat([0, -0.01]), flat([0, 0]), flat([0.01, 0]), {
      bank: true,
      maxBankDeg: 15,
    });
    near(custom.roll, 15, 1e-9, "custom clamp");
  });

  it("keeps the wings level when banking is off", () => {
    const a = modelAttitudeFromPositions(flat([0, -0.01]), flat([0, 0]), flat([-0.01, 0]), {
      bank: false,
    });
    assert.equal(a.roll, 0);
  });

  it("pitches nose-up on a climb and nose-down on a descent", () => {
    // ~2.2 km between behind and ahead; a 222 m rise is a ~5.7° climb.
    const climb = modelAttitudeFromPositions(
      { coord: [-0.01, 0], height: 0 },
      { coord: [0, 0], height: 111 },
      { coord: [0.01, 0], height: 222.39 },
      { bank: true },
    );
    near(climb.pitch, (Math.atan(0.1) * 180) / Math.PI, 0.05, "climb");
    const descent = modelAttitudeFromPositions(
      { coord: [-0.01, 0], height: 222.39 },
      { coord: [0, 0], height: 111 },
      { coord: [0.01, 0], height: 0 },
      { bank: true },
    );
    assert.ok(descent.pitch < 0);
  });

  it("returns finite values when positions coincide", () => {
    const a = modelAttitudeFromPositions(flat([5, 5]), flat([5, 5]), flat([5, 5]), {
      bank: true,
    });
    assert.ok(Number.isFinite(a.heading) && Number.isFinite(a.pitch) && Number.isFinite(a.roll));
    assert.equal(a.pitch, 0);
    assert.equal(a.roll, 0);
  });
});

describe("routeModelAttitude", () => {
  // Due east, then due north: a left turn at [1, 0].
  const LINE: LngLat[] = [
    [0, 0],
    [1, 0],
    [1, 1],
  ];
  const { cumulative, totalMeters } = measureLine(LINE);
  const corner = cumulative[1];

  it("follows the leg heading away from corners", () => {
    const a = routeModelAttitude(LINE, cumulative, corner / 2, { bank: true });
    near(a.heading, 90, 0.01, "east leg");
    near(a.roll, 0, 1e-6, "no bank on a straight");
    const b = routeModelAttitude(LINE, cumulative, corner + (totalMeters - corner) / 2, {
      bank: true,
    });
    near(b.heading, 0, 0.01, "north leg");
  });

  it("banks into the corner, and not when banking is off", () => {
    const banked = routeModelAttitude(LINE, cumulative, corner, { bank: true });
    assert.ok(banked.roll < 0, `left corner should roll negative, got ${banked.roll}`);
    assert.ok(banked.roll >= -ROUTE_MODEL_MAX_BANK_DEG);
    const level = routeModelAttitude(LINE, cumulative, corner, { bank: false });
    assert.equal(level.roll, 0);
  });

  it("pitches from scaled elevations and stays level without them", () => {
    const elevations = [0, 1000, 1000];
    const a = routeModelAttitude(LINE, cumulative, corner / 2, {
      bank: true,
      elevations,
      verticalScale: 2,
    });
    // 2000 m drawn rise across the ~111 km east leg.
    const expected = (Math.atan2(2000, corner) * 180) / Math.PI;
    near(a.pitch, expected, 0.01, "scaled climb");
    const level = routeModelAttitude(LINE, cumulative, corner / 2, { bank: true });
    assert.equal(level.pitch, 0);
  });

  it("does not throw on degenerate routes", () => {
    assert.deepEqual(routeModelAttitude([], [], 0, { bank: true }), {
      heading: 0,
      pitch: 0,
      roll: 0,
    });
    const single = routeModelAttitude([[3, 4]], [0], 0, { bank: true });
    assert.equal(single.roll, 0);
  });
});

describe("routeModelSampleWindow", () => {
  it("scales with the route length within bounds", () => {
    assert.equal(routeModelSampleWindow(0), 5);
    assert.equal(routeModelSampleWindow(10_000), 100);
    assert.equal(routeModelSampleWindow(10_000_000), 1000);
  });
});

describe("routeModelTransformMatrix", () => {
  // Column-major mat4: glTF +X (left) = [0..2], +Y (up) = [4..6], +Z (forward) = [8..10].
  const col = (m: number[], c: number): [number, number, number] => [
    m[c * 4],
    m[c * 4 + 1],
    m[c * 4 + 2],
  ];
  const nearVec = (a: number[], b: number[], label: string) =>
    a.forEach((v, i) => near(v, b[i], 1e-9, `${label}[${i}]`));

  it("points the glTF forward axis along the heading", () => {
    const east = routeModelTransformMatrix({ heading: 90, pitch: 0, roll: 0 });
    assert.equal(east.length, 16);
    nearVec(col(east, 2), [1, 0, 0], "forward");
    nearVec(col(east, 1), [0, 0, 1], "up");
    nearVec(col(east, 0), [0, 1, 0], "left");
    nearVec([east[12], east[13], east[14], east[15]], [0, 0, 0, 1], "translation");
    const north = routeModelTransformMatrix({ heading: 0, pitch: 0, roll: 0 });
    nearVec(col(north, 2), [0, 1, 0], "forward north");
  });

  it("raises the nose for positive pitch and leans the top right for positive roll", () => {
    const s10 = Math.sin(Math.PI / 18);
    const c10 = Math.cos(Math.PI / 18);
    const climb = routeModelTransformMatrix({ heading: 0, pitch: 10, roll: 0 });
    nearVec(col(climb, 2), [0, c10, s10], "pitched forward");
    const bank = routeModelTransformMatrix({ heading: 0, pitch: 0, roll: 30 });
    nearVec(col(bank, 1), [0.5, 0, Math.sqrt(3) / 2], "banked up");
    nearVec(col(bank, 0), [-Math.sqrt(3) / 2, 0, 0.5], "banked left wing up");
  });

  it("turns the model about its up axis by the heading offset", () => {
    const flipped = routeModelTransformMatrix({ heading: 0, pitch: 0, roll: 0 }, 180);
    // A model whose nose faces glTF -Z now flies north.
    nearVec(col(flipped, 2), [0, -1, 0], "+Z after 180°");
    const quarter = routeModelTransformMatrix({ heading: 0, pitch: 0, roll: 0 }, 90);
    // Clockwise 90°: a nose on glTF +X (the model's left) now points north.
    nearVec(col(quarter, 0), [0, 1, 0], "+X after 90°");
  });
});

describe("cesiumModelHeadingPitchRoll", () => {
  it("maps compass heading to Cesium's east-based heading in radians", () => {
    const east = cesiumModelHeadingPitchRoll({ heading: 90, pitch: 0, roll: 0 });
    near(east.heading, 0, 1e-12, "east");
    const north = cesiumModelHeadingPitchRoll({ heading: 0, pitch: 10, roll: -20 });
    near(north.heading, -Math.PI / 2, 1e-12, "north");
    near(north.pitch, Math.PI / 18, 1e-12, "pitch");
    near(north.roll, -Math.PI / 9, 1e-12, "roll");
  });
});

describe("resolveRouteModelUrl", () => {
  const url = "https://example.com/plane.glb";

  it("reads the model URL only for a model marker", () => {
    assert.equal(resolveRouteModelUrl({ markerStyle: "model", modelUrl: `  ${url} ` }), url);
    assert.equal(resolveRouteModelUrl({ markerStyle: "model", modelUrl: "" }), null);
    assert.equal(resolveRouteModelUrl({ markerStyle: "arrow", modelUrl: url }), null);
  });
});

describe("resolveAircraftModel", () => {
  const url = "https://example.com/plane.glb";
  const src = (aircraft: "drone" | "plane" | "helicopter" | "custom", modelUrl = "") =>
    ({ markerStyle: "model", aircraft, modelUrl }) as const;

  it("returns the built-in kind for drone, plane and helicopter, ignoring any URL", () => {
    assert.deepEqual(resolveAircraftModel(src("drone", url)), { kind: "drone" });
    assert.deepEqual(resolveAircraftModel(src("plane", url)), { kind: "plane" });
    assert.deepEqual(resolveAircraftModel(src("helicopter")), { kind: "helicopter" });
  });

  it("returns the trimmed custom URL for custom", () => {
    assert.deepEqual(resolveAircraftModel(src("custom", `  ${url} `)), { kind: "custom", url });
  });

  it("uses the built-in drone for custom with an empty URL", () => {
    assert.deepEqual(resolveAircraftModel(src("custom", "")), { kind: "drone" });
    assert.deepEqual(resolveAircraftModel(src("custom", "   ")), { kind: "drone" });
  });

  it("uses the built-in drone for a custom URL that failed to load", () => {
    assert.deepEqual(resolveAircraftModel(src("custom", url), new Set([url])), { kind: "drone" });
    assert.deepEqual(resolveAircraftModel(src("custom", url), new Set(["https://other"])), {
      kind: "custom",
      url,
    });
  });
});

describe("aircraft sizes", () => {
  it("uses real-world base lengths", () => {
    assert.deepEqual(AIRCRAFT_BASE_LENGTH_M, { drone: 1, helicopter: 12, plane: 8.3 });
  });

  it("multiplies the built-in base length by the scale, and keeps custom as metres", () => {
    assert.equal(aircraftModelScale("plane", 2), 16.6);
    assert.equal(aircraftModelScale("drone", 1), 1);
    assert.equal(aircraftModelScale("custom", 7), 7);
  });

  it("clamps a built-in to 0.25..4 at draw time, and leaves custom alone (I4)", () => {
    // A leftover custom value of 200 must not draw a 1.7 km plane.
    assert.equal(aircraftModelScale("plane", 200), 8.3 * 4);
    assert.equal(aircraftModelScale("drone", 0.01), 0.25);
    assert.equal(aircraftModelScale("helicopter", 4), 48);
    assert.equal(aircraftModelScale("custom", 200), 200);
    assert.equal(aircraftModelScale("custom", 0.01), 0.01);
  });

  it("gives half the drawn model height as the ground lift (I2)", () => {
    // The plane mesh is flat (a thin fuselage, fin on top): its height is well under its length.
    const plane = aircraftHalfHeightMeters("plane", 35);
    assert.ok(plane > 0 && plane < 35 * 0.5, `plane half height ${plane}`);
    // Doubling the metres per unit doubles the lift.
    near(aircraftHalfHeightMeters("plane", 70), plane * 2, 1e-9);
    assert.ok(aircraftHalfHeightMeters("helicopter", 12) > 0);
    assert.ok(aircraftHalfHeightMeters("drone", 1.5) > 0);
  });

  it("keeps a built-in mesh at least the minimum pixel size when zoomed out", () => {
    // MapLibre: about 78271.5 m per pixel at zoom 0 on the equator, halving per zoom.
    const metersPerPixel = (zoom: number, lat: number) =>
      (78271.51696 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
    const close = aircraftDrawScale("drone", 1, 24, 0);
    assert.equal(close, 1, "close up it is the real size");
    const far = aircraftDrawScale("plane", 1, 5, 40);
    near(far / metersPerPixel(5, 40), ROUTE_MODEL_MIN_PIXELS, 1e-6, "far pixel length");
    assert.ok(far > AIRCRAFT_BASE_LENGTH_M.plane);
    assert.ok(Number.isFinite(aircraftDrawScale("plane", 1, 5, 90)), "pole stays finite");
  });

  it("scales the minimum pixel floor with the size setting", () => {
    const metersPerPixel = (zoom: number, lat: number) =>
      (78271.51696 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
    for (const zoom of [3, 5, 8]) {
      const full = aircraftDrawScale("plane", 1, zoom, 20);
      near(full / metersPerPixel(zoom, 20), ROUTE_MODEL_MIN_PIXELS, 1e-6, `size 1 at zoom ${zoom}`);
      const quarter = aircraftDrawScale("plane", 0.25, zoom, 20);
      near(quarter / metersPerPixel(zoom, 20), ROUTE_MODEL_MIN_PIXELS * 0.25, 1e-6, "size 0.25");
    }
    // Close in, a 1 m class drone is no longer inflated to 48 px.
    const drone = aircraftDrawScale("drone", 0.25, 22, 0);
    assert.equal(drone, aircraftModelScale("drone", 0.25));
    assert.ok(drone < ROUTE_MODEL_MIN_PIXELS * metersPerPixel(22, 0));
  });
});

describe("RouteModelLoadFallback", () => {
  it("warns once per failed URL and remembers it", () => {
    const warnings: unknown[][] = [];
    const fallback = new RouteModelLoadFallback((...args) => warnings.push(args));
    assert.equal(fallback.failedUrls.has("a"), false);
    assert.equal(fallback.fail("a", new Error("404")), true);
    assert.equal(fallback.fail("a", new Error("404")), false);
    assert.equal(fallback.failedUrls.has("a"), true);
    assert.equal(warnings.length, 1);
    assert.equal(fallback.fail("b"), true);
    assert.equal(warnings.length, 2);
  });

  it("cuts a very long URL in the warning to about 100 characters (M10)", () => {
    const warnings: unknown[][] = [];
    const fallback = new RouteModelLoadFallback((...args) => warnings.push(args));
    const long = `data:model/gltf-binary;base64,${"A".repeat(5_000_000)}`;
    fallback.fail(long);
    const message = String(warnings[0][0]);
    assert.ok(message.length < 250, `warning is ${message.length} characters`);
    assert.ok(message.includes("data:model/gltf-binary;base64,"));
    // The set still holds the full URL so the fallback keeps working.
    assert.equal(fallback.failedUrls.has(long), true);
  });

  it("forgets a failed URL so it can be tried again (M12)", () => {
    const fallback = new RouteModelLoadFallback(() => {});
    fallback.fail("a");
    assert.equal(fallback.forget("a"), true);
    assert.equal(fallback.failedUrls.has("a"), false);
    assert.equal(fallback.fail("a"), true);
    assert.equal(fallback.forget("never"), false);
  });
});

describe("routeModelAttitudeForRoute", () => {
  const coords: LngLat[] = [
    [0, 0],
    [1, 0],
    [1, 1],
  ];
  const { cumulative, totalMeters } = measureLine(coords);

  it("matches routeModelAttitude with the options both engines build", () => {
    const settings = { modelBank: true };
    const elevations = [0, 500, 500];
    const a = routeModelAttitudeForRoute(
      coords,
      cumulative,
      totalMeters * 0.25,
      settings,
      elevations,
      { active: true, verticalScale: 2 },
    );
    const b = routeModelAttitude(coords, cumulative, totalMeters * 0.25, {
      bank: true,
      elevations,
      verticalScale: 2,
    });
    assert.deepEqual(a, b);
    assert.ok(a.pitch > 0);
  });

  it("keeps a flat route level and honours bank off", () => {
    const flatRoute = routeModelAttitudeForRoute(
      coords,
      cumulative,
      totalMeters * 0.25,
      { modelBank: false },
      [0, 500, 500],
      { active: false, verticalScale: 1 },
    );
    assert.equal(flatRoute.pitch, 0);
    const corner = routeModelAttitudeForRoute(
      coords,
      cumulative,
      totalMeters * 0.5,
      { modelBank: false },
      [],
      { active: false, verticalScale: 1 },
    );
    assert.equal(corner.roll, 0);
  });
});

describe("Cesium attitude order and sign", () => {
  const coords: LngLat[] = [
    [0, 0],
    [1, 0],
    [1, 1],
  ];
  const { cumulative, totalMeters } = measureLine(coords);
  const hprAt = (fraction: number, elevations: number[] = []) =>
    cesiumModelHeadingPitchRoll(
      routeModelAttitudeForRoute(
        coords,
        cumulative,
        totalMeters * fraction,
        { modelBank: true },
        elevations,
        { active: elevations.length > 0, verticalScale: 1 },
      ),
    );

  it("gives heading 0 for level east-bound flight after the minus-90 offset", () => {
    const hpr = hprAt(0.25);
    near(hpr.heading, 0, 1e-6, "heading");
    near(hpr.pitch, 0, 1e-9, "pitch");
    near(hpr.roll, 0, 1e-9, "roll");
  });

  it("gives a nose-up climb a positive pitch and a descent a negative one", () => {
    assert.ok(hprAt(0.25, [0, 1000, 1000]).pitch > 0);
    assert.ok(hprAt(0.25, [1000, 0, 0]).pitch < 0);
  });

  it("turns heading counter-clockwise (negative) for a north-bound leg and banks left into it", () => {
    near(hprAt(0.75).heading, -Math.PI / 2, 1e-3, "north heading");
    assert.ok(hprAt(0.5).roll < 0, "left turn banks left");
  });
});

describe("aircraftGroundLiftMeters", () => {
  it("matches aircraftHalfHeightMeters when level and adds wingtip clearance when banked", () => {
    const level = aircraftGroundLiftMeters("plane", 35, { heading: 90, pitch: 0, roll: 0 });
    near(level, aircraftHalfHeightMeters("plane", 35), 1e-9, "level lift");

    const banked = aircraftGroundLiftMeters("plane", 35, { heading: 90, pitch: 0, roll: 30 });
    assert.ok(banked > level, `expected banked lift (${banked}) > level lift (${level})`);
    // Plane wingspan is ~0.9 units, so a 30° roll dips the wingtip by ~0.45 * sin(30°) * 35 ≈ 7.9 m.
    assert.ok(banked > 7, `expected wingtip clearance > 7 m, got ${banked}`);
  });
});

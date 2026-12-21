import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FLIGHT_PLAN_CLEARANCE_M,
  buildFlightPlanFeature,
  flightPlanPath,
  normalizeFlightPlan,
  type FlightPlan,
} from "../packages/plugins/src/plugins/route-flight-plan-feature";
import { haversineMeters, planHeights } from "../packages/plugins/src/plugins/route-flight-plan";
import {
  cumulativeDistances,
  pointAlongLine,
} from "../packages/plugins/src/plugins/route-animation-geometry";

const plan = (over: Partial<FlightPlan> = {}): FlightPlan => ({
  points: [
    [0, 0],
    [0.05, 0],
    [0.1, 0.02],
  ],
  mode: "agl",
  height: 120,
  takeoffMeters: 500,
  landingMeters: 500,
  segments: [],
  transitionMeters: 200,
  ...over,
});

describe("buildFlightPlanFeature", () => {
  it("gives a LineString whose Z equals planHeights", () => {
    const p = plan();
    const path = flightPlanPath(p);
    const ground = path.map(() => 100);
    const { feature, groundMissing } = buildFlightPlanFeature(p, ground);
    assert.ok(feature);
    assert.equal(feature.geometry.type, "LineString");
    assert.equal(groundMissing, false);
    const expected = planHeights(path, ground, {
      mode: "agl",
      height: 120,
      clearance: FLIGHT_PLAN_CLEARANCE_M,
      takeoffMeters: 500,
      landingMeters: 500,
      smoothingMeters: 500,
      segments: [],
      transitionMeters: 200,
    }).heights;
    assert.equal(feature.geometry.coordinates.length, path.length);
    feature.geometry.coordinates.forEach((c, i) => {
      assert.equal(c[0], path[i][0]);
      assert.equal(c[1], path[i][1]);
      assert.equal(c[2], expected[i]);
    });
  });

  it("keeps the endpoints on the ground and cruises above it", () => {
    const p = plan();
    const path = flightPlanPath(p);
    const { feature } = buildFlightPlanFeature(
      p,
      path.map(() => 200),
    );
    const c = feature!.geometry.coordinates;
    assert.equal(c[0][2], 200);
    assert.equal(c[c.length - 1][2], 200);
    assert.ok(c[Math.floor(c.length / 2)][2] > 300);
  });

  it("respects segment heights", () => {
    const p = plan({
      mode: "msl",
      takeoffMeters: 0,
      landingMeters: 0,
      segments: [
        { lengthMeters: 5000, height: 300 },
        { lengthMeters: 5000, height: 900 },
      ],
    });
    const path = flightPlanPath(p);
    const { feature } = buildFlightPlanFeature(
      p,
      path.map(() => 0),
    );
    const c = feature!.geometry.coordinates;
    assert.equal(c[2][2], 300);
    assert.equal(c[c.length - 3][2], 900);
  });

  it("reports groundMissing when every ground value is null", () => {
    const p = plan();
    const path = flightPlanPath(p);
    const r = buildFlightPlanFeature(
      p,
      path.map(() => null),
    );
    assert.equal(r.groundMissing, true);
    assert.ok(r.feature);
  });

  it("returns no feature for fewer than two distinct points", () => {
    const p = plan({ points: [[1, 1]] });
    assert.equal(
      buildFlightPlanFeature(
        p,
        flightPlanPath(p).map(() => 0),
      ).feature,
      null,
    );
    const q = plan({
      points: [
        [1, 1],
        [1, 1],
      ],
    });
    assert.equal(
      buildFlightPlanFeature(
        q,
        flightPlanPath(q).map(() => 0),
      ).feature,
      null,
    );
  });
});

describe("flightPlanPath cap", () => {
  it("keeps a London to Sydney plan within 5000 points", () => {
    const p = plan({
      points: [
        [-0.1276, 51.5072],
        [151.2093, -33.8688],
      ],
    });
    const n = flightPlanPath(p).length;
    // The take-off and landing corners come on top of the 5000 point cap.
    assert.ok(n <= 5000 + 2 && n > 1000, `got ${n}`);
  });

  it("keeps 1000 m spacing for a short local plan", () => {
    const n = flightPlanPath(
      plan({
        points: [
          [0, 0],
          [0.1, 0],
        ],
        takeoffMeters: 0,
        landingMeters: 0,
      }),
    ).length;
    assert.equal(n, Math.ceil((0.1 * Math.PI * 6371008.8) / 180 / 1000) + 1);
  });
});

describe("normalizeFlightPlan", () => {
  it("gives null for missing or unknown input", () => {
    for (const v of [undefined, null, 5, "x", [], {}, { points: "no" }, { points: [] }]) {
      assert.equal(normalizeFlightPlan(v), null);
    }
  });

  it("drops invalid points and keeps a one-point draft", () => {
    const r = normalizeFlightPlan({
      points: [[1, 2], [NaN, 3], ["a", 1], [10, 95], [1], null, [3, 4]],
    });
    assert.deepEqual(r?.points, [
      [1, 2],
      [3, 4],
    ]);
    const draft = normalizeFlightPlan({
      points: [
        [1, 2],
        [Infinity, 0],
      ],
    });
    assert.deepEqual(draft?.points, [[1, 2]]);
  });

  it("fills defaults, restricts mode and clamps numbers", () => {
    const r = normalizeFlightPlan({
      points: [
        [0, 0],
        [1, 1],
      ],
      mode: "bogus",
      height: 99999,
      takeoffMeters: -5,
      landingMeters: NaN,
      transitionMeters: -1,
    })!;
    assert.equal(r.transitionMeters, 0);
    assert.equal(
      normalizeFlightPlan({ points: [[0, 0]], transitionMeters: Infinity })!.transitionMeters,
      200,
    );
    assert.equal(r.mode, "agl");
    assert.equal(r.height, 20000);
    assert.equal(r.takeoffMeters, 0);
    assert.equal(r.landingMeters, 500);
    const d = normalizeFlightPlan({
      points: [
        [0, 0],
        [1, 1],
      ],
    })!;
    assert.equal(d.height, 150);
    assert.equal(d.takeoffMeters, 500);
    assert.equal(d.landingMeters, 500);
    assert.deepEqual(d.segments, []);
  });

  it("allows negative msl heights down to -500 and floors agl at 0", () => {
    const pts = [
      [0, 0],
      [1, 1],
    ];
    assert.equal(normalizeFlightPlan({ points: pts, mode: "msl", height: -900 })!.height, -500);
    assert.equal(normalizeFlightPlan({ points: pts, mode: "msl", height: -20 })!.height, -20);
    assert.equal(normalizeFlightPlan({ points: pts, mode: "agl", height: -20 })!.height, 0);
  });

  it("cleans segments", () => {
    const r = normalizeFlightPlan({
      points: [
        [0, 0],
        [1, 1],
      ],
      segments: [
        { lengthMeters: 1000, height: 300 },
        { lengthMeters: 0, height: 50 },
        { lengthMeters: -4, height: 50 },
        { lengthMeters: 200, height: "x" },
        "junk",
        { lengthMeters: 500, height: 1e9 },
      ],
    })!;
    assert.deepEqual(r.segments, [
      { lengthMeters: 1000, height: 300 },
      { lengthMeters: 500, height: 20000 },
    ]);
  });

  it("wraps longitudes", () => {
    const r = normalizeFlightPlan({
      points: [
        [190, 0],
        [0, 0],
      ],
    })!;
    assert.equal(r.points[0][0], -170);
  });
});

describe("flight plan profile fidelity (short features)", () => {
  // About 5 km due east on the equator.
  const east = (km: number): [number, number] => [(km * 1000) / 111195, 0];
  const stretched = (over: Partial<FlightPlan> = {}): FlightPlan =>
    plan({
      points: [[0, 0], east(5)],
      mode: "agl",
      height: 300,
      takeoffMeters: 500,
      landingMeters: 500,
      transitionMeters: 200,
      segments: [
        { lengthMeters: 1000, height: 300 },
        { lengthMeters: 500, height: 150 },
      ],
      ...over,
    });

  const zAt = (coords: number[][], meters: number): number => {
    const d = [0];
    for (let i = 1; i < coords.length; i += 1) {
      d.push(
        d[i - 1] +
          haversineMeters([coords[i - 1][0], coords[i - 1][1]], [coords[i][0], coords[i][1]]),
      );
    }
    for (let i = 1; i < d.length; i += 1) {
      if (meters <= d[i]) {
        const f = (meters - d[i - 1]) / (d[i] - d[i - 1] || 1);
        return coords[i - 1][2] + (coords[i][2] - coords[i - 1][2]) * f;
      }
    }
    return coords[coords.length - 1][2];
  };

  it("reaches 300 m after take-off, eases to 150 m and lands at 0", () => {
    const p = stretched();
    const ground = flightPlanPath(p).map(() => 0);
    const { feature } = buildFlightPlanFeature(p, ground);
    assert.ok(feature);
    const c = feature.geometry.coordinates;
    const total = zAt(c, 0) === 0 ? haversineMeters([0, 0], east(5)) : 0;
    assert.equal(c[0][2], 0);
    assert.ok(Math.abs(zAt(c, 500) - 300) < 1, `z(500) = ${zAt(c, 500)}`);
    assert.ok(Math.abs(zAt(c, 800) - 300) < 1, `z(800) = ${zAt(c, 800)}`);
    let prev = zAt(c, 900);
    for (let m = 910; m <= 1100; m += 10) {
      const z = zAt(c, m);
      if (m < 1100) assert.ok(z < 300 && z > 150, `z(${m}) = ${z}`);
      assert.ok(z <= prev + 1e-9, `monotonic at ${m}`);
      prev = z;
    }
    assert.ok(Math.abs(zAt(c, 1100) - 150) < 1, `z(1100) = ${zAt(c, 1100)}`);
    assert.ok(Math.abs(zAt(c, 1400) - 150) < 1, `z(1400) = ${zAt(c, 1400)}`);
    assert.ok(Math.abs(zAt(c, total - 500) - 150) < 1, "landing starts at 150");
    assert.equal(c[c.length - 1][2], 0);
  });

  it("keeps a short stretch when the transition is zero", () => {
    const p = stretched({
      transitionMeters: 0,
      segments: [
        { lengthMeters: 1300, height: 300 },
        { lengthMeters: 100, height: 150 },
        { lengthMeters: 3600, height: 300 },
      ],
    });
    const ground = flightPlanPath(p).map(() => 0);
    const { feature } = buildFlightPlanFeature(p, ground);
    assert.ok(feature);
    const c = feature.geometry.coordinates;
    assert.ok(Math.abs(zAt(c, 1350) - 150) < 1, `z(1350) = ${zAt(c, 1350)}`);
    assert.ok(Math.abs(zAt(c, 1250) - 300) < 1, `z(1250) = ${zAt(c, 1250)}`);
    assert.ok(Math.abs(zAt(c, 1450) - 300) < 1, `z(1450) = ${zAt(c, 1450)}`);
  });

  it("smooths the ground by distance, not by vertex count", () => {
    // 100 points over the first 100 m (ground 0), then one every 100 m to 1 km
    // (ground 100). Over the whole path the ground averages 90 m by distance;
    // a plain average of the vertices would give about 8 m.
    const path: [number, number][] = [];
    const ground: number[] = [];
    for (let m = 0; m < 100; m += 1) {
      path.push([m / 111195, 0]);
      ground.push(0);
    }
    for (let m = 100; m <= 1000; m += 100) {
      path.push([m / 111195, 0]);
      ground.push(100);
    }
    const { heights } = planHeights(path, ground, {
      mode: "agl",
      height: 0,
      clearance: 0,
      takeoffMeters: 0,
      landingMeters: 0,
      smoothingMeters: 4000,
      transitionMeters: 0,
    });
    const mid = path.findIndex((p) => Math.abs(p[0] * 111195 - 500) < 1e-6);
    assert.ok(Math.abs(heights[mid] - 100) < 1e-9, "the floor keeps it on the ground there");
    const low = 50;
    assert.ok(Math.abs(heights[low] - 90) < 5, `h(50 m) = ${heights[low]}`);
  });

  it("keeps a long path near the 5000 point cap", () => {
    const p = stretched({
      points: [
        [0, 0],
        [0.4, 0.3],
        [0.886, 0],
      ],
    });
    const path = flightPlanPath(p);
    assert.ok(path.length <= 5000 + 60, `${path.length} points`);
    assert.ok(path.length > 90);
  });
});

describe("antimeridian (C1)", () => {
  const crossing = (): FlightPlan =>
    plan({
      points: [
        [179, 0],
        [-179, 0],
      ],
    });

  it("emits a line whose consecutive longitudes never jump by more than 180", () => {
    const p = crossing();
    const { feature } = buildFlightPlanFeature(
      p,
      flightPlanPath(p).map(() => 0),
    );
    assert.ok(feature);
    const lngs = feature.geometry.coordinates.map((c) => c[0]);
    for (let i = 1; i < lngs.length; i += 1) {
      assert.ok(
        Math.abs(lngs[i] - lngs[i - 1]) <= 180,
        `jump at ${i}: ${lngs[i - 1]} -> ${lngs[i]}`,
      );
    }
    assert.ok(Math.abs(lngs[0] - lngs[lngs.length - 1]) < 3, "the line spans about 2 degrees");
  });

  it("keeps the aircraft near 180 at the seam midpoint", () => {
    const p = crossing();
    const { feature } = buildFlightPlanFeature(
      p,
      flightPlanPath(p).map(() => 0),
    );
    const coords = feature!.geometry.coordinates.map(
      ([lng, lat]) => [lng, lat] as [number, number],
    );
    const cumulative = cumulativeDistances(coords);
    const mid = pointAlongLine(coords, cumulative, cumulative[cumulative.length - 1] / 2);
    assert.ok(Math.abs(Math.abs(mid.coord[0]) - 180) < 0.05, `lng ${mid.coord[0]}`);
  });

  it("leaves the stored plan points and the sampled path in -180..180", () => {
    const p = crossing();
    assert.deepEqual(p.points, [
      [179, 0],
      [-179, 0],
    ]);
    for (const [lng] of flightPlanPath(p)) assert.ok(lng >= -180 && lng <= 180, `lng ${lng}`);
  });
});

describe("minimum stretch length", () => {
  it("lengthens a stretch shorter than 0.1 m to 0.1 m", () => {
    const p = normalizeFlightPlan({
      points: [[0, 0]],
      segments: [
        { lengthMeters: 0.04, height: 100 },
        { lengthMeters: 0.1, height: 200 },
      ],
    });
    assert.deepEqual(
      p?.segments.map((s) => s.lengthMeters),
      [0.1, 0.1],
    );
  });
});

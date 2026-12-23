import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AIRCRAFT_DEFAULT_SPEED_MPS,
  EARTH_RADIUS_M,
  cumulativeDistances,
  densifyGreatCircle,
  haversineMeters,
  planHeights,
  type FlightHeightOptions,
} from "../packages/plugins/src/plugins/route-flight-plan";

type LngLat = [number, number];

const near = (actual: number, expected: number, tolerance = 1e-6, label = ""): void => {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} expected ${expected} ± ${tolerance}, got ${actual}`,
  );
};

const baseOpts: FlightHeightOptions = {
  mode: "agl",
  height: 100,
  clearance: 10,
  takeoffMeters: 500,
  landingMeters: 500,
  smoothingMeters: 0,
  transitionMeters: 200,
};

const zeros = (n: number): number[] => new Array(n).fill(0);

/** A straight east-west path on the equator, densified to `step` metres. */
const equatorPath = (lengthMeters: number, step = 10): LngLat[] =>
  densifyGreatCircle(
    [
      [0, 0],
      [(lengthMeters / EARTH_RADIUS_M) * (180 / Math.PI), 0],
    ],
    step,
  );

/** Independent slerp midpoint, used to check the densified path. */
const slerpMid = (a: LngLat, b: LngLat): LngLat => {
  const toVec = ([lng, lat]: LngLat): number[] => {
    const lo = (lng * Math.PI) / 180;
    const la = (lat * Math.PI) / 180;
    return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  };
  const va = toVec(a);
  const vb = toVec(b);
  const sum = va.map((v, i) => v + vb[i]);
  const len = Math.hypot(sum[0], sum[1], sum[2]);
  const [x, y, z] = sum.map((v) => v / len);
  return [(Math.atan2(y, x) * 180) / Math.PI, (Math.asin(z) * 180) / Math.PI];
};

describe("AIRCRAFT_DEFAULT_SPEED_MPS", () => {
  it("has the agreed defaults", () => {
    assert.deepEqual(AIRCRAFT_DEFAULT_SPEED_MPS, { drone: 10, helicopter: 40, plane: 70 });
  });
});

describe("densifyGreatCircle", () => {
  it("densifies London to Sydney along the great circle", () => {
    const london: LngLat = [-0.13, 51.51];
    const sydney: LngLat = [151.21, -33.87];
    const out = densifyGreatCircle([london, sydney]);
    assert.deepEqual(out[0], london);
    assert.deepEqual(out[out.length - 1], sydney);
    const dist = cumulativeDistances(out);
    for (let i = 1; i < out.length; i += 1) {
      assert.ok(dist[i] - dist[i - 1] <= 1000 + 1e-6, `segment ${i} too long`);
    }
    const half = dist[dist.length - 1] / 2;
    let best = 0;
    for (let i = 1; i < out.length; i += 1) {
      if (Math.abs(dist[i] - half) < Math.abs(dist[best] - half)) best = i;
    }
    const mid = slerpMid(london, sydney);
    assert.ok(haversineMeters(out[best], mid) < 1000, "midpoint within 1 km");
  });

  it("takes the short way across the antimeridian", () => {
    const out = densifyGreatCircle([
      [179, 0],
      [-179, 0],
    ]);
    for (const [lng, lat] of out) {
      assert.ok(lng >= -180 && lng <= 180, `lng ${lng} out of range`);
      assert.ok(Math.abs(lat) < 1e-6);
    }
    const total = cumulativeDistances(out).at(-1) as number;
    const expected = haversineMeters([179, 0], [-179, 0]);
    near(total, expected, expected * 0.01, "length");
    near(total, 222390, 222390 * 0.01, "about 222 km");
  });

  it("collapses a double click on the same point to one point", () => {
    const out = densifyGreatCircle([
      [10, 10],
      [10, 10],
    ]);
    assert.equal(out.length, 1);
    assert.ok(out.every((p) => p.every(Number.isFinite)));
  });

  it("drops consecutive duplicates but keeps every other input point", () => {
    const out = densifyGreatCircle([
      [0, 0],
      [0, 0],
      [0.01, 0],
      [0.01, 0],
      [0.01, 0.01],
    ]);
    assert.deepEqual(out[0], [0, 0]);
    assert.ok(out.some((p) => p[0] === 0.01 && p[1] === 0));
    assert.deepEqual(out[out.length - 1], [0.01, 0.01]);
    const dist = cumulativeDistances(out);
    for (let i = 1; i < out.length; i += 1) assert.ok(dist[i] > dist[i - 1]);
  });

  it("wraps out-of-range longitudes", () => {
    const out = densifyGreatCircle([
      [190, 0],
      [200, 0],
    ]);
    assert.ok(out.every(([lng]) => lng >= -180 && lng <= 180));
  });

  it("treats +180 and -180 as the same point (no zero-length segment)", () => {
    const out = densifyGreatCircle([
      [180, 0],
      [-180, 0],
      [179, 0],
    ]);
    assert.ok(out.every((p) => p.every(Number.isFinite)));
    assert.ok(out.length >= 2);
    const dist = cumulativeDistances(out);
    for (let i = 1; i < out.length; i += 1) {
      assert.ok(dist[i] - dist[i - 1] > 1e-6, `zero-length segment at ${i}`);
    }
  });

  it("drops near-duplicate points", () => {
    const out = densifyGreatCircle([
      [0, 0],
      [1e-12, 0],
      [0.01, 0],
    ]);
    assert.equal(
      out.length,
      densifyGreatCircle([
        [0, 0],
        [0.01, 0],
      ]).length,
    );
  });

  for (const [name, a, b] of [
    ["off-equator", [0, 10], [180, -10]],
    ["equator", [0, 0], [180, 0]],
  ] as [string, LngLat, LngLat][]) {
    it(`keeps antipodal legs on a great circle (${name})`, () => {
      const out = densifyGreatCircle([a, b], 5000);
      assert.ok(out.every((p) => p.every(Number.isFinite)));
      assert.deepEqual(out[0], a);
      assert.deepEqual(out[out.length - 1], [-180, b[1]]); // +180 is stored as -180
      const dist = cumulativeDistances(out);
      for (let i = 1; i < out.length; i += 1) {
        assert.ok(dist[i] - dist[i - 1] <= 5000 + 1e-6, `segment ${i} too long`);
      }
      const half = Math.PI * EARTH_RADIUS_M;
      near(dist.at(-1)!, half, half * 0.01, "length is half the circumference");
    });
  }

  for (const off of [0.001, 0.003, 0.004, 0.005, 0.01, 0.05]) {
    it(`keeps near-antipodal legs within the limit (offset ${off} deg)`, () => {
      const a: LngLat = [0, 0];
      const b: LngLat = [180, off];
      const out = densifyGreatCircle([a, b], 1000);
      assert.ok(out.every((p) => p.every(Number.isFinite)));
      const dist = cumulativeDistances(out);
      for (let i = 1; i < out.length; i += 1) {
        assert.ok(
          dist[i] - dist[i - 1] <= 1000 + 1e-6,
          `segment ${i} is ${dist[i] - dist[i - 1]} m`,
        );
      }
      const expected = haversineMeters(a, b);
      near(dist.at(-1)!, expected, expected * 0.001, "total length");
    });
  }

  it("gives exactly N segments for a path of N * maxSegmentMeters", () => {
    const lng = (3000 / EARTH_RADIUS_M) * (180 / Math.PI);
    const out = densifyGreatCircle(
      [
        [0, 0],
        [lng, 0],
      ],
      10,
    );
    assert.equal(out.length, 301);
    const dist = cumulativeDistances(out);
    for (let i = 1; i < out.length; i += 1) near(dist[i] - dist[i - 1], 10, 1e-6, `segment ${i}`);
  });

  it("returns an empty list for no points", () => {
    assert.deepEqual(densifyGreatCircle([]), []);
  });
});

describe("planHeights", () => {
  it("rejects mismatched ground length", () => {
    assert.throws(() => planHeights(equatorPath(1000, 100), [0, 0], baseOpts), /ground/i);
  });

  it("agl: ground at A and B, target after the ramps, clearance in between", () => {
    const path = equatorPath(5000, 50);
    const ground = zeros(path.length);
    const { heights, groundMissing } = planHeights(path, ground, baseOpts);
    const dist = cumulativeDistances(path);
    assert.equal(groundMissing, false);
    assert.equal(heights.length, path.length);
    near(heights[0], 0, 1e-9, "first");
    near(heights[heights.length - 1], 0, 1e-9, "last");
    for (let i = 1; i < heights.length - 1; i += 1) {
      assert.ok(heights[i] >= ground[i] - 1e-9, `above ground at ${i}`);
      const inRamp = dist[i] < 500 || dist[i] > dist.at(-1)! - 500;
      if (!inRamp)
        assert.ok(heights[i] >= ground[i] + baseOpts.clearance - 1e-9, `clearance at ${i}`);
      if (dist[i] >= 500 && dist[i] <= dist.at(-1)! - 500) near(heights[i], 100, 1e-6, `h at ${i}`);
    }
  });

  it("agl: follows rising terrain with at least the clearance", () => {
    const path = equatorPath(4000, 20);
    const dist = cumulativeDistances(path);
    const ground = dist.map((d) => (d > 1500 && d < 2500 ? 150 : 0));
    const { heights } = planHeights(path, ground, { ...baseOpts, smoothingMeters: 300 });
    heights.forEach((h, i) => assert.ok(h >= ground[i] - 1e-9, `above ground at ${i}`));
    for (let i = 1; i < heights.length - 1; i += 1) {
      if (dist[i] < 500 || dist[i] > dist.at(-1)! - 500) continue; // inside the ramps
      assert.ok(heights[i] >= ground[i] + 10 - 1e-9, `clearance at ${i}`);
    }
  });

  it("msl below the terrain is raised to ground plus clearance", () => {
    const path = equatorPath(4000, 20);
    const ground = zeros(path.length).map((_, i) => (i > 20 && i < path.length - 20 ? 500 : 0));
    const { heights } = planHeights(path, ground, {
      ...baseOpts,
      mode: "msl",
      height: 100,
      takeoffMeters: 0,
      landingMeters: 0,
    });
    for (let i = 1; i < heights.length - 1; i += 1) {
      assert.ok(heights[i] >= ground[i] + 10 - 1e-9, `raised at ${i}`);
    }
    near(heights[0], 0, 1e-9);
    near(heights.at(-1)!, 0, 1e-9);
  });

  it("all-null ground sets groundMissing and uses ground 0", () => {
    const path = equatorPath(3000, 50);
    const { heights, groundMissing } = planHeights(
      path,
      path.map(() => null),
      baseOpts,
    );
    assert.equal(groundMissing, true);
    near(heights[0], 0, 1e-9);
    near(heights.at(-1)!, 0, 1e-9);
    near(heights[Math.floor(heights.length / 2)], 100, 1e-6);
  });

  it("smooth cosine transitions between segment heights", () => {
    const path = equatorPath(3000, 10);
    const dist = cumulativeDistances(path);
    const opts: FlightHeightOptions = {
      ...baseOpts,
      segments: [
        { lengthMeters: 1000, height: 300 },
        { lengthMeters: 500, height: 150 },
      ],
    };
    const { heights } = planHeights(path, zeros(path.length), opts);
    const at = (d: number): number => {
      let best = 0;
      for (let i = 1; i < dist.length; i += 1) {
        if (Math.abs(dist[i] - d) < Math.abs(dist[best] - d)) best = i;
      }
      return heights[best];
    };
    near(at(800), 300, 0.5, "800 m");
    near(at(1300), 150, 0.5, "1300 m");
    near(at(1000), 225, 1, "centre of the ease");
    for (let i = 0; i < dist.length; i += 1) {
      if (dist[i] > 905 && dist[i] < 1095) {
        assert.ok(heights[i] > 150 && heights[i] < 300, `between at ${dist[i]}`);
      }
    }
    // The ease follows the cosine exactly, wherever the samples fall.
    let k = 0;
    for (let i = 1; i < dist.length; i += 1) {
      if (Math.abs(dist[i] - 1000) < Math.abs(dist[k] - 1000)) k = i;
    }
    near(heights[k], 225 + 75 * Math.cos((Math.PI * (dist[k] - 900)) / 200), 1e-6, "analytic ease");
    // Steepest part of a 150 m cosine ease over 200 m is 150 * pi / 400 per metre.
    const maxStep = ((150 * Math.PI) / 400) * 10 * 1.02;
    for (let i = 1; i < dist.length; i += 1) {
      if (dist[i] > 500 && dist[i] < 2500) {
        assert.ok(Math.abs(heights[i] - heights[i - 1]) <= maxStep, `step at ${dist[i]}`);
      }
    }
    // After the last segment, its height holds until landing.
    near(at(2000), 150, 0.5, "hold");
  });

  it("clamps the transition to the shorter neighbouring segment", () => {
    const path = equatorPath(2000, 10);
    const { heights } = planHeights(path, zeros(path.length), {
      ...baseOpts,
      takeoffMeters: 0,
      landingMeters: 0,
      transitionMeters: 5000,
      segments: [
        { lengthMeters: 100, height: 300 },
        { lengthMeters: 1900, height: 100 },
      ],
    });
    near(heights[1], 300, 1e-6, "ease does not reach back before the path");
    assert.ok(
      heights.slice(1, -1).every((h) => h >= 100 - 1e-9 && h <= 300 + 1e-9),
      "stays between the two segment heights",
    );
  });

  it("cuts segments longer than the path at the landing ramp", () => {
    const path = equatorPath(2000, 10);
    const { heights } = planHeights(path, zeros(path.length), {
      ...baseOpts,
      segments: [{ lengthMeters: 9000, height: 100 }],
    });
    near(heights[0], 0, 1e-9);
    near(heights.at(-1)!, 0, 1e-9);
    near(heights[Math.floor(heights.length / 2)], 100, 1e-6);
  });

  it("uses height for an empty segments list", () => {
    const path = equatorPath(3000, 50);
    const { heights } = planHeights(path, zeros(path.length), { ...baseOpts, segments: [] });
    near(heights[Math.floor(heights.length / 2)], 100, 1e-6);
  });

  it("scales the ramps down when they are longer than the path", () => {
    const path = equatorPath(400, 10);
    const ground = zeros(path.length);
    const { heights } = planHeights(path, ground, {
      ...baseOpts,
      takeoffMeters: 1000,
      landingMeters: 1000,
    });
    near(heights[0], 0, 1e-9);
    near(heights.at(-1)!, 0, 1e-9);
    const peak = Math.max(...heights);
    assert.ok(peak > 90 && peak <= 100 + 1e-9, `peak ${peak}`);
    heights.forEach((h, i) => assert.ok(h >= ground[i] - 1e-9 && Number.isFinite(h)));
  });

  it("partly-null ground: nearest earlier known value for the floor, known-only smoothing", () => {
    const path = equatorPath(400, 100);
    assert.equal(path.length, 5);
    const { heights, groundMissing } = planHeights(path, [null, 10, null, 30, null], {
      mode: "agl",
      height: 0,
      clearance: 5,
      takeoffMeters: 0,
      landingMeters: 0,
      smoothingMeters: 300,
      transitionMeters: 0,
    });
    assert.equal(groundMissing, false);
    // Filled ground is [10, 10, 10, 30, 30]; the ends stay on the ground.
    near(heights[0], 10, 1e-9, "leading null takes the first known value");
    near(heights[1], 15, 1e-6, "floor 10 + 5 beats smoothed 10");
    near(heights[2], 20, 1e-6, "smoothed (10 + 30) / 2, nulls not counted as 0");
    near(heights[3], 35, 1e-6, "floor 30 + 5 beats smoothed 30");
    near(heights[4], 30, 1e-9, "trailing null takes the earlier known value");
  });

  it("handles a single point", () => {
    assert.deepEqual(planHeights([[1, 1]], [12], baseOpts), {
      heights: [12],
      groundMissing: false,
    });
    assert.deepEqual(planHeights([[1, 1]], [null], baseOpts).heights, [0]);
  });

  it("produces no NaN for NaN options and clamps negatives", () => {
    const path = equatorPath(2000, 20);
    const nan = Number.NaN;
    const { heights } = planHeights(path, zeros(path.length), {
      mode: "agl",
      height: nan,
      clearance: -5,
      takeoffMeters: nan,
      landingMeters: -100,
      smoothingMeters: nan,
      transitionMeters: -1,
      segments: [
        { lengthMeters: nan, height: nan },
        { lengthMeters: 500, height: 80 },
      ],
    });
    assert.equal(heights.length, path.length);
    assert.ok(heights.every(Number.isFinite));
    assert.ok(heights.every((h) => h >= 0));
  });
});

describe("body radius", () => {
  const MOON_RADIUS_M = 1737400;

  it("scales haversine, cumulative and densified distances with the radius", () => {
    const a: LngLat = [0, 0];
    const b: LngLat = [0.1, 0];
    const expected = (0.1 * Math.PI * MOON_RADIUS_M) / 180;
    near(haversineMeters(a, b, MOON_RADIUS_M), expected, 1e-6, "haversine");
    near(cumulativeDistances([a, b], MOON_RADIUS_M)[1], expected, 1e-6, "cumulative");
    const path = densifyGreatCircle([a, b], 500, MOON_RADIUS_M);
    assert.ok(path.length >= Math.ceil(expected / 500) + 1);
    const steps = cumulativeDistances(path, MOON_RADIUS_M).map(
      (d, i, all) => d - (all[i - 1] ?? 0),
    );
    assert.ok(Math.max(...steps) <= 500 + 1e-6);
  });

  it("measures the take-off ramp on the body's surface", () => {
    const path = densifyGreatCircle(
      [
        [0, 0],
        [0.2, 0],
      ],
      100,
      MOON_RADIUS_M,
    );
    const dist = cumulativeDistances(path, MOON_RADIUS_M);
    const { heights } = planHeights(path, zeros(path.length), {
      ...baseOpts,
      clearance: 0,
      landingMeters: 0,
      radiusM: MOON_RADIUS_M,
    });
    const i = dist.findIndex((x) => x >= 300);
    near(heights[i], (100 * dist[i]) / 500, 1e-6, "on the 500 m ramp");
    near(heights[dist.findIndex((x) => x >= 600)], 100, 1e-6, "full height past 500 m");
  });
});

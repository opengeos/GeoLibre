import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ROUTE_CAMERA_EASE_MS,
  ROUTE_CAMERA_VIEWS,
  RouteCameraEase,
  blendCameraPose,
  cameraHeading,
  pilotLookAhead,
  routeCameraPose,
  type RouteCameraInput,
  type RouteCameraPose,
} from "../packages/plugins/src/plugins/route-camera";
import { useAppStore } from "@geolibre/core";
import { measureLine, type LngLat } from "../packages/plugins/src/plugins/route-animation-geometry";

const input: RouteCameraInput = {
  coord: [75, 34],
  headingDeg: 40,
  altitudeM: 3200,
  followPitch: 45,
  followZoom: 14,
  followRotate: true,
  mapBearing: -30,
  elapsedSec: 0,
};

const pose = (view: (typeof ROUTE_CAMERA_VIEWS)[number], patch: Partial<RouteCameraInput> = {}) =>
  routeCameraPose(view, { ...input, ...patch });

describe("routeCameraPose", () => {
  it("lists the eight views", () => {
    assert.deepEqual(
      [...ROUTE_CAMERA_VIEWS],
      ["chase", "birdseye", "left", "right", "front", "orbit", "sweep", "pilot"],
    );
  });

  it("keeps the follow settings for chase, and for pilot as its fallback", () => {
    const chase = { center: [75, 34], zoom: 14, pitch: 45, bearing: 40, altitudeM: 3200 };
    assert.deepEqual(pose("chase"), chase);
    assert.deepEqual(pose("pilot"), chase);
    assert.equal(pose("chase", { followRotate: false }).bearing, 330);
    // Rotate to heading is not offered for pilot, so its fallback always turns.
    assert.equal(pose("pilot", { followRotate: false }).bearing, 40);
  });

  it("looks straight down for birdseye", () => {
    assert.deepEqual(pose("birdseye"), {
      center: [75, 34],
      zoom: 14,
      pitch: 0,
      bearing: 40,
      altitudeM: 3200,
    });
    assert.equal(pose("birdseye", { followRotate: false }).bearing, 330);
  });

  it("looks across the track from each side and back from the front", () => {
    assert.equal(pose("left").bearing, 130);
    assert.equal(pose("right").bearing, 310);
    assert.equal(pose("front").bearing, 220);
    for (const view of ["left", "right", "front"] as const) {
      assert.equal(pose(view).pitch, 60);
      assert.equal(pose(view, { followPitch: 75 }).pitch, 75);
    }
  });

  it("orbits 12 degrees a second", () => {
    assert.equal(pose("orbit").bearing, 40);
    assert.equal(pose("orbit", { elapsedSec: 10 }).bearing, 160);
    assert.equal(pose("orbit", { elapsedSec: 30 }).bearing, 40);
    assert.equal(pose("orbit").pitch, 55);
  });

  it("sweeps 60 degrees to the left, then to the right, and back in 30 seconds", () => {
    const bearing = (elapsedSec: number) => Math.round(pose("sweep", { elapsedSec }).bearing);
    assert.equal(bearing(0), 40);
    assert.equal(bearing(7.5), 340);
    assert.equal(bearing(15), 40);
    assert.equal(bearing(22.5), 100);
    assert.equal(bearing(30), 40);
    assert.equal(pose("sweep").pitch, 60);
    assert.equal(pose("sweep", { followPitch: 75 }).pitch, 75);
    // It swings about the route, so it turns with it like the side views.
    assert.equal(pose("sweep", { followRotate: false }).bearing, 40);
  });

  it("normalizes every bearing to [0, 360)", () => {
    assert.equal(pose("left", { headingDeg: 359 }).bearing, 89);
    assert.equal(pose("right", { headingDeg: 1 }).bearing, 271);
    assert.equal(pose("front", { headingDeg: 180 }).bearing, 0);
    assert.equal(pose("chase", { headingDeg: -1 }).bearing, 359);
  });
});

describe("blendCameraPose", () => {
  const from = pose("chase", { headingDeg: 359 });
  const to = { ...pose("chase", { headingDeg: 1 }), zoom: 16, pitch: 85, altitudeM: 3300 };

  it("starts and ends on the two poses", () => {
    assert.deepEqual(blendCameraPose(from, to, 0), from);
    assert.deepEqual(blendCameraPose(from, to, 1), to);
  });

  it("turns the short way across north and across the antimeridian", () => {
    const mid = blendCameraPose(from, to, 0.5);
    assert.ok(Math.abs(mid.bearing) < 1e-9, `bearing ${mid.bearing}`);
    assert.equal(mid.zoom, 15);
    assert.equal(mid.pitch, 65);
    assert.equal(mid.altitudeM, 3250);
    const wrapped = blendCameraPose(
      { ...from, center: [179, 0] },
      { ...to, center: [-179, 0] },
      0.5,
    );
    assert.equal(Math.abs(wrapped.center[0]), 180);
  });
});

describe("RouteCameraEase", () => {
  const from = pose("chase");
  const to = pose("birdseye");

  it("eases over its duration, then returns the target", () => {
    const ease = new RouteCameraEase();
    assert.equal(ease.apply(to, 0), to);
    ease.start(from, 1000);
    assert.equal(ease.active, true);
    assert.equal(ease.apply(to, 1000 + ROUTE_CAMERA_EASE_MS / 2).pitch, 22.5);
    assert.equal(ease.apply(to, 1000 + ROUTE_CAMERA_EASE_MS), to);
    assert.equal(ease.active, false);
  });

  it("keeps an aircraft that flies on meanwhile where it was in the view", () => {
    const ease = new RouteCameraEase();
    ease.start(from, 0);
    ease.apply(to, 0);
    const flownOn: RouteCameraPose = { ...to, center: [75.01, 34.02], altitudeM: 3300 };
    const mid = ease.apply(flownOn, ROUTE_CAMERA_EASE_MS / 2);
    assert.ok(Math.abs(mid.center[0] - 75.01) < 1e-9, `${mid.center}`);
    assert.ok(Math.abs(mid.center[1] - 34.02) < 1e-9, `${mid.center}`);
    assert.equal(mid.altitudeM, 3300);
    assert.equal(mid.pitch, 22.5);
  });

  it("goes on turning with the route from the first moment", () => {
    const ease = new RouteCameraEase();
    ease.start(pose("chase", { headingDeg: 358 }), 0);
    ease.apply(pose("left", { headingDeg: 358 }), 0);
    // The route turned 4 degrees, and hardly any of the change of view is done.
    const { bearing } = ease.apply(pose("left", { headingDeg: 2 }), 1);
    assert.ok(Math.abs(bearing - 2) < 0.01, `bearing ${bearing}`);
  });

  it("can be cancelled", () => {
    const ease = new RouteCameraEase();
    ease.start(from, 0);
    ease.cancel();
    assert.equal(ease.apply(to, 1), to);
  });
});

describe("cameraHeading", () => {
  // East for a kilometer, then north for another.
  const bend: LngLat[] = [
    [0, 0],
    [0.009, 0],
    [0.009, 0.009],
  ];
  const { cumulative, totalMeters } = measureLine(bend);
  const corner = cumulative[1];
  const at = (distance: number) => cameraHeading(bend, cumulative, distance, 200);
  const turn = (a: number, b: number) => Math.abs(((b - a + 540) % 360) - 180);

  it("is the line's direction where the line is straight, also at its ends", () => {
    for (const distance of [0, 500, corner - 200]) assert.ok(turn(at(distance), 90) < 0.01);
    for (const distance of [corner + 200, totalMeters]) assert.ok(turn(at(distance), 0) < 0.01);
  });

  it("turns through a bend instead of snapping at the vertex", () => {
    assert.ok(turn(at(corner), 45) < 0.5, `${at(corner)} at the corner`);
    for (let d = corner - 210; d < corner + 210; d += 1) {
      assert.ok(turn(at(d), at(d + 1)) < 1, `${turn(at(d), at(d + 1))} at ${d - corner} m`);
    }
  });

  it("holds steady on a line with small wobbles", () => {
    const wobbly = Array.from({ length: 200 }, (_, i): LngLat => [i * 1e-4, i % 2 ? 1e-6 : 0]);
    const line = measureLine(wobbly);
    for (let d = 500; d < 700; d += 5) {
      assert.ok(turn(cameraHeading(wobbly, line.cumulative, d, 200), 90) < 0.05);
    }
  });

  it("turns round smoothly where the route goes back the way it came", () => {
    const back: LngLat[] = [
      [0, 0],
      [0.01, 0],
      [0, 0],
    ];
    // The same on a recorded track: a point every 10 m, up to 3 m off the road.
    const metre = 0.01 / 1113.2;
    const track = Array.from({ length: 200 }, (_, i): LngLat => {
      const along = i < 100 ? i : 199 - i;
      return [along * 10 * metre, 3 * metre * Math.sin(i * i)];
    });
    for (const route of [back, track]) {
      const line = measureLine(route);
      const heading = (d: number) => cameraHeading(route, line.cumulative, d, 180);
      assert.ok(turn(heading(200), 90) < 10);
      assert.ok(turn(heading(line.totalMeters - 200), 270) < 10);
      // One meter is a frame at 60 m/s.
      for (let d = 200; d < line.totalMeters - 200; d += 1) {
        const step = turn(heading(d), heading(d + 1));
        assert.ok(step < 2, `${step} degrees at ${d} m`);
      }
    }
  });
});

describe("pilotLookAhead", () => {
  const between = (from: LngLat, to: LngLat) => measureLine([from, to]).totalMeters;

  it("looks 300 m along the heading, also on the Moon and beside a pole", () => {
    const { preferences, setPreferences } = useAppStore.getState();
    const east = pilotLookAhead([0, 0], 90);
    assert.ok(east[0] > 0.0026 && east[0] < 0.0028, `${east[0]}`);
    assert.ok(Math.abs(east[1]) < 1e-9);
    const polar = pilotLookAhead([10, 89.999], 0);
    assert.ok(Math.abs(polar[1]) <= 90, `latitude ${polar[1]}`);
    assert.ok(Math.abs(between([10, 89.999], polar) - 300) < 1);
    try {
      setPreferences({ ...preferences, map: { ...preferences.map, ellipsoidId: "moon" } });
      assert.ok(Math.abs(between([0, 0], pilotLookAhead([0, 0], 90)) - 300) < 1);
    } finally {
      setPreferences(preferences);
    }
  });

  it("does not wrap the longitude at the 180° line", () => {
    assert.ok(pilotLookAhead([179.9999, 0], 90)[0] > 180);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import {
  DEFAULT_ROUTE_ANIMATION_SETTINGS,
  ROUTE_ANIM_SPEED_MAX,
  ROUTE_ANIM_SPEED_MIN,
  ROUTE_CORNER_DISTANCE_MAX,
  ROUTE_FOLLOW_PITCH_MAX,
  ROUTE_FOLLOW_PITCH_MIN,
  ROUTE_FOLLOW_ZOOM_MAX,
  ROUTE_FOLLOW_ZOOM_MIN,
  ROUTE_VIDEO_FRAME_RATES,
  ROUTE_VIDEO_MIME_CANDIDATES,
  ROUTE_VIDEO_PRESETS,
  advanceRouteProgress,
  closeRouteAnimationPanel,
  getRouteAnimationDurationSeconds,
  getRouteAnimationSettings,
  isRouteAnimationPanelVisible,
  maplibreRouteAnimationPlugin,
  normalizeRouteAnimationSettings,
  openRouteAnimationPanel,
  pickVideoMimeType,
  reattachRouteAnimation,
  RouteVideoUnsupportedError,
  recordRouteAnimation,
  refreshRouteAnimationPath,
  subscribeRouteAnimation,
  restoreRouteAnimation,
  setRouteAnimationElevation,
  setRouteAnimationProgress,
  setRouteAnimationRoute,
  setRouteAnimationSettings,
  toggleRouteAnimationPlaying,
  videoExtensionForMime,
} from "../packages/plugins/src/plugins/maplibre-route-animation";
import {
  ROUTE_MODEL_SCALE_MAX,
  ROUTE_MODEL_SCALE_MIN,
} from "../packages/plugins/src/plugins/route-animation-model";
import {
  bearingBetween,
  flattenToLine,
  flattenToRoute,
  measureLine,
  pointAlongLine,
  roundCorners,
  sliceLineAtDistance,
  sliceRouteAtDistance,
  type LngLat,
} from "../packages/plugins/src/plugins/route-animation-geometry";
import { useAppStore } from "@geolibre/core";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import {
  createFakeMediaRecorder,
  createFakeOffscreenCanvas,
  createFakeVideoMap,
  createFakeWebCodecs,
  type FakeRecorder,
} from "./helpers/fake-video";
import { readMp4 } from "./helpers/read-mp4";

// A minimal app whose map is never available, so the module's store logic runs
// with the engine detached (engine stays null) — enough to exercise every store
// path without a DOM or a MapLibre instance.
const mapLessApp = { getMap: () => null } as unknown as GeoLibreAppAPI;

/** Reset the singleton store to defaults and a closed panel between cases. */
function resetStore(): void {
  restoreRouteAnimation(mapLessApp, undefined);
  setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS });
}

// A simple two-segment path: due east, then due north. Coordinates are chosen
// near the equator so the two legs are close to equal length in meters.
const EAST: LngLat = [1, 0];
const NORTH: LngLat = [1, 1];
const START: LngLat = [0, 0];
const LINE: LngLat[] = [START, EAST, NORTH];

describe("normalizeRouteAnimationSettings", () => {
  it("returns the defaults for undefined/empty input", () => {
    assert.deepEqual(normalizeRouteAnimationSettings(undefined), DEFAULT_ROUTE_ANIMATION_SETTINGS);
    assert.deepEqual(normalizeRouteAnimationSettings({}), DEFAULT_ROUTE_ANIMATION_SETTINGS);
  });

  it("keeps a stored speedManual and infers it from the speed when the key is missing", () => {
    assert.equal(DEFAULT_ROUTE_ANIMATION_SETTINGS.speedManual, false);
    assert.equal(
      normalizeRouteAnimationSettings({ speedMps: 70, speedManual: false }).speedManual,
      false,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ speedMps: 60, speedManual: true }).speedManual,
      true,
    );
    assert.equal(normalizeRouteAnimationSettings({ speedMps: 40 }).speedManual, true);
    assert.equal(normalizeRouteAnimationSettings({ speedMps: 60 }).speedManual, false);
    assert.equal(normalizeRouteAnimationSettings({}).speedManual, false);
    // No saved aircraft: the default one (the drone) and its speed apply.
    assert.equal(normalizeRouteAnimationSettings({ speedMps: 10 }).speedManual, false);
    assert.equal(
      normalizeRouteAnimationSettings({ speedMps: 40, aircraft: "helicopter" }).speedManual,
      false,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ speedManual: "yes", speedMps: 25 }).speedManual,
      true,
    );
  });

  it("falls back to the default aircraft when the saved one is not a string", () => {
    const loaded = normalizeRouteAnimationSettings({ speedMps: 40, aircraft: { toString: null } });
    assert.equal(loaded.aircraft, DEFAULT_ROUTE_ANIMATION_SETTINGS.aircraft);
    assert.equal(loaded.speedMps, 40);
    assert.equal(loaded.speedManual, true);
  });

  it("loads old settings without a flight plan as null and cleans a junk one", () => {
    assert.equal(normalizeRouteAnimationSettings({ speedMps: 20 }).flightPlan, null);
    assert.equal(normalizeRouteAnimationSettings({ flightPlan: "junk" }).flightPlan, null);
    assert.equal(normalizeRouteAnimationSettings({ flightPlan: { points: [] } }).flightPlan, null);
    const cleaned = normalizeRouteAnimationSettings({
      flightPlan: {
        points: [
          [0, 0],
          [NaN, 1],
          [2, 2],
        ],
        mode: "x",
        height: -5,
      },
    }).flightPlan;
    assert.deepEqual(cleaned?.points, [
      [0, 0],
      [2, 2],
    ]);
    assert.equal(cleaned?.mode, "agl");
    assert.equal(cleaned?.height, 0);
    assert.equal(cleaned?.transitionMeters, 200);
  });

  it("clamps speed into its allowed range", () => {
    assert.equal(normalizeRouteAnimationSettings({ speedMps: -50 }).speedMps, ROUTE_ANIM_SPEED_MIN);
    assert.equal(
      normalizeRouteAnimationSettings({ speedMps: 999999 }).speedMps,
      ROUTE_ANIM_SPEED_MAX,
    );
  });

  it("clamps progress into [0, 1]", () => {
    assert.equal(normalizeRouteAnimationSettings({ progress: -1 }).progress, 0);
    assert.equal(normalizeRouteAnimationSettings({ progress: 5 }).progress, 1);
    assert.equal(normalizeRouteAnimationSettings({ progress: 0.42 }).progress, 0.42);
  });

  it("keeps a valid layerId and coerces empty/invalid ones to null", () => {
    assert.equal(normalizeRouteAnimationSettings({ layerId: "layer-1" }).layerId, "layer-1");
    assert.equal(normalizeRouteAnimationSettings({ layerId: "" }).layerId, null);
    assert.equal(
      normalizeRouteAnimationSettings({ layerId: 42 as unknown as string }).layerId,
      null,
    );
  });

  it("preserves boolean toggles", () => {
    const s = normalizeRouteAnimationSettings({
      loop: false,
      followCamera: true,
      followRotate: false,
      showTrail: false,
    });
    assert.equal(s.loop, false);
    assert.equal(s.followCamera, true);
    assert.equal(s.followRotate, false);
    assert.equal(s.showTrail, false);
  });

  it("clamps the follow-camera pitch and zoom into their ranges", () => {
    assert.equal(
      normalizeRouteAnimationSettings({ followPitch: -20 }).followPitch,
      ROUTE_FOLLOW_PITCH_MIN,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ followPitch: 999 }).followPitch,
      ROUTE_FOLLOW_PITCH_MAX,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ followZoom: 0 }).followZoom,
      ROUTE_FOLLOW_ZOOM_MIN,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ followZoom: 99 }).followZoom,
      ROUTE_FOLLOW_ZOOM_MAX,
    );
    assert.equal(normalizeRouteAnimationSettings({ followPitch: 45 }).followPitch, 45);
  });

  it("accepts valid hex colors and rejects malformed ones", () => {
    assert.equal(normalizeRouteAnimationSettings({ color: "#ff0000" }).color, "#ff0000");
    assert.equal(normalizeRouteAnimationSettings({ color: "#abc" }).color, "#abc");
    assert.equal(
      normalizeRouteAnimationSettings({ color: "red" }).color,
      DEFAULT_ROUTE_ANIMATION_SETTINGS.color,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ color: "#12" }).color,
      DEFAULT_ROUTE_ANIMATION_SETTINGS.color,
    );
  });

  it("accepts valid marker styles and falls back for invalid ones", () => {
    assert.equal(normalizeRouteAnimationSettings({ markerStyle: "point" }).markerStyle, "point");
    assert.equal(normalizeRouteAnimationSettings({ markerStyle: "none" }).markerStyle, "none");
    assert.equal(
      normalizeRouteAnimationSettings({
        markerStyle: "spaceship" as never,
      }).markerStyle,
      "arrow",
    );
  });

  it("accepts the 3D model marker style", () => {
    assert.equal(normalizeRouteAnimationSettings({ markerStyle: "model" }).markerStyle, "model");
  });

  it("gives settings saved before the model marker existed the model defaults", () => {
    const old = {
      layerId: "track-1",
      speedMps: 120,
      markerStyle: "point",
      color: "#ff0000",
      showTrail: false,
    };
    const s = normalizeRouteAnimationSettings(old);
    assert.equal(s.layerId, "track-1");
    assert.equal(s.speedMps, 120);
    assert.equal(s.markerStyle, "point");
    assert.equal(s.modelUrl, "");
    assert.equal(s.modelScale, 1);
    assert.equal(s.modelBank, true);
    assert.equal(s.modelHeadingOffset, 0);
    assert.equal(DEFAULT_ROUTE_ANIMATION_SETTINGS.modelUrl, "");
    assert.equal(DEFAULT_ROUTE_ANIMATION_SETTINGS.modelScale, 1);
    assert.equal(DEFAULT_ROUTE_ANIMATION_SETTINGS.modelBank, true);
    assert.equal(DEFAULT_ROUTE_ANIMATION_SETTINGS.modelHeadingOffset, 0);
  });

  it("keeps model links on http, https, data and blob and clears every other scheme", () => {
    for (const url of [
      "https://example.com/plane.glb",
      "http://localhost:8000/plane.glb",
      "data:model/gltf-binary;base64,AAAA",
      "blob:https://example.com/1234",
      "HTTPS://EXAMPLE.COM/plane.glb",
    ]) {
      assert.equal(normalizeRouteAnimationSettings({ modelUrl: url }).modelUrl, url, url);
    }
    for (const url of [
      "javascript:alert(1)",
      " JavaScript:alert(1)",
      "file:///etc/passwd",
      "ftp://example.com/plane.glb",
      "//example.com/plane.glb",
      "plane.glb",
    ]) {
      assert.equal(normalizeRouteAnimationSettings({ modelUrl: url }).modelUrl, "", url);
    }
  });

  it("clears a bad saved model link even when the base holds a good one", () => {
    const base = { ...DEFAULT_ROUTE_ANIMATION_SETTINGS, modelUrl: "https://example.com/a.glb" };
    assert.equal(
      normalizeRouteAnimationSettings({ modelUrl: "javascript:alert(1)" }, base).modelUrl,
      "",
    );
    assert.equal(normalizeRouteAnimationSettings({}, base).modelUrl, base.modelUrl);
  });

  it("defaults the aircraft to the drone and ignores unknown values", () => {
    assert.equal(DEFAULT_ROUTE_ANIMATION_SETTINGS.aircraft, "drone");
    assert.equal(normalizeRouteAnimationSettings({}).aircraft, "drone");
    assert.equal(normalizeRouteAnimationSettings({ aircraft: "jet" as never }).aircraft, "drone");
    assert.equal(normalizeRouteAnimationSettings({ aircraft: 3 as never }).aircraft, "drone");
    assert.equal(normalizeRouteAnimationSettings({ aircraft: null as never }).aircraft, "drone");
    for (const aircraft of ["drone", "plane", "helicopter", "custom"] as const) {
      assert.equal(normalizeRouteAnimationSettings({ aircraft }).aircraft, aircraft);
    }
  });

  it("keeps a string model URL and falls back for other types", () => {
    const url = "https://example.com/models/plane.glb";
    assert.equal(normalizeRouteAnimationSettings({ modelUrl: url }).modelUrl, url);
    assert.equal(normalizeRouteAnimationSettings({ modelUrl: 42 as never }).modelUrl, "");
    assert.equal(normalizeRouteAnimationSettings({ modelUrl: null as never }).modelUrl, "");
  });

  it("clamps the model scale and heading offset, falling back on bad numbers", () => {
    assert.equal(
      normalizeRouteAnimationSettings({ modelScale: 0 }).modelScale,
      ROUTE_MODEL_SCALE_MIN,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ modelScale: 1e9 }).modelScale,
      ROUTE_MODEL_SCALE_MAX,
    );
    assert.equal(normalizeRouteAnimationSettings({ modelScale: 25 }).modelScale, 25);
    assert.equal(normalizeRouteAnimationSettings({ modelScale: Number.NaN }).modelScale, 1);
    assert.equal(normalizeRouteAnimationSettings({ modelScale: "5" as never }).modelScale, 1);
    assert.equal(
      normalizeRouteAnimationSettings({ modelHeadingOffset: 400 }).modelHeadingOffset,
      180,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ modelHeadingOffset: -400 }).modelHeadingOffset,
      -180,
    );
    assert.equal(
      normalizeRouteAnimationSettings({ modelHeadingOffset: 90 }).modelHeadingOffset,
      90,
    );
  });

  it("keeps corners sharp in old settings and clamps the corner distance", () => {
    const corner = (cornerDistance: unknown) =>
      normalizeRouteAnimationSettings({ cornerDistance }).cornerDistance;
    assert.equal(normalizeRouteAnimationSettings({ speedMps: 5 }).cornerDistance, 0);
    assert.equal(corner(40), 40);
    assert.equal(corner(-1), 0);
    assert.equal(corner(1e9), ROUTE_CORNER_DISTANCE_MAX);
    assert.equal(corner("40"), 0);
  });

  it("preserves the bank toggle", () => {
    assert.equal(normalizeRouteAnimationSettings({ modelBank: false }).modelBank, false);
    assert.equal(normalizeRouteAnimationSettings({ modelBank: "no" as never }).modelBank, true);
  });
});

describe("bearingBetween", () => {
  it("is 90° due east and 0° due north", () => {
    assert.ok(Math.abs(bearingBetween([0, 0], [1, 0]) - 90) < 1e-6);
    assert.ok(Math.abs(bearingBetween([0, 0], [0, 1]) - 0) < 1e-6);
  });

  it("normalizes into [0, 360)", () => {
    const west = bearingBetween([0, 0], [-1, 0]);
    assert.ok(west >= 0 && west < 360);
    assert.ok(Math.abs(west - 270) < 1e-6);
  });
});

describe("flattenToLine", () => {
  it("returns a LineString's coordinates", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: LINE },
        },
      ],
    };
    assert.deepEqual(flattenToLine(fc), LINE);
  });

  it("concatenates MultiLineString segments", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [START, EAST],
              [EAST, NORTH],
            ],
          },
        },
      ],
    };
    assert.deepEqual(flattenToLine(fc), [START, EAST, EAST, NORTH]);
  });

  it("skips non-line features and returns [] when none present", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    };
    assert.deepEqual(flattenToLine(fc), []);
    assert.deepEqual(flattenToLine(undefined), []);
    assert.deepEqual(flattenToLine(null), []);
  });
});

// A 3D LineString: due east then due north, climbing 0 → 100 → 250 meters.
const LINE_3D: number[][] = [
  [0, 0, 0],
  [1, 0, 100],
  [1, 1, 250],
];

describe("flattenToRoute", () => {
  it("returns coordinates and their aligned Z values", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: LINE_3D },
        },
      ],
    };
    const route = flattenToRoute(fc);
    assert.deepEqual(route.coords, [
      [0, 0],
      [1, 0],
      [1, 1],
    ]);
    assert.deepEqual(route.elevations, [0, 100, 250]);
  });

  it("treats missing/non-finite Z as 0", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 0, Number.NaN],
              [1, 1, 42],
            ],
          },
        },
      ],
    };
    assert.deepEqual(flattenToRoute(fc).elevations, [0, 0, 42]);
  });

  it("returns empty arrays when there is no line", () => {
    assert.deepEqual(flattenToRoute(undefined), { coords: [], elevations: [] });
    assert.deepEqual(flattenToRoute(null), { coords: [], elevations: [] });
  });
});

describe("pointAlongLine", () => {
  const { cumulative, totalMeters } = measureLine(LINE);

  it("returns the first vertex at distance 0", () => {
    const p = pointAlongLine(LINE, cumulative, 0);
    assert.deepEqual(p.coord, START);
  });

  it("returns the last vertex at (and beyond) the total length", () => {
    assert.deepEqual(pointAlongLine(LINE, cumulative, totalMeters).coord, NORTH);
    assert.deepEqual(pointAlongLine(LINE, cumulative, totalMeters * 2).coord, NORTH);
  });

  it("interpolates the midpoint of the first segment", () => {
    const halfFirst = cumulative[1] / 2;
    const p = pointAlongLine(LINE, cumulative, halfFirst);
    assert.ok(Math.abs(p.coord[0] - 0.5) < 1e-6);
    assert.ok(Math.abs(p.coord[1] - 0) < 1e-6);
    // Heading along the first (eastbound) segment is due east.
    assert.ok(Math.abs(p.bearing - 90) < 1e-6);
  });

  it("reports the second segment's heading past the corner", () => {
    const intoSecond = cumulative[1] + (cumulative[2] - cumulative[1]) / 2;
    const p = pointAlongLine(LINE, cumulative, intoSecond);
    assert.ok(Math.abs(p.bearing - 0) < 1e-6);
  });

  it("interpolates the elevation when an elevations array is supplied", () => {
    const elevations = [0, 100, 250];
    const halfFirst = cumulative[1] / 2;
    // Halfway up the first segment (0 → 100 m) is 50 m.
    assert.ok(
      Math.abs(pointAlongLine(LINE, cumulative, halfFirst, elevations).elevation - 50) < 1e-6,
    );
    // At the far end the elevation is the last vertex's Z.
    assert.equal(pointAlongLine(LINE, cumulative, totalMeters, elevations).elevation, 250);
  });

  it("reports elevation 0 when no elevations array is supplied", () => {
    assert.equal(pointAlongLine(LINE, cumulative, totalMeters).elevation, 0);
  });
});

describe("roundCorners", () => {
  // About 1.1 km east, then 1.1 km north, at the equator.
  const coords: LngLat[] = [
    [0, 0],
    [0.01, 0],
    [0.01, 0.01],
  ];
  const route = { coords, elevations: [0, 100, 100] };
  const headings = (line: LngLat[]) =>
    line.slice(1).map((point, i) => bearingBetween(line[i], point));

  it("flies an arc from the given distance before the corner to as far after it", () => {
    const arc = roundCorners(route, 111.19);
    assert.deepEqual(arc.coords[0], coords[0]);
    assert.deepEqual(arc.coords.at(-1), coords[2]);
    assert.ok(Math.abs(arc.coords[1][0] - 0.009) < 1e-6);
    assert.ok(Math.abs(arc.coords.at(-2)![1] - 0.001) < 1e-6);
    // Every point of the arc is as far from its center.
    for (const [lng, lat] of arc.coords.slice(1, -1)) {
      assert.ok(Math.abs(Math.hypot(lng - 0.009, lat - 0.001) - 0.001) < 1e-7);
    }
    const turns = headings(arc.coords);
    for (let i = 1; i < turns.length; i++) {
      const step = turns[i - 1] - turns[i];
      assert.ok(step >= -1e-6 && step < 6, `turns ${step} degrees at once`);
    }
  });

  it("takes the heights along", () => {
    const { coords: line, elevations } = roundCorners(route, 111.19);
    assert.equal(elevations.length, line.length);
    assert.ok(Math.abs(elevations[1] - 90) < 1e-3);
    assert.ok(elevations.every((z, i) => i === 0 || z >= elevations[i - 1] - 1e-9));
  });

  it("goes no further than halfway to the next vertex, so arcs never overlap", () => {
    const zigzag: LngLat[] = [...coords, [0.02, 0.01]];
    const { coords: line } = roundCorners({ coords: zigzag, elevations: [] }, 1e6);
    for (let i = 1; i < line.length; i++) {
      assert.ok(line[i][0] >= line[i - 1][0] && line[i][1] >= line[i - 1][1]);
    }
    assert.ok(line.some(([lng, lat]) => Math.hypot(lng - 0.01, lat - 0.005) < 1e-6));
  });

  it("rounds a corner that is drawn twice", () => {
    const twice: LngLat[] = [coords[0], coords[1], coords[1], coords[2]];
    assert.deepEqual(
      roundCorners({ coords: twice, elevations: [0, 100, 100, 100] }, 50),
      roundCorners(route, 50),
    );
  });

  it("leaves other lines alone", () => {
    const same = (line: LngLat[], distance = 50) =>
      assert.deepEqual(roundCorners({ coords: line, elevations: [] }, distance).coords, line);
    same(coords, 0);
    same([], 50);
    same(coords.slice(0, 2));
    // Straight on, back the way it came, and across the antimeridian.
    same([coords[0], coords[1], [0.02, 0]]);
    same([coords[0], coords[1], coords[0]]);
    same([
      [179.99, 0],
      [-179.99, 0],
      [-179.99, 0.01],
    ]);
  });
});

describe("sliceLineAtDistance", () => {
  const { cumulative, totalMeters } = measureLine(LINE);

  it("is empty at distance 0", () => {
    assert.deepEqual(sliceLineAtDistance(LINE, cumulative, 0), []);
  });

  it("returns the whole line at the total length", () => {
    assert.deepEqual(sliceLineAtDistance(LINE, cumulative, totalMeters), LINE);
  });

  it("ends exactly under the marker partway along", () => {
    const halfFirst = cumulative[1] / 2;
    const slice = sliceLineAtDistance(LINE, cumulative, halfFirst);
    assert.equal(slice.length, 2);
    assert.deepEqual(slice[0], START);
    assert.ok(Math.abs(slice[1][0] - 0.5) < 1e-6);
  });
});

describe("sliceRouteAtDistance", () => {
  const { cumulative, totalMeters } = measureLine(LINE);
  const elevations = [0, 100, 250];

  it("returns empty arrays at distance 0", () => {
    assert.deepEqual(sliceRouteAtDistance(LINE, cumulative, 0, elevations), {
      coords: [],
      elevations: [],
    });
  });

  it("returns the whole route with its elevations at the total length", () => {
    const route = sliceRouteAtDistance(LINE, cumulative, totalMeters, elevations);
    assert.deepEqual(route.coords, LINE);
    assert.deepEqual(route.elevations, elevations);
  });

  it("caps the trail with the interpolated elevation partway along", () => {
    const halfFirst = cumulative[1] / 2;
    const route = sliceRouteAtDistance(LINE, cumulative, halfFirst, elevations);
    assert.equal(route.coords.length, 2);
    assert.deepEqual(route.coords[0], START);
    assert.equal(route.elevations[0], 0);
    // The capped vertex sits at the interpolated midpoint elevation (50 m).
    assert.ok(Math.abs(route.elevations[1] - 50) < 1e-6);
  });

  it("keeps coords and elevations aligned when elevations is short", () => {
    // A malformed shorter elevations array must not desync the two outputs;
    // missing entries default to 0.
    const route = sliceRouteAtDistance(LINE, cumulative, totalMeters, []);
    assert.equal(route.coords.length, route.elevations.length);
    assert.deepEqual(route.elevations, [0, 0, 0]);
  });
});

describe("route-animation store", () => {
  it("toggles play and scrubs progress", () => {
    resetStore();
    assert.equal(getRouteAnimationSettings().playing, false);
    toggleRouteAnimationPlaying();
    assert.equal(getRouteAnimationSettings().playing, true);
    toggleRouteAnimationPlaying();
    assert.equal(getRouteAnimationSettings().playing, false);

    setRouteAnimationProgress(0.5);
    assert.equal(getRouteAnimationSettings().progress, 0.5);
    // Out-of-range scrubs clamp.
    setRouteAnimationProgress(2);
    assert.equal(getRouteAnimationSettings().progress, 1);
  });

  it("does not reset progress when the route is (re)set", () => {
    resetStore();
    setRouteAnimationProgress(0.5);
    // A fresh route mid-playback must not snap back to the start — the panel
    // owns the reset-on-selection, not the route setter.
    setRouteAnimationRoute([
      [0, 0],
      [1, 1],
    ]);
    assert.equal(getRouteAnimationSettings().progress, 0.5);
    // Re-setting the identical route is likewise a no-op for progress.
    setRouteAnimationRoute([
      [0, 0],
      [1, 1],
    ]);
    assert.equal(getRouteAnimationSettings().progress, 0.5);
  });

  it("stops playback when the route becomes unanimatable", () => {
    resetStore();
    setRouteAnimationRoute([
      [0, 0],
      [1, 1],
    ]);
    setRouteAnimationSettings({ playing: true });
    assert.equal(getRouteAnimationSettings().playing, true);
    // The selected layer disappears → empty route → playback must stop so the
    // panel doesn't show a stuck (disabled) Pause button.
    setRouteAnimationRoute([]);
    assert.equal(getRouteAnimationSettings().playing, false);
  });

  it("restarts from the top when replaying a finished (non-looping) route", () => {
    resetStore();
    setRouteAnimationSettings({ loop: false, progress: 0.9, playing: true });
    advanceRouteProgress(0.2);
    // Route reached the end and stopped.
    assert.equal(getRouteAnimationSettings().progress, 1);
    assert.equal(getRouteAnimationSettings().playing, false);
    // Pressing Play again rewinds to the start instead of silently re-stopping.
    toggleRouteAnimationPlaying();
    const replay = getRouteAnimationSettings();
    assert.equal(replay.playing, true);
    assert.equal(replay.progress, 0);
  });

  it("follows the rounded corners, and the line itself again at 0", () => {
    setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS, speedMps: 1 });
    setRouteAnimationRoute([
      [0, 0],
      [0.01, 0],
      [0.01, 0.01],
    ]);
    const sharp = getRouteAnimationDurationSeconds();
    assert.equal(setRouteAnimationSettings({ cornerDistance: 200 }), true);
    // An arc past a right angle is 2 - pi / 2 distances shorter.
    const saved = sharp - getRouteAnimationDurationSeconds();
    assert.ok(Math.abs(saved - 200 * (2 - Math.PI / 2)) < 1, `saved ${saved} m`);
    setRouteAnimationSettings({ cornerDistance: 0 });
    assert.equal(getRouteAnimationDurationSeconds(), sharp);
    setRouteAnimationRoute([]);
  });

  it("measures the arcs again when the project moves to another body", () => {
    const setBody = (ellipsoidId: "earth" | "moon") => {
      const { preferences, setPreferences } = useAppStore.getState();
      setPreferences({ ...preferences, map: { ...preferences.map, ellipsoidId } });
    };
    setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS, speedMps: 1 });
    setRouteAnimationRoute([
      [0, 0],
      [0.1, 0],
      [0.1, 0.1],
    ]);
    const saved = () => {
      setRouteAnimationSettings({ cornerDistance: 0 });
      const sharp = getRouteAnimationDurationSeconds();
      setRouteAnimationSettings({ cornerDistance: 1000 });
      return sharp - getRouteAnimationDurationSeconds();
    };
    try {
      saved();
      setBody("moon");
      const cached = getRouteAnimationDurationSeconds();
      const shorter = saved();
      assert.ok(Math.abs(shorter - 1000 * (2 - Math.PI / 2)) < 1, `saved ${shorter} m`);
      assert.equal(cached, getRouteAnimationDurationSeconds());
    } finally {
      setBody("earth");
      setRouteAnimationSettings({ cornerDistance: 0 });
      setRouteAnimationRoute([]);
    }
  });

  it("wraps progress when looping and stops at the end otherwise", () => {
    resetStore();
    setRouteAnimationSettings({ loop: true, progress: 0.9, playing: true });
    advanceRouteProgress(0.2);
    const looped = getRouteAnimationSettings();
    assert.ok(Math.abs(looped.progress - 0.1) < 1e-9);
    assert.equal(looped.playing, true);

    setRouteAnimationSettings({ loop: false, progress: 0.9, playing: true });
    advanceRouteProgress(0.2);
    const stopped = getRouteAnimationSettings();
    assert.equal(stopped.progress, 1);
    assert.equal(stopped.playing, false);
  });

  it("persists non-default state and reopens it, never auto-playing", () => {
    resetStore();
    // A clean, closed panel at defaults persists nothing.
    assert.equal(maplibreRouteAnimationPlugin.getProjectState?.(), undefined);

    restoreRouteAnimation(mapLessApp, {
      open: true,
      layerId: "track-1",
      speedMps: 120,
      playing: true,
    });
    assert.equal(isRouteAnimationPanelVisible(), true);
    const restored = getRouteAnimationSettings();
    assert.equal(restored.layerId, "track-1");
    assert.equal(restored.speedMps, 120);
    // Playback never auto-starts on load.
    assert.equal(restored.playing, false);

    const state = maplibreRouteAnimationPlugin.getProjectState?.() as {
      open: boolean;
      layerId: string;
      playing: boolean;
    };
    assert.equal(state.open, true);
    assert.equal(state.layerId, "track-1");
    assert.equal(state.playing, false);

    // Restoring an empty/closed project closes the panel again.
    restoreRouteAnimation(mapLessApp, undefined);
    assert.equal(isRouteAnimationPanelVisible(), false);
  });

  it("treats model settings as changes and persists them", () => {
    resetStore();
    assert.equal(
      setRouteAnimationSettings({
        markerStyle: "model",
        modelUrl: "https://example.com/plane.glb",
      }),
      true,
    );
    assert.equal(setRouteAnimationSettings({ modelScale: 40 }), true);
    assert.equal(setRouteAnimationSettings({ modelBank: false }), true);
    assert.equal(setRouteAnimationSettings({ modelHeadingOffset: 180 }), true);
    assert.equal(setRouteAnimationSettings({ modelHeadingOffset: 180 }), false);
    assert.equal(setRouteAnimationSettings({ aircraft: "plane" }), true);
    assert.equal(setRouteAnimationSettings({ aircraft: "plane" }), false);
    assert.equal(getRouteAnimationSettings().aircraft, "plane");
    const state = maplibreRouteAnimationPlugin.getProjectState?.() as Record<string, unknown>;
    assert.equal(state.markerStyle, "model");
    assert.equal(state.modelUrl, "https://example.com/plane.glb");
    assert.equal(state.modelScale, 40);
    assert.equal(state.modelBank, false);
    assert.equal(state.modelHeadingOffset, 180);
    assert.equal(state.aircraft, "plane");

    // Only the model URL differs from the defaults: still persisted.
    resetStore();
    setRouteAnimationSettings({ modelUrl: "https://example.com/drone.glb" });
    assert.ok(maplibreRouteAnimationPlugin.getProjectState?.());
    resetStore();
    setRouteAnimationSettings({ aircraft: "helicopter" });
    assert.ok(maplibreRouteAnimationPlugin.getProjectState?.());
    resetStore();
  });
});

describe("video export helpers", () => {
  it("maps a MIME type to the right file extension", () => {
    assert.equal(videoExtensionForMime("video/mp4"), "mp4");
    assert.equal(videoExtensionForMime("video/mp4;codecs=avc1.42E01E"), "mp4");
    assert.equal(videoExtensionForMime("video/webm;codecs=vp9"), "webm");
    assert.equal(videoExtensionForMime("video/webm"), "webm");
  });

  it("prefers MP4 over WebM when both are supported", () => {
    const mime = pickVideoMimeType(ROUTE_VIDEO_MIME_CANDIDATES, () => true);
    assert.ok(mime?.startsWith("video/mp4"));
    assert.equal(videoExtensionForMime(mime as string), "mp4");
  });

  it("falls back to WebM when MP4 is unsupported", () => {
    const mime = pickVideoMimeType(ROUTE_VIDEO_MIME_CANDIDATES, (type) =>
      type.startsWith("video/webm"),
    );
    assert.ok(mime?.startsWith("video/webm"));
    assert.equal(videoExtensionForMime(mime as string), "webm");
  });

  it("returns null when nothing is supported", () => {
    assert.equal(
      pickVideoMimeType(ROUTE_VIDEO_MIME_CANDIDATES, () => false),
      null,
    );
  });

  it("estimates the pass duration from route length and speed", () => {
    resetStore();
    // No route yet: nothing to record, so the duration is zero.
    assert.equal(getRouteAnimationDurationSeconds(), 0);

    setRouteAnimationRoute(LINE);
    const { totalMeters } = measureLine(LINE);
    setRouteAnimationSettings({ speedMps: 100 });
    assert.ok(Math.abs(getRouteAnimationDurationSeconds() - totalMeters / 100) < 1e-6);
    // Halving the speed doubles the estimated length.
    setRouteAnimationSettings({ speedMps: 50 });
    assert.ok(Math.abs(getRouteAnimationDurationSeconds() - totalMeters / 50) < 1e-6);
    resetStore();
  });
});

describe("camera views", () => {
  const route: LngLat[] = [
    [0, 0],
    [0.1, 0],
  ];
  const elevated = { active: true, verticalScale: 1, offset: 0 };

  type Call = Record<string, unknown>;

  /** A map that records camera calls; its style never loads, so no layers are built. */
  function fakeMap(extra: Record<string, unknown> = {}) {
    const jumps: Call[] = [];
    const lookups: unknown[][] = [];
    const state = { clamped: true, terrainQueries: 0 };
    const map = {
      on: () => {},
      off: () => {},
      isStyleLoaded: () => false,
      getSource: () => undefined,
      getLayer: () => undefined,
      hasImage: () => false,
      getCenter: () => ({ lng: 0.05, lat: 0 }),
      getZoom: () => 15,
      getPitch: () => 60,
      getBearing: () => 0,
      getMaxPitch: () => 85,
      getCenterElevation: () => 0,
      queryTerrainElevation: () => {
        state.terrainQueries += 1;
        return 100;
      },
      getCenterClampedToGround: () => state.clamped,
      setCenterClampedToGround: (value: boolean) => {
        state.clamped = value;
      },
      calculateCameraOptionsFromTo: (...args: unknown[]) => {
        lookups.push(args);
        return { center: args[2], elevation: args[3], zoom: 18, pitch: 85, bearing: 90 };
      },
      jumpTo: (options: Call) => jumps.push(options),
      ...extra,
    };
    return { map, jumps, lookups, state };
  }

  function start(extra?: Record<string, unknown>) {
    const fake = fakeMap(extra);
    resetStore();
    openRouteAnimationPanel({ getMap: () => fake.map } as unknown as GeoLibreAppAPI);
    setRouteAnimationRoute(route, [3000, 3000]);
    setRouteAnimationElevation(elevated);
    setRouteAnimationSettings({ progress: 0.4, followCamera: true });
    return fake;
  }

  /** Run `body` with a controllable clock and animation frames. */
  function withClock(reducedMotion: boolean, body: (advance: (ms: number) => number) => void) {
    const frames: FrameRequestCallback[] = [];
    let now = 1000;
    const realNow = performance.now.bind(performance);
    performance.now = () => now;
    (globalThis as { window?: unknown }).window = {
      requestAnimationFrame: (cb: FrameRequestCallback) => frames.push(cb),
      cancelAnimationFrame: () => {
        frames.length = 0;
      },
      matchMedia: () => ({ matches: reducedMotion }),
    };
    try {
      body((ms) => {
        now += ms;
        const due = frames.splice(0);
        for (const frame of due) frame(now);
        return due.length;
      });
    } finally {
      resetStore();
      performance.now = realNow;
      delete (globalThis as { window?: unknown }).window;
    }
  }

  it("turns the camera through a bend instead of snapping at the vertex", () => {
    const { jumps } = start();
    const bend: LngLat[] = [
      [0, 0],
      [0.01, 0],
      [0.01, 0.01],
    ];
    setRouteAnimationRoute(bend, [3000, 3000, 3000]);
    setRouteAnimationSettings({ progress: 0.5 });
    const bearing = jumps.at(-1)?.bearing as number;
    assert.ok(Math.abs(bearing - 45) < 0.5, `bearing ${bearing} on the corner`);
    resetStore();
  });

  it("moves the marker onto the arc when corners are rounded, also by a project", () => {
    const { jumps, map } = start();
    // The route is resolved for this layer, so the restore below keeps it.
    setRouteAnimationSettings({ layerId: "route", progress: 0.5 });
    const bend: LngLat[] = [
      [0, 0],
      [0.01, 0],
      [0.01, 0.01],
    ];
    setRouteAnimationRoute(bend, [3000, 3000, 3000]);
    const fromCorner = () => {
      const [lng, lat] = jumps.at(-1)?.center as LngLat;
      return Math.hypot(lng - 0.01, lat);
    };
    assert.ok(fromCorner() < 1e-6);
    setRouteAnimationSettings({ cornerDistance: 500 });
    const onArc = fromCorner();
    assert.ok(onArc > 0.001, `${onArc} degrees from the corner`);
    setRouteAnimationSettings({ cornerDistance: 0 });
    assert.ok(fromCorner() < 1e-6);
    const app = { getMap: () => map } as unknown as GeoLibreAppAPI;
    restoreRouteAnimation(app, { ...getRouteAnimationSettings(), cornerDistance: 500, open: true });
    assert.equal(fromCorner(), onArc);
    resetStore();
  });

  it("moves the marker onto the arc of the new body", () => {
    const { jumps } = start();
    const setBody = (ellipsoidId: "earth" | "moon") => {
      const { preferences, setPreferences } = useAppStore.getState();
      setPreferences({ ...preferences, map: { ...preferences.map, ellipsoidId } });
    };
    setRouteAnimationSettings({ progress: 0.5, cornerDistance: 1000 });
    setRouteAnimationRoute([
      [0, 0],
      [0.1, 0],
      [0.1, 0.1],
    ]);
    const fromCorner = () => {
      const [lng, lat] = jumps.at(-1)?.center as LngLat;
      return Math.hypot(lng - 0.1, lat);
    };
    try {
      const onEarth = fromCorner();
      setBody("moon");
      refreshRouteAnimationPath();
      // The same metres are more degrees on a smaller body.
      const ratio = fromCorner() / onEarth;
      assert.ok(Math.abs(ratio - 6371 / 1737.4) < 0.01, `${ratio} times as far`);
    } finally {
      setBody("earth");
      resetStore();
    }
  });

  it("loads settings saved before camera views, and junk, as chase", () => {
    assert.equal(normalizeRouteAnimationSettings({ followCamera: true }).cameraView, "chase");
    assert.equal(normalizeRouteAnimationSettings({ cameraView: "drone" }).cameraView, "chase");
    assert.equal(normalizeRouteAnimationSettings({ cameraView: "orbit" }).cameraView, "orbit");
    assert.equal(normalizeRouteAnimationSettings({ cameraView: "sweep" }).cameraView, "sweep");
    resetStore();
    assert.equal(setRouteAnimationSettings({ cameraView: "left" }), true);
    assert.equal(maplibreRouteAnimationPlugin.getProjectState?.()?.["cameraView" as never], "left");
    resetStore();
  });

  it("keeps a high aircraft centered in the chase view", () => {
    withClock(false, () => {
      const { jumps, state } = start();
      assert.equal(jumps.at(-1)!.elevation, 3000);
      assert.equal(jumps.at(-1)!.pitch, 60);
      assert.equal(state.clamped, false);
    });
  });

  it("leaves the chase camera of a flat route as it was: center clamped, no elevation", () => {
    withClock(false, () => {
      const { jumps, state } = start();
      setRouteAnimationElevation({ active: false, verticalScale: 1, offset: 0 });
      setRouteAnimationSettings({ progress: 0.5 });
      const last = jumps.at(-1)!;
      assert.deepEqual(Object.keys(last).sort(), ["bearing", "center", "pitch", "zoom"]);
      assert.equal(state.clamped, true);
    });
  });

  it("aims at an elevated aircraft, and clamps again when follow is turned off", () => {
    withClock(true, () => {
      const { jumps, state } = start();
      setRouteAnimationSettings({ cameraView: "birdseye" });
      assert.equal(jumps.at(-1)!.pitch, 0);
      assert.equal(jumps.at(-1)!.elevation, 3000);
      assert.equal(state.clamped, false);
      setRouteAnimationSettings({ cameraView: "left" });
      assert.equal(state.clamped, false);
      setRouteAnimationSettings({ followCamera: false });
      assert.equal(state.clamped, true);
      setRouteAnimationSettings({ followCamera: true });
      closeRouteAnimationPanel();
      assert.equal(state.clamped, true);
    });
  });

  it("keeps the center on the ground for a view of a flat route", () => {
    withClock(true, () => {
      const { jumps, state } = start();
      setRouteAnimationElevation({ active: false, verticalScale: 1, offset: 0 });
      const asked = state.terrainQueries;
      setRouteAnimationSettings({ cameraView: "front" });
      assert.equal(state.terrainQueries, asked, "the height is not used, so it is not asked for");
      assert.equal(jumps.at(-1)!.bearing, 270);
      assert.equal(jumps.at(-1)!.elevation, undefined);
      assert.equal(state.clamped, true);
    });
  });

  it("eases into a new view while paused, and stops when follow is turned off", () => {
    withClock(false, (advance) => {
      const { jumps, state } = start();
      setRouteAnimationSettings({ cameraView: "birdseye" });
      assert.equal(jumps.at(-1)!.pitch, 60);
      advance(300);
      assert.equal(jumps.at(-1)!.pitch, 30);
      advance(400);
      assert.equal(jumps.at(-1)!.pitch, 0);
      const settled = jumps.length;
      advance(100);
      assert.equal(jumps.length, settled);

      setRouteAnimationSettings({ cameraView: "right" });
      advance(100);
      setRouteAnimationSettings({ followCamera: false });
      const stopped = jumps.length;
      advance(100);
      // Only the clamp restore may touch the camera, never a view pose.
      assert.equal(jumps.length, stopped);
      assert.equal(state.clamped, true);
    });
  });

  it("starts Sweep behind the aircraft when Follow is turned on during playback", () => {
    withClock(true, (advance) => {
      const { jumps } = start();
      setRouteAnimationSettings({ followCamera: false, cameraView: "sweep", playing: true });
      for (let i = 0; i < 20; i++) advance(250);
      setRouteAnimationSettings({ followCamera: true });
      assert.equal(jumps.at(-1)!.bearing, 90);
      advance(250);
      assert.ok((jumps.at(-1)!.bearing as number) < 90, "and then looks to the left");
    });
  });

  it("moves the camera once per frame while easing during playback", () => {
    withClock(false, (advance) => {
      const { jumps } = start();
      setRouteAnimationSettings({ playing: true });
      advance(20);
      setRouteAnimationSettings({ cameraView: "birdseye" });
      advance(20);
      const before = jumps.length;
      assert.equal(advance(20), 1, "only the playback asks for a frame");
      assert.equal(jumps.length, before + 1);
    });
  });

  it("looks from the aircraft 300 m ahead in pilot view", () => {
    withClock(true, () => {
      const { jumps, lookups, state } = start();
      setRouteAnimationSettings({ cameraView: "pilot" });
      const [from, fromAltitude, to, toAltitude] = lookups.at(-1) as [
        LngLat,
        number,
        LngLat,
        number,
      ];
      assert.equal(fromAltitude, 3002);
      assert.ok(Math.abs(bearingBetween(from, to) - 90) < 1e-3);
      // Looks down at least as far as the pitch limit of the map (85) needs.
      assert.ok(Math.abs(toAltitude - (3002 - 300 * Math.tan((5 * Math.PI) / 180))) < 0.1);
      assert.equal(jumps.at(-1)!.zoom, 18);
      assert.equal(state.clamped, false);
    });
  });

  it("keeps a paused pilot camera on the terrain of a flat route as its tiles load", () => {
    withClock(true, () => {
      const handlers = new Map<string, Set<(e: unknown) => void>>();
      let ground: number | null = null;
      let loading = true;
      let bearing = 0;
      let lng = 0.05;
      const { lookups, jumps } = start({
        getBearing: () => bearing,
        getCenter: () => ({ lng, lat: 0 }),
        on: (type: string, fn: (e: unknown) => void) => {
          handlers.set(type, (handlers.get(type) ?? new Set()).add(fn));
        },
        // The route's own sources are there, so only the terrain can move the camera.
        getSource: () => ({ setData: () => {} }),
        getTerrain: () => ({ source: "dem", exaggeration: 1 }),
        isSourceLoaded: () => !loading,
        // MapLibre answers 0 where the tile has not loaded.
        queryTerrainElevation: () => ground ?? 0,
        terrain: {
          getElevationAndDEMStateForLngLat: () => ({
            elevation: ground ?? 0,
            demState: ground === null ? "loading" : "loaded",
          }),
        },
      });
      const eye = () => lookups.at(-1)![1];
      const demLoaded = () => {
        const event = { sourceId: "dem", isSourceLoaded: true };
        for (const fn of handlers.get("sourcedata") ?? []) fn(event);
      };
      setRouteAnimationElevation({ active: false, verticalScale: 1, offset: 0 });
      const asked = lookups.length;
      setRouteAnimationSettings({ cameraView: "pilot", markerStyle: "arrow" });
      assert.equal(lookups.length, asked, "it chases until a height is known");
      assert.equal(jumps.at(-1)!.zoom, 15);
      ground = 2500;
      demLoaded();
      assert.equal(eye(), 2502);
      // The next place is not loaded yet: stay up here rather than drop to sea level.
      ground = null;
      setRouteAnimationSettings({ progress: 0.7 });
      assert.equal(eye(), 2502);
      ground = 3100;
      demLoaded();
      assert.equal(eye(), 3102, "the tile has loaded");
      const placed = jumps.length;
      demLoaded();
      assert.equal(jumps.length, placed, "nothing moves while the height stays the same");
      bearing = 40;
      ground = 3200;
      demLoaded();
      assert.equal(jumps.length, placed, "a camera the user has turned stays where it is");
      bearing = 0;
      lng = 0.06;
      demLoaded();
      assert.equal(jumps.length, placed, "and so does one the user has dragged");
      // Loading is over and there is no terrain at this place: it is drawn at 0.
      setRouteAnimationSettings({ cameraView: "chase" });
      ground = null;
      loading = false;
      setRouteAnimationSettings({ cameraView: "pilot" });
      assert.equal(eye(), 2);
    });
  });

  it("keeps the pilot looking the same way as the look-ahead passes a turnaround", () => {
    withClock(true, () => {
      const { lookups } = start();
      const there: LngLat[] = [
        [0, 0],
        [0.1, 0],
        [0, 0],
      ];
      setRouteAnimationRoute(there, [3000, 3000, 3000]);
      const { totalMeters } = measureLine(there);
      setRouteAnimationSettings({ cameraView: "pilot", speedMps: 15 });
      // 150 m before the turnaround, the place 300 m further on is this one again.
      for (const before of [160, 150, 140, 60]) {
        setRouteAnimationSettings({ progress: 0.5 - before / totalMeters });
        const [from, , to] = lookups.at(-1) as [LngLat, number, LngLat];
        const bearing = bearingBetween(from, to);
        assert.ok(Math.abs(bearing - 90) < 0.1, `bearing ${bearing} at ${before} m`);
      }
    });
  });

  it("moves the camera out of the aircraft when Follow is turned off in pilot view", () => {
    withClock(true, () => {
      const { jumps, state } = start({ getBearing: () => 40 });
      setRouteAnimationSettings({ cameraView: "pilot" });
      setRouteAnimationSettings({ followCamera: false });
      assert.equal(state.clamped, true);
      const { zoom, pitch, bearing } = jumps.at(-1)!;
      assert.deepEqual({ zoom, pitch, bearing }, { zoom: 15, pitch: 60, bearing: 40 });
      const left = jumps.length;
      setRouteAnimationSettings({ progress: 0.6 });
      assert.equal(jumps.length, left, "the camera is the user's after that");
      setRouteAnimationSettings({ followCamera: true });
      assert.equal(jumps.at(-1)!.zoom, 18, "in the aircraft again");
      closeRouteAnimationPanel();
      assert.equal(jumps.at(-1)!.zoom, 15, "closing the panel moves it out too");
    });
  });

  it("moves the camera out of the aircraft when its route is removed", () => {
    withClock(true, () => {
      const { jumps } = start();
      setRouteAnimationSettings({ cameraView: "pilot" });
      const { center } = jumps.at(-2) ?? {};
      setRouteAnimationRoute([]);
      assert.equal(jumps.at(-1)!.zoom, 15);
      assert.deepEqual(jumps.at(-1)!.center, center, "over the last place of the aircraft");
    });
  });

  it("leaves the camera to a project opened in pilot view", () => {
    for (const open of [false, true]) {
      withClock(true, () => {
        const { map, jumps } = start();
        setRouteAnimationSettings({ cameraView: "pilot" });
        const before = jumps.length;
        const app = { getMap: () => map } as unknown as GeoLibreAppAPI;
        restoreRouteAnimation(app, { open, layerId: "other" });
        // An empty jump only puts the map center back on the ground.
        const moved = jumps.slice(before).filter((jump) => Object.keys(jump).length > 0);
        assert.deepEqual(moved, []);
      });
    }
  });

  it("falls back to chase when the map cannot place a pilot camera", () => {
    withClock(true, () => {
      const { jumps } = start({ calculateCameraOptionsFromTo: undefined });
      setRouteAnimationSettings({ cameraView: "pilot" });
      assert.equal(jumps.at(-1)!.pitch, 60);
      assert.equal(jumps.at(-1)!.zoom, 15);
      assert.equal(jumps.at(-1)!.elevation, 3000);
    });
  });
});

describe("video export presets", () => {
  it("lists the sizes, bitrates and frame rates", () => {
    assert.deepEqual(ROUTE_VIDEO_PRESETS, {
      screen: { bitsPerSecond: 12_000_000 },
      "1080p": { size: { width: 1920, height: 1080 }, bitsPerSecond: 12_000_000 },
      "720p": { size: { width: 1280, height: 720 }, bitsPerSecond: 8_000_000 },
      "480p": { size: { width: 854, height: 480 }, bitsPerSecond: 4_000_000 },
      "360p": { size: { width: 640, height: 360 }, bitsPerSecond: 2_000_000 },
      "180p": { size: { width: 320, height: 180 }, bitsPerSecond: 1_000_000 },
    });
    assert.deepEqual([...ROUTE_VIDEO_FRAME_RATES], [24, 30, 60]);
  });

  it("loads settings saved before the presets as screen size at 30 fps", () => {
    const old = normalizeRouteAnimationSettings({ layerId: "a", speedMps: 90 });
    assert.equal(old.videoPreset, "screen");
    assert.equal(old.videoFps, 30);
    const bad = normalizeRouteAnimationSettings({ videoPreset: "4k", videoFps: 25 });
    assert.equal(bad.videoPreset, "screen");
    assert.equal(bad.videoFps, 30);
  });

  it("saves the chosen preset with the project", () => {
    resetStore();
    assert.equal(setRouteAnimationSettings({ videoPreset: "720p" }), true);
    assert.equal(setRouteAnimationSettings({ videoFps: 60 }), true);
    const state = maplibreRouteAnimationPlugin.getProjectState?.();
    resetStore();
    restoreRouteAnimation(mapLessApp, state);
    assert.equal(getRouteAnimationSettings().videoPreset, "720p");
    assert.equal(getRouteAnimationSettings().videoFps, 60);
    resetStore();
  });
});

describe("recording the route animation", () => {
  /** Run `body` with a fake browser and the engine attached to a fake map. */
  async function withRecorder(
    body: (fake: {
      map: ReturnType<typeof createFakeVideoMap>;
      offscreen: ReturnType<typeof createFakeOffscreenCanvas>;
      recorders: FakeRecorder[];
      fail: { start: boolean };
    }) => Promise<void>,
    extraGlobals: Record<string, unknown> = {},
  ): Promise<void> {
    const map = createFakeVideoMap();
    const offscreen = createFakeOffscreenCanvas();
    const recorders: FakeRecorder[] = [];
    const fail = { start: false };
    const globals = {
      window: {
        requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 1),
        cancelAnimationFrame: (id: NodeJS.Timeout) => clearTimeout(id),
        setTimeout,
        clearTimeout,
        devicePixelRatio: 1,
      },
      devicePixelRatio: 1,
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 1),
      cancelAnimationFrame: (id: NodeJS.Timeout) => clearTimeout(id),
      document: { createElement: () => offscreen.canvas },
      MediaRecorder: createFakeMediaRecorder(recorders, () => fail.start),
      ...extraGlobals,
    };
    const before = Object.keys(globals).map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    resetStore();
    try {
      openRouteAnimationPanel({ getMap: () => map.map } as unknown as GeoLibreAppAPI);
      setRouteAnimationRoute(LINE);
      await body({ map, offscreen, recorders, fail });
    } finally {
      setRouteAnimationRoute([]);
      resetStore();
      for (const [key, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    }
  }

  /** End the pass as soon as the recorder has started playback. */
  const finishPass = () => setTimeout(() => advanceRouteProgress(1), 5);
  const hd = { width: 1920, height: 1080 };

  it("records a preset from an offscreen canvas and restores the pixel ratio", async () => {
    await withRecorder(async ({ map, offscreen, recorders }) => {
      finishPass();
      await recordRouteAnimation({ size: hd, fps: 60 });
      assert.deepEqual(recorders, [
        {
          stream: { ...recorders[0].stream, fps: 60, width: 1920, height: 1080 },
          bitsPerSecond: 12_000_000,
          started: true,
        },
      ]);
      // 800x600 needs 2.4 for a 1920x1080 crop; null drops the override again.
      assert.deepEqual(map.ratios, [2.4, null]);
      assert.equal(map.map.getPixelRatio(), 1);
      // The centred 16:9 part of the 1920x1440 buffer, drawn without stretching.
      assert.deepEqual(offscreen.draws[0], [0, 180, 1920, 1080, 0, 0, 1920, 1080]);
      assert.equal(map.renderListeners.size, 0);
    });
  });

  it("follows a window that is resized mid-recording", async () => {
    await withRecorder(async ({ map, offscreen }) => {
      setTimeout(() => {
        map.canvas.width = 1000;
        map.canvas.height = 2000;
        map.map.redraw();
      }, 3);
      finishPass();
      await recordRouteAnimation({ size: { width: 320, height: 180 } });
      assert.deepEqual(offscreen.draws.at(-1), [0, 718.75, 1000, 562.5, 0, 0, 320, 180]);
    });
  });

  it("restores the pixel ratio when the recording is aborted", async () => {
    await withRecorder(async ({ map }) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 5);
      await recordRouteAnimation({ size: hd, signal: controller.signal });
      assert.equal(map.map.getPixelRatio(), 1);
      assert.equal(map.renderListeners.size, 0);
    });
  });

  it("restores the pixel ratio when the recording throws", async () => {
    await withRecorder(async ({ map, fail }) => {
      fail.start = true;
      await assert.rejects(recordRouteAnimation({ size: hd }), /refused to start/);
      assert.equal(map.map.getPixelRatio(), 1);
      assert.equal(map.renderListeners.size, 0);
    });
  });

  it("puts back a pixel ratio the map had overridden itself", async () => {
    await withRecorder(async ({ map }) => {
      map.map.setPixelRatio(1.5);
      finishPass();
      await recordRouteAnimation({ size: hd });
      assert.equal(map.map.getPixelRatio(), 1.5);
    });
  });

  it("keeps a pixel ratio the app sets while recording", async () => {
    await withRecorder(async ({ map }) => {
      map.map.setPixelRatio(2);
      setTimeout(() => map.map.setPixelRatio(1.5), 3);
      setTimeout(() => advanceRouteProgress(1), 10);
      await recordRouteAnimation({ size: hd });
      assert.equal(map.map.getPixelRatio(), 1.5);
    });
  });

  it("does not put the old playback state into a project opened meanwhile", async () => {
    await withRecorder(async ({ map, recorders }) => {
      setRouteAnimationSettings({ loop: true, progress: 0.5 });
      map.tiles.loaded = false;
      const recording = recordRouteAnimation({ size: hd });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const { projectGeneration } = useAppStore.getState();
      useAppStore.setState({ projectGeneration: projectGeneration + 1 });
      setRouteAnimationSettings({ loop: false, progress: 0.25 });
      await recording;
      assert.equal(recorders[0].started, false);
      assert.equal(getRouteAnimationSettings().progress, 0.25);
      assert.equal(getRouteAnimationSettings().loop, false);
    });
  });

  it("can be stopped while a hidden tab draws no frames", async () => {
    await withRecorder(async ({ map }) => {
      map.tiles.loaded = false;
      window.requestAnimationFrame = () => 0;
      const controller = new AbortController();
      const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
      controller.abort();
      const { blob } = await recording;
      assert.equal(blob.size, 0);
      assert.equal(map.map.getPixelRatio(), 1);
    });
  });

  it("ends the recording when the map is replaced", async () => {
    await withRecorder(async ({ map }) => {
      const next = createFakeVideoMap();
      setTimeout(
        () => reattachRouteAnimation({ getMap: () => next.map } as unknown as GeoLibreAppAPI),
        5,
      );
      const recording = recordRouteAnimation({ size: hd });
      const ended = await Promise.race([
        recording.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
      ]);
      advanceRouteProgress(1);
      await recording;
      assert.equal(ended, true);
      assert.equal(map.renderListeners.size, 0);
    });
  });

  it("starts recording once the tiles at the start of the route are loaded", async () => {
    await withRecorder(async ({ map, recorders }) => {
      map.tiles.loaded = false;
      const recording = recordRouteAnimation({ size: hd });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const early = [recorders[0].started, getRouteAnimationSettings().playing];
      map.tiles.loaded = true;
      await new Promise((resolve) => setTimeout(resolve, 30));
      const late = [recorders[0].started, getRouteAnimationSettings().playing];
      advanceRouteProgress(1);
      await recording;
      assert.deepEqual(early, [false, false]);
      assert.deepEqual(late, [true, true]);
    });
  });

  it("says so when the browser cannot capture a canvas", async () => {
    await withRecorder(async ({ offscreen }) => {
      Object.assign(offscreen.canvas, { captureStream: undefined });
      await assert.rejects(recordRouteAnimation({ size: hd }), RouteVideoUnsupportedError);
    });
  });

  it("can be stopped while it waits for tiles", async () => {
    await withRecorder(async ({ map, recorders }) => {
      map.tiles.loaded = false;
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 5);
      let played = false;
      const unsubscribe = subscribeRouteAnimation(() => {
        played ||= getRouteAnimationSettings().playing;
      });
      const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
      const ended = await Promise.race([
        recording.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
      ]);
      map.tiles.loaded = true;
      const { blob } = await recording;
      unsubscribe();
      assert.equal(ended, true);
      assert.equal(played, false, "the animation never starts");
      // Nothing was recorded, so there is no file to save.
      assert.equal(recorders[0].started, false);
      assert.equal(blob.size, 0);
      assert.equal(map.map.getPixelRatio(), 1);
      assert.equal(getRouteAnimationSettings().playing, false);
    });
  });

  it("ends when the route goes away while it waits for tiles", async () => {
    await withRecorder(async ({ map, recorders }) => {
      map.tiles.loaded = false;
      const controller = new AbortController();
      const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
      setTimeout(() => setRouteAnimationRoute([]), 5);
      const ended = await Promise.race([
        recording.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
      ]);
      controller.abort();
      await recording;
      assert.equal(ended, true);
      assert.equal(recorders[0].started, false);
      assert.equal(map.map.getPixelRatio(), 1);
      assert.equal(getRouteAnimationSettings().playing, false);
    });
  });

  it("replaces the previous frame where the map is transparent", async () => {
    await withRecorder(async ({ offscreen }) => {
      finishPass();
      await recordRouteAnimation();
      assert.equal(offscreen.context.globalCompositeOperation, "copy");
    });
  });

  it("scales frames with high quality smoothing", async () => {
    await withRecorder(async ({ offscreen }) => {
      finishPass();
      await recordRouteAnimation({ size: { width: 320, height: 180 } });
      assert.equal(offscreen.context.imageSmoothingQuality, "high");
    });
  });

  it("records the map at its own size, made even for H.264", async () => {
    await withRecorder(async ({ map, offscreen, recorders }) => {
      map.canvas.width = 801;
      map.canvas.height = 601;
      finishPass();
      await recordRouteAnimation();
      const { stream, bitsPerSecond } = recorders[0];
      assert.deepEqual([stream.width, stream.height], [800, 600]);
      assert.equal(bitsPerSecond, 12_000_000);
      assert.deepEqual(map.ratios, []);
      assert.deepEqual(offscreen.draws[0], [0, 0, 800, 600, 0, 0, 800, 600]);
    });
  });

  it("keeps the size of the video when the map is resized at screen size", async () => {
    await withRecorder(async ({ map, offscreen }) => {
      setTimeout(() => {
        map.canvas.width = 400;
        map.canvas.height = 400;
        map.map.redraw();
      }, 5);
      setTimeout(() => advanceRouteProgress(1), 20);
      await recordRouteAnimation();
      // An encoder cannot change its frame size, so the frame stays 800x600.
      assert.deepEqual([offscreen.canvas.width, offscreen.canvas.height], [800, 600]);
      assert.deepEqual(offscreen.draws.at(-1), [0, 50, 400, 300, 0, 0, 800, 600]);
    });
  });

  it("tells deck.gl about the raised and the restored drawing buffer", async () => {
    await withRecorder(async ({ map }) => {
      const sizes: number[][] = [];
      const device = {
        getDefaultCanvasContext: () => ({
          canvas: map.canvas,
          setDrawingBufferSize: (width: number, height: number) => sizes.push([width, height]),
        }),
      };
      class Overlay {
        constructor(props: { onDeviceInitialized: (device: unknown) => void }) {
          props.onDeviceInitialized(device);
        }
        setProps() {}
      }
      const app = {
        getMap: () => map.map,
        getDeckGL: async () => ({ mapbox: { MapboxOverlay: Overlay } }),
        addMapControl: () => true,
      };
      openRouteAnimationPanel(app as unknown as GeoLibreAppAPI);
      await new Promise((resolve) => setTimeout(resolve, 5));
      finishPass();
      await recordRouteAnimation({ size: hd });
      // deck.gl only watches the CSS size, which a pixel ratio does not change.
      assert.deepEqual(sizes, [
        [1920, 1440],
        [800, 600],
      ]);
    });
  });

  describe("frame by frame", () => {
    /** `withRecorder` in a browser with WebCodecs, for a route of 24 steps at 24 fps. */
    const withEncoder = (
      body: Parameters<typeof withRecorder>[0],
      supported: Parameters<typeof createFakeWebCodecs>[0] = () => true,
      stuck = () => false,
    ) =>
      withRecorder(
        async (fake) => {
          setRouteAnimationRoute(LINE.map(([lng, lat]) => [lng / 1000, lat / 1000]));
          const { speedMps } = getRouteAnimationSettings();
          // A little under a second, so rounding does not decide the last step.
          setRouteAnimationSettings({
            speedMps: speedMps * getRouteAnimationDurationSeconds() * 1.02,
          });
          await body(fake);
        },
        createFakeWebCodecs(supported, stuck),
      );

    /** The time of every frame in a video file, in seconds. */
    const frameTimes = async (blob: Blob): Promise<number[]> =>
      (await readMp4(blob)).frames.map(({ time }) => time);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("puts one frame in the video for every step of the route", async () => {
      await withEncoder(async ({ recorders }) => {
        const seen: number[] = [];
        const { blob, mimeType, extension } = await recordRouteAnimation({
          size: hd,
          fps: 24,
          onProgress: (progress) => seen.push(progress),
        });
        assert.equal(extension, "mp4");
        assert.match(mimeType, /^video\/mp4; codecs="avc1\./);
        assert.equal(blob.type, "video/mp4", "the file itself has the plain type, for sharing");
        const times = await frameTimes(blob);
        assert.equal(times.length, 25);
        times.forEach((time, i) => assert.ok(Math.abs(time - i / 24) < 1e-3));
        assert.equal(seen.includes(1), true, "the last frame is the end of the route");
        assert.equal(recorders.length, 0, "the map is not recorded live as well");
      });
    });

    it("gives playback back to the clock where the user had it", async () => {
      await withEncoder(async ({ map }) => {
        setRouteAnimationSettings({ progress: 0.25, playing: true, loop: true });
        await recordRouteAnimation({ size: hd });
        assert.equal(getRouteAnimationSettings().loop, true);
        assert.equal(map.renderListeners.size, 0);
        const { progress } = getRouteAnimationSettings();
        await wait(50);
        assert.notEqual(getRouteAnimationSettings().progress, progress, "it plays on");
      });
    });

    it("waits for the tiles, the marker and the trail of each frame", async () => {
      await withEncoder(async ({ map }) => {
        for (const late of [map.tiles, map.route] as Record<string, boolean>[]) {
          const [key] = Object.keys(late);
          let stalledAt = -1;
          const unsubscribe = subscribeRouteAnimation(() => {
            const { progress, playing } = getRouteAnimationSettings();
            if (stalledAt < 0 && playing && progress > 0.4) {
              stalledAt = progress;
              late[key] = false;
            }
          });
          const recording = recordRouteAnimation({ size: hd, fps: 24 });
          while (stalledAt < 0) await wait(1);
          await wait(50);
          assert.equal(getRouteAnimationSettings().progress, stalledAt, key);
          late[key] = true;
          assert.equal((await frameTimes((await recording).blob)).length, 25, key);
          unsubscribe();
        }
      });
    });

    it("goes on without tiles or route sources that never load", async () => {
      await withEncoder(async ({ map }) => {
        for (const late of [map.tiles, map.route] as Record<string, boolean>[]) {
          const [key] = Object.keys(late);
          const { now } = Date;
          let clock = now();
          Date.now = () => clock;
          const recording = recordRouteAnimation({ size: hd, fps: 24 });
          try {
            while (getRouteAnimationSettings().progress === 0) await wait(1);
            late[key] = false;
            await wait(20);
            // Only one frame waits: advancing the clock once clears the rest too.
            clock += 3000;
            assert.equal((await frameTimes((await recording).blob)).length, 25, key);
          } finally {
            late[key] = true;
            Date.now = now;
          }
        }
      });
    });

    it("keeps the frames up to where it is stopped", async () => {
      await withEncoder(async () => {
        const controller = new AbortController();
        const unsubscribe = subscribeRouteAnimation(() => {
          if (getRouteAnimationSettings().progress > 0.5) controller.abort();
        });
        const { blob } = await recordRouteAnimation({
          size: hd,
          fps: 24,
          signal: controller.signal,
        });
        unsubscribe();
        assert.equal((await frameTimes(blob)).length, 12);
        assert.equal(getRouteAnimationSettings().progress, 0);
        assert.equal(getRouteAnimationSettings().playing, false);
      });
    });

    it("can be stopped while the encoder is stuck, and then gives up on the file", async () => {
      let stuck = false;
      await withEncoder(
        async () => {
          const { close } = VideoEncoder.prototype;
          let closed = 0;
          VideoEncoder.prototype.close = function () {
            closed++;
            close.call(this);
          };
          const controller = new AbortController();
          const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
          const failed = assert.rejects(recording, /timed out/);
          while (getRouteAnimationSettings().progress <= 0.5) await wait(1);
          stuck = true;
          await wait(20);
          assert.equal(getRouteAnimationSettings().playing, true);
          // The wait for the file is 10 seconds, too long for a test.
          window.setTimeout = ((done: () => void) => setTimeout(done, 1)) as typeof setTimeout;
          controller.abort();
          await wait(20);
          assert.equal(getRouteAnimationSettings().playing, false);
          await failed;
          assert.equal(closed, 1, "the timed-out encoder is closed");
        },
        undefined,
        () => stuck,
      );
    });

    it("closes the encoder and falls back to live recording when configure throws", async () => {
      await withEncoder(async ({ recorders }) => {
        const { close } = VideoEncoder.prototype;
        const { warn } = console;
        let closed = 0;
        VideoEncoder.prototype.close = function () {
          closed++;
          close.call(this);
        };
        VideoEncoder.prototype.configure = function () {
          throw new Error("bad config");
        };
        console.warn = () => {};
        try {
          finishPass();
          await recordRouteAnimation({ size: hd });
        } finally {
          console.warn = warn;
        }
        assert.equal(closed, 1, "the failed encoder is closed");
        assert.equal(recorders[0]?.started, true, "falls back to live recording");
      });
    });

    it("leaves out the frame after the route or the map is gone", async () => {
      const next = createFakeVideoMap();
      const app = { getMap: () => next.map } as unknown as GeoLibreAppAPI;
      for (const lose of [() => setRouteAnimationRoute([]), () => reattachRouteAnimation(app)]) {
        await withEncoder(async ({ map }) => {
          let lost = false;
          const unsubscribe = subscribeRouteAnimation(() => {
            if (lost || getRouteAnimationSettings().progress <= 0.5) return;
            lost = true;
            lose();
          });
          const { blob } = await recordRouteAnimation({ size: hd, fps: 24 });
          unsubscribe();
          assert.equal((await frameTimes(blob)).length, 12);
          assert.equal(map.renderListeners.size, 0);
        });
      }
    });

    it("ends when it is stopped or the map is gone before the last frame is drawn", async () => {
      const next = createFakeVideoMap();
      const app = { getMap: () => next.map } as unknown as GeoLibreAppAPI;
      for (const by of ["Stop", "the map"]) {
        await withEncoder(async ({ map }) => {
          const controller = new AbortController();
          const end = () => (by === "Stop" ? controller.abort() : reattachRouteAnimation(app));
          const unsubscribe = subscribeRouteAnimation(() => {
            if (getRouteAnimationSettings().progress < 1) return;
            unsubscribe();
            map.map.redraw = () => undefined;
            setTimeout(end, 20);
          });
          const recording = recordRouteAnimation({
            size: hd,
            fps: 24,
            signal: controller.signal,
          });
          const ended = await Promise.race([recording, wait(1000).then(() => null)]);
          assert.ok(ended, `it is ended by ${by}`);
          assert.equal((await frameTimes(ended.blob)).length, 24);
        });
      }
    });

    it("leaves out the last frame when the route or the project is gone before it", async () => {
      const newProject = () =>
        useAppStore.setState(({ projectGeneration }) => ({
          projectGeneration: projectGeneration + 1,
        }));
      for (const lose of [() => setRouteAnimationRoute([]), newProject]) {
        await withEncoder(async () => {
          const unsubscribe = subscribeRouteAnimation(() => {
            if (getRouteAnimationSettings().progress < 1) return;
            unsubscribe();
            lose();
          });
          const { blob } = await recordRouteAnimation({ size: hd, fps: 24 });
          assert.equal((await frameTimes(blob)).length, 24);
        });
      }
    });

    it("leaves the playback alone when it is stopped while the encoder loads", async () => {
      await withEncoder(async () => {
        setRouteAnimationSettings({ progress: 0.2 });
        const controller = new AbortController();
        const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
        setRouteAnimationSettings({ progress: 0.6 });
        controller.abort();
        await recording;
        assert.equal(getRouteAnimationSettings().progress, 0.6);
      });
    });

    it("can be stopped while the encoder is slow to load", async () => {
      await withEncoder(async ({ recorders }) => {
        Object.assign(VideoEncoder, { isConfigSupported: () => new Promise(() => {}) });
        const controller = new AbortController();
        const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
        await wait(20);
        controller.abort();
        const ended = await Promise.race([recording, wait(1000).then(() => null)]);
        assert.ok(ended, "Stop does not wait for the encoder");
        assert.equal(ended.blob.size, 0);
        assert.equal(recorders.length, 0);
      });
    });

    it("saves nothing when it is stopped before the first frame", async () => {
      await withEncoder(async ({ recorders }) => {
        const controller = new AbortController();
        const recording = recordRouteAnimation({ size: hd, signal: controller.signal });
        controller.abort();
        assert.equal((await recording).blob.size, 0);
        assert.equal(recorders.length, 0);
      });
    });

    it("records the map live when the browser cannot encode the size", async () => {
      await withEncoder(
        async ({ recorders }) => {
          finishPass();
          await recordRouteAnimation({ size: hd });
          assert.equal(recorders[0].started, true);
        },
        () => false,
      );
    });

    it("writes an MP4 file also where a live recording would be WebM", async () => {
      await withEncoder(async () => {
        Object.assign(MediaRecorder, {
          isTypeSupported: (type: string) => type.startsWith("video/webm"),
        });
        const { blob, extension } = await recordRouteAnimation({ size: hd, fps: 24 });
        assert.equal(extension, "mp4");
        assert.equal(blob.type, "video/mp4");
        assert.equal((await frameTimes(blob)).length, 25);
      });
    });

    it("gives up when the encoder fails", async () => {
      await withEncoder(async () => {
        const { encode } = VideoEncoder.prototype;
        let frames = 0;
        VideoEncoder.prototype.encode = function (...args) {
          if (++frames > 5) throw new Error("the encoder is gone");
          encode.apply(this, args);
        };
        await assert.rejects(recordRouteAnimation({ size: hd }), /the encoder is gone/);
        assert.equal(getRouteAnimationSettings().playing, false);
      });
    });

    it("records the map live when the browser cannot encode the frame rate", async () => {
      await withEncoder(
        async ({ recorders }) => {
          finishPass();
          await recordRouteAnimation({ size: hd, fps: 60 });
          assert.equal(recorders[0]?.started, true);
        },
        ({ framerate }) => framerate !== 60,
      );
    });

    it("names the codec in the file, also when it is not the first choice", async () => {
      await withEncoder(
        async () => {
          const { blob, mimeType } = await recordRouteAnimation({ size: hd });
          assert.match(mimeType, /^video\/mp4; codecs="vp09\./);
          const { entry } = await readMp4(blob);
          assert.ok(Buffer.from(entry).toString("latin1").includes("vpcC\x01\0\0\0\0"));
        },
        ({ codec }) => codec.startsWith("vp09"),
      );
    });
  });
});

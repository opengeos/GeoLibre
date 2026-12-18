import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Map as MapLibreMap } from "maplibre-gl";
import {
  cameraAltitudeFromProjectedCamera,
  installMapTransformCompat,
  projectedCameraTerrainOffset,
} from "../packages/map/src/map-transform-compat";
import { MapController } from "../packages/map/src/map-controller";
// The installed engine's own camera math, to hold the altitude mirror to it.
import { createCameraContext } from "../node_modules/maplibre-gl/src/camera/camera_context.ts";
import { getCameraMath } from "../node_modules/maplibre-gl/src/camera/camera_math_factory.ts";
import {
  resize,
  setCenter,
  setPitch,
  setZoom,
} from "../node_modules/maplibre-gl/src/camera/camera_updates.ts";
import { createCameraViewState } from "../node_modules/maplibre-gl/src/store/camera_view_state.ts";
import { projectCamera } from "../node_modules/maplibre-gl/src/camera/project_camera.ts";
import { LngLat } from "../node_modules/maplibre-gl/src/geo/lng_lat.ts";

/**
 * MapLibre v6 moved the transform to `map._camera.transform` (and 6.19 replaced
 * it with a derived `projectedCamera`), but deck.gl still reads `map.transform`
 * on every render. The shim re-exposes it. These assert the two things that would fail silently: a
 * map with no `_camera` must not throw, and the `_nearZ`/`_farZ` aliases must
 * resolve to v6's public `nearZ`/`farZ` so deck.gl keeps its depth precision.
 */
describe("installMapTransformCompat", () => {
  it("exposes the camera transform as map.transform", () => {
    installMapTransformCompat();

    const transform = {
      height: 720,
      width: 1280,
      elevation: 12,
      nearZ: 3,
      farZ: 4000,
    };
    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      transform?: typeof transform;
    };
    map._camera = { transform };

    assert.equal(map.transform, transform);
    assert.equal(map.transform?.height, 720);
    assert.equal(map.transform?.elevation, 12);
  });

  it("aliases the v5 _nearZ/_farZ spellings onto the v6 transform", () => {
    installMapTransformCompat();

    const transform: Record<string, unknown> = {
      height: 720,
      nearZ: 3,
      farZ: 4000,
    };
    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      transform?: Record<string, unknown>;
    };
    map._camera = { transform };

    assert.equal(map.transform?._nearZ, 3);
    assert.equal(map.transform?._farZ, 4000);

    // Live getters, not a one-time copy: deck.gl reads them every frame.
    transform.nearZ = 7;
    assert.equal(map.transform?._nearZ, 7);
  });

  it("leaves a transform that already spells them itself alone", () => {
    installMapTransformCompat();

    const transform = { height: 720, _nearZ: 1, nearZ: 99 };
    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      transform?: typeof transform;
    };
    map._camera = { transform };

    assert.equal(map.transform?._nearZ, 1);
  });

  it("returns undefined rather than throwing when there is no camera yet", () => {
    installMapTransformCompat();

    const map = Object.create(MapLibreMap.prototype) as { transform?: unknown };
    assert.equal(map.transform, undefined);
  });

  it("reads a 6.19 camera's live projectedCamera when it has no transform", () => {
    installMapTransformCompat();

    let projectedCamera: Record<string, number> = {
      height: 720,
      elevation: 12,
      nearZ: 3,
      farZ: 4000,
    };
    const camera = {
      get projectedCamera() {
        return projectedCamera;
      },
    };
    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      transform?: Record<string, unknown>;
    };
    map._camera = camera;

    const transform = map.transform!;
    assert.equal(transform.height, 720);
    assert.equal(transform.elevation, 12);
    assert.equal(transform._nearZ, 3);
    assert.equal(transform._farZ, 4000);
    assert.equal(typeof transform.elevation, "number");
    assert.ok("height" in transform);

    // deck.gl reads it every frame: the next frame's camera, not a copy.
    projectedCamera = { height: 480, elevation: 0, nearZ: 5, farZ: 900 };
    assert.equal(map.transform, transform, "one view per camera");
    assert.equal(transform.height, 480);
    assert.equal(transform._nearZ, 5);
  });

  it("exposes map.transform on map.painter for plugins reading painter.transform", () => {
    installMapTransformCompat();

    let projectedCamera: Record<string, unknown> = {
      fov: 36.87,
      width: 1280,
      height: 720,
      pitch: 45,
      bearing: 10,
      farZ: 4000,
      cameraToCenterDistance: 1000,
      scale: 64,
      worldSize: 32768,
    };
    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      painter?: Record<string, unknown> | null;
      transform?: Record<string, unknown>;
    };
    map._camera = {
      get projectedCamera() {
        return projectedCamera;
      },
    };
    const painter: Record<string, unknown> = {};
    map.painter = painter;

    assert.equal(map.painter, painter);
    assert.equal(map.painter.transform, map.transform);
    assert.equal((map.painter.transform as Record<string, unknown>).fov, 36.87);
    assert.equal((map.painter.transform as Record<string, unknown>).width, 1280);

    // Live getter tracks camera updates and survives painter replacement (e.g. context restore).
    projectedCamera = { ...projectedCamera, fov: 50, width: 800 };
    assert.equal((map.painter.transform as Record<string, unknown>).fov, 50);

    const restoredPainter: Record<string, unknown> = {};
    map.painter = restoredPainter;
    assert.equal(map.painter, restoredPainter);
    assert.equal((map.painter.transform as Record<string, unknown>).width, 800);

    map.painter = null;
    assert.equal(map.painter, null);
  });

  it("leaves a painter that already exposes transform untouched", () => {
    installMapTransformCompat();

    const nativeTransform = { fov: 42 };
    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      painter?: { transform: unknown };
    };
    map._camera = { transform: { fov: 99 } };
    map.painter = { transform: nativeTransform };

    assert.equal(map.painter.transform, nativeTransform);
  });

  it("keeps painter instances isolated across separate map instances", () => {
    installMapTransformCompat();

    const mapA = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      painter?: { transform?: { fov?: number } };
    };
    const mapB = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      painter?: { transform?: { fov?: number } };
    };
    mapA._camera = { transform: { fov: 30 } };
    mapB._camera = { transform: { fov: 60 } };
    mapA.painter = {};
    mapB.painter = {};

    assert.equal(mapA.painter.transform?.fov, 30);
    assert.equal(mapB.painter.transform?.fov, 60);
  });

  it("allows strict-mode writes to painter.transform by replacing the getter", () => {
    installMapTransformCompat();

    const map = Object.create(MapLibreMap.prototype) as {
      _camera?: unknown;
      painter?: { transform?: unknown };
    };
    map._camera = { transform: { fov: 36 } };
    map.painter = {};
    assert.equal((map.painter.transform as { fov: number }).fov, 36);

    const custom = { fov: 75 };
    map.painter.transform = custom;
    assert.equal(map.painter.transform, custom);
  });

  it("is idempotent and reports that it did nothing the second time", () => {
    installMapTransformCompat();
    assert.equal(installMapTransformCompat(), false, "Map#transform should already be defined");
  });
});

describe("cameraAltitudeFromProjectedCamera", () => {
  const mercator = {
    projection: "mercator",
    pitchInRadians: Math.PI / 3,
    cameraToCenterDistance: 1000,
    pixelsPerMeter: 0.5,
    elevation: 100,
  };

  it("lifts the center elevation by the camera distance on Mercator", () => {
    // cos(60°) * 1000 px / 0.5 px/m + 100 m
    assert.ok(Math.abs(cameraAltitudeFromProjectedCamera(mercator)! - 1100) < 1e-9);
  });

  it("measures from the unit sphere in the vertical perspective", () => {
    const altitude = cameraAltitudeFromProjectedCamera({
      projection: "vertical-perspective",
      cameraPosition: [0, 0, 1.5],
    });
    assert.ok(Math.abs(altitude! - 0.5 * 6371008.8) < 1e-6);
  });

  it("uses whichever camera a globe draws with", () => {
    const verticalPerspective = {
      projection: "vertical-perspective",
      cameraPosition: [2, 0, 0],
    };
    const globe = { projection: "globe", mercator, verticalPerspective };
    assert.ok(
      Math.abs(cameraAltitudeFromProjectedCamera({ ...globe, globeness: 0 })! - 1100) < 1e-9,
    );
    assert.ok(
      Math.abs(cameraAltitudeFromProjectedCamera({ ...globe, globeness: 1 })! - 6371008.8) < 1e-6,
    );
  });

  it("matches the installed MapLibre's own camera altitude", () => {
    for (const [projection, transition, zoom, pitch] of [
      ["mercator", 0, 12, 50],
      ["globe", 1, 2, 30],
      ["globe", 0, 14, 60],
      ["globe", 0.5, 4, 20],
    ] as const) {
      const context = createCameraContext({
        projection,
        projectionTransition: transition,
      });
      let view = resize(createCameraViewState(), context, 1000, 600);
      view = setCenter(view, context, new LngLat(10, 45));
      view = setZoom(view, context, zoom);
      view = setPitch(view, pitch);
      const camera = projectCamera(view, context);
      const expected = getCameraMath(camera).getCameraAltitude(camera);
      const actual = cameraAltitudeFromProjectedCamera(camera as never);
      assert.ok(actual !== null, `${projection} z${zoom}: no altitude`);
      assert.ok(
        Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(expected)),
        `${projection} z${zoom}: ${actual} vs MapLibre's ${expected}`,
      );
    }
  });

  it("returns null for a shape it cannot read", () => {
    assert.equal(cameraAltitudeFromProjectedCamera(undefined), null);
    assert.equal(cameraAltitudeFromProjectedCamera({ projection: "mercator" }), null);
    assert.equal(cameraAltitudeFromProjectedCamera({ projection: "something-new" }), null);
  });
});

describe("projectedCameraTerrainOffset and MapController.readTerrainElevation", () => {
  it("selects Mercator elevation at zero globeness and vertical-perspective at nonzero globeness", () => {
    const mercator = { projection: "mercator", elevation: 1200 };
    const verticalPerspective = { projection: "vertical-perspective", cameraPosition: [0, 0, 2] };
    assert.deepEqual(projectedCameraTerrainOffset(mercator), {
      mode: "mercator",
      elevation: 1200,
    });
    assert.deepEqual(
      projectedCameraTerrainOffset({
        projection: "globe",
        globeness: 0,
        mercator,
        verticalPerspective,
      }),
      { mode: "mercator", elevation: 1200 },
    );
    assert.deepEqual(
      projectedCameraTerrainOffset({
        projection: "globe",
        globeness: 1,
        mercator,
        verticalPerspective,
      }),
      { mode: "vertical-perspective" },
    );
  });

  it("reads Mercator terrain offset, zero when flat or vertical-perspective, and null when unreadable", () => {
    const controller = new MapController();
    assert.equal(controller.readTerrainElevation(), null);

    let terrainOn = true;
    let queryResult: number | null = 850;
    let projectedCamera: Record<string, unknown> = {
      projection: "globe",
      globeness: 0,
      mercator: { projection: "mercator", elevation: 1000 },
      verticalPerspective: { projection: "vertical-perspective", cameraPosition: [0, 0, 2] },
    };
    const fakeMap = {
      _camera: {
        get projectedCamera() {
          return projectedCamera;
        },
      },
      getProjection: () => ({ type: "globe" }),
      getTerrain: () => (terrainOn ? { source: "dem" } : null),
      getCenter: () => ({ lng: 7.4, lat: 46.9 }),
      queryTerrainElevation: () => queryResult,
    };
    (controller as unknown as { map: unknown }).map = fakeMap;

    // Globe style at globeness 0 renders Mercator and returns its elevation.
    assert.equal(controller.readTerrainElevation(), 1000);
    // Explicit target query uses queryTerrainElevation when terrain is enabled.
    assert.equal(controller.readTerrainElevation([8.5, 47.3]), 850);
    // Missing sample while terrain is enabled returns null (distinguished from 0).
    queryResult = null;
    assert.equal(controller.readTerrainElevation([8.5, 47.3]), null);
    // Terrain disabled returns known 0.
    terrainOn = false;
    assert.equal(controller.readTerrainElevation([8.5, 47.3]), 0);
    // Re-enable terrain with a nonzero sample so vertical-perspective returns 0
    // due to projection mode rather than disabled terrain.
    terrainOn = true;
    queryResult = 850;
    projectedCamera = {
      projection: "globe",
      globeness: 1,
      mercator: { projection: "mercator", elevation: 1000 },
      verticalPerspective: { projection: "vertical-perspective", cameraPosition: [0, 0, 2] },
    };
    assert.equal(controller.readTerrainElevation(), 0);
    assert.equal(controller.readTerrainElevation([8.5, 47.3]), 0);
  });
});

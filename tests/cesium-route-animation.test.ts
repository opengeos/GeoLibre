import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, mock } from "node:test";
import { type MapViewState, useAppStore } from "@geolibre/core";
import type { CesiumSceneHandle } from "@geolibre/map";
import {
  CesiumRouteAnimationEngine,
  defaultProbeModel,
  routeArrowIconUri,
  routeDotIconUri,
} from "../packages/plugins/src/plugins/cesium-route-animation";
import {
  DEFAULT_ROUTE_ANIMATION_SETTINGS,
  closeRouteAnimationPanel,
  getRouteAnimationSettings,
  maplibreRouteAnimationPlugin,
  openRouteAnimationPanel,
  reattachRouteAnimation,
  restoreRouteAnimation,
  setRouteAnimationElevation,
  setRouteAnimationProgress,
  setRouteAnimationRoute,
  setRouteAnimationSettings,
  type RouteAnimationSettings,
  type RouteElevationConfig,
} from "../packages/plugins/src/plugins/maplibre-route-animation";
import {
  getAircraftGltfUri,
  getAircraftHeightUnits,
} from "../packages/plugins/src/plugins/route-aircraft-meshes";
import { trackCameraPose } from "../packages/map/src/cesium-camera";
import { ROUTE_CAMERA_VIEWS } from "../packages/plugins/src/plugins/route-camera";
import {
  aircraftDrawScale,
  aircraftGroundLiftMeters,
} from "../packages/plugins/src/plugins/route-animation-model";
import {
  forgetAircraftModels,
  registerAircraftModel,
} from "../packages/plugins/src/plugins/route-aircraft-models";
import type { LngLat } from "../packages/plugins/src/plugins/route-animation-geometry";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

interface MockCartesian3 {
  lng: number;
  lat: number;
  height: number;
}

class MockCallbackProperty<T> {
  readonly isConstant: boolean;
  private readonly fn: () => T;
  constructor(fn: () => T, isConstant: boolean) {
    this.fn = fn;
    this.isConstant = isConstant;
  }
  getValue(): T {
    return this.fn();
  }
}

class MockConstantProperty<T> {
  readonly value: T;
  constructor(value: T) {
    this.value = value;
  }
  getValue(): T {
    return this.value;
  }
}

class MockColorMaterialProperty {
  readonly color: unknown;
  constructor(color: unknown) {
    this.color = color;
  }
}

interface MockEntity {
  id?: string;
  show?: boolean;
  position?: unknown;
  orientation?: unknown;
  polyline?: Record<string, unknown>;
  billboard?: Record<string, unknown>;
  model?: Record<string, unknown>;
}

interface MockHeadingPitchRoll {
  heading: number;
  pitch: number;
  roll: number;
}

class MockCustomDataSource {
  readonly name: string;
  readonly entityList: MockEntity[] = [];
  readonly entities: {
    add: (spec: MockEntity) => MockEntity;
    readonly values: MockEntity[];
  };
  constructor(name: string) {
    this.name = name;
    this.entities = {
      add: (spec: MockEntity): MockEntity => {
        const entity: MockEntity = { ...spec };
        this.entityList.push(entity);
        return entity;
      },
      values: this.entityList,
    };
  }
}

function unwrap<T>(prop: unknown): T {
  if (
    prop &&
    typeof prop === "object" &&
    "getValue" in prop &&
    typeof prop.getValue === "function"
  ) {
    return (prop as { getValue: () => T }).getValue();
  }
  return prop as T;
}

function createMockGlobe(
  initialHeading = 0,
  options: { deferDataSourceAdd?: boolean; zoom?: number } = {},
) {
  let currentZoom = options.zoom ?? 5;
  const addedDataSources: MockCustomDataSource[] = [];
  const removedDataSources: { ds: MockCustomDataSource; destroy: boolean }[] = [];
  const pendingAdds: Array<() => void> = [];
  const cameraViews: MapViewState[] = [];
  /** Whether each of those views was to stay on the terrain as it loads. */
  const keptOnTerrain: boolean[] = [];
  let cameraReleases = 0;
  let renderCalls = 0;
  let destroyed = false;

  const canvas = { width: 800, height: 600 } as unknown as HTMLCanvasElement;
  const camera = {
    heading: initialHeading,
    positionCartographic: { longitude: 0, latitude: 0, height: 0 },
    direction: { x: 0, y: 1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
  };
  const viewer = {
    isDestroyed: () => destroyed,
    dataSources: {
      add: (ds: MockCustomDataSource) => {
        if (options.deferDataSourceAdd) {
          return new Promise<MockCustomDataSource>((resolve) => {
            pendingAdds.push(() => {
              addedDataSources.push(ds);
              resolve(ds);
            });
          });
        }
        addedDataSources.push(ds);
        return Promise.resolve(ds);
      },
      remove: (ds: MockCustomDataSource, destroy = false) => {
        removedDataSources.push({ ds, destroy });
        const idx = addedDataSources.indexOf(ds);
        if (idx >= 0) addedDataSources.splice(idx, 1);
        return true;
      },
    },
    camera,
    canvas,
  };

  const Cesium = {
    CustomDataSource: MockCustomDataSource,
    CallbackProperty: MockCallbackProperty,
    ConstantProperty: MockConstantProperty,
    ColorMaterialProperty: MockColorMaterialProperty,
    Color: {
      fromCssColorString: (css: string) => ({
        css,
        alpha: 1,
        withAlpha(a: number) {
          return { css, alpha: a };
        },
      }),
    },
    Cartesian3: {
      fromDegrees: (lng: number, lat: number, height = 0): MockCartesian3 => ({
        lng,
        lat,
        height,
      }),
      fromDegreesArray: (coords: number[]): MockCartesian3[] => {
        const out: MockCartesian3[] = [];
        for (let i = 0; i < coords.length; i += 2) {
          out.push({ lng: coords[i], lat: coords[i + 1], height: 0 });
        }
        return out;
      },
      fromDegreesArrayHeights: (coords: number[]): MockCartesian3[] => {
        const out: MockCartesian3[] = [];
        for (let i = 0; i < coords.length; i += 3) {
          out.push({
            lng: coords[i],
            lat: coords[i + 1],
            height: coords[i + 2],
          });
        }
        return out;
      },
    },
    ColorBlendMode: { HIGHLIGHT: 0, REPLACE: 1, MIX: 2 },
    ModelAnimationLoop: { NONE: 0, REPEAT: 1, MIRRORED_REPEAT: 2 },
    HeightReference: {
      NONE: 0,
      CLAMP_TO_GROUND: 1,
      RELATIVE_TO_GROUND: 2,
    },
    HorizontalOrigin: { CENTER: 0 },
    VerticalOrigin: { CENTER: 0 },
    HeadingPitchRoll: class implements MockHeadingPitchRoll {
      constructor(
        public heading = 0,
        public pitch = 0,
        public roll = 0,
      ) {}
    },
    Transforms: {
      headingPitchRollQuaternion: (position: MockCartesian3, hpr: MockHeadingPitchRoll) => ({
        position,
        hpr: { heading: hpr.heading, pitch: hpr.pitch, roll: hpr.roll },
      }),
    },
    Quaternion: {
      fromAxisAngle: (axis: unknown, angle: number) => ({ axis, angle }),
      multiply: (left: unknown, right: unknown) => ({ left, right }),
    },
  };
  Object.assign(Cesium.Cartesian3, { UNIT_Z: { x: 0, y: 0, z: 1 } });

  const makeHandle = (): CesiumSceneHandle =>
    ({
      Cesium,
      viewer,
      scene: {},
      camera,
      clock: {},
      canvas,
      primary: true,
      requestRender: () => {
        renderCalls += 1;
      },
      registerMovingPointLayer: () => () => {},
      readView: () => ({
        center: [0, 0],
        zoom: currentZoom,
        pitch: 0,
        bearing: (camera.heading * 180) / Math.PI,
      }),
      setCameraView: (view: MapViewState, options?: { keepOnTerrain?: boolean }) => {
        cameraViews.push(view);
        keptOnTerrain.push(options?.keepOnTerrain === true);
      },
      releaseCameraView: () => {
        cameraReleases += 1;
      },
      trackCamera: () => trackCameraPose(camera as never),
    }) as unknown as CesiumSceneHandle;

  return {
    handle: makeHandle(),
    makeHandle,
    viewer,
    camera,
    canvas,
    addedDataSources,
    removedDataSources,
    pendingAdds,
    cameraViews,
    keptOnTerrain,
    get cameraReleases() {
      return cameraReleases;
    },
    get renderCalls() {
      return renderCalls;
    },
    setDestroyed(value: boolean) {
      destroyed = value;
    },
    setZoom(value: number) {
      currentZoom = value;
    },
  };
}

const FLAT: RouteElevationConfig = {
  active: false,
  verticalScale: 1,
  offset: 0,
};
const ELEVATED: RouteElevationConfig = {
  active: true,
  verticalScale: 2,
  offset: 50,
};

// Two legs near the equator: due east, then due north.
const ROUTE: LngLat[] = [
  [0, 0],
  [1, 0],
  [1, 1],
];
const ELEVATIONS = [0, 100, 250];

describe("CesiumRouteAnimationEngine", () => {
  it("renders a 2D clamped trail and rotating billboard marker without entity churn", () => {
    const mock = createMockGlobe(0);
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      showTrail: true,
      markerStyle: "arrow",
      color: "#ef4444",
    };

    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);

    assert.equal(mock.addedDataSources.length, 1);
    const ds = mock.addedDataSources[0];
    assert.equal(ds.name, "geolibre-route-animation");
    assert.equal(ds.entityList.length, 2);

    const trail = ds.entityList[0];
    const marker = ds.entityList[1];
    assert.ok(trail.polyline?.positions instanceof MockCallbackProperty);
    assert.equal((trail.polyline?.positions as MockCallbackProperty<unknown>).isConstant, false);
    assert.equal(unwrap<boolean>(trail.polyline?.clampToGround), true);
    assert.equal(trail.show, true);

    const initialTrail = unwrap<MockCartesian3[]>(trail.polyline?.positions);
    assert.equal(initialTrail.length, 2);
    assert.deepEqual(initialTrail[0], { lng: 0, lat: 0, height: 0 });
    assert.ok(Math.abs(initialTrail[1].lng - 0.5) < 0.01);
    assert.equal(initialTrail[1].height, 0);

    assert.ok(marker.position instanceof MockCallbackProperty);
    assert.ok(marker.billboard?.rotation instanceof MockCallbackProperty);
    assert.equal(marker.show, true);
    assert.equal(marker.billboard?.disableDepthTestDistance, Number.POSITIVE_INFINITY);
    assert.equal(unwrap(marker.billboard?.heightReference), 1 /* CLAMP_TO_GROUND */);
    assert.equal(unwrap(marker.billboard?.image), routeArrowIconUri("#ef4444"));

    // Travelling due east (bearing 90°) with north-up camera (heading 0) -> -pi/2 CCW.
    const rotEast = unwrap<number>(marker.billboard?.rotation);
    assert.ok(Math.abs(rotEast - -Math.PI / 2) < 1e-3, `expected -pi/2, got ${rotEast}`);

    // Rotating the camera to look east (heading = pi/2) points the arrow straight up (0).
    mock.camera.heading = Math.PI / 2;
    assert.ok(Math.abs(unwrap<number>(marker.billboard?.rotation)) < 1e-3);

    const rendersBefore = mock.renderCalls;
    // Advance into the second (northbound) leg; zero new entities created.
    engine.applyProgress(0.75);
    assert.equal(ds.entityList.length, 2);
    assert.equal(mock.renderCalls, rendersBefore + 1);

    const posNorth = unwrap<MockCartesian3>(marker.position);
    assert.ok(Math.abs(posNorth.lng - 1) < 1e-6);
    assert.ok(Math.abs(posNorth.lat - 0.5) < 0.01);
    assert.equal(posNorth.height, 0);

    const trailNorth = unwrap<MockCartesian3[]>(trail.polyline?.positions);
    assert.equal(trailNorth.length, 3);

    engine.destroy();
  });

  it("lifts trail and marker with z * verticalScale + offset in 3D Z-elevation mode", () => {
    const mock = createMockGlobe(0);
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      showTrail: true,
      markerStyle: "point",
    };

    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      settings,
      ROUTE,
      ELEVATIONS,
      ELEVATED,
    );
    const ds = mock.addedDataSources[0];
    const [trail, marker] = ds.entityList;

    assert.equal(unwrap<boolean>(trail.polyline?.clampToGround), false);
    assert.equal(unwrap(marker.billboard?.heightReference), 0 /* NONE */);
    assert.equal(unwrap(marker.billboard?.image), routeDotIconUri(settings.color));
    // Point style never rotates.
    assert.equal(unwrap<number>(marker.billboard?.rotation), 0);

    // At ~halfway along the first leg (z interpolates 0 -> 100 m ≈ 50 m):
    // lifted altitude = 50 * 2 + 50 = 150 m.
    const pos = unwrap<MockCartesian3>(marker.position);
    assert.ok(Math.abs(pos.height - 150) < 1, `expected height ~150 m, got ${pos.height}`);

    const trailPts = unwrap<MockCartesian3[]>(trail.polyline?.positions);
    assert.equal(trailPts.length, 2);
    assert.equal(trailPts[0].height, 50); // 0 * 2 + 50
    assert.ok(Math.abs(trailPts[1].height - 150) < 1);

    // Switching back to 2D flat updates clampToGround and heightReference in place.
    engine.applyElevation(FLAT);
    assert.equal(unwrap<boolean>(trail.polyline?.clampToGround), true);
    assert.equal(unwrap(marker.billboard?.heightReference), 1 /* CLAMP_TO_GROUND */);
    assert.equal(unwrap<MockCartesian3>(marker.position).height, 0);

    engine.destroy();
  });

  it("drives follow camera via globe.setCameraView without spamming when disabled", () => {
    const mock = createMockGlobe(Math.PI / 4); // camera heading 45°
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      followCamera: false,
      followZoom: 15,
      followPitch: 60,
      followRotate: true,
    };
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    assert.equal(mock.cameraViews.length, 0);

    // Enable chase-cam follow with rotation: bearing follows eastbound route (~90°).
    engine.updateSettings({
      ...settings,
      followCamera: true,
      followRotate: true,
    });
    assert.equal(mock.cameraViews.length, 1);
    assert.equal(mock.cameraViews[0].zoom, 15);
    assert.equal(mock.cameraViews[0].pitch, 60);
    assert.ok(Math.abs(mock.cameraViews[0].bearing - 90) < 1e-2);

    // Disable followRotate: keeps the globe camera's current heading (45°).
    engine.updateSettings({
      ...settings,
      followCamera: true,
      followRotate: false,
    });
    assert.equal(mock.cameraViews.length, 2);
    assert.ok(Math.abs(mock.cameraViews[1].bearing - 45) < 1e-6);

    engine.destroy();
  });

  it("raises the resolution scale while frames are captured and restores it", () => {
    const mock = createMockGlobe(0);
    const listeners = new Set<() => void>();
    Object.assign(mock.canvas, {
      clientWidth: 800,
      clientHeight: 600,
      getContext: () => null,
    });
    Object.assign(mock.handle.viewer, {
      resolutionScale: 1,
      resize: () => undefined,
      render: () => listeners.forEach((listener) => listener()),
      scene: {
        postRender: {
          addEventListener: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      },
    });
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...DEFAULT_ROUTE_ANIMATION_SETTINGS },
      ROUTE,
      [],
      FLAT,
    );
    let frames = 0;
    const stop = engine.captureFrames({ width: 1920, height: 1080 }, () => frames++);
    assert.equal(mock.handle.viewer.resolutionScale, 2.4);
    assert.equal(frames, 1);
    stop();
    assert.equal(mock.handle.viewer.resolutionScale, 1);
    assert.equal(listeners.size, 0);
    engine.destroy();
  });

  it("reports whether the globe's tiles are loaded", () => {
    const mock = createMockGlobe(0);
    const globe = { tilesLoaded: false };
    Object.assign(mock.handle.viewer, { scene: { globe } });
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...DEFAULT_ROUTE_ANIMATION_SETTINGS },
      ROUTE,
      [],
      FLAT,
    );
    assert.equal(engine.tilesLoaded(), false);
    globe.tilesLoaded = true;
    assert.equal(engine.tilesLoaded(), true);
    engine.destroy();
  });

  it("exposes canvas and triggerRepaint for video export and cleans up cleanly on destroy", () => {
    const mock = createMockGlobe(0);
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...DEFAULT_ROUTE_ANIMATION_SETTINGS, progress: 0.5 },
      ROUTE,
      [],
      FLAT,
    );

    assert.equal(engine.getCanvas(), mock.canvas);
    const before = mock.renderCalls;
    engine.triggerRepaint();
    assert.equal(mock.renderCalls, before + 1);

    const ds = mock.addedDataSources[0];
    engine.destroy();
    assert.equal(mock.removedDataSources.length, 1);
    assert.equal(mock.removedDataSources[0].ds, ds);
    assert.equal(mock.removedDataSources[0].destroy, true);
    assert.equal(mock.addedDataSources.length, 0);

    // Further calls after destroy are no-ops.
    const afterDestroy = mock.renderCalls;
    engine.applyProgress(0.8);
    engine.triggerRepaint();
    assert.equal(mock.renderCalls, afterDestroy);
  });

  it("attaches through maplibre-route-animation when Cesium is active and reuses same viewer", () => {
    const mock = createMockGlobe(0);
    const cesiumApp = {
      getMap: () => null,
      getMapboxMap: () => null,
      // Returns a fresh wrapper each call, matching CesiumEngine.getSceneHandle().
      getCesiumScene: () => mock.makeHandle(),
    } as unknown as GeoLibreAppAPI;

    restoreRouteAnimation(cesiumApp, undefined);
    setRouteAnimationRoute(ROUTE, ELEVATIONS);
    setRouteAnimationElevation(ELEVATED);
    setRouteAnimationSettings({
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.5,
      followCamera: true,
      followZoom: 14,
      followPitch: 55,
      followRotate: true,
    });

    openRouteAnimationPanel(cesiumApp);
    assert.equal(mock.addedDataSources.length, 1);
    assert.equal(mock.cameraViews.length, 1);

    // Re-attaching on the same viewer must not tear down and recreate the DataSource.
    reattachRouteAnimation(cesiumApp);
    assert.equal(mock.addedDataSources.length, 1);
    assert.equal(mock.removedDataSources.length, 0);

    setRouteAnimationProgress(0.75);
    assert.equal(mock.cameraViews.length, 2);

    closeRouteAnimationPanel(cesiumApp);
    assert.equal(mock.addedDataSources.length, 0);
    assert.equal(mock.removedDataSources.length, 1);

    // Leave module store clean for sibling test files.
    restoreRouteAnimation(cesiumApp, undefined);
  });

  it("draws a 3D model oriented along the route when the model marker has a URL", () => {
    const mock = createMockGlobe(0);
    const url = "https://example.com/models/plane.glb";
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "custom",
      modelUrl: url,
      modelScale: 20,
    };
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    const ds = mock.addedDataSources[0];
    assert.equal(ds.entityList.length, 3);
    const marker = ds.entityList[1];
    const model = ds.entityList[2];
    assert.equal(marker.show, false);
    assert.equal(model.show, true);
    assert.equal(unwrap(model.model?.uri), url);
    assert.equal(unwrap(model.model?.scale), 20);
    assert.ok((unwrap<number>(model.model?.minimumPixelSize) ?? 0) > 0);
    assert.equal(unwrap(model.model?.heightReference), 1 /* CLAMP_TO_GROUND */);
    // The model rides the same position as the marker.
    const pos = unwrap<MockCartesian3>(model.position);
    assert.ok(Math.abs(pos.lng - 0.5) < 0.01);

    // Eastbound: Cesium heading 0 (its +X forward faces east), level.
    const east = unwrap<{ hpr: MockHeadingPitchRoll }>(model.orientation).hpr;
    assert.ok(Math.abs(east.heading) < 1e-3, `expected heading 0, got ${east.heading}`);
    assert.equal(east.pitch, 0);
    assert.equal(east.roll, 0);

    // At the corner (east, then north: a left turn) it banks left.
    engine.applyProgress(0.5);
    const corner = unwrap<{ hpr: MockHeadingPitchRoll }>(model.orientation).hpr;
    assert.ok(corner.roll < 0, `expected a left bank, got ${corner.roll}`);
    engine.applySettings({ ...settings, progress: 0.5, modelBank: false });
    assert.equal(unwrap<{ hpr: MockHeadingPitchRoll }>(model.orientation).hpr.roll, 0);

    // A heading offset turns the model about its own up axis.
    engine.applySettings({ ...settings, modelHeadingOffset: 180 });
    const turned = unwrap<{ right: { angle: number } }>(model.orientation);
    assert.ok(Math.abs(turned.right.angle - -Math.PI) < 1e-9);

    // Elevated routes pitch the nose up on the climbing first leg.
    engine.applyElevation(ELEVATED);
    engine.setRoute(ROUTE, ELEVATIONS);
    engine.applySettings(settings);
    assert.equal(unwrap(model.model?.heightReference), 0 /* NONE */);
    const climbing = unwrap<{ hpr: MockHeadingPitchRoll }>(model.orientation).hpr;
    assert.ok(climbing.pitch > 0, `expected nose up, got ${climbing.pitch}`);

    // Back to the arrow: the model hides and the billboard returns.
    engine.applySettings({ ...settings, markerStyle: "arrow" });
    assert.equal(model.show, false);
    assert.equal(marker.show, true);
    assert.equal(unwrap(marker.billboard?.image), routeArrowIconUri(settings.color));
    assert.equal(ds.entityList.length, 3);

    engine.destroy();
  });

  it("draws the built-in drone for a model marker with no URL", () => {
    const mock = createMockGlobe(0);
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "custom",
      modelUrl: "  ",
    };
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    const ds = mock.addedDataSources[0];
    assert.equal(ds.entityList.length, 3);
    const marker = ds.entityList[1];
    const model = ds.entityList[2];
    assert.equal(marker.show, false);
    assert.equal(model.show, true);
    assert.equal(unwrap(model.model?.uri), getAircraftGltfUri("drone"));
    engine.destroy();
  });

  it("swaps the detailed model in once it has loaded, still tinted by the marker colour", () => {
    const mock = createMockGlobe(0);
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "helicopter",
      color: "#ff0000",
    };
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    try {
      const model = mock.addedDataSources[0].entityList[2];
      assert.equal(unwrap(model.model?.uri), getAircraftGltfUri("helicopter"));
      const file = "../packages/plugins/src/plugins/aircraft-models/helicopter.glb";
      registerAircraftModel("helicopter", readFileSync(new URL(file, import.meta.url)));
      const url = unwrap<string>(model.model?.uri);
      assert.match(url, /^blob:/);
      engine.applySettings({ ...settings, color: "#00ff00" });
      assert.equal(unwrap(model.model?.uri), url, "a new colour does not reload the model");
      assert.equal(unwrap<{ css: string }>(model.model?.color).css, "#00ff00");
    } finally {
      engine.destroy();
      forgetAircraftModels();
    }
  });

  it("turns the model's rotors with the route, not with the globe's clock", () => {
    const mock = createMockGlobe(0);
    const primitiveAdded: ((primitive: unknown) => void)[] = [];
    (mock.handle.scene as unknown as Record<string, unknown>).primitives = {
      primitiveAdded: {
        addEventListener: (cb: (primitive: unknown) => void) => {
          primitiveAdded.push(cb);
        },
      },
    };
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "drone",
      playing: false,
    };
    const frames: ((now: number) => void)[] = [];
    const realWindow = globalThis.window;
    globalThis.window = {
      requestAnimationFrame: (fn: (now: number) => void) => frames.push(fn),
      cancelAnimationFrame: () => {},
    } as never;
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    try {
      const entity = mock.addedDataSources[0].entityList[2];
      assert.equal(unwrap(entity.model?.runAnimations), false, "Cesium does not start them itself");

      const ready: (() => void)[] = [];
      const added: { loop: number; animationTime: (duration: number) => number }[] = [];
      const activeAnimations = {
        animateWhilePaused: false,
        addAll: (options: (typeof added)[number]) => added.push(options),
      };
      const readyEvent = { addEventListener: (cb: () => void) => ready.push(cb) };
      for (const cb of primitiveAdded) cb({ id: {}, readyEvent, activeAnimations });
      assert.equal(ready.length, 0, "another model is left alone");
      for (const cb of primitiveAdded) cb({ id: entity, readyEvent, activeAnimations });
      ready[0]();
      assert.equal(added.length, 1);
      assert.equal(added[0].loop, 1);
      assert.equal(activeAnimations.animateWhilePaused, true);
      assert.equal(added[0].animationTime(0.5), 0);

      engine.applySettings({ ...settings, playing: true });
      frames.shift()!(1000);
      frames.shift()!(1200);
      assert.ok(Math.abs(added[0].animationTime(0.5) - 0.4) < 1e-9, "0.2 s of a 0.5 s turn");
      // A new view starts its own time, the rotors go on.
      engine.applySettings({ ...settings, playing: true, followCamera: true });
      assert.ok(Math.abs(added[0].animationTime(0.5) - 0.4) < 1e-9);
      engine.applySettings({ ...settings, playing: false });
      assert.ok(Math.abs(added[0].animationTime(0.5) - 0.4) < 1e-9, "paused");
    } finally {
      engine.destroy();
      globalThis.window = realWindow;
    }
  });

  it("draws each built-in aircraft at its real size times the scale, in the marker colour", () => {
    const mock = createMockGlobe(0, { zoom: 20 });
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "plane",
      modelUrl: "https://example.com/ignored.glb",
      color: "#ff0000",
      modelScale: 2,
    };
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    const model = mock.addedDataSources[0].entityList[2];
    assert.equal(unwrap(model.model?.uri), getAircraftGltfUri("plane"));
    assert.equal(unwrap(model.model?.scale), 16.6);
    // Built-ins apply the 48 px floor directly through scale so geometry and ground lift match.
    assert.equal(unwrap(model.model?.minimumPixelSize), 0);

    engine.applySettings({ ...settings, aircraft: "helicopter" });
    assert.equal(unwrap(model.model?.uri), getAircraftGltfUri("helicopter"));
    assert.equal(unwrap(model.model?.scale), 24);

    // M7: a colour change tints the same white model, so the glTF is not reloaded.
    const white = unwrap(model.model?.uri);
    assert.equal(unwrap<{ css: string }>(model.model?.color).css, "#ff0000");
    assert.equal(unwrap(model.model?.colorBlendMode), 0 /* HIGHLIGHT */);
    engine.applySettings({ ...settings, aircraft: "helicopter", color: "#00ff00", modelScale: 1 });
    assert.equal(unwrap(model.model?.uri), white);
    assert.equal(unwrap<{ css: string }>(model.model?.color).css, "#00ff00");
    assert.equal(unwrap(model.model?.scale), 12);

    // Zooming out enlarges scale to the 48 px floor, matching the ground lift.
    mock.setZoom(5);
    assert.equal(unwrap(model.model?.scale), aircraftDrawScale("helicopter", 1, 5, 0));

    // Frames do not rebuild the data URI: it is the cached string.
    const uri = unwrap(model.model?.uri);
    engine.applyProgress(0.3);
    engine.applyProgress(0.35);
    assert.equal(unwrap(model.model?.uri), uri);
    engine.destroy();
  });

  it("falls back to the built-in drone once, quietly, when a custom model fails to load", async () => {
    const warnings: unknown[][] = [];
    const warn = mock.method(console, "warn", (...args: unknown[]) => {
      warnings.push(args);
    });
    try {
      // At zoom 24 the pixel floor is under 1 m, so the 1 m drone is drawn at the 4x limit
      // (at zoom 20 the floor is about 14 m and would win).
      const globe = createMockGlobe(0, { zoom: 24 });
      const url = "https://example.com/broken.glb";
      const probed: string[] = [];
      const settings: RouteAnimationSettings = {
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        progress: 0.25,
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: url,
        modelScale: 5,
      };
      const engine = new CesiumRouteAnimationEngine(
        globe.handle,
        settings,
        ROUTE,
        [],
        FLAT,
        () => {},
        {
          probeModel: async (u) => {
            probed.push(u);
            return false;
          },
        },
      );
      const model = globe.addedDataSources[0].entityList[2];
      assert.equal(unwrap(model.model?.uri), url, "tries the custom model first");
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(unwrap(model.model?.uri), getAircraftGltfUri("drone"));
      assert.equal(unwrap(model.model?.scale), 4, "drone size, clamped to 4x");
      for (let i = 0; i < 5; i++) engine.applyProgress(0.25 + i * 0.05);
      assert.deepEqual(probed, [url], "probed once");
      assert.equal(warnings.length, 1, "one warning, not one per frame");
      engine.destroy();
    } finally {
      warn.mock.restore();
    }
  });

  it("keeps a custom model that probes fine", async () => {
    const globe = createMockGlobe(0);
    const url = "https://example.com/ok.glb";
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "custom",
      modelUrl: url,
    };
    const engine = new CesiumRouteAnimationEngine(
      globe.handle,
      settings,
      ROUTE,
      [],
      FLAT,
      () => {},
      {
        probeModel: async () => true,
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(unwrap(globe.addedDataSources[0].entityList[2].model?.uri), url);
    engine.destroy();
  });

  it("rests a built-in on a flat route using pixel-floored and banked clearance, and a custom model on the ground (M8)", () => {
    const mock = createMockGlobe(0, { zoom: 20 });
    const settings: RouteAnimationSettings = {
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
      markerStyle: "model",
      aircraft: "plane",
      modelScale: 1,
    };
    const engine = new CesiumRouteAnimationEngine(mock.handle, settings, ROUTE, [], FLAT);
    const model = mock.addedDataSources[0].entityList[2];
    assert.equal(unwrap(model.model?.heightReference), 2 /* RELATIVE_TO_GROUND */);
    // Zoomed in closely (48 px < 8.3 m): uses physical half-height.
    const half = (getAircraftHeightUnits("plane") * 8.3) / 2;
    const closeLift = unwrap<MockCartesian3>(model.position).height;
    assert.ok(Math.abs(closeLift - half) < 1e-9, `closeLift ${closeLift} expected ${half}`);

    // Banking at a corner increases clearance so the dipped wingtip stays above ground.
    engine.applyProgress(0.5);
    const bankedLift = unwrap<MockCartesian3>(model.position).height;
    assert.ok(
      bankedLift > closeLift,
      `expected banked lift (${bankedLift}) > level (${closeLift})`,
    );

    // Zoomed out where Cesium's 48 px minimum enlarges the aircraft: lift scales up with it.
    engine.applyProgress(0.25);
    mock.setZoom(5);
    const zoomedOutLift = unwrap<MockCartesian3>(model.position).height;
    const expectedZoomedOut = aircraftGroundLiftMeters(
      "plane",
      aircraftDrawScale("plane", 1, 5, 0),
      { heading: 90, pitch: 0, roll: 0 },
    );
    assert.ok(
      Math.abs(zoomedOutLift - expectedZoomedOut) < 1e-6,
      `zoomedOutLift ${zoomedOutLift} expected ${expectedZoomedOut}`,
    );

    // A small size setting shrinks the floor, and the lift follows the drawn size.
    engine.applySettings({ ...settings, modelScale: 0.25 });
    const smallLift = unwrap<MockCartesian3>(model.position).height;
    const expectedSmall = aircraftGroundLiftMeters(
      "plane",
      aircraftDrawScale("plane", 0.25, 5, 0),
      { heading: 90, pitch: 0, roll: 0 },
    );
    assert.ok(
      Math.abs(smallLift - expectedSmall) < 1e-6,
      `smallLift ${smallLift} vs ${expectedSmall}`,
    );
    assert.ok(smallLift < zoomedOutLift, "smaller size lifts less");
    engine.applySettings(settings);

    // A custom model has no known extent: clamped to the ground as before.
    engine.applySettings({
      ...settings,
      aircraft: "custom",
      modelUrl: "https://example.com/a.glb",
    });
    assert.equal(unwrap(model.model?.heightReference), 1 /* CLAMP_TO_GROUND */);
    assert.equal(unwrap<MockCartesian3>(model.position).height, 0);

    // An elevated route draws the aircraft centred on the line, as before.
    engine.applyElevation(ELEVATED);
    engine.applySettings({ ...settings, aircraft: "plane" });
    assert.equal(unwrap(model.model?.heightReference), 0 /* NONE */);
    engine.destroy();
  });

  it("ignores modelHeadingOffset for built-in aircraft and fallback drone", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const globe = createMockGlobe(0);
      const settings: RouteAnimationSettings = {
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        progress: 0.25,
        markerStyle: "model",
        aircraft: "plane",
        modelHeadingOffset: 180,
      };
      const engine = new CesiumRouteAnimationEngine(globe.handle, settings, ROUTE, [], FLAT);
      const model = globe.addedDataSources[0].entityList[2];
      // Built-in plane has no Quaternion.multiply wrapper (headingOffset = 0).
      const orientation = unwrap<{ right?: unknown; hpr?: MockHeadingPitchRoll }>(
        model.orientation,
      );
      assert.equal(orientation.right, undefined, "built-in ignores custom headingOffset");
      assert.ok(orientation.hpr, "base HPR quaternion used directly");

      // Custom model with failing probe falls back to drone and drops headingOffset too.
      const failingEngine = new CesiumRouteAnimationEngine(
        globe.handle,
        {
          ...settings,
          aircraft: "custom",
          modelUrl: "https://example.com/bad-offset.glb",
          modelHeadingOffset: 180,
        },
        ROUTE,
        [],
        FLAT,
        () => {},
        { probeModel: async () => false },
      );
      await Promise.resolve();
      await Promise.resolve();
      const fallbackModel = globe.addedDataSources[1].entityList[2];
      const fallbackOrientation = unwrap<{ right?: unknown }>(fallbackModel.orientation);
      assert.equal(fallbackOrientation.right, undefined, "fallback drone ignores custom offset");
      engine.destroy();
      failingEngine.destroy();
    } finally {
      warn.mock.restore();
    }
  });

  it("ignores failures from invalidated earlier probe attempts", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const globe = createMockGlobe(0);
      const urlA = "https://example.com/a.glb";
      const urlB = "https://example.com/b.glb";
      const pending: Array<{ url: string; resolve: (ok: boolean) => void }> = [];
      const settings: RouteAnimationSettings = {
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        progress: 0.25,
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: urlA,
      };
      const engine = new CesiumRouteAnimationEngine(
        globe.handle,
        settings,
        ROUTE,
        [],
        FLAT,
        () => {},
        {
          probeModel: (u) =>
            new Promise<boolean>((resolve) => {
              pending.push({ url: u, resolve });
            }),
        },
      );
      // Switch A -> B -> A so a fresh attempt for A starts while attempt #1 is still in flight.
      engine.applySettings({ ...settings, modelUrl: urlB });
      engine.applySettings({ ...settings, modelUrl: urlA });
      assert.equal(pending.length, 3);
      // Attempt #2 for A succeeds.
      pending[2].resolve(true);
      await Promise.resolve();
      // Original attempt #1 for A fails late; it must NOT override attempt #2.
      pending[0].resolve(false);
      await Promise.resolve();
      await Promise.resolve();
      const model = globe.addedDataSources[0].entityList[2];
      assert.equal(unwrap(model.model?.uri), urlA, "stale probe failure must not override retry");
      engine.destroy();
    } finally {
      warn.mock.restore();
    }
  });

  it("falls back to the drone when Cesium primitive errorEvent fires after probe passes", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const globe = createMockGlobe(0);
      const primitiveAddedListeners: Array<(p: unknown) => void> = [];
      const errorListeners: Array<(err: unknown) => void> = [];
      (globe.handle.scene as unknown as Record<string, unknown>).primitives = {
        primitiveAdded: {
          addEventListener: (cb: (p: unknown) => void) => {
            primitiveAddedListeners.push(cb);
            return () => {
              const i = primitiveAddedListeners.indexOf(cb);
              if (i >= 0) primitiveAddedListeners.splice(i, 1);
            };
          },
        },
      };
      const url = "https://example.com/missing-bin.gltf";
      const settings: RouteAnimationSettings = {
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        progress: 0.25,
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: url,
      };
      const engine = new CesiumRouteAnimationEngine(
        globe.handle,
        settings,
        ROUTE,
        [],
        FLAT,
        () => {},
        { probeModel: async () => true },
      );
      await Promise.resolve();
      const modelEntity = globe.addedDataSources[0].entityList[2];
      assert.equal(unwrap(modelEntity.model?.uri), url);

      // A stale primitive from a different URL is ignored and does not bind to the active URL.
      const stalePrimitive = {
        id: modelEntity,
        _resource: { url: "https://example.com/older.gltf" },
        incrementallyLoadTextures: true,
        errorEvent: {
          addEventListener: () => {
            throw new Error("stale primitive should not attach error listener");
          },
        },
      };
      for (const cb of primitiveAddedListeners) cb(stalePrimitive);
      assert.equal(unwrap(modelEntity.model?.uri), url);

      // Simulate ModelVisualizer adding the primitive and emitting a runtime buffer error.
      const fakePrimitive = {
        id: modelEntity,
        _resource: { url },
        incrementallyLoadTextures: true,
        errorEvent: {
          addEventListener: (cb: (err: unknown) => void) => {
            errorListeners.push(cb);
            return () => {};
          },
        },
      };
      for (const cb of primitiveAddedListeners) cb(fakePrimitive);
      assert.equal(errorListeners.length, 1);
      errorListeners[0](new Error("404 missing.bin"));
      assert.equal(unwrap(modelEntity.model?.uri), getAircraftGltfUri("drone"));
      engine.destroy();
    } finally {
      warn.mock.restore();
    }
  });

  it("forgets a failed custom URL when modelUrl changes, so re-entering it retries (M12)", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const globe = createMockGlobe(0);
      const url = "https://example.com/retry.glb";
      const probed: string[] = [];
      const settings: RouteAnimationSettings = {
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        progress: 0.25,
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: url,
      };
      const engine = new CesiumRouteAnimationEngine(
        globe.handle,
        settings,
        ROUTE,
        [],
        FLAT,
        () => {},
        {
          probeModel: async (u) => {
            probed.push(u);
            return false;
          },
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      engine.applySettings({ ...settings, modelUrl: "https://example.com/other.glb" });
      engine.applySettings({ ...settings, modelUrl: url });
      assert.deepEqual(probed, [url, "https://example.com/other.glb", url]);
      engine.destroy();
    } finally {
      warn.mock.restore();
    }
  });

  it("uses the drone, with one warning, when a custom link answers with an HTML page (I5)", async () => {
    const warnings: unknown[][] = [];
    const warn = mock.method(console, "warn", (...args: unknown[]) => {
      warnings.push(args);
    });
    const realFetch = globalThis.fetch;
    // What a GitHub /blob/ link returns: a 200 with an HTML page.
    globalThis.fetch = (async () =>
      new Response("<!DOCTYPE html><html><body>Not a model</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as typeof fetch;
    try {
      const globe = createMockGlobe(0);
      const settings: RouteAnimationSettings = {
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        progress: 0.25,
        markerStyle: "model",
        aircraft: "custom",
        modelUrl: "https://github.com/x/y/blob/main/plane.glb",
      };
      const engine = new CesiumRouteAnimationEngine(globe.handle, settings, ROUTE, [], FLAT);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const model = globe.addedDataSources[0].entityList[2];
      assert.equal(unwrap(model.model?.uri), getAircraftGltfUri("drone"));
      assert.equal(warnings.length, 1);
      engine.destroy();
    } finally {
      globalThis.fetch = realFetch;
      warn.mock.restore();
    }
  });

  it("accepts a GLB or a glTF JSON body across chunks and rejects truncated or HTML bodies (I5)", async () => {
    const realFetch = globalThis.fetch;
    const answer = (body: BodyInit, ok = true) => {
      globalThis.fetch = (async () =>
        new Response(body, { status: ok ? 200 : 404 })) as typeof fetch;
    };
    const answerChunks = (chunks: Uint8Array[]) => {
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
          { status: 200 },
        )) as typeof fetch;
    };
    // Valid 20-byte GLB 2.0 header + JSON chunk header ("JSON" = 0x4e4f534a).
    const validGlb = new Uint8Array([
      0x67,
      0x6c,
      0x54,
      0x46, // magic "glTF"
      2,
      0,
      0,
      0, // version 2
      24,
      0,
      0,
      0, // total byteLength
      4,
      0,
      0,
      0, // first chunk length
      0x4a,
      0x53,
      0x4f,
      0x4e, // chunk type "JSON"
      0x7b,
      0x7d,
      0x20,
      0x20, // "{}"
    ]);
    try {
      answer(validGlb);
      assert.equal(await defaultProbeModel("https://x/a.glb"), true, "GLB header");
      // Split GLB magic across two chunks ("gl" then "TF...").
      answerChunks([validGlb.subarray(0, 2), validGlb.subarray(2)]);
      assert.equal(await defaultProbeModel("https://x/chunked.glb"), true, "chunked GLB");
      // Truncated 4-byte GLB magic (e.g. data:model/gltf-binary,glTF) is rejected.
      answer(new Uint8Array([0x67, 0x6c, 0x54, 0x46]));
      assert.equal(await defaultProbeModel("https://x/trunc.glb"), false, "truncated GLB");
      answer('  \n {"asset":{"version":"2.0"}}');
      assert.equal(await defaultProbeModel("https://x/a.gltf"), true, "glTF JSON");
      // Whitespace-only first chunk followed by JSON in second chunk.
      answerChunks([
        new TextEncoder().encode("   \n\t"),
        new TextEncoder().encode('{"asset":{"version":"2.0"}}'),
      ]);
      assert.equal(await defaultProbeModel("https://x/chunked.gltf"), true, "chunked glTF JSON");
      answer("<!DOCTYPE html><html></html>");
      assert.equal(await defaultProbeModel("https://x/blob"), false, "HTML");
      answer("");
      assert.equal(await defaultProbeModel("https://x/empty"), false, "empty body");
      answer('{"asset":{}}', false);
      assert.equal(await defaultProbeModel("https://x/404"), false, "error status");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("removes a late-resolved DataSource if the route panel closes while add is pending", async () => {
    const mock = createMockGlobe(0, { deferDataSourceAdd: true });
    const cesiumApp = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => mock.makeHandle(),
    } as unknown as GeoLibreAppAPI;

    restoreRouteAnimation(cesiumApp, undefined);
    setRouteAnimationRoute(ROUTE, ELEVATIONS);
    setRouteAnimationElevation(FLAT);
    setRouteAnimationSettings({
      ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
      progress: 0.25,
    });

    openRouteAnimationPanel(cesiumApp);
    assert.equal(mock.pendingAdds.length, 1);
    assert.equal(mock.addedDataSources.length, 0);

    // Close the route panel before Cesium finishes inserting the data source.
    closeRouteAnimationPanel(cesiumApp);
    assert.equal(mock.addedDataSources.length, 0);

    // Now resolve the deferred add: Cesium inserts it, and the engine's late-add
    // cleanup must immediately remove and destroy it.
    mock.pendingAdds[0]();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(
      mock.addedDataSources.length,
      0,
      "late-added DataSource must not linger after panel close",
    );
    assert.ok(
      mock.removedDataSources.some((entry) => entry.destroy === true),
      "late-add cleanup should remove the DataSource with destroy=true",
    );

    restoreRouteAnimation(cesiumApp, undefined);
  });

  describe("swapping the map engine", () => {
    /**
     * A 2D map without a loaded style. After removal a MapLibre map answers
     * style reads with undefined and a mapbox-gl map throws.
     */
    function createMock2dHost(library: "maplibre" | "mapbox" = "maplibre") {
      const jumps: { center: LngLat }[] = [];
      let removed = false;
      const readStyle = (): undefined => {
        if (removed && library === "mapbox") throw new TypeError("The map was removed");
        return undefined;
      };
      const map = {
        on: () => {},
        off: () => {},
        isStyleLoaded: () => false,
        getSource: readStyle,
        getLayer: readStyle,
        hasImage: () => false,
        getZoom: () => 10,
        getCenter: () => ({ lng: 0, lat: 0 }),
        getPitch: () => 0,
        getBearing: () => 0,
        getCenterClampedToGround: () => true,
        setCenterClampedToGround: () => {},
        getMaxPitch: () => 85,
        calculateCameraOptionsFromTo: (from: LngLat) => ({
          center: from,
          zoom: 18,
          pitch: 85,
          bearing: 90,
        }),
        get _removed() {
          return removed;
        },
        jumpTo: (view: { center: LngLat }) => jumps.push(view),
      };
      const app = {
        getMap: () => (library === "maplibre" ? map : null),
        getMapboxMap: () => (library === "mapbox" ? map : null),
      } as unknown as GeoLibreAppAPI;
      return { app, jumps, remove: () => (removed = true) };
    }

    function createGlobeHost() {
      const mock = createMockGlobe(0);
      const app = {
        getMap: () => null,
        getMapboxMap: () => null,
        getCesiumScene: () => mock.makeHandle(),
      } as unknown as GeoLibreAppAPI;
      return { app, mock, remove: () => mock.setDestroyed(true) };
    }

    /** What the shell does on a swap: snapshot, remove the old map, restore, reattach. */
    function swap(from: { remove: () => unknown; jumps?: unknown[] }, app: GeoLibreAppAPI): void {
      const state = maplibreRouteAnimationPlugin.getProjectState?.();
      from.remove();
      const moved = from.jumps?.length;
      maplibreRouteAnimationPlugin.applyProjectState?.(app, state);
      reattachRouteAnimation(app);
      assert.equal(from.jumps?.length, moved, "the camera of a removed map is left alone");
    }

    const markerOf = (mock: ReturnType<typeof createMockGlobe>) =>
      mock.addedDataSources[0].entityList.find((e) => e.id === "geolibre-route-anim-marker")!;

    for (const library of ["maplibre", "mapbox"] as const) {
      it(`keeps the route, its height, the progress and the follow camera both ways (${library})`, () => {
        const first2d = createMock2dHost(library);
        openRouteAnimationPanel(first2d.app);
        setRouteAnimationSettings({
          ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
          layerId: "track",
          progress: 0.25,
          followCamera: true,
        });
        setRouteAnimationRoute(ROUTE, ELEVATIONS);
        setRouteAnimationElevation(ELEVATED);
        const { center } = first2d.jumps.at(-1)!;
        assert.ok(center[0] > 0.4 && center[0] < 0.6, "the marker starts on the first leg");

        const globe = createGlobeHost();
        swap(first2d, globe.app);
        const checkGlobe = ({ mock }: typeof globe) => {
          const marker = markerOf(mock);
          assert.equal(marker.show, true, "the globe draws the marker");
          const position = unwrap<MockCartesian3>(marker.position);
          assert.deepEqual([position.lng, position.lat], center);
          // Half way up the first leg: about 50 m, times 2, plus 50.
          assert.ok(Math.abs(position.height - 150) < 1, `height ${position.height}`);
          assert.deepEqual(mock.cameraViews.at(-1)?.center, center);
        };
        checkGlobe(globe);

        const second2d = createMock2dHost(library);
        swap(globe, second2d.app);
        assert.deepEqual(second2d.jumps.at(-1)?.center, center, "the 2D map follows the marker");

        const secondGlobe = createGlobeHost();
        swap(second2d, secondGlobe.app);
        checkGlobe(secondGlobe);
        assert.equal(getRouteAnimationSettings().progress, 0.25);

        // With the panel closed a swap draws nothing.
        closeRouteAnimationPanel();
        const closedGlobe = createGlobeHost();
        swap(secondGlobe, closedGlobe.app);
        assert.equal(closedGlobe.mock.addedDataSources.length, 0);
        restoreRouteAnimation(closedGlobe.app, undefined);
      });
    }

    it("keeps the pilot view both ways, and the camera out of the removed map", () => {
      const first2d = createMock2dHost();
      openRouteAnimationPanel(first2d.app);
      setRouteAnimationSettings({
        ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
        layerId: "track",
        progress: 0.25,
        followCamera: true,
        cameraView: "pilot",
      });
      setRouteAnimationRoute(ROUTE, ELEVATIONS);
      setRouteAnimationElevation(ELEVATED);

      const globe = createGlobeHost();
      const eyes: MockCartesian3[] = [];
      Object.assign(globe.mock.camera, {
        setView: (view: { destination: MockCartesian3 }) => eyes.push(view.destination),
      });
      swap(first2d, globe.app);
      const { center } = first2d.jumps.at(-1)!;
      const eye = eyes.at(-1)!;
      assert.deepEqual([eye.lng, eye.lat], center);
      assert.ok(Math.abs(eye.height - 152) < 1, `eye at ${eye.height}`);
      assert.equal(markerOf(globe.mock).show, false, "the pilot does not see the aircraft");

      const second2d = createMock2dHost();
      swap(globe, second2d.app);
      assert.deepEqual(second2d.jumps.at(-1)?.center, center);
      const { cameraView, progress } = getRouteAnimationSettings();
      assert.deepEqual({ cameraView, progress }, { cameraView: "pilot", progress: 0.25 });

      closeRouteAnimationPanel();
      restoreRouteAnimation(second2d.app, undefined);
    });

    it("still drops the route when the restored state selects another layer", () => {
      const globe = createGlobeHost();
      openRouteAnimationPanel(globe.app);
      setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS, layerId: "track" });
      setRouteAnimationRoute(ROUTE, ELEVATIONS);
      assert.equal(markerOf(globe.mock).show, true);

      restoreRouteAnimation(globe.app, { open: true, layerId: "other" });
      assert.equal(markerOf(globe.mock).show, false);

      closeRouteAnimationPanel();
      restoreRouteAnimation(globe.app, undefined);
    });

    it("drops the route of the previous layer when the new one is still resolving", () => {
      const map2d = createMock2dHost();
      openRouteAnimationPanel(map2d.app);
      setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS, layerId: "track" });
      setRouteAnimationRoute(ROUTE, ELEVATIONS);
      setRouteAnimationSettings({ layerId: "other" });

      const globe = createGlobeHost();
      swap(map2d, globe.app);
      assert.equal(markerOf(globe.mock).show, false);

      closeRouteAnimationPanel();
      restoreRouteAnimation(globe.app, undefined);
    });

    it("drops the route when another project uses the same layer id", () => {
      const globe = createGlobeHost();
      openRouteAnimationPanel(globe.app);
      setRouteAnimationSettings({ ...DEFAULT_ROUTE_ANIMATION_SETTINGS, layerId: "track" });
      setRouteAnimationRoute(ROUTE, ELEVATIONS);
      assert.equal(markerOf(globe.mock).show, true);

      useAppStore.setState((s) => ({ projectGeneration: s.projectGeneration + 1 }));
      restoreRouteAnimation(globe.app, { open: true, layerId: "track" });
      assert.equal(markerOf(globe.mock).show, false);

      closeRouteAnimationPanel();
      restoreRouteAnimation(globe.app, undefined);
    });
  });
});

describe("CesiumRouteAnimationEngine camera views", () => {
  const settings: RouteAnimationSettings = {
    ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
    progress: 0.25,
    followCamera: true,
    markerStyle: "model",
  };

  it("draws every view without throwing, with or without a free camera", () => {
    for (const cameraView of ROUTE_CAMERA_VIEWS) {
      const mock = createMockGlobe(0);
      const engine = new CesiumRouteAnimationEngine(
        mock.handle,
        { ...settings, cameraView },
        ROUTE,
        ELEVATIONS,
        ELEVATED,
      );
      engine.setRoute(ROUTE, ELEVATIONS);
      engine.applyProgress(1);
      // The mock camera has no setView, so pilot falls back to the chase pose.
      const last = mock.cameraViews.at(-1)!;
      if (cameraView === "pilot") assert.equal(last.pitch, 60);
      assert.equal(mock.addedDataSources[0].entityList.at(-1)!.show, true);
      engine.destroy();
    }
  });

  it("uses the view's pose", () => {
    const mock = createMockGlobe(0);
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...settings, cameraView: "right" },
      ROUTE,
      [],
      FLAT,
    );
    assert.ok(Math.abs(mock.cameraViews.at(-1)!.bearing - 0) < 0.1);
    engine.applySettings({ ...settings, cameraView: "birdseye" });
    // Not quite straight down, where Cesium's lookAt would drop the bearing.
    const { pitch, bearing } = mock.cameraViews.at(-1)!;
    assert.ok(pitch > 0 && pitch < 0.1, `pitch ${pitch}`);
    assert.ok(Math.abs(bearing - 90) < 0.1, `bearing ${bearing}`);
    engine.destroy();
  });

  it("starts Sweep behind the aircraft when Follow is turned on during playback", () => {
    const { requestAnimationFrame } = globalThis;
    let frame: FrameRequestCallback = () => {};
    globalThis.requestAnimationFrame = (callback) => {
      frame = callback;
      return 1;
    };
    const mock = createMockGlobe(0);
    const sweep: RouteAnimationSettings = { ...settings, cameraView: "sweep", playing: true };
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...sweep, followCamera: false },
      ROUTE,
      [],
      FLAT,
    );
    try {
      let now = 0;
      for (; now <= 5000; now += 250) frame(now);
      engine.applySettings(sweep);
      assert.ok(Math.abs(mock.cameraViews.at(-1)!.bearing - 90) < 0.1);
      frame(now);
      engine.applyProgress(settings.progress);
      assert.ok(mock.cameraViews.at(-1)!.bearing < 89, "and then looks to the left");
    } finally {
      engine.destroy();
      globalThis.requestAnimationFrame = requestAnimationFrame;
    }
  });

  it("turns the follow and pilot cameras through a bend instead of snapping at the vertex", () => {
    const bend: LngLat[] = [
      [0, 0],
      [0.01, 0],
      [0.01, 0.01],
    ];
    const mock = createMockGlobe(0);
    const headings: number[] = [];
    Object.assign(mock.camera, {
      setView: (view: { orientation: MockHeadingPitchRoll }) =>
        headings.push((view.orientation.heading * 180) / Math.PI),
    });
    const onCorner = { ...settings, progress: 0.5 };
    const engine = new CesiumRouteAnimationEngine(mock.handle, onCorner, bend, [], FLAT);
    headings.push(mock.cameraViews.at(-1)!.bearing);
    engine.applySettings({ ...onCorner, cameraView: "pilot" });
    assert.equal(headings.length, 2);
    for (const heading of headings) assert.ok(Math.abs(heading - 45) < 0.5, `${heading}`);
    engine.destroy();
  });

  it("looks out from the aircraft in pilot view and hides it", () => {
    const mock = createMockGlobe(0);
    const views: { destination: MockCartesian3; orientation: MockHeadingPitchRoll }[] = [];
    Object.assign(mock.camera, { setView: (view: (typeof views)[number]) => views.push(view) });
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...settings, cameraView: "pilot" },
      ROUTE,
      ELEVATIONS,
      ELEVATED,
    );
    const { destination, orientation } = views.at(-1)!;
    // Half way up the first leg: z 50, exaggerated by 2, offset 50, eye 2 m higher.
    assert.ok(Math.abs(destination.height - 152) < 1, `${destination.height}`);
    assert.ok(Math.abs(orientation.heading - Math.PI / 2) < 0.01);
    assert.ok(orientation.pitch > 0, "the route climbs");
    const model = () => mock.addedDataSources[0].entityList.at(-1)!;
    assert.equal(model().show, false);
    engine.applySettings({ ...settings, cameraView: "chase" });
    assert.equal(model().show, true);
    engine.destroy();
  });

  it("moves the camera out of the aircraft when Follow is turned off in pilot view", () => {
    const mock = createMockGlobe(0);
    Object.assign(mock.camera, { setView: () => {} });
    const pilot: RouteAnimationSettings = { ...settings, cameraView: "pilot" };
    const engine = new CesiumRouteAnimationEngine(mock.handle, pilot, ROUTE, ELEVATIONS, ELEVATED);
    const before = mock.cameraViews.length;
    mock.camera.heading = (40 * Math.PI) / 180;
    engine.applySettings({ ...pilot, followCamera: false });
    assert.equal(mock.cameraViews.length, before + 1);
    assert.equal(mock.cameraViews.at(-1)!.zoom, pilot.followZoom);
    assert.equal(mock.cameraViews.at(-1)!.pitch, pilot.followPitch);
    assert.ok(Math.abs(mock.cameraViews.at(-1)!.bearing - 40) < 1e-9, "it keeps the heading");
    engine.applyProgress(0.5);
    assert.equal(mock.cameraViews.length, before + 1, "the camera is the user's after that");
    engine.applySettings(pilot);
    let inside = mock.cameraViews.length;
    engine.setRoute([]);
    assert.equal(mock.cameraViews.length, inside + 1, "removing the route moves it out too");
    engine.setRoute(ROUTE, ELEVATIONS);
    inside = mock.cameraViews.length;
    engine.destroy();
    assert.equal(mock.cameraViews.length, inside + 1, "and so does removing the engine");
    assert.equal(mock.cameraViews.at(-1)!.pitch, pilot.followPitch);
  });

  it("has the globe keep the follow camera on the terrain, but not the one in the cockpit", () => {
    const mock = createMockGlobe(0);
    const setViews: unknown[] = [];
    Object.assign(mock.camera, { setView: (view: unknown) => setViews.push(view) });
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      settings,
      ROUTE,
      ELEVATIONS,
      ELEVATED,
    );
    assert.equal(mock.keptOnTerrain.at(-1), true);
    engine.applySettings({ ...settings, cameraView: "pilot" });
    assert.equal(setViews.length, 1);
    // The terrain would pull the camera from the cockpit back to this view.
    assert.equal(mock.keptOnTerrain.at(-1), false);
    engine.applySettings({ ...settings, cameraView: "pilot", followCamera: false });
    assert.equal(mock.keptOnTerrain.at(-1), false, "the camera is the user's after that");
    engine.destroy();
  });

  it("is played by steps instead of the clock during a video export", () => {
    const frames: number[] = [];
    const before = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      value: () => frames.push(1),
      configurable: true,
      writable: true,
    });
    try {
      const advances: number[] = [];
      const engine = new CesiumRouteAnimationEngine(
        createMockGlobe(0).handle,
        settings,
        ROUTE,
        ELEVATIONS,
        ELEVATED,
        (delta) => advances.push(delta),
      );
      engine.setStepped(true);
      engine.applySettings({ ...settings, playing: true });
      assert.equal(frames.length, 0, "the clock does not run");
      engine.step(0.5);
      engine.step(1);
      assert.ok(advances[0] > 0);
      assert.ok(Math.abs(advances[1] / advances[0] - 2) < 1e-9);
      engine.setStepped(false);
      assert.equal(frames.length, 1, "it plays on by the clock");
      engine.destroy();
    } finally {
      if (before) Object.defineProperty(globalThis, "requestAnimationFrame", before);
      else delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    }
  });

  it("asks for the terrain only while paused: playback places the camera in every frame", () => {
    const mock = createMockGlobe(0);
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...settings, playing: true },
      ROUTE,
      ELEVATIONS,
      ELEVATED,
    );
    assert.equal(mock.keptOnTerrain.at(-1), false);
    engine.applySettings({ ...settings, playing: false });
    assert.equal(mock.keptOnTerrain.at(-1), true);
    engine.destroy();
  });

  it("lets go of the follow camera when Follow is turned off and when it is destroyed", () => {
    const mock = createMockGlobe(0);
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      settings,
      ROUTE,
      ELEVATIONS,
      ELEVATED,
    );
    assert.equal(mock.cameraReleases, 0);
    engine.applySettings({ ...settings, followCamera: false });
    engine.applyProgress(0.4);
    assert.equal(mock.cameraReleases, 1, "once, not in every frame");
    engine.applySettings(settings);
    engine.destroy();
    assert.equal(mock.cameraReleases, 2);
  });

  it("puts the pilot camera on the sea floor, but only once the terrain has settled there", () => {
    const mock = createMockGlobe(0);
    const eyes: number[] = [];
    Object.assign(mock.camera, {
      setView: (view: { destination: MockCartesian3 }) => eyes.push(view.destination.height),
    });
    const globe = { getHeight: () => -130464, tilesLoaded: true };
    let frameDrawn = () => {};
    Object.assign(mock.handle.scene, {
      globe,
      postRender: {
        addEventListener: (fn: () => void) => {
          frameDrawn = fn;
          return () => {};
        },
      },
    });
    Object.assign(mock.handle.Cesium, { Cartographic: { fromDegrees: () => ({}) } });
    const pilot: RouteAnimationSettings = { ...settings, cameraView: "pilot" };
    const engine = new CesiumRouteAnimationEngine(mock.handle, pilot, ROUTE, [], FLAT);
    frameDrawn();
    assert.equal(eyes.length, 0, "deeper than any sea: a coarse tile");
    globe.getHeight = () => -5287;
    globe.tilesLoaded = false;
    frameDrawn();
    assert.equal(eyes.length, 0, "may still be a coarse tile");
    globe.tilesLoaded = true;
    engine.applySettings({ ...pilot, followZoom: 3 });
    frameDrawn();
    assert.equal(eyes.length, 0, "from far away, a coarse tile is all that ever loads");
    engine.applySettings(pilot);
    frameDrawn();
    assert.equal(eyes.at(-1), -5285);
    engine.destroy();
  });

  it("lifts the pilot camera onto the terrain when it loads while paused", () => {
    const mock = createMockGlobe(0);
    const eyes: number[] = [];
    Object.assign(mock.camera, {
      setView: (view: { destination: MockCartesian3 }) => eyes.push(view.destination.height),
    });
    let ground: number | undefined;
    const listeners = new Set<() => void>();
    let added = 0;
    Object.assign(mock.handle.scene, {
      globe: {
        getHeight: () => ground,
      },
      postRender: {
        addEventListener: (fn: () => void) => {
          added += 1;
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    });
    Object.assign(mock.handle.Cesium, { Cartographic: { fromDegrees: () => ({}) } });
    const frameDrawn = () => [...listeners].forEach((fn) => fn());
    const pilot: RouteAnimationSettings = { ...settings, cameraView: "pilot" };
    const engine = new CesiumRouteAnimationEngine(mock.handle, pilot, ROUTE, [], FLAT);
    const marker = () => mock.addedDataSources[0].entityList.at(-1)!;
    frameDrawn();
    assert.equal(
      eyes.length,
      0,
      "no height is known yet, so it chases rather than dive to sea level",
    );
    assert.equal(mock.cameraViews.at(-1)!.pitch, pilot.followPitch);
    assert.equal(marker().show, true, "the aircraft is drawn meanwhile");
    // The flat triangles of a coarse tile lie far below the globe.
    ground = -52112;
    frameDrawn();
    assert.equal(eyes.length, 0, "a coarse tile's depth is not the ground");
    ground = 3500;
    frameDrawn();
    assert.equal(marker().show, false);
    assert.equal(eyes.at(-1), 3502);
    let placed = eyes.length;
    frameDrawn();
    assert.equal(eyes.length, placed, "nothing moves while the height stays the same");
    const at = { longitude: 0.5, latitude: 0.5, height: 3502 };
    Object.assign(mock.camera, { positionCartographic: at });
    engine.applyProgress(0.2);
    ground = 3550;
    at.height = 3551;
    // Read at another height, the heading differs a little, and due north may be a whole turn.
    mock.camera.heading += 2 * Math.PI - 1e-6;
    frameDrawn();
    assert.equal(eyes.at(-1), 3552, "Cesium lifting the camera is not the user moving it");
    placed = eyes.length;
    mock.camera.up = { x: 0.2, y: 0, z: 0.98 };
    ground = 3600;
    frameDrawn();
    assert.equal(eyes.length, placed, "a camera that something else has rolled stays as it is");
    mock.camera.up = { x: 0, y: 0, z: 1 };
    mock.camera.direction = { x: 1, y: 0, z: 0 };
    frameDrawn();
    assert.equal(eyes.length, placed, "and so does one the user has turned");
    // The tile under the next place is not there yet: keep the last height.
    ground = undefined;
    engine.applyProgress(0.3);
    assert.equal(eyes.at(-1), 3552);
    assert.equal(added, 1, "one listener, not a new one for every frame");
    engine.applyElevation(ELEVATED);
    assert.equal(listeners.size, 0, "a route with its own heights does not need the terrain");
    engine.applyElevation(FLAT);
    engine.applySettings({ ...pilot, cameraView: "chase" });
    assert.equal(listeners.size, 0);
    engine.applySettings(pilot);
    assert.equal(listeners.size, 1);
    engine.setRoute([], []);
    assert.equal(listeners.size, 0, "nothing to watch without a route");
    engine.setRoute(ROUTE, []);
    assert.equal(listeners.size, 1);
    engine.destroy();
    assert.equal(listeners.size, 0);
  });
});

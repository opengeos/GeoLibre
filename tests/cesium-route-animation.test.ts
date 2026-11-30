import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MapViewState } from "@geolibre/core";
import type { CesiumSceneHandle } from "@geolibre/map";
import {
  CesiumRouteAnimationEngine,
  routeArrowIconUri,
  routeDotIconUri,
} from "../packages/plugins/src/plugins/cesium-route-animation";
import {
  DEFAULT_ROUTE_ANIMATION_SETTINGS,
  closeRouteAnimationPanel,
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
  polyline?: Record<string, unknown>;
  billboard?: Record<string, unknown>;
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
  options: { deferDataSourceAdd?: boolean } = {}
) {
  const addedDataSources: MockCustomDataSource[] = [];
  const removedDataSources: { ds: MockCustomDataSource; destroy: boolean }[] =
    [];
  const pendingAdds: Array<() => void> = [];
  const cameraViews: MapViewState[] = [];
  let renderCalls = 0;
  let destroyed = false;

  const canvas = { width: 800, height: 600 } as unknown as HTMLCanvasElement;
  const camera = { heading: initialHeading };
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
    HeightReference: {
      NONE: 0,
      CLAMP_TO_GROUND: 1,
      RELATIVE_TO_GROUND: 2,
    },
    HorizontalOrigin: { CENTER: 0 },
    VerticalOrigin: { CENTER: 0 },
  };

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
        zoom: 5,
        pitch: 0,
        bearing: (camera.heading * 180) / Math.PI,
      }),
      setCameraView: (view: MapViewState) => {
        cameraViews.push(view);
      },
    } as unknown as CesiumSceneHandle);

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
    get renderCalls() {
      return renderCalls;
    },
    setDestroyed(value: boolean) {
      destroyed = value;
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

    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      settings,
      ROUTE,
      [],
      FLAT
    );

    assert.equal(mock.addedDataSources.length, 1);
    const ds = mock.addedDataSources[0];
    assert.equal(ds.name, "geolibre-route-animation");
    assert.equal(ds.entityList.length, 2);

    const trail = ds.entityList[0];
    const marker = ds.entityList[1];
    assert.ok(trail.polyline?.positions instanceof MockCallbackProperty);
    assert.equal(
      (trail.polyline?.positions as MockCallbackProperty<unknown>).isConstant,
      false
    );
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
    assert.equal(
      marker.billboard?.disableDepthTestDistance,
      Number.POSITIVE_INFINITY
    );
    assert.equal(
      unwrap(marker.billboard?.heightReference),
      1 /* CLAMP_TO_GROUND */
    );
    assert.equal(unwrap(marker.billboard?.image), routeArrowIconUri("#ef4444"));

    // Travelling due east (bearing 90°) with north-up camera (heading 0) -> -pi/2 CCW.
    const rotEast = unwrap<number>(marker.billboard?.rotation);
    assert.ok(
      Math.abs(rotEast - -Math.PI / 2) < 1e-3,
      `expected -pi/2, got ${rotEast}`
    );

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
      ELEVATED
    );
    const ds = mock.addedDataSources[0];
    const [trail, marker] = ds.entityList;

    assert.equal(unwrap<boolean>(trail.polyline?.clampToGround), false);
    assert.equal(unwrap(marker.billboard?.heightReference), 0 /* NONE */);
    assert.equal(
      unwrap(marker.billboard?.image),
      routeDotIconUri(settings.color)
    );
    // Point style never rotates.
    assert.equal(unwrap<number>(marker.billboard?.rotation), 0);

    // At ~halfway along the first leg (z interpolates 0 -> 100 m ≈ 50 m):
    // lifted altitude = 50 * 2 + 50 = 150 m.
    const pos = unwrap<MockCartesian3>(marker.position);
    assert.ok(
      Math.abs(pos.height - 150) < 1,
      `expected height ~150 m, got ${pos.height}`
    );

    const trailPts = unwrap<MockCartesian3[]>(trail.polyline?.positions);
    assert.equal(trailPts.length, 2);
    assert.equal(trailPts[0].height, 50); // 0 * 2 + 50
    assert.ok(Math.abs(trailPts[1].height - 150) < 1);

    // Switching back to 2D flat updates clampToGround and heightReference in place.
    engine.applyElevation(FLAT);
    assert.equal(unwrap<boolean>(trail.polyline?.clampToGround), true);
    assert.equal(
      unwrap(marker.billboard?.heightReference),
      1 /* CLAMP_TO_GROUND */
    );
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
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      settings,
      ROUTE,
      [],
      FLAT
    );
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

  it("exposes canvas and triggerRepaint for video export and cleans up cleanly on destroy", () => {
    const mock = createMockGlobe(0);
    const engine = new CesiumRouteAnimationEngine(
      mock.handle,
      { ...DEFAULT_ROUTE_ANIMATION_SETTINGS, progress: 0.5 },
      ROUTE,
      [],
      FLAT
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
      "late-added DataSource must not linger after panel close"
    );
    assert.ok(
      mock.removedDataSources.some((entry) => entry.destroy === true),
      "late-add cleanup should remove the DataSource with destroy=true"
    );

    restoreRouteAnimation(cesiumApp, undefined);
  });
});

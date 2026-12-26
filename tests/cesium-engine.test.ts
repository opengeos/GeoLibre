import assert from "node:assert/strict";
import {
  WebMercatorTilingScheme,
  Event,
  Credit,
  TileAvailability,
  TerrainProvider,
} from "@cesium/engine";
import { beforeEach, describe, it } from "node:test";
import { MAP_CRS_CHANGE_EVENT, MAP_DISPLAY_CRS_EVENT } from "../packages/core/src/map-crs";
import { useAppStore } from "../packages/core/src/store";
import {
  DEFAULT_LAYER_STYLE,
  type MapPreferences,
  type MapViewState,
} from "../packages/core/src/types";
import { fitBoundsZoom, isSameReadoutView } from "../packages/map/src/cesium-camera";
import {
  CesiumEngine,
  CESIUM_CAPABILITIES,
  cesiumLongitudes,
  resetPrimaryCesiumBuiltInControlState,
} from "../packages/map/src/cesium-engine";
import type { CesiumControlHost } from "../packages/map/src/cesium-control-host";
import { setPrimaryCesiumControlHost } from "../packages/map/src/cesium-primary-state";

// The globe's camera state machine, which moved out of CesiumCanvas's mount
// effect and into CesiumEngine (issue #2260). It had no coverage while it lived
// in the component — a React effect full of refs — and it is the part that has
// to stay exactly right: it decides which camera moves reach the store, which
// of them mark the project dirty, and when a terrain load may reposition the
// camera. All three are invisible when they break.
//
// The real Cesium engine never loads here (its import in the module under test
// is type-only), so the namespace and widget are faked. The camera *maths* is
// real: readMapViewFromCamera and applyMapViewToCamera run against these fakes,
// so an echo is suppressed by the same tolerance the app uses.

/** A minimal Cesium namespace: just what the camera path touches. */
function makeCesium() {
  const screenSpaceHandlers = new Set<{
    actions: Map<unknown, (event: unknown) => void>;
    destroyed: boolean;
  }>();
  class ScreenSpaceEventHandler {
    actions = new Map<unknown, (event: unknown) => void>();
    destroyed = false;
    constructor(_canvas: unknown) {
      screenSpaceHandlers.add(this);
    }
    setInputAction(action: (event: unknown) => void, type: unknown) {
      this.actions.set(type, action);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      screenSpaceHandlers.delete(this);
    }
  }
  class Cartesian2 {
    constructor(
      public x: number,
      public y: number,
    ) {}
  }
  class Cartesian3 {
    constructor(
      public x: number,
      public y: number,
      public z: number,
    ) {}
    static fromDegrees(lng: number, lat: number, height = 0) {
      // Not a real geodetic conversion — just an invertible encoding, so
      // fromDegrees → fromCartesian round-trips through the fake.
      return new Cartesian3(lng, lat, height);
    }
    static distance(a: { z?: number }, b: { z?: number }) {
      return Math.abs((a.z ?? 0) - (b.z ?? 0));
    }
  }
  class Cartographic {
    constructor(
      public longitude: number,
      public latitude: number,
      public height: number,
    ) {}
    static fromDegrees(lng: number, lat: number, height = 0) {
      return new Cartographic(toRad(lng), toRad(lat), height);
    }
    static fromCartesian(c: { x: number; y: number; z: number }) {
      return new Cartographic(toRad(c.x), toRad(c.y), c.z);
    }
  }
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  class HeadingPitchRange {
    constructor(
      public heading: number,
      public pitch: number,
      public range: number,
    ) {}
  }
  class BoundingSphere {
    constructor(
      public center: unknown,
      public radius: number,
    ) {}
  }
  return {
    Cartesian2,
    Cartesian3,
    Cartographic,
    HeadingPitchRange,
    BoundingSphere,
    ScreenSpaceEventHandler,
    ScreenSpaceEventType: { LEFT_CLICK: "left-click" },
    fireScreenSpace: (type: unknown, event: unknown) => {
      for (const handler of screenSpaceHandlers) handler.actions.get(type)?.(event);
    },
    Ellipsoid: { WGS84: { name: "wgs84" } },
    Matrix4: { IDENTITY: "identity" },
    Rectangle: {
      fromDegrees: (w: number, s: number, e: number, n: number) => ({ w, s, e, n }),
    },
    EllipsoidTerrainProvider: class {
      readonly kind = "ellipsoid";
    },
    // Cesium's own numbering, which the engine compares `scene.mode` against.
    SceneMode: { MORPHING: 0, COLUMBUS_VIEW: 1, SCENE2D: 2, SCENE3D: 3 },
    Math: {
      toRadians: toRad,
      // Cesium's own `Math.toDegrees` throws `DeveloperError` on a missing
      // value rather than returning NaN, which is what turns an unguarded
      // mid-morph camera read into a thrown error instead of a bad number.
      toDegrees: (rad: number) => {
        if (typeof rad !== "number") throw new Error("DeveloperError: radians is required.");
        return (rad * 180) / Math.PI;
      },
    },
    createWorldTerrainAsync: () => Promise.resolve({ kind: "world-terrain" }),
    IonResource: {
      fromAssetId: (assetId: number, options?: { accessToken?: string }) =>
        Promise.resolve({ kind: "ion-resource", assetId, token: options?.accessToken }),
    },
    CesiumTerrainProvider: {
      fromUrl: (resource: unknown) => Promise.resolve({ kind: "ion-terrain", resource }),
    },
  } as unknown as typeof import("@cesium/engine");
}

/** A tiny stand-in for Cesium's Event (addEventListener/removeEventListener). */
function makeEvent() {
  const listeners = new Set<(...args: never[]) => void>();
  return {
    addEventListener: (fn: (...args: never[]) => void) => listeners.add(fn),
    removeEventListener: (fn: (...args: never[]) => void) => listeners.delete(fn),
    emit: (...args: unknown[]) => {
      for (const fn of [...listeners]) (fn as (...a: unknown[]) => void)(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

/**
 * A fake CesiumWidget whose camera can be moved directly. `nudge` is how a test
 * says "the camera is somewhere else now", standing in for whatever Cesium's own
 * navigation would have done, and `fireCanvas` stands in for the raw pointer,
 * wheel, and touch input the engine listens for.
 */
function makeViewer(groundHeight = 0) {
  // Mutable so a test can make terrain *arrive* — a fixed height means the
  // correction's own guard exits before re-applying and the assertion passes
  // whether or not it ran.
  let height = groundHeight;
  let groundPick = true;
  let ellipsoidPick = true;
  const moveEnd = makeEvent();
  const moveStart = makeEvent();
  const tileLoadProgressEvent = makeEvent();
  const morphComplete = makeEvent();
  const canvasListeners = new Map<string, Set<(event: unknown) => void>>();
  const canvas = {
    clientWidth: 800,
    clientHeight: 600,
    width: 800,
    height: 600,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      if (!canvasListeners.has(type)) canvasListeners.set(type, new Set());
      canvasListeners.get(type)?.add(fn);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      canvasListeners.get(type)?.delete(fn);
    },
  };
  const state = { lng: 0, lat: 0, range: 1000, heading: 0, pitch: -Math.PI / 2 };
  const lookAtCount = { n: 0 };
  const postRender = new Set<() => void>();
  const viewer = {
    isDestroyed: () => false,
    canvas,
    terrainProvider: { kind: "initial" } as unknown,
    camera: {
      get positionWC() {
        return { x: state.lng, y: state.lat, z: state.range };
      },
      get positionCartographic() {
        return { longitude: 0, latitude: 0, height: state.range };
      },
      get heading() {
        return state.heading;
      },
      get pitch() {
        return state.pitch;
      },
      direction: { x: 0, y: 1, z: 0 },
      up: { x: 0, y: 0, z: 1 },
      frustum: { fovy: Math.PI / 3 },
      moveEnd,
      moveStart,
      cancelFlight: () => {},
      // applyMapViewToCamera drives these; the fake records the resulting view.
      lookAt: (target: { x: number; y: number; z: number }, hpr: HprLike) => {
        lookAtCount.n++;
        state.lng = target.x;
        state.lat = target.y;
        state.range = hpr.range;
        state.heading = hpr.heading;
        state.pitch = hpr.pitch;
      },
      lookAtTransform: () => {},
      flyTo: (options: { destination?: unknown; duration?: number }) => {
        flights.push(options);
      },
      flyToBoundingSphere: (sphere: { center: CenterLike }, options: FlightOptions) => {
        flights.push({ sphere, ...options });
        // Cesium lands the camera at the requested pose; the fake does it
        // instantly so a following moveEnd reads the destination back.
        state.lng = sphere.center.x;
        state.lat = sphere.center.y;
        state.range = options.offset.range;
        state.heading = options.offset.heading;
        state.pitch = options.offset.pitch;
      },
      getPickRay: () => ({ ray: true }),
      pickEllipsoid: () => (ellipsoidPick ? { x: state.lng, y: state.lat, z: 0 } : undefined),
    },
    scene: {
      canvas,
      // SCENE3D, matching the fake namespace above. Mutable so a test can put
      // the scene mid-morph (or in 2D) the way the scene-mode picker does.
      mode: 3,
      morphComplete,
      // applyView waits on the next rendered frame; Cesium's Event returns
      // the remover from addEventListener, so the fake does too.
      postRender: {
        addEventListener: (fn: () => void) => {
          postRender.add(fn);
          return () => postRender.delete(fn);
        },
      },
      requestRender: () => {},
      verticalExaggeration: 1,
      screenSpaceCameraController: {
        minimumZoomDistance: 0,
        maximumZoomDistance: Infinity,
      },
      globe: {
        ellipsoid: {
          name: "wgs84",
          cartesianToCartographic: makeCesium().Cartographic.fromCartesian,
        },
        tileLoadProgressEvent,
        getHeight: () => height,
        pick: () => (groundPick ? { x: state.lng, y: state.lat, z: height } : undefined),
      },
    },
  };
  const flights: unknown[] = [];
  interface HprLike {
    heading: number;
    pitch: number;
    range: number;
  }
  interface CenterLike {
    x: number;
    y: number;
    z: number;
  }
  interface FlightOptions {
    offset: HprLike;
    duration?: number;
  }
  return {
    // The fake stands in for the CesiumWidget the engine takes, while tests
    // still read the fake's own fields back.
    viewer: viewer as typeof viewer & ConstructorParameters<typeof CesiumEngine>[1],
    setPickHits(ground: boolean, ellipsoid: boolean) {
      groundPick = ground;
      ellipsoidPick = ellipsoid;
    },
    moveEnd,
    moveStart,
    tileLoadProgressEvent,
    morphComplete,
    /** Put the scene in a scene mode, as the scene-mode picker's morph does. */
    setSceneMode(mode: number) {
      viewer.scene.mode = mode;
    },
    /**
     * Make the camera report what Cesium reports mid-morph: `heading` and
     * `pitch` become `undefined`, and `Math.toDegrees` throws on them. Without
     * this the fake would keep answering with numbers and a missing morph guard
     * would pass the test it is supposed to fail.
     */
    breakCameraForMorph() {
      state.heading = undefined as unknown as number;
      state.pitch = undefined as unknown as number;
    },
    flights,
    canvasListeners,
    /** Nudge the camera as if the user had navigated there. */
    nudge(deltaLng: number) {
      state.lng += deltaLng;
    },
    fireCanvas(type: string, event: unknown = {}) {
      for (const fn of canvasListeners.get(type) ?? []) fn(event);
    },
    /** Simulate terrain tiles arriving and raising the ground. */
    setGroundHeight(next: number) {
      height = next;
    },
    /** How many times the camera has been placed by applyMapViewToCamera. */
    get placements() {
      return lookAtCount.n;
    },
  };
}

const VIEW: MapViewState = { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 };

describe("CesiumEngine capabilities", () => {
  it("publishes geographic globe clicks and removes the listener on cleanup", () => {
    const C = makeCesium();
    const fakes = makeViewer();
    const engine = new CesiumEngine(C, fakes.viewer);
    const clicks: [number, number][] = [];
    const unsubscribe = engine.onMapClick((lngLat) => clicks.push(lngLat));
    const fire = (C as unknown as { fireScreenSpace(type: unknown, event: unknown): void })
      .fireScreenSpace;

    fire(C.ScreenSpaceEventType.LEFT_CLICK, { position: { x: 10, y: 20 } });
    assert.deepEqual(clicks, [[0, 0]]);

    unsubscribe();
    fire(C.ScreenSpaceEventType.LEFT_CLICK, { position: { x: 30, y: 40 } });
    assert.deepEqual(clicks, [[0, 0]]);
    engine.destroy();
  });

  it("declares the globe's real surface, and freezes it", () => {
    assert.equal(CESIUM_CAPABILITIES.terrain, true);
    assert.equal(CESIUM_CAPABILITIES.styleSpec, false);
    assert.equal(CESIUM_CAPABILITIES.nativeMapInstance, false);
    assert.ok(Object.isFrozen(CESIUM_CAPABILITIES));
  });

  it("does not let a grid pane mount controls on the primary globe's host", () => {
    // The control host is a singleton owned by the primary map area, so
    // delegating from a pane would mount its control onto a different viewer —
    // or onto nothing when the primary renderer is MapLibre (#2266 review).
    //
    // A registered host is what makes this test mean anything: without one an
    // unguarded addControl would answer `false` too, and the assertion would
    // pass whether or not the guard exists.
    const calls = { added: 0, removed: 0 };
    const host = {
      addControl: () => {
        calls.added++;
        return true;
      },
      removeControl: () => {
        calls.removed++;
      },
    } as unknown as CesiumControlHost;
    setPrimaryCesiumControlHost(host);
    try {
      const fakes = makeViewer();
      const pane = new CesiumEngine(makeCesium(), fakes.viewer, { viewId: "pane-1" });
      assert.equal(pane.addControl({} as never), false);
      pane.removeControl({} as never);
      assert.equal(calls.added, 0, "a pane must not reach the primary host");
      assert.equal(calls.removed, 0, "nor unmount a control it never added");
      // ...and the capability says so, rather than advertising one it refuses.
      assert.equal(pane.capabilities.domControls, false);
      pane.destroy();

      // The primary globe, by contrast, does delegate to the host.
      const primaryFakes = makeViewer();
      const primary = new CesiumEngine(makeCesium(), primaryFakes.viewer);
      assert.equal(primary.addControl({} as never), true);
      assert.equal(calls.added, 1);
      assert.equal(primary.capabilities.domControls, true);
      primary.destroy();
    } finally {
      setPrimaryCesiumControlHost(null);
      resetPrimaryCesiumBuiltInControlState();
    }
    assert.equal(CESIUM_CAPABILITIES.domControls, true, "the primary globe still hosts controls");
  });

  it("reports no MapLibre map and refuses controls, rather than pretending", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    assert.equal(engine.getMap(), null);
    // No control host registered in this test, so there is nowhere to mount:
    // `false` is what callers already read as "not available".
    assert.equal(engine.addControl({} as never), false);
    assert.equal(engine.kind, "cesium");
    engine.destroy();
  });
});

describe("CesiumEngine camera publishing", () => {
  let writes: Array<{ view: MapViewState; markDirty: boolean }>;

  beforeEach(() => {
    writes = [];
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: ((view: MapViewState, markDirty = false) => {
        writes.push({ view, markDirty });
      }) as never,
    } as never);
  });

  it("cancels a running native flight when it places the camera", () => {
    const fakes = makeViewer();
    let cancelled = 0;
    fakes.viewer.camera.cancelFlight = () => {
      cancelled++;
    };
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    // Otherwise a zoom flight still in the air carries the old tilt back.
    assert.equal(cancelled, 1);
    engine.destroy();
  });

  it("still reports a story chapter's arrival when a placement cuts its flight short", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    let arrived = 0;
    engine.applyStoryChapterCamera({ center: [30, 10], zoom: 8 }, "flyTo", false, () => arrived++);
    // Cesium's cancelFlight drops the flight's complete callback.
    engine.applyView(VIEW);
    assert.equal(arrived, 1);
    (fakes.flights.at(-1) as { complete: () => void }).complete();
    assert.equal(arrived, 1);
    engine.destroy();
  });

  it("suppresses the echo of its own applyView", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    // Applying a view is what fires Cesium's moveEnd in the real engine.
    fakes.moveEnd.emit();
    assert.equal(writes.length, 0, "an applied view must not be published back");
    engine.destroy();
  });

  it("does not publish the widget's startup camera before the view is seeded", () => {
    // Regression: a fresh CesiumWidget settles onto its own default camera and
    // fires moveEnd before CesiumCanvas applies the project's view. Publishing
    // that overwrites the stored camera with Cesium's default — the project
    // opens somewhere the user never chose, and switching 2D→3D→2D loses the
    // view. Caught by driving the real app, not by the suite.
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    // No applyView yet: this is the window between construction and the seed.
    fakes.nudge(25);
    fakes.moveEnd.emit();
    assert.equal(writes.length, 0, "an unseeded globe must not publish a camera");
    // Once seeded, publishing resumes normally.
    engine.applyView(VIEW);
    fakes.fireCanvas("wheel");
    fakes.nudge(25);
    fakes.moveEnd.emit();
    assert.equal(writes.length, 1);
    engine.destroy();
  });

  it("publishes a user's own navigation and marks the project dirty", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    fakes.fireCanvas("wheel");
    fakes.nudge(25);
    fakes.moveEnd.emit();
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.markDirty, true);
    engine.destroy();
  });

  it("publishes an autonomous settle without dirtying the project", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    // No input event: a container resize or a terrain settle moved the camera.
    fakes.nudge(25);
    fakes.moveEnd.emit();
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.markDirty, false);
    engine.destroy();
  });

  it("ignores a hover, which is not a camera move", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    // buttons === 0: the pointer is moving but nothing is being dragged. Arming
    // the flag here would let a later autonomous settle consume it and dirty the
    // project.
    fakes.fireCanvas("pointermove", { buttons: 0 });
    fakes.nudge(25);
    fakes.moveEnd.emit();
    assert.equal(writes[0]?.markDirty, false);
    engine.destroy();
  });

  it("syncs a menu-driven camera move without dirtying, matching the 2D map", () => {
    // MapController drives MapLibre's own camera API with no `eventData`, so the
    // resulting moveend has no `originalEvent` and MapCanvas publishes it with
    // markDirty=false. The globe has to agree: identical clicks must not behave
    // differently depending on which renderer is drawing (#2265 review).
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.zoomIn();
    fakes.moveEnd.emit();
    assert.equal(writes.length, 1, "the camera still syncs");
    assert.equal(writes[0]?.markDirty, false, "but it must not flag unsaved changes");
    engine.destroy();
  });

  it("does not dirty the project for a scripted story camera", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.applyStoryChapterCamera({ center: [30, 10], zoom: 8, bearing: 0, pitch: 0 });
    fakes.moveEnd.emit();
    assert.equal(writes.at(-1)?.markDirty, false);
    engine.destroy();
  });

  it("reports story arrival only on successful flight completion and only once", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    let arrived = 0;
    engine.applyStoryChapterCamera({ center: [30, 10], zoom: 8 }, "flyTo", false, () => arrived++);
    assert.equal(arrived, 0);
    const flight = fakes.flights.at(-1) as { complete: () => void };
    flight.complete();
    flight.complete();
    assert.equal(arrived, 1);
    engine.destroy();
  });

  it("drops late story arrivals when paused or replaced", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.restoreLayerStyles = () => assert.fail("pausing must not restore styles");
    let arrived = 0;
    engine.applyStoryChapterCamera({ center: [30, 10], zoom: 8 }, "flyTo", false, () => arrived++);
    const first = fakes.flights.at(-1) as { complete: () => void };
    engine.applyStoryChapterCamera({ center: [31, 11], zoom: 9 }, "flyTo", false, () => arrived++);
    first.complete();
    assert.equal(arrived, 0);
    engine.stopStoryCamera();
    (fakes.flights.at(-1) as { complete: () => void }).complete();
    assert.equal(arrived, 0);
    engine.destroy();
  });

  it("keeps the camera's orientation for a chapter without pitch or bearing", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView({ ...VIEW, bearing: 40, pitch: 30 });
    const before = engine.readView();
    engine.applyStoryChapterCamera({ center: [30, 10], zoom: 8 }, "jumpTo");
    const after = engine.readView();
    assert.ok(Math.abs(after.bearing - before.bearing) < 1e-6, `bearing ${after.bearing}`);
    assert.ok(Math.abs(after.pitch - before.pitch) < 1e-6, `pitch ${after.pitch}`);
    engine.destroy();
  });

  it("stops publishing once destroyed", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.destroy();
    assert.equal(fakes.moveEnd.size, 0, "moveEnd listener must be removed");
    fakes.nudge(25);
    fakes.moveEnd.emit();
    assert.equal(writes.length, 0);
  });
});

describe("CesiumEngine pane publishing", () => {
  it("writes a pane's own camera rather than the shared one", () => {
    const paneWrites: Array<{ id: string; markDirty: boolean }> = [];
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      mapLayout: { rows: 1, cols: 2, syncView: false },
      secondaryMapViews: [
        { id: "pane-1", view: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 } },
      ],
      setMapView: (() => assert.fail("an unsynced pane must not write mapView")) as never,
      setSecondaryMapView: ((id: string, _view: MapViewState, markDirty = false) => {
        paneWrites.push({ id, markDirty });
      }) as never,
    } as never);

    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer, { viewId: "pane-1" });
    engine.applyView(VIEW);
    fakes.fireCanvas("wheel");
    fakes.nudge(25);
    fakes.moveEnd.emit();

    assert.equal(paneWrites.length, 1);
    assert.equal(paneWrites[0]?.id, "pane-1");
    assert.equal(paneWrites[0]?.markDirty, true);
    engine.destroy();
  });
});

describe("CesiumEngine terrain correction", () => {
  const FOLLOW = { keepOnTerrain: true };

  beforeEach(() => {
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: (() => {}) as never,
    } as never);
  });

  it("re-applies the placement once terrain settles at a different height", () => {
    // The camera was placed against the ellipsoid because terrain had not
    // loaded; when it does, the same view has to be re-applied against the real
    // ground or the globe renders too close. The ground must actually *change*
    // for this to mean anything — with a fixed height the correction's own guard
    // exits first and the test passes vacuously (#2265 review).
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView({ ...VIEW, center: [10, 20] });
    const placementsAfterSeed = fakes.placements;
    const seeded = engine.getLastAppliedView();
    // Terrain tiles arrive and raise the ground under the view.
    fakes.setGroundHeight(1200);
    fakes.nudge(40);
    // queued === 0: the tile queue has drained.
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placementsAfterSeed + 1, "the camera must be re-placed");
    assert.deepEqual(engine.getLastAppliedView(), seeded, "re-applied as the same view");
    engine.destroy();
  });

  it("leaves the camera alone while tiles are still loading", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(7);
    assert.equal(fakes.placements, placements, "a non-empty queue must not re-apply");
    engine.destroy();
  });

  it("never yanks a camera the user is driving", () => {
    // A wheel zoom over terrain loads finer tiles mid-gesture. Re-applying the
    // last settled view there would snap the camera back to where the gesture
    // started, and the store would never see the move.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    const placements = fakes.placements;
    fakes.fireCanvas("wheel");
    fakes.setGroundHeight(1200);
    fakes.nudge(40);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements, "the user's camera is authoritative");
    engine.destroy();
  });

  it("never pulls an animated flight back to the last placement (#2878)", () => {
    // A flight streams terrain all along its path, so the tile queue drains
    // mid-air at a new height. Re-applying the seed placement there sent a
    // drop's fly-to-layer (and a Set View) straight back to the seed view.
    for (const fly of [
      (engine: CesiumEngine) => engine.flyTo({ center: [-97.5, 37.5], zoom: 4 }),
      (engine: CesiumEngine) => engine.fitBounds([-125, 25, -70, 50]),
      (engine: CesiumEngine) => engine.zoomIn(),
    ]) {
      const fakes = makeViewer(0);
      const engine = new CesiumEngine(makeCesium(), fakes.viewer);
      engine.applyView({ ...VIEW, zoom: 2 });
      const placements = fakes.placements;
      fly(engine);
      assert.equal(fakes.flights.length, 1, "the flight started");
      fakes.setGroundHeight(-770);
      fakes.tileLoadProgressEvent.emit(0);
      assert.equal(fakes.placements, placements, "the flight's camera is authoritative");
      engine.destroy();
    }
  });

  it("corrects a follow camera once terrain under it settles, but not the store's view", () => {
    // A follow camera that stands still is placed once, often before its terrain
    // has loaded, and nothing else moves it up afterwards.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    const stored = engine.getLastAppliedView();
    const scene = engine.getCesiumScene()!;
    scene.setCameraView!({ center: [10, 20], zoom: 6, bearing: 90, pitch: 0 }, FOLLOW);
    const placements = fakes.placements;
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements, "the ground is where it was");
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the camera is placed again");
    assert.ok(Math.abs(fakes.viewer.camera.heading - Math.PI / 2) < 1e-9, "at the followed view");
    assert.deepEqual(engine.getLastAppliedView(), stored);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "once is enough");
    // The user takes the camera.
    fakes.fireCanvas("wheel");
    fakes.setGroundHeight(1500);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1);
    // The host takes it back: its own view is corrected again, not the followed one.
    scene.setCameraView!({ center: [10, 20], zoom: 6, bearing: 90, pitch: 0 }, FOLLOW);
    engine.applyView(VIEW);
    fakes.setGroundHeight(1800);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.viewer.camera.heading, 0);
    engine.destroy();
  });

  it("lets go of a follow camera that was moved past the engine, but not one Cesium has lifted", () => {
    // Cesium's home button and a plugin's `camera.setView` reach the camera directly.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    const scene = engine.getCesiumScene()!;
    const at = { longitude: 0.1, latitude: 0.2, height: 1000 };
    Object.defineProperty(fakes.viewer.camera, "positionCartographic", { get: () => at });
    scene.setCameraView!({ center: [10, 20], zoom: 6, bearing: 90, pitch: 0 }, FOLLOW);
    let placements = fakes.placements;
    at.height = 4000;
    // The lift itself tilts the local frame that heading and pitch are read in.
    Object.defineProperty(fakes.viewer.camera, "pitch", { get: () => 1e-5 - Math.PI / 2 });
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "a lifted camera is still the plugin's");
    placements = fakes.placements;
    at.longitude = -1.4;
    fakes.setGroundHeight(1500);
    fakes.tileLoadProgressEvent.emit(0);
    at.longitude = 0.1;
    fakes.setGroundHeight(1800);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements, "a moved one is not, also after it comes back");
    engine.destroy();
  });

  it("leaves the camera alone once the plugin has let go of it", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    const scene = engine.getCesiumScene()!;
    scene.setCameraView!({ center: [10, 20], zoom: 6, bearing: 90, pitch: 0 }, FOLLOW);
    scene.releaseCameraView!();
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements);
    engine.destroy();
  });

  it("leaves a camera alone that a plugin placed without asking for the terrain", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.getCesiumScene()!.setCameraView!({ center: [10, 20], zoom: 6, bearing: 0, pitch: 0 });
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements);
    engine.destroy();
  });

  it("corrects a landed flight once terrain under it settles", () => {
    // A flight converts its zoom against the ground loaded when it started, so
    // it can land too close; the landed view is corrected like a placement.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.flyTo({ center: [10, 20], zoom: 6 });
    fakes.moveEnd.emit();
    const landed = engine.getLastAppliedView();
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the landed view is corrected");
    assert.deepEqual(engine.getLastAppliedView(), landed, "re-applied as the landed view");
    engine.destroy();
  });

  it("corrects again after a flight that never moved the camera", () => {
    // Cesium completes a flight with nowhere to go at once and raises no
    // moveStart/moveEnd (a zoom in at max zoom, a reset north on a north-up
    // globe), so the flight's own completion has to end it.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.zoomIn();
    (fakes.flights[0] as { complete: () => void }).complete();
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the placement is corrected again");
    engine.destroy();
  });

  it("corrects again after a flight stopped before it moved", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.fitBounds([-125, 25, -70, 50]);
    engine.stopCamera();
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the placement is corrected again");
    engine.destroy();
  });

  it("skips a rectangle fit mid-morph", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    fakes.setSceneMode(0);
    engine.fitBounds([-125, 25, -70, 50]);
    fakes.setSceneMode(3);
    assert.equal(fakes.flights.length, 0, "no flight mid-morph");
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the placement is still corrected");
    engine.destroy();
  });

  it("frames tiny non-zero footprints from bounds and viewport, including zooming out and high latitudes", () => {
    for (const startZoom of [10, 24]) {
      const fakes = makeViewer(0);
      const engine = new CesiumEngine(makeCesium(), fakes.viewer);
      engine.applyView({ ...VIEW, zoom: startZoom });
      engine.fitBounds([-122.08409, 37.42206, -122.08406, 37.42209]);
      assert.equal(fakes.flights.length, 1);
      const flight = fakes.flights[0] as {
        destination?: unknown;
        sphere?: { center: { x: number; y: number } };
      };
      assert.equal(
        flight.destination,
        undefined,
        "uses bounding-sphere flight rather than Rectangle",
      );
      assert.ok(flight.sphere);
      assert.ok(Math.abs(flight.sphere.center.x - -122.084075) < 1e-6);
      assert.ok(Math.abs(flight.sphere.center.y - 37.422075) < 1e-6);
      fakes.moveEnd.emit();
      assert.ok(
        Math.abs(engine.readView().zoom - 20) < 0.01,
        `expected zoom 20 from startZoom=${startZoom}, got ${engine.readView().zoom}`,
      );
      engine.destroy();
    }

    // High-latitude 10-digit Plus Code cell (~13.9 m tall at 85°N) must zoom out
    // below 19 so the full vertical span fits in a 600 px viewport, and account
    // for camera bearing when rotated on a narrow canvas.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView({ ...VIEW, zoom: 24 });
    engine.fitBounds([0, 85, 0.000125, 85.000125]);
    fakes.moveEnd.emit();
    const highLatZoom = engine.readView().zoom;
    assert.ok(
      highLatZoom > 16 && highLatZoom < 18.2,
      `expected fitting zoom ~17.75, got ${highLatZoom}`,
    );

    // Rotated 90° on a 300x800 canvas: the N-S span maps to the 300 px width.
    Object.assign(fakes.viewer.scene.canvas, { clientWidth: 300, clientHeight: 800 });
    engine.applyView({ ...VIEW, zoom: 24, bearing: 90 });
    engine.fitBounds([0, 85, 0.000125, 85.000125]);
    fakes.moveEnd.emit();
    const rotatedZoom = engine.readView().zoom;
    assert.ok(
      rotatedZoom > 15.5 && rotatedZoom < 17.0,
      `expected rotated fitting zoom ~16.75, got ${rotatedZoom}`,
    );

    // options.maxZoom above 20 remains capped at 20 on tiny footprints.
    Object.assign(fakes.viewer.scene.canvas, { clientWidth: 800, clientHeight: 600 });
    engine.applyView({ ...VIEW, zoom: 10, bearing: 0 });
    engine.fitBounds([-122.08409, 37.42206, -122.08406, 37.42209], { maxZoom: 22 });
    fakes.moveEnd.emit();
    assert.ok(Math.abs(engine.readView().zoom - 20) < 0.01);

    // Unsized canvas (width/height <= 1) falls back to maxZoom instead of zooming far out.
    assert.equal(fitBoundsZoom([0, 85, 0.000125, 85.000125], 1, 1, undefined, 20), 20);
    assert.equal(fitBoundsZoom([0, 85, 0.000125, 85.000125], 0, 0, undefined, 18), 18);
    engine.destroy();
  });

  it("does not start a point fit mid-morph", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    fakes.setSceneMode(0);
    engine.fitBounds([10, 20, 10, 20]);
    fakes.setSceneMode(3);
    assert.equal(fakes.flights.length, 0, "no flight mid-morph");
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the placement is still corrected");
    engine.destroy();
  });

  it("leaves a moving flight's landing to moveEnd", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.flyTo({ center: [10, 20], zoom: 6 });
    fakes.moveStart.emit();
    (fakes.flights[0] as { complete: () => void }).complete();
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements, "still settling: no correction yet");
    engine.destroy();
  });

  it("leaves a flight the user took over to the user", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.flyTo({ center: [10, 20], zoom: 6 });
    fakes.fireCanvas("wheel");
    fakes.moveEnd.emit();
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements, "the user's camera is authoritative");
    engine.destroy();
  });

  it("keeps correcting while a layer fit waits for a flight that never starts", () => {
    // A layer with no bounds in the store hands its fit to the layer sync, which
    // flies only once the layer's Cesium object loads. Until it does, the
    // camera is still on its placement and terrain must still correct it.
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.fitLayer({ id: "not-loaded-yet", type: "3d-tiles", source: {}, metadata: {} } as never);
    assert.equal(fakes.flights.length, 0, "nothing to fly to yet");
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the placement is still corrected");
    engine.destroy();
  });

  it("corrects again once a new placement replaces the flight", () => {
    const fakes = makeViewer(0);
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    engine.fitBounds([-125, 25, -70, 50]);
    engine.applyView({ ...VIEW, center: [10, 20] });
    const placements = fakes.placements;
    fakes.setGroundHeight(1200);
    fakes.tileLoadProgressEvent.emit(0);
    assert.equal(fakes.placements, placements + 1, "the new placement is corrected");
    engine.destroy();
  });

  it("drops the tile listener on destroy", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.destroy();
    assert.equal(fakes.tileLoadProgressEvent.size, 0);
  });
});

describe("CesiumEngine terrain", () => {
  it("routes the Terrain menu and project restore through the terrain engine", async () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    assert.equal(engine.setBuiltInControlVisible("terrain", true), true);
    await Promise.resolve();
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    assert.equal(engine.setBuiltInControlVisible("terrain", false), true);
    assert.equal(engine.isTerrainEnabled(), false);
    assert.notDeepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    engine.destroy();
  });

  it("enables keyless heightmap terrain without Ion credentials", async () => {
    const fakes = makeViewer();
    const cesium = makeCesium();
    Object.assign(cesium, {
      WebMercatorTilingScheme,
      Event,
      Credit,
      TileAvailability,
      TerrainProvider,
    });
    const engine = new CesiumEngine(cesium, fakes.viewer, { worldTerrainAvailable: false });
    assert.equal(engine.setBuiltInControlVisible("terrain", true), true);
    await engine.enableWorldTerrain();
    assert.equal(engine.isTerrainEnabled(), true);
    assert.equal(
      fakes.viewer.terrainProvider.tilingScheme instanceof WebMercatorTilingScheme,
      true,
    );
    engine.destroy();
  });

  it("retries terrain after a failed load", async () => {
    const fakes = makeViewer();
    const cesium = makeCesium();
    let attempts = 0;
    cesium.createWorldTerrainAsync = async () => {
      if (++attempts === 1) throw new Error("temporary network failure");
      return { kind: "world-terrain" } as never;
    };
    const engine = new CesiumEngine(cesium, fakes.viewer);
    await engine.enableWorldTerrain();
    assert.equal(engine.isTerrainEnabled(), false);
    assert.equal(engine.setTerrainEnabled(true), true);
    await Promise.resolve();
    assert.equal(attempts, 2);
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    engine.destroy();
  });

  it("ignores an old failure after a newer terrain request succeeds", async () => {
    const fakes = makeViewer();
    const cesium = makeCesium();
    let rejectFirst!: (error: Error) => void;
    cesium.createWorldTerrainAsync = () =>
      new Promise((_, reject) => {
        rejectFirst = reject;
      });
    const engine = new CesiumEngine(cesium, fakes.viewer);
    const first = engine.enableWorldTerrain();
    engine.setTerrainEnabled(false);
    cesium.createWorldTerrainAsync = async () => ({ kind: "world-terrain" }) as never;
    await engine.enableWorldTerrain();
    rejectFirst(new Error("stale failure"));
    await first;
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    engine.destroy();
  });

  it("swaps in world terrain and reports it enabled", async () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    assert.equal(engine.isTerrainEnabled(), false);
    await engine.enableWorldTerrain();
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    engine.destroy();
  });

  it("does not resurrect terrain the user turned off mid-load", async () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    const pending = engine.enableWorldTerrain();
    engine.setTerrainEnabled(false);
    await pending;
    assert.equal(engine.isTerrainEnabled(), false);
    assert.equal(
      (fakes.viewer.terrainProvider as { kind?: string }).kind,
      "ellipsoid",
      "the disable must win over the in-flight load",
    );
    engine.destroy();
  });

  it("applies vertical exaggeration to the scene", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.setTerrainExaggeration(2.5);
    assert.equal(engine.getTerrainExaggeration(), 2.5);
    assert.equal(fakes.viewer.scene.verticalExaggeration, 2.5);
    engine.destroy();
  });

  it("loads Cesium Ion terrain asset when configured with token", async () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer, {
      ionToken: "tok-123",
      terrainIonAssetId: 2767062,
    });
    assert.equal(engine.getTerrainIonAssetId(), 2767062);
    await engine.enableWorldTerrain();
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, {
      kind: "ion-terrain",
      resource: { kind: "ion-resource", assetId: 2767062, token: "tok-123" },
    });
    engine.destroy();
  });

  it("swapping and clearing Ion terrain asset dynamically updates provider", async () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer, {
      ionToken: "tok-123",
      terrainIonAssetId: 2767062,
    });
    await engine.enableWorldTerrain();
    assert.equal(await engine.setTerrainIonAssetId(39401), true);
    assert.equal(engine.getTerrainIonAssetId(), 39401);
    assert.deepEqual(fakes.viewer.terrainProvider, {
      kind: "ion-terrain",
      resource: { kind: "ion-resource", assetId: 39401, token: "tok-123" },
    });

    // Clearing restores World Terrain
    assert.equal(await engine.setTerrainIonAssetId(null), true);
    assert.equal(engine.getTerrainIonAssetId(), null);
    assert.deepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    engine.destroy();
  });

  it("rejects invalid Ion terrain asset id or missing token", async () => {
    const fakes = makeViewer();
    const engineWithoutToken = new CesiumEngine(makeCesium(), fakes.viewer);
    assert.equal(await engineWithoutToken.setTerrainIonAssetId(2767062), false);

    const engineWithToken = new CesiumEngine(makeCesium(), fakes.viewer, {
      ionToken: "tok-123",
    });
    assert.equal(await engineWithToken.setTerrainIonAssetId(0), false);
    assert.equal(await engineWithToken.setTerrainIonAssetId(-5), false);
    assert.equal(await engineWithToken.setTerrainIonAssetId(1.5), false);
    assert.equal(await engineWithToken.setTerrainIonAssetId(NaN), false);
    engineWithoutToken.destroy();
    engineWithToken.destroy();
  });

  it("restores previous terrain when Ion terrain asset fails to load asynchronously", async () => {
    const fakes = makeViewer();
    const Cesium = makeCesium();
    Cesium.IonResource.fromAssetId = ((assetId: number, options?: { accessToken?: string }) => {
      if (assetId === 999999) return Promise.reject(new Error("Asset not found or inaccessible"));
      return Promise.resolve({ kind: "ion-resource", assetId, token: options?.accessToken });
    }) as never;
    const engine = new CesiumEngine(Cesium, fakes.viewer, {
      ionToken: "tok-123",
      terrainIonAssetId: 2767062,
    });
    await engine.enableWorldTerrain();
    assert.equal(engine.getTerrainIonAssetId(), 2767062);
    assert.equal(engine.isTerrainEnabled(), true);

    // Attempt to set a failing asset
    const success = await engine.setTerrainIonAssetId(999999);
    assert.equal(success, false);
    // Previous asset id is restored
    assert.equal(engine.getTerrainIonAssetId(), 2767062);
    // Terrain remains enabled with restored provider
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, {
      kind: "ion-terrain",
      resource: { kind: "ion-resource", assetId: 2767062, token: "tok-123" },
    });
    engine.destroy();
  });

  it("falls back to World Terrain when a saved Ion asset fails to load", async () => {
    const fakes = makeViewer();
    const Cesium = makeCesium();
    Cesium.IonResource.fromAssetId = (() => Promise.reject(new Error("revoked"))) as never;
    const engine = new CesiumEngine(Cesium, fakes.viewer, {
      ionToken: "tok-123",
      terrainIonAssetId: 2767062,
    });
    assert.equal(await engine.enableWorldTerrain(), true);
    assert.equal(engine.isTerrainEnabled(), true);
    assert.deepEqual(fakes.viewer.terrainProvider, { kind: "world-terrain" });
    engine.destroy();
  });

  it("does not roll back an Ion terrain request a newer one superseded", async () => {
    const fakes = makeViewer();
    const Cesium = makeCesium();
    let rejectSlow: (error: Error) => void = () => {};
    Cesium.IonResource.fromAssetId = ((assetId: number, options?: { accessToken?: string }) =>
      assetId === 111
        ? new Promise((_, reject) => (rejectSlow = reject))
        : Promise.resolve({ kind: "ion-resource", assetId, token: options?.accessToken })) as never;
    const engine = new CesiumEngine(Cesium, fakes.viewer, {
      ionToken: "tok-123",
      terrainIonAssetId: 2767062,
    });
    await engine.enableWorldTerrain();

    const slow = engine.setTerrainIonAssetId(111);
    assert.equal(await engine.setTerrainIonAssetId(222), true);
    rejectSlow(new Error("gone"));
    assert.equal(await slow, false);
    assert.equal(engine.getTerrainIonAssetId(), 222);
    assert.deepEqual(fakes.viewer.terrainProvider, {
      kind: "ion-terrain",
      resource: { kind: "ion-resource", assetId: 222, token: "tok-123" },
    });

    // Turning terrain off while a load fails must not switch it back on.
    const failing = engine.setTerrainIonAssetId(111);
    engine.setTerrainEnabled(false);
    rejectSlow(new Error("gone"));
    assert.equal(await failing, false);
    assert.equal(engine.isTerrainEnabled(), false);
    engine.destroy();
  });

  it("keeps the COG terrain source when clearing it fails to load Ion terrain", async () => {
    const fakes = makeViewer();
    const Cesium = makeCesium();
    Object.assign(Cesium, {
      WebMercatorTilingScheme,
      Event,
      Credit,
      TileAvailability,
      TerrainProvider,
    });
    Cesium.IonResource.fromAssetId = () => Promise.reject(new Error("gone"));
    const engine = new CesiumEngine(Cesium, fakes.viewer, {
      ionToken: "tok-123",
      terrainIonAssetId: 2767062,
    });
    let disposed = false;
    const internals = engine as unknown as {
      cogTerrain: unknown;
      cogTerrainUrl: string | null;
    };
    internals.cogTerrain = { renderTile: () => null, dispose: () => (disposed = true) };
    internals.cogTerrainUrl = "dem.tif";
    await engine.enableWorldTerrain();
    const cogProvider = fakes.viewer.terrainProvider;

    assert.equal(await engine.setTerrainCogSource(null), false);
    assert.equal(engine.hasCustomTerrainSource(), true);
    assert.equal(engine.getTerrainCogSource(), "dem.tif");
    assert.equal(engine.isTerrainEnabled(), true);
    assert.equal(fakes.viewer.terrainProvider, cogProvider);
    assert.equal(disposed, false);
    engine.destroy();
  });

  it("configures Ion asset id without enabling terrain when terrain is disabled", async () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer, {
      ionToken: "tok-123",
    });
    assert.equal(engine.isTerrainEnabled(), false);
    assert.equal(await engine.setTerrainIonAssetId(2767062), true);
    assert.equal(engine.getTerrainIonAssetId(), 2767062);
    assert.equal(engine.isTerrainEnabled(), false);
    engine.destroy();
  });
});

describe("CesiumEngine zoom bounds", () => {
  beforeEach(() => {
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: (() => {}) as never,
    } as never);
  });

  const prefs = (minZoom: number, maxZoom: number) =>
    ({ minZoom, maxZoom, maxPitch: 85, renderWorldCopies: true }) as never;

  it("does not zoom past the project's maxZoom", () => {
    // MapLibre gets this for free: setMaxZoom clamps its whole camera API, so
    // MapController.zoomIn() cannot walk past the preference. Cesium's
    // screenSpaceCameraController limits govern interactive navigation only, so
    // the engine has to clamp the target itself or the same click behaves
    // differently per renderer (#2265 review).
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyMapPreferences(prefs(0, 6));
    engine.applyView({ ...VIEW, zoom: 6 });
    engine.zoomIn();
    assert.ok(engine.readView().zoom <= 6.001, `zoom ran past maxZoom: ${engine.readView().zoom}`);
    engine.destroy();
  });

  it("does not zoom below the project's minZoom", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyMapPreferences(prefs(3, 24));
    engine.applyView({ ...VIEW, zoom: 3 });
    engine.zoomOut();
    assert.ok(
      engine.readView().zoom >= 2.999,
      `zoom fell below minZoom: ${engine.readView().zoom}`,
    );
    engine.destroy();
  });

  it("pulls a camera already past a lowered maxZoom back inside the range", () => {
    // The controller limits bound only user input, so a saved view or a newly
    // lowered maxZoom would otherwise leave the globe outside the range.
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView({ ...VIEW, zoom: 12 });
    engine.applyMapPreferences(prefs(0, 6));
    assert.ok(
      engine.readView().zoom <= 6.001,
      `camera stayed past maxZoom: ${engine.readView().zoom}`,
    );
    engine.destroy();
  });

  it("keeps MapLibre's full range until preferences arrive", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView({ ...VIEW, zoom: 4 });
    engine.zoomIn();
    assert.ok(engine.readView().zoom > 4.5, "an unconfigured project must still zoom");
    engine.destroy();
  });
});

describe("CesiumEngine animation durations", () => {
  beforeEach(() => {
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: (() => {}) as never,
    } as never);
  });

  const durationOf = (flight: unknown) => (flight as { duration?: number }).duration;

  it("matches the 2D map's 300ms orientation resets", () => {
    // Every engine shares ORIENTATION_RESET_MS, so the same click runs at one
    // speed whichever renderer draws (#2265 review).
    for (const reset of ["resetNorth", "resetNorthPitch", "resetPitch"] as const) {
      const fakes = makeViewer();
      const engine = new CesiumEngine(makeCesium(), fakes.viewer);
      engine[reset]();
      assert.equal(durationOf(fakes.flights[0]), 0.3, `${reset} must animate over 300ms`);
      engine.destroy();
    }
  });

  it("finishes a running orientation reset when the other one starts (#4137)", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    type Flight = { offset: { heading: number }; complete: () => void };
    const last = () => fakes.flights.at(-1) as Flight;
    // The fake lands a flight at once, so put the camera back part-way.
    const midFlight = () =>
      fakes.viewer.camera.lookAt(
        { x: 0, y: 0, z: 0 } as never,
        { heading: Math.PI / 4, pitch: -Math.PI / 4, range: 1e6 } as never,
      );
    const resetPitchHeading = () => {
      midFlight();
      engine.resetPitch();
      return last().offset.heading;
    };
    const keepsBearing = (heading: number) => Math.abs(heading - Math.PI / 4) < 1e-6;

    engine.resetNorth();
    assert.equal(resetPitchHeading(), 0, "the bearing reset is carried over");

    last().complete();
    assert.ok(keepsBearing(resetPitchHeading()), "a landed reset is not carried over");

    engine.resetNorth();
    engine.zoomIn();
    assert.ok(keepsBearing(resetPitchHeading()), "nor is one another move cancelled");
    engine.destroy();
  });

  it("matches MapController.flyTo's 800ms default when no duration is given", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.flyTo({ center: [10, 20] });
    assert.equal(durationOf(fakes.flights[0]), 0.8);
    engine.destroy();
  });

  it("honours an explicit duration, converting ms to seconds", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.flyTo({ center: [10, 20], duration: 2500 });
    assert.equal(durationOf(fakes.flights[0]), 2.5);
    engine.destroy();
  });

  it("uses MapLibre's 500ms easeTo default for zoom steps", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.zoomIn();
    assert.equal(durationOf(fakes.flights[0]), 0.5);
    engine.destroy();
  });
});

describe("CesiumEngine framing", () => {
  beforeEach(() => {
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: (() => {}) as never,
    } as never);
  });

  it("flies to a rectangle for fitBounds", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.fitBounds([-10, -5, 10, 5]);
    assert.equal(fakes.flights.length, 1);
    assert.deepEqual((fakes.flights[0] as { destination: unknown }).destination, {
      w: -10,
      s: -5,
      e: 10,
      n: 5,
    });
    engine.destroy();
  });

  it("flies across the antimeridian for an unwrapped extent (#3469)", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    // getLayerBounds reports an Aleutian-to-Maine extent with east past 180;
    // Cesium's Rectangle takes it as west > east.
    engine.fitBounds([172, 18, 293, 72]);
    assert.deepEqual((fakes.flights[0] as { destination: unknown }).destination, {
      w: 172,
      s: 18,
      e: -67,
      n: 72,
    });
    engine.destroy();
  });

  it("wraps extent longitudes for Rectangle.fromDegrees", () => {
    assert.deepEqual(cesiumLongitudes(-180, 180), [-180, 180]);
    assert.deepEqual(cesiumLongitudes(-170, 190), [-180, 180]);
    assert.deepEqual(cesiumLongitudes(172, 293), [172, -67]);
    assert.deepEqual(cesiumLongitudes(-190, -170), [170, -170]);
    assert.deepEqual(cesiumLongitudes(-10, 10), [-10, 10]);
    assert.deepEqual(cesiumLongitudes(172, -67), [172, -67]);
  });

  it("ignores a non-finite extent instead of flying to NaN", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.fitBounds([Number.NaN, 0, 10, 5]);
    assert.equal(fakes.flights.length, 0);
    engine.destroy();
  });

  it("flies to the point for a degenerate, point-sized extent", () => {
    // getLayerBounds on a single-point layer returns a zero-area box. Handing
    // that to Cesium as a Rectangle has no "zoom to fit" and yields a
    // nonsensical camera distance, so it takes the point path instead — the same
    // workaround MapController.fitBounds uses (#2265 review).
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.fitBounds([12, 34, 12, 34]);
    assert.equal(fakes.flights.length, 1);
    const flight = fakes.flights[0] as {
      destination?: unknown;
      sphere?: { center: { x: number } };
    };
    assert.equal(flight.destination, undefined, "must not fly to a zero-area rectangle");
    assert.equal(flight.sphere?.center.x, 12, "flies to the point itself");
    engine.destroy();
  });

  it("frames a layer's own extent", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.fitLayer({
      id: "l1",
      name: "pts",
      type: "geojson",
      visible: true,
      opacity: 1,
      source: {},
      metadata: {},
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: { type: "Point", coordinates: [4, 8] },
          },
        ],
      },
    } as never);
    assert.equal(fakes.flights.length, 1);
    engine.destroy();
  });

  it("frames a CZML selection at its live entity position instead of its table anchor", () => {
    const C = makeCesium();
    const fakes = makeViewer();
    const engine = new CesiumEngine(C, fakes.viewer);
    const layer = {
      id: "satellites",
      name: "Satellites",
      type: "czml",
      visible: true,
      opacity: 1,
      source: {},
      metadata: {},
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "celestrak-25544",
            properties: {},
            geometry: { type: "Point", coordinates: [-120, 10, 0] },
          },
        ],
      },
    } as never;
    const sync = (
      engine as unknown as {
        layerSync: { featurePositions: () => Array<{ x: number; y: number; z: number }> };
      }
    ).layerSync;
    sync.featurePositions = () => [C.Cartesian3.fromDegrees(12, 34, 850_000)];

    engine.highlightFeature(layer, "celestrak-25544", { fit: true });

    assert.equal(fakes.flights.length, 1);
    const flight = fakes.flights[0] as { sphere?: { center: { x: number; y: number } } };
    assert.equal(flight.sphere?.center.x, 12);
    assert.equal(flight.sphere?.center.y, 34);
    engine.destroy();
  });

  it("fits a selection straddling the antimeridian the short way round", () => {
    const C = makeCesium();
    const fakes = makeViewer();
    const engine = new CesiumEngine(C, fakes.viewer);
    const layer = { id: "satellites", name: "Satellites", type: "czml" } as never;
    const sync = (
      engine as unknown as {
        layerSync: { featurePositions: () => Array<{ x: number; y: number; z: number }> };
      }
    ).layerSync;
    sync.featurePositions = () => [
      C.Cartesian3.fromDegrees(179, 10, 850_000),
      C.Cartesian3.fromDegrees(-179, 20, 850_000),
    ];

    engine.highlightFeature(layer, ["a", "b"], { fit: true });

    // A plain min/max would hand Cesium a 358-degree box and frame the globe.
    // `west` greater than `east` is the repo's crossing-rectangle convention.
    assert.deepEqual((fakes.flights[0] as { destination: unknown }).destination, {
      w: 179,
      s: 10,
      e: -179,
      n: 20,
    });
    engine.destroy();
  });

  it("leaves out the widest empty stretch when a selection is scattered", () => {
    const C = makeCesium();
    const fakes = makeViewer();
    const engine = new CesiumEngine(C, fakes.viewer);
    const layer = { id: "satellites", name: "Satellites", type: "czml" } as never;
    const sync = (
      engine as unknown as {
        layerSync: { featurePositions: () => Array<{ x: number; y: number; z: number }> };
      }
    ).layerSync;
    // Three points more than half the globe apart: measuring from any one of
    // them reports 340 degrees, while the arc that actually encloses all three
    // runs 190 degrees eastward from 0, leaving out the 170-degree gap.
    sync.featurePositions = () => [
      C.Cartesian3.fromDegrees(0, 10, 850_000),
      C.Cartesian3.fromDegrees(170, 20, 850_000),
      C.Cartesian3.fromDegrees(-170, 30, 850_000),
    ];

    engine.highlightFeature(layer, ["a", "b", "c"], { fit: true });

    const box = (fakes.flights[0] as { destination: unknown }).destination as {
      w: number;
      s: number;
      e: number;
      n: number;
    };
    assert.equal(box.w, 0);
    assert.equal(box.e, -170);
    // The latitudes round-trip through radians in the fake.
    assert.ok(Math.abs(box.s - 10) < 1e-9);
    assert.ok(Math.abs(box.n - 30) < 1e-9);
    engine.destroy();
  });
});

// --- scene-mode morphs -------------------------------------------------------
// Cesium's scene-mode picker (the globe's 2D/3D/Columbus button, added in
// #2270) does not swap the mode instantly: it runs an animated morph, and for
// its duration the camera is off limits. `Camera.lookAt` and `flyTo` throw
// outright while `scene.mode` is MORPHING, `camera.heading` returns undefined,
// and moveEnd fires repeatedly with intermediate poses. So both halves of the
// camera sync have to stand down until it lands, then publish the native endpoint
// without a second camera move.

const MORPHING = 0;
const SCENE2D = 2;

describe("CesiumEngine scene-mode morphs", () => {
  beforeEach(() => {
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: (() => {}) as never,
    } as never);
  });

  it("does not place the camera while the scene is morphing", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    const before = fakes.placements;
    fakes.setSceneMode(MORPHING);
    engine.applyView({ center: [10, 20], zoom: 8, bearing: 0, pitch: 0 });
    assert.equal(fakes.placements, before, "lookAt throws mid-morph; it must not be called");
    engine.destroy();
  });

  it("does not animate the camera while the scene is morphing", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    fakes.setSceneMode(MORPHING);
    engine.zoomIn();
    assert.equal(fakes.flights.length, 0, "flyTo throws mid-morph; it must not be called");
    engine.destroy();
  });

  it("does not publish the intermediate poses a morph fires", () => {
    // A morph raises moveEnd repeatedly on its way between modes. Publishing
    // those would walk the stored camera through a series of half-projected
    // poses, and each pane following mapView would jump with it.
    const writes: MapViewState[] = [];
    useAppStore.setState({
      setMapView: ((view: MapViewState) => writes.push(view)) as never,
    } as never);
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    fakes.setSceneMode(MORPHING);
    fakes.nudge(30);
    fakes.moveEnd.emit();
    assert.deepEqual(writes, []);
    engine.destroy();
  });

  it("publishes the native morph endpoint without snapping back to the stored camera", () => {
    const writes: MapViewState[] = [];
    useAppStore.setState({ setMapView: ((view: MapViewState) => writes.push(view)) as never });
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    fakes.setSceneMode(SCENE2D);
    fakes.nudge(45);
    const settled = engine.readView();
    const before = fakes.placements;
    fakes.morphComplete.emit();
    assert.equal(fakes.placements, before, "a native morph must not end with a camera placement");
    assert.deepEqual(writes, [settled], "the project follows Cesium's final view");
    assert.deepEqual(
      engine.getLastAppliedView(),
      settled,
      "store echo must not reapply the camera",
    );
    engine.destroy();
  });

  it("clamps the camera into the zoom range once a projection morph lands", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView({ ...VIEW, zoom: 12 });
    fakes.setSceneMode(MORPHING);
    engine.applyMapPreferences({
      minZoom: 0,
      maxZoom: 6,
      maxPitch: 85,
      renderWorldCopies: true,
    } as never);
    fakes.setSceneMode(SCENE2D);
    fakes.morphComplete.emit();
    assert.ok(
      engine.readView().zoom <= 6.001,
      `camera stayed past maxZoom: ${engine.readView().zoom}`,
    );
    engine.destroy();
  });

  it("stops publishing morphs once destroyed", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.destroy();
    const before = fakes.placements;
    fakes.morphComplete.emit();
    assert.equal(fakes.placements, before);
    assert.equal(fakes.morphComplete.size, 0, "the listener must be removed on destroy");
  });
});

// --- built-in controls -------------------------------------------------------
// The globe has no MapLibre map, so none of the built-in controls the Controls
// menu offers exist on it — with one exception. `CesiumCanvas` builds a Cesium
// fullscreen widget and hands it to the engine under the `fullscreen` id
// (#2270), so that one menu row governs something here too. The distinction has
// to be exact: answering `true` for an id the globe cannot honour would move the
// menu's checkmark while nothing on the map changed, which is precisely what the
// `false` return exists to prevent.

describe("CesiumEngine built-in controls", () => {
  /** A control host recording what was mounted and unmounted. */
  function fakeHost() {
    const calls = { added: [] as unknown[], removed: [] as unknown[], positions: [] as string[] };
    const host = {
      addControl: (control: unknown, position: string) => {
        calls.added.push(control);
        calls.positions.push(position);
        return true;
      },
      removeControl: (control: unknown) => {
        calls.removed.push(control);
      },
      setControlPosition: () => true,
    } as unknown as CesiumControlHost;
    return { calls, host };
  }

  it("refuses a built-in control nothing has registered", () => {
    const { calls, host } = fakeHost();
    setPrimaryCesiumControlHost(host);
    try {
      const fakes = makeViewer();
      const engine = new CesiumEngine(makeCesium(), fakes.viewer);
      // Every MapLibre-only control: no globe counterpart, so the menu must be
      // told the toggle did not take.
      assert.equal(engine.setBuiltInControlVisible("navigation", true), false);
      assert.equal(engine.setBuiltInControlVisible("fullscreen", true), false);
      assert.deepEqual(calls.added, []);
      engine.destroy();
    } finally {
      setPrimaryCesiumControlHost(null);
      resetPrimaryCesiumBuiltInControlState();
    }
  });

  it("mounts and unmounts a registered control through the host", () => {
    const { calls, host } = fakeHost();
    setPrimaryCesiumControlHost(host);
    try {
      const fakes = makeViewer();
      const engine = new CesiumEngine(makeCesium(), fakes.viewer);
      const control = { onAdd: () => document.createElement("div"), onRemove: () => {} };
      engine.registerBuiltInControl("fullscreen", control as never);
      // Registration mounts, so the canvas never has to add the control itself.
      assert.deepEqual(calls.added, [control]);

      assert.equal(engine.setBuiltInControlVisible("fullscreen", false), true);
      assert.deepEqual(calls.removed, [control]);
      assert.equal(engine.setBuiltInControlVisible("fullscreen", true), true);
      assert.deepEqual(calls.added, [control, control]);
      // Registering one control must not make the engine claim the others.
      assert.equal(engine.setBuiltInControlVisible("compass", true), false);
      engine.destroy();
    } finally {
      setPrimaryCesiumControlHost(null);
      resetPrimaryCesiumBuiltInControlState();
    }
  });

  it("keeps a grid pane away from the primary globe's controls", () => {
    const { calls, host } = fakeHost();
    setPrimaryCesiumControlHost(host);
    try {
      const fakes = makeViewer();
      const pane = new CesiumEngine(makeCesium(), fakes.viewer, { viewId: "pane-1" });
      const control = { onAdd: () => document.createElement("div"), onRemove: () => {} };
      pane.registerBuiltInControl("fullscreen", control as never);
      // Same guard as `addControl`: the host belongs to the primary map area,
      // so a pane acting on it would toggle a control on a different viewer.
      assert.equal(pane.setBuiltInControlVisible("fullscreen", true), false);
      assert.deepEqual(calls.added, []);
      pane.destroy();
    } finally {
      setPrimaryCesiumControlHost(null);
      resetPrimaryCesiumBuiltInControlState();
    }
  });

  it("remounts a control in the state the last globe gave it", () => {
    const { calls, host } = fakeHost();
    setPrimaryCesiumControlHost(host);
    try {
      const control = { onAdd: () => document.createElement("div"), onRemove: () => {} };
      // A renderer swap away from Cesium and back destroys the engine; the
      // Controls menu and a plugin that moved the control keep their state, so
      // the next engine must not mount the hidden control, and must put the
      // moved one back in its corner, before the menu replays anything.
      const first = new CesiumEngine(makeCesium(), makeViewer().viewer);
      first.registerBuiltInControl("fullscreen", control as never);
      first.registerBuiltInControl("compass", control as never);
      assert.equal(first.setBuiltInControlVisible("fullscreen", false), true);
      assert.equal(first.setBuiltInControlPosition("compass", "bottom-left"), true);
      first.destroy();
      calls.added.length = 0;
      calls.positions.length = 0;

      const second = new CesiumEngine(makeCesium(), makeViewer().viewer);
      second.registerBuiltInControl("fullscreen", control as never);
      assert.deepEqual(calls.added, []);
      second.registerBuiltInControl("compass", control as never);
      assert.deepEqual(calls.added, [control]);
      assert.deepEqual(calls.positions, ["bottom-left"]);
      assert.equal(second.getBuiltInControlPosition("compass"), "bottom-left");
      // The menu's replay is what un-hides it, and that goes through the same path.
      assert.equal(second.setBuiltInControlVisible("fullscreen", true), true);
      assert.deepEqual(calls.added, [control, control]);
      second.destroy();
    } finally {
      setPrimaryCesiumControlHost(null);
      resetPrimaryCesiumBuiltInControlState();
    }
  });

  it("forgets its registrations on destroy", () => {
    const { calls, host } = fakeHost();
    setPrimaryCesiumControlHost(host);
    try {
      const fakes = makeViewer();
      const engine = new CesiumEngine(makeCesium(), fakes.viewer);
      const control = { onAdd: () => document.createElement("div"), onRemove: () => {} };
      engine.registerBuiltInControl("fullscreen", control as never);
      engine.destroy();
      // A late toggle (the app replays control visibility on project load) must
      // not re-mount a control onto a globe that is already gone.
      assert.equal(engine.setBuiltInControlVisible("fullscreen", true), false);
      assert.deepEqual(calls.added, [control]);
    } finally {
      setPrimaryCesiumControlHost(null);
      resetPrimaryCesiumBuiltInControlState();
    }
  });
});

describe("CesiumEngine camera reads during a morph", () => {
  beforeEach(() => {
    useAppStore.setState({
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      setMapView: (() => {}) as never,
    } as never);
  });

  it("reports the last applied view instead of reading a half-morphed camera", () => {
    // Not a nicety. `camera.heading` is `undefined` while the scene is
    // MORPHING, and Cesium's `Math.toDegrees` throws on that rather than
    // returning NaN — so an unguarded read takes its caller down. The callers
    // are ordinary background work: the autosave snapshot, the View menu's
    // zoom-limit check, the status bar.
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    engine.applyView(VIEW);
    fakes.setSceneMode(MORPHING);
    fakes.breakCameraForMorph();
    assert.deepEqual(engine.readView(), VIEW);
    assert.equal(engine.readCameraAltitude(), null);
    engine.destroy();
  });

  it("falls back to the store when a morph starts before any view is applied", () => {
    const fakes = makeViewer();
    const engine = new CesiumEngine(makeCesium(), fakes.viewer);
    fakes.setSceneMode(MORPHING);
    fakes.breakCameraForMorph();
    assert.deepEqual(engine.readView(), useAppStore.getState().mapView);
    engine.destroy();
  });
});

describe("Cesium feature picking", () => {
  async function setup() {
    // Real Cesium entities/properties exercise cloning and material restoration.
    // Only loading and the GPU pick pass are replaced.
    const C = await import("@cesium/engine");
    const f = makeViewer();
    const sources: import("@cesium/engine").CustomDataSource[] = [];
    let picks: unknown[] = [];
    let pickAperture: [number | undefined, number | undefined] = [undefined, undefined];
    let projected: { x: number; y: number } | undefined = { x: 400, y: 300 };
    Object.assign(f.viewer, {
      clock: { currentTime: C.JulianDate.now() },
      dataSources: {
        add: async (ds: import("@cesium/engine").CustomDataSource) => {
          sources.push(ds);
          return ds;
        },
        remove: (ds: import("@cesium/engine").CustomDataSource) => {
          sources.splice(sources.indexOf(ds), 1);
        },
      },
    });
    Object.assign((f.viewer as import("@cesium/engine").CesiumWidget).scene, {
      drillPick: (_point: unknown, _limit?: number, width?: number, height?: number) => {
        pickAperture = [width, height];
        return picks;
      },
      requestRender: () => {},
    });
    const ns = {
      ...makeCesium(),
      Cartesian3: Object.assign(makeCesium().Cartesian3, {
        subtract: C.Cartesian3.subtract,
        magnitude: C.Cartesian3.magnitude,
      }),
      Ray: C.Ray,
      IntersectionTests: { rayEllipsoid: () => undefined },
      Color: C.Color,
      ColorMaterialProperty: C.ColorMaterialProperty,
      ConstantProperty: C.ConstantProperty,
      SceneTransforms: { worldToWindowCoordinates: () => projected },
      GeoJsonDataSource: {
        load: async (data: import("geojson").FeatureCollection) => {
          const ds = new C.CustomDataSource();
          for (const feature of data.features) {
            // Two render entities per feature models a multipart geometry.
            for (let part = 0; part < 2; part++)
              ds.entities.add(
                new C.Entity({
                  id: `${feature.id}-${part}`,
                  properties: feature.properties ?? {},
                  polygon: { material: C.Color.BLUE },
                }),
              );
          }
          return ds;
        },
      },
    };
    const engine = new CesiumEngine(ns as never, f.viewer);
    const layer: import("../packages/core/src/types").GeoLibreLayer = {
      id: "cities",
      name: "Cities",
      type: "geojson",
      source: {},
      metadata: {},
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: 0,
            properties: { name: "Zero", __geolibre_cesium_feature_index: "user value" },
            geometry: {
              type: "MultiPoint",
              coordinates: [
                [0, 0],
                [1, 1],
              ],
            },
          },
          {
            type: "Feature",
            properties: { name: "No id" },
            geometry: { type: "Point", coordinates: [2, 2] },
          },
        ],
      },
    };
    engine.syncLayers([layer]);
    await new Promise((resolve) => setImmediate(resolve));
    return {
      engine,
      layer,
      sources,
      C,
      f,
      pick: (value: unknown[]) => {
        picks = value;
      },
      project: (value: typeof projected) => {
        projected = value;
      },
      pickAperture: () => pickAperture,
    };
  }

  it("returns original geometry and properties, deduplicates multipart picks and preserves zero/index ids", async () => {
    const { engine, sources, layer, pick, project, pickAperture } = await setup();
    const entities = sources[0].entities.values;
    pick([
      { id: entities[0] },
      { id: entities[1] },
      { primitive: { id: entities[2] } },
      { id: {} },
    ]);
    const hits = engine.identifyFeatures([0, 0]);
    assert.deepEqual(pickAperture(), [12, 12], "tiny moving points get a forgiving pick aperture");
    assert.deepEqual(
      hits.map((hit) => hit.featureId),
      ["0", "1"],
    );
    assert.equal(hits[0].geometry, layer.geojson!.features[0].geometry);
    assert.equal(hits[0].properties.__geolibre_cesium_feature_index, "user value");
    assert.deepEqual(engine.identifyFeatures([0, 0], "other"), []);
    project(undefined);
    assert.deepEqual(engine.identifyFeatures([0, 0]), []);
    assert.deepEqual(engine.identifyAtScreen({ x: -1, y: 1 } as never), []);
    engine.destroy();
    assert.deepEqual(engine.identifyFeatures([0, 0]), []);
  });

  it("rejects hidden, removed and replaced entities", async () => {
    const { engine, layer, sources, pick } = await setup();
    pick([{ id: sources[0].entities.values[0] }]);
    engine.syncLayers([{ ...layer, visible: false }]);
    assert.deepEqual(engine.identifyFeatures([0, 0]), []);
    engine.syncLayers([
      { ...layer, geojson: { ...layer.geojson!, features: [...layer.geojson!.features] } },
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(engine.identifyFeatures([0, 0]), []);
    engine.syncLayers([]);
    assert.deepEqual(engine.identifyFeatures([0, 0]), []);
    engine.destroy();
  });

  it("restores exact styles, keeps selection through opacity changes and fits selected features", async () => {
    const { engine, layer, sources, C, f } = await setup();
    const entity = sources[0].entities.values[0];
    const original = entity.polygon;
    engine.highlightFeature(layer, ["0"], { fit: true });
    assert.notEqual(entity.polygon, original);
    assert.equal(f.flights.length, 1);
    engine.clearFeatureHighlight();
    assert.equal(entity.polygon, original);
    engine.highlightFeature(layer, "0");
    engine.syncLayers([{ ...layer, opacity: 0.25 }]);
    engine.clearFeatureHighlight();
    const material = entity.polygon!.material as import("@cesium/engine").ColorMaterialProperty;
    assert.equal(material.color!.getValue(C.JulianDate.now()).alpha, 0.6 * 0.25);
    engine.destroy();
  });
});

it("rejects far-side coordinates before GPU picking, including below-sea-level terrain", async () => {
  const C = await import("@cesium/engine");
  const f = makeViewer();
  const viewer = f.viewer as import("@cesium/engine").CesiumWidget;
  let picks = 0;
  Object.defineProperty(viewer.camera, "positionWC", {
    get: () => C.Cartesian3.fromDegrees(0, 0, 1000000),
  });
  viewer.scene.globe.ellipsoid = C.Ellipsoid.WGS84;
  Object.assign(viewer.scene, {
    drillPick: () => {
      picks++;
      return [];
    },
  });
  const engine = new CesiumEngine(
    {
      ...makeCesium(),
      Cartesian3: C.Cartesian3,
      Ray: C.Ray,
      IntersectionTests: C.IntersectionTests,
      SceneTransforms: { worldToWindowCoordinates: () => new C.Cartesian2(400, 300) },
    } as never,
    f.viewer,
  );
  for (const height of [0, -400]) {
    f.setGroundHeight(height);
    const before = picks;
    engine.identifyFeatures([180, 0]);
    assert.equal(picks, before, "far side must never query the visible features");
    engine.identifyFeatures([0, 0]);
    assert.equal(picks, before + 1, "near side remains pickable");
  }
  f.setSceneMode(C.SceneMode.SCENE2D);
  engine.identifyFeatures([180, 0]);
  assert.equal(picks, 3, "flat views must not use 3D occlusion");
  engine.destroy();
});

describe("Cesium cursor ground picking", () => {
  it("keeps signed terrain elevation, falls back to the ellipsoid, and clears sky/morph hits", () => {
    const C = makeCesium();
    const f = makeViewer(-42);
    const engine = new CesiumEngine(C, f.viewer);
    const point = new C.Cartesian2(400, 300);
    assert.deepEqual(engine.readPointerAtScreen(point), { coordinates: [0, 0], elevation: -42 });
    f.setPickHits(false, true);
    assert.deepEqual(engine.readPointerAtScreen(point), { coordinates: [0, 0], elevation: null });
    f.setPickHits(false, false);
    assert.equal(engine.readPointerAtScreen(point), null);
    f.setPickHits(true, true);
    f.setSceneMode(C.SceneMode.MORPHING);
    assert.equal(engine.readPointerAtScreen(point), null);
    f.setSceneMode(C.SceneMode.SCENE3D);
    assert.equal(engine.readPointerAtScreen(new C.Cartesian2(NaN, 0)), null);
    engine.destroy();
    assert.equal(engine.readPointerAtScreen(point), null);
  });
});

it("reports the projected scene modes and the 3D globe", () => {
  const C = makeCesium();
  const f = makeViewer();
  const engine = new CesiumEngine(C, f.viewer);
  for (const mode of [C.SceneMode.SCENE2D, C.SceneMode.COLUMBUS_VIEW]) {
    f.setSceneMode(mode);
    assert.equal(engine.readProjection(), "mercator");
  }
  f.setSceneMode(C.SceneMode.SCENE3D);
  assert.equal(engine.readProjection(), "globe");
  engine.destroy();
});

it("routes flyTo orientation edits in Columbus view cleanly, clamps zoom, and publishes to mapView", () => {
  const C = makeCesium();
  const f = makeViewer();
  const engine = new CesiumEngine(C, f.viewer);
  const originalSetMapView = useAppStore.getState().setMapView;
  const published: MapViewState[] = [];
  // Seed the camera first so store publication is active.
  useAppStore.setState((s) => ({
    mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
    setMapView: ((view: MapViewState) => {
      published.push(view);
      useAppStore.setState({ mapView: view });
    }) as never,
    ui: { ...s.ui, storymapPresenting: false },
  }));
  try {
    void engine.applyView({ center: [0, 0], zoom: 4, bearing: 0, pitch: 0 });
    engine.applyMapPreferences({
      minZoom: 2,
      maxZoom: 12,
      maxPitch: 60,
      bounds: [-180, -90, 180, 90],
      restrictBounds: false,
      renderWorldCopies: true,
      projection: "mercator",
      terrainEnabled: false,
      scaleUnit: "metric",
    } as unknown as MapPreferences);
    f.setSceneMode(C.SceneMode.COLUMBUS_VIEW);
    class FakeWebMercatorProjection {}
    (C as unknown as { WebMercatorProjection: unknown }).WebMercatorProjection =
      FakeWebMercatorProjection;
    (f.viewer.scene as unknown as { mapProjection: unknown }).mapProjection =
      new FakeWebMercatorProjection();

    // Orientation-only edit places immediately and publishes actual settled view to mapView.
    const flightsBefore = f.flights.length;
    const placementsBefore = f.placements;
    engine.flyTo({ bearing: 45, pitch: 35 });

    assert.equal(f.flights.length, flightsBefore);
    assert.equal(f.placements, placementsBefore + 1);
    assert.ok(Math.abs(f.viewer.camera.heading - C.Math.toRadians(45)) < 1e-6);
    assert.ok(Math.abs(f.viewer.camera.pitch - C.Math.toRadians(35 - 90)) < 1e-6);
    assert.ok(published.length >= 1);
    assert.ok(Math.abs(useAppStore.getState().mapView.bearing - 45) < 0.5);
    assert.ok(Math.abs(useAppStore.getState().mapView.pitch - 35) < 0.5);

    // Combined position + orientation edit animates position with clamped zoom, then applies orientation on arrival.
    const flightsBeforeCombined = f.flights.length;
    const placementsBeforeCombined = f.placements;
    engine.flyTo({ center: [10, 20], zoom: 16, bearing: -30, pitch: 25, duration: 500 });
    assert.equal(f.flights.length, flightsBeforeCombined + 1);
    assert.equal(f.placements, placementsBeforeCombined);
    // Complete the flight -> triggers arrival orientation placement with zoom clamped to maxZoom (12).
    (f.flights[f.flights.length - 1] as { complete?: () => void }).complete?.();
    assert.equal(f.placements, placementsBeforeCombined + 1);
    assert.ok(Math.abs(f.viewer.camera.heading - C.Math.toRadians(-30)) < 1e-6);
    const settledCombined = useAppStore.getState().mapView;
    assert.ok(Math.abs(settledCombined.center[0] - 10) < 0.05, String(settledCombined.center[0]));
    assert.ok(Math.abs(settledCombined.center[1] - 20) < 0.05, String(settledCombined.center[1]));
    assert.ok(Math.abs(settledCombined.zoom - 12) < 0.25, String(settledCombined.zoom));
    assert.ok(Math.abs(settledCombined.bearing - -30) < 0.5, String(settledCombined.bearing));
    assert.ok(Math.abs(settledCombined.pitch - 25) < 0.5, String(settledCombined.pitch));

    // Interrupting a combined Columbus flight with a newer applyView or flyTo
    // must NOT replay the interrupted flight's old destination placement.
    engine.flyTo({ center: [-50, -20], zoom: 6, bearing: 120, pitch: 40, duration: 500 });
    const interruptedFlight = f.flights[f.flights.length - 1] as { complete?: () => void };
    void engine.applyView({ center: [5, 10], zoom: 8, bearing: 15, pitch: 10 });
    // Even if a stale complete callback fires, placementGen rejects it.
    interruptedFlight.complete?.();
    assert.ok(Math.abs(f.viewer.camera.heading - C.Math.toRadians(15)) < 1e-6);
    assert.ok(Math.abs(f.viewer.camera.pitch - C.Math.toRadians(10 - 90)) < 1e-6);

    // Small explicit bearing edit (0 -> 0.06 deg, and 0.0499 -> 0.05 deg) that
    // changes the status bar readout still publishes to mapView even though
    // isSameView treats deltas under 0.1 deg as equal.
    void engine.applyView({ center: [0, 0], zoom: 4, bearing: 0, pitch: 0 });
    useAppStore.setState({ mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 } });
    engine.flyTo({ bearing: 0.06 });
    assert.ok(
      Math.abs(useAppStore.getState().mapView.bearing - 0.06) < 0.01,
      String(useAppStore.getState().mapView.bearing),
    );
    void engine.applyView({ center: [0, 0], zoom: 4, bearing: 0.0499, pitch: 0 });
    useAppStore.setState({ mapView: { center: [0, 0], zoom: 4, bearing: 0.0499, pitch: 0 } });
    engine.flyTo({ bearing: 0.05 });
    assert.ok(
      Math.abs(useAppStore.getState().mapView.bearing - 0.05) < 1e-4,
      String(useAppStore.getState().mapView.bearing),
    );
    // Synced sibling panes using isSameReadoutView adopt small bearing edits
    // while still treating identical poses as echoes.
    assert.equal(
      isSameReadoutView(
        { center: [0, 0], zoom: 4, bearing: 0.06, pitch: 0 },
        { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      ),
      false,
    );
    assert.equal(
      isSameReadoutView(
        { center: [180, 0], zoom: 4, bearing: 0.05, pitch: 0 },
        { center: [-180, 0], zoom: 4, bearing: 0.05, pitch: 0 },
      ),
      true,
    );

    // A pending postRender callback from a programmatic placement must NOT
    // publish a later camera pose after setCameraView supersedes ownership.
    const postRenderListeners: Array<() => void> = [];
    const origAddPostRender = f.viewer.scene.postRender.addEventListener;
    (
      f.viewer.scene.postRender as { addEventListener: (fn: () => void) => () => void }
    ).addEventListener = (fn: () => void) => {
      postRenderListeners.push(fn);
      return () => {};
    };
    try {
      engine.flyTo({ bearing: 20 });
      const beforeSupersede = useAppStore.getState().mapView;
      engine.getCesiumScene()?.setCameraView?.({
        center: [30, 40],
        zoom: 7,
        bearing: 75,
        pitch: 15,
      });
      for (const listener of postRenderListeners.splice(0)) listener();
      assert.deepEqual(useAppStore.getState().mapView, beforeSupersede);
    } finally {
      (
        f.viewer.scene.postRender as { addEventListener: typeof origAddPostRender }
      ).addEventListener = origAddPostRender;
    }

    // Scene capability helpers: Columbus view supports orientation without
    // latitude-scaled altitude; 2D disables orientation; morphing reports busy.
    assert.equal(engine.usesLatitudeScaledAltitude(), false);
    assert.equal(engine.supportsOrientation(), true);
    assert.equal(engine.isMorphing(), false);
    f.setSceneMode(C.SceneMode.SCENE2D);
    assert.equal(engine.supportsOrientation(), false);
    f.setSceneMode(C.SceneMode.MORPHING);
    assert.equal(engine.isMorphing(), true);
    f.setSceneMode(C.SceneMode.SCENE3D);
    assert.equal(engine.usesLatitudeScaledAltitude(), true);
    assert.equal(engine.supportsOrientation(), true);
    assert.equal(engine.isMorphing(), false);
  } finally {
    useAppStore.setState({ setMapView: originalSetMapView });
    engine.destroy();
  }
});

it("dispatches MAP_DISPLAY_CRS_EVENT (not MAP_CRS_CHANGE_EVENT) when a native scene-mode morph completes", () => {
  const C = makeCesium();
  const f = makeViewer();
  const engine = new CesiumEngine(C, f.viewer);
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const target = new EventTarget();
  let displayNotifications = 0;
  let crsNotifications = 0;
  target.addEventListener(MAP_DISPLAY_CRS_EVENT, () => {
    displayNotifications += 1;
  });
  target.addEventListener(MAP_CRS_CHANGE_EVENT, () => {
    crsNotifications += 1;
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: target,
  });
  try {
    f.setSceneMode(C.SceneMode.SCENE2D);
    f.morphComplete.emit();
    assert.equal(displayNotifications, 1);
    assert.equal(crsNotifications, 0);
    assert.equal(engine.readProjection(), "mercator");

    f.setSceneMode(C.SceneMode.SCENE3D);
    f.morphComplete.emit();
    assert.equal(displayNotifications, 2);
    assert.equal(crsNotifications, 0);
    assert.equal(engine.readProjection(), "globe");
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    engine.destroy();
  }
});

it("remembers a hidden control's corner and refuses unregistered/pane controls", () => {
  const positions: string[] = [];
  setPrimaryCesiumControlHost({
    setControlPosition: (_control: unknown, position: string) => {
      positions.push(position);
      return true;
    },
    addControl: (_control: unknown, position: string) => {
      positions.push(position);
      return true;
    },
    removeControl: () => {},
  } as unknown as CesiumControlHost);
  const engine = new CesiumEngine(makeCesium(), makeViewer().viewer);
  const pane = new CesiumEngine(makeCesium(), makeViewer().viewer, { viewId: "pane" });
  try {
    const control = {} as never;
    engine.registerBuiltInControl("fullscreen", control);
    pane.registerBuiltInControl("fullscreen", control);
    assert.equal(engine.setBuiltInControlPosition("compass", "top-left"), false);
    assert.equal(pane.setBuiltInControlPosition("fullscreen", "top-left"), false);
    engine.setBuiltInControlVisible("fullscreen", false);
    assert.equal(engine.setBuiltInControlPosition("fullscreen", "bottom-left"), true);
    assert.equal(engine.getBuiltInControlPosition("fullscreen"), "bottom-left");
    engine.setBuiltInControlVisible("fullscreen", true);
    // Registration mounted it top-right; hiding it then moving it recorded the
    // corner, and un-hiding mounted it there.
    assert.deepEqual(positions, ["top-right", "bottom-left", "bottom-left"]);
  } finally {
    engine.destroy();
    pane.destroy();
    setPrimaryCesiumControlHost(null);
    resetPrimaryCesiumBuiltInControlState();
  }
});

describe("CesiumEngine search result lifecycle", () => {
  async function setup() {
    // Real CPU-side primitive collections exercise Cesium's destroy-on-remove
    // behavior without a WebGL render pass.
    const C = await import("@cesium/engine");
    const f = makeViewer();
    const viewer = f.viewer as import("@cesium/engine").CesiumWidget;
    const primitives = new C.PrimitiveCollection();
    let destroyed = false;
    Object.assign(viewer, { isDestroyed: () => destroyed });
    Object.assign(viewer.scene, {
      primitives,
      requestRender: () => {
        assert.equal(destroyed, false, "cleanup must not touch a destroyed viewer");
      },
    });
    const engine = new CesiumEngine(
      {
        ...makeCesium(),
        Cartesian3: C.Cartesian3,
        Color: C.Color,
        PointPrimitiveCollection: C.PointPrimitiveCollection,
        Primitive: C.Primitive,
        GeometryInstance: C.GeometryInstance,
        PolygonGeometry: C.PolygonGeometry,
        PolygonHierarchy: C.PolygonHierarchy,
        PolylineGeometry: C.PolylineGeometry,
        ColorGeometryInstanceAttribute: C.ColorGeometryInstanceAttribute,
        PerInstanceColorAppearance: C.PerInstanceColorAppearance,
        PolylineColorAppearance: C.PolylineColorAppearance,
      },
      viewer,
    );
    return {
      C,
      engine,
      primitives,
      destroyViewer: () => {
        primitives.destroy();
        destroyed = true;
      },
    };
  }

  it("clears only its own primitives and releases remaining results on engine teardown", async () => {
    const { C, engine, primitives } = await setup();
    const unrelated = primitives.add(new C.Primitive());
    const clearPoint = engine.showSearchResult({ type: "Point", coordinates: [-77.0365, 38.8977] });
    const point = primitives.get(1) as import("@cesium/engine").PointPrimitiveCollection;
    assert.equal(point.length, 1);
    assert.ok(point.get(0).position.equals(C.Cartesian3.fromDegrees(-77.0365, 38.8977)));
    const clearCell = engine.showSearchResult({
      type: "Polygon",
      coordinates: [
        [
          [179, 0],
          [181, 0],
          [181, 1],
          [179, 0],
        ],
      ],
    });
    const fill = primitives.get(2) as import("@cesium/engine").Primitive;
    const line = primitives.get(3) as import("@cesium/engine").Primitive;
    assert.equal(primitives.length, 4);
    clearPoint();
    clearPoint();
    assert.ok(point.isDestroyed());
    assert.equal(primitives.length, 3);
    assert.ok(primitives.contains(unrelated));
    engine.destroy();
    assert.ok(fill.isDestroyed());
    assert.ok(line.isDestroyed());
    assert.equal(primitives.length, 1);
    assert.equal(primitives.get(0), unrelated);
    assert.doesNotThrow(clearCell);
    engine.showSearchResult({ type: "Point", coordinates: [0, 0] })();
    assert.equal(primitives.length, 1);
    primitives.destroy();
  });

  it("allows late disposal after the viewer has already destroyed its primitives", async () => {
    const { engine, primitives, destroyViewer } = await setup();
    const clear = engine.showSearchResult({ type: "Point", coordinates: [0, 0] });
    const point = primitives.get(0) as import("@cesium/engine").PointPrimitiveCollection;
    destroyViewer();
    assert.ok(point.isDestroyed());
    assert.doesNotThrow(clear);
    assert.doesNotThrow(clear);
    assert.doesNotThrow(() => engine.destroy());
  });

  it("drapes polygon highlights on terrain and re-samples point height after terrain tiles load", async () => {
    const C = await import("@cesium/engine");
    const f = makeViewer();
    const viewer = f.viewer as import("@cesium/engine").CesiumWidget;
    const primitives = new C.PrimitiveCollection();
    const tileListeners = new Set<(queued: number) => void>();
    let terrainHeight: number | undefined = undefined;
    let renderRequests = 0;

    Object.assign(viewer, { isDestroyed: () => false });
    Object.assign(viewer.scene, {
      primitives,
      globe: {
        getHeight: () => terrainHeight,
        tileLoadProgressEvent: {
          addEventListener: (fn: (queued: number) => void) => tileListeners.add(fn),
          removeEventListener: (fn: (queued: number) => void) => tileListeners.delete(fn),
        },
      },
      requestRender: () => {
        renderRequests += 1;
      },
    });

    class FakeGroundPrimitive {
      destroyed = false;
      constructor(public readonly opts: unknown) {}
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyed = true;
      }
    }
    class FakeGroundPolylinePrimitive extends FakeGroundPrimitive {}
    class FakeGroundPolylineGeometry {
      constructor(public readonly opts: unknown) {}
    }

    const engine = new CesiumEngine(
      {
        ...makeCesium(),
        Cartesian3: C.Cartesian3,
        Cartographic: C.Cartographic,
        Color: C.Color,
        PointPrimitiveCollection: C.PointPrimitiveCollection,
        Primitive: C.Primitive,
        GroundPrimitive: FakeGroundPrimitive as unknown as typeof C.GroundPrimitive,
        GroundPolylinePrimitive:
          FakeGroundPolylinePrimitive as unknown as typeof C.GroundPolylinePrimitive,
        GroundPolylineGeometry:
          FakeGroundPolylineGeometry as unknown as typeof C.GroundPolylineGeometry,
        GeometryInstance: C.GeometryInstance,
        PolygonGeometry: C.PolygonGeometry,
        PolygonHierarchy: C.PolygonHierarchy,
        PolylineGeometry: C.PolylineGeometry,
        ColorGeometryInstanceAttribute: C.ColorGeometryInstanceAttribute,
        PerInstanceColorAppearance: C.PerInstanceColorAppearance,
        PolylineColorAppearance: C.PolylineColorAppearance,
      },
      viewer,
    );
    (engine as unknown as { terrainEnabled: boolean }).terrainEnabled = true;

    const listenersBefore = tileListeners.size;
    const clearPoint = engine.showSearchResult({ type: "Point", coordinates: [-115.14, 36.17] });
    const points = primitives.get(0) as import("@cesium/engine").PointPrimitiveCollection;
    assert.ok(points.get(0).position.equals(C.Cartesian3.fromDegrees(-115.14, 36.17, 0)));
    assert.equal(tileListeners.size, listenersBefore + 1);

    // Simulate terrain tiles finishing load at 620 m elevation.
    terrainHeight = 620;
    const rendersBefore = renderRequests;
    for (const fn of [...tileListeners]) fn(0);
    assert.ok(points.get(0).position.equals(C.Cartesian3.fromDegrees(-115.14, 36.17, 620)));
    assert.ok(renderRequests > rendersBefore);

    clearPoint();
    assert.equal(tileListeners.size, listenersBefore);

    const clearPoly = engine.showSearchResult({
      type: "Polygon",
      coordinates: [
        [
          [-115.2, 36.1],
          [-115.1, 36.1],
          [-115.1, 36.2],
          [-115.2, 36.2],
          [-115.2, 36.1],
        ],
      ],
    });
    assert.ok(primitives.get(0) instanceof FakeGroundPrimitive);
    assert.ok(primitives.get(1) instanceof FakeGroundPolylinePrimitive);
    clearPoly();
    primitives.destroy();
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { CesiumLayerSync } from "../packages/map/src/cesium-layer-sync";
import {
  buildPointCloudCollection,
  classificationColor,
  loadLasPointCloud,
  openCopcSource,
  recolorPointCloudCollection,
  type CopcModule,
  type DecodedPointCloud,
} from "../packages/map/src/cesium-point-cloud";
import type { CesiumSceneHandle } from "../packages/map/src/cesium-engine";
import { ASPRS_CLASSES } from "../packages/plugins/src/plugins/point-cloud-annotation/classes";
import {
  CesiumCuboidOverlay,
  CesiumSelectionHighlight,
  CesiumVectorOverlay,
  createCesiumOffsetProjector,
  hasCesiumTilesetPointCloud,
} from "../packages/plugins/src/plugins/point-cloud-annotation/cesium-backend";
import {
  pointCloudAnnotationPlugin,
  setPointCloudPrelabelRunner,
} from "../packages/plugins/src/plugins/point-cloud-annotation/index";
import {
  PointLabelStore,
  decodeNodeEdits,
} from "../packages/plugins/src/plugins/point-cloud-annotation/label-store";
import {
  resolveExportCrs,
  writeLas,
} from "../packages/plugins/src/plugins/point-cloud-annotation/las-writer";
import { selectPointsInShape } from "../packages/plugins/src/plugins/point-cloud-annotation/selection";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Builds a minimal real LAS 1.2 file (format 2 with RGB + Classification). */
function makeClassifiedLas(
  points: Array<{
    x: number;
    y: number;
    z: number;
    cls: number;
    rgb?: [number, number, number];
  }>,
  wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]',
): Uint8Array {
  const vlrs = [
    { recordId: 2112, body: new TextEncoder().encode(`${wkt}\0`) },
    { recordId: 1, body: new Uint8Array(160) },
  ];
  const headerSize = 227;
  const vlrBytes = vlrs.reduce((n, v) => n + 54 + v.body.byteLength, 0);
  const recordLength = 26;
  const offset = headerSize + vlrBytes;
  const out = new Uint8Array(offset + points.length * recordLength);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("LASF"), 0);
  view.setUint8(24, 1);
  view.setUint8(25, 2);
  view.setUint16(94, headerSize, true);
  view.setUint32(96, offset, true);
  view.setUint32(100, vlrs.length, true);
  view.setUint8(104, 2); // point format 2: XYZ + Classification + RGB
  view.setUint16(105, recordLength, true);
  view.setUint32(107, points.length, true);
  view.setFloat64(131, 0.0001, true);
  view.setFloat64(139, 0.0001, true);
  view.setFloat64(147, 0.01, true);
  let at = headerSize;
  for (const vlr of vlrs) {
    out.set(new TextEncoder().encode("LASF_Projection"), at + 2);
    view.setUint16(at + 18, vlr.recordId, true);
    view.setUint16(at + 20, vlr.body.byteLength, true);
    out.set(vlr.body, at + 54);
    at += 54 + vlr.body.byteLength;
  }
  points.forEach((pt, i) => {
    const base = offset + i * recordLength;
    view.setInt32(base, Math.round(pt.x / 0.0001), true);
    view.setInt32(base + 4, Math.round(pt.y / 0.0001), true);
    view.setInt32(base + 8, Math.round(pt.z / 0.01), true);
    view.setUint8(base + 15, pt.cls & 0x1f);
    const [r, g, b] = pt.rgb ?? [100, 150, 200];
    view.setUint16(base + 20, r << 8, true);
    view.setUint16(base + 22, g << 8, true);
    view.setUint16(base + 24, b << 8, true);
  });
  return out;
}

/** Fake Cesium namespace covering points, polylines, colors, and projection. */
function makeFakeCesium() {
  class Color {
    constructor(
      public red: number,
      public green: number,
      public blue: number,
      public alpha: number,
    ) {}
    withAlpha(alpha: number) {
      return new Color(this.red, this.green, this.blue, alpha);
    }
  }
  class Cartesian2 {
    constructor(
      public x = 0,
      public y = 0,
    ) {}
  }
  class Cartesian3 {
    constructor(
      public x = 0,
      public y = 0,
      public z = 0,
    ) {}
    static fromDegrees(
      lng: number,
      lat: number,
      height = 0,
      _ellipsoid?: unknown,
      result?: Cartesian3,
    ) {
      // Spherical Earth ECEF approximation for realistic horizon dot checks.
      const R = 6378137 + height;
      const rad = Math.PI / 180;
      const lonR = lng * rad;
      const latR = lat * rad;
      const cosLat = Math.cos(latR);
      const out = result ?? new Cartesian3();
      out.x = R * cosLat * Math.cos(lonR);
      out.y = R * cosLat * Math.sin(lonR);
      out.z = R * Math.sin(latR);
      return out;
    }
    static fromRadians(lonR: number, latR: number, height = 0) {
      const R = 6378137 + height;
      const cosLat = Math.cos(latR);
      return new Cartesian3(
        R * cosLat * Math.cos(lonR),
        R * cosLat * Math.sin(lonR),
        R * Math.sin(latR),
      );
    }
    static subtract(a: Cartesian3, b: Cartesian3, result?: Cartesian3) {
      const out = result ?? new Cartesian3();
      out.x = a.x - b.x;
      out.y = a.y - b.y;
      out.z = a.z - b.z;
      return out;
    }
    static dot(a: Cartesian3, b: Cartesian3) {
      return a.x * b.x + a.y * b.y + a.z * b.z;
    }
  }
  class PointPrimitiveCollection {
    show = true;
    modelMatrix: unknown = null;
    points: Array<{
      position: Cartesian3;
      color: Color;
      pixelSize: number;
      show: boolean;
      disableDepthTestDistance?: number;
      outlineColor?: Color;
      outlineWidth?: number;
    }> = [];
    get length() {
      return this.points.length;
    }
    add(options: Record<string, unknown>) {
      const p = { show: true, ...options } as (typeof this.points)[number];
      this.points.push(p);
      return p;
    }
    get(index: number) {
      return this.points[index];
    }
    remove(primitive: unknown) {
      const i = this.points.indexOf(primitive as never);
      if (i >= 0) this.points.splice(i, 1);
      return i >= 0;
    }
    removeAll() {
      this.points.length = 0;
    }
  }
  class PolylineCollection {
    show = true;
    lines: Array<{
      positions: Cartesian3[];
      width: number;
      material: unknown;
    }> = [];
    get length() {
      return this.lines.length;
    }
    add(options: { positions: Cartesian3[]; width: number; material: unknown }) {
      this.lines.push(options);
      return options;
    }
    get(index: number) {
      return this.lines[index];
    }
    removeAll() {
      this.lines.length = 0;
    }
  }
  class EllipsoidTerrainProvider {}

  return {
    Color,
    Cartesian2,
    Cartesian3,
    PointPrimitiveCollection,
    PolylineCollection,
    EllipsoidTerrainProvider,
    SceneMode: { SCENE2D: 2, SCENE3D: 3, COLUMBUS_VIEW: 1 },
    Material: {
      fromType: (type: string, uniforms: Record<string, unknown>) => ({
        type,
        uniforms,
      }),
    },
    Cartographic: {
      fromCartesian: (c: Cartesian3) => ({
        longitude: Math.atan2(c.y, c.x),
        latitude: Math.atan2(c.z, Math.hypot(c.x, c.y)),
      }),
    },
    Matrix4: {
      IDENTITY: { identity: true },
      clone: (m: unknown) => ({ ...(m as object) }),
      fromTranslation: (t: unknown) => ({ translation: t }),
    },
    Math: { toDegrees: (r: number) => (r * 180) / Math.PI },
    SceneTransforms: {
      worldToWindowCoordinates: (
        scene: {
          _project?: (world: Cartesian3) => { x: number; y: number } | undefined;
        },
        world: Cartesian3,
        result?: Cartesian2,
      ) => {
        const pt = scene._project ? scene._project(world) : { x: world.x, y: world.y };
        if (!pt) return undefined;
        const out = result ?? new Cartesian2();
        out.x = pt.x;
        out.y = pt.y;
        return out;
      },
    },
  };
}

function makeFakeViewer(
  Cesium: ReturnType<typeof makeFakeCesium>,
  options: {
    terrain?: boolean;
    cameraLngLatHeight?: [number, number, number];
    project?: (
      world: InstanceType<ReturnType<typeof makeFakeCesium>["Cartesian3"]>,
    ) => { x: number; y: number } | undefined;
  } = {},
) {
  const primitives: unknown[] = [];
  const moveEndListeners: Array<() => void> = [];
  let renderCalls = 0;
  const [camLng, camLat, camHeight] = options.cameraLngLatHeight ?? [-123.07, 44.05, 500];
  const cameraPositionWC = Cesium.Cartesian3.fromDegrees(camLng, camLat, camHeight);
  const viewer = {
    isDestroyed: () => false,
    terrainProvider: options.terrain ? {} : new Cesium.EllipsoidTerrainProvider(),
    clock: { currentTime: {} },
    camera: {
      positionWC: cameraPositionWC,
      moveEnd: {
        addEventListener: (fn: () => void) => moveEndListeners.push(fn),
        removeEventListener: (fn: () => void) => {
          const idx = moveEndListeners.indexOf(fn);
          if (idx >= 0) moveEndListeners.splice(idx, 1);
        },
      },
      computeViewRectangle: () => undefined,
      positionCartographic: { longitude: 0, latitude: 0, height: camHeight },
      frustum: { fovy: Math.PI / 3 },
      pitch: -Math.PI / 2,
    },
    scene: {
      mode: Cesium.SceneMode.SCENE3D,
      canvas: { clientWidth: 800, clientHeight: 600, width: 800, height: 600 },
      primitives: {
        add: (p: unknown) => {
          primitives.push(p);
          return p;
        },
        remove: (p: unknown) => {
          const i = primitives.indexOf(p);
          if (i >= 0) primitives.splice(i, 1);
          return i >= 0;
        },
      },
      requestRender: () => {
        renderCalls++;
      },
      _project: options.project,
    },
    imageryLayers: {
      addImageryProvider: () => ({}),
      remove: () => {},
      raiseToTop: () => {},
    },
    dataSources: { add: async (ds: unknown) => ds, remove: () => {} },
  };
  return {
    viewer,
    primitives,
    moveEndListeners,
    get renderCalls() {
      return renderCalls;
    },
  };
}

function fakeClassifiedCopc(wkt = "PROJCS[test]"): CopcModule {
  const classes = [2, 6, 7, 5, 18]; // includes noise 7 and 18 which are dropped
  return {
    Copc: {
      create: async () => ({
        header: {
          scale: [0.01, 0.01, 0.01],
          offset: [0, 0, 0],
          pointCount: classes.length,
          min: [-123.08, 44.04, 100],
          max: [-123.06, 44.06, 150],
        },
        info: { rootHierarchyPage: { pageOffset: 0, pageLength: 1 } },
        wkt,
      }),
      loadHierarchyPage: async () => ({
        nodes: {
          "0-0-0-0": {
            pointCount: classes.length,
            pointDataOffset: 0,
            pointDataLength: 1,
          },
        },
        pages: {},
      }),
      loadPointDataView: async () => ({
        pointCount: classes.length,
        dimensions: {
          X: {},
          Y: {},
          Z: {},
          Red: {},
          Green: {},
          Blue: {},
          Classification: {},
        },
        getter: (name: string) => (i: number) => {
          if (name === "X") return -123.07 + i * 0.0001;
          if (name === "Y") return 44.05 + i * 0.0001;
          if (name === "Z") return 100 + i * 10;
          if (name === "Classification") return classes[i];
          if (name === "Red") return 20;
          if (name === "Green") return 40;
          return 60;
        },
      }),
    },
  };
}

function makeLayer(patch: Partial<GeoLibreLayer>): GeoLibreLayer {
  return {
    id: "cloud-1",
    name: "Test Cloud",
    type: "lidar",
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...patch,
  };
}

describe("DecodedPointCloud classifications and recoloring", () => {
  it("retains ASPRS classifications and WKT when decoding COPC nodes (skipping noise)", async () => {
    const source = await openCopcSource("https://example.com/a.copc.laz", {
      copc: fakeClassifiedCopc('PROJCS["Test"]'),
      projector: async () => (x, y) => [x, y],
      lazPerf: async () => ({}),
    });
    assert.equal(source.wkt, 'PROJCS["Test"]');
    const node = await source.loadNode("0-0-0-0");
    assert.equal(node.count, 3, "noise classes 7 and 18 are filtered out");
    assert.deepEqual([...node.classifications!], [2, 6, 5]);
    assert.equal(node.wkt, 'PROJCS["Test"]');
  });

  it("retains ASPRS classifications and WKT when decoding plain LAS files", async () => {
    const lasBytes = makeClassifiedLas([
      { x: -123.07, y: 44.05, z: 100, cls: 2 },
      { x: -123.071, y: 44.051, z: 110, cls: 7 }, // noise -> dropped
      { x: -123.072, y: 44.052, z: 120, cls: 6 },
    ]);
    const cloud = await loadLasPointCloud("https://example.com/plain.las", {
      fetchBytes: async () => lasBytes,
      projector: async () => (x, y, z) => [x, y, z],
    });
    assert.equal(cloud.count, 2);
    assert.deepEqual([...cloud.classifications!], [2, 6]);
    assert.ok(cloud.wkt?.includes("WGS 84"));
  });

  it("matches ASPRS_CLASSES colours and recolors PointPrimitiveCollection in place", () => {
    for (const def of ASPRS_CLASSES) {
      assert.deepEqual(classificationColor(def.code), def.color, `class ${def.code}`);
    }
    assert.deepEqual(classificationColor(64, { 64: { color: [10, 20, 30] } }), [10, 20, 30]);

    const Cesium = makeFakeCesium();
    const cloud: DecodedPointCloud = {
      positions: new Float64Array([-123.07, 44.05, 10, -123.07, 44.05, 20]),
      colors: new Uint8Array([10, 20, 30, 40, 50, 60]),
      classifications: new Uint8Array([2, 6]),
      count: 2,
      zMin: 10,
      zMax: 20,
      truncated: false,
    };
    const collection = buildPointCloudCollection(
      Cesium as never,
      cloud,
      0.8,
    ) as unknown as InstanceType<typeof Cesium.PointPrimitiveCollection>;

    // Switch to classification colouring with class 6 hidden.
    recolorPointCloudCollection(collection as never, cloud, "classification", 0.8, {
      6: { color: [255, 165, 0], visible: false },
    });
    const groundColor = classificationColor(2);
    assert.ok(Math.abs(collection.get(0).color.red - groundColor[0] / 255) < 1e-6);
    assert.ok(Math.abs(collection.get(0).color.alpha - 0.8) < 1e-6);
    assert.equal(collection.get(0).show, true);
    assert.equal(collection.get(1).show, false, "hidden class is hidden on the primitive");

    // Restore default RGB colours and visibility.
    recolorPointCloudCollection(collection as never, cloud, "default", 0.8);
    assert.ok(Math.abs(collection.get(0).color.red - 10 / 255) < 1e-6);
    assert.equal(collection.get(1).show, true);
  });
});

describe("CesiumPointCloudBridge", () => {
  it("lists clouds, serves snapshots, pauses streaming, edits classes, and notifies subscribers", async () => {
    const Cesium = makeFakeCesium();
    const { viewer, primitives, moveEndListeners } = makeFakeViewer(Cesium, {
      terrain: false,
    });
    const lasBytes = makeClassifiedLas([
      { x: -123.07, y: 44.05, z: 50, cls: 2 },
      { x: -123.071, y: 44.051, z: 60, cls: 6 },
    ]);
    const sync = new CesiumLayerSync(Cesium as never, viewer as never, () => 15, {
      copcOptions: {
        copc: fakeClassifiedCopc(),
        projector: async () => (x, y) => [x, y],
        lazPerf: async () => ({}),
      },
      lasOptions: {
        fetchBytes: async () => lasBytes,
        projector: async () => (x, y, z) => [x, y, z],
      },
    });

    let notifications = 0;
    const unsubscribe = sync.pointClouds.subscribe(() => {
      notifications++;
    });

    sync.sync([
      makeLayer({
        id: "copc-1",
        name: "Streamed COPC",
        source: { url: "https://example.com/a.copc.laz", altitudeOffset: 5 },
      }),
      makeLayer({
        id: "las-1",
        name: "Plain LAS",
        source: { url: "https://example.com/plain.las", altitudeOffset: 3 },
      }),
    ]);
    for (let i = 0; i < 8; i++) await flush();

    assert.ok(notifications >= 2, "notified when clouds loaded");
    const clouds = sync.pointClouds.listClouds();
    assert.equal(clouds.length, 2);
    assert.equal(clouds[0].id, "copc-1");
    assert.equal(clouds[0].isStreaming, true);
    assert.equal(clouds[0].pointCount, 3);
    assert.equal(clouds[1].id, "las-1");
    assert.equal(clouds[1].isStreaming, false);
    assert.equal(clouds[1].pointCount, 2);

    // Ground offset (-zMin on bare ellipsoid) + altitudeOffset.
    assert.equal(sync.pointClouds.getRenderZOffset("copc-1"), -100 + 5);
    assert.equal(sync.pointClouds.getRenderZOffset("las-1"), -50 + 3);
    assert.equal(sync.pointClouds.getRenderElevationRange("copc-1"), null);

    // Snapshot & classification edit propagation for streamed COPC.
    const copcSnap = sync.pointClouds.getCloudData("copc-1");
    assert.ok(copcSnap);
    assert.equal(copcSnap.pointCount, 3);
    assert.deepEqual(copcSnap.nodeRanges, [{ key: "0-0-0-0", offset: 0, start: 0, count: 3 }]);
    assert.deepEqual([...copcSnap.classifications], [2, 6, 5]);
    assert.equal(copcSnap.ecefPositions.length, 9);
    assert.equal(copcSnap.coordinateOrigin[2], 0);

    // Identify each collection by its known point count rather than primitives
    // insertion order, which depends on async load completion order.
    const collections = primitives as Array<InstanceType<typeof Cesium.PointPrimitiveCollection>>;
    const copcCollection = collections.find((c) => c.length === 3);
    const lasCollection = collections.find((c) => c.length === 2);
    assert.ok(copcCollection, "COPC collection with 3 points is mounted");
    assert.ok(lasCollection, "LAS collection with 2 points is mounted");

    // Switch to classification scheme, edit point 0 to Building (6), apply.
    sync.pointClouds.setColorScheme("copc-1", "classification");
    const building = classificationColor(6);
    copcSnap.classifications[0] = 6;
    copcSnap.applyClassifications();
    assert.ok(
      Math.abs(copcCollection.get(0).color.red - building[0] / 255) < 1e-6 &&
        Math.abs(copcCollection.get(0).color.green - building[1] / 255) < 1e-6,
      "editing snapshot.classifications updates live PointPrimitive.color",
    );

    // Custom class style override on plain LAS cloud.
    const lasSnap = sync.pointClouds.getCloudData("las-1");
    assert.ok(lasSnap);
    assert.deepEqual(lasSnap.nodeRanges, [{ key: "file", offset: 0, start: 0, count: 2 }]);
    sync.pointClouds.setColorScheme("las-1", "classification");
    lasSnap.classifications[1] = 64;
    sync.pointClouds.refreshPointColors("las-1", {
      64: { color: [12, 34, 56] },
    });
    assert.ok(Math.abs(lasCollection.get(1).color.red - 12 / 255) < 1e-6);
    assert.ok(Math.abs(lasCollection.get(1).color.green - 34 / 255) < 1e-6);
    assert.ok(Math.abs(lasCollection.get(1).color.blue - 56 / 255) < 1e-6);

    // Pause / resume streaming.
    const resume = sync.pointClouds.pauseStreaming("copc-1");
    assert.equal(sync.pointClouds.isStreamingLoading("copc-1"), false);
    // Camera moves while paused must not crash or evict.
    for (const fn of moveEndListeners) fn();
    assert.equal(sync.pointClouds.getCloudData("copc-1")?.pointCount, 3);
    resume();

    // Unload notifies subscribers and clears list.
    const beforeRemove = notifications;
    sync.sync([]);
    assert.ok(notifications > beforeRemove);
    assert.deepEqual(sync.pointClouds.listClouds(), []);
    unsubscribe();
    sync.destroy();
  });
});

describe("createCesiumOffsetProjector and selectPointsInShape", () => {
  it("projects visible points, rejects behind-horizon points, and selects inside shapes", () => {
    const Cesium = makeFakeCesium();
    const origin: [number, number, number] = [-123.07, 44.05, 0];
    // Simple local screen projection relative to origin.
    const originWorld = Cesium.Cartesian3.fromDegrees(origin[0], origin[1], 0);
    const { viewer } = makeFakeViewer(Cesium, {
      cameraLngLatHeight: [origin[0], origin[1], 1000],
      project: (world) => ({
        x: 400 + (world.x - originWorld.x) * 0.5,
        y: 300 + (world.z - originWorld.z) * 0.5,
      }),
    });
    const globe = {
      Cesium,
      viewer,
      scene: viewer.scene,
      camera: viewer.camera,
      clock: viewer.clock,
      canvas: viewer.scene.canvas,
      primary: true,
      requestRender: () => viewer.scene.requestRender(),
      registerMovingPointLayer: () => () => {},
      readView: () => ({
        center: [origin[0], origin[1]],
        zoom: 16,
        bearing: 0,
        pitch: 0,
      }),
    } as unknown as CesiumSceneHandle;

    const project = createCesiumOffsetProjector(globe, origin, 0);
    const out = new Float64Array(2);

    // Point at the origin directly under the camera is visible.
    assert.equal(project(0, 0, 10, out), true);
    assert.ok(Number.isFinite(out[0]) && Number.isFinite(out[1]));

    // Antipodal point (180 deg away, opposite side of the globe) is behind the horizon.
    assert.equal(project(180, -88.1, 0, out), false, "far-side point is rejected by horizon test");

    // Feed selectPointsInShape with 3 points: inside box, outside box, behind horizon.
    const cloud = {
      positions: new Float32Array([
        0,
        0,
        10, // inside box near (400, 300)
        0.02,
        0.02,
        10, // far away in screen pixels
        180,
        -88.1,
        10, // far side of globe
      ]),
      classifications: new Uint8Array([2, 2, 2]),
      pointCount: 3,
      zOffset: 0,
    };
    const picked = selectPointsInShape(cloud, project, {
      kind: "rect",
      x0: out[0] - 20,
      y0: out[1] - 20,
      x1: out[0] + 20,
      y1: out[1] + 20,
    });
    assert.deepEqual([...picked], [0]);
  });

  it("keeps a visible elevated point offset from the camera while rejecting globe-occluded points", () => {
    const Cesium = makeFakeCesium();
    const origin: [number, number, number] = [0, 0, 0];
    const { viewer } = makeFakeViewer(Cesium, {
      cameraLngLatHeight: [0, 0, 1000],
      project: (world) => ({ x: world.x * 1e-4, y: world.y * 1e-4 }),
    });
    const globe = {
      Cesium,
      viewer,
      scene: viewer.scene,
      camera: viewer.camera,
      clock: viewer.clock,
      canvas: viewer.scene.canvas,
      primary: true,
      requestRender: () => viewer.scene.requestRender(),
      registerMovingPointLayer: () => () => {},
      readView: () => ({ center: [0, 0], zoom: 10, bearing: 0, pitch: 0 }),
    } as unknown as CesiumSceneHandle;

    const project = createCesiumOffsetProjector(globe, origin, 0);
    const out = new Float64Array(2);

    // 1 deg along the equator at 1,000 m has >750 m line-of-sight clearance above the ellipsoid.
    assert.equal(
      project(1, 0, 1000, out),
      true,
      "visible elevated offset point is not rejected by tangent-plane test",
    );
    // 3 deg along the equator at 1,000 m dips beneath the ellipsoid surface.
    assert.equal(
      project(3, 0, 1000, out),
      false,
      "point occluded by the ellipsoid curvature is rejected",
    );
    // Antipodal point stays rejected.
    assert.equal(project(180, 0, 1000, out), false);
  });
});

describe("Cesium annotation primitive overlays", () => {
  function makeGlobe() {
    const Cesium = makeFakeCesium();
    const fake = makeFakeViewer(Cesium);
    const globe = {
      Cesium,
      viewer: fake.viewer,
      scene: fake.viewer.scene,
      camera: fake.viewer.camera,
      clock: fake.viewer.clock,
      canvas: fake.viewer.scene.canvas,
      primary: true,
      requestRender: () => fake.viewer.scene.requestRender(),
      registerMovingPointLayer: () => () => {},
      readView: () => ({
        center: [-123.07, 44.05],
        zoom: 16,
        bearing: 0,
        pitch: 0,
      }),
    } as unknown as CesiumSceneHandle;
    return { Cesium, fake, globe };
  }

  it("creates, updates, and cleanly disposes CesiumSelectionHighlight", () => {
    const { Cesium, fake, globe } = makeGlobe();
    const highlight = new CesiumSelectionHighlight(globe);
    const data = {
      positions: new Float32Array([0, 0, 10, 0.001, 0.001, 20]),
      coordinateOrigin: [-123.07, 44.05, 0] as [number, number, number],
      pointCount: 2,
    };
    highlight.update(data, Uint32Array.from([0, 1]), -10);
    assert.equal(fake.primitives.length, 1);
    const col = fake.primitives[0] as InstanceType<typeof Cesium.PointPrimitiveCollection>;
    assert.equal(col.length, 2);
    assert.equal(col.get(0).color.red, 1);
    assert.equal(col.get(0).color.green, 1);
    assert.equal(col.get(0).color.blue, 0);
    assert.equal(col.get(0).disableDepthTestDistance, Number.POSITIVE_INFINITY);

    // Updating with fewer points reuses the collection.
    highlight.update(data, Uint32Array.from([1]), -10);
    assert.equal(fake.primitives.length, 1);
    assert.equal(col.length, 1);

    highlight.dispose();
    assert.equal(fake.primitives.length, 0);
  });

  it("creates 12 wireframe edges per cuboid and highlights active cuboid in CesiumCuboidOverlay", () => {
    const { Cesium, fake, globe } = makeGlobe();
    const overlay = new CesiumCuboidOverlay(globe);
    overlay.update(
      [
        {
          id: 1,
          classCode: 6,
          box: { center: [-123.07, 44.05, 10], size: [4, 2, 2], yaw: 0 },
        },
        {
          id: 2,
          classCode: 2,
          box: { center: [-123.071, 44.051, 12], size: [3, 3, 3], yaw: 0.5 },
        },
      ],
      1,
      -10,
    );
    assert.equal(fake.primitives.length, 1);
    const lines = fake.primitives[0] as InstanceType<typeof Cesium.PolylineCollection>;
    assert.equal(lines.length, 24, "12 edges per cuboid");
    assert.equal(lines.get(0).width, 3, "selected cuboid gets wider stroke");
    assert.equal(lines.get(12).width, 2, "unselected cuboid gets default stroke");

    overlay.dispose();
    assert.equal(fake.primitives.length, 0);
  });

  it("renders keypoints, polylines, polygons, and drafts in CesiumVectorOverlay and disposes cleanly", () => {
    const { Cesium, fake, globe } = makeGlobe();
    const overlay = new CesiumVectorOverlay(globe);
    overlay.update(
      [
        { kind: "keypoint", classCode: 6, points: [[-123.07, 44.05, 10]] },
        {
          kind: "polyline",
          classCode: 2,
          points: [
            [-123.07, 44.05, 10],
            [-123.071, 44.051, 11],
          ],
        },
        {
          kind: "polygon",
          classCode: 5,
          points: [
            [-123.07, 44.05, 10],
            [-123.071, 44.05, 10],
            [-123.071, 44.051, 10],
          ],
        },
      ],
      {
        kind: "polyline",
        points: [
          [-123.072, 44.052, 12],
          [-123.073, 44.053, 13],
        ],
      },
      0,
    );
    assert.equal(fake.primitives.length, 2, "PolylineCollection + PointPrimitiveCollection");
    const lines = fake.primitives[0] as InstanceType<typeof Cesium.PolylineCollection>;
    const points = fake.primitives[1] as InstanceType<typeof Cesium.PointPrimitiveCollection>;
    // 1 polyline edge + 3 closed polygon edges + 1 draft edge = 5
    assert.equal(lines.length, 5);
    // 1 keypoint + 2 polyline + 3 polygon + 2 draft = 8
    assert.equal(points.length, 8);

    overlay.dispose();
    assert.equal(fake.primitives.length, 0);
  });
});

describe("pointCloudAnnotationPlugin on Cesium", () => {
  it("activates, starts/finishes a session on a Cesium cloud, and deactivates cleanly", async () => {
    const { document, window } = parseHTML(
      "<html><body><div id='map'></div><div id='panel'></div></body></html>",
    );
    const selectProto = (window as unknown as { HTMLSelectElement: { prototype: object } })
      .HTMLSelectElement.prototype;
    Object.defineProperty(selectProto, "value", {
      configurable: true,
      get(this: HTMLSelectElement) {
        const stored = this.getAttribute("data-test-value");
        if (stored !== null) return stored;
        const first = this.querySelector("option");
        return first ? (first.getAttribute("value") ?? first.textContent ?? "") : "";
      },
      set(this: HTMLSelectElement, value: unknown) {
        this.setAttribute("data-test-value", String(value));
      },
    });
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevOption = globalThis.Option;
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Option: class {
        constructor(text?: string, value?: string) {
          const opt = document.createElement("option");
          opt.textContent = text ?? "";
          if (value !== undefined) opt.setAttribute("value", value);
          return opt;
        }
      },
    });

    try {
      const Cesium = makeFakeCesium();
      const fake = makeFakeViewer(Cesium);
      const sync = new CesiumLayerSync(Cesium as never, fake.viewer as never, () => 15, {
        copcOptions: {
          copc: fakeClassifiedCopc(),
          projector: async () => (x, y) => [x, y],
          lazPerf: async () => ({}),
        },
      });
      sync.sync([
        makeLayer({
          id: "cesium-copc",
          name: "Globe COPC",
          source: { url: "https://example.com/globe.copc.laz" },
        }),
      ]);
      for (let i = 0; i < 8; i++) await flush();

      const globe = {
        Cesium,
        viewer: fake.viewer,
        scene: fake.viewer.scene,
        camera: fake.viewer.camera,
        clock: fake.viewer.clock,
        canvas: fake.viewer.scene.canvas,
        primary: true,
        requestRender: () => fake.viewer.scene.requestRender(),
        registerMovingPointLayer: () => () => {},
        readView: () => ({
          center: [-123.07, 44.05],
          zoom: 15,
          bearing: 0,
          pitch: 0,
        }),
        pointClouds: sync.pointClouds,
      } as unknown as CesiumSceneHandle;

      const mapContainer = document.getElementById("map")!;
      const canvas = document.createElement("canvas");
      mapContainer.append(canvas);
      const inert = () => {
        let enabled = true;
        return {
          isEnabled: () => enabled,
          disable: () => {
            enabled = false;
          },
          enable: () => {
            enabled = true;
          },
        };
      };
      const dragPan = inert();
      const controlMapFacade = {
        getContainer: () => mapContainer,
        getCanvasContainer: () => mapContainer,
        getCanvas: () => canvas,
        dragPan,
        boxZoom: inert(),
        doubleClickZoom: inert(),
        scrollZoom: inert(),
        dragRotate: inert(),
        touchZoomRotate: inert(),
        keyboard: inert(),
      };

      const panelHost = document.getElementById("panel")!;
      let panelCleanup: (() => void) | void;
      const app = {
        getMap: () => null,
        getMapboxMap: () => null,
        getCesiumControlMap: () => controlMapFacade as never,
        getCesiumScene: () => globe,
        registerRightPanel: (spec: { render: (el: HTMLElement) => (() => void) | void }) => {
          panelCleanup = spec.render(panelHost);
          return () => {
            panelCleanup?.();
          };
        },
        openRightPanel: () => {},
        closeRightPanel: () => {},
      } as unknown as GeoLibreAppAPI;

      try {
        pointCloudAnnotationPlugin.activate(app);

        const select = panelHost.querySelector("select") as HTMLSelectElement;
        assert.ok(select);
        assert.equal(select.options.length, 1);
        assert.equal(select.options[0].value, "cesium-copc");
        assert.match(select.options[0].textContent ?? "", /Globe COPC/);

        const fullDetailBtn = panelHost.querySelector(
          '[data-testid="pc-annotation-full-detail"]',
        ) as HTMLButtonElement;
        assert.equal(fullDetailBtn.disabled, true);
        assert.equal(fullDetailBtn.hidden, true);

        // Start session.
        const startBtn = panelHost.querySelector(
          '[data-testid="pc-annotation-start"]',
        ) as HTMLButtonElement;
        startBtn.click();
        assert.equal(dragPan.isEnabled(), false, "box tool suspends globe dragPan");
        assert.ok(
          mapContainer.querySelector(".geolibre-pc-annotation-overlay"),
          "SVG selection overlay is mounted on the globe container",
        );

        // End session & deactivate.
        startBtn.click();
        assert.equal(dragPan.isEnabled(), true, "ending session restores dragPan");

        pointCloudAnnotationPlugin.deactivate(app);
        assert.equal(mapContainer.querySelector(".geolibre-pc-annotation-overlay"), null);
        assert.equal(panelHost.children.length, 0);
      } finally {
        pointCloudAnnotationPlugin.deactivate(app);
        sync.destroy();
      }
    } finally {
      Object.assign(globalThis, {
        document: prevDoc,
        window: prevWin,
        HTMLElement: prevHTMLElement,
        Option: prevOption,
      });
    }
  });

  it("detects 3D Tiles point clouds for the read-only globe hint", () => {
    assert.equal(
      hasCesiumTilesetPointCloud([
        makeLayer({
          type: "lidar",
          source: { url: "https://example.com/cloud/tileset.json" },
        }),
      ]),
      true,
    );
    assert.equal(
      hasCesiumTilesetPointCloud([
        makeLayer({
          type: "lidar",
          source: { url: "https://example.com/ept.json" },
        }),
      ]),
      false,
    );
    assert.equal(
      hasCesiumTilesetPointCloud([
        makeLayer({
          type: "lidar",
          source: { url: "https://example.com/a.copc.laz" },
        }),
      ]),
      false,
    );
    // Keep store clean for other tests.
    useAppStore.setState({ layers: [] });
  });

  it("exports COPC heights using the decoder vertical unit for mixed feet/metre compound WKT", async () => {
    const compoundWkt =
      'COMPD_CS["Oregon Lambert ft + NAVD88 m",' +
      'PROJCS["NAD83 / Oregon Lambert (ft)",GEOGCS["NAD83",DATUM["North_American_Datum_1983",' +
      'SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
      'PROJECTION["Lambert_Conformal_Conic_2SP"],PARAMETER["standard_parallel_1",43],' +
      'PARAMETER["standard_parallel_2",45.5],PARAMETER["latitude_of_origin",41.75],' +
      'PARAMETER["central_meridian",-120.5],PARAMETER["false_easting",1312335.958],' +
      'PARAMETER["false_northing",0],UNIT["foot",0.3048]],' +
      'VERT_CS["NAVD88 height",VERT_DATUM["North American Vertical Datum 1988",2005],UNIT["metre",1]]]';

    const Cesium = makeFakeCesium();
    const fake = makeFakeViewer(Cesium);
    const copc = fakeClassifiedCopc(compoundWkt);
    const baseLoad = copc.Copc.loadPointDataView;
    copc.Copc.loadPointDataView = async (...args) => {
      const view = await baseLoad(...args);
      return {
        ...view,
        getter: (name: string) => (name === "Z" ? () => 30 : view.getter(name)),
      };
    };
    const sync = new CesiumLayerSync(Cesium as never, fake.viewer as never, () => 15, {
      copcOptions: {
        copc,
        projector: async () => (x, y) => [x, y],
        lazPerf: async () => ({}),
      },
    });
    sync.sync([
      makeLayer({
        id: "mixed-copc",
        name: "Mixed Units COPC",
        source: { url: "https://example.com/mixed.copc.laz" },
      }),
    ]);
    for (let i = 0; i < 8; i++) await flush();

    const snap = sync.pointClouds.getCloudData("mixed-copc");
    assert.ok(snap);
    assert.equal(snap.verticalScale, 1);
    assert.equal(snap.positions[2], 30);

    // Without verticalScale, resolveExportCrs would scan the full WKT and see foot (0.3048).
    assert.equal(resolveExportCrs(compoundWkt).zFactor, 0.3048);
    assert.equal(resolveExportCrs(compoundWkt, snap.verticalScale).zFactor, 1);

    const bytes = new Uint8Array(writeLas(snap));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const zMin = view.getFloat64(219, true);
    const zMax = view.getFloat64(211, true);
    assert.ok(
      Math.abs(zMin - 30) < 1e-3 && Math.abs(zMax - 30) < 1e-3,
      `exported Z stays 30 m (got ${zMin}..${zMax}), not ~98.4 ft`,
    );
    sync.destroy();
  });

  it("ignores a finished session pre-label result after a new session starts on the same cloud", async () => {
    const { document, window } = parseHTML(
      "<html><body><div id='map'></div><div id='panel'></div></body></html>",
    );
    const selectProto = (window as unknown as { HTMLSelectElement: { prototype: object } })
      .HTMLSelectElement.prototype;
    Object.defineProperty(selectProto, "value", {
      configurable: true,
      get(this: HTMLSelectElement) {
        const stored = this.getAttribute("data-test-value");
        if (stored !== null) return stored;
        const first = this.querySelector("option");
        return first ? (first.getAttribute("value") ?? first.textContent ?? "") : "";
      },
      set(this: HTMLSelectElement, value: unknown) {
        this.setAttribute("data-test-value", String(value));
      },
    });
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevOption = globalThis.Option;
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Option: class {
        constructor(text?: string, value?: string) {
          const opt = document.createElement("option");
          opt.textContent = text ?? "";
          if (value !== undefined) opt.setAttribute("value", value);
          return opt;
        }
      },
    });

    try {
      const Cesium = makeFakeCesium();
      const fake = makeFakeViewer(Cesium);
      const lasBytes = makeClassifiedLas([
        { x: -123.07, y: 44.05, z: 50, cls: 1 },
        { x: -123.071, y: 44.051, z: 60, cls: 1 },
      ]);
      const sync = new CesiumLayerSync(Cesium as never, fake.viewer as never, () => 15, {
        lasOptions: {
          fetchBytes: async () => lasBytes,
          projector: async () => (x, y, z) => [x, y, z],
        },
      });
      sync.sync([
        makeLayer({
          id: "las-prelabel",
          name: "Prelabel LAS",
          source: { url: "https://example.com/prelabel.las" },
        }),
      ]);
      for (let i = 0; i < 8; i++) await flush();

      const globe = {
        Cesium,
        viewer: fake.viewer,
        scene: fake.viewer.scene,
        camera: fake.viewer.camera,
        clock: fake.viewer.clock,
        canvas: fake.viewer.scene.canvas,
        primary: true,
        requestRender: () => fake.viewer.scene.requestRender(),
        registerMovingPointLayer: () => () => {},
        readView: () => ({
          center: [-123.07, 44.05],
          zoom: 15,
          bearing: 0,
          pitch: 0,
        }),
        pointClouds: sync.pointClouds,
      } as unknown as CesiumSceneHandle;

      const mapContainer = document.getElementById("map")!;
      const canvas = document.createElement("canvas");
      mapContainer.append(canvas);
      const inert = () => ({
        isEnabled: () => true,
        disable: () => {},
        enable: () => {},
      });
      const controlMapFacade = {
        getContainer: () => mapContainer,
        getCanvasContainer: () => mapContainer,
        getCanvas: () => canvas,
        dragPan: inert(),
        boxZoom: inert(),
        doubleClickZoom: inert(),
        scrollZoom: inert(),
        dragRotate: inert(),
        touchZoomRotate: inert(),
        keyboard: inert(),
      };
      const panelHost = document.getElementById("panel")!;
      let panelCleanup: (() => void) | void;
      const app = {
        getMap: () => null,
        getMapboxMap: () => null,
        getCesiumControlMap: () => controlMapFacade as never,
        getCesiumScene: () => globe,
        registerRightPanel: (spec: { render: (el: HTMLElement) => (() => void) | void }) => {
          panelCleanup = spec.render(panelHost);
          return () => {
            panelCleanup?.();
          };
        },
        openRightPanel: () => {},
        closeRightPanel: () => {},
      } as unknown as GeoLibreAppAPI;

      let resolveRunner: ((bytes: Uint8Array) => void) | null = null;
      let capturedInput: Uint8Array | null = null;
      setPointCloudPrelabelRunner(async (_toolId, _params, input) => {
        capturedInput = input;
        return new Promise<Uint8Array>((resolve) => {
          resolveRunner = resolve;
        });
      });

      try {
        pointCloudAnnotationPlugin.activate(app);
        const startBtn = panelHost.querySelector(
          '[data-testid="pc-annotation-start"]',
        ) as HTMLButtonElement;
        const prelabelBtn = panelHost.querySelector(
          '[data-testid="pc-annotation-prelabel-run"]',
        ) as HTMLButtonElement;

        // Start session 1 and launch pre-labeling.
        startBtn.click();
        prelabelBtn.click();
        for (let i = 0; i < 4; i++) await flush();
        assert.ok(resolveRunner && capturedInput, "prelabel runner is pending");

        // Finish session 1 and start session 2 on the same cloud before runner finishes.
        startBtn.click();
        startBtn.click();

        // Rewrite all points to Building (6) in the returned LAS output.
        const outBytes = new Uint8Array(capturedInput);
        const view = new DataView(outBytes.buffer);
        const pointOffset = view.getUint32(96, true);
        const recordLength = view.getUint16(105, true);
        const pointCount = Number(view.getBigUint64(247, true));
        for (let i = 0; i < pointCount; i++) {
          view.setUint8(pointOffset + i * recordLength + 16, 6);
        }
        (resolveRunner as unknown as (bytes: Uint8Array) => void)(outBytes);
        for (let i = 0; i < 6; i++) await flush();

        const snap = sync.pointClouds.getCloudData("las-prelabel");
        assert.ok(snap);
        assert.deepEqual(
          [...snap.classifications],
          [1, 1],
          "stale pre-label result did not overwrite the new session",
        );
      } finally {
        setPointCloudPrelabelRunner(null);
        pointCloudAnnotationPlugin.deactivate(app);
        pointCloudAnnotationPlugin.applyProjectState?.(app, undefined);
        sync.destroy();
      }
    } finally {
      Object.assign(globalThis, {
        document: prevDoc,
        window: prevWin,
        HTMLElement: prevHTMLElement,
        Option: prevOption,
      });
    }
  });

  it("replays saved Cesium labels when a cloud loads later with the panel closed", async () => {
    const Cesium = makeFakeCesium();
    const fake = makeFakeViewer(Cesium);
    const sourceUrl = "https://example.com/restored.copc.laz";
    const sync = new CesiumLayerSync(Cesium as never, fake.viewer as never, () => 15, {
      copcOptions: {
        copc: fakeClassifiedCopc(),
        projector: async () => (x, y) => [x, y],
        lazPerf: async () => ({}),
      },
    });
    const globe = {
      Cesium,
      viewer: fake.viewer,
      scene: fake.viewer.scene,
      camera: fake.viewer.camera,
      clock: fake.viewer.clock,
      canvas: fake.viewer.scene.canvas,
      primary: true,
      requestRender: () => fake.viewer.scene.requestRender(),
      registerMovingPointLayer: () => () => {},
      readView: () => ({
        center: [-123.07, 44.05],
        zoom: 15,
        bearing: 0,
        pitch: 0,
      }),
      pointClouds: sync.pointClouds,
    } as unknown as CesiumSceneHandle;
    const app = {
      getMap: () => null,
      getMapboxMap: () => null,
      getCesiumScene: () => globe,
    } as unknown as GeoLibreAppAPI;

    // Encode saved labels for point 0 of root node "0-0-0-0" -> class 6.
    const store = new PointLabelStore();
    store.record(
      sourceUrl,
      {
        classifications: new Uint8Array([6, 6, 5]),
        nodeRanges: [{ key: "0-0-0-0", start: 0, count: 3 }],
      },
      [0],
    );
    const savedState = {
      version: 1,
      sources: store.encode()?.sources ?? [],
    };

    try {
      // Restore project state BEFORE the cloud loads, with the panel closed.
      pointCloudAnnotationPlugin.applyProjectState?.(app, savedState);

      // Now load the cloud asynchronously.
      sync.sync([
        makeLayer({
          id: "restored-copc",
          name: "Restored COPC",
          source: { url: sourceUrl },
        }),
      ]);
      for (let i = 0; i < 8; i++) await flush();

      const snap = sync.pointClouds.getCloudData("restored-copc");
      assert.ok(snap);
      assert.deepEqual(
        [...snap.classifications],
        [6, 6, 5],
        "saved label was replayed onto the late-loading cloud while panel was closed",
      );

      // Clearing project state releases the Cesium subscription so a reloaded cloud keeps its raw classes.
      pointCloudAnnotationPlugin.applyProjectState?.(app, undefined);
      sync.sync([]);
      sync.sync([
        makeLayer({
          id: "restored-copc",
          name: "Restored COPC",
          source: { url: sourceUrl },
        }),
      ]);
      for (let i = 0; i < 8; i++) await flush();
      const reloaded = sync.pointClouds.getCloudData("restored-copc");
      assert.ok(reloaded);
      assert.deepEqual(
        [...reloaded.classifications],
        [2, 6, 5],
        "reloaded cloud keeps original classifications after project state cleared",
      );
    } finally {
      pointCloudAnnotationPlugin.applyProjectState?.(app, undefined);
      sync.destroy();
    }
  });

  it("maps saved labels, full-file exports, and Cesium replays to original indices when noise points precede labelled points", async () => {
    const Cesium = makeFakeCesium();
    const fake = makeFakeViewer(Cesium);

    // 1. Plain LAS: noise points (classes 7 and 18) precede the target point (index 3, class 5).
    const rawLasPoints = [
      { x: -123.07, y: 44.05, z: 50, cls: 2 },
      { x: -123.071, y: 44.051, z: 55, cls: 7 }, // low noise -> dropped on Cesium
      { x: -123.072, y: 44.052, z: 60, cls: 18 }, // high noise -> dropped on Cesium
      { x: -123.073, y: 44.053, z: 65, cls: 5 }, // target point at raw file index 3
    ];
    const lasBytes = makeClassifiedLas(rawLasPoints);

    // Verify preview thinning (stride > 1) also records original file indices.
    const thinned = await loadLasPointCloud("https://example.com/thinned.las", {
      budget: 2,
      fetchBytes: async () => lasBytes,
      projector: async () => (x, y, z) => [x, y, z],
    });
    assert.deepEqual([...thinned.sourceOffsets!], [0]);

    // 2. COPC: noise points at raw node indices 1 (class 7) and 3 (class 18) precede targets 2 and 4.
    const rawCopcClasses = [2, 7, 6, 18, 5];
    const copcWithNoise: CopcModule = {
      Copc: {
        create: async () => ({
          header: {
            scale: [0.01, 0.01, 0.01],
            offset: [0, 0, 0],
            pointCount: rawCopcClasses.length,
            min: [-123.08, 44.04, 100],
            max: [-123.06, 44.06, 150],
          },
          info: { rootHierarchyPage: { pageOffset: 0, pageLength: 1 } },
          wkt: 'PROJCS["Test"]',
        }),
        loadHierarchyPage: async () => ({
          nodes: {
            "0-0-0-0": {
              pointCount: rawCopcClasses.length,
              pointDataOffset: 0,
              pointDataLength: 1,
            },
          },
          pages: {},
        }),
        loadPointDataView: async () => ({
          pointCount: rawCopcClasses.length,
          dimensions: {
            X: {},
            Y: {},
            Z: {},
            Red: {},
            Green: {},
            Blue: {},
            Classification: {},
          },
          getter: (name: string) => (i: number) => {
            if (name === "X") return -123.07 + i * 0.0001;
            if (name === "Y") return 44.05 + i * 0.0001;
            if (name === "Z") return 100 + i * 10;
            if (name === "Classification") return rawCopcClasses[i];
            return 50;
          },
        }),
      },
    };

    const lasUrl = "https://example.com/noise-plain.las";
    const copcUrl = "https://example.com/noise-node.copc.laz";
    const sync = new CesiumLayerSync(Cesium as never, fake.viewer as never, () => 15, {
      lasOptions: {
        fetchBytes: async () => lasBytes,
        projector: async () => (x, y, z) => [x, y, z],
      },
      copcOptions: {
        copc: copcWithNoise,
        projector: async () => (x, y) => [x, y],
        lazPerf: async () => ({}),
      },
    });

    try {
      sync.sync([
        makeLayer({ id: "las-noise", name: "Noise LAS", source: { url: lasUrl } }),
        makeLayer({ id: "copc-noise", name: "Noise COPC", source: { url: copcUrl } }),
      ]);
      for (let i = 0; i < 8; i++) await flush();

      // Plain LAS snapshot records original file offsets [0, 3].
      const lasSnap = sync.pointClouds.getCloudData("las-noise");
      assert.ok(lasSnap);
      assert.deepEqual([...lasSnap.classifications], [2, 5]);
      assert.deepEqual([...lasSnap.sourceOffsets!], [0, 3]);

      // Relabel retained point 1 (original file index 3) to Building (6) and instance 42.
      lasSnap.classifications[1] = 6;
      const lasStore = new PointLabelStore();
      assert.equal(lasStore.record(lasUrl, lasSnap, [1]), 1);
      assert.equal(lasStore.recordInstances(lasUrl, lasSnap, Uint32Array.from([0, 42]), [1]), 1);

      const encodedLas = lasStore.encode();
      assert.ok(encodedLas);
      const lasFileEdits = decodeNodeEdits(
        encodedLas.sources.find((s) => s.url === lasUrl)!.nodes.file,
      );
      assert.deepEqual([...lasFileEdits.entries()], [[3, 6]]);
      const lasInstEdits = decodeNodeEdits(
        encodedLas.instances!.find((s) => s.url === lasUrl)!.nodes.file,
        undefined,
        undefined,
        true,
      );
      assert.deepEqual([...lasInstEdits.entries()], [[3, 42]]);

      // Apply full-file edits directly to a copy of the original LAS 1.2 bytes.
      const exportedLas = new Uint8Array(lasBytes);
      const lasView = new DataView(exportedLas.buffer);
      const pointOffset = lasView.getUint32(96, true);
      const recordLength = lasView.getUint16(105, true);
      for (const [origIndex, code] of lasFileEdits) {
        lasView.setUint8(pointOffset + origIndex * recordLength + 15, code & 0x1f);
      }
      const exportedLasClasses = rawLasPoints.map((_, i) =>
        lasView.getUint8(pointOffset + i * recordLength + 15),
      );
      assert.deepEqual(
        exportedLasClasses,
        [2, 7, 18, 6],
        "plain LAS full-file export relabels original index 3 and leaves noise indices 1 and 2 untouched",
      );

      // Replay onto a fresh Cesium plain LAS snapshot (including an edit targeting dropped noise index 1).
      const replayLasStore = new PointLabelStore();
      replayLasStore.load(encodedLas);
      // Add an edit at dropped noise index 1 (as if saved from 2D) to verify Cesium skips it cleanly.
      replayLasStore.record(
        lasUrl,
        {
          classifications: new Uint8Array([2, 9, 18, 6]),
          nodeRanges: [{ key: "file", start: 0, count: 4 }],
        },
        [1],
      );
      const freshLasClasses = new Uint8Array([2, 5]);
      const freshLasCloud = {
        classifications: freshLasClasses,
        nodeRanges: [{ key: "file", start: 0, count: 2 }],
        sourceOffsets: Uint32Array.from([0, 3]),
      };
      assert.equal(replayLasStore.apply(lasUrl, freshLasCloud), 1);
      assert.deepEqual([...freshLasClasses], [2, 6]);
      const freshLasInstances = new Uint32Array(2);
      assert.equal(replayLasStore.applyInstances(lasUrl, freshLasCloud, freshLasInstances), 1);
      assert.deepEqual([...freshLasInstances], [0, 42]);

      // COPC snapshot records original node offsets [0, 2, 4].
      const copcSnap = sync.pointClouds.getCloudData("copc-noise");
      assert.ok(copcSnap);
      assert.deepEqual([...copcSnap.classifications], [2, 6, 5]);
      assert.deepEqual([...copcSnap.sourceOffsets!], [0, 2, 4]);

      // Relabel retained points 1 (raw 2 -> class 9) and 2 (raw 4 -> class 6).
      copcSnap.classifications[1] = 9;
      copcSnap.classifications[2] = 6;
      const copcStore = new PointLabelStore();
      assert.equal(copcStore.record(copcUrl, copcSnap, [1, 2]), 2);
      const encodedCopc = copcStore.encode();
      assert.ok(encodedCopc);
      const copcNodeEdits = decodeNodeEdits(
        encodedCopc.sources.find((s) => s.url === copcUrl)!.nodes["0-0-0-0"],
      );
      assert.deepEqual(
        [...copcNodeEdits.entries()],
        [
          [2, 9],
          [4, 6],
        ],
      );

      // Apply full-file COPC node edits to all 5 raw points in node "0-0-0-0".
      const exportedCopcClasses = [...rawCopcClasses];
      for (const [origIndex, code] of copcNodeEdits) {
        exportedCopcClasses[origIndex] = code;
      }
      assert.deepEqual(
        exportedCopcClasses,
        [2, 7, 9, 18, 6],
        "COPC full-file export relabels original node indices 2 and 4 and leaves noise indices 1 and 3 untouched",
      );

      // Live Cesium replay via plugin project state onto a freshly reloaded COPC cloud.
      sync.sync([]);
      const globe = {
        Cesium,
        viewer: fake.viewer,
        scene: fake.viewer.scene,
        camera: fake.viewer.camera,
        clock: fake.viewer.clock,
        canvas: fake.viewer.scene.canvas,
        primary: true,
        requestRender: () => fake.viewer.scene.requestRender(),
        registerMovingPointLayer: () => () => {},
        readView: () => ({ center: [-123.07, 44.05], zoom: 15, bearing: 0, pitch: 0 }),
        pointClouds: sync.pointClouds,
      } as unknown as CesiumSceneHandle;
      const app = {
        getMap: () => null,
        getMapboxMap: () => null,
        getCesiumScene: () => globe,
      } as unknown as GeoLibreAppAPI;

      pointCloudAnnotationPlugin.applyProjectState?.(app, encodedCopc);
      sync.sync([makeLayer({ id: "copc-noise", name: "Noise COPC", source: { url: copcUrl } })]);
      for (let i = 0; i < 8; i++) await flush();

      const replayedCopc = sync.pointClouds.getCloudData("copc-noise");
      assert.ok(replayedCopc);
      assert.deepEqual(
        [...replayedCopc.classifications],
        [2, 9, 6],
        "live Cesium replay maps saved original offsets back to the right retained points",
      );
      pointCloudAnnotationPlugin.applyProjectState?.(app, undefined);
    } finally {
      sync.destroy();
    }
  });
});

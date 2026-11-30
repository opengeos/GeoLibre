// Cesium 3D globe backend for the Point Cloud Annotation plugin (issue #3750).
//
// Keeps all Cesium-specific projection, cloud bridge access, and 3D primitive
// overlays (selection highlight, cuboid wireframes, 3D vector lines/points)
// isolated here so the MapLibre + deck.gl path stays untouched and `@cesium/engine`
// is never imported at runtime by `@geolibre/plugins`.

import type {
  CesiumPointCloudBridge,
  CesiumSceneHandle,
  PointCloudClassStyleMap,
} from "@geolibre/map";
import type {
  PointPrimitiveCollection,
  PolylineCollection,
} from "@cesium/engine";
import type { GeoLibreAppAPI } from "../../types";
import { isCesiumHost } from "../style-map";
import { classDefinition, getCustomClasses } from "./classes";
import { CUBOID_EDGES, cuboidCorners, type Cuboid } from "./cuboid";
import type { OffsetProjector } from "./selection";

/** Vertex coordinates in WGS 84 degrees and metres elevation. */
export type CesiumVectorVertex = [number, number, number];

/** Vector annotation kinds rendered on the globe. */
export type CesiumVectorKind = "polyline" | "polygon" | "keypoint";

/** Active cuboid draft/item shape rendered by {@link CesiumCuboidOverlay}. */
export interface CesiumCuboidItem {
  id: number;
  classCode: number;
  box: Cuboid;
}

/** Finished vector item shape rendered by {@link CesiumVectorOverlay}. */
export interface CesiumVectorItem {
  kind: CesiumVectorKind;
  classCode: number;
  points: CesiumVectorVertex[];
}

/**
 * Returns the active Cesium globe handle when the primary renderer is Cesium
 * (not MapLibre or Mapbox), else `null`.
 */
export function getCesiumGlobe(app: GeoLibreAppAPI): CesiumSceneHandle | null {
  return isCesiumHost(app) ? app.getCesiumScene?.() ?? null : null;
}

/**
 * Returns the Cesium point-cloud bridge when running on the Cesium globe and
 * the scene handle exposes one, else `null`.
 */
export function getCesiumPointCloudBridge(
  app: GeoLibreAppAPI
): CesiumPointCloudBridge | null {
  return getCesiumGlobe(app)?.pointClouds ?? null;
}

/**
 * Whether any store layer is a 3D Tiles point cloud (`tileset.json`), which
 * renders via `Cesium3DTileset` and cannot be edited point-by-point.
 */
export function hasCesiumTilesetPointCloud(
  layers: ReadonlyArray<{
    type?: string;
    source?: Record<string, unknown>;
    sourcePath?: string;
  }>
): boolean {
  return layers.some((layer) => {
    if (layer.type !== "lidar") return false;
    const raw =
      (typeof layer.source?.url === "string" && layer.source.url) ||
      (typeof layer.sourcePath === "string" && layer.sourcePath) ||
      "";
    const path = raw.split(/[?#]/)[0].toLowerCase();
    return (
      path.endsWith(".json") &&
      path !== "ept.json" &&
      !path.endsWith("/ept.json")
    );
  });
}

/**
 * Builds the `PointCloudClassStyleMap` sent to the Cesium point-cloud bridge
 * from user-defined custom classes and any hidden classification codes.
 */
export function buildCesiumClassStyles(
  hiddenClasses?: ReadonlySet<number>
): PointCloudClassStyleMap {
  const styles: PointCloudClassStyleMap = {};
  for (const entry of getCustomClasses()) {
    styles[entry.code] = {
      color: [entry.color[0], entry.color[1], entry.color[2]],
      visible: hiddenClasses ? !hiddenClasses.has(entry.code) : true,
    };
  }
  if (hiddenClasses) {
    for (const code of hiddenClasses) {
      if (styles[code]) {
        styles[code].visible = false;
      } else {
        const def = classDefinition(code);
        styles[code] = {
          color: [def.color[0], def.color[1], def.color[2]],
          visible: false,
        };
      }
    }
  }
  return styles;
}

const WGS84_RADII_X = 6378137.0;
const WGS84_RADII_Y = 6378137.0;
const WGS84_RADII_Z = 6356752.314245179;

/**
 * Builds a fast Cesium {@link OffsetProjector} for points stored as
 * `LNGLAT_OFFSETS` (`[dLng, dLat, z]`) from `origin`, matching the signature
 * `selection.ts`, `cuboid-panel.ts`, and `vectors-panel.ts` expect.
 *
 * Points occluded by the ellipsoid in `SCENE3D` or behind the camera return
 * `false` so selection shapes never pick points on the far side of the globe.
 *
 * @param globe - Live Cesium scene handle.
 * @param origin - Cloud coordinate origin `[lng0, lat0, z0]`.
 * @param zOffset - Optional extra vertical shift in metres (defaults to 0 when
 *   callers already add `zOffset` to the passed `z`, as `selectPointsInShape` does).
 */
export function createCesiumOffsetProjector(
  globe: CesiumSceneHandle,
  origin: readonly [number, number, number],
  zOffset = 0
): OffsetProjector {
  const C = globe.Cesium;
  const scene = globe.scene;
  const camera = globe.camera;
  const [lng0, lat0, z0] = origin;
  const extraZ = Number.isFinite(zOffset) ? zOffset : 0;
  const scratchWorld =
    typeof C.Cartesian3 === "function" ? new C.Cartesian3() : undefined;
  const scratchWindow =
    typeof C.Cartesian2 === "function" ? new C.Cartesian2() : undefined;
  const cameraPos = camera?.positionWC;
  const ellipsoidRadii =
    (
      scene as unknown as {
        globe?: { ellipsoid?: { radii?: { x: number; y: number; z: number } } };
      }
    )?.globe?.ellipsoid?.radii ??
    (
      C as unknown as {
        Ellipsoid?: {
          WGS84?: { radii?: { x: number; y: number; z: number } };
        };
      }
    ).Ellipsoid?.WGS84?.radii;
  const invRx = 1 / (ellipsoidRadii?.x || WGS84_RADII_X);
  const invRy = 1 / (ellipsoidRadii?.y || WGS84_RADII_Y);
  const invRz = 1 / (ellipsoidRadii?.z || WGS84_RADII_Z);
  const checkHorizon = Boolean(
    C.SceneMode && scene?.mode === C.SceneMode.SCENE3D && cameraPos
  );
  const isAlive = () => !globe.viewer?.isDestroyed?.();

  return (dLng, dLat, z, out) => {
    if (
      !isAlive() ||
      !scene ||
      !C.Cartesian3?.fromDegrees ||
      !C.SceneTransforms?.worldToWindowCoordinates
    ) {
      return false;
    }
    const world =
      C.Cartesian3.fromDegrees(
        lng0 + dLng,
        lat0 + dLat,
        z0 + z + extraZ,
        undefined,
        scratchWorld
      ) ?? scratchWorld;
    if (!world) return false;
    if (checkHorizon && cameraPos) {
      // Ellipsoid line-of-sight occlusion test in unit-sphere coordinates:
      // reject when the segment from camera to point dips inside the ellipsoid
      // strictly between its endpoints.
      const ax = cameraPos.x * invRx;
      const ay = cameraPos.y * invRy;
      const az = cameraPos.z * invRz;
      const bx = world.x * invRx;
      const by = world.y * invRy;
      const bz = world.z * invRz;
      const dx = bx - ax;
      const dy = by - ay;
      const dz = bz - az;
      const dd = dx * dx + dy * dy + dz * dz;
      if (dd > 0) {
        const t = -(ax * dx + ay * dy + az * dz) / dd;
        if (t > 0 && t < 1) {
          const cx = ax + t * dx;
          const cy = ay + t * dy;
          const cz = az + t * dz;
          if (cx * cx + cy * cy + cz * cz < 1) {
            return false;
          }
        }
      }
    }
    const win = C.SceneTransforms.worldToWindowCoordinates(
      scene,
      world,
      scratchWindow
    );
    if (!win || !Number.isFinite(win.x) || !Number.isFinite(win.y))
      return false;
    out[0] = win.x;
    out[1] = win.y;
    return true;
  };
}

/** Creates a Cesium Color material for a `PolylineCollection` line segment. */
function makeLineMaterial(
  C: CesiumSceneHandle["Cesium"],
  rgb: readonly [number, number, number],
  alpha = 1
): unknown {
  const color = new C.Color(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, alpha);
  if (typeof C.Material?.fromType === "function") {
    return C.Material.fromType("Color", { color });
  }
  return { uniforms: { color } };
}

/**
 * Renders currently selected points as bright yellow primitives over the globe.
 */
export class CesiumSelectionHighlight {
  private collection: PointPrimitiveCollection | null = null;

  constructor(private readonly globe: CesiumSceneHandle) {}

  /** Updates the highlighted point indices; clears the primitive collection when empty. */
  update(
    data: {
      positions: Float32Array;
      coordinateOrigin: readonly [number, number, number];
      pointCount: number;
    },
    indices: Uint32Array,
    zOffset: number
  ): void {
    if (this.globe.viewer?.isDestroyed?.()) return;
    const loaded = Math.min(
      data.pointCount,
      Math.floor(data.positions.length / 3)
    );
    if (indices.length === 0 || loaded === 0) {
      this.clear();
      return;
    }
    const C = this.globe.Cesium;
    if (!this.collection) {
      this.collection = new C.PointPrimitiveCollection();
      this.globe.scene.primitives.add(this.collection);
    } else {
      this.collection.removeAll();
    }
    const [lng0, lat0] = data.coordinateOrigin;
    const lift = Number.isFinite(zOffset) ? zOffset : 0;
    const yellow = new C.Color(1, 1, 0, 1);
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      if (i >= loaded) continue;
      this.collection.add({
        position: C.Cartesian3.fromDegrees(
          lng0 + data.positions[i * 3],
          lat0 + data.positions[i * 3 + 1],
          data.positions[i * 3 + 2] + lift
        ),
        pixelSize: 4,
        color: yellow,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    }
    this.globe.requestRender();
  }

  /** Removes the highlight collection from the scene. */
  clear(): void {
    if (!this.collection) return;
    if (!this.globe.viewer?.isDestroyed?.()) {
      this.globe.scene.primitives.remove(this.collection);
      this.globe.requestRender();
    }
    this.collection = null;
  }

  /** Disposes all Cesium primitives owned by this overlay. */
  dispose(): void {
    this.clear();
  }
}

const ACTIVE_CUBOID_COLOR: readonly [number, number, number] = [250, 204, 21];

/**
 * Renders 3D cuboid wireframes (12 ECEF edges per box) in a Cesium `PolylineCollection`.
 */
export class CesiumCuboidOverlay {
  private collection: PolylineCollection | null = null;

  constructor(private readonly globe: CesiumSceneHandle) {}

  /** Redraws every cuboid wireframe; highlights `selectedId` in yellow. */
  update(
    objects: readonly CesiumCuboidItem[],
    selectedId: number | null,
    zOffset: number
  ): void {
    if (this.globe.viewer?.isDestroyed?.()) return;
    if (objects.length === 0) {
      this.clear();
      return;
    }
    const C = this.globe.Cesium;
    if (!this.collection) {
      this.collection = new C.PolylineCollection();
      this.globe.scene.primitives.add(this.collection);
    } else {
      this.collection.removeAll();
    }
    const lift = Number.isFinite(zOffset) ? zOffset : 0;
    for (const object of objects) {
      const corners = cuboidCorners(object.box).map(([lng, lat, z]) =>
        C.Cartesian3.fromDegrees(lng, lat, z + lift)
      );
      const isSelected = object.id === selectedId;
      const rgb = isSelected
        ? ACTIVE_CUBOID_COLOR
        : classDefinition(object.classCode).color;
      const material = makeLineMaterial(C, rgb, 1);
      const width = isSelected ? 3 : 2;
      for (const [a, b] of CUBOID_EDGES) {
        this.collection.add({
          positions: [corners[a], corners[b]],
          width,
          material: material as never,
        });
      }
    }
    this.globe.requestRender();
  }

  /** Removes the cuboid wireframe collection from the scene. */
  clear(): void {
    if (!this.collection) return;
    if (!this.globe.viewer?.isDestroyed?.()) {
      this.globe.scene.primitives.remove(this.collection);
      this.globe.requestRender();
    }
    this.collection = null;
  }

  /** Disposes all Cesium primitives owned by this overlay. */
  dispose(): void {
    this.clear();
  }
}

const DRAFT_VECTOR_COLOR: readonly [number, number, number] = [250, 204, 21];

/**
 * Renders 3D vector annotations (keypoints, polylines, polygons, and active
 * drafts) using Cesium `PolylineCollection` + `PointPrimitiveCollection`.
 */
export class CesiumVectorOverlay {
  private lines: PolylineCollection | null = null;
  private points: PointPrimitiveCollection | null = null;

  constructor(private readonly globe: CesiumSceneHandle) {}

  /** Redraws finished vectors and any in-progress draft vector. */
  update(
    objects: readonly CesiumVectorItem[],
    draft: { kind: CesiumVectorKind; points: CesiumVectorVertex[] } | null,
    zOffset: number
  ): void {
    if (this.globe.viewer?.isDestroyed?.()) return;
    const hasDraft = Boolean(draft && draft.points.length > 0);
    if (objects.length === 0 && !hasDraft) {
      this.clear();
      return;
    }
    const C = this.globe.Cesium;
    const lift = Number.isFinite(zOffset) ? zOffset : 0;
    const lineItems: Array<{
      positions: [unknown, unknown];
      rgb: readonly [number, number, number];
    }> = [];
    const pointItems: Array<{
      position: unknown;
      rgb: readonly [number, number, number];
      pixelSize: number;
    }> = [];

    const addPath = (
      pts: readonly CesiumVectorVertex[],
      closed: boolean,
      rgb: readonly [number, number, number]
    ) => {
      const ring = closed && pts.length >= 3 ? [...pts, pts[0]] : pts;
      for (let i = 1; i < ring.length; i++) {
        const a = ring[i - 1];
        const b = ring[i];
        lineItems.push({
          positions: [
            C.Cartesian3.fromDegrees(a[0], a[1], a[2] + lift),
            C.Cartesian3.fromDegrees(b[0], b[1], b[2] + lift),
          ],
          rgb,
        });
      }
    };

    for (const object of objects) {
      const rgb = classDefinition(object.classCode).color;
      if (object.kind !== "keypoint")
        addPath(object.points, object.kind === "polygon", rgb);
      const pixelSize = object.kind === "keypoint" ? 9 : 6;
      for (const p of object.points) {
        pointItems.push({
          position: C.Cartesian3.fromDegrees(p[0], p[1], p[2] + lift),
          rgb,
          pixelSize,
        });
      }
    }

    if (draft && draft.points.length > 0) {
      addPath(draft.points, draft.kind === "polygon", DRAFT_VECTOR_COLOR);
      for (const p of draft.points) {
        pointItems.push({
          position: C.Cartesian3.fromDegrees(p[0], p[1], p[2] + lift),
          rgb: DRAFT_VECTOR_COLOR,
          pixelSize: 7,
        });
      }
    }

    if (lineItems.length === 0) {
      this.removeLines();
    } else {
      if (!this.lines) {
        this.lines = new C.PolylineCollection();
        this.globe.scene.primitives.add(this.lines);
      } else {
        this.lines.removeAll();
      }
      for (const item of lineItems) {
        this.lines.add({
          positions: item.positions as never,
          width: 3,
          material: makeLineMaterial(C, item.rgb, 1) as never,
        });
      }
    }

    if (pointItems.length === 0) {
      this.removePoints();
    } else {
      if (!this.points) {
        this.points = new C.PointPrimitiveCollection();
        this.globe.scene.primitives.add(this.points);
      } else {
        this.points.removeAll();
      }
      const white = new C.Color(1, 1, 1, 1);
      for (const item of pointItems) {
        this.points.add({
          position: item.position as never,
          pixelSize: item.pixelSize,
          color: new C.Color(
            item.rgb[0] / 255,
            item.rgb[1] / 255,
            item.rgb[2] / 255,
            1
          ),
          outlineColor: white,
          outlineWidth: 1,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
    }

    this.globe.requestRender();
  }

  private removeLines(): void {
    if (!this.lines) return;
    if (!this.globe.viewer?.isDestroyed?.()) {
      this.globe.scene.primitives.remove(this.lines);
    }
    this.lines = null;
  }

  private removePoints(): void {
    if (!this.points) return;
    if (!this.globe.viewer?.isDestroyed?.()) {
      this.globe.scene.primitives.remove(this.points);
    }
    this.points = null;
  }

  /** Removes both line and point primitive collections from the scene. */
  clear(): void {
    const hadAny = Boolean(this.lines || this.points);
    this.removeLines();
    this.removePoints();
    if (hadAny && !this.globe.viewer?.isDestroyed?.()) {
      this.globe.requestRender();
    }
  }

  /** Disposes all Cesium primitives owned by this overlay. */
  dispose(): void {
    this.clear();
  }
}

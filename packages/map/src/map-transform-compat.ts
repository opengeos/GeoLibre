import { Map as MapLibreMap } from "maplibre-gl";

/**
 * Re-expose `map.transform` and `map.painter.transform` for third-party code
 * that still reads them.
 *
 * MapLibre v6 split `Camera` out of `Map`: the transform now lives at
 * `map._camera.transform` (and 6.19+ `map._camera.projectedCamera`), and
 * neither `Map` nor `Painter` exposes `transform` directly. GeoLibre's own
 * call sites were migrated to read through `_camera` (see
 * `resolveOccludableTransform` in `globe-popup-occlusion.ts` and
 * `readCameraAltitude` in `map-controller.ts`), but third-party packages we do
 * not control still reach for the v5 spellings on the map object we hand them:
 *
 * - `@deck.gl/mapbox`: `getViewport()` reads `map.transform.height`, `_nearZ`,
 *   and `_farZ` whenever MapLibre's render parameters do not carry near/far
 *   planes, and `getViewState()` reads `map.transform.elevation` on every deck
 *   render while terrain is on. With `transform` gone those throw
 *   `Cannot read properties of undefined` per frame and the deck.gl overlay
 *   stops drawing: the maplibre-gl-raster GPU engine, point clouds, 3D Tiles,
 *   the deck.gl-viz layers. Current as of 9.4.1.
 * - `@dvt3d/maplibre-three-plugin` (used by `maplibre-gl-splat`): `MapScene`
 *   and `CameraSync` read `map.painter.transform` (`fov`, `width`, `height`,
 *   `pitch`, `bearing`, `farZ`, `cameraToCenterDistance`, `elevation`,
 *   `scale`, `center`, `worldSize`) on construction and every camera move.
 *   Without `painter.transform`, opening Gaussian Splatting throws
 *   `Cannot read properties of undefined (reading 'fov')`.
 *
 * The prototype getters below hand them the camera's transform, which carries
 * every property they read. `Map#transform` is only installed when `Map` has no
 * `transform` on its prototype. `Map#painter` is an instance property in both
 * v5 and v6, so its prototype accessor intercepts `this.painter = ...` and only
 * defines `painter.transform` when the assigned painter lacks one (leaving v5
 * painters untouched); writing to `painter.transform` replaces the getter with
 * a normal data property so strict-mode assignments never throw.
 *
 * MapLibre 6.19 removed the `Transform` classes too: the camera keeps its state
 * in a store and derives a read-only `projectedCamera` (`height`, `width`,
 * `elevation`, `nearZ`, `farZ`, `fov`, the matrices) from it. When
 * `_camera.transform` is missing, the getter returns a view that reads each
 * property from the camera's current `projectedCamera`, so a reader always
 * sees the frame being drawn rather than a copy taken when it first asked.
 *
 * `_nearZ`/`_farZ` need the alias too: v6 renamed them to the public `nearZ`
 * and `farZ` getters. deck.gl treats a non-finite value as "unknown" and falls
 * back to its own near/far multipliers, so a missing alias would not crash, it
 * would quietly cost depth precision on pitched/terrain views. They are defined
 * on each transform instance the first time it is seen rather than by wrapping
 * it in a Proxy, because this sits on the per-frame render path.
 */

/** The slice of MapLibre's (internal) projected camera GeoLibre reads. */
export interface ProjectedCameraLike {
  projection?: string;
  elevation?: number;
  pitchInRadians?: number;
  cameraToCenterDistance?: number;
  pixelsPerMeter?: number;
  cameraPosition?: ArrayLike<number>;
  globeness?: number;
  mercator?: ProjectedCameraLike;
  verticalPerspective?: ProjectedCameraLike;
}

interface CameraLike {
  transform?: object;
  projectedCamera?: ProjectedCameraLike;
}

interface CameraHost {
  _camera?: CameraLike;
}

/** MapLibre's Earth radius in metres (`earthRadius` in `geo/lng_lat.ts`). */
const EARTH_RADIUS = 6371008.8;

const aliased = new WeakSet<object>();
const painters = new WeakMap<object, unknown>();

/** Add the v5 `_nearZ`/`_farZ` spellings to a v6 transform, once per instance. */
function aliasNearFarZ(transform: object): object {
  if (aliased.has(transform)) return transform;
  aliased.add(transform);
  for (const [alias, source] of [
    ["_nearZ", "nearZ"],
    ["_farZ", "farZ"],
  ] as const) {
    if (alias in transform || !(source in transform)) continue;
    Object.defineProperty(transform, alias, {
      configurable: true,
      get(this: Record<string, unknown>) {
        return this[source];
      },
    });
  }
  return transform;
}

/**
 * Install the compatibility getters (`Map#transform` and `painter.transform`).
 * Idempotent, and a no-op on any MapLibre that already exposes them. Must run
 * before the first `Map` is constructed; `map-controller.ts` calls it at module
 * load for that reason.
 */
export function installMapTransformCompat(): boolean {
  const prototype = MapLibreMap.prototype as object;
  let installed = false;

  if (!("transform" in prototype)) {
    Object.defineProperty(prototype, "transform", {
      configurable: true,
      get(this: CameraHost) {
        const camera = this._camera;
        if (!camera) return undefined;
        if (camera.transform) return aliasNearFarZ(camera.transform);
        return "projectedCamera" in camera ? projectedCameraView(camera) : undefined;
      },
    });
    installed = true;
  }

  // MapLibre v6 also dropped `Painter#transform`; intercept `this.painter = ...`
  // (both initial `_setupPainter()` and WebGL context restore) to attach a live
  // `transform` getter delegating to `map.transform`.
  if (!("painter" in prototype)) {
    Object.defineProperty(prototype, "painter", {
      configurable: true,
      get(this: object) {
        return painters.get(this);
      },
      set(this: CameraHost & { transform?: unknown }, value: unknown) {
        painters.set(this, value);
        if (value && typeof value === "object" && !("transform" in value)) {
          const host = this;
          Object.defineProperty(value, "transform", {
            configurable: true,
            get() {
              return host.transform;
            },
            set(next: unknown) {
              Object.defineProperty(this, "transform", {
                configurable: true,
                enumerable: true,
                writable: true,
                value: next,
              });
            },
          });
        }
      },
    });
    installed = true;
  }

  return installed;
}

const cameraViews = new WeakMap<CameraLike, object>();

/**
 * A stand-in transform for MapLibre 6.19+, one per camera, that reads every
 * property from the camera's current `projectedCamera`. `_nearZ`/`_farZ` map to
 * `nearZ`/`farZ` as on 6.18.
 *
 * Unlike the per-instance aliases above, this is a Proxy: `projectedCamera` is
 * a fresh object whenever the camera moves, so there is no stable instance to
 * define properties on. It stays cheap on the render path because deck.gl reads
 * at most four properties a frame and MapLibre memoizes the getter (its
 * rendered state and projected camera are cached per view state), so each read
 * is a lookup, not a recomputation.
 */
function projectedCameraView(camera: CameraLike): object {
  let view = cameraViews.get(camera);
  if (view) return view;
  const read = (property: string | symbol): unknown => {
    const projected = camera.projectedCamera as Record<string | symbol, unknown> | undefined;
    if (!projected) return undefined;
    if (property === "_nearZ") return projected.nearZ;
    if (property === "_farZ") return projected.farZ;
    return projected[property];
  };
  view = new Proxy(
    {},
    {
      get: (_target, property) => read(property),
      has: (_target, property) => read(property) !== undefined,
    },
  );
  cameraViews.set(camera, view);
  return view;
}

/**
 * Resolve which camera projection is actively rendering and any Mercator
 * terrain elevation offset included in {@link cameraAltitudeFromProjectedCamera}.
 * A globe style at zero globeness renders its Mercator camera (so terrain
 * elevation is included), while nonzero globeness renders vertical perspective.
 */
export function projectedCameraTerrainOffset(
  projectedCamera: ProjectedCameraLike | undefined,
): { mode: "vertical-perspective" } | { mode: "mercator"; elevation: number | null } | null {
  let camera = projectedCamera;
  if (camera?.projection === "globe") {
    camera = (camera.globeness ?? 0) > 0 ? camera.verticalPerspective : camera.mercator;
  }
  if (!camera) return null;
  if (camera.projection === "vertical-perspective") {
    return { mode: "vertical-perspective" };
  }
  if (camera.projection === "mercator") {
    return {
      mode: "mercator",
      elevation:
        typeof camera.elevation === "number" && Number.isFinite(camera.elevation)
          ? camera.elevation
          : null,
    };
  }
  return null;
}

/**
 * The camera's height above sea level in metres from a MapLibre 6.19+
 * projected camera, mirroring the unexported `getCameraAltitude` of its camera
 * math: a globe uses whichever camera it currently draws with, the vertical
 * perspective measures from the unit sphere, and Mercator lifts the center
 * elevation by the camera distance. Returns `null` for a shape it cannot read.
 */
export function cameraAltitudeFromProjectedCamera(
  projectedCamera: ProjectedCameraLike | undefined,
): number | null {
  let camera = projectedCamera;
  if (camera?.projection === "globe") {
    camera = (camera.globeness ?? 0) > 0 ? camera.verticalPerspective : camera.mercator;
  }
  if (!camera) return null;
  if (camera.projection === "vertical-perspective") {
    const position = camera.cameraPosition;
    if (!position || position.length < 3) return null;
    const altitude = (Math.hypot(position[0], position[1], position[2]) - 1) * EARTH_RADIUS;
    return Number.isFinite(altitude) ? altitude : null;
  }
  if (camera.projection !== "mercator") return null;
  const { pitchInRadians, cameraToCenterDistance, pixelsPerMeter, elevation } = camera;
  if (
    typeof pitchInRadians !== "number" ||
    typeof cameraToCenterDistance !== "number" ||
    typeof pixelsPerMeter !== "number" ||
    typeof elevation !== "number" ||
    pixelsPerMeter === 0
  ) {
    return null;
  }
  const altitude = (Math.cos(pitchInRadians) * cameraToCenterDistance) / pixelsPerMeter + elevation;
  return Number.isFinite(altitude) ? altitude : null;
}

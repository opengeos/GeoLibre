import type { MapViewState } from "@geolibre/core";
import type { Cartesian3 } from "@cesium/core";
import type { CesiumWidget } from "@cesium/engine";

// Camera conversion between MapLibre's `MapViewState` (Web-Mercator zoom + a
// nadir-referenced pitch) and Cesium's camera (a metric range + a
// horizon-referenced pitch). Keeping the math in pure, Cesium-free functions
// makes it unit-testable (see the M5 test plan) and keeps the type-only Cesium
// import erased at runtime so this module never pulls the engine into the graph.

/** WGS84 semi-major axis (m) — matches Cesium's default ellipsoid. */
const EARTH_RADIUS = 6378137;
const EARTH_CIRCUMFERENCE = 2 * Math.PI * EARTH_RADIUS;
/** MapLibre tile size in px; a zoom level spans `TILE_SIZE * 2**zoom` px. */
const TILE_SIZE = 512;
/** Cesium's default perspective vertical FOV, used when the frustum has none. */
const DEFAULT_FOVY = Math.PI / 3;
/** MapLibre never tilts past 85°; clamp so a synced globe stays in range. */
const MAX_PITCH = 85;
/** Web Mercator is undefined past ~85.05°; clamp latitude in the scale math. */
const MAX_MERCATOR_LAT = 85.051129;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Ground resolution (metres per screen pixel) at a MapLibre `zoom` and
 * latitude. This is the Web-Mercator definition and is independent of any
 * field-of-view, so it is the stable quantity to match across the two engines.
 */
export function groundResolution(zoom: number, latDeg: number): number {
  const latRad = (clamp(latDeg, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT) * Math.PI) / 180;
  return (Math.cos(latRad) * EARTH_CIRCUMFERENCE) / (TILE_SIZE * 2 ** zoom);
}

/**
 * Camera-to-target distance (metres) that makes a Cesium view — over a canvas
 * `heightPx` tall with vertical field of view `fovy` — show the same vertical
 * ground extent as a MapLibre pane at `zoom`. Matching the extent this way keeps
 * the on-screen scale in step even when the two panes differ in pixel height.
 */
export function zoomToRange(zoom: number, latDeg: number, heightPx: number, fovy: number): number {
  const extent = groundResolution(zoom, latDeg) * heightPx;
  return extent / (2 * Math.tan(fovy / 2));
}

/** Inverse of {@link zoomToRange}: recover the MapLibre zoom from a range. */
export function rangeToZoom(range: number, latDeg: number, heightPx: number, fovy: number): number {
  const extent = 2 * range * Math.tan(fovy / 2);
  const gr = extent / heightPx;
  const latRad = (clamp(latDeg, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT) * Math.PI) / 180;
  return Math.log2((Math.cos(latRad) * EARTH_CIRCUMFERENCE) / (TILE_SIZE * gr));
}

/**
 * Derive a Web-Mercator zoom that fits `[west, south, east, north]` inside a
 * `widthPx x heightPx` Cesium viewport at `bearingDeg`, falling back to
 * `maxZoom` when the canvas has not been laid out yet.
 */
export function fitBoundsZoom(
  bounds: readonly [number, number, number, number],
  widthPx: number,
  heightPx: number,
  paddingPx?: number,
  maxZoom = 20,
  bearingDeg = 0,
): number {
  const cap = Number.isFinite(maxZoom) ? Math.max(0, maxZoom) : 20;
  if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx) || widthPx <= 1 || heightPx <= 1) {
    return cap;
  }
  const [west, south, east, north] = bounds;
  const centerLat = (south + north) / 2;
  const metersPerDegree = EARTH_CIRCUMFERENCE / 360;
  const latMeters = Math.abs(north - south) * metersPerDegree;
  const lonMeters =
    Math.abs(east - west) * metersPerDegree * Math.cos((Math.abs(centerLat) * Math.PI) / 180);
  const availW =
    paddingPx !== undefined && Number.isFinite(paddingPx) && paddingPx > 0
      ? Math.max(1, widthPx - 2 * paddingPx)
      : Math.max(1, widthPx * 0.75);
  const availH =
    paddingPx !== undefined && Number.isFinite(paddingPx) && paddingPx > 0
      ? Math.max(1, heightPx - 2 * paddingPx)
      : Math.max(1, heightPx * 0.75);
  const theta = (bearingDeg * Math.PI) / 180;
  const cosT = Math.abs(Math.cos(theta));
  const sinT = Math.abs(Math.sin(theta));
  const screenW = lonMeters * cosT + latMeters * sinT;
  const screenH = lonMeters * sinT + latMeters * cosT;
  const requiredResolution = Math.max(screenH / availH, screenW / availW);
  if (!Number.isFinite(requiredResolution) || requiredResolution <= 0) {
    return cap;
  }
  const zoom = Math.log2(groundResolution(0, centerLat) / requiredResolution);
  return clamp(zoom, 0, cap);
}

/** MapLibre pitch (0 = nadir) → Cesium pitch (−90° = nadir), in degrees. */
export function mapLibrePitchToCesiumDeg(pitchDeg: number): number {
  return clamp(pitchDeg, 0, MAX_PITCH) - 90;
}

/** Cesium pitch (degrees, ≤ 0 looking down) → MapLibre pitch (0 = nadir). */
export function cesiumPitchToMapLibreDeg(pitchDeg: number): number {
  return clamp(pitchDeg + 90, 0, MAX_PITCH);
}

/** Normalise a heading in degrees to MapLibre's [−180, 180] bearing range. */
export function normalizeBearing(deg: number): number {
  let bearing = deg % 360;
  if (bearing > 180) bearing -= 360;
  if (bearing < -180) bearing += 360;
  return bearing;
}

/** The vertical field of view of a viewer's camera, with a safe fallback. */
export function cameraFovy(viewer: CesiumWidget): number {
  const frustum = viewer.camera.frustum as { fovy?: number };
  return frustum.fovy && frustum.fovy > 0 ? frustum.fovy : DEFAULT_FOVY;
}

/** The viewer canvas height in CSS pixels, guarding against a 0 during layout. */
export function canvasHeight(viewer: CesiumWidget): number {
  const canvas = viewer.scene.canvas;
  return canvas.clientHeight || canvas.height || 1;
}

/** The viewer canvas width in CSS pixels. See {@link canvasHeight}. */
export function canvasWidth(viewer: CesiumWidget): number {
  const canvas = viewer.scene.canvas;
  return canvas.clientWidth || canvas.width || 1;
}

/**
 * Horizontal extent, in projected metres, that a 2D scene must span across a
 * `widthPx`-wide canvas to show the same ground as MapLibre at `zoom`.
 *
 * The globe's 3D camera encodes zoom as a *distance* ({@link zoomToRange}),
 * which only works against a perspective frustum. Cesium's 2D scene mode swaps
 * that for an orthographic one, where there is no meaningful camera distance —
 * the view is defined by the width of the frustum box instead, and Cesium's own
 * camera API (`lookAt`'s range, `flyToBoundingSphere`'s offset range, a
 * `setView` destination's height) all resolve to exactly that width in 2D.
 *
 * So this is the 2D counterpart of `zoomToRange`, and it is *simpler* than its
 * 3D sibling: MapLibre's zoom is defined on the projected plane (the world is
 * `TILE_SIZE * 2**zoom` pixels wide), and both projections Cesium can draw a 2D
 * scene in — geographic and Web Mercator — span the same full circumference
 * across x. Latitude and field of view, which the 3D conversion has to correct
 * for, drop out entirely.
 */
export function zoomToOrthoWidth(zoom: number, widthPx: number): number {
  return (widthPx * EARTH_CIRCUMFERENCE) / (TILE_SIZE * 2 ** zoom);
}

/** Inverse of {@link zoomToOrthoWidth}: the MapLibre zoom a 2D view is showing. */
export function orthoWidthToZoom(width: number, widthPx: number): number {
  return Math.log2((widthPx * EARTH_CIRCUMFERENCE) / (TILE_SIZE * width));
}

/**
 * Height (metres) of the rendered ground at a position — the terrain surface
 * when terrain is on and its tiles have loaded, otherwise 0 (the ellipsoid).
 *
 * This is what makes the scale match on a terrain globe. Zoom is encoded as the
 * camera's distance from the ground, so measuring that distance to the
 * *ellipsoid* while the ground is 600 m higher puts the camera 600 m closer to
 * what the user actually sees than intended. The error is the ratio
 * `range / (range - groundHeight)`: invisible when the camera is far out, and
 * runaway as `range` approaches the terrain height — over Las Vegas (~640 m) it
 * passes 2× at around zoom 15.
 *
 * `Globe.getHeight` reads already-loaded tiles and is synchronous, so this stays
 * cheap enough for the camera path; it returns undefined until the tiles for the
 * area arrive, which is why {@link CesiumCanvas} re-applies once terrain settles.
 */
export function groundHeightAt(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  lngDeg: number,
  latDeg: number,
): number {
  const globe = viewer.scene.globe;
  if (!globe) return 0;
  const height = globe.getHeight(Cesium.Cartographic.fromDegrees(lngDeg, latDeg));
  return typeof height === "number" && Number.isFinite(height) ? height : 0;
}

/**
 * The point on the globe under a screen position: the terrain surface when
 * terrain is loaded, else the ellipsoid, else undefined when the ray misses the
 * globe entirely (the horizon is in view). Mirrors {@link groundHeightAt} on the
 * readback side so a view survives the apply → read round trip unchanged.
 */
function pickGlobe(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  position: { x: number; y: number },
) {
  return pickGlobeHit(Cesium, viewer, position)?.position;
}

/**
 * {@link pickGlobe}, also reporting whether the hit is on loaded terrain (so a
 * caller can tell a real ground height from the ellipsoid's zero). Shared by
 * the camera readback and the engine's cursor readout.
 */
export function pickGlobeHit(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  position: { x: number; y: number },
): { position: Cartesian3; terrain: boolean } | undefined {
  const { scene, camera } = viewer;
  const ray = camera.getPickRay(position as Parameters<typeof camera.getPickRay>[0]);
  const onTerrain = ray && scene.globe ? scene.globe.pick(ray, scene) : undefined;
  if (onTerrain) return { position: onTerrain, terrain: true };
  const onEllipsoid = camera.pickEllipsoid(
    position as Parameters<typeof camera.pickEllipsoid>[0],
    scene.globe?.ellipsoid ?? Cesium.Ellipsoid.WGS84,
  );
  return onEllipsoid ? { position: onEllipsoid, terrain: false } : undefined;
}

/** Columbus uses projected distances when the flat scene is Web Mercator. */
function isMercatorColumbus(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
): boolean {
  return (
    viewer.scene.mode === Cesium.SceneMode.COLUMBUS_VIEW &&
    !!viewer.scene.mapProjection &&
    viewer.scene.mapProjection instanceof Cesium.WebMercatorProjection
  );
}

/**
 * The camera-to-ground distance that encodes `view.zoom` in the scene mode the
 * viewer is currently drawing in.
 *
 * Every programmatic camera move — `lookAt` in {@link applyMapViewToCamera},
 * `flyToBoundingSphere` in the engine's animated moves — takes a "range", and
 * Cesium quietly reinterprets that number per scene mode: a true distance
 * through a perspective frustum in 3D and Columbus view, and the *width* of the
 * orthographic box in 2D. Funnelling both through here is what keeps one stored
 * `zoom` meaning the same thing on screen in all three.
 */
export function zoomToSceneRange(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  view: MapViewState,
): number {
  // Mercator Columbus view measures projected metres. The latitude correction
  // belongs only to the globe (or the legacy geographic flat projection).
  const scaleLatitude = isMercatorColumbus(Cesium, viewer) ? 0 : view.center[1];
  const range =
    viewer.scene.mode === Cesium.SceneMode.SCENE2D
      ? zoomToOrthoWidth(view.zoom, canvasWidth(viewer))
      : zoomToRange(view.zoom, scaleLatitude, canvasHeight(viewer), cameraFovy(viewer));
  return Math.max(range, 1);
}

/**
 * The distance a `DistanceDisplayCondition` is compared against, at a MapLibre
 * `zoom` over `latDeg`, in the viewer's current scene mode.
 *
 * Billboards and labels measure their distance to the camera in eye space in
 * 3D and Columbus view, so this is {@link zoomToRange} (with the latitude
 * correction dropped in Mercator Columbus view, like {@link zoomToSceneRange}).
 * The 2D scene is orthographic and has no camera distance: Cesium's shaders
 * substitute half the frustum width (`czm_eyeHeight2D`), so a zoom resolves to
 * half of {@link zoomToOrthoWidth} there.
 */
export function zoomToDisplayDistance(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  zoom: number,
  latDeg: number,
): number {
  if (viewer.scene.mode === Cesium.SceneMode.SCENE2D)
    return zoomToOrthoWidth(zoom, canvasWidth(viewer)) / 2;
  const scaleLatitude = isMercatorColumbus(Cesium, viewer) ? 0 : latDeg;
  return zoomToRange(zoom, scaleLatitude, canvasHeight(viewer), cameraFovy(viewer));
}

/**
 * Point a viewer's camera at the map center described by `view`, matching
 * MapLibre's scale, bearing, and pitch. Requires the Cesium namespace so this
 * module stays free of a runtime Cesium import.
 */
export function applyMapViewToCamera(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  view: MapViewState,
): void {
  const [lng, lat] = view.center;
  const range = zoomToSceneRange(Cesium, viewer, view);
  // 2D is north-up and untilted, and must be *applied* that way and not merely
  // read that way. `lookAt` still rotates the orthographic view to a heading it
  // is given, but `readMapViewFromCamera` reports 2D as bearing 0 (Cesium's
  // heading getter is meaningless once the world is the flattened map) — so
  // carrying a bearing in would leave a visibly rotated map under a status bar
  // insisting it is north-up.
  const flat = viewer.scene.mode === Cesium.SceneMode.SCENE2D;
  const heading = flat ? 0 : Cesium.Math.toRadians(normalizeBearing(view.bearing));
  const pitch = Cesium.Math.toRadians(mapLibrePitchToCesiumDeg(flat ? 0 : view.pitch));
  // Aim at the ground, not the ellipsoid beneath it: `range` is the distance
  // that encodes MapLibre's zoom, so on a terrain globe the target has to sit on
  // the terrain or the pane renders far more zoomed in than its 2D twin.
  const target = Cesium.Cartesian3.fromDegrees(lng, lat, groundHeightAt(Cesium, viewer, lng, lat));
  // lookAt orients the camera in the target's local frame; resetting the
  // transform to identity hands control back for free user navigation.
  viewer.camera.lookAt(target, new Cesium.HeadingPitchRange(heading, pitch, range));
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
}

/**
 * Remember where a camera is and looks. The returned function tells whether
 * something has moved it since, by over half a meter or a turn.
 *
 * A change of height alone does not count, because Cesium itself lifts a camera
 * that loading terrain has buried. The lift keeps `direction` and `up`, but not
 * quite `heading` and `pitch`, whose local frame leans a little with the height.
 */
export function trackCameraPose(camera: CesiumWidget["camera"]): () => boolean {
  const read = () => {
    const { positionCartographic: at, direction, up } = camera;
    // A longitude wraps at the antimeridian.
    const place = [Math.cos(at.longitude), Math.sin(at.longitude), at.latitude];
    return [...place, direction.x, direction.y, direction.z, up.x, up.y, up.z];
  };
  const before = read();
  return () => read().some((value, i) => Math.abs(value - before[i]) > 1e-7);
}

/**
 * Read a viewer's camera back into a `MapViewState`. The center is the ground
 * point under the screen center (so a tilted camera reports the map center, not
 * the camera's sub-point); when the horizon is in view (the globe's edge shows)
 * it falls back to the camera's sub-point.
 */
export function readMapViewFromCamera(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
): MapViewState {
  const { scene, camera } = viewer;
  const canvas = scene.canvas;
  const width = canvas.clientWidth || canvas.width || 1;
  const height = canvas.clientHeight || canvas.height || 1;
  const ellipsoid = scene.globe?.ellipsoid ?? Cesium.Ellipsoid.WGS84;

  if (scene.mode === Cesium.SceneMode.SCENE2D) return read2DMapView(Cesium, viewer, width);

  const centerPx = new Cesium.Cartesian2(width / 2, height / 2);
  // Pick the terrain, not the ellipsoid, so the range read back is the same
  // ground distance applyMapViewToCamera set — otherwise a terrain globe reads
  // back a zoom that disagrees with the one just applied and the panes drift.
  const groundPoint = pickGlobe(Cesium, viewer, centerPx);

  let lng: number;
  let lat: number;
  let range: number;
  if (groundPoint) {
    const carto = Cesium.Cartographic.fromCartesian(groundPoint, ellipsoid);
    lng = Cesium.Math.toDegrees(carto.longitude);
    lat = Cesium.Math.toDegrees(carto.latitude);
    range =
      scene.mode === Cesium.SceneMode.SCENE3D
        ? Cesium.Cartesian3.distance(camera.positionWC, groundPoint)
        : columbusRange(Cesium, viewer, carto.height);
  } else {
    // Horizon in view. The camera is thousands of kilometres out here, so the
    // ellipsoid height is close enough and terrain is not worth sampling.
    const carto = camera.positionCartographic;
    lng = Cesium.Math.toDegrees(carto.longitude);
    lat = Cesium.Math.toDegrees(carto.latitude);
    range = carto.height;
  }

  const scaleLatitude = isMercatorColumbus(Cesium, viewer) ? 0 : lat;
  const zoom = clamp(rangeToZoom(range, scaleLatitude, height, cameraFovy(viewer)), 0, 24);
  return {
    center: [lng, lat],
    zoom,
    bearing: normalizeBearing(Cesium.Math.toDegrees(camera.heading)),
    pitch: cesiumPitchToMapLibreDeg(Cesium.Math.toDegrees(camera.pitch)),
  };
}

/**
 * Camera-to-ground distance in Columbus view, derived from heights rather than
 * from a point-to-point measurement.
 *
 * The direct measurement the 3D branch uses is unavailable here: `Globe.pick`
 * returns an Earth-centred point in every scene mode, while `camera.positionWC`
 * is in the *scene's* frame — the two coincide on the globe and are unrelated
 * once the world is the flattened map, so their distance is meaningless in
 * Columbus view. (Cesium has an internal pick that stays in world coordinates,
 * but it is absent from the published typings, so it is not something to build
 * on.)
 *
 * Heights are well defined in both frames, though, and Columbus view is flat by
 * construction: a ray leaving the camera at pitch `p` drops `range · sin|p|` for
 * every `range` it travels, so the camera's height above the ground divides
 * straight back out. Near the horizon that divisor collapses, and the camera's
 * own altitude is the better answer there — the same fallback the 3D branch
 * makes when the pick misses the globe entirely.
 */
function columbusRange(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  groundHeight: number,
): number {
  const { camera } = viewer;
  const cameraHeight = camera.positionCartographic.height;
  const drop = cameraHeight - groundHeight;
  const sinPitch = Math.abs(Math.sin(camera.pitch));
  // ~6° off the horizon; below that the division amplifies the pitch's own
  // rounding into a range several times too large.
  if (!(sinPitch > 0.1) || !(drop > 0)) return cameraHeight;
  return drop / sinPitch;
}

/**
 * Read a 2D scene's camera back into a `MapViewState`.
 *
 * Nothing the 3D readback does survives the switch to an orthographic frustum:
 * there is no camera distance to measure (Cesium parks the 2D camera at a fixed
 * ~12,700 km and expresses the view through the frustum box instead), and
 * `camera.heading` is derived by treating `positionWC` as an Earth-centred
 * point — true in 3D, meaningless once the world is the flattened map.
 *
 * What is available is simpler and exact. The 2D camera looks straight down at
 * its own position, so unprojecting it gives the map centre outright with no
 * picking; and Cesium keeps `positionCartographic.height` equal to the frustum
 * width in this mode, which {@link orthoWidthToZoom} turns back into a zoom.
 * Bearing and pitch are reported as zero because 2D is north-up and untilted —
 * Cesium's default `mapMode2D` does not even offer rotation.
 */
function read2DMapView(
  Cesium: typeof import("@cesium/engine"),
  viewer: CesiumWidget,
  widthPx: number,
): MapViewState {
  const { camera } = viewer;
  const carto = camera.positionCartographic;
  const frustum = camera.frustum as { left?: number; right?: number };
  const orthoWidth =
    frustum.right !== undefined && frustum.left !== undefined
      ? frustum.right - frustum.left
      : carto.height;
  return {
    center: [Cesium.Math.toDegrees(carto.longitude), Cesium.Math.toDegrees(carto.latitude)],
    zoom: clamp(orthoWidthToZoom(Math.max(orthoWidth, 1), widthPx), 0, 24),
    bearing: 0,
    pitch: 0,
  };
}

/**
 * True when two views are close enough to treat as the same camera. Used to
 * suppress the echo: applying a view programmatically fires Cesium's `moveEnd`,
 * and a round-trip through the conversion never returns bit-identical values, so
 * an exact check would feed a jitter loop back into the shared store camera.
 */
export function isSameView(a: MapViewState, b: MapViewState): boolean {
  return (
    // Wrap the longitude delta so a pair straddling the antimeridian (e.g.
    // 179.9999 vs -179.9999) compares by true angular distance, not ~360.
    Math.abs(normalizeBearing(a.center[0] - b.center[0])) < 1e-5 &&
    Math.abs(a.center[1] - b.center[1]) < 1e-5 &&
    Math.abs(a.zoom - b.zoom) < 0.02 &&
    Math.abs(normalizeBearing(a.bearing - b.bearing)) < 0.1 &&
    Math.abs(a.pitch - b.pitch) < 0.1
  );
}

/**
 * Fine-grained view comparison used for explicit programmatic edits and store
 * echo checks across synced panes, so small adjustments (e.g. 0.0499 to 0.05
 * deg bearing) publish to the store and reach sibling panes while coarse
 * {@link isSameView} still filters native `moveEnd` round-trip drift.
 */
export function isSameReadoutView(a: MapViewState, b: MapViewState): boolean {
  return (
    Math.abs(normalizeBearing(a.center[0] - b.center[0])) < 1e-6 &&
    Math.abs(a.center[1] - b.center[1]) < 1e-6 &&
    Math.abs(a.zoom - b.zoom) < 1e-4 &&
    Math.abs(normalizeBearing(a.bearing - b.bearing)) < 1e-6 &&
    Math.abs(a.pitch - b.pitch) < 1e-6
  );
}

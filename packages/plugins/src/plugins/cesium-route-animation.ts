import type { CustomDataSource, Entity } from "@cesium/engine";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { RouteAnimationSettings, RouteElevationConfig } from "./maplibre-route-animation";
import {
  type LngLat,
  measureLine,
  pointAlongLine,
  sliceLineAtDistance,
  sliceRouteAtDistance,
} from "./route-animation-geometry";
import { type AircraftKind, getAircraftGltfUri } from "./route-aircraft-meshes";
import {
  ROUTE_MODEL_MIN_PIXELS,
  type ResolvedAircraftModel,
  type RouteModelAttitude,
  RouteModelLoadFallback,
  aircraftHalfHeightMeters,
  aircraftModelScale,
  cesiumModelHeadingPitchRoll,
  resolveAircraftModel,
  routeModelAttitudeForRoute,
} from "./route-animation-model";

const ROUTE_ANIM_DATASOURCE_NAME = "geolibre-route-animation";
const ROUTE_ANIM_TRAIL_ID = "geolibre-route-anim-trail";
const ROUTE_ANIM_MARKER_ID = "geolibre-route-anim-marker";
const ROUTE_ANIM_MODEL_ID = "geolibre-route-anim-model";
// Keeps the model marker visible when zoomed out, like the billboard markers.
const MODEL_MIN_PIXEL_SIZE = ROUTE_MODEL_MIN_PIXELS;

/** Options for {@link CesiumRouteAnimationEngine}. */
export interface CesiumRouteAnimationOptions {
  /**
   * Checks that a custom model URL loads. Cesium reports a failed entity model
   * only to the console, so the engine checks the URL itself once. Defaults to
   * a `fetch` that accepts only a body starting like a GLB or glTF JSON.
   */
  probeModel?: (url: string) => Promise<boolean>;
}

/** True when the first bytes of a body look like a GLB (magic "glTF") or glTF JSON (starts with "{"). */
function looksLikeModel(bytes: Uint8Array): boolean {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x67 &&
    bytes[1] === 0x6c &&
    bytes[2] === 0x54 &&
    bytes[3] === 0x46
  ) {
    return true;
  }
  for (const byte of bytes) {
    // Skip white space (and a UTF-8 byte order mark), then expect an object.
    if (
      byte === 0x20 ||
      byte === 0x09 ||
      byte === 0x0a ||
      byte === 0x0d ||
      byte === 0xef ||
      byte === 0xbb ||
      byte === 0xbf
    ) {
      continue;
    }
    return byte === 0x7b;
  }
  return false;
}

/**
 * Checks that `url` answers with a model: a successful response whose first
 * chunk is a GLB or glTF JSON. A 200 HTML page (such as a GitHub /blob/ link)
 * is refused, because Cesium would fail on it without a visible error. The rest
 * of the body is cancelled.
 *
 * @param url - The custom model URL
 * @returns True when the body starts like a glTF model
 */
export async function defaultProbeModel(url: string): Promise<boolean> {
  if (typeof fetch !== "function") return true;
  const response = await fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return false;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    const { value } = await reader.read();
    return value ? looksLikeModel(value) : false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}
const ICON_SIZE = 64;

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** An upward chevron filled with `color` and a white outline (points north). */
export function routeArrowIconUri(color: string): string {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 64 64">` +
      `<path d="M32 6 L54 56 L32 44 L10 56 Z" fill="${color}" stroke="#ffffff" stroke-width="4" stroke-linejoin="round"/>` +
      `</svg>`,
  );
}

/** A filled dot in `color` with a white ring (the "point" marker). */
export function routeDotIconUri(color: string): string {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 64 64">` +
      `<circle cx="32" cy="32" r="22" fill="${color}" stroke="#ffffff" stroke-width="6"/>` +
      `</svg>`,
  );
}

function requestFrame(cb: (now: number) => void): number | null {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return window.requestAnimationFrame(cb);
  }
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(cb);
  }
  return null;
}

function cancelFrame(id: number): void {
  if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(id);
  } else if (typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(id);
  }
}

/**
 * Cesium globe engine for the Route Animation plugin (issue #3748).
 *
 * Uses a single `CustomDataSource` holding two persistent entities (a trail
 * polyline and a moving billboard marker) backed by `CallbackProperty`
 * accessors so per-frame updates incur zero entity churn at 60 fps. The `model`
 * marker style adds a third entity, a glTF model with a heading/pitch/roll
 * orientation, created the first time it is needed.
 */
export class CesiumRouteAnimationEngine {
  private readonly globe: CesiumSceneHandle;
  private readonly onAdvance: (delta: number) => void;
  private readonly dataSource: CustomDataSource;
  private readonly trailEntity: Entity;
  private readonly markerEntity: Entity;
  private modelEntity: Entity | null = null;

  private settings: RouteAnimationSettings;
  private coords: LngLat[] = [];
  private elevations: number[] = [];
  private elevation: RouteElevationConfig;
  private cumulative: number[] = [];
  private totalMeters = 0;

  private trailPositions: unknown[] = [];
  private markerPosition: unknown = undefined;
  private markerBearing = 0;
  private markerCoord: LngLat = [0, 0];
  private modelOrientation: unknown = undefined;
  private modelPosition: unknown = undefined;

  private lastTrailColor = "";
  private lastClampToGround: boolean;
  private lastElevationActive: boolean;
  private lastBillboardKey = "";
  private lastModelUri = "";
  private lastModelScale = 0;
  private lastModelHeightReference = -1;
  private lastModelColorKey = "";
  private readonly probeModel: (url: string) => Promise<boolean>;
  private readonly modelFallback = new RouteModelLoadFallback();
  private readonly probedModelUrls = new Set<string>();

  private rafId: number | null = null;
  private lastFrame: number | null = null;
  private destroyed = false;

  constructor(
    globe: CesiumSceneHandle,
    settings: RouteAnimationSettings,
    coords: LngLat[],
    elevations: number[],
    elevation: RouteElevationConfig,
    onAdvance: (delta: number) => void = () => {},
    options: CesiumRouteAnimationOptions = {},
  ) {
    this.probeModel = options.probeModel ?? defaultProbeModel;
    this.globe = globe;
    this.settings = settings;
    this.elevation = elevation;
    this.onAdvance = onAdvance;
    this.tick = this.tick.bind(this);

    const { Cesium, viewer } = globe;
    this.dataSource = new Cesium.CustomDataSource(ROUTE_ANIM_DATASOURCE_NAME);

    this.lastTrailColor = settings.color;
    this.lastClampToGround = !elevation.active;
    this.lastElevationActive = elevation.active;

    this.trailEntity = this.dataSource.entities.add({
      id: ROUTE_ANIM_TRAIL_ID,
      show: false,
      polyline: {
        positions: new Cesium.CallbackProperty(() => this.trailPositions, false),
        width: 4,
        material: this.makeColorMaterial(this.makeTrailColor(settings.color)) as never,
        clampToGround: this.lastClampToGround,
      },
    });

    const isArrow = settings.markerStyle !== "point";
    this.lastBillboardKey = `${isArrow ? "arrow" : "point"}:${settings.color}`;
    this.markerEntity = this.dataSource.entities.add({
      id: ROUTE_ANIM_MARKER_ID,
      show: false,
      position: new Cesium.CallbackProperty(() => this.markerPosition, false) as never,
      billboard: {
        image: isArrow ? routeArrowIconUri(settings.color) : routeDotIconUri(settings.color),
        width: isArrow ? 34 : 18,
        height: isArrow ? 34 : 18,
        rotation: new Cesium.CallbackProperty(() => {
          if (this.settings.markerStyle !== "arrow") return 0;
          const heading = this.globe.camera?.heading ?? 0;
          return heading - (this.markerBearing * Math.PI) / 180;
        }, false),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        heightReference: this.markerHeightReference(),
        horizontalOrigin: Cesium.HorizontalOrigin?.CENTER,
        verticalOrigin: Cesium.VerticalOrigin?.CENTER,
      },
    });

    if (!viewer.isDestroyed?.()) {
      const added = viewer.dataSources?.add(this.dataSource);
      if (added && typeof (added as Promise<unknown>).then === "function") {
        void (added as Promise<unknown>)
          .then(() => {
            if (this.destroyed && !viewer.isDestroyed?.()) {
              try {
                viewer.dataSources?.remove(this.dataSource, true);
              } catch {
                // Viewer already torn down.
              }
            }
          })
          .catch(() => {});
      }
    }

    this.setRoute(coords, elevations);
  }

  /** Stable host identity (`viewer`), since `getCesiumScene()` mints a fresh handle wrapper. */
  getHost(): unknown {
    return this.globe.viewer;
  }

  /** Exposes the Cesium WebGL canvas for video export (`recordRouteAnimation`). */
  getCanvas(): HTMLCanvasElement {
    return this.globe.canvas;
  }

  /** Requests a fresh Cesium frame (used during video recording). */
  triggerRepaint(): void {
    if (!this.destroyed && !this.globe.viewer.isDestroyed?.()) {
      this.globe.requestRender();
    }
  }

  /** Replace the route the marker follows and re-render at the current progress. */
  setRoute(coords: LngLat[], elevations: number[] = []): void {
    this.coords = coords;
    this.elevations = elevations;
    const { cumulative, totalMeters } = measureLine(coords);
    this.cumulative = cumulative;
    this.totalMeters = totalMeters;
    this.render();
    if (this.totalMeters <= 0) this.pause();
    else if (this.settings.playing && this.rafId === null) this.play();
  }

  /** Adopt how the route layer is drawn (2D clamped vs 3D Z-elevation) and re-render. */
  applyElevation(elevation: RouteElevationConfig): void {
    this.elevation = elevation;
    this.render();
  }

  /** Apply full settings update (play/pause, style, follow camera, trail, color). */
  applySettings(settings: RouteAnimationSettings): void {
    const wasPlaying = this.settings.playing;
    // Editing the model link away from a URL that failed forgets that failure,
    // so typing the same link again probes and tries it again.
    if (settings.modelUrl !== this.settings.modelUrl) {
      const previous = this.settings.modelUrl.trim();
      this.modelFallback.forget(previous);
      this.probedModelUrls.delete(previous);
    }
    this.settings = settings;
    this.render();
    if (settings.playing && !wasPlaying && this.totalMeters > 0) this.play();
    else if (!settings.playing && wasPlaying) this.pause();
  }

  /** Alias for {@link applySettings}. */
  updateSettings(settings: RouteAnimationSettings): void {
    this.applySettings(settings);
  }

  /** Fast per-frame path: adopt a new progress and redraw the marker/trail. */
  applyProgress(progress: number): void {
    this.settings = { ...this.settings, progress };
    this.render();
  }

  /** Draw the marker and trail at the current progress; optionally follow the camera. */
  render(): void {
    if (this.destroyed || this.globe.viewer.isDestroyed?.()) return;

    if (this.totalMeters <= 0) {
      this.trailPositions = [];
      this.markerPosition = undefined;
      this.trailEntity.show = false;
      this.markerEntity.show = false;
      if (this.modelEntity) this.modelEntity.show = false;
      this.globe.requestRender();
      return;
    }

    const distance = this.settings.progress * this.totalMeters;
    const point = pointAlongLine(this.coords, this.cumulative, distance, this.elevations);
    const { coord, bearing } = point;
    const { Cesium } = this.globe;

    this.markerBearing = bearing;
    this.markerCoord = coord;

    if (this.elevation.active) {
      const { verticalScale, offset } = this.elevation;
      const lift = (z: number): number => z * verticalScale + offset;
      this.markerPosition = Cesium.Cartesian3.fromDegrees(
        coord[0],
        coord[1],
        lift(point.elevation),
      );
      if (this.settings.showTrail) {
        const trail = sliceRouteAtDistance(this.coords, this.cumulative, distance, this.elevations);
        if (trail.coords.length >= 2) {
          const flat: number[] = [];
          for (let i = 0; i < trail.coords.length; i += 1) {
            flat.push(trail.coords[i][0], trail.coords[i][1], lift(trail.elevations[i] ?? 0));
          }
          this.trailPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flat);
          this.trailEntity.show = true;
        } else {
          this.trailPositions = [];
          this.trailEntity.show = false;
        }
      } else {
        this.trailPositions = [];
        this.trailEntity.show = false;
      }
    } else {
      this.markerPosition = Cesium.Cartesian3.fromDegrees(coord[0], coord[1], 0);
      if (this.settings.showTrail) {
        const slice = sliceLineAtDistance(this.coords, this.cumulative, distance);
        if (slice.length >= 2) {
          const flat: number[] = [];
          for (let i = 0; i < slice.length; i += 1) {
            flat.push(slice[i][0], slice[i][1]);
          }
          this.trailPositions = Cesium.Cartesian3.fromDegreesArray(flat);
          this.trailEntity.show = true;
        } else {
          this.trailPositions = [];
          this.trailEntity.show = false;
        }
      } else {
        this.trailPositions = [];
        this.trailEntity.show = false;
      }
    }

    const style = this.settings.markerStyle;
    this.markerEntity.show = style === "arrow" || style === "point";
    this.syncModel(distance);
    this.syncEntityAppearance();
    this.applyFollowCamera(coord, bearing);
    this.globe.requestRender();
  }

  play(): void {
    if (this.destroyed || this.rafId !== null || this.totalMeters <= 0) return;
    this.lastFrame = null;
    this.rafId = requestFrame(this.tick);
  }

  pause(): void {
    if (this.rafId !== null) {
      cancelFrame(this.rafId);
      this.rafId = null;
    }
    this.lastFrame = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pause();
    this.trailPositions = [];
    this.markerPosition = undefined;
    try {
      if (!this.globe.viewer.isDestroyed?.()) {
        this.globe.viewer.dataSources?.remove(this.dataSource, true);
        this.globe.requestRender();
      }
    } catch {
      // Viewer already destroyed.
    }
  }

  private tick(now: number): void {
    this.rafId = null;
    if (this.destroyed || !this.settings.playing || this.totalMeters <= 0) return;
    if (this.lastFrame !== null) {
      const elapsedSec = Math.min(0.25, (now - this.lastFrame) / 1000);
      const advanced = (elapsedSec * this.settings.speedMps) / this.totalMeters;
      this.onAdvance(advanced);
    }
    this.lastFrame = now;
    if (this.settings.playing && !this.destroyed) {
      this.rafId = requestFrame(this.tick);
    }
  }

  private syncEntityAppearance(): void {
    const polyline = this.trailEntity.polyline;
    if (polyline) {
      if (this.settings.color !== this.lastTrailColor) {
        polyline.material = this.makeColorMaterial(
          this.makeTrailColor(this.settings.color),
        ) as never;
        this.lastTrailColor = this.settings.color;
      }
      const clampToGround = !this.elevation.active;
      if (clampToGround !== this.lastClampToGround) {
        polyline.clampToGround = this.makeConstProp(clampToGround) as never;
        this.lastClampToGround = clampToGround;
      }
    }

    const billboard = this.markerEntity.billboard;
    if (billboard) {
      if (this.elevation.active !== this.lastElevationActive) {
        billboard.heightReference = this.makeConstProp(this.markerHeightReference()) as never;
        this.lastElevationActive = this.elevation.active;
      }
      const style = this.settings.markerStyle;
      if (style === "arrow" || style === "point") {
        const isArrow = style === "arrow";
        const key = `${isArrow ? "arrow" : "point"}:${this.settings.color}`;
        if (key !== this.lastBillboardKey) {
          billboard.image = this.makeConstProp(
            isArrow ? routeArrowIconUri(this.settings.color) : routeDotIconUri(this.settings.color),
          ) as never;
          const size = isArrow ? 34 : 18;
          billboard.width = this.makeConstProp(size) as never;
          billboard.height = this.makeConstProp(size) as never;
          this.lastBillboardKey = key;
        }
      }
    }
  }

  /**
   * Show, update or hide the model marker. It rides the marker position, turned
   * to the heading, pitched with the drawn climb and banked into turns. A
   * built-in aircraft is a cached runtime glTF in the marker colour; a custom
   * link that fails to load is replaced by the drone.
   */
  private syncModel(distance: number): void {
    if (this.settings.markerStyle !== "model") {
      if (this.modelEntity) this.modelEntity.show = false;
      return;
    }
    const model = resolveAircraftModel(this.settings, this.modelFallback.failedUrls);
    const url = this.modelUri(model);
    const scale = aircraftModelScale(model.kind, this.settings.modelScale);
    if (model.kind === "custom" && model.url) this.probeCustomModel(model.url);

    // On a flat route a built-in aircraft (centred on its box) rests on the
    // ground: positioned half its height above it, relative to the ground. A
    // custom model has no known extent, so it stays clamped to the ground.
    const { Cesium } = this.globe;
    const restOnGround = !this.elevation.active && model.kind !== "custom";
    const heightReference = restOnGround
      ? Cesium.HeightReference.RELATIVE_TO_GROUND
      : this.markerHeightReference();
    this.modelPosition = restOnGround
      ? Cesium.Cartesian3.fromDegrees(
          this.markerCoord[0],
          this.markerCoord[1],
          aircraftHalfHeightMeters(model.kind as AircraftKind, scale),
        )
      : this.markerPosition;
    // Built-ins are one white glTF per kind, tinted by the marker colour, so a
    // colour change does not reload the model. A custom model keeps its own colours.
    const tint = model.kind === "custom" ? "#ffffff" : this.settings.color;

    const entity = this.ensureModelEntity(url, scale, heightReference, tint);
    this.modelOrientation = this.makeModelOrientation(
      routeModelAttitudeForRoute(
        this.coords,
        this.cumulative,
        distance,
        this.settings,
        this.elevations,
        this.elevation,
      ),
    );

    const graphics = entity.model;
    if (graphics) {
      if (url !== this.lastModelUri) {
        graphics.uri = this.makeConstProp(url) as never;
        this.lastModelUri = url;
      }
      if (scale !== this.lastModelScale) {
        graphics.scale = this.makeConstProp(scale) as never;
        this.lastModelScale = scale;
      }
      if (heightReference !== this.lastModelHeightReference) {
        graphics.heightReference = this.makeConstProp(heightReference) as never;
        this.lastModelHeightReference = heightReference;
      }
      if (tint !== this.lastModelColorKey) {
        graphics.color = this.makeConstProp(Cesium.Color.fromCssColorString(tint)) as never;
        this.lastModelColorKey = tint;
      }
    }
    entity.show = true;
  }

  private modelUri(model: ResolvedAircraftModel): string {
    if (model.kind === "custom" && model.url) return model.url;
    const kind = model.kind === "custom" ? "drone" : model.kind;
    return getAircraftGltfUri(kind);
  }

  /** Check a custom URL once; if it fails, remember it and redraw with the drone. */
  private probeCustomModel(url: string): void {
    if (this.probedModelUrls.has(url)) return;
    this.probedModelUrls.add(url);
    const failed = (error?: unknown): void => {
      if (!this.modelFallback.fail(url, error) || this.destroyed) return;
      this.render();
    };
    this.probeModel(url).then(
      (ok) => {
        if (!ok) failed(new Error("model request failed"));
      },
      (error) => failed(error),
    );
  }

  private ensureModelEntity(
    url: string,
    scale: number,
    heightReference: number,
    tint: string,
  ): Entity {
    if (this.modelEntity) return this.modelEntity;
    const { Cesium } = this.globe;
    this.lastModelUri = url;
    this.lastModelScale = scale;
    this.lastModelHeightReference = heightReference;
    this.lastModelColorKey = tint;
    this.modelEntity = this.dataSource.entities.add({
      id: ROUTE_ANIM_MODEL_ID,
      show: false,
      position: new Cesium.CallbackProperty(() => this.modelPosition, false) as never,
      orientation: new Cesium.CallbackProperty(() => this.modelOrientation, false) as never,
      model: {
        uri: url,
        scale,
        minimumPixelSize: MODEL_MIN_PIXEL_SIZE,
        heightReference,
        color: Cesium.Color.fromCssColorString(tint),
        colorBlendMode: Cesium.ColorBlendMode?.HIGHLIGHT,
      },
    });
    return this.modelEntity;
  }

  /** The model's orientation quaternion at the current marker position. */
  private makeModelOrientation(attitude: RouteModelAttitude): unknown {
    const { Cartesian3, HeadingPitchRoll, Quaternion, Transforms } = this.globe.Cesium;
    if (!this.markerPosition || !Transforms?.headingPitchRollQuaternion || !HeadingPitchRoll) {
      return undefined;
    }
    const hpr = cesiumModelHeadingPitchRoll(attitude);
    const base = Transforms.headingPitchRollQuaternion(
      this.markerPosition as never,
      new HeadingPitchRoll(hpr.heading, hpr.pitch, hpr.roll),
    );
    const offset = this.settings.modelHeadingOffset;
    if (!offset || !Quaternion?.fromAxisAngle) return base;
    // Clockwise seen from above is a negative turn about the model's own up
    // axis (+Z in Cesium's model frame), applied before the attitude.
    const turn = Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, (-offset * Math.PI) / 180);
    return Quaternion.multiply(base, turn, base);
  }

  private applyFollowCamera(coord: LngLat, bearing: number): void {
    if (!this.settings.followCamera || !this.globe.setCameraView) return;
    let targetBearing = bearing;
    if (!this.settings.followRotate) {
      const heading = this.globe.camera?.heading;
      if (typeof heading === "number" && Number.isFinite(heading)) {
        targetBearing = ((((heading * 180) / Math.PI) % 360) + 360) % 360;
      } else {
        targetBearing = this.globe.readView?.().bearing ?? 0;
      }
    }
    this.globe.setCameraView({
      center: [coord[0], coord[1]],
      zoom: this.settings.followZoom,
      pitch: this.settings.followPitch,
      bearing: targetBearing,
    });
  }

  private markerHeightReference() {
    const { HeightReference } = this.globe.Cesium;
    return this.elevation.active ? HeightReference.NONE : HeightReference.CLAMP_TO_GROUND;
  }

  private makeTrailColor(hex: string): unknown {
    return this.globe.Cesium.Color.fromCssColorString(hex).withAlpha(0.85);
  }

  private makeColorMaterial(color: unknown): unknown {
    const { ColorMaterialProperty } = this.globe.Cesium;
    return ColorMaterialProperty ? new ColorMaterialProperty(color as never) : color;
  }

  private makeConstProp<T>(value: T): unknown {
    const ConstantProperty = (this.globe.Cesium as { ConstantProperty?: new (v: T) => unknown })
      .ConstantProperty;
    return ConstantProperty ? new ConstantProperty(value) : value;
  }
}

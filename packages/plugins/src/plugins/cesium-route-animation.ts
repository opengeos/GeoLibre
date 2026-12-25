import type { CustomDataSource, Entity, Model } from "@cesium/engine";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { RouteAnimationSettings, RouteElevationConfig } from "./maplibre-route-animation";
import {
  type LngLat,
  measureLine,
  pointAlongLine,
  sliceLineAtDistance,
  sliceRouteAtDistance,
} from "./route-animation-geometry";
import { type VideoSize, canvasMaxTextureSize, captureRenderScale } from "./canvas-video";
import { type AircraftKind, getAircraftGltfUri } from "./route-aircraft-meshes";
import { aircraftModelUrl } from "./route-aircraft-models";
import {
  ROUTE_MODEL_MIN_PIXELS,
  type ResolvedAircraftModel,
  type RouteModelAttitude,
  RouteModelLoadFallback,
  aircraftDrawScale,
  aircraftGroundLiftMeters,
  aircraftModelScale,
  cesiumModelHeadingPitchRoll,
  resolveAircraftModel,
  routeModelAttitudeForRoute,
} from "./route-animation-model";
import {
  ROUTE_CAMERA_TURN_SEC,
  ROUTE_PILOT_EYE_M,
  RouteCameraEase,
  type RouteCameraPose,
  cameraHeading,
  routeCameraPose,
  shouldEaseRouteCamera,
} from "./route-camera";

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

/** No land is below this height: the shore of the Dead Sea is at about -430 m. */
const LOWEST_LAND_M = -500;
/** No sea floor is below this height: the deepest trench is about 11 km deep. */
const LOWEST_SEA_FLOOR_M = -12_000;
/**
 * From this zoom on (some 50 km away), the tiles that a settled view draws are
 * at most a few hundred meters off. Further out they can be kilometers off.
 */
const SEA_FLOOR_MIN_ZOOM = 10;

const MAX_PROBE_BYTES = 4096;
const GLB_MIN_HEADER_BYTES = 20;

/**
 * Inspect accumulated leading bytes of a response body:
 * - `"valid"` when it has a valid GLB header or begins with a glTF JSON `{`;
 * - `"invalid"` when it definitely cannot be a GLB or glTF JSON;
 * - `"more"` when more bytes are needed (e.g., split magic or leading whitespace).
 */
function classifyModelPrefix(bytes: Uint8Array, done: boolean): "valid" | "invalid" | "more" {
  if (bytes.length === 0) return done ? "invalid" : "more";

  // Check GLB magic prefix ("glTF" = 0x67 0x6c 0x54 0x46).
  const magic = [0x67, 0x6c, 0x54, 0x46];
  let matchesMagic = true;
  const checkLen = Math.min(bytes.length, 4);
  for (let i = 0; i < checkLen; i += 1) {
    if (bytes[i] !== magic[i]) {
      matchesMagic = false;
      break;
    }
  }
  if (matchesMagic) {
    if (bytes.length < GLB_MIN_HEADER_BYTES) return done ? "invalid" : "more";
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint32(4, true);
    const totalLength = view.getUint32(8, true);
    if ((version !== 1 && version !== 2) || totalLength < GLB_MIN_HEADER_BYTES) {
      return "invalid";
    }
    if (version === 2) {
      const firstChunkLength = view.getUint32(12, true);
      const firstChunkType = view.getUint32(16, true);
      // First chunk in a GLB 2.0 file must be JSON (0x4e4f534a).
      if (firstChunkLength === 0 || firstChunkType !== 0x4e4f534a) return "invalid";
    }
    return "valid";
  }

  // Otherwise expect optional UTF-8 BOM + ASCII whitespace followed by "{".
  let offset = 0;
  if (bytes[0] === 0xef) {
    if (bytes.length < 3) return done ? "invalid" : "more";
    if (bytes[1] === 0xbb && bytes[2] === 0xbf) offset = 3;
  }
  for (let i = offset; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
    return byte === 0x7b ? "valid" : "invalid";
  }
  return done || bytes.length >= MAX_PROBE_BYTES ? "invalid" : "more";
}

/**
 * Checks that `url` answers with a model: a successful response whose leading
 * bytes form a valid GLB header or glTF JSON object. Reads across chunk
 * boundaries up to a bounded prefix, then cancels the rest of the stream.
 *
 * @param url - The custom model URL
 * @returns True when the response header looks like a glTF/GLB model
 */
export async function defaultProbeModel(url: string): Promise<boolean> {
  if (typeof fetch !== "function") return true;
  const response = await fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return false;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    if (typeof response.arrayBuffer === "function") {
      const buf = await response.arrayBuffer();
      return (
        classifyModelPrefix(
          new Uint8Array(buf, 0, Math.min(buf.byteLength, MAX_PROBE_BYTES)),
          true,
        ) === "valid"
      );
    }
    return false;
  }
  const collected = new Uint8Array(MAX_PROBE_BYTES);
  let length = 0;
  try {
    while (length < MAX_PROBE_BYTES) {
      const { value, done } = await reader.read();
      if (value && value.byteLength > 0) {
        const copyLen = Math.min(value.byteLength, MAX_PROBE_BYTES - length);
        collected.set(value.subarray(0, copyLen), length);
        length += copyLen;
      }
      const verdict = classifyModelPrefix(collected.subarray(0, length), Boolean(done));
      if (verdict === "valid") return true;
      if (verdict === "invalid" || done) return false;
    }
    return false;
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

/** Cesium forgets the heading of a camera that looks exactly straight down. */
const MIN_PITCH = 0.05;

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
  private modelAttitude: RouteModelAttitude = { heading: 0, pitch: 0, roll: 0 };
  private modelResolvedKind: AircraftKind | "custom" = "drone";
  private modelGroundAircraft: AircraftKind | null = null;

  private lastTrailColor = "";
  private lastClampToGround: boolean;
  private lastElevationActive: boolean;
  private lastBillboardKey = "";
  private lastModelUri = "";
  private lastModelMinPixelSize = -1;
  private lastModelHeightReference = -1;
  private lastModelColorKey = "";
  private readonly probeModel: (url: string) => Promise<boolean>;
  private readonly hasCustomProbe: boolean;
  private readonly modelFallback = new RouteModelLoadFallback();
  private readonly probeTokens = new Map<string, number>();
  private nextProbeToken = 1;
  private activeCustomModelUrl: string | null = null;
  private activeCustomModelToken: number | null = null;
  private removePrimitiveAddedListener: (() => void) | null = null;
  private removeModelErrorListener: (() => void) | null = null;

  // Follow-camera view state: the ease after a view change, the playback time
  // spent in the view (for the orbit and the sweep), and whether the camera is in the cockpit.
  private readonly cameraEase = new RouteCameraEase();
  private viewSeconds = 0;
  /** Playback time before the current view: a model's animations run on when the view changes. */
  private earlierSeconds = 0;
  private inPilot = false;
  /** Last terrain height the pilot camera stood on, for places not loaded yet; null before that. */
  private pilotGroundM: number | null = null;
  private stopTerrainWatch: (() => void) | null = null;
  /** Whether the globe still keeps the last follow view on the terrain. */
  private following = false;
  /** Whether something else has moved the globe camera since the pilot view placed it. */
  private pilotCameraMoved: (() => boolean) | undefined;

  private rafId: number | null = null;
  private lastFrame: number | null = null;
  /** Whether a video export plays the route with {@link step} instead of the clock. */
  private stepped = false;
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
    this.hasCustomProbe = options.probeModel !== undefined;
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

    const primitives = globe.scene?.primitives as
      | {
          primitiveAdded?: {
            addEventListener?: (cb: (primitive: unknown) => void) => (() => void) | void;
            removeEventListener?: (cb: (primitive: unknown) => void) => void;
          };
        }
      | undefined;
    if (primitives?.primitiveAdded?.addEventListener) {
      const onPrimitiveAdded = (primitive: unknown): void => {
        this.attachModelPrimitiveErrorListener(primitive);
        this.playModelAnimations(primitive);
      };
      const maybeUnsub = primitives.primitiveAdded.addEventListener(onPrimitiveAdded);
      this.removePrimitiveAddedListener =
        typeof maybeUnsub === "function"
          ? maybeUnsub
          : () => primitives.primitiveAdded?.removeEventListener?.(onPrimitiveAdded);
    }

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

  /** Whether every globe tile in view has loaded. */
  tilesLoaded(): boolean {
    return this.globe.viewer.scene.globe?.tilesLoaded ?? true;
  }

  /** Whether the marker and trail are on the globe as last set, which is at once. */
  routeDrawn(): boolean {
    return true;
  }

  /**
   * Raise the drawing buffer to cover a video of `size`, and call `onFrame`
   * right after each frame is drawn (one is drawn at once). Returns a function
   * that stops the calls and restores the previous resolution scale.
   */
  captureFrames(size: VideoSize, onFrame: () => void): () => void {
    const { viewer, canvas } = this.globe;
    const previous = viewer.resolutionScale;
    const current = canvas.width / canvas.clientWidth;
    const next = captureRenderScale(
      canvas.clientWidth,
      canvas.clientHeight,
      size,
      current,
      canvasMaxTextureSize(canvas),
    );
    const removeListener = viewer.scene.postRender.addEventListener(onFrame);
    const stop = () => {
      removeListener();
      if (viewer.isDestroyed?.()) return;
      viewer.resolutionScale = previous;
      viewer.resize();
      this.globe.requestRender();
    };
    try {
      if (next > current) viewer.resolutionScale = (previous * next) / current;
      viewer.resize();
      viewer.render();
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }

  /** Replace the route the marker follows and re-render at the current progress. */
  setRoute(coords: LngLat[], elevations: number[] = []): void {
    this.coords = coords;
    this.elevations = elevations;
    const { cumulative, totalMeters } = measureLine(coords);
    this.cumulative = cumulative;
    this.totalMeters = totalMeters;
    // The height was that of the previous route.
    this.pilotGroundM = null;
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
      this.probeTokens.delete(previous);
    }
    const viewChanged =
      this.settings.followCamera &&
      settings.followCamera &&
      settings.cameraView !== this.settings.cameraView;
    // The time played without Follow was not spent in the view.
    if (settings.followCamera && !this.settings.followCamera) this.restartViewTime();
    this.settings = settings;
    if (viewChanged) {
      this.restartViewTime();
      if (shouldEaseRouteCamera()) this.cameraEase.start(this.readCamera(), performance.now());
      else this.cameraEase.cancel();
    }
    this.render();
    if (settings.playing && !wasPlaying && this.totalMeters > 0) this.play();
    else if (!settings.playing && wasPlaying) this.pause();
  }

  private restartViewTime(): void {
    this.earlierSeconds += this.viewSeconds;
    this.viewSeconds = 0;
  }

  /** Seconds played so far, which place a model's animations (its rotors). */
  private playedSeconds(): number {
    return this.earlierSeconds + this.viewSeconds;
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
      this.releaseCamera();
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
    this.applyFollowCamera(distance, point);
    // Looking out from the aircraft, it is not drawn.
    if (this.inPilot) {
      this.markerEntity.show = false;
      if (this.modelEntity) this.modelEntity.show = false;
    }
    this.globe.requestRender();
  }

  play(): void {
    if (this.destroyed || this.stepped || this.rafId !== null || this.totalMeters <= 0) return;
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
    this.cameraEase.cancel();
    this.removeModelErrorListener?.();
    this.removeModelErrorListener = null;
    this.removePrimitiveAddedListener?.();
    this.removePrimitiveAddedListener = null;
    this.probeTokens.clear();
    this.trailPositions = [];
    this.markerPosition = undefined;
    try {
      if (!this.globe.viewer.isDestroyed?.()) {
        this.releaseCamera();
        this.globe.viewer.dataSources?.remove(this.dataSource, true);
        this.globe.requestRender();
      }
    } catch {
      // Viewer already destroyed.
    }
    this.leavePilot();
  }

  /** Let {@link step} play the route instead of the clock, or give it back to the clock. */
  setStepped(stepped: boolean): void {
    this.stepped = stepped;
    if (stepped) this.pause();
    else if (this.settings.playing) this.play();
  }

  /** Play the route on by `seconds`. */
  step(seconds: number): void {
    this.viewSeconds += seconds;
    this.onAdvance((seconds * this.settings.speedMps) / this.totalMeters);
  }

  private tick(now: number): void {
    this.rafId = null;
    if (this.destroyed || !this.settings.playing || this.totalMeters <= 0) return;
    if (this.lastFrame !== null) {
      this.step(Math.min(0.25, (now - this.lastFrame) / 1000));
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
   * built-in aircraft is a glTF tinted by the marker colour; a custom
   * link that fails to load is replaced by the drone.
   */
  private syncModel(distance: number): void {
    if (this.settings.markerStyle !== "model") {
      this.activeCustomModelUrl = null;
      this.activeCustomModelToken = null;
      if (this.modelEntity) this.modelEntity.show = false;
      return;
    }
    const model = resolveAircraftModel(this.settings, this.modelFallback.failedUrls);
    const isCustom = model.kind === "custom" && Boolean(model.url);
    const url = this.modelUri(model);
    this.modelResolvedKind = isCustom ? "custom" : (model.kind as AircraftKind);
    const minPixelSize = isCustom ? MODEL_MIN_PIXEL_SIZE : 0;
    if (isCustom && model.url) {
      this.probeCustomModel(model.url);
      this.activeCustomModelUrl = model.url;
      this.activeCustomModelToken = this.probeTokens.get(model.url) ?? null;
    } else {
      this.activeCustomModelUrl = null;
      this.activeCustomModelToken = null;
    }

    const attitude = routeModelAttitudeForRoute(
      this.coords,
      this.cumulative,
      distance,
      this.settings,
      this.elevations,
      this.elevation,
    );
    this.modelAttitude = attitude;

    // On a flat route a built-in aircraft (centred on its box) rests on the
    // ground: positioned above terrain by its rotated, pixel-floored clearance.
    // A custom model has no known extent, so it stays clamped to the ground.
    const { Cesium } = this.globe;
    const restOnGround = !this.elevation.active && !isCustom;
    this.modelGroundAircraft = restOnGround ? (model.kind as AircraftKind) : null;
    const heightReference = restOnGround
      ? Cesium.HeightReference.RELATIVE_TO_GROUND
      : this.markerHeightReference();
    // Built-ins are one glTF per kind, tinted by the marker colour, so a
    // colour change does not reload the model. A custom model keeps its own colours.
    const tint = isCustom ? "#ffffff" : this.settings.color;

    const entity = this.ensureModelEntity(url, minPixelSize, heightReference, tint);
    this.modelOrientation = this.makeModelOrientation(
      attitude,
      isCustom ? this.settings.modelHeadingOffset : 0,
    );

    const graphics = entity.model;
    if (graphics) {
      if (url !== this.lastModelUri) {
        graphics.uri = this.makeConstProp(url) as never;
        this.lastModelUri = url;
      }
      if (minPixelSize !== this.lastModelMinPixelSize) {
        graphics.minimumPixelSize = this.makeConstProp(minPixelSize) as never;
        this.lastModelMinPixelSize = minPixelSize;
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

  /**
   * Compute the rendered scale in meters per model unit. Built-in aircraft use
   * the same pixel-floored draw scale for both geometry and ground clearance so
   * the size-scaled pixel floor never floats above or clips below flat terrain.
   */
  private computeModelScale(): number {
    if (this.modelResolvedKind === "custom") {
      return aircraftModelScale("custom", this.settings.modelScale);
    }
    const zoom = this.globe.readView?.().zoom ?? Number.NaN;
    return aircraftDrawScale(
      this.modelResolvedKind,
      this.settings.modelScale,
      zoom,
      this.markerCoord[1],
    );
  }

  /**
   * Compute the model entity position dynamically so ground clearance matches
   * the exact rendered scale from {@link computeModelScale} and banking.
   */
  private computeModelPosition(): unknown {
    const kind = this.modelGroundAircraft;
    if (!kind) return this.markerPosition;
    const renderedScale = this.computeModelScale();
    const lift = aircraftGroundLiftMeters(kind, renderedScale, this.modelAttitude);
    return this.globe.Cesium.Cartesian3.fromDegrees(this.markerCoord[0], this.markerCoord[1], lift);
  }

  private modelUri(model: ResolvedAircraftModel): string {
    if (model.kind === "custom" && model.url) return model.url;
    const kind = model.kind === "custom" ? "drone" : model.kind;
    // Unpainted, because the tint colours it: Cesium would reload the file on every new colour.
    return aircraftModelUrl(kind, null, this.handleModelReady) ?? getAircraftGltfUri(kind);
  }

  /** The aircraft's own model has loaded: it takes over from the generated mesh. */
  private readonly handleModelReady = (): void => {
    if (!this.destroyed) this.render();
  };

  /** Record a custom URL failure only if it still matches the active probe attempt. */
  private failCustomModel(url: string, token: number, error?: unknown): void {
    if (this.destroyed || this.probeTokens.get(url) !== token) return;
    if (!this.modelFallback.fail(url, error)) return;
    this.render();
  }

  /** Hook Cesium's live Model primitive errorEvent so runtime .bin/resource errors fall back. */
  private attachModelPrimitiveErrorListener(primitive: unknown): void {
    if (!this.modelEntity || !primitive || typeof primitive !== "object") return;
    const modelPrim = primitive as {
      id?: unknown;
      incrementallyLoadTextures?: boolean;
      _resource?: { url?: string };
      errorEvent?: {
        addEventListener?: (cb: (err: unknown) => void) => (() => void) | void;
        removeEventListener?: (cb: (err: unknown) => void) => void;
      };
    };
    if (modelPrim.id !== this.modelEntity || !modelPrim.errorEvent?.addEventListener) return;
    const url = this.activeCustomModelUrl;
    const token = this.activeCustomModelToken;
    if (!url || token === null) return;
    // Ignore a late-arriving primitive created for a previously selected URL.
    const primUrl = modelPrim._resource?.url;
    if (typeof primUrl === "string" && primUrl !== url) return;
    this.removeModelErrorListener?.();
    this.removeModelErrorListener = null;
    const onError = (error: unknown): void => {
      const name =
        error && typeof error === "object" && "name" in error
          ? String((error as { name?: unknown }).name)
          : "";
      if (name === "TextureError" && modelPrim.incrementallyLoadTextures) return;
      this.failCustomModel(url, token, error);
    };
    const maybeUnsub = modelPrim.errorEvent.addEventListener(onError);
    this.removeModelErrorListener =
      typeof maybeUnsub === "function"
        ? maybeUnsub
        : () => modelPrim.errorEvent?.removeEventListener?.(onError);
  }

  /**
   * Play the model's animations (its rotors) by the playback time. The globe's
   * clock normally stands still, and runs on while a video export waits.
   */
  private playModelAnimations(primitive: unknown): void {
    const model = primitive as Partial<Model> | undefined;
    if (!this.modelEntity || model?.id !== this.modelEntity) return;
    model.readyEvent?.addEventListener(() => {
      const animations = model.activeAnimations;
      if (!animations) return;
      animations.animateWhilePaused = true;
      animations.addAll({
        loop: this.globe.Cesium.ModelAnimationLoop.REPEAT,
        animationTime: (duration: number) => this.playedSeconds() / duration,
      });
    });
  }

  /** Check a custom URL once; if it fails, remember it and redraw with the drone. */
  private probeCustomModel(url: string): void {
    if (this.probeTokens.has(url)) return;
    const token = this.nextProbeToken++;
    this.probeTokens.set(url, token);
    const validate = async (): Promise<void> => {
      const ok = await this.probeModel(url);
      if (!ok) {
        this.failCustomModel(url, token, new Error("model request failed"));
        return;
      }
      // In real Cesium (when no test probe override is injected), also validate
      // glTF/GLB parsing via Model.fromGltfAsync so truncated/malformed models
      // fall back instead of silently rendering blank.
      if (!this.hasCustomProbe) {
        const fromGltfAsync = (
          this.globe.Cesium as unknown as {
            Model?: {
              fromGltfAsync?: (opts: {
                url: string;
              }) => Promise<{ destroy?: () => void } | undefined>;
            };
          }
        ).Model?.fromGltfAsync;
        if (typeof fromGltfAsync === "function") {
          const parsed = await fromGltfAsync({ url });
          parsed?.destroy?.();
        }
      }
    };
    void validate().catch((error) => this.failCustomModel(url, token, error));
  }

  private ensureModelEntity(
    url: string,
    minPixelSize: number,
    heightReference: number,
    tint: string,
  ): Entity {
    if (this.modelEntity) return this.modelEntity;
    const { Cesium } = this.globe;
    this.lastModelUri = url;
    this.lastModelMinPixelSize = minPixelSize;
    this.lastModelHeightReference = heightReference;
    this.lastModelColorKey = tint;
    this.modelEntity = this.dataSource.entities.add({
      id: ROUTE_ANIM_MODEL_ID,
      show: false,
      position: new Cesium.CallbackProperty(() => this.computeModelPosition(), false) as never,
      orientation: new Cesium.CallbackProperty(() => this.modelOrientation, false) as never,
      model: {
        uri: url,
        scale: new Cesium.CallbackProperty(() => this.computeModelScale(), false) as never,
        minimumPixelSize: minPixelSize,
        heightReference,
        color: Cesium.Color.fromCssColorString(tint),
        colorBlendMode: Cesium.ColorBlendMode?.HIGHLIGHT,
        // Left to playModelAnimations: Cesium would play them by the globe's clock.
        runAnimations: false,
      },
    });
    return this.modelEntity;
  }

  /** The model's orientation quaternion at the current marker position. */
  private makeModelOrientation(attitude: RouteModelAttitude, headingOffset = 0): unknown {
    const { Cartesian3, HeadingPitchRoll, Quaternion, Transforms } = this.globe.Cesium;
    if (!this.markerPosition || !Transforms?.headingPitchRollQuaternion || !HeadingPitchRoll) {
      return undefined;
    }
    const hpr = cesiumModelHeadingPitchRoll(attitude);
    const base = Transforms.headingPitchRollQuaternion(
      this.markerPosition as never,
      new HeadingPitchRoll(hpr.heading, hpr.pitch, hpr.roll),
    );
    if (!headingOffset || !Quaternion?.fromAxisAngle) return base;
    // Clockwise seen from above is a negative turn about the model's own up
    // axis (+Z in Cesium's model frame), applied before the attitude.
    const turn = Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, (-headingOffset * Math.PI) / 180);
    return Quaternion.multiply(base, turn, base);
  }

  /** Move the camera to the selected view of the marker, if following. */
  private applyFollowCamera(
    distance: number,
    point: { coord: LngLat; bearing: number; elevation: number },
  ): void {
    if (!this.settings.followCamera || !this.globe.setCameraView) {
      this.releaseCamera();
      return;
    }
    const { coord } = point;
    const heading = cameraHeading(
      this.coords,
      this.cumulative,
      distance,
      this.settings.speedMps * ROUTE_CAMERA_TURN_SEC,
    );
    let mapBearing = heading;
    if (!this.settings.followRotate) {
      const turned = this.globe.camera?.heading;
      if (typeof turned === "number" && Number.isFinite(turned)) {
        mapBearing = ((((turned * 180) / Math.PI) % 360) + 360) % 360;
      } else {
        mapBearing = this.globe.readView?.().bearing ?? 0;
      }
    }
    const view = this.settings.cameraView;
    // The globe places a camera by the ground under its center, so the pose's
    // altitude is not used here.
    const pose = routeCameraPose(view, {
      coord: [coord[0], coord[1]],
      headingDeg: heading,
      altitudeM: 0,
      followPitch: this.settings.followPitch,
      followZoom: this.settings.followZoom,
      followRotate: this.settings.followRotate,
      mapBearing,
      elapsedSec: this.viewSeconds,
    });
    if (view === "pilot") {
      if (this.applyPilotCamera(distance, point, pose)) return;
    } else {
      this.leavePilot();
    }
    const shown = this.cameraEase.apply(pose, performance.now());
    this.globe.setCameraView(
      {
        center: shown.center,
        zoom: shown.zoom,
        pitch: Math.max(shown.pitch, MIN_PITCH),
        bearing: shown.bearing,
      },
      // Playback places the camera in every frame. While paused, nothing else
      // moves it up when the terrain loads.
      { keepOnTerrain: !this.settings.playing },
    );
    this.following = true;
    // Playback already renders every frame.
    if (!this.settings.playing) this.cameraEase.schedule(() => this.render());
  }

  /**
   * Put the camera in the aircraft, looking along the heading with the route's
   * climb. False where the camera cannot be placed freely (a 2D or Columbus
   * view), or while no terrain height is known yet, which leaves the chase
   * view. The switch is a jump: a free camera has no map pose to ease to.
   */
  private applyPilotCamera(
    distance: number,
    point: { coord: LngLat; bearing: number; elevation: number },
    chasePose: RouteCameraPose,
  ): boolean {
    const { Cesium, scene } = this.globe;
    const camera = this.globe.camera as
      | {
          setView?: (options: {
            destination: unknown;
            orientation: { heading: number; pitch: number; roll: number };
          }) => void;
        }
      | undefined;
    if (!camera?.setView || (Cesium.SceneMode && scene.mode !== Cesium.SceneMode.SCENE3D)) {
      this.leavePilot();
      return false;
    }
    const { active, verticalScale, offset } = this.elevation;
    let altitude = point.elevation * verticalScale + offset;
    if (active) {
      this.stopTerrainWatch?.();
      this.stopTerrainWatch = null;
    } else {
      // The terrain here may load, or sharpen, after a paused camera was placed.
      this.stopTerrainWatch ??=
        scene.postRender?.addEventListener(() => {
          const settled =
            scene.globe?.tilesLoaded === true &&
            (this.inPilot || this.settings.followZoom >= SEA_FLOOR_MIN_ZOOM);
          const ground = this.pilotGroundHeight(settled);
          if (ground === undefined || ground === this.pilotGroundM) return;
          // Never pull back a camera that the user or another tool has moved since.
          if (this.inPilot && this.pilotCameraMoved?.()) return;
          this.pilotGroundM = ground;
          this.render();
        }) ?? null;
      const ground = this.pilotGroundHeight() ?? this.pilotGroundM;
      if (ground === null) {
        this.inPilot = false;
        return false;
      }
      this.pilotGroundM = altitude = ground;
    }
    this.cameraEase.cancel();
    // The host puts its last placement back when more terrain loads. Setting a
    // view through it ends that; the direct setView below does not.
    if (!this.inPilot) this.globe.setCameraView?.(chasePose);
    this.inPilot = true;
    const [lng, lat] = point.coord;
    const climb = routeModelAttitudeForRoute(
      this.coords,
      this.cumulative,
      distance,
      this.settings,
      this.elevations,
      this.elevation,
    ).pitch;
    camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(lng, lat, altitude + ROUTE_PILOT_EYE_M),
      orientation: {
        heading: (chasePose.bearing * Math.PI) / 180,
        pitch: (climb * Math.PI) / 180,
        roll: 0,
      },
    });
    this.pilotCameraMoved = this.globe.trackCamera?.();
    return true;
  }

  /**
   * Height of the loaded terrain under the marker as drawn, 0 without a drawn
   * globe, or undefined. The flat triangles of a coarse tile lie far below the
   * globe, and a camera put there would never see the terrain load. So a height
   * below all land only counts as the sea floor when `settled`, that is, once every
   * tile of a view that is near enough to need fine ones has loaded.
   */
  private pilotGroundHeight(settled = false): number | undefined {
    const { Cesium, scene } = this.globe;
    const [lng, lat] = this.markerCoord;
    if (!scene.globe || scene.globe.show === false) return 0;
    // This is the drawn height, which has the terrain exaggeration in it.
    const height = scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lng, lat));
    const lowest =
      (settled ? LOWEST_SEA_FLOOR_M : LOWEST_LAND_M) * Math.max(scene.verticalExaggeration ?? 1, 1);
    return height !== undefined && height < lowest ? undefined : height;
  }

  /** Stop any ease and move the camera out of the aircraft, back to a chase view of its place. */
  private releaseCamera(): void {
    this.cameraEase.cancel();
    if (this.inPilot) {
      this.globe.setCameraView?.({
        center: this.markerCoord,
        zoom: this.settings.followZoom,
        pitch: this.settings.followPitch,
        bearing: this.globe.readView?.().bearing ?? this.markerBearing,
      });
    } else if (this.following) {
      // Another tool may move the camera from here, so the globe must not put it back.
      this.globe.releaseCameraView?.();
    }
    this.following = false;
    this.leavePilot();
  }

  /** Forget the cockpit without moving the camera, which something else has placed. */
  leavePilot(): void {
    this.inPilot = false;
    this.pilotGroundM = null;
    this.stopTerrainWatch?.();
    this.stopTerrainWatch = null;
  }

  /** The camera as it is, where an ease to another view starts. */
  private readCamera(): RouteCameraPose {
    // Out of the cockpit the view read back is far down the look direction, so
    // start from a low chase behind the aircraft instead.
    if (this.inPilot) {
      return {
        center: this.markerCoord,
        zoom: this.settings.followZoom,
        pitch: 85,
        bearing: this.markerBearing,
        altitudeM: 0,
      };
    }
    const view = this.globe.readView?.();
    return {
      center: view?.center ?? this.markerCoord,
      zoom: view?.zoom ?? this.settings.followZoom,
      pitch: view?.pitch ?? this.settings.followPitch,
      bearing: view?.bearing ?? this.markerBearing,
      altitudeM: 0,
    };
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

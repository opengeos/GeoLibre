import { routeAnimationPanelStore } from "../builtin-plugin-panels";
import { ROUTE_ANIMATION_PLUGIN_ID } from "../plugin-ids";
export { ROUTE_ANIMATION_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { DEFAULT_ROUTE_ANIMATION_SETTINGS } from "../builtin-plugin-defaults";
export { DEFAULT_ROUTE_ANIMATION_SETTINGS } from "../builtin-plugin-defaults";
import { updateGeoJsonSourceData } from "@geolibre/map/geojson-source-data";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { Feature, LineString, Point } from "geojson";
import type { Layer } from "@deck.gl/core";
import {
  getActiveMeanRadiusMeters,
  sampleMapTerrainPoint,
  type TerrainMapLike,
  useAppStore,
} from "@geolibre/core";
import type { GeoLibreAppAPI, GeoLibreDeckGL, GeoLibrePlugin } from "../types";
import { getStyleMap } from "./style-map";
import { colorToRgba } from "./deck-style-utils";
import {
  ensureSharedDeckOverlay,
  setSharedDeckLayers,
  syncSharedDeckDrawingBuffer,
} from "./shared-deck-overlay";
import {
  type LngLat,
  measureLine,
  pointAlongLine,
  roundCorners,
  type RouteWithElevation,
  sliceLineAtDistance,
  sliceRouteAtDistance,
} from "./route-animation-geometry";
import { LocalizedError } from "../localized-error";
import {
  ROUTE_CAMERA_TURN_SEC,
  ROUTE_CAMERA_VIEWS,
  ROUTE_PILOT_EYE_M,
  ROUTE_PILOT_LOOKAHEAD_M,
  RouteCameraEase,
  type RouteCameraPose,
  type RouteCameraView,
  cameraHeading,
  pilotLookAhead,
  routeCameraPose,
  shouldEaseRouteCamera,
} from "./route-camera";
import {
  type VideoSize,
  canvasMaxTextureSize,
  captureRenderScale,
  coverCropRect,
} from "./canvas-video";
import { type RouteFrameEncoder, createRouteFrameEncoder } from "./route-video-encoder";
import { CesiumRouteAnimationEngine } from "./cesium-route-animation";
import { buildRouteModelDeckLayer, type RouteModelDeckOptions } from "./route-animation-deck-model";
import type { AircraftKind } from "./route-aircraft-meshes";
import { aircraftModelUrl } from "./route-aircraft-models";
import { AIRCRAFT_DEFAULT_SPEED_MPS } from "./route-flight-plan";
import {
  flightPlansEqual,
  normalizeFlightPlan,
  type FlightPlan,
} from "./route-flight-plan-feature";
import {
  ROUTE_AIRCRAFT_CHOICES,
  ROUTE_MODEL_HEADING_OFFSET_MAX,
  ROUTE_MODEL_HEADING_OFFSET_MIN,
  ROUTE_MODEL_SCALE_MAX,
  ROUTE_MODEL_SCALE_MIN,
  type RouteAircraftChoice,
  RouteModelLoadFallback,
  aircraftDrawScale,
  aircraftGroundLiftMeters,
  isAllowedRouteModelUrl,
  resolveAircraftModel,
  routeModelAttitudeForRoute,
} from "./route-animation-model";

export { ROUTE_CAMERA_VIEWS, type RouteCameraView } from "./route-camera";

/**
 * How the selected route layer is being drawn, so the animated marker/trail can
 * match it. When `active`, the layer renders through the deck.gl overlay at its
 * coordinate Z values (Style panel's "3D (Z values)" mode), so the marker/trail
 * must be lifted by the same `z * verticalScale + offset` transform to ride the
 * elevated line instead of its flat ground projection (see #1210).
 */
export interface RouteElevationConfig {
  /** Whether the layer is rendered in 3D (Z values) mode. */
  active: boolean;
  /** Vertical exaggeration multiplier applied to each Z value. */
  verticalScale: number;
  /** Constant altitude (meters) added after scaling. */
  offset: number;
}

const FLAT_ELEVATION: RouteElevationConfig = {
  active: false,
  verticalScale: 1,
  offset: 0,
};

const ROUTE_ANIM_DECK_SOURCE = "route-anim";

/** Short, stable FNV-1a suffix so each custom model URL gets its own deck.gl layer id. */
function customModelLayerId(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return `${ROUTE_ANIM_DECK_SOURCE}-model-custom-${hex}-${url.length}`;
}

/**
 * GeoLibre route-animation plugin.
 *
 * Animates a marker along any line layer already loaded in the project — the
 * GeoLibre take on MapLibre's "update a feature in realtime" example. A floating
 * panel (rendered by the desktop shell) picks the line layer and drives play /
 * pause / speed / loop, plus an optional camera chase (tilt / zoom / rotate),
 * heading rotation, and a growing trail. In flat 2D the marker, trail, and the
 * arrow icon are native MapLibre sources/layers the engine owns directly (like
 * the sun simulation), updated via `GeoJSONSource.setData` every animation
 * frame. When the selected layer is drawn in the Style panel's "3D (Z values)"
 * mode, the marker and trail instead render through the shared deck.gl overlay
 * at the same `z * verticalScale + offset` altitude as the line, so they ride
 * the elevated track rather than its flat ground projection (see #1210). The
 * `model` marker style draws a glTF model through that overlay in both modes
 * (at ground level on a flat route), oriented by `route-animation-model`. The
 * route geometry itself is resolved by the panel (it has store + map access) and
 * handed to the engine via {@link setRouteAnimationRoute}; only the lightweight
 * settings persist with the project, so a saved file reopens on the same layer
 * without embedding geometry.
 */

const MARKER_SOURCE_ID = "geolibre-route-anim-marker-source";
const MARKER_LAYER_ID = "geolibre-route-anim-marker-layer";
const POINT_LAYER_ID = "geolibre-route-anim-point-layer";
const TRAIL_SOURCE_ID = "geolibre-route-anim-trail-source";
const TRAIL_LAYER_ID = "geolibre-route-anim-trail-layer";
const ARROW_ICON_ID = "geolibre-route-anim-arrow";

/**
 * How the moving position is drawn:
 * - `arrow` — a chevron that rotates to point along the direction of travel;
 * - `point` — a plain circle (no rotation), for when heading is ambiguous;
 * - `none`  — nothing (useful with a trail and/or camera follow only);
 * - `model` — a 3D aircraft turned to the heading, pitched with the climb and
 *   optionally banked into turns: a built-in drone, plane or helicopter, or a
 *   user-supplied glTF/GLB (`aircraft: "custom"` with `modelUrl`). A custom link
 *   that is empty or fails to load draws the drone (see `resolveAircraftModel`).
 */
export type RouteMarkerStyle = "arrow" | "point" | "none" | "model";

/**
 * Styles offered by the panel's marker picker, which are also every style a
 * saved project may hold. Typed as its literal values so each option has a
 * catalog label.
 */
export const ROUTE_MARKER_STYLES = [
  "arrow",
  "point",
  "none",
  "model",
] as const satisfies readonly RouteMarkerStyle[];

/** Video export sizes; `screen` records the map canvas at its own size. */
export const ROUTE_VIDEO_PRESETS = {
  screen: { bitsPerSecond: 12_000_000 },
  "1080p": { size: { width: 1920, height: 1080 }, bitsPerSecond: 12_000_000 },
  "720p": { size: { width: 1280, height: 720 }, bitsPerSecond: 8_000_000 },
  "480p": { size: { width: 854, height: 480 }, bitsPerSecond: 4_000_000 },
  "360p": { size: { width: 640, height: 360 }, bitsPerSecond: 2_000_000 },
  "180p": { size: { width: 320, height: 180 }, bitsPerSecond: 1_000_000 },
} as const satisfies Record<string, { size?: VideoSize; bitsPerSecond: number }>;

export type RouteVideoPreset = keyof typeof ROUTE_VIDEO_PRESETS;

/** Frame rates offered for video export. */
export const ROUTE_VIDEO_FRAME_RATES = [24, 30, 60] as const;

export type RouteVideoFrameRate = (typeof ROUTE_VIDEO_FRAME_RATES)[number];

/** Persisted, user-tunable state of the route animation. */
export interface RouteAnimationSettings {
  /** Id of the store line layer the marker follows, or null when unset. */
  layerId: string | null;
  /** Whether the marker is animating forward. */
  playing: boolean;
  /** Ground speed of the marker in meters per real second of playback. */
  speedMps: number;
  /**
   * True once the user has set the speed themselves; picking an aircraft then
   * leaves it alone. False while the speed is the app default or one the panel
   * applied from an aircraft.
   */
  speedManual: boolean;
  /** When true, playback wraps to the start instead of stopping at the end. */
  loop: boolean;
  /** Fraction of the route traversed, in `[0, 1]`. */
  progress: number;
  /** When true, the camera chases the marker (see the follow-camera fields). */
  followCamera: boolean;
  /**
   * Camera pitch (degrees, `0` = straight down) held while following. Lets the
   * follow view tilt into a 3D chase so it tracks an elevated track instead of
   * snapping flat (see opengeos/GeoLibre#1211).
   */
  followPitch: number;
  /** Camera zoom held while following. */
  followZoom: number;
  /**
   * When true, the map rotates so the direction of travel points up-screen (a
   * chase cam). When false the map stays north-up while following. Only for the
   * chase and bird's eye views; the others always turn with the route.
   */
  followRotate: boolean;
  /**
   * The view of the follow camera (see route-camera.ts). Only applies while
   * `followCamera` is on; "chase" uses the pitch, zoom and rotate above.
   */
  cameraView: RouteCameraView;
  /** Which marker to draw at the moving position. */
  markerStyle: RouteMarkerStyle;
  /** When true, a line is drawn over the portion of the route already traveled. */
  showTrail: boolean;
  /** Hex color (`#rgb`/`#rrggbb`) of the marker and trail. */
  color: string;
  /** Which aircraft the `model` marker draws. */
  aircraft: RouteAircraftChoice;
  /**
   * glTF/GLB model drawn when `aircraft` is `"custom"`. Empty draws the drone.
   */
  modelUrl: string;
  /**
   * Size multiplier for the model. A custom model's units are meters at 1; a
   * built-in aircraft is drawn at its real length (drone 1 m, helicopter
   * 12 m, plane 8.3 m) times this.
   */
  modelScale: number;
  /** When true, the model rolls into turns (up to `ROUTE_MODEL_MAX_BANK_DEG`). */
  modelBank: boolean;
  /**
   * Clockwise turn (degrees, seen from above) applied to the model about its up
   * axis, for a model whose nose does not face glTF's +Z (180 for one that flies
   * backwards).
   */
  modelHeadingOffset: number;
  /**
   * How far before each corner of the route (meters) the marker starts to turn,
   * so it flies an arc past the corner. `0` keeps the corners sharp.
   */
  cornerDistance: number;
  /**
   * The planned flight (click points, heights, take-off and landing), saved with
   * the project. Null when no flight is planned. See route-flight-plan-tool.ts.
   */
  flightPlan: FlightPlan | null;
  /** Size of the exported video. */
  videoPreset: RouteVideoPreset;
  /** Frame rate of the exported video. */
  videoFps: RouteVideoFrameRate;
}

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export const ROUTE_ANIM_SPEED_MIN = 1;
export const ROUTE_ANIM_SPEED_MAX = 1000;
/** Largest {@link RouteAnimationSettings.cornerDistance}, in meters. */
export const ROUTE_CORNER_DISTANCE_MAX = 1000;

// Follow-camera bounds. Pitch tops out where MapLibre clamps it; zoom mirrors
// the map's usable range.
export const ROUTE_FOLLOW_PITCH_MIN = 0;
export const ROUTE_FOLLOW_PITCH_MAX = 85;
export const ROUTE_FOLLOW_ZOOM_MIN = 1;
export const ROUTE_FOLLOW_ZOOM_MAX = 22;

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Coerce arbitrary persisted/partial input into complete settings. */
export function normalizeRouteAnimationSettings(
  value: unknown,
  base: RouteAnimationSettings = DEFAULT_ROUTE_ANIMATION_SETTINGS,
): RouteAnimationSettings {
  const c = (value ?? {}) as Partial<RouteAnimationSettings>;
  const speedMps = clampNumber(
    c.speedMps,
    ROUTE_ANIM_SPEED_MIN,
    ROUTE_ANIM_SPEED_MAX,
    base.speedMps,
  );
  // Checked first: a saved project can hold anything, also a value that is no key.
  const aircraft = ROUTE_AIRCRAFT_CHOICES.includes(c.aircraft as RouteAircraftChoice)
    ? (c.aircraft as RouteAircraftChoice)
    : null;
  return {
    layerId: typeof c.layerId === "string" && c.layerId.length > 0 ? c.layerId : base.layerId,
    playing: typeof c.playing === "boolean" ? c.playing : base.playing,
    speedMps,
    // Saved projects from before this setting infer it: a speed that is neither the
    // app default nor that of the aircraft the settings end up with was chosen by
    // the user.
    speedManual:
      typeof c.speedManual === "boolean"
        ? c.speedManual
        : speedMps !== DEFAULT_ROUTE_ANIMATION_SETTINGS.speedMps &&
          speedMps !== AIRCRAFT_DEFAULT_SPEED_MPS[(aircraft ?? base.aircraft) as AircraftKind],
    loop: typeof c.loop === "boolean" ? c.loop : base.loop,
    progress: clampNumber(c.progress, 0, 1, base.progress),
    followCamera: typeof c.followCamera === "boolean" ? c.followCamera : base.followCamera,
    followPitch: clampNumber(
      c.followPitch,
      ROUTE_FOLLOW_PITCH_MIN,
      ROUTE_FOLLOW_PITCH_MAX,
      base.followPitch,
    ),
    followZoom: clampNumber(
      c.followZoom,
      ROUTE_FOLLOW_ZOOM_MIN,
      ROUTE_FOLLOW_ZOOM_MAX,
      base.followZoom,
    ),
    followRotate: typeof c.followRotate === "boolean" ? c.followRotate : base.followRotate,
    cameraView: (ROUTE_CAMERA_VIEWS as readonly string[]).includes(c.cameraView as string)
      ? (c.cameraView as RouteCameraView)
      : base.cameraView,
    markerStyle: (ROUTE_MARKER_STYLES as readonly string[]).includes(c.markerStyle as string)
      ? (c.markerStyle as RouteMarkerStyle)
      : base.markerStyle,
    showTrail: typeof c.showTrail === "boolean" ? c.showTrail : base.showTrail,
    color: typeof c.color === "string" && HEX_COLOR.test(c.color) ? c.color : base.color,
    aircraft: aircraft ?? base.aircraft,
    // A link with a scheme other than http, https, data or blob (a saved project
    // can hold anything) is cleared, so the drone is drawn instead.
    modelUrl:
      typeof c.modelUrl === "string"
        ? isAllowedRouteModelUrl(c.modelUrl)
          ? c.modelUrl
          : ""
        : base.modelUrl,
    modelScale: clampNumber(
      c.modelScale,
      ROUTE_MODEL_SCALE_MIN,
      ROUTE_MODEL_SCALE_MAX,
      base.modelScale,
    ),
    modelBank: typeof c.modelBank === "boolean" ? c.modelBank : base.modelBank,
    modelHeadingOffset: clampNumber(
      c.modelHeadingOffset,
      ROUTE_MODEL_HEADING_OFFSET_MIN,
      ROUTE_MODEL_HEADING_OFFSET_MAX,
      base.modelHeadingOffset,
    ),
    cornerDistance: clampNumber(
      c.cornerDistance,
      0,
      ROUTE_CORNER_DISTANCE_MAX,
      base.cornerDistance,
    ),
    // Saved projects from before flight plans have no value: they load as null.
    flightPlan: c.flightPlan === undefined ? base.flightPlan : normalizeFlightPlan(c.flightPlan),
    videoPreset: Object.keys(ROUTE_VIDEO_PRESETS).includes(c.videoPreset as string)
      ? (c.videoPreset as RouteVideoPreset)
      : base.videoPreset,
    videoFps: ROUTE_VIDEO_FRAME_RATES.includes(c.videoFps as RouteVideoFrameRate)
      ? (c.videoFps as RouteVideoFrameRate)
      : base.videoFps,
  };
}

function settingsEqual(a: RouteAnimationSettings, b: RouteAnimationSettings): boolean {
  return (
    a.layerId === b.layerId &&
    a.playing === b.playing &&
    a.speedMps === b.speedMps &&
    a.speedManual === b.speedManual &&
    a.loop === b.loop &&
    a.progress === b.progress &&
    a.followCamera === b.followCamera &&
    a.followPitch === b.followPitch &&
    a.followZoom === b.followZoom &&
    a.followRotate === b.followRotate &&
    a.cameraView === b.cameraView &&
    a.markerStyle === b.markerStyle &&
    a.showTrail === b.showTrail &&
    a.color === b.color &&
    a.aircraft === b.aircraft &&
    a.modelUrl === b.modelUrl &&
    a.modelScale === b.modelScale &&
    a.modelBank === b.modelBank &&
    a.modelHeadingOffset === b.modelHeadingOffset &&
    a.cornerDistance === b.cornerDistance &&
    flightPlansEqual(a.flightPlan, b.flightPlan) &&
    a.videoPreset === b.videoPreset &&
    a.videoFps === b.videoFps
  );
}

function isDefaultSettings(value: RouteAnimationSettings): boolean {
  return settingsEqual(value, DEFAULT_ROUTE_ANIMATION_SETTINGS);
}

// ---------------------------------------------------------------------------
// Arrow icon: a small upward-pointing triangle drawn to a canvas once, so the
// marker needs no bundled image asset. `icon-rotate` spins it to the heading.
// ---------------------------------------------------------------------------

const ARROW_SIZE = 48;

function createArrowIcon(color: string): ImageData | null {
  const canvas = document.createElement("canvas");
  canvas.width = ARROW_SIZE;
  canvas.height = ARROW_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const c = ARROW_SIZE / 2;
  ctx.beginPath();
  // Triangle pointing up (north); bearing 0 = north, so no rotation = travel up.
  ctx.moveTo(c, 4);
  ctx.lineTo(ARROW_SIZE - 8, ARROW_SIZE - 8);
  ctx.lineTo(c, ARROW_SIZE - 16);
  ctx.lineTo(8, ARROW_SIZE - 8);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  return ctx.getImageData(0, 0, ARROW_SIZE, ARROW_SIZE);
}

// ---------------------------------------------------------------------------
// deck.gl marker icons. The 3D marker rides the deck overlay (so it sits at the
// track's real altitude), which needs image sources rather than a MapLibre
// sprite. Both icons point up (north) at angle 0 and are colored with the
// marker color so no runtime tinting is needed; the arrow is spun to the
// heading via IconLayer's `getAngle`.
// ---------------------------------------------------------------------------

const DECK_ICON_SIZE = 64;

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** An upward chevron filled with `color` and a white outline (points north). */
function deckArrowIconUri(color: string): string {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${DECK_ICON_SIZE}" height="${DECK_ICON_SIZE}" viewBox="0 0 64 64">` +
      `<path d="M32 6 L54 56 L32 44 L10 56 Z" fill="${color}" stroke="#ffffff" stroke-width="4" stroke-linejoin="round"/>` +
      `</svg>`,
  );
}

/** A filled dot in `color` with a white ring (the "point" marker). */
function deckDotIconUri(color: string): string {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${DECK_ICON_SIZE}" height="${DECK_ICON_SIZE}" viewBox="0 0 64 64">` +
      `<circle cx="32" cy="32" r="22" fill="${color}" stroke="#ffffff" stroke-width="6"/>` +
      `</svg>`,
  );
}

// ---------------------------------------------------------------------------
// Map engine: owns the marker/trail sources and layers and the animation loop.
// ---------------------------------------------------------------------------

/** Link status of a deck.gl model layer's shaders; empty once deck.gl has dropped the layer. */
function shaderStatus(layer: Layer | null): string[] {
  return layer?.getModels().map((model) => model.pipeline.linkStatus) ?? [];
}

class RouteAnimationEngine {
  private readonly map: MapLibreMap;
  private settings: RouteAnimationSettings;
  private coords: LngLat[] = [];
  private elevations: number[] = [];
  private elevation: RouteElevationConfig = FLAT_ELEVATION;
  private cumulative: number[] = [];
  private totalMeters = 0;
  private rafId: number | null = null;
  private lastFrame: number | null = null;
  /** Whether a video export plays the route with {@link step} instead of the clock. */
  private stepped = false;
  private destroyed = false;
  // Color the arrow icon was last drawn with, so we only redraw on change.
  private iconColor = "";
  // Lazily-resolved deck.gl bundle used to draw the elevated 3D marker/trail;
  // null until the host resolves it (2D marker renders in the meantime).
  private readonly getDeck: () => GeoLibreDeckGL | null;
  // Whether deck layers are currently contributed to the shared overlay, so we
  // only clear the "route-anim" source when it actually holds something.
  private deckActive = false;
  // Custom model URLs that failed to load; they fall back to the drone.
  private readonly modelFallback = new RouteModelLoadFallback();
  // Cache the custom-model deck.gl layer id so large data: URIs are not rehashed every frame.
  private lastCustomLayerUrl = "";
  private lastCustomLayerId = "";
  // Follow-camera view state: the ease after a view change, the playback time
  // spent in the view (for the orbit and the sweep), and the map's center clamp as it was
  // before a view lifted the center off the ground (null while untouched).
  private readonly cameraEase = new RouteCameraEase();
  private viewSeconds = 0;
  /** Playback time before the current view: a model's animations run on when the view changes. */
  private earlierSeconds = 0;
  private savedCenterClamp: boolean | null = null;
  /** The map camera as the pilot view left it, to tell when something else moved it. */
  private pilotCamera = "";
  /** Whether the last render put the camera in the aircraft. */
  private inPilot = false;
  /** Terrain heights the pilot camera was last placed by, or null before that. */
  private pilotGround: [number, number] | null = null;
  // A detailed aircraft layer that deck.gl has drawn. It shares its models with the
  // layers built after it, which have none themselves until deck.gl next updates.
  private drawnModelLayer: Layer | null = null;

  constructor(
    map: MapLibreMap,
    settings: RouteAnimationSettings,
    coords: LngLat[],
    elevations: number[],
    elevation: RouteElevationConfig,
    getDeck: () => GeoLibreDeckGL | null,
  ) {
    this.map = map;
    this.settings = settings;
    this.elevation = elevation;
    this.getDeck = getDeck;
    this.handleStyleData = this.handleStyleData.bind(this);
    this.handleZoom = this.handleZoom.bind(this);
    this.handleModelReady = this.handleModelReady.bind(this);
    this.handleTerrain = this.handleTerrain.bind(this);
    this.handleTerrainSource = this.handleTerrainSource.bind(this);
    this.tick = this.tick.bind(this);
    map.on("styledata", this.handleStyleData);
    // `isStyleLoaded()` is also false while any source is still fetching
    // tiles, and neither engine promises a later `styledata` once those land
    // (mapbox-gl emits none), so a layer added mid-load would never appear.
    // Sources report their own completion; the handler is a no-op once the
    // marker source exists.
    map.on("sourcedata", this.handleStyleData);
    // A built-in mesh's minimum pixel size depends on the zoom.
    map.on("zoomend", this.handleZoom);
    // A model on a flat route rests on the terrain, so it moves when terrain is
    // toggled or exaggerated, and when the DEM tiles under it finish loading.
    map.on("terrain", this.handleTerrain);
    map.on("sourcedata", this.handleTerrainSource);
    // setRoute() starts the animation loop itself when settings.playing and the
    // route has length, so no extra play() call is needed here.
    this.setRoute(coords, elevations);
  }

  getMapInstance(): MapLibreMap {
    return this.map;
  }

  getHost(): unknown {
    return this.map;
  }

  getCanvas(): HTMLCanvasElement {
    return this.map.getCanvas();
  }

  triggerRepaint(): void {
    this.map.triggerRepaint();
  }

  /** Whether every tile in view has loaded (or failed to). */
  tilesLoaded(): boolean {
    return this.map.areTilesLoaded();
  }

  /** Whether the marker and trail are on the map as last set: a worker prepares them. */
  routeDrawn(): boolean {
    return [TRAIL_SOURCE_ID, MARKER_SOURCE_ID].every(
      (id) => !this.map.getSource(id) || this.map.isSourceLoaded(id),
    );
  }

  /**
   * Raise the drawing buffer to cover a video of `size`, and call `onFrame`
   * right after each frame is drawn (one is drawn at once). Returns a function
   * that stops the calls and restores the previous pixel ratio.
   */
  captureFrames(size: VideoSize, onFrame: () => void): () => void {
    const map = this.map;
    const canvas = map.getCanvas();
    // mapbox-gl has no pixel ratio setter: its frames are scaled to the size.
    const current = typeof map.setPixelRatio === "function" ? map.getPixelRatio() : null;
    const next =
      current === null
        ? null
        : captureRenderScale(
            canvas.clientWidth,
            canvas.clientHeight,
            size,
            current,
            canvasMaxTextureSize(canvas),
          );
    const raised = current !== null && next !== null && next > current;
    // A map that follows the display gets no override back, so it keeps
    // following the display afterwards.
    const followedDisplay = raised && current === window.devicePixelRatio;
    const stop = () => {
      map.off("render", onFrame);
      if (!raised) return;
      try {
        // A ratio the app set meanwhile (the window moved to another display) stays.
        if (map.getPixelRatio() === next) {
          map.setPixelRatio(followedDisplay ? (null as unknown as number) : current);
        }
        syncSharedDeckDrawingBuffer();
      } catch {
        // The map was removed mid-recording.
      }
    };
    try {
      if (raised) {
        map.setPixelRatio(next);
        syncSharedDeckDrawingBuffer();
      }
      map.on("render", onFrame);
      // Resizing blanks the canvas until the next frame, so draw one now.
      map.redraw?.();
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }

  /** Replace the route the marker follows and re-render at the current progress. */
  setRoute(coords: LngLat[], elevations: number[] = []): void {
    const { cumulative, totalMeters } = measureLine(coords);
    // Leave the cockpit while the place of the aircraft is still known.
    if (totalMeters <= 0) this.releaseCamera();
    this.coords = coords;
    this.elevations = elevations;
    this.cumulative = cumulative;
    this.totalMeters = totalMeters;
    // The heights were those of the previous route.
    this.pilotGround = null;
    this.ensureLayers();
    this.render();
    // A route with no length can't be animated; stop any running loop.
    if (this.totalMeters <= 0) this.pause();
    else if (this.settings.playing && this.rafId === null) this.play();
  }

  /** Adopt how the route layer is drawn (2D vs elevated) and re-render. */
  applyElevation(elevation: RouteElevationConfig): void {
    this.elevation = elevation;
    this.render();
  }

  applySettings(settings: RouteAnimationSettings): void {
    const wasPlaying = this.settings.playing;
    // Editing the model link away from a URL that failed forgets that failure,
    // so typing the same link again tries it again.
    if (settings.modelUrl !== this.settings.modelUrl) {
      this.modelFallback.forget(this.settings.modelUrl.trim());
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
    this.updateLayerProps();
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

  /**
   * Fast per-frame path: adopt a new progress and redraw the marker/trail
   * without the play/pause or layout reconciliation that {@link applySettings}
   * does. Keeps the engine's settings in sync with the store during playback.
   */
  applyProgress(progress: number): void {
    this.settings = { ...this.settings, progress };
    this.render();
  }

  destroy(): void {
    this.destroyed = true;
    this.pause();
    this.map.off("styledata", this.handleStyleData);
    this.map.off("sourcedata", this.handleStyleData);
    this.map.off("zoomend", this.handleZoom);
    this.map.off("terrain", this.handleTerrain);
    this.map.off("sourcedata", this.handleTerrainSource);
    // A renderer swap tears the map down before the host rebinds the engine,
    // and a removed mapbox-gl map throws from `getLayer` (its style is gone);
    // there is nothing left to remove from it either way.
    try {
      this.removeLayers();
    } catch {
      // Already torn down with the map.
    }
    this.clearDeck();
    this.cameraEase.cancel();
    // A removed map still answers a jump with `moveend`, on which the host would
    // store a default camera and hand that to the engine it swaps to.
    if (!this.map._removed) this.releaseCamera();
  }

  // The aircraft's own model has loaded: it takes over from the generated mesh.
  private handleModelReady(): void {
    this.draw();
  }

  // deck.gl has loaded the detailed model. Its shaders may still be linking, and
  // a paused marker is not redrawn, so redraw until the generated mesh can go.
  private handleModelDrawn(layer: Layer): void {
    this.drawnModelLayer = layer;
    window.requestAnimationFrame(() => {
      const linking = shaderStatus(layer).includes("pending");
      this.draw();
      // A newer layer runs its own redraws.
      if (linking && !this.destroyed && this.drawnModelLayer === layer) {
        this.handleModelDrawn(layer);
      }
    });
  }

  // Redraw the model marker at the new zoom (its minimum pixel size changed)
  // without touching the follow camera, which would fight a manual zoom.
  private handleZoom(): void {
    if (this.destroyed || this.settings.markerStyle !== "model") return;
    this.draw();
  }

  // Redraw the model at the new terrain height, again without moving the camera.
  private handleTerrain(): void {
    if (this.destroyed) return;
    if (this.pilotWanted() && !this.elevation.active) {
      const ground = this.readPilotGround();
      // Never pull back a camera that the user or another tool has moved since.
      const moved = this.inPilot && this.pilotCamera !== this.cameraKey();
      if (!moved && ground?.some((height, i) => height !== this.pilotGround?.[i])) this.render();
    }
    if (this.settings.markerStyle === "model") this.draw();
  }

  // Only the terrain DEM source finishing a load matters; tiles of every other
  // source are ignored so a busy map does no extra work.
  private handleTerrainSource(e: { sourceId?: string; isSourceLoaded?: boolean }): void {
    if (this.destroyed || !e?.isSourceLoaded) return;
    const source = (
      this.map as unknown as { getTerrain?: () => { source?: string } | null | undefined }
    ).getTerrain?.()?.source;
    if (source && e.sourceId === source) this.handleTerrain();
  }

  // A basemap style swap wipes custom layers/images; re-add on next styledata.
  private handleStyleData(): void {
    if (this.destroyed) return;
    if (!this.map.getSource(MARKER_SOURCE_ID)) {
      this.ensureLayers();
      this.render();
    }
  }

  private ensureLayers(): void {
    // Adding sources/layers before the style is ready throws; the styledata
    // handler re-runs this the moment the style finishes loading.
    if (!this.map.isStyleLoaded()) return;

    if (!this.map.hasImage(ARROW_ICON_ID)) {
      const icon = createArrowIcon(this.settings.color);
      if (icon) {
        this.map.addImage(ARROW_ICON_ID, icon, { pixelRatio: 2 });
        this.iconColor = this.settings.color;
      }
    }

    if (!this.map.getSource(TRAIL_SOURCE_ID)) {
      this.map.addSource(TRAIL_SOURCE_ID, {
        type: "geojson",
        data: emptyLine(),
      });
    }
    if (!this.map.getLayer(TRAIL_LAYER_ID)) {
      this.map.addLayer({
        id: TRAIL_LAYER_ID,
        type: "line",
        source: TRAIL_SOURCE_ID,
        // Mark as internal "chrome" so it stays out of the Layer Control list.
        metadata: { "geolibre:internal": true },
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": this.settings.color,
          "line-width": 4,
          "line-opacity": 0.85,
        },
      });
    }

    if (!this.map.getSource(MARKER_SOURCE_ID)) {
      this.map.addSource(MARKER_SOURCE_ID, {
        type: "geojson",
        data: markerFeature([0, 0], 0),
      });
    }
    // Circle marker (the "point" style), drawn below the arrow.
    if (!this.map.getLayer(POINT_LAYER_ID)) {
      this.map.addLayer({
        id: POINT_LAYER_ID,
        type: "circle",
        source: MARKER_SOURCE_ID,
        metadata: { "geolibre:internal": true },
        paint: {
          "circle-radius": 4,
          "circle-color": this.settings.color,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 1.5,
        },
      });
    }
    // Arrow marker (the "arrow" style): a chevron rotated to the heading.
    if (!this.map.getLayer(MARKER_LAYER_ID)) {
      this.map.addLayer({
        id: MARKER_LAYER_ID,
        type: "symbol",
        source: MARKER_SOURCE_ID,
        metadata: { "geolibre:internal": true },
        layout: {
          "icon-image": ARROW_ICON_ID,
          "icon-size": 0.6,
          "icon-rotate": ["get", "bearing"],
          "icon-rotation-alignment": "map",
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
        },
      });
    }
    this.updateLayerProps();
  }

  private updateLayerProps(): void {
    const style = this.settings.markerStyle;
    if (this.map.getLayer(MARKER_LAYER_ID)) {
      // The model draws through deck.gl; until deck.gl is ready the arrow stands
      // in for it, and render() empties the marker source once the model draws.
      this.map.setLayoutProperty(
        MARKER_LAYER_ID,
        "visibility",
        style === "arrow" || style === "model" ? "visible" : "none",
      );
    }
    if (this.map.getLayer(POINT_LAYER_ID)) {
      this.map.setLayoutProperty(
        POINT_LAYER_ID,
        "visibility",
        style === "point" ? "visible" : "none",
      );
    }
    if (this.map.getLayer(TRAIL_LAYER_ID)) {
      this.map.setLayoutProperty(
        TRAIL_LAYER_ID,
        "visibility",
        this.settings.showTrail ? "visible" : "none",
      );
    }
    this.applyColor();
  }

  /** Recolor the trail, point, and arrow marker to the current color. */
  private applyColor(): void {
    const color = this.settings.color;
    if (this.map.getLayer(TRAIL_LAYER_ID)) {
      this.map.setPaintProperty(TRAIL_LAYER_ID, "line-color", color);
    }
    if (this.map.getLayer(POINT_LAYER_ID)) {
      this.map.setPaintProperty(POINT_LAYER_ID, "circle-color", color);
    }
    // The arrow is a raster icon, so recolor means redrawing the image.
    if (this.iconColor !== color && this.map.hasImage(ARROW_ICON_ID)) {
      const icon = createArrowIcon(color);
      if (icon) {
        this.map.updateImage(ARROW_ICON_ID, icon);
        this.iconColor = color;
      }
    }
  }

  private removeLayers(): void {
    if (this.map.getLayer(MARKER_LAYER_ID)) this.map.removeLayer(MARKER_LAYER_ID);
    if (this.map.getLayer(POINT_LAYER_ID)) this.map.removeLayer(POINT_LAYER_ID);
    if (this.map.getLayer(TRAIL_LAYER_ID)) this.map.removeLayer(TRAIL_LAYER_ID);
    if (this.map.getSource(MARKER_SOURCE_ID)) {
      this.map.removeSource(MARKER_SOURCE_ID);
    }
    if (this.map.getSource(TRAIL_SOURCE_ID)) {
      this.map.removeSource(TRAIL_SOURCE_ID);
    }
    // Drop the generated arrow sprite too, so teardown leaves no leftover state.
    if (this.map.hasImage(ARROW_ICON_ID)) {
      this.map.removeImage(ARROW_ICON_ID);
      this.iconColor = "";
    }
  }

  /** Draw the marker (and trail) at the current progress; optionally follow. */
  render(): void {
    if (this.destroyed) return;
    // The camera moves first: the drawn marker depends on its zoom and bearing.
    this.applyFollowCamera();
    this.draw();
  }

  /** Draw the marker and trail at the current progress, without moving the camera. */
  private draw(): void {
    if (this.destroyed) return;
    const markerSource = this.map.getSource(MARKER_SOURCE_ID) as GeoJSONSource | undefined;
    const trailSource = this.map.getSource(TRAIL_SOURCE_ID) as GeoJSONSource | undefined;

    // No animatable route: actively clear the marker/trail so a stale or
    // placeholder feature (e.g. the initial [0, 0] point) never lingers on the
    // map before a layer is picked or after the selected layer is removed.
    if (this.totalMeters <= 0) {
      updateGeoJsonSourceData(markerSource, {
        type: "FeatureCollection",
        features: [],
      });
      updateGeoJsonSourceData(trailSource, emptyLine());
      this.clearDeck();
      return;
    }

    const distance = this.settings.progress * this.totalMeters;
    const point = pointAlongLine(this.coords, this.cumulative, distance, this.elevations);
    const { coord, bearing } = point;

    // When the selected layer is drawn elevated (Style panel's "3D (Z values)"),
    // draw the marker/trail through the deck.gl overlay at the same altitude so
    // they ride the visualized 3D line rather than its flat ground projection
    // (#1210). The 2D MapLibre marker/trail are cleared so nothing double-draws.
    if (this.render3d(distance, point)) {
      updateGeoJsonSourceData(markerSource, {
        type: "FeatureCollection",
        features: [],
      });
      updateGeoJsonSourceData(trailSource, emptyLine());
    } else {
      // A model marker on a flat route still draws through deck.gl, at ground
      // level, while the trail stays a MapLibre line.
      // Only a model marker needs deck.gl here; skip it for every other style.
      const hidden = this.inPilot;
      const deck = this.settings.markerStyle === "model" && !hidden ? this.getDeck() : null;
      const model = deck ? this.deckModelLayers(deck, distance, point, () => 0, true) : [];
      if (model.length > 0) {
        setSharedDeckLayers(ROUTE_ANIM_DECK_SOURCE, model);
        this.deckActive = true;
        updateGeoJsonSourceData(markerSource, {
          type: "FeatureCollection",
          features: [],
        });
      } else {
        this.clearDeck();
        if (hidden) {
          updateGeoJsonSourceData(markerSource, { type: "FeatureCollection", features: [] });
        } else if (markerSource) {
          updateGeoJsonSourceData(markerSource, markerFeature(coord, bearing));
        }
      }
      if (this.settings.showTrail) {
        updateGeoJsonSourceData(
          trailSource,
          lineFeature(sliceLineAtDistance(this.coords, this.cumulative, distance)),
        );
      } else {
        updateGeoJsonSourceData(trailSource, emptyLine());
      }
    }
  }

  /**
   * Draw the elevated marker/trail via the shared deck.gl overlay. Returns true
   * when it took over the render (layer is in 3D mode and deck.gl is ready), so
   * the caller clears the flat MapLibre marker/trail; false to fall back to 2D.
   */
  private render3d(
    distance: number,
    point: { coord: LngLat; bearing: number; elevation: number },
  ): boolean {
    if (!this.elevation.active) return false;
    const deck = this.getDeck();
    if (!deck) return false;

    const { verticalScale, offset } = this.elevation;
    const lift = (z: number): number => z * verticalScale + offset;
    const { color } = this.settings;
    const layers: Layer[] = [];

    if (this.settings.showTrail) {
      const trail = sliceRouteAtDistance(this.coords, this.cumulative, distance, this.elevations);
      if (trail.coords.length >= 2) {
        const path = trail.coords.map(
          (c, i) => [c[0], c[1], lift(trail.elevations[i] ?? 0)] as [number, number, number],
        );
        layers.push(
          new deck.layers.PathLayer<{ path: [number, number, number][] }>({
            id: `${ROUTE_ANIM_DECK_SOURCE}-trail`,
            data: [{ path }],
            getPath: (d) => d.path,
            getColor: colorToRgba(color, 0.85),
            getWidth: 4,
            widthUnits: "pixels",
            widthMinPixels: 2,
            billboard: true,
            // Draw over the track it rides instead of z-fighting with it.
            parameters: { depthCompare: "always" },
          }),
        );
      }
    }

    if (!this.inPilot) {
      layers.push(...this.deckMarkerLayers(deck, distance, point, lift, color));
    }

    setSharedDeckLayers(ROUTE_ANIM_DECK_SOURCE, layers);
    this.deckActive = true;
    return true;
  }

  /**
   * The deck marker (model/arrow/point) for the current position, or empty for
   * "none". A custom model with no URL draws the built-in drone.
   */
  private deckMarkerLayers(
    deck: GeoLibreDeckGL,
    distance: number,
    point: { coord: LngLat; bearing: number; elevation: number },
    lift: (z: number) => number,
    color: string,
  ): Layer[] {
    const style = this.settings.markerStyle;
    if (style === "none") return [];
    if (style === "model") return this.deckModelLayers(deck, distance, point, lift);
    const position: [number, number, number] = [
      point.coord[0],
      point.coord[1],
      lift(point.elevation),
    ];
    const isArrow = style === "arrow";
    const url = isArrow ? deckArrowIconUri(color) : deckDotIconUri(color);
    // The chevron points up (north) at angle 0; IconLayer rotates
    // counter-clockwise, so the map bearing minus the travel bearing keeps it
    // pointing along the route on screen (≈ up when the chase cam is rotating).
    const angle = isArrow ? this.map.getBearing() - point.bearing : 0;
    const marker = new deck.layers.IconLayer<{ position: [number, number, number] }>({
      id: `${ROUTE_ANIM_DECK_SOURCE}-marker`,
      data: [{ position }],
      getPosition: (d) => d.position,
      getIcon: () => ({
        url,
        width: DECK_ICON_SIZE,
        height: DECK_ICON_SIZE,
        anchorX: DECK_ICON_SIZE / 2,
        anchorY: DECK_ICON_SIZE / 2,
        mask: false,
      }),
      getSize: isArrow ? 34 : 18,
      sizeUnits: "pixels",
      getAngle: angle,
      billboard: true,
      parameters: { depthCompare: "always" },
    });
    return [marker];
  }

  /**
   * The model marker at the current position, turned to the heading, pitched
   * with the drawn climb and banked into turns; empty when the marker is not a
   * model. A custom model that fails to load is remembered and replaced by the
   * built-in drone, with one warning.
   */
  private deckModelLayers(
    deck: GeoLibreDeckGL,
    distance: number,
    point: { coord: LngLat; elevation: number },
    lift: (z: number) => number,
    onGround = false,
  ): Layer[] {
    if (this.settings.markerStyle !== "model") return [];
    const model = resolveAircraftModel(this.settings, this.modelFallback.failedUrls);
    const zoom = this.map.getZoom();
    const latitude = point.coord[1];
    const attitude = routeModelAttitudeForRoute(
      this.coords,
      this.cumulative,
      distance,
      this.settings,
      this.elevations,
      this.elevation,
    );
    let height = lift(point.elevation);
    if (onGround) {
      // A flat route: rest on the terrain (0 when it is off or not loaded), and a
      // built-in mesh rises by its rotated ground clearance so wings stay clear.
      height = this.terrainElevation(point.coord);
      if (model.kind !== "custom") {
        const drawn = aircraftDrawScale(model.kind, this.settings.modelScale, zoom, latitude);
        height += aircraftGroundLiftMeters(model.kind, drawn, attitude);
      }
    }
    const failedUrl = model.url;
    let layerId = `${ROUTE_ANIM_DECK_SOURCE}-model-builtin`;
    if (model.kind === "custom" && model.url) {
      if (model.url !== this.lastCustomLayerUrl) {
        this.lastCustomLayerUrl = model.url;
        this.lastCustomLayerId = customModelLayerId(model.url);
      }
      layerId = this.lastCustomLayerId;
    }
    const options: RouteModelDeckOptions = {
      // Distinct id per layer type and custom URL so deck.gl never reuses an
      // earlier failed/in-flight custom ScenegraphLayer state for a newer URL.
      id: layerId,
      position: [point.coord[0], point.coord[1], height],
      attitude,
      // deck.gl's ScenegraphLayer cannot tint one material, so a new colour is a
      // repainted copy of the file (cached per colour); Cesium tints instead.
      modelUrl:
        model.kind === "custom" && model.url
          ? null
          : aircraftModelUrl(
              model.kind === "custom" ? "drone" : model.kind,
              this.settings.color,
              this.handleModelReady,
            ),
      animationSeconds: this.settings.playing ? this.playedSeconds() : undefined,
      headingOffset: this.settings.modelHeadingOffset,
      model,
      color: this.settings.color,
      modelScale: this.settings.modelScale,
      zoom,
      latitude,
      onError: failedUrl
        ? (error) => {
            if (this.modelFallback.fail(failedUrl, error) && !this.destroyed) this.render();
            return true;
          }
        : undefined,
      onFirstDraw: () => this.handleModelDrawn(layer),
    };
    // deck.gl takes a few frames to load the detailed model and link its shaders
    // and draws nothing until then, so the generated mesh stays that long, or for
    // good where the shaders fail to link. Built-in aircraft share one layer id,
    // so after a change of colour or kind deck.gl keeps drawing the old models
    // until the new file has loaded.
    const status = shaderStatus(this.drawnModelLayer);
    const drawable = status.length > 0 && status.every((link) => link === "success");
    const layers =
      options.modelUrl && !drawable
        ? [buildRouteModelDeckLayer(deck, { ...options, modelUrl: null })]
        : [];
    const layer = buildRouteModelDeckLayer(deck, options);
    return [...layers, layer];
  }

  /**
   * Height of the 3D terrain under a position, as drawn, or 0 when terrain is
   * off or its tile has not loaded (the same reading the flight simulator uses).
   */
  private terrainElevation(coord: LngLat): number {
    try {
      const elevation = this.map.queryTerrainElevation?.(coord);
      return typeof elevation === "number" && Number.isFinite(elevation) ? elevation : 0;
    } catch {
      // Terrain can be mid-teardown (style reload); sea level is a safe floor.
      return 0;
    }
  }

  /** Remove this engine's contribution to the shared deck overlay, if any. */
  private clearDeck(): void {
    if (!this.deckActive) return;
    setSharedDeckLayers(ROUTE_ANIM_DECK_SOURCE, []);
    this.deckActive = false;
  }

  /**
   * Move the camera to the selected view of the marker, if following. An
   * elevated aircraft is aimed at where it is drawn, and "pilot" looks from it,
   * which both lift the map center off the ground while following. Centered on
   * the ground below, an aircraft flying high would be out of the picture.
   */
  private applyFollowCamera(): void {
    const distance = this.settings.progress * this.totalMeters;
    const point = pointAlongLine(this.coords, this.cumulative, distance, this.elevations);
    if (!this.settings.followCamera || this.totalMeters <= 0) {
      this.releaseCamera();
      this.pilotGround = null;
      return;
    }
    const view = this.settings.cameraView;
    const headingDeg = cameraHeading(
      this.coords,
      this.cumulative,
      distance,
      this.settings.speedMps * ROUTE_CAMERA_TURN_SEC,
    );
    const pilot = this.pilotWanted() ? this.pilotPose(distance, point, headingDeg) : null;
    if (view !== "pilot") this.pilotGround = null;
    this.inPilot = pilot !== null;
    const pose =
      pilot ??
      routeCameraPose(view, {
        coord: point.coord,
        headingDeg,
        // Outside an ease, a flat route leaves the center to the map.
        altitudeM:
          this.elevation.active || this.cameraEase.active ? this.aircraftAltitude(point) : 0,
        followPitch: this.settings.followPitch,
        followZoom: this.settings.followZoom,
        followRotate: this.settings.followRotate,
        // Without rotate, keep the current bearing (north-up unless the user
        // rotated the map).
        mapBearing: this.map.getBearing(),
        elapsedSec: this.viewSeconds,
      });
    // A flat route's aircraft is on the ground, where a clamped center already is.
    const lifted = pilot !== null || this.elevation.active;
    const shown = this.cameraEase.apply(pose, performance.now());
    const options = {
      center: shown.center,
      pitch: shown.pitch,
      zoom: shown.zoom,
      bearing: shown.bearing,
    };
    if ((lifted || this.cameraEase.active) && this.canLiftCenter()) {
      // engine-audit-allow: maplibre-only
      this.savedCenterClamp ??= this.map.getCenterClampedToGround();
      // engine-audit-allow: maplibre-only
      this.map.setCenterClampedToGround(false);
      this.map.jumpTo({ ...options, elevation: shown.altitudeM });
    } else {
      this.restoreCenterClamp();
      this.map.jumpTo(options);
    }
    if (this.inPilot) this.pilotCamera = this.cameraKey();
    // Playback already renders every frame.
    if (!this.settings.playing) this.cameraEase.schedule(() => this.render());
  }

  // mapbox-gl has no center clamp (and no `elevation` camera option).
  private canLiftCenter(): boolean {
    // engine-audit-allow: maplibre-only
    return typeof this.map.setCenterClampedToGround === "function";
  }

  private restoreCenterClamp(): boolean {
    if (this.savedCenterClamp === null) return false;
    // engine-audit-allow: maplibre-only
    this.map.setCenterClampedToGround(this.savedCenterClamp);
    this.savedCenterClamp = null;
    return true;
  }

  /**
   * Stop any ease, hand the map center back to the ground, and move the camera
   * out of the aircraft: left there, it would stay a few meters above the ground.
   */
  private releaseCamera(): void {
    this.cameraEase.cancel();
    const inPilot = this.inPilot;
    this.inPilot = false;
    // An empty jump makes the map put the center back on the ground now.
    if (this.restoreCenterClamp()) this.map.jumpTo({});
    if (!inPilot || this.totalMeters <= 0) return;
    const distance = this.settings.progress * this.totalMeters;
    this.map.jumpTo({
      center: pointAlongLine(this.coords, this.cumulative, distance).coord,
      zoom: this.settings.followZoom,
      pitch: this.settings.followPitch,
      bearing: this.map.getBearing(),
    });
  }

  /** Forget the cockpit without moving the camera, which something else has placed. */
  leavePilot(): void {
    this.inPilot = false;
  }

  /** The camera as it is, where an ease to another view starts. */
  private readCamera(): RouteCameraPose {
    const center = this.map.getCenter();
    return {
      center: [center.lng, center.lat],
      zoom: this.map.getZoom(),
      pitch: this.map.getPitch(),
      bearing: this.map.getBearing(),
      altitudeM: this.map.getCenterElevation?.() ?? 0,
    };
  }

  /** Height of the aircraft as drawn, in meters above sea level. */
  private aircraftAltitude(point: { coord: LngLat; elevation: number }): number {
    const { active, verticalScale, offset } = this.elevation;
    return active ? point.elevation * verticalScale + offset : this.terrainElevation(point.coord);
  }

  private canPilot(): boolean {
    return (
      this.canLiftCenter() &&
      // engine-audit-allow: maplibre-only
      typeof this.map.calculateCameraOptionsFromTo === "function"
    );
  }

  /** Where the camera is and looks. MapLibre changes none of it when terrain loads. */
  private cameraKey(): string {
    const { lng, lat } = this.map.getCenter();
    return [lng, lat, this.map.getZoom(), this.map.getPitch(), this.map.getBearing()].join();
  }

  /**
   * Whether the pilot view is on and the map can show it. The camera may still
   * wait outside the aircraft for the terrain height (see `readPilotGround`).
   */
  private pilotWanted(): boolean {
    return (
      this.settings.followCamera &&
      this.settings.cameraView === "pilot" &&
      this.totalMeters > 0 &&
      this.canPilot()
    );
  }

  /** Where on the route the height of the point the pilot looks at is taken. */
  private aheadDistance(distance: number): number {
    return Math.min(distance + ROUTE_PILOT_LOOKAHEAD_M, this.totalMeters);
  }

  /**
   * Terrain heights on a flat route under the aircraft and under the place the
   * pilot looks at. Where the tile has not loaded, the first one stays as it was
   * and the second one is the first: 0 would put the camera at sea level. Null
   * while no height is known yet and the terrain is still loading.
   */
  private readPilotGround(): [number, number] | null {
    const map = this.map as unknown as TerrainMapLike;
    const terrain = this.map.getTerrain?.();
    if (!terrain) return [0, 0];
    const ground = (distance: number): number | null => {
      const { coord } = pointAlongLine(this.coords, this.cumulative, distance);
      return sampleMapTerrainPoint(map, coord) === null ? null : this.terrainElevation(coord);
    };
    const distance = this.settings.progress * this.totalMeters;
    let here = ground(distance) ?? this.pilotGround?.[0] ?? null;
    if (here === null) {
      // With loading over, there is no terrain here, and the map draws it at 0.
      if (!this.map.isSourceLoaded(terrain.source)) return null;
      here = 0;
    }
    return [here, ground(this.aheadDistance(distance)) ?? here];
  }

  /** The camera looking from the aircraft along the heading, or null before its height is known. */
  private pilotPose(
    distance: number,
    point: { coord: LngLat; elevation: number },
    headingDeg: number,
  ): RouteCameraPose | null {
    const ahead = pilotLookAhead(point.coord, headingDeg);
    let aircraft: number;
    let aheadAltitude: number;
    if (this.elevation.active) {
      aircraft = this.aircraftAltitude(point);
      aheadAltitude = this.aircraftAltitude(
        pointAlongLine(this.coords, this.cumulative, this.aheadDistance(distance), this.elevations),
      );
    } else {
      this.pilotGround = this.readPilotGround();
      if (!this.pilotGround) return null;
      [aircraft, aheadAltitude] = this.pilotGround;
    }
    const eye = aircraft + ROUTE_PILOT_EYE_M;
    // A target too close to level would need more pitch than the map allows,
    // and the clamped camera would leave the aircraft. Lower the target instead.
    const minDrop =
      ROUTE_PILOT_LOOKAHEAD_M * Math.tan(((90 - this.map.getMaxPitch()) * Math.PI) / 180);
    const altitudeM = Math.min(aheadAltitude, eye - minDrop);
    // engine-audit-allow: maplibre-only
    const options = this.map.calculateCameraOptionsFromTo(
      // Typed as LngLat, but MapLibre converts any LngLatLike.
      point.coord as unknown as Parameters<MapLibreMap["calculateCameraOptionsFromTo"]>[0],
      eye,
      ahead as unknown as Parameters<MapLibreMap["calculateCameraOptionsFromTo"]>[2],
      altitudeM,
    );
    const center = options.center as LngLat | { lng: number; lat: number };
    return {
      center: Array.isArray(center) ? center : [center.lng, center.lat],
      zoom: options.zoom as number,
      pitch: options.pitch as number,
      bearing: options.bearing as number,
      altitudeM,
    };
  }

  play(): void {
    if (this.destroyed || this.stepped || this.rafId !== null || this.totalMeters <= 0) return;
    this.lastFrame = null;
    this.rafId = window.requestAnimationFrame(this.tick);
  }

  pause(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.lastFrame = null;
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
    advanceRouteProgress((seconds * this.settings.speedMps) / this.totalMeters);
  }

  private tick(now: number): void {
    this.rafId = null;
    if (this.destroyed || !this.settings.playing || this.totalMeters <= 0) return;
    if (this.lastFrame !== null) {
      // Cap the delta so a long stall (backgrounded/minimized tab pauses rAF)
      // resumes smoothly instead of making the marker jump far ahead.
      this.step(Math.min(0.25, (now - this.lastFrame) / 1000));
    }
    this.lastFrame = now;
    // advanceRouteProgress may have paused playback at the end of the route.
    if (this.settings.playing) {
      this.rafId = window.requestAnimationFrame(this.tick);
    }
  }
}

function markerFeature(coord: LngLat, bearing: number): Feature<Point> {
  return {
    type: "Feature",
    properties: { bearing },
    geometry: { type: "Point", coordinates: [coord[0], coord[1]] },
  };
}

function lineFeature(coords: LngLat[]): Feature<LineString> {
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "LineString", coordinates: coords },
  };
}

function emptyLine(): Feature<LineString> {
  return lineFeature([]);
}

// ---------------------------------------------------------------------------
// Module store: single source of truth shared by the engine and the React panel.
// ---------------------------------------------------------------------------

interface RouteAnimationEngineLike {
  getHost(): unknown;
  getCanvas(): HTMLCanvasElement;
  triggerRepaint(): void;
  tilesLoaded(): boolean;
  routeDrawn(): boolean;
  captureFrames(size: VideoSize, onFrame: () => void): () => void;
  setRoute(coords: LngLat[], elevations?: number[]): void;
  applyElevation(elevation: RouteElevationConfig): void;
  applySettings(settings: RouteAnimationSettings): void;
  applyProgress(progress: number): void;
  leavePilot(): void;
  render(): void;
  play(): void;
  pause(): void;
  setStepped(stepped: boolean): void;
  step(seconds: number): void;
  destroy(): void;
}

let engine: RouteAnimationEngineLike | null = null;
let panelVisible = false;
let settings: RouteAnimationSettings = { ...DEFAULT_ROUTE_ANIMATION_SETTINGS };
// The resolved route geometry lives here (not in settings): it is large and
// re-derivable from `layerId`, so the panel re-resolves it rather than the
// project embedding it. Re-applied whenever the engine (re)attaches to a map.
let routeCoords: LngLat[] = [];
/** The layer the route was resolved for, and the store's `projectGeneration` at the time. */
let routeLayerId: string | null = null;
let routeGeneration = 0;
// Raw Z per vertex (aligned with routeCoords) plus how the layer is drawn, so
// the engine can lift the marker/trail onto the elevated 3D line (#1210).
let routeElevations: number[] = [];
let routeElevation: RouteElevationConfig = FLAT_ELEVATION;
// The path the marker follows: the route with its corners rounded.
let flown:
  | (RouteWithElevation & { distance: number; radius: number; path: RouteWithElevation })
  | undefined;
function flownRoute(): RouteWithElevation {
  const distance = settings.cornerDistance;
  // The arcs are measured on the project's body, which can change under a route.
  const radius = getActiveMeanRadiusMeters();
  if (
    flown?.coords !== routeCoords ||
    flown.elevations !== routeElevations ||
    flown.distance !== distance ||
    flown.radius !== radius
  ) {
    const route = { coords: routeCoords, elevations: routeElevations };
    flown = { ...route, distance, radius, path: roundCorners(route, distance) };
  }
  return flown.path;
}
// The host's deck.gl bundle, resolved lazily the first time the panel attaches
// (the 3D marker needs it). Null until ready; the marker renders 2D meanwhile.
let deckGLBundle: GeoLibreDeckGL | null = null;
let deckGLPending = false;

const panelListeners = new Set<() => void>();
const stateListeners = new Set<() => void>();

function notifyPanel(): void {
  routeAnimationPanelStore.setVisible(panelVisible);
  for (const listener of panelListeners) listener();
}
function notifyState(): void {
  for (const listener of stateListeners) listener();
}

// Resolve the deck.gl bundle and the shared interleaved overlay once, then
// re-render so an already-elevated route swaps its flat marker for the 3D one.
function ensureDeck(app: GeoLibreAppAPI): void {
  if (deckGLBundle || deckGLPending || !app.getDeckGL) return;
  deckGLPending = true;
  void app
    .getDeckGL()
    .then(async (bundle) => {
      deckGLBundle = bundle;
      await ensureSharedDeckOverlay(app);
      engine?.render();
    })
    .catch((error) => {
      console.warn("[GeoLibre] route-animation: deck.gl unavailable", error);
    })
    .finally(() => {
      deckGLPending = false;
    });
}

function attachEngine(app: GeoLibreAppAPI): boolean {
  const map = getStyleMap(app);
  if (map) {
    if (engine && engine.getHost() !== map) detachEngine();
    if (!engine) {
      engine = new RouteAnimationEngine(
        map,
        settings,
        flownRoute().coords,
        flownRoute().elevations,
        routeElevation,
        () => deckGLBundle,
      );
      for (const listener of engineAttachListeners) listener(app);
    }
    ensureDeck(app);
    return true;
  }
  const globe = app.getCesiumScene?.();
  if (!globe) return false;
  if (engine && engine.getHost() !== globe.viewer) detachEngine();
  if (!engine) {
    engine = new CesiumRouteAnimationEngine(
      globe,
      settings,
      flownRoute().coords,
      flownRoute().elevations,
      routeElevation,
      advanceRouteProgress,
    );
    for (const listener of engineAttachListeners) listener(app);
  }
  return true;
}

function detachEngine(): void {
  const had = engine !== null;
  engine?.destroy();
  engine = null;
  if (had) for (const listener of engineDetachListeners) listener();
}

// The host API the panel was last opened or re-bound with, so panel features
// that need it (the flight-plan tool) can reach the map without a prop.
let boundApp: GeoLibreAppAPI | null = null;
const engineDetachListeners = new Set<() => void>();

/** The host API the Route Animation panel was last opened or re-bound with. */
export function getRouteAnimationApp(): GeoLibreAppAPI | null {
  return boundApp;
}

/**
 * Subscribe to the marker engine going away: the panel closing, or the map or
 * globe it was drawn on being swapped. Returns an unsubscribe function.
 */
export function subscribeRouteAnimationEngineDetach(listener: () => void): () => void {
  engineDetachListeners.add(listener);
  return () => engineDetachListeners.delete(listener);
}

const engineAttachListeners = new Set<(app: GeoLibreAppAPI) => void>();

/**
 * Subscribe to a marker engine being created on a map or globe (the panel
 * opening, or the map swapped). Returns an unsubscribe function.
 */
export function subscribeRouteAnimationEngineAttach(
  listener: (app: GeoLibreAppAPI) => void,
): () => void {
  engineAttachListeners.add(listener);
  return () => engineAttachListeners.delete(listener);
}

/** Open the route-animation panel and attach the marker engine. Idempotent. */
export function openRouteAnimationPanel(app: GeoLibreAppAPI): void {
  boundApp = app;
  if (!panelVisible) {
    panelVisible = true;
    notifyPanel();
  }
  attachEngine(app);
}

/** Close the panel, stop the animation, and remove the marker/trail. */
export function closeRouteAnimationPanel(_app?: GeoLibreAppAPI): void {
  if (settings.playing) {
    settings = { ...settings, playing: false };
  }
  detachEngine();
  boundApp = null;
  if (panelVisible) {
    panelVisible = false;
    notifyPanel();
    notifyState();
  }
}

export function isRouteAnimationPanelVisible(): boolean {
  return panelVisible;
}

export function subscribeRouteAnimationPanel(listener: () => void): () => void {
  panelListeners.add(listener);
  return () => panelListeners.delete(listener);
}

/** Current settings (a copy callers may freely read). */
export function getRouteAnimationSettings(): RouteAnimationSettings {
  return { ...settings };
}

/**
 * Stable settings reference for `useSyncExternalStore`. `settings` is replaced
 * immutably on every change, so the identity is constant between changes.
 */
export function getRouteAnimationSnapshot(): RouteAnimationSettings {
  return settings;
}

export function subscribeRouteAnimation(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

/**
 * Apply a partial settings change: normalize, push to the engine, and notify
 * subscribers. Returns true when something actually changed.
 */
export function setRouteAnimationSettings(next: Partial<RouteAnimationSettings>): boolean {
  const normalized = normalizeRouteAnimationSettings(
    { ...settings, ...next },
    DEFAULT_ROUTE_ANIMATION_SETTINGS,
  );
  if (settingsEqual(normalized, settings)) return false;
  const cornersChanged = normalized.cornerDistance !== settings.cornerDistance;
  settings = normalized;
  if (cornersChanged) refreshRouteAnimationPath();
  engine?.applySettings(settings);
  notifyState();
  return true;
}

/** Hand the engine the path to fly again, also after the project moved to another body. */
export function refreshRouteAnimationPath(): void {
  const { coords, elevations } = flownRoute();
  engine?.setRoute(coords, elevations);
}

/** Convenience toggle for the play/pause button. */
export function toggleRouteAnimationPlaying(): void {
  // Pressing Play after a non-looping route has finished restarts from the top,
  // otherwise playback would immediately re-stop at the end and appear to do
  // nothing.
  const restart = !settings.playing && settings.progress >= 1;
  setRouteAnimationSettings({
    playing: !settings.playing,
    progress: restart ? 0 : settings.progress,
  });
}

/**
 * Scrub to an absolute progress in `[0, 1]` (used by the panel slider). Uses the
 * engine's lightweight `applyProgress` path rather than the full `applySettings`
 * reconciliation, so dragging the slider only re-renders the marker/trail
 * instead of re-running layout/paint updates on every tick.
 */
export function setRouteAnimationProgress(progress: number): void {
  const clamped = Math.max(0, Math.min(1, progress));
  if (!Number.isFinite(clamped) || clamped === settings.progress) return;
  settings = { ...settings, progress: clamped };
  engine?.applyProgress(clamped);
  notifyState();
}

/**
 * Hand the engine the geometry of the currently selected line layer. Called by
 * the panel, which has the store/map access needed to resolve a layer to
 * coordinates.
 *
 * This does NOT touch progress: the panel resets progress to 0 when the user
 * picks a different layer, and a project load restores its saved progress. So a
 * plain re-resolution (e.g. an unrelated layer edit re-running the panel effect)
 * or a load must never snap a running/restored animation back to the start. When
 * the coordinates are unchanged the engine already holds them, so it is a no-op.
 */
export function setRouteAnimationRoute(coords: LngLat[], elevations: number[] = []): void {
  const unchanged =
    coords.length === routeCoords.length &&
    coords.every((c, i) => c[0] === routeCoords[i][0] && c[1] === routeCoords[i][1]) &&
    elevations.length === routeElevations.length &&
    elevations.every((z, i) => z === routeElevations[i]);
  routeCoords = coords;
  routeElevations = elevations;
  routeLayerId = settings.layerId;
  routeGeneration = useAppStore.getState().projectGeneration;
  if (unchanged) return;
  refreshRouteAnimationPath();
  // If the route can no longer be animated (e.g. the selected layer was deleted),
  // clear `playing` so the panel doesn't keep showing a disabled Pause button.
  // Sync the engine too, otherwise its stale `this.settings.playing === true`
  // would auto-start the loop the next time a valid route is set.
  if (coords.length < 2 && settings.playing) {
    settings = { ...settings, playing: false };
    engine?.applySettings(settings);
    notifyState();
  }
}

/**
 * Tell the engine how the selected route layer is drawn, so the marker/trail
 * can match it. When the layer uses the Style panel's "3D (Z values)" mode the
 * marker/trail are lifted by the same `z * verticalScale + offset` transform to
 * ride the elevated line (#1210); otherwise they render flat as before. Cheap
 * and idempotent, so the panel may call it whenever those style values change.
 */
export function setRouteAnimationElevation(elevation: RouteElevationConfig): void {
  const unchanged =
    routeElevation.active === elevation.active &&
    routeElevation.verticalScale === elevation.verticalScale &&
    routeElevation.offset === elevation.offset;
  routeElevation = elevation;
  if (unchanged) return;
  engine?.applyElevation(elevation);
}

/**
 * Advance progress by `delta` (fraction of the route), honoring loop. Called by
 * the engine's animation loop each frame; stops at the end when not looping.
 */
export function advanceRouteProgress(delta: number): void {
  let next = settings.progress + delta;
  if (next >= 1) {
    if (settings.loop) {
      next = next % 1;
    } else {
      settings = { ...settings, progress: 1, playing: false };
      engine?.applySettings(settings);
      notifyState();
      return;
    }
  }
  settings = { ...settings, progress: next };
  engine?.applyProgress(next);
  notifyState();
}

/**
 * Apply a saved project's route-animation state: adopt its settings and open or
 * close the panel to match the persisted `open` flag. Playback never auto-starts
 * on load. The panel re-resolves the route geometry from `layerId`. Mirrors the
 * sun plugin's restore path; the only place allowed to change open/closed state
 * from stored data.
 */
export function restoreRouteAnimation(app: GeoLibreAppAPI, state?: unknown): boolean {
  const next = normalizeRouteAnimationSettings(state, {
    ...DEFAULT_ROUTE_ANIMATION_SETTINGS,
  });
  next.playing = false;
  // Drop the previous project's geometry so nothing draws a stale route while the
  // panel re-resolves it from `layerId`. A renderer swap restores the layer that
  // is already selected, in the same project: the panel then sees no change and
  // resolves nothing, so the geometry has to stay for the engine on the new map.
  // A newly picked layer that is still resolving does not keep the previous one's.
  const keepRoute =
    next.layerId !== null &&
    next.layerId === settings.layerId &&
    next.layerId === routeLayerId &&
    routeGeneration === useAppStore.getState().projectGeneration;
  if (!keepRoute) {
    routeCoords = [];
    routeElevations = [];
    routeElevation = FLAT_ELEVATION;
    // The project has just placed the camera; do not take it back to the old route.
    engine?.leavePilot();
  }
  const shouldOpen = Boolean(
    state && typeof state === "object" && (state as { open?: unknown }).open,
  );
  let changed = false;
  const cornersChanged = next.cornerDistance !== settings.cornerDistance;
  if (!settingsEqual(next, settings)) {
    settings = next;
    notifyState();
    changed = true;
  }
  const wasVisible = panelVisible;
  if (shouldOpen) openRouteAnimationPanel(app);
  else closeRouteAnimationPanel(app);
  // An already-open panel on the same map keeps its engine, so pass it the change.
  // Only after the attach above: until then a swap leaves the engine on the
  // removed map, which must not be drawn on.
  if (!keepRoute) {
    engine?.setRoute([]);
    engine?.applyElevation(FLAT_ELEVATION);
  } else if (cornersChanged) {
    refreshRouteAnimationPath();
  }
  engine?.applySettings(settings);
  return changed || panelVisible !== wasVisible;
}

/**
 * Re-bind the engine to the current map without touching open/closed state.
 * Called after a map re-init or basemap change; must never reset the panel.
 */
export function reattachRouteAnimation(app: GeoLibreAppAPI): void {
  boundApp = app;
  if (panelVisible) attachEngine(app);
  else detachEngine();
}

// ---------------------------------------------------------------------------
// Video export: record the animated marker to an MP4 (or WebM) file by
// capturing the live MapLibre canvas while a single, non-looping pass plays.
//
// The map canvas is created with `preserveDrawingBuffer: true` (see
// `packages/map/src/map-controller.ts`), so its frames can be copied and captured
// without any constructor change — the same approach the Record Map Tour
// feature uses. MP4/H.264 is preferred so the export honors the "save as MP4"
// intent, with WebM as a fallback for browsers (notably Firefox) whose
// MediaRecorder cannot encode MP4, so the saved file is always a playable video.
// ---------------------------------------------------------------------------

/** Default frames per second sampled from the canvas while recording. */
export const ROUTE_VIDEO_FPS = 30;

/** How long to wait for the encoder's final `onstop` before giving up (ms). */
const ROUTE_VIDEO_STOP_TIMEOUT_MS = 10_000;

/** How long to wait for the tiles at the start of the route before recording anyway (ms). */
const ROUTE_VIDEO_TILE_TIMEOUT_MS = 10_000;

/** How long a frame of the video waits for its tiles before it is taken anyway (ms). */
const ROUTE_VIDEO_FRAME_TIMEOUT_MS = 2_000;

/**
 * Recording container/codecs tried in order; the first the browser's
 * MediaRecorder supports is used. MP4/H.264 is preferred, with WebM as a
 * fallback for browsers whose MediaRecorder cannot produce MP4.
 */
export const ROUTE_VIDEO_MIME_CANDIDATES = [
  "video/mp4;codecs=avc1.42E01E",
  "video/mp4;codecs=avc1",
  "video/mp4",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
] as const;

/** File extension matching a recording MIME type (`mp4` for MP4, else `webm`). */
export function videoExtensionForMime(mimeType: string): "mp4" | "webm" {
  return mimeType.startsWith("video/mp4") ? "mp4" : "webm";
}

/**
 * Pick the first supported recording MIME type from a candidate list. Returns
 * `null` when none are supported. Kept pure (the support check is injected) so
 * it can be unit tested without a DOM.
 *
 * @param candidates - MIME types to try, in preference order
 * @param isSupported - Predicate telling whether a MIME type can be recorded
 * @returns The first supported MIME type, or `null` when none are
 */
export function pickVideoMimeType(
  candidates: readonly string[],
  isSupported: (type: string) => boolean,
): string | null {
  for (const type of candidates) {
    if (isSupported(type)) return type;
  }
  return null;
}

/** The recording MIME type this browser will use, or `null` when unsupported. */
export function pickRouteVideoMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  return pickVideoMimeType(ROUTE_VIDEO_MIME_CANDIDATES, (type) =>
    MediaRecorder.isTypeSupported(type),
  );
}

/** True when the current browser can record the map canvas to a video file. */
export function isRouteVideoSupported(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof HTMLCanvasElement !== "undefined" &&
    typeof HTMLCanvasElement.prototype.captureStream === "function" &&
    pickRouteVideoMimeType() !== null
  );
}

/**
 * Estimated wall-clock length, in seconds, of one full pass of the current
 * route at the current speed (`totalMeters / speedMps`), which is exactly what
 * {@link recordRouteAnimation} captures. Returns `0` when no animatable route is
 * loaded, so the panel can show the user how long the video will be.
 *
 * @returns The estimated pass duration in seconds, or `0` when there is no route
 */
export function getRouteAnimationDurationSeconds(): number {
  const { totalMeters } = measureLine(flownRoute().coords);
  if (totalMeters <= 0 || settings.speedMps <= 0) return 0;
  return totalMeters / settings.speedMps;
}

/** Raised when the browser cannot record the canvas (no MediaRecorder / codec). */
export class RouteVideoUnsupportedError extends Error {
  constructor(message = "Canvas recording is not supported in this browser.") {
    super(message);
    this.name = "RouteVideoUnsupportedError";
  }
}

/** A finished route-animation recording plus how it should be saved. */
export interface RouteAnimationRecording {
  /** The encoded video. */
  blob: Blob;
  /** The MIME type the video was encoded with. */
  mimeType: string;
  /** File extension matching {@link mimeType} (`mp4` or `webm`). */
  extension: "mp4" | "webm";
}

/** Options for {@link recordRouteAnimation}. */
export interface RecordRouteAnimationOptions {
  /**
   * Size of the video, filled by the centre of the map (defaults to the size of
   * the map canvas).
   */
  size?: VideoSize;
  /** Target bitrate of the video (defaults to that of the `screen` preset). */
  bitsPerSecond?: number;
  /** Frames per second sampled from the canvas (defaults to {@link ROUTE_VIDEO_FPS}). */
  fps?: number;
  /** Aborts the recording early; the partial video up to that point is kept. */
  signal?: AbortSignal;
  /** Reports progress in `[0, 1]` as the pass plays. */
  onProgress?: (fraction: number) => void;
}

/**
 * An encoder that takes the canvas frame by frame, or null where the browser has
 * none for its size.
 */
async function loadFrameEncoder(
  canvas: HTMLCanvasElement,
  fps: number,
  bitsPerSecond: number,
): Promise<RouteFrameEncoder | null> {
  if (typeof VideoEncoder === "undefined") return null;
  try {
    return await createRouteFrameEncoder(canvas, fps, bitsPerSecond);
  } catch (error) {
    // The browser refused the format after all.
    console.warn("Recording the route live instead of frame by frame", error);
    return null;
  }
}

/** A live recording of a canvas. */
interface CanvasRecorder {
  start(): void;
  /** Finalizes the file and releases the canvas. */
  stop(): void;
  /** The video once stopped; rejects as soon as the recorder fails. */
  finished: Promise<Blob>;
}

/** Record whatever `canvas` shows with a `MediaRecorder`. */
function createCanvasRecorder(
  canvas: HTMLCanvasElement,
  mimeType: string,
  fps: number,
  bitsPerSecond: number,
): CanvasRecorder {
  const stream = canvas.captureStream(fps);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: bitsPerSecond,
    });
  } catch {
    // The constructor can still reject a codec that isTypeSupported accepted;
    // release the capture and report it as unsupported.
    for (const track of stream.getTracks()) track.stop();
    throw new RouteVideoUnsupportedError();
  }

  // Label the output blob with the plain container type (e.g. `video/mp4`), not
  // the full codec string `mimeType` carries — a Blob's own `.type` is what the
  // save/download path keys off, and the codec suffix is irrelevant there.
  const containerType = `video/${videoExtensionForMime(mimeType)}`;

  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };
  const finished = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: containerType }));
    recorder.onerror = (event) => {
      // Surface the browser's own diagnosis (e.g. SecurityError) so a field
      // failure is debuggable rather than a generic message.
      const cause = (event as Event & { error?: DOMException }).error;
      reject(
        new Error(`Recording failed: ${cause?.message ?? "unknown error"}`, {
          cause,
        }),
      );
    };
  });
  return {
    start: () => recorder.start(1000),
    stop() {
      if (recorder.state !== "inactive") recorder.stop();
      // recorder.stop() finalizes the file but does not stop the canvas capture.
      for (const track of stream.getTracks()) track.stop();
    },
    finished,
  };
}

/** Guard against an encoder that never finishes the file leaving the export hung. */
function withStopTimeout(finished: Promise<Blob>): Promise<Blob> {
  const timeout = new Promise<never>((_, reject) => {
    const timer = window.setTimeout(
      () =>
        reject(
          new LocalizedError(
            "toolbar.routeAnimation.errors.encoderTimeout",
            "Recording timed out waiting for the encoder.",
          ),
        ),
      ROUTE_VIDEO_STOP_TIMEOUT_MS,
    );
    void finished.then(
      () => window.clearTimeout(timer),
      () => window.clearTimeout(timer),
    );
  });
  return Promise.race([finished, timeout]);
}

/**
 * Record one full, non-looping pass of the current route animation to a video
 * file and resolve with the encoded blob.
 *
 * Plays the marker from the start of the route to the end at the current speed.
 * With WebCodecs the route is played one video frame at a time and each frame is
 * encoded once the map has drawn it, so none is dropped however slow the computer
 * is. Without it the live map canvas is recorded with a `MediaRecorder`. The user's
 * current progress, playback, and loop settings are saved and restored
 * afterward, so recording never disturbs the on-screen animation state.
 *
 * @param options - Frame rate, an optional abort signal, and a progress callback
 * @returns The encoded video with its MIME type and file extension
 * @throws {RouteVideoUnsupportedError} When the browser cannot record the canvas
 * @throws {Error} When no engine is attached or the route has no length
 */
export async function recordRouteAnimation({
  fps = ROUTE_VIDEO_FPS,
  size,
  bitsPerSecond = ROUTE_VIDEO_PRESETS.screen.bitsPerSecond,
  signal,
  onProgress,
}: RecordRouteAnimationOptions = {}): Promise<RouteAnimationRecording> {
  if (!engine) {
    throw new LocalizedError(
      "toolbar.routeAnimation.errors.notActive",
      "The route animation is not active.",
    );
  }
  if (measureLine(routeCoords).totalMeters <= 0) {
    throw new LocalizedError(
      "toolbar.routeAnimation.errors.selectLineLayer",
      "Select a line layer with length before recording.",
    );
  }
  const mimeType = pickRouteVideoMimeType();
  if (!mimeType) throw new RouteVideoUnsupportedError();
  const extension = videoExtensionForMime(mimeType);

  const mapCanvas = engine.getCanvas();

  // Each map frame is copied into an offscreen canvas that keeps its size: an
  // encoder cannot change its frame size, so recording the map canvas itself
  // breaks the file when the window is resized. H.264 needs even dimensions.
  const output = size ?? {
    width: mapCanvas.width - (mapCanvas.width % 2),
    height: mapCanvas.height - (mapCanvas.height % 2),
  };
  const canvas = document.createElement("canvas");
  canvas.width = output.width;
  canvas.height = output.height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context || typeof canvas.captureStream !== "function") {
    throw new RouteVideoUnsupportedError();
  }
  // The map is transparent around a zoomed-out globe: replace the previous frame
  // there instead of drawing over it.
  context.globalCompositeOperation = "copy";
  // The default smoothing drops thin lines when a frame is scaled down a lot.
  context.imageSmoothingQuality = "high";
  const copyFrame = () => {
    const { width, height } = output;
    const crop = coverCropRect(mapCanvas.width, mapCanvas.height, width, height);
    if (crop.width <= 0 || crop.height <= 0) return;
    context.drawImage(mapCanvas, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height);
  };

  // `started` gates the completion check until the real pass begins: the setup
  // below briefly sets `playing: false` (at progress 0), which must not count as
  // "finished". Once true, ANY transition to `!playing` ends the wait — that
  // covers both the normal end (progress reaches 1) AND the route becoming
  // unanimatable mid-pass (e.g. its layer deleted elsewhere sets `playing:false`
  // at progress < 1), which would otherwise hang the recording forever.
  let started = false;
  // Tears down the route/abort listeners set up by the `played` promise below.
  // Hoisted so every exit path can run it via `finally`, rather than leaking a
  // stale subscription after a failed recording.
  let cleanUpPlayed = () => {};
  // Resolve when the pass reaches the end, the route stops being animatable, the
  // recording is aborted, or the map is replaced. Subscribed before
  // playback starts so no completion is missed.
  let settled = false;
  // Whether the pass was ended by anything but reaching the end of the route.
  let stopped = false;
  let interrupt = () => {};
  const interrupted = new Promise<void>((resolve) => (interrupt = resolve));
  const played = new Promise<void>((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve();
    };
    // Also after the end of the route, while its last frame is still to be drawn.
    const stop = () => {
      stopped = true;
      interrupt();
      finish();
    };
    cleanUpPlayed = () => {
      finish();
      unsubscribeDetach();
      signal?.removeEventListener("abort", stop);
    };
    const unsubscribe = subscribeRouteAnimation(() => {
      onProgress?.(settings.progress);
      if (!started || settings.playing) return;
      if (settings.progress < 1) stop();
      else finish();
    });
    const unsubscribeDetach = subscribeRouteAnimationEngineDetach(stop);
    if (signal?.aborted) {
      stop();
    } else {
      signal?.addEventListener("abort", stop, { once: true });
    }
  });

  // Keep the captured stream fed with fresh frames even on slow segments where
  // the marker barely moves between the engine's own per-frame renders.
  const activeEngine = engine;
  // Nothing plays while the tiles load, so losing the route then (its layer
  // deleted, another project opened) does not end the pass by itself.
  const { layerId } = settings;
  const { projectGeneration } = useAppStore.getState();
  const routeGone = () =>
    settings.layerId !== layerId ||
    useAppStore.getState().projectGeneration !== projectGeneration ||
    measureLine(routeCoords).totalMeters <= 0;
  const cancelledWhileWaiting = () => settled || routeGone();
  let rafId = 0;
  let stopFrames = () => {};
  const pump = () => {
    activeEngine.triggerRepaint();
    rafId = window.requestAnimationFrame(pump);
  };
  let frameDrawn = () => {};
  const nextFrame = () => new Promise<void>((resolve) => (frameDrawn = resolve));

  // Play the route one video frame at a time, encoding each once it is drawn.
  const encodePass = async (frames: RouteFrameEncoder) => {
    activeEngine.setStepped(true);
    setRouteAnimationSettings({ playing: true });
    let waitForTiles = true;
    let waitForRoute = true;
    for (;;) {
      const deadline = Date.now() + ROUTE_VIDEO_FRAME_TIMEOUT_MS;
      let ready: boolean;
      do {
        await Promise.race([nextFrame(), interrupted]);
        // Stopped, or the route or the map is gone: this frame is not part of the video.
        if (stopped || routeGone()) return;
        const loaded = activeEngine.tilesLoaded();
        const drawn = activeEngine.routeDrawn();
        // Tiles or route updates that are late once are not waited for again until they catch up.
        if (loaded) waitForTiles = true;
        else if (Date.now() >= deadline) waitForTiles = false;
        if (drawn) waitForRoute = true;
        else if (Date.now() >= deadline) waitForRoute = false;
        ready = (loaded || !waitForTiles) && (drawn || !waitForRoute);
      } while (!ready);
      // Stop ends the wait for a busy encoder too.
      await Promise.race([frames.addFrame(), interrupted]);
      if (settled) return;
      activeEngine.step(1 / fps);
    }
  };

  let encoder: RouteFrameEncoder | null = null;
  let recorder: CanvasRecorder | null = null;
  let passed = false;
  let saved: Partial<RouteAnimationSettings> | null = null;
  // An empty video, which callers do not save.
  const nothing = { blob: new Blob([]), mimeType, extension };
  try {
    // Loading the encoder leaves time to cancel. Stop does not wait for a slow
    // load: an encoder that still arrives after it is released.
    const loading = loadFrameEncoder(canvas, fps, bitsPerSecond);
    encoder = await Promise.race([loading, interrupted.then(() => null)]);
    if (cancelledWhileWaiting()) {
      void loading.then((late) => late?.cancel());
      return nothing;
    }
    if (!encoder) recorder = createCanvasRecorder(canvas, mimeType, fps, bitsPerSecond);
    // Save the user's playback state so recording is non-destructive: it plays a
    // pass from the start, then restores exactly where they were.
    saved = {
      progress: settings.progress,
      playing: settings.playing,
      loop: settings.loop,
    };
    // Park at the start (loop off so the pass stops at the end); this renders the
    // opening frame. Then start capturing and begin the pass.
    setRouteAnimationSettings({ progress: 0, loop: false, playing: false });
    onProgress?.(0);
    stopFrames = activeEngine.captureFrames(output, () => {
      copyFrame();
      frameDrawn();
    });
    rafId = window.requestAnimationFrame(pump);
    // The camera may just have jumped to the start of the route. Its tiles are
    // requested on the next frame, so look after that one.
    let cancelled: boolean;
    const deadline = Date.now() + ROUTE_VIDEO_TILE_TIMEOUT_MS;
    do {
      // A hidden tab draws no frames, so cancelling has to end the wait as well.
      await Promise.race([new Promise((resolve) => window.requestAnimationFrame(resolve)), played]);
      cancelled = cancelledWhileWaiting();
    } while (!cancelled && !activeEngine.tilesLoaded() && Date.now() < deadline);
    if (cancelled) return nothing;
    started = true;
    if (encoder) {
      await encodePass(encoder);
    } else if (recorder) {
      recorder.start();
      setRouteAnimationSettings({ playing: true });
      // `finished` only settles on stop (below) or a recorder error; racing it
      // here means an encoder failure breaks out promptly instead of hanging.
      await Promise.race([played, recorder.finished]);
    }
    passed = true;
  } finally {
    window.cancelAnimationFrame(rafId);
    stopFrames();
    // A recorder error rejects `finished` without resolving `played`, so its
    // listeners are still attached here: release them on every exit path.
    cleanUpPlayed();
    recorder?.stop();
    if (!passed) encoder?.cancel();
    activeEngine.setStepped(false);
    // Restore the user's original playback position and flags, but not into
    // another project opened meanwhile.
    if (saved && useAppStore.getState().projectGeneration === projectGeneration) {
      setRouteAnimationSettings(saved);
    }
  }

  if (!encoder) return { blob: await withStopTimeout(recorder!.finished), mimeType, extension };
  let file: Blob;
  try {
    file = await withStopTimeout(encoder.finish());
  } finally {
    encoder.cancel();
  }
  // The encoder's file names its codec. Saving and sharing go by the plain
  // container type, as in a live recording, so the codec goes in `mimeType` only.
  const blob = file.slice(0, file.size, "video/mp4");
  return { blob, mimeType: file.type, extension: "mp4" };
}

export const maplibreRouteAnimationPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("geolibre-route-animation"),

  // The marker, trail and follow camera use `addImage`/`updateImage`,
  // GeoJSON sources, `jumpTo` and `triggerRepaint`, which mapbox-gl shares, and
  // the 3D marker rides the shared deck.gl overlay that already binds to the
  // Mapbox map; the video export captures whichever canvas hosts the map.

  activate: (app: GeoLibreAppAPI) => openRouteAnimationPanel(app),
  deactivate: (app: GeoLibreAppAPI) => closeRouteAnimationPanel(app),
  // Persist the panel-open flag plus settings so a saved project reopens on the
  // same layer. Nothing is stored while closed and at defaults. `playing` is
  // never persisted as true — playback is an explicit user action on load.
  getProjectState: () => {
    if (!panelVisible && isDefaultSettings(settings)) return undefined;
    return { open: panelVisible, ...settings, playing: false };
  },
  applyProjectState: (app, state, options) => {
    if (!options?.styleReloaded) return restoreRouteAnimation(app, state);
    // The engine adds its layers to a new style by itself. The state is a copy of
    // the live settings that always says paused, so they are used instead.
    engine?.applySettings(settings);
    return false;
  },
};

routeAnimationPanelStore.runtime.reattach = reattachRouteAnimation;
routeAnimationPanelStore.runtime.open = openRouteAnimationPanel;
routeAnimationPanelStore.runtime.close = closeRouteAnimationPanel;

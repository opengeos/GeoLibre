import {
  geojsonHasZCoordinates,
  getEllipsoid,
  meanRadiusMeters,
  styleValue,
  useAppStore,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  ROUTE_ANIM_SPEED_MAX,
  ROUTE_ANIM_SPEED_MIN,
  ROUTE_CORNER_DISTANCE_MAX,
  ROUTE_CAMERA_VIEWS,
  ROUTE_FOLLOW_PITCH_MAX,
  ROUTE_FOLLOW_PITCH_MIN,
  ROUTE_FOLLOW_ZOOM_MAX,
  ROUTE_FOLLOW_ZOOM_MIN,
  ROUTE_MARKER_STYLES,
  ROUTE_VIDEO_FRAME_RATES,
  ROUTE_VIDEO_PRESETS,
  RouteVideoUnsupportedError,
  type RouteAnimationSettings,
  type RouteCameraView,
  type RouteVideoFrameRate,
  type RouteVideoPreset,
  closeRouteAnimationPanel,
  getRouteAnimationApp,
  getRouteAnimationDurationSeconds,
  getRouteAnimationSnapshot,
  isRouteAnimationPanelVisible,
  isRouteVideoSupported,
  pickRouteVideoMimeType,
  recordRouteAnimation,
  refreshRouteAnimationPath,
  setRouteAnimationElevation,
  setRouteAnimationProgress,
  setRouteAnimationRoute,
  setRouteAnimationSettings,
  subscribeRouteAnimation,
  subscribeRouteAnimationEngineDetach,
  subscribeRouteAnimationPanel,
  toggleRouteAnimationPlaying,
  videoExtensionForMime,
} from "@geolibre/plugins/maplibre-route-animation";
import { LocalizedError } from "@geolibre/plugins/runtime";
import { type GeoLibreAppAPI, type RouteMarkerStyle } from "@geolibre/plugins";
import { flattenToLine, flattenToRoute } from "@geolibre/plugins/route-animation-geometry";
import { AIRCRAFT_DEFAULT_SPEED_MPS, haversineMeters } from "@geolibre/plugins/route-flight-plan";
import {
  FLIGHT_PLAN_HEIGHT_MAX_M,
  FLIGHT_PLAN_HEIGHT_MIN_M,
  FLIGHT_PLAN_MAX_DISTANCE_M,
  FLIGHT_PLAN_MAX_SEGMENTS,
  type FlightPlan,
} from "@geolibre/plugins/route-flight-plan-feature";
import {
  clearFlightPlan,
  finishFlightPlan,
  getFlightPlanGroundMissing,
  isFlightPlanning,
  resumeFlightPlan,
  removeLastFlightPlanPoint,
  startFlightPlan,
  subscribeFlightPlanTool,
  updateFlightPlanOptions,
  type FlightPlanOptions,
} from "@geolibre/plugins/route-flight-plan-tool";
import {
  ROUTE_BUILTIN_MODEL_SCALE_MAX,
  ROUTE_BUILTIN_MODEL_SCALE_MIN,
  ROUTE_MODEL_SCALE_MAX,
  ROUTE_MODEL_SCALE_MIN,
  type RouteAircraftChoice,
  isAllowedRouteModelUrl,
} from "@geolibre/plugins/route-animation-model";
import { Button, Input, Select, Slider } from "@geolibre/ui";
import {
  Box,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  Drone,
  Film,
  Helicopter,
  Mountain,
  Navigation,
  Route,
  Pause,
  Plane,
  Play,
  Plus,
  Repeat,
  Rotate3d,
  Search,
  Spline,
  Undo2,
  Video,
  X,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { clamp } from "../../lib/clamp";
import { saveBinaryFileWithFallback } from "../../lib/tauri-io";
import { resolveLayerGeojson } from "../../lib/vector-export";

// Video-recording capability is a static browser feature, so probe it once at
// module load rather than re-running the MediaRecorder checks on every render.
const VIDEO_SUPPORTED = isRouteVideoSupported();
const VIDEO_MIME = pickRouteVideoMimeType();
// Which container the browser will produce, so the button can honestly say "MP4" or
// fall back to "WebM". With WebCodecs the export writes the MP4 file itself; without
// it the browser does, and not every MediaRecorder can (Firefox).
const VIDEO_EXTENSION =
  VIDEO_MIME && typeof VideoEncoder === "undefined" ? videoExtensionForMime(VIDEO_MIME) : "mp4";

/** The aircraft chips, in display order, with their icon and catalog label key. */
const AIRCRAFT_OPTIONS = [
  { value: "drone", Icon: Drone, labelKey: "toolbar.routeAnimation.aircraftDrone" },
  { value: "plane", Icon: Plane, labelKey: "toolbar.routeAnimation.aircraftPlane" },
  { value: "helicopter", Icon: Helicopter, labelKey: "toolbar.routeAnimation.aircraftHelicopter" },
  { value: "custom", Icon: Box, labelKey: "toolbar.routeAnimation.aircraftCustom" },
] as const satisfies readonly {
  value: RouteAircraftChoice;
  Icon: typeof Drone;
  labelKey: string;
}[];

// The Size slider moves on a log scale, so every step changes the size by the
// same percentage. Both ranges are multipliers: a built-in scales its real
// size (0.25x to 4x), and a custom model multiplies the model's own size
// (glTF models are usually authored in meters). The stored value stays inside
// ROUTE_MODEL_SCALE_MIN..MAX; saved projects may hold any value in that range.
const BUILTIN_SIZE_RANGE = [ROUTE_BUILTIN_MODEL_SCALE_MIN, ROUTE_BUILTIN_MODEL_SCALE_MAX] as const;
const CUSTOM_SIZE_RANGE = [0.01, 100] as const;
const SIZE_SLIDER_STEP = 0.01;

/** Round a log-scale slider position back to a size with 3 significant digits. */
function sizeFromSlider(position: number): number {
  const size = Number((10 ** position).toPrecision(3));
  return clamp(size, ROUTE_MODEL_SCALE_MIN, ROUTE_MODEL_SCALE_MAX);
}

/** The catalog label of each follow-camera view. */
const CAMERA_VIEW_LABEL_KEYS = {
  chase: "toolbar.routeAnimation.viewChase",
  birdseye: "toolbar.routeAnimation.viewBirdseye",
  left: "toolbar.routeAnimation.viewLeft",
  right: "toolbar.routeAnimation.viewRight",
  front: "toolbar.routeAnimation.viewFront",
  orbit: "toolbar.routeAnimation.viewOrbit",
  sweep: "toolbar.routeAnimation.viewSweep",
  pilot: "toolbar.routeAnimation.viewPilot",
} as const satisfies Record<RouteCameraView, string>;

/** Nose directions a custom model can be turned to, in degrees clockwise from the route direction. */
const NOSE_DIRECTIONS = [0, 90, 180, 270] as const;

/** A heading offset as one of {@link NOSE_DIRECTIONS}: the setting holds -180..180, so -90 is 270. */
function noseDirectionOf(offset: number): number {
  const wrapped = (((Math.round(offset / 90) * 90) % 360) + 360) % 360;
  return wrapped;
}

/**
 * Whether a typed link can be saved: an allowed scheme and, for http and https,
 * a link that parses with a host. A half-typed link such as `https:` or
 * `https://` cannot.
 */
function isSavableModelUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!isAllowedRouteModelUrl(trimmed)) return false;
  if (!/^https?:/i.test(trimmed)) return true;
  try {
    return new URL(trimmed).host.length > 0;
  } catch {
    return false;
  }
}

/** Whether a link has a scheme we can't load (so the panel should say so). */
const HAS_SCHEME = /^\s*[a-z][a-z0-9+.-]*:/i;

/** Recording lifecycle: idle, capturing the canvas, or writing the file. */
type RecordStatus = "idle" | "recording" | "saving";

const PANEL_WIDTH = 340;
const EDGE_MARGIN = 12;

interface LineLayerOption {
  id: string;
  name: string;
}

interface RouteAnimationPanelProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

/**
 * Floating panel driving the route animation (Controls → Route Animation).
 * Renders only while open. Unlike the sun panel, it needs the map to read a line
 * layer's geometry, so it takes `mapControllerRef`; it resolves the selected
 * layer to coordinates and hands them to the plugin engine, which owns all map
 * work (marker, trail, camera).
 */
export function RouteAnimationPanel({ mapControllerRef }: RouteAnimationPanelProps) {
  const visible = useSyncExternalStore(
    subscribeRouteAnimationPanel,
    isRouteAnimationPanelVisible,
    isRouteAnimationPanelVisible,
  );
  if (!visible) return null;
  return <RouteAnimationCard mapControllerRef={mapControllerRef} />;
}

function RouteAnimationCard({ mapControllerRef }: RouteAnimationPanelProps) {
  const { t } = useTranslation();
  const settings = useSyncExternalStore(
    subscribeRouteAnimation,
    getRouteAnimationSnapshot,
    getRouteAnimationSnapshot,
  );
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  // A stable key that only changes when geojson layers are added/removed/reordered
  // — NOT on unrelated per-layer edits (opacity/visibility/style rebuild the whole
  // `layers` array). Keying the effects below on this instead of the array avoids
  // re-resolving geometry (and resetting playback) on every unrelated layer tweak.
  const geojsonLayerKey = useAppStore((s) =>
    s.layers
      .filter((layer) => layer.type === "geojson")
      .map((layer) => layer.id)
      .join(","),
  );
  // The selected layer's data object. Store updates replace it, so a layer that
  // is rebuilt in place (the flight plan once terrain loads) re-resolves the
  // route; edits to style or visibility keep the same object and do not.
  const { layerId: selectedLayerId } = settings;
  const selectedGeojson = useAppStore((s) => {
    const layer = s.layers.find((l) => l.id === selectedLayerId);
    return layer?.type === "geojson" ? layer.geojson : undefined;
  });
  const [lineLayers, setLineLayers] = useState<LineLayerOption[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const [position, setPosition] = useState(() => ({
    x: EDGE_MARGIN,
    y: EDGE_MARGIN,
  }));
  // Video-export state: the recording lifecycle, capture progress, the last
  // save/record outcome, and an abort controller to stop an in-flight capture.
  const [recordStatus, setRecordStatus] = useState<RecordStatus>("idle");
  const [recordPercent, setRecordPercent] = useState(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [savedVideoName, setSavedVideoName] = useState<string | null>(null);
  const recordAbortRef = useRef<AbortController | null>(null);
  // True while capturing or writing the file: playback-driving controls are
  // frozen (the recorder owns playback) and the panel can't be closed/collapsed
  // out from under the running capture.
  const busy = recordStatus !== "idle";

  // Flight plan: the tool's own state (collecting clicks, terrain notice) lives
  // outside the settings, so it is read through its subscription.
  const planning = useSyncExternalStore(
    subscribeFlightPlanTool,
    isFlightPlanning,
    isFlightPlanning,
  );
  const groundMissing = useSyncExternalStore(
    subscribeFlightPlanTool,
    getFlightPlanGroundMissing,
    getFlightPlanGroundMissing,
  );
  useEffect(() => {
    // The plan layer is saved with the project, so an existing one is left as it
    // is (and the user's route choice and progress with it). Only a missing layer
    // is built, and the tool follows the terrain while the plan exists.
    const app = getRouteAnimationApp();
    if (app) resumeFlightPlan(app);
    // Stop collecting clicks when the panel closes or the map or globe is swapped.
    const stopOnDetach = subscribeRouteAnimationEngineDetach(finishFlightPlan);
    return () => {
      stopOnDetach();
      finishFlightPlan();
    };
  }, []);

  // A recording captures the route as it is, so map clicks must not change it.
  useEffect(() => {
    if (busy) finishFlightPlan();
  }, [busy]);

  // Whether the selected layer is drawn elevated ("3D (Z values)") and how, kept
  // in a store-derived key so tweaking the exaggeration/offset in the Style
  // panel re-pushes the transform without re-resolving the geometry. Empty when
  // no layer is selected.
  const elevation3dKey = useAppStore((s) => {
    const layer = s.layers.find((l) => l.id === settings.layerId);
    if (!layer) return "";
    return [
      styleValue(layer.style, "elevation3dEnabled") === true ? 1 : 0,
      styleValue(layer.style, "elevation3dVerticalScale"),
      styleValue(layer.style, "elevation3dOffset"),
    ].join("|");
  });
  // Whether the resolved route carries real Z values, tagged with the layer it
  // was resolved for. Mirrors the map-side gate (`isElevation3dLayer`) so the
  // marker only lifts when the layer actually renders in 3D. Tagging by layer
  // id means a pending resolution for a newly-selected layer never lets the
  // previous layer's Z verdict leak into the elevation push below.
  const [routeZ, setRouteZ] = useState<{
    layerId: string;
    hasZ: boolean;
  } | null>(null);

  const {
    layerId,
    playing,
    speedMps,
    speedManual,
    loop,
    progress,
    followCamera,
    followPitch,
    followZoom,
    followRotate,
    cameraView,
    markerStyle,
    showTrail,
    color,
    aircraft,
    modelUrl,
    modelScale,
    modelBank,
    modelHeadingOffset,
    cornerDistance,
    flightPlan,
    videoPreset,
    videoFps,
  } = settings;

  // Discover which geojson layers contain line geometry. Resolution is async for
  // Add Vector Layer geojson-mode layers (features live in a map source), so this
  // runs in an effect and guards against overlapping runs. Candidates resolve
  // concurrently. Fresh layers are read via `getState()` so this depends only on
  // the geojson-layer key, not the churning `layers` array.
  useEffect(() => {
    let cancelled = false;
    const map = mapControllerRef.current?.getMap() ?? undefined;
    const candidates = useAppStore.getState().layers.filter((layer) => layer.type === "geojson");
    void (async () => {
      const resolved = await Promise.all(
        candidates.map(async (layer) => {
          const fc = await resolveLayerGeojson(layer, map).catch(() => null);
          return fc && flattenToLine(fc).length >= 2 ? { id: layer.id, name: layer.name } : null;
        }),
      );
      if (!cancelled) {
        setLineLayers(resolved.filter((m): m is LineLayerOption => m !== null));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [geojsonLayerKey, mapControllerRef]);

  // Resolve the selected layer's geometry and hand it to the engine. Re-runs on
  // selection change, when the set of geojson layers changes, when the selected
  // layer's data is replaced (not on unrelated per-layer edits), or when a project
  // is loaded, which clears the route even if its layers have the same ids.
  // `setRouteAnimationRoute` no-ops when the geometry is unchanged, so playback
  // is never reset by this.
  useEffect(() => {
    let cancelled = false;
    if (!layerId) {
      setRouteAnimationRoute([]);
      setRouteZ(null);
      return;
    }
    const layer = useAppStore.getState().layers.find((l) => l.id === layerId);
    if (!layer) {
      // The selected layer was removed from the project: clear the route and the
      // stale selection so the dropdown falls back to the placeholder and a save
      // doesn't persist a layerId that no longer exists.
      setRouteAnimationRoute([]);
      setRouteZ(null);
      setRouteAnimationSettings({ layerId: null });
      return;
    }
    const map = mapControllerRef.current?.getMap() ?? undefined;
    void (async () => {
      const fc = await resolveLayerGeojson(layer, map).catch(() => null);
      if (cancelled) return;
      // A renderer swap during the read removes the map it read from. That failure
      // says nothing about the layer, so it must not clear the route the swap kept.
      if (!fc && (mapControllerRef.current?.getMap() ?? undefined) !== map) return;
      const { coords, elevations } = flattenToRoute(fc);
      setRouteAnimationRoute(coords, elevations);
      // Mirror the map-side gate: the layer only renders 3D when its data has
      // real Z somewhere, so the marker only lifts in that case. Tag the verdict
      // with the layer id so a later effect never uses a prior layer's value.
      setRouteZ({ layerId, hasZ: geojsonHasZCoordinates(fc) });
    })();
    return () => {
      cancelled = true;
    };
  }, [layerId, geojsonLayerKey, selectedGeojson, projectGeneration, mapControllerRef]);

  // Tell the engine how the selected layer is drawn (flat vs elevated), so the
  // marker/trail ride the visualized 3D line. Re-runs when the layer's 3D style
  // values change or the route's Z availability does.
  useEffect(() => {
    const layer = layerId ? useAppStore.getState().layers.find((l) => l.id === layerId) : undefined;
    if (!layer) {
      setRouteAnimationElevation({ active: false, verticalScale: 1, offset: 0 });
      return;
    }
    // Only trust the Z verdict once it has been resolved for THIS layer; while a
    // freshly-selected layer's geometry is still resolving, treat it as flat so
    // the previous layer's Z verdict can't briefly force a wrong 3D lift.
    const hasZ = routeZ?.layerId === layerId && routeZ.hasZ;
    const enabled = styleValue(layer.style, "elevation3dEnabled") === true;
    const rawScale = styleValue(layer.style, "elevation3dVerticalScale");
    const rawOffset = styleValue(layer.style, "elevation3dOffset");
    setRouteAnimationElevation({
      active: enabled && hasZ,
      verticalScale: Number.isFinite(rawScale) ? rawScale : 1,
      offset: Number.isFinite(rawOffset) ? rawOffset : 0,
    });
  }, [layerId, elevation3dKey, routeZ]);

  // Distances along the route depend on the project's body.
  const bodyRadius = useAppStore((s) =>
    meanRadiusMeters(getEllipsoid(s.preferences.map.ellipsoidId)),
  );
  useEffect(() => {
    refreshRouteAnimationPath();
  }, [bodyRadius]);

  const handleDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button,input,select")) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = position;
    const handleMove = (move: PointerEvent) => {
      const card = handle.parentElement;
      const bounds = card?.parentElement?.getBoundingClientRect();
      const cardHeight = card?.getBoundingClientRect().height ?? 80;
      const maxX = Math.max(
        EDGE_MARGIN,
        (bounds?.width ?? window.innerWidth) - PANEL_WIDTH - EDGE_MARGIN,
      );
      const maxY = Math.max(
        EDGE_MARGIN,
        (bounds?.height ?? window.innerHeight) - cardHeight - EDGE_MARGIN,
      );
      setPosition({
        x: clamp(origin.x + (move.clientX - startX), EDGE_MARGIN, maxX),
        y: clamp(origin.y + (move.clientY - startY), EDGE_MARGIN, maxY),
      });
    };
    const handleUp = () => {
      handle.releasePointerCapture(event.pointerId);
      handle.removeEventListener("pointermove", handleMove);
      handle.removeEventListener("pointerup", handleUp);
      handle.removeEventListener("pointercancel", handleUp);
    };
    handle.addEventListener("pointermove", handleMove);
    handle.addEventListener("pointerup", handleUp);
    handle.addEventListener("pointercancel", handleUp);
  };

  const hasRoute = Boolean(layerId) && lineLayers.some((l) => l.id === layerId);
  // Estimated length of one full pass at the current speed, shown next to the
  // export button so the user knows how long the video will be. Recomputed each
  // render (speed and layer changes both re-render this component).
  const estimatedSeconds = hasRoute && VIDEO_SUPPORTED ? getRouteAnimationDurationSeconds() : 0;

  // Record a single pass of the animation to a video file, then save it. The
  // recorder drives playback from the start to the end; on completion the file
  // is written under a user-chosen name (native dialog on Tauri/Chromium, a
  // download elsewhere). An empty clip (stopped immediately) is treated as a
  // cancel rather than saving an unusable file.
  const handleRecord = async () => {
    setVideoError(null);
    setSavedVideoName(null);
    setRecordPercent(0);
    setRecordStatus("recording");
    const controller = new AbortController();
    recordAbortRef.current = controller;
    try {
      const preset = ROUTE_VIDEO_PRESETS[videoPreset];
      const { blob, extension } = await recordRouteAnimation({
        size: "size" in preset ? preset.size : undefined,
        bitsPerSecond: preset.bitsPerSecond,
        fps: videoFps,
        signal: controller.signal,
        onProgress: (fraction) => setRecordPercent(Math.round(fraction * 100)),
      });
      if (blob.size === 0) {
        setRecordStatus("idle");
        return;
      }
      setRecordStatus("saving");
      const isMp4 = extension === "mp4";
      const fileType = isMp4
        ? t("toolbar.routeAnimation.videoFileTypeMp4")
        : t("toolbar.routeAnimation.videoFileTypeWebm");
      // The plain container MIME (without the codecs parameter) for the file
      // picker's accept map. The blob is already typed with this by
      // `recordRouteAnimation`, so no re-typing is needed here.
      const baseMime = isMp4 ? "video/mp4" : "video/webm";
      const name = await saveBinaryFileWithFallback(blob, {
        defaultName: `route-${videoPreset}-${videoFps}fps.${extension}`,
        filters: [{ name: fileType, extensions: [extension] }],
        browserTypes: [{ description: fileType, accept: { [baseMime]: [`.${extension}`] } }],
        mimeType: baseMime,
      });
      // A cancelled save dialog returns null; leave no "saved" banner in that case.
      if (name) setSavedVideoName(name);
      setRecordStatus("idle");
    } catch (err) {
      // Aborts resolve cleanly above, so this only fires for real failures.
      console.warn("Route animation recording failed", err);
      setVideoError(
        err instanceof RouteVideoUnsupportedError
          ? t("toolbar.routeAnimation.videoUnsupported")
          : err instanceof LocalizedError
            ? // An actionable failure (no line layer, encoder timeout), already translated.
              err.message
            : t("toolbar.routeAnimation.videoError"),
      );
      setRecordStatus("idle");
    } finally {
      recordAbortRef.current = null;
      setRecordPercent(0);
    }
  };

  const stopRecording = () => recordAbortRef.current?.abort();

  return (
    <div
      className="absolute z-30 flex flex-col rounded-lg border border-border map-glass shadow-lg"
      style={{
        left: position.x,
        top: position.y,
        width: PANEL_WIDTH,
        // Stay inside the map however far the panel was dragged down or how
        // tall it grows; the body scrolls instead of the page.
        maxHeight: `calc(100% - ${position.y + EDGE_MARGIN}px)`,
      }}
      role="dialog"
      aria-label={t("toolbar.routeAnimation.title")}
    >
      <div
        className="flex shrink-0 cursor-grab items-center gap-2 rounded-t-lg border-b border-border bg-muted/40 px-3 py-2 active:cursor-grabbing"
        onPointerDown={handleDragStart}
      >
        <Navigation className="h-4 w-4 text-blue-500" />
        <span className="text-sm font-medium">{t("toolbar.routeAnimation.title")}</span>
        {/* When collapsed, keep play/pause reachable so the animation stays
            controllable while the panel body is out of the way. */}
        {collapsed && (
          <Button
            variant="ghost"
            size="icon"
            className="ms-auto h-6 w-6"
            disabled={!hasRoute || busy}
            aria-label={
              playing ? t("toolbar.routeAnimation.pause") : t("toolbar.routeAnimation.play")
            }
            onClick={() => toggleRouteAnimationPlaying()}
          >
            {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className={collapsed ? "h-6 w-6" : "ms-auto h-6 w-6"}
          // Collapsing hides the Stop control, so keep the panel expanded while a
          // capture is running.
          disabled={busy}
          aria-expanded={!collapsed}
          aria-label={
            collapsed ? t("toolbar.routeAnimation.expand") : t("toolbar.routeAnimation.collapse")
          }
          title={
            collapsed ? t("toolbar.routeAnimation.expand") : t("toolbar.routeAnimation.collapse")
          }
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronUp className="h-3.5 w-3.5" />
          )}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6"
          // Closing detaches the engine mid-capture, which would strand the
          // recording; block it until the capture finishes.
          disabled={busy}
          aria-label={t("toolbar.routeAnimation.close")}
          onClick={() => closeRouteAnimationPanel()}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      {!collapsed && (
        <div className="space-y-3 overflow-y-auto p-3">
          <label className="block space-y-1">
            <span className="block text-xs text-muted-foreground">
              {t("toolbar.routeAnimation.layer")}
            </span>
            <Select
              value={layerId ?? ""}
              disabled={busy}
              onChange={(e) =>
                setRouteAnimationSettings({
                  layerId: e.target.value || null,
                  progress: 0,
                  playing: false,
                })
              }
            >
              <option value="">
                {lineLayers.length === 0
                  ? t("toolbar.routeAnimation.noLineLayers")
                  : t("toolbar.routeAnimation.selectLayer")}
              </option>
              {lineLayers.map((layer) => (
                <option key={layer.id} value={layer.id}>
                  {layer.name}
                </option>
              ))}
            </Select>
          </label>

          <FlightPlanSection
            plan={flightPlan}
            planning={planning}
            groundMissing={groundMissing}
            disabled={busy}
          />

          <div className="flex items-center gap-1.5">
            <Button
              variant="default"
              size="icon"
              className="h-9 w-9"
              disabled={!hasRoute || busy}
              aria-label={
                playing ? t("toolbar.routeAnimation.pause") : t("toolbar.routeAnimation.play")
              }
              onClick={() => toggleRouteAnimationPlaying()}
            >
              {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </Button>
            <div className="min-w-0 flex-1">
              <SliderRow
                label={t("toolbar.routeAnimation.progress")}
                min={0}
                max={1}
                step={0.001}
                value={progress}
                disabled={busy}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(v) => setRouteAnimationProgress(v)}
              />
            </div>
            <Button
              variant={loop ? "default" : "outline"}
              size="icon"
              className="h-8 w-8"
              disabled={busy}
              aria-pressed={loop}
              aria-label={t("toolbar.routeAnimation.loop")}
              title={t("toolbar.routeAnimation.loop")}
              onClick={() => setRouteAnimationSettings({ loop: !loop })}
            >
              <Repeat className="h-4 w-4" />
            </Button>
          </div>

          <SliderRow
            label={t("toolbar.routeAnimation.speed")}
            min={ROUTE_ANIM_SPEED_MIN}
            max={ROUTE_ANIM_SPEED_MAX}
            step={1}
            value={speedMps}
            disabled={busy}
            format={(v) => `${Math.round(v)} m/s`}
            onChange={(v) => {
              setRouteAnimationSettings({ speedMps: v, speedManual: true });
            }}
          />

          <SliderRow
            label={t("toolbar.routeAnimation.cornerDistance")}
            min={0}
            max={ROUTE_CORNER_DISTANCE_MAX}
            step={5}
            value={cornerDistance}
            disabled={busy}
            format={(v) => `${Math.round(v)} m`}
            onChange={(v) => setRouteAnimationSettings({ cornerDistance: v })}
          />

          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {t("toolbar.routeAnimation.marker")}
            </span>
            <div className="min-w-0 flex-1">
              <Select
                aria-label={t("toolbar.routeAnimation.marker")}
                value={markerStyle}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value as RouteMarkerStyle;
                  const patch: Partial<RouteAnimationSettings> = { markerStyle: next };
                  // The 3D aircraft flies at its own pace (the drone's, unless the
                  // user has set one); the other markers keep the speed.
                  if (next === "model" && aircraft !== "custom" && !speedManual) {
                    patch.speedMps = AIRCRAFT_DEFAULT_SPEED_MPS[aircraft];
                  }
                  setRouteAnimationSettings(patch);
                }}
              >
                {ROUTE_MARKER_STYLES.map((style) => (
                  <option key={style} value={style}>
                    {t(`toolbar.routeAnimation.markerStyle.${style}`)}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {/* 3D aircraft options: which aircraft, its size, banking and (for a custom
            model) the link. Only shown while the marker is the 3D aircraft. */}
          {markerStyle === "model" && (
            <AircraftOptions
              aircraft={aircraft}
              modelUrl={modelUrl}
              modelScale={modelScale}
              modelBank={modelBank}
              modelHeadingOffset={modelHeadingOffset}
              speedManual={speedManual}
              disabled={busy}
            />
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="color"
              aria-label={t("toolbar.routeAnimation.color")}
              title={t("toolbar.routeAnimation.color")}
              value={color}
              disabled={busy}
              onChange={(e) => setRouteAnimationSettings({ color: e.target.value })}
              className="h-7 w-9 cursor-pointer rounded-md border border-input bg-transparent p-0.5 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <ToggleChip
              active={followCamera}
              icon={<Video className="h-3.5 w-3.5" />}
              label={t("toolbar.routeAnimation.followCamera")}
              disabled={busy}
              onClick={() => setRouteAnimationSettings({ followCamera: !followCamera })}
            />
            <ToggleChip
              active={showTrail}
              icon={<Spline className="h-3.5 w-3.5" />}
              label={t("toolbar.routeAnimation.trail")}
              disabled={busy}
              onClick={() => setRouteAnimationSettings({ showTrail: !showTrail })}
            />
          </div>

          {/* Follow-camera controls: a chase cam that can tilt/zoom/rotate so the
            view tracks an elevated 3D track instead of snapping flat (#1211).
            Only shown while Follow is on. */}
          {followCamera && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                {t("toolbar.routeAnimation.cameraView")}
                <Select
                  value={cameraView}
                  disabled={busy}
                  onChange={(e) =>
                    setRouteAnimationSettings({ cameraView: e.target.value as RouteCameraView })
                  }
                >
                  {ROUTE_CAMERA_VIEWS.map((view) => (
                    <option key={view} value={view}>
                      {t(CAMERA_VIEW_LABEL_KEYS[view])}
                    </option>
                  ))}
                </Select>
              </label>
              <SliderRow
                label={t("toolbar.routeAnimation.followPitch")}
                icon={<Mountain className="h-3.5 w-3.5" />}
                min={ROUTE_FOLLOW_PITCH_MIN}
                max={ROUTE_FOLLOW_PITCH_MAX}
                step={1}
                value={followPitch}
                disabled={busy}
                format={(v) => `${Math.round(v)}°`}
                onChange={(v) => setRouteAnimationSettings({ followPitch: v })}
              />
              <SliderRow
                label={t("toolbar.routeAnimation.followZoom")}
                icon={<Search className="h-3.5 w-3.5" />}
                min={ROUTE_FOLLOW_ZOOM_MIN}
                max={ROUTE_FOLLOW_ZOOM_MAX}
                step={0.5}
                value={followZoom}
                disabled={busy}
                format={(v) => v.toFixed(1)}
                onChange={(v) => setRouteAnimationSettings({ followZoom: v })}
              />
              {/* The other views always turn with the route. */}
              {(cameraView === "chase" || cameraView === "birdseye") && (
                <ToggleChip
                  active={followRotate}
                  icon={<Compass className="h-3.5 w-3.5" />}
                  label={t("toolbar.routeAnimation.followRotate")}
                  disabled={busy}
                  onClick={() => setRouteAnimationSettings({ followRotate: !followRotate })}
                />
              )}
            </div>
          )}

          {/* Video export: record one full pass of the animation to a video file.
            Only shown when the browser can record the canvas. */}
          {VIDEO_SUPPORTED && (
            <div className="space-y-1.5 border-t border-border pt-3">
              {recordStatus === "recording" ? (
                <div role="status" aria-live="polite" className="flex items-center gap-2">
                  <Circle className="h-3 w-3 shrink-0 animate-pulse fill-red-500 text-red-500" />
                  <span className="flex-1 text-xs font-medium tabular-nums">
                    {t("toolbar.routeAnimation.recordingStatus", {
                      percent: recordPercent,
                    })}
                  </span>
                  <Button variant="destructive" size="sm" className="h-7" onClick={stopRecording}>
                    {t("toolbar.routeAnimation.stop")}
                  </Button>
                </div>
              ) : recordStatus === "saving" ? (
                <div role="status" aria-live="polite" className="flex items-center gap-2">
                  <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-foreground" />
                  <span className="text-xs font-medium">
                    {t("toolbar.routeAnimation.savingVideo")}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Select
                    aria-label={t("toolbar.routeAnimation.resolution")}
                    title={t("toolbar.routeAnimation.resolution")}
                    value={videoPreset}
                    onChange={(e) =>
                      setRouteAnimationSettings({
                        videoPreset: e.target.value as RouteVideoPreset,
                      })
                    }
                  >
                    {Object.keys(ROUTE_VIDEO_PRESETS).map((preset) => (
                      <option key={preset} value={preset}>
                        {preset === "screen"
                          ? t("toolbar.routeAnimation.resolutionScreen")
                          : preset}
                      </option>
                    ))}
                  </Select>
                  <Select
                    aria-label={t("toolbar.routeAnimation.frameRate")}
                    title={t("toolbar.routeAnimation.frameRate")}
                    value={videoFps}
                    onChange={(e) =>
                      setRouteAnimationSettings({
                        videoFps: Number(e.target.value) as RouteVideoFrameRate,
                      })
                    }
                  >
                    {ROUTE_VIDEO_FRAME_RATES.map((fps) => (
                      <option key={fps} value={fps}>
                        {t("toolbar.routeAnimation.fpsOption", { fps })}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              {recordStatus === "idle" && (
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 flex-1"
                    disabled={!hasRoute}
                    onClick={handleRecord}
                  >
                    <Film className="me-1.5 h-3.5 w-3.5" />
                    {VIDEO_EXTENSION === "mp4"
                      ? t("toolbar.routeAnimation.saveVideoMp4")
                      : t("toolbar.routeAnimation.saveVideoWebm")}
                  </Button>
                  {estimatedSeconds > 0 && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {t("toolbar.routeAnimation.estimatedLength", {
                        seconds: estimatedSeconds.toFixed(1),
                      })}
                    </span>
                  )}
                </div>
              )}
              {savedVideoName && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">
                  {t("toolbar.routeAnimation.videoSaved", {
                    name: savedVideoName,
                  })}
                </p>
              )}
              {videoError && <p className="text-xs text-destructive">{videoError}</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ToggleChipProps {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}

function ToggleChip({ active, icon, label, disabled, onClick }: ToggleChipProps) {
  return (
    <Button
      variant={active ? "default" : "outline"}
      size="sm"
      className="h-7 gap-1.5 px-2 text-xs"
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
    >
      {icon}
      {label}
    </Button>
  );
}

interface SliderRowProps {
  label: string;
  /** Optional leading icon shown next to the label. */
  icon?: React.ReactNode;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled?: boolean;
  format: (value: number) => string;
  onChange?: (value: number) => void;
  /**
   * When set, dragging only moves the thumb and the label; `onChange` is not
   * called, and `onCommit` gets the final value when the pointer is released
   * (or a key is pressed). For settings that are costly to apply.
   */
  onCommit?: (value: number) => void;
}

function SliderRow({
  label,
  icon,
  min,
  max,
  step,
  value,
  disabled,
  format,
  onChange,
  onCommit,
}: SliderRowProps) {
  // The value shown while a commit-on-release slider is being dragged.
  const [dragValue, setDragValue] = useState<number | null>(null);
  const shown = onCommit && dragValue !== null ? dragValue : value;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          {icon}
          {label}
        </span>
        <span className="tabular-nums text-foreground">{format(shown)}</span>
      </div>
      <Slider
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={[shown]}
        disabled={disabled}
        onValueChange={([v]: number[]) => {
          if (onCommit) setDragValue(v ?? value);
          else onChange?.(v ?? value);
        }}
        onValueCommit={
          onCommit
            ? ([v]: number[]) => {
                setDragValue(null);
                onCommit(v ?? value);
              }
            : undefined
        }
      />
    </div>
  );
}

/** Largest height the sliders offer, by reference. Typed values may go further (the plan clamps them). */
const PLAN_HEIGHT_SLIDER_MAX = { agl: 3000, msl: 9000 } as const;

/** Length of a plan along its points on a body of this radius, in metres. */
function planLengthMeters(plan: FlightPlan, radiusM: number): number {
  let total = 0;
  for (let i = 1; i < plan.points.length; i += 1) {
    total += haversineMeters(plan.points[i - 1]!, plan.points[i]!, radiusM);
  }
  return total;
}

interface FlightPlanSectionProps {
  plan: FlightPlan | null;
  planning: boolean;
  groundMissing: boolean;
  disabled: boolean;
}

/**
 * True while planning and another map tool (Identify, selection, GeoEditor) is
 * active, which makes the tool ignore clicks. Follows the host's tool changes.
 */
function useOtherMapTool(app: GeoLibreAppAPI | null, planning: boolean): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!planning || !app) {
      setActive(false);
      return;
    }
    setActive((app.getActiveMapTool?.() ?? null) !== null);
    return app.onActiveMapToolChange?.((tool) => setActive(tool !== null));
  }, [app, planning]);
  return planning && active;
}

/**
 * Flight plan: click A, B and stops on the map, then choose how high to fly
 * along the way. The tool (route-flight-plan-tool) owns the clicks, the saved
 * plan and the "Flight plan" line that Route Animation flies; this section only
 * calls it.
 */
function FlightPlanSection({ plan, planning, groundMissing, disabled }: FlightPlanSectionProps) {
  const { t } = useTranslation();
  const [noMap, setNoMap] = useState(false);
  const modeId = useId();
  const app = getRouteAnimationApp();
  const otherTool = useOtherMapTool(app, planning);
  const radiusM = useAppStore((s) => meanRadiusMeters(getEllipsoid(s.preferences.map.ellipsoidId)));

  const update = (options: FlightPlanOptions) => {
    if (app) updateFlightPlanOptions(app, options);
  };
  const togglePlanning = () => {
    if (planning) {
      finishFlightPlan();
      return;
    }
    if (app) setNoMap(!startFlightPlan(app));
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <ToggleChip
          active={planning}
          icon={<Route className="h-3.5 w-3.5" />}
          label={t("toolbar.routeAnimation.flightPlan.plan")}
          disabled={disabled || !app}
          onClick={togglePlanning}
        />
      </div>
      {planning && (
        <p className="text-xs text-muted-foreground">
          {t("toolbar.routeAnimation.flightPlan.hint")}
        </p>
      )}
      {planning && otherTool && (
        <p role="status" className="text-xs text-amber-600 dark:text-amber-400">
          {t("toolbar.routeAnimation.flightPlan.otherToolHint")}
        </p>
      )}
      {noMap && !planning && (
        <p role="alert" className="text-xs text-destructive">
          {t("toolbar.routeAnimation.flightPlan.noMap")}
        </p>
      )}
      {plan && (
        <div
          role="group"
          aria-label={t("toolbar.routeAnimation.flightPlan.title")}
          className="space-y-2 rounded-md border border-border bg-muted/30 p-2"
        >
          <p className="text-xs tabular-nums text-foreground">
            {plan.points.length === 1
              ? t("toolbar.routeAnimation.flightPlan.draftHint")
              : t("toolbar.routeAnimation.flightPlan.summary", {
                  count: plan.points.length,
                  km: planLengthMeters(plan, radiusM) / 1000,
                })}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs"
              disabled={disabled || !app}
              onClick={() => app && removeLastFlightPlanPoint(app)}
            >
              <Undo2 className="h-3.5 w-3.5" />
              {t("toolbar.routeAnimation.flightPlan.undo")}
            </Button>
            {planning && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => finishFlightPlan()}
              >
                {t("toolbar.routeAnimation.flightPlan.finish")}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={disabled || !app}
              onClick={() => app && clearFlightPlan(app)}
            >
              {t("toolbar.routeAnimation.flightPlan.clear")}
            </Button>
          </div>

          <div className="space-y-1">
            <label htmlFor={modeId} className="text-xs text-muted-foreground">
              {t("toolbar.routeAnimation.flightPlan.heightMode")}
            </label>
            <Select
              id={modeId}
              value={plan.mode}
              disabled={disabled}
              onChange={(e) => {
                const mode = e.target.value === "msl" ? "msl" : "agl";
                // Heights below 0 are only valid as altitudes: lift them when
                // switching to above ground, so the plan stays as shown.
                const floor = mode === "msl" ? FLIGHT_PLAN_HEIGHT_MIN_M : 0;
                update({
                  mode,
                  height: Math.max(floor, plan.height),
                  segments: plan.segments.map((s) => ({ ...s, height: Math.max(floor, s.height) })),
                });
              }}
            >
              <option value="agl">{t("toolbar.routeAnimation.flightPlan.modeAgl")}</option>
              <option value="msl">{t("toolbar.routeAnimation.flightPlan.modeMsl")}</option>
            </Select>
          </div>
          <SliderRow
            label={t("toolbar.routeAnimation.flightPlan.height")}
            min={0}
            max={PLAN_HEIGHT_SLIDER_MAX[plan.mode]}
            step={10}
            value={plan.height}
            // Once stretches exist they set every height; this one is ignored.
            disabled={disabled || plan.segments.length > 0}
            format={(v) => `${Math.round(v)} m`}
            // Each change re-samples the terrain, so apply it on release.
            onCommit={(v) => update({ height: v })}
          />
          {plan.segments.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t("toolbar.routeAnimation.flightPlan.heightFromStretches")}
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <NumberField
              label={t("toolbar.routeAnimation.flightPlan.takeoff")}
              value={plan.takeoffMeters}
              min={0}
              max={FLIGHT_PLAN_MAX_DISTANCE_M}
              step={50}
              disabled={disabled}
              onCommit={(v) => update({ takeoffMeters: v })}
            />
            <NumberField
              label={t("toolbar.routeAnimation.flightPlan.landing")}
              value={plan.landingMeters}
              min={0}
              max={FLIGHT_PLAN_MAX_DISTANCE_M}
              step={50}
              disabled={disabled}
              onCommit={(v) => update({ landingMeters: v })}
            />
          </div>

          <div className="space-y-1.5 border-t border-border pt-2">
            <span className="block text-xs text-muted-foreground">
              {t("toolbar.routeAnimation.flightPlan.stretches")}
            </span>
            {plan.segments.map((segment, index) => (
              <div key={index} className="flex items-end gap-1.5">
                <NumberField
                  label={t("toolbar.routeAnimation.flightPlan.stretchLength", {
                    n: index + 1,
                  })}
                  value={Number((segment.lengthMeters / 1000).toFixed(3))}
                  min={0}
                  max={FLIGHT_PLAN_MAX_DISTANCE_M / 1000}
                  positive
                  step={0.1}
                  disabled={disabled}
                  onCommit={(km) =>
                    update({
                      segments: plan.segments.map((s, i) =>
                        i === index ? { ...s, lengthMeters: km * 1000 } : s,
                      ),
                    })
                  }
                />
                <NumberField
                  label={t("toolbar.routeAnimation.flightPlan.stretchHeight", {
                    n: index + 1,
                  })}
                  value={segment.height}
                  min={plan.mode === "msl" ? FLIGHT_PLAN_HEIGHT_MIN_M : 0}
                  max={FLIGHT_PLAN_HEIGHT_MAX_M}
                  step={10}
                  disabled={disabled}
                  onCommit={(h) =>
                    update({
                      segments: plan.segments.map((s, i) =>
                        i === index ? { ...s, height: h } : s,
                      ),
                    })
                  }
                />
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 shrink-0"
                  disabled={disabled}
                  aria-label={t("toolbar.routeAnimation.flightPlan.removeStretch", {
                    n: index + 1,
                  })}
                  onClick={() =>
                    update({
                      segments: plan.segments.filter((_, i) => i !== index),
                    })
                  }
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs"
              // The plan keeps at most this many stretches.
              disabled={disabled || !app || plan.segments.length >= FLIGHT_PLAN_MAX_SEGMENTS}
              onClick={() => {
                const last = plan.segments[plan.segments.length - 1];
                update({
                  segments: [
                    ...plan.segments,
                    {
                      lengthMeters: 1000,
                      height: last ? last.height : plan.height,
                    },
                  ],
                });
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("toolbar.routeAnimation.flightPlan.addStretch")}
            </Button>
            <NumberField
              label={t("toolbar.routeAnimation.flightPlan.transition")}
              value={plan.transitionMeters}
              min={0}
              max={FLIGHT_PLAN_MAX_DISTANCE_M}
              step={50}
              disabled={disabled}
              onCommit={(v) => update({ transitionMeters: v })}
            />
            {/* With fewer than two points there is no path to cover. */}
            {plan.segments.length > 0 && plan.points.length >= 2 && (
              <p className="text-xs text-muted-foreground">
                {t("toolbar.routeAnimation.flightPlan.coverage", {
                  covered:
                    Math.min(
                      plan.segments.reduce((sum, s) => sum + s.lengthMeters, 0),
                      planLengthMeters(plan, radiusM),
                    ) / 1000,
                  totalKm: planLengthMeters(plan, radiusM) / 1000,
                })}
              </p>
            )}
          </div>

          {groundMissing && (
            <p className="text-xs text-muted-foreground">
              {t("toolbar.routeAnimation.flightPlan.noTerrain")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

interface NumberFieldProps {
  label: string;
  value: number;
  min: number;
  /** Largest value the plan keeps; a bigger entry is saved as this. */
  max: number;
  step: number;
  /** Reject zero: a stretch of no length would vanish from the plan. */
  positive?: boolean;
  disabled?: boolean;
  onCommit: (value: number) => void;
}

/**
 * A labelled number input that keeps what is typed and saves it on blur or
 * Enter, never per keystroke (each save re-samples the terrain along the plan).
 * An empty, invalid or out-of-range entry falls back to the saved value.
 */
function NumberField({
  label,
  value,
  min,
  max,
  step,
  positive,
  disabled,
  onCommit,
}: NumberFieldProps) {
  const id = useId();
  const [draft, setDraft] = useState(String(value));
  const [seen, setSeen] = useState(value);
  // Follow a value changed from outside (a project load, an undo).
  if (seen !== value) {
    setSeen(value);
    setDraft(String(value));
  }
  const commit = () => {
    const next = draft.trim() === "" ? Number.NaN : Number(draft);
    if (!Number.isFinite(next) || next < min || (positive && next <= 0)) {
      setDraft(String(value));
      return;
    }
    // The plan clamps too, but then the saved value may not change and the
    // field would keep showing what was typed.
    const clamped = Math.min(next, max);
    setDraft(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <label htmlFor={id} className="block text-xs text-muted-foreground">
        {label}
      </label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        className="h-8 text-xs"
        min={min}
        max={max}
        step={step}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) commit();
        }}
      />
    </div>
  );
}

interface AircraftOptionsProps {
  aircraft: RouteAircraftChoice;
  modelUrl: string;
  modelScale: number;
  modelBank: boolean;
  modelHeadingOffset: number;
  /** True once the user has set the speed themselves; the aircraft defaults then stay out of the way. */
  speedManual: boolean;
  disabled: boolean;
}

/**
 * The inset box under the Marker picker for the 3D aircraft marker. Keeps the
 * link as typed in local state and saves it on blur, Enter or paste, never per
 * keystroke (each save would fetch a partial address). The settings only ever
 * hold a link the engine can load, so the typed text would otherwise vanish
 * while an error is being shown.
 */
function AircraftOptions({
  aircraft,
  modelUrl,
  modelScale,
  modelBank,
  modelHeadingOffset,
  speedManual,
  disabled,
}: AircraftOptionsProps) {
  const { t } = useTranslation();
  const urlId = useId();
  const noseId = useId();
  const [draft, setDraft] = useState(modelUrl);
  const [touched, setTouched] = useState(false);
  const pasted = useRef(false);
  const committedUrl = useRef(modelUrl);

  // Follow a link changed from outside (e.g. project restore), even over an
  // unsavable draft, while keeping own invalid commits visible for editing.
  useEffect(() => {
    if (modelUrl === committedUrl.current) return;
    committedUrl.current = modelUrl;
    setDraft(modelUrl);
    setTouched(false);
  }, [modelUrl]);

  /** Save the draft: a usable link as typed, anything else as "" (the drone is drawn). */
  const commitUrl = (value: string) => {
    const next = isSavableModelUrl(value) ? value.trim() : "";
    committedUrl.current = next;
    if (next !== modelUrl) setRouteAnimationSettings({ modelUrl: next });
  };

  const custom = aircraft === "custom";
  const [sizeMin, sizeMax] = custom ? CUSTOM_SIZE_RANGE : BUILTIN_SIZE_RANGE;
  const logMin = Math.log10(sizeMin);
  const logMax = Math.log10(sizeMax);
  const sliderValue = clamp(
    Math.log10(Math.max(modelScale, ROUTE_MODEL_SCALE_MIN)),
    logMin,
    logMax,
  );
  // A bad scheme is flagged at once; a half-typed http(s) link only after blur or Enter.
  const urlInvalid =
    !isSavableModelUrl(draft) &&
    (touched || (HAS_SCHEME.test(draft) && !isAllowedRouteModelUrl(draft)));

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2">
      <div
        role="group"
        aria-label={t("toolbar.routeAnimation.aircraft")}
        className="flex flex-wrap items-center gap-1.5"
      >
        {AIRCRAFT_OPTIONS.map(({ value, Icon, labelKey }) => (
          <ToggleChip
            key={value}
            active={aircraft === value}
            icon={<Icon className="h-3.5 w-3.5" />}
            label={t(labelKey)}
            disabled={disabled}
            onClick={() => {
              // Built-in sizes are 0.25x to 4x and a custom size is a multiplier of the
              // model's own size, so moving between the two starts again at 1x.
              const patch: Partial<RouteAnimationSettings> =
                (value === "custom") !== (aircraft === "custom")
                  ? { aircraft: value, modelScale: 1 }
                  : { aircraft: value };
              // A built-in aircraft brings its usual speed, unless the user chose one.
              if (value !== "custom" && !speedManual) {
                patch.speedMps = AIRCRAFT_DEFAULT_SPEED_MPS[value];
              }
              setRouteAnimationSettings(patch);
            }}
          />
        ))}
      </div>
      <SliderRow
        label={t("toolbar.routeAnimation.modelSize")}
        min={logMin}
        max={logMax}
        step={SIZE_SLIDER_STEP}
        value={sliderValue}
        disabled={disabled}
        format={() => {
          const displayed = custom
            ? clamp(modelScale, ROUTE_MODEL_SCALE_MIN, ROUTE_MODEL_SCALE_MAX)
            : clamp(modelScale, sizeMin, sizeMax);
          return `${Number(displayed.toPrecision(3))}×`;
        }}
        onChange={(position) => setRouteAnimationSettings({ modelScale: sizeFromSlider(position) })}
      />
      <ToggleChip
        active={modelBank}
        icon={<Rotate3d className="h-3.5 w-3.5" />}
        label={t("toolbar.routeAnimation.modelBank")}
        disabled={disabled}
        onClick={() => setRouteAnimationSettings({ modelBank: !modelBank })}
      />
      {custom && (
        <div className="space-y-1">
          <label htmlFor={urlId} className="text-xs text-muted-foreground">
            {t("toolbar.routeAnimation.modelUrl")}
          </label>
          <Input
            id={urlId}
            type="url"
            inputMode="url"
            className="h-8 text-xs"
            placeholder="https://"
            value={draft}
            disabled={disabled}
            aria-invalid={urlInvalid}
            aria-describedby={`${urlId}-help${urlInvalid ? ` ${urlId}-error` : ""}`}
            onChange={(e) => {
              const next = e.target.value;
              setDraft(next);
              setTouched(false);
              // A pasted link is complete, so it is saved at once; typing waits for blur or Enter.
              const fromPaste =
                pasted.current ||
                (e.nativeEvent as InputEvent | undefined)?.inputType === "insertFromPaste";
              pasted.current = false;
              if (fromPaste) {
                setTouched(true);
                commitUrl(next);
              }
            }}
            onPaste={() => {
              pasted.current = true;
              // Clear on the next microtask if the paste didn't change the value so
              // the next keystroke isn't treated as a paste.
              queueMicrotask(() => {
                pasted.current = false;
              });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                setTouched(true);
                commitUrl(draft);
              }
            }}
            onBlur={() => {
              setTouched(true);
              commitUrl(draft);
            }}
          />
          <p id={`${urlId}-help`} className="text-xs text-muted-foreground">
            {t("toolbar.routeAnimation.modelUrlHelp")}
          </p>
          {urlInvalid && (
            <p id={`${urlId}-error`} role="alert" className="text-xs text-destructive">
              {t("toolbar.routeAnimation.modelUrlInvalid")}
            </p>
          )}
        </div>
      )}
      {custom && (
        <div className="space-y-1">
          <label htmlFor={noseId} className="text-xs text-muted-foreground">
            {t("toolbar.routeAnimation.modelNose")}
          </label>
          <Select
            id={noseId}
            value={String(noseDirectionOf(modelHeadingOffset))}
            disabled={disabled}
            onChange={(e) => {
              // The setting holds -180..180, so 270 degrees is stored as -90.
              const degrees = Number(e.target.value);
              setRouteAnimationSettings({
                modelHeadingOffset: degrees > 180 ? degrees - 360 : degrees,
              });
            }}
          >
            {NOSE_DIRECTIONS.map((degrees) => (
              <option key={degrees} value={degrees}>
                {`${degrees}°`}
              </option>
            ))}
          </Select>
        </div>
      )}
    </div>
  );
}

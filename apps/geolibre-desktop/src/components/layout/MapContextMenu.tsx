import { useAppStore } from "@geolibre/core";
import { rendererCapabilities, type MapEngine } from "@geolibre/map";
import { isGeoEditorUsingRightClick } from "@geolibre/plugins/geo-editor-state";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import {
  BookOpen,
  Braces,
  Circle,
  Compass,
  Crosshair,
  Earth,
  Eye,
  MapIcon,
  MapPin,
  Navigation2,
  Route,
  Signpost,
  Sparkles,
  Spline,
  ZoomIn,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  setQuickAnalysisViewshedOutputFormat,
  useDesktopSettingsStore,
} from "../../hooks/useDesktopSettings";
import { useTouchUi } from "../../hooks/useTouchUi";
import { ContextMenuGestureTracker, type ContextMenuRequest } from "../../lib/context-menu-gesture";
import { triggerHaptic } from "../../lib/haptics";
import {
  copyContextText,
  formatContextCoords,
  formatContextViewshedRadius,
  liveContextZoom,
  VIEWSHED_RADII_METERS,
} from "../../lib/map-context-helpers";
import { MapContextTouchSheet } from "./mobile/MapContextTouchSheet";
import { googleEarthUrl, googleMapsUrl } from "../../lib/external-map-links";
import { openExternalLink } from "../../lib/open-external";
import {
  bufferPresetsFor,
  clickedPointLayer,
  formatBufferDistance,
  openQuickBufferInProcessing,
  openQuickTravelTimeInProcessing,
  QUICK_TRAVEL_CONTOURS,
  QUICK_TRAVEL_CONTOURS_LABEL,
  runQuickAnalysis,
  beginQuickAnalysisRun,
  type QuickBufferPreset,
} from "../../lib/quick-analysis";
import { useCogoTool } from "../../lib/cogo-store";
import { useLineOfSightTool } from "../../lib/line-of-sight-store";
import { useNavigationTool } from "../../lib/navigation/store";
import { hasRoutingConsent, recordRoutingConsent } from "../../lib/routing-consent";
import { translateQuickAnalysisDemError } from "../../lib/quick-analysis-dem-settings";
import { lazyChunk } from "../../lib/lazy-chunk";
import { getTerrainVisibility, useTerrainVisibility } from "../../lib/terrain-visibility-settings";
import { requestAssistantBriefing } from "../../lib/assistant-prompt-request";
import {
  briefingRadiusForViewport,
  buildAreaBriefing,
  buildSpatialBriefingLabels,
} from "../../lib/spatial-briefing";
import { RoutingConsentDialog } from "./RoutingConsentDialog";

// The map mounts this menu at startup, so the viewshed code loads with the
// first run (issue #4110).
const loadViewshed = lazyChunk("The viewshed tool", () => import("../../lib/run-viewshed"));

interface ContextMenuState {
  /** Monotonic id so each right-click remounts the menu at the new anchor. */
  id: number;
  /** Clicked longitude/latitude in degrees. */
  lng: number;
  lat: number;
  /** Cursor position in viewport pixels, used to anchor the popup. */
  x: number;
  y: number;
}

/**
 * Renders the map's right-click context menu (issue #829).
 *
 * Listening on the renderer-neutral surface keeps the menu available on every
 * engine. The surface converts the canvas-relative pointer position to a
 * geographic coordinate. The top item shows that coordinate and copies it to
 * the clipboard on click, Google-Maps style; below it sits a curated set of
 * quick actions that operate on the clicked point (copy GeoJSON, recenter,
 * zoom in, open in Google Maps/Earth).
 *
 * The menu is positioned with an invisible zero-size trigger pinned at the
 * cursor: Radix anchors its content to that trigger. The whole menu is keyed by
 * a monotonic id so each new right-click remounts it at the fresh anchor instead
 * of leaving the popup stuck at the previous location.
 *
 * @param mapControllerRef - Ref to the live primary map controller.
 * @param mapReadyGeneration - Bumped when the controller (re)initialises, so the
 *   `contextmenu` listener re-attaches once the map is ready.
 */
export function MapContextMenu({
  mapControllerRef,
  mapReadyGeneration,
  onExplorePlace,
}: {
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
  /** Open a Wikipedia knowledge card for the clicked coordinate. */
  onExplorePlace?: (lat: number, lng: number) => void;
}) {
  const { i18n, t } = useTranslation();
  const { touchUi } = useTouchUi();
  // `menu` keeps the last anchor/coordinate even while closing, so the exit
  // animation plays from the right spot; `open` drives visibility separately.
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [open, setOpen] = useState(false);
  const seqRef = useRef(0);

  useEffect(() => {
    const surface = mapControllerRef.current?.getRenderSurface();
    if (!surface) return;
    const canvas = surface.getCanvas();

    const openAt = ({ clientX, clientY, isTouch }: ContextMenuRequest) => {
      const rect = canvas.getBoundingClientRect();
      const coordinate = surface.unproject([clientX - rect.left, clientY - rect.top]);
      // Globe renderers can return no coordinate when the pointer is over
      // empty space beyond the planet. In that case there is no point for the
      // menu actions to operate on.
      if (!coordinate) return;
      if (isTouch) triggerHaptic("light");
      seqRef.current += 1;
      setMenu({
        id: seqRef.current,
        lng: coordinate.lng,
        lat: coordinate.lat,
        x: clientX,
        y: clientY,
      });
      setOpen(true);
    };
    // A right-button drag turns the camera, so it must not also open the menu
    // (issue #2721). The tracker defers the menu to the button release and
    // drops it when the pointer moved. Touch is left alone so a long-press
    // still opens the menu while the finger is down.
    const tracker = new ContextMenuGestureTracker(openAt);

    const handlePointerDown = (event: PointerEvent) => {
      // Both the geo editor and active map feature-selection gestures own
      // pointer input on the canvas, so stand down while either is active.
      if (isGeoEditorUsingRightClick() || useAppStore.getState().featureSelectionActive) return;
      tracker.pointerDown(event);
    };
    const handlePointerMove = (event: PointerEvent) => tracker.pointerMove(event);
    const handlePointerUp = (event: PointerEvent) => tracker.pointerUp(event);
    const handlePointerCancel = (event: PointerEvent) => tracker.cancel(event.pointerId);
    const handleBlur = () => tracker.cancel();
    // The menu key and Shift+F10 open the menu from the keyboard; forget any
    // just-released right-drag so it cannot swallow that request. Other keys
    // are ignored so holding Shift during a drag keeps the gesture.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) tracker.cancel();
    };
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      // The geo editor owns right-click while drawing or editing: it removes
      // the vertex under the cursor or finishes the draw (discussion #2750).
      // Active feature-selection gestures likewise suppress context menus so
      // Android's native long-press event cannot interrupt a selection drag.
      if (isGeoEditorUsingRightClick() || useAppStore.getState().featureSelectionActive) return;
      tracker.contextMenu(event);
    };

    // Move/up listen on the window in the capture phase: the drag leaves the
    // canvas, and map engines may capture the pointer or stop propagation.
    canvas.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("pointerup", handlePointerUp, true);
    window.addEventListener("pointercancel", handlePointerCancel, true);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("keydown", handleKeyDown, true);
    canvas.addEventListener("contextmenu", handleContextMenu);
    return () => {
      canvas.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointermove", handlePointerMove, true);
      window.removeEventListener("pointerup", handlePointerUp, true);
      window.removeEventListener("pointercancel", handlePointerCancel, true);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("keydown", handleKeyDown, true);
      canvas.removeEventListener("contextmenu", handleContextMenu);
    };
  }, [mapControllerRef, mapReadyGeneration]);

  const copyCoords = useCallback(() => {
    if (!menu) return;
    void copyContextText(formatContextCoords(menu.lat, menu.lng));
  }, [menu]);

  const copyGeoJson = useCallback(() => {
    if (!menu) return;
    const feature = {
      type: "Feature",
      geometry: { type: "Point", coordinates: [menu.lng, menu.lat] },
      properties: {},
    };
    void copyContextText(JSON.stringify(feature, null, 2));
  }, [menu]);

  const centerHere = useCallback(() => {
    if (!menu) return;
    mapControllerRef.current?.flyTo({ center: [menu.lng, menu.lat] });
  }, [menu, mapControllerRef]);

  const zoomInHere = useCallback(() => {
    if (!menu) return;
    // Read the live zoom; if the map was torn down between right-click and
    // selection, omit zoom so the move still recenters instead of snapping to
    // zoom 1. MapLibre clamps the +1 to the configured maxZoom on its own.
    const engine = mapControllerRef.current;
    const currentZoom = liveContextZoom(engine);
    engine?.flyTo({
      center: [menu.lng, menu.lat],
      ...(currentZoom !== undefined ? { zoom: currentZoom + 1 } : {}),
    });
  }, [menu, mapControllerRef]);

  // Open a Wikipedia knowledge card for the clicked point (Google Earth-style
  // "what's here"). The consent gate lives in the shell handler.
  const explorePlace = useCallback(() => {
    if (!menu) return;
    onExplorePlace?.(menu.lat, menu.lng);
  }, [menu, onExplorePlace]);

  // Synthesize an "Explain This Area" spatial briefing around the clicked point
  // and open the AI Assistant panel with preview cards and a drafted prompt.
  const explainThisArea = useCallback(() => {
    if (!menu) return;
    const engine = mapControllerRef.current;
    const radiusMeters = briefingRadiusForViewport(
      engine?.getViewBounds(),
      liveContextZoom(engine),
    );
    const store = useAppStore.getState();
    const briefing = buildAreaBriefing([menu.lng, menu.lat], radiusMeters, store.layers, {
      labels: buildSpatialBriefingLabels(t),
    });
    requestAssistantBriefing(briefing);
    store.setAssistantOpen(true);
  }, [menu, mapControllerRef, t]);

  // Read the live zoom so the external site opens at the on-screen scale; if
  // the map was torn down between right-click and selection, fall back to a
  // city-level view rather than dropping the action.
  const viewInGoogleMaps = useCallback(() => {
    if (!menu) return;
    const engine = mapControllerRef.current;
    const zoom = liveContextZoom(engine) ?? 12;
    void openExternalLink(googleMapsUrl(menu.lat, menu.lng, zoom, { marker: true }));
  }, [menu, mapControllerRef]);

  const viewInGoogleEarth = useCallback(() => {
    if (!menu) return;
    const engine = mapControllerRef.current;
    const zoom = liveContextZoom(engine) ?? 12;
    void openExternalLink(googleEarthUrl(menu.lat, menu.lng, zoom));
  }, [menu, mapControllerRef]);

  // Quick analysis (#1523): run an existing Processing tool against the clicked
  // point with defaults filled in. The buffer ladder follows the scale bar's
  // unit system so the menu speaks in the units the map is already labelled in.
  const scaleUnit = useAppStore((s) => s.preferences.map.scaleUnit);
  const bufferPresets = useMemo(() => bufferPresetsFor(scaleUnit), [scaleUnit]);

  const formatViewshedRadius = useCallback(
    (meters: number) => formatContextViewshedRadius(meters, scaleUnit, i18n.language, t),
    [scaleUnit, i18n.language, t],
  );

  const formatDistance = useCallback(
    (preset: QuickBufferPreset) => formatBufferDistance(preset, i18n.language, t),
    [i18n.language, t],
  );

  const [viewshedBusy, setViewshedBusy] = useState(false);
  const viewshedCurvature = useTerrainVisibility((s) => s.curvature);
  const updateTerrainVisibility = useTerrainVisibility((s) => s.update);
  const viewshedOutputRaster = useDesktopSettingsStore(
    (s) => s.desktopSettings.quickAnalysisDem.viewshedOutputFormat === "raster",
  );
  const viewshedAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => viewshedAbortRef.current?.abort(), []);
  const viewshedHere = useCallback(
    (radiusMeters: number) => {
      if (!menu || viewshedBusy) return;
      const { lng, lat } = menu;
      const controller = new AbortController();
      viewshedAbortRef.current = controller;
      setViewshedBusy(true);
      const toolName = t("quickAnalysis.viewshedToolName");
      const reportStatus = beginQuickAnalysisRun(toolName);
      // Read before the code loads, so a setting changed meanwhile affects only
      // later runs.
      const curvature = getTerrainVisibility();
      const outputFormat = viewshedOutputRaster ? "raster" : "image";
      void loadViewshed()
        .then(({ runViewshed }) => {
          if (controller.signal.aborted) return null;
          return runViewshed({
            lng,
            lat,
            radiusMeters,
            mapControllerRef,
            signal: controller.signal,
            layerName: t("quickAnalysis.viewshedLayerName", {
              radius: formatViewshedRadius(radiusMeters),
            }),
            curvature,
            outputFormat,
          });
        })
        .then((result) => {
          reportStatus(
            controller.signal.aborted || result
              ? { phase: "idle" }
              : { phase: "error", toolName, message: t("quickAnalysis.viewshedNoResult") },
          );
        })
        .catch((error: unknown) => {
          const aborted =
            controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
          reportStatus(
            aborted
              ? { phase: "idle" }
              : {
                  phase: "error",
                  toolName,
                  message:
                    translateQuickAnalysisDemError(error, t) ??
                    (error instanceof Error ? error.message : t("quickAnalysis.viewshedNoResult")),
                },
          );
        })
        .finally(() => {
          if (viewshedAbortRef.current === controller) viewshedAbortRef.current = null;
          setViewshedBusy(false);
        });
    },
    [menu, viewshedBusy, viewshedOutputRaster, t, formatViewshedRadius, mapControllerRef],
  );

  // Line of sight (#2858) draws transient MapLibre style layers, so it is
  // offered only where the primary map exposes a MapLibre instance.
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const lineOfSightAvailable = rendererCapabilities(primaryRenderer).nativeMapInstance;
  const openLineOfSight = useLineOfSightTool((s) => s.openLineOfSight);
  const lineOfSightHere = useCallback(() => {
    if (!menu) return;
    openLineOfSight({ lng: menu.lng, lat: menu.lat });
  }, [menu, openLineOfSight]);
  // COGO and trace draws a transient MapLibre preview, so it shares the gate.
  const openCogo = useCogoTool((s) => s.openCogo);
  const cogoHere = useCallback(() => {
    if (!menu) return;
    openCogo({ lng: menu.lng, lat: menu.lat });
  }, [menu, openCogo]);
  // Navigation draws MapLibre style layers too, so it shares the same gate.
  const openNavigation = useNavigationTool((s) => s.openNavigation);
  const directionsHere = useCallback(
    (as: "origin" | "destination") => {
      if (!menu) return;
      openNavigation({ point: { lng: menu.lng, lat: menu.lat }, as });
    },
    [menu, openNavigation],
  );

  const bufferHere = useCallback(
    (preset: QuickBufferPreset) => {
      if (!menu) return;
      const point = clickedPointLayer(menu.lng, menu.lat);
      void runQuickAnalysis({
        toolId: "buffer",
        parameters: { layer: point.id, distance: preset.distance, units: preset.units },
        extraLayers: [point],
        resultName: t("quickAnalysis.bufferLayerName", { distance: formatDistance(preset) }),
        mapControllerRef,
      });
    },
    [menu, t, formatDistance, mapControllerRef],
  );

  const bufferCustomHere = useCallback(() => {
    if (!menu) return;
    openQuickBufferInProcessing(menu.lng, menu.lat, {
      scaleUnit,
      pointLayerName: t("quickAnalysis.clickedPointLayerName"),
    });
  }, [menu, scaleUnit, t]);

  // Travel time sends the clicked coordinate to a public Valhalla server, so it
  // is gated on the same one-time privacy notice as the Network tools — that
  // consent flag is documented as covering every activation path, and a menu
  // item that skipped it would send coordinates without the notice.
  const [pendingTravelAction, setPendingTravelAction] = useState<
    { kind: "run"; mode: "auto" | "pedestrian" } | { kind: "custom" } | null
  >(null);
  // The coordinate is captured when the notice opens: `menu` is cleared by the
  // next right-click, and the run must use the point the user actually chose.
  const pendingTravelPoint = useRef<{ lng: number; lat: number } | null>(null);

  const runTravelTime = useCallback(
    (mode: "auto" | "pedestrian", lng: number, lat: number) => {
      const point = clickedPointLayer(lng, lat);
      void runQuickAnalysis({
        toolId: "isochrone",
        parameters: {
          layer: point.id,
          mode,
          metric: "time",
          contours: QUICK_TRAVEL_CONTOURS,
          // Left empty so the tool resolves the configured routing server
          // rather than baking one in here.
          endpoint: "",
        },
        extraLayers: [point],
        resultName:
          mode === "auto"
            ? t("quickAnalysis.driveTimeLayerName")
            : t("quickAnalysis.walkTimeLayerName"),
        mapControllerRef,
      });
    },
    [t, mapControllerRef],
  );

  const travelTimeHere = useCallback(
    (mode: "auto" | "pedestrian") => {
      if (!menu) return;
      if (hasRoutingConsent()) {
        runTravelTime(mode, menu.lng, menu.lat);
        return;
      }
      pendingTravelPoint.current = { lng: menu.lng, lat: menu.lat };
      setPendingTravelAction({ kind: "run", mode });
    },
    [menu, runTravelTime],
  );

  const travelTimeCustomHere = useCallback(() => {
    if (!menu) return;
    if (hasRoutingConsent()) {
      openQuickTravelTimeInProcessing(menu.lng, menu.lat, {
        pointLayerName: t("quickAnalysis.clickedPointLayerName"),
      });
      return;
    }
    pendingTravelPoint.current = { lng: menu.lng, lat: menu.lat };
    setPendingTravelAction({ kind: "custom" });
  }, [menu, t]);

  const confirmTravelTime = useCallback(() => {
    const point = pendingTravelPoint.current;
    const action = pendingTravelAction;
    recordRoutingConsent();
    setPendingTravelAction(null);
    pendingTravelPoint.current = null;
    if (!action || !point) return;
    if (action.kind === "custom") {
      openQuickTravelTimeInProcessing(point.lng, point.lat, {
        pointLayerName: t("quickAnalysis.clickedPointLayerName"),
      });
    } else {
      runTravelTime(action.mode, point.lng, point.lat);
    }
  }, [pendingTravelAction, runTravelTime, t]);

  const cancelTravelTime = useCallback(() => {
    setPendingTravelAction(null);
    pendingTravelPoint.current = null;
  }, []);

  if (touchUi) {
    return (
      <>
        <RoutingConsentDialog
          open={pendingTravelAction !== null}
          onCancel={cancelTravelTime}
          onConfirm={confirmTravelTime}
        />
        {menu ? (
          <MapContextTouchSheet
            open={open}
            onOpenChange={setOpen}
            coordLabel={formatContextCoords(menu.lat, menu.lng)}
            hasExplorePlace={Boolean(onExplorePlace)}
            lineOfSightAvailable={lineOfSightAvailable}
            viewshedBusy={viewshedBusy}
            bufferPresets={bufferPresets}
            viewshedRadiiMeters={VIEWSHED_RADII_METERS}
            formatDistance={formatDistance}
            formatViewshedRadius={formatViewshedRadius}
            onCopyCoords={copyCoords}
            onExplorePlace={explorePlace}
            onExplainThisArea={explainThisArea}
            onCopyGeoJson={copyGeoJson}
            onCenterHere={centerHere}
            onZoomInHere={zoomInHere}
            onDirections={directionsHere}
            onBufferHere={bufferHere}
            onBufferCustomHere={bufferCustomHere}
            onTravelTimeHere={travelTimeHere}
            onTravelTimeCustomHere={travelTimeCustomHere}
            onViewshedHere={viewshedHere}
            onLineOfSightHere={lineOfSightHere}
            onOpenBufferProcessing={bufferCustomHere}
            onViewInGoogleMaps={viewInGoogleMaps}
            onViewInGoogleEarth={viewInGoogleEarth}
          />
        ) : null}
      </>
    );
  }

  return (
    <>
      <RoutingConsentDialog
        open={pendingTravelAction !== null}
        onCancel={cancelTravelTime}
        onConfirm={confirmTravelTime}
      />
      {/* Keyed by the right-click id so each new right-click remounts the menu
          with a fresh anchor at the cursor. The key is tied to `menu` (not
          `open`), so a normal close leaves the key stable and Radix can play
          its exit animation; only the next right-click forces the remount that
          repositions the popup. */}
      <DropdownMenu key={menu?.id ?? "init"} open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: "fixed",
              left: menu?.x ?? 0,
              top: menu?.y ?? 0,
              width: 0,
              height: 0,
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="bottom" className="w-64">
          <DropdownMenuItem
            onSelect={copyCoords}
            className="gap-2 font-mono text-xs"
            title={t("mapContextMenu.copyCoordinatesHint")}
          >
            <MapPin className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{menu ? formatContextCoords(menu.lat, menu.lng) : ""}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs text-muted-foreground">
            {t("mapContextMenu.quickActions")}
          </DropdownMenuLabel>
          {onExplorePlace ? (
            <DropdownMenuItem onSelect={explorePlace} className="gap-2">
              <BookOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
              {t("mapContextMenu.whatsHere")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={explainThisArea} className="gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" />
            {t("mapContextMenu.explainThisArea")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={copyGeoJson} className="gap-2">
            <Braces className="h-4 w-4 shrink-0 text-muted-foreground" />
            {t("mapContextMenu.copyGeoJson")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={centerHere} className="gap-2">
            <Crosshair className="h-4 w-4 shrink-0 text-muted-foreground" />
            {t("mapContextMenu.centerHere")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={zoomInHere} className="gap-2">
            <ZoomIn className="h-4 w-4 shrink-0 text-muted-foreground" />
            {t("mapContextMenu.zoomInHere")}
          </DropdownMenuItem>
          {lineOfSightAvailable ? (
            <>
              <DropdownMenuItem onSelect={() => directionsHere("destination")} className="gap-2">
                <Signpost className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("mapContextMenu.directionsToHere")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => directionsHere("origin")} className="gap-2">
                <Navigation2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("mapContextMenu.directionsFromHere")}
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" />
              {t("quickAnalysis.menu")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-60">
              {bufferPresets.map((preset) => (
                <DropdownMenuItem
                  key={`${preset.distance}-${preset.units}`}
                  onSelect={() => bufferHere(preset)}
                  className="gap-2"
                >
                  <Circle className="h-4 w-4 shrink-0 text-muted-foreground" />
                  {t("quickAnalysis.bufferHere", { distance: formatDistance(preset) })}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem onSelect={bufferCustomHere} className="gap-2">
                <Circle className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("quickAnalysis.bufferCustomHere")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => travelTimeHere("auto")} className="gap-2">
                <Route className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("quickAnalysis.driveTimeHere", { contours: QUICK_TRAVEL_CONTOURS_LABEL })}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => travelTimeHere("pedestrian")} className="gap-2">
                <Route className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("quickAnalysis.walkTimeHere", { contours: QUICK_TRAVEL_CONTOURS_LABEL })}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={travelTimeCustomHere} className="gap-2">
                <Route className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("quickAnalysis.travelTimeCustomHere")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {VIEWSHED_RADII_METERS.map((radiusMeters) => (
                <DropdownMenuItem
                  key={`viewshed-${radiusMeters}`}
                  onSelect={() => viewshedHere(radiusMeters)}
                  disabled={viewshedBusy}
                  className="gap-2"
                >
                  <Eye className="h-4 w-4 shrink-0 text-muted-foreground" />
                  {t("quickAnalysis.viewshedHere", {
                    radius: formatViewshedRadius(radiusMeters),
                  })}
                </DropdownMenuItem>
              ))}
              {/* Shared with the Line of Sight panel, which also edits the
                refraction coefficient and Earth radius. Kept open on toggle
                so the change is visible before picking a radius. */}
              <DropdownMenuCheckboxItem
                checked={viewshedCurvature}
                indicator="box"
                onCheckedChange={(checked) =>
                  updateTerrainVisibility({ curvature: checked === true })
                }
                onSelect={(event) => event.preventDefault()}
              >
                {t("quickAnalysis.viewshedCurvature")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={viewshedOutputRaster}
                indicator="box"
                onCheckedChange={(checked) =>
                  setQuickAnalysisViewshedOutputFormat(checked === true ? "raster" : "image")
                }
                onSelect={(event) => event.preventDefault()}
              >
                {t("quickAnalysis.viewshedOutputRaster")}
              </DropdownMenuCheckboxItem>
              {lineOfSightAvailable ? (
                <DropdownMenuItem onSelect={lineOfSightHere} className="gap-2">
                  <Spline className="h-4 w-4 shrink-0 text-muted-foreground" />
                  {t("quickAnalysis.lineOfSightHere")}
                </DropdownMenuItem>
              ) : null}
              {lineOfSightAvailable ? (
                <DropdownMenuItem onSelect={cogoHere} className="gap-2">
                  <Compass className="h-4 w-4 shrink-0 text-muted-foreground" />
                  {t("quickAnalysis.cogoHere")}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              {/* Escape hatch when the presets aren't what was wanted: loads
                the clicked point as a layer and opens the Vector tools dialog
                with it pre-selected and carried across tools (#3975). */}
              <DropdownMenuItem onSelect={bufferCustomHere} className="gap-2">
                <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" />
                {t("quickAnalysis.openInProcessing")}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={viewInGoogleMaps} className="gap-2">
            <MapIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
            {t("mapContextMenu.viewInGoogleMaps")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={viewInGoogleEarth} className="gap-2">
            <Earth className="h-4 w-4 shrink-0 text-muted-foreground" />
            {t("mapContextMenu.viewInGoogleEarth")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

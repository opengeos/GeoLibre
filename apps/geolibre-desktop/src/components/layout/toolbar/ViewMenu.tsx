import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import { hasSecondaryPaneOverrides, useAppStore } from "@geolibre/core";
import {
  ArrowLeft,
  ArrowRight,
  Box,
  Compass,
  Crosshair,
  Earth,
  Eye,
  Grid3x3,
  LayoutGrid,
  Link2,
  Lock,
  Map as MapOverviewIcon,
  MapIcon,
  Mountain,
  Palette,
  RotateCcw,
  Smartphone,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ParseKeys } from "i18next";
import {
  setTouchUiMode,
  TOUCH_UI_MODES,
  useDesktopSettingsStore,
} from "../../../hooks/useDesktopSettings";
import type { ViewportHistory } from "../../../hooks/useViewportHistory";
import { closeOverviewMapPanel } from "../../../lib/overview-map-control";
import { isMenuItemVisible, isMenuVisible } from "../../../lib/ui-profile";
import type { ToolbarChrome } from "./constants";
import { CVD_MODE_LABEL_KEYS, useCvdPreviewStore } from "../../../lib/cvd-preview-store";
import { CVD_MODES, isCvdMode } from "../../../lib/cvd-simulation";

/** Selectable map-grid presets offered in the Split View submenu. */
const SPLIT_VIEW_PRESETS: ReadonlyArray<{
  rows: number;
  cols: number;
  labelKey: ParseKeys;
}> = [
  { rows: 1, cols: 1, labelKey: "toolbar.item.splitViewSingle" },
  { rows: 1, cols: 2, labelKey: "toolbar.item.splitViewTwoColumns" },
  { rows: 2, cols: 1, labelKey: "toolbar.item.splitViewTwoRows" },
  { rows: 2, cols: 2, labelKey: "toolbar.item.splitViewGrid2x2" },
  { rows: 2, cols: 3, labelKey: "toolbar.item.splitViewGrid2x3" },
  { rows: 3, cols: 3, labelKey: "toolbar.item.splitViewGrid3x3" },
];

/** A snapshot of the active map's camera, read when the menu opens. */
export interface ViewMenuCamera {
  zoom: number;
  bearing: number;
  pitch: number;
  minZoom: number;
  maxZoom: number;
}

interface ViewMenuProps {
  chrome: ToolbarChrome;
  history: ViewportHistory;
  /**
   * Read the active map's current camera, called each time the menu opens so
   * the zoom/orientation items can disable themselves when already at their
   * limit. Returns null when no map is ready yet (items stay enabled).
   */
  getCamera: () => ViewMenuCamera | null;
  /** Animate the map back to north-up (bearing 0), leaving pitch untouched. */
  onResetNorth: () => void;
  /** Animate the map back to flat (pitch 0), leaving bearing untouched. */
  onResetPitch: () => void;
  /** Animate the map back to north-up and flat (bearing 0, pitch 0). */
  onResetPitchBearing: () => void;
  /** Open the dialog for typing an exact camera (center/zoom/pitch/bearing). */
  onSetView: () => void;
  /** Open the dialog that splits a layer into one small map per value. */
  onSmallMultiples: () => void;
  /** Open the current map view in Google Earth in the system browser. */
  onViewInGoogleEarth: () => void;
  /** Open the current map view in Google Maps in the system browser. */
  onViewInGoogleMaps: () => void;
  /** Animate the map in by one zoom level. */
  onZoomIn: () => void;
  /** Animate the map out by one zoom level. */
  onZoomOut: () => void;
}

/**
 * The View menu: step backward/forward through the map's viewport history (the
 * way a browser's back/forward buttons walk page history) and reset the
 * camera's rotation/tilt.
 */
export function ViewMenu({
  chrome,
  history,
  getCamera,
  onResetNorth,
  onResetPitch,
  onResetPitchBearing,
  onSetView,
  onSmallMultiples,
  onViewInGoogleEarth,
  onViewInGoogleMaps,
  onZoomIn,
  onZoomOut,
}: ViewMenuProps) {
  const { t } = useTranslation();
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const touchUiMode = useDesktopSettingsStore((s) => s.desktopSettings.layout.touchUiMode);
  const mapLayout = useAppStore((s) => s.mapLayout);
  const setMapGrid = useAppStore((s) => s.setMapGrid);
  const setSyncView = useAppStore((s) => s.setSyncView);
  const setSyncLayers = useAppStore((s) => s.setSyncLayers);
  const mirrorPrimaryLayersToAllPanes = useAppStore((s) => s.mirrorPrimaryLayersToAllPanes);
  const hasAnySecondaryOverrides = useAppStore((s) =>
    s.secondaryMapViews.some((pane) => hasSecondaryPaneOverrides(pane)),
  );
  const overviewMapVisible = useAppStore((s) => s.overviewMap.visible);
  const setOverviewMap = useAppStore((s) => s.setOverviewMap);
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const setPrimaryRenderer = useAppStore((s) => s.setPrimaryRenderer);
  const offscreenFeatureArrows = useAppStore((s) => s.preferences.map.offscreenFeatureArrows);
  const cvdMode = useCvdPreviewStore((s) => s.mode);
  const setCvdMode = useCvdPreviewStore((s) => s.setMode);
  // Camera snapshot taken when the menu opens. The dropdown blocks map
  // interaction while open, so a single read on open stays accurate for the
  // life of the menu and lets items grey out at their limit (#708, #710).
  const [camera, setCamera] = useState<ViewMenuCamera | null>(null);
  // Tolerances absorb the float drift left by easeTo so an item that just did
  // its job (e.g. bearing animated to ~0) reads as "already there".
  const atMinZoom = camera != null && camera.zoom <= camera.minZoom + 1e-3;
  const atMaxZoom = camera != null && camera.zoom >= camera.maxZoom - 1e-3;
  const bearingIsNorth = camera != null && Math.abs(camera.bearing) < 1e-2;
  const pitchIsFlat = camera != null && Math.abs(camera.pitch) < 1e-2;
  // TopToolbar keeps this menu mounted while the globe is primary even when a
  // profile hid the whole "view" menu, so that the escape hatch back to 2D
  // survives (#2217 review). Honour the admin's intent in that case by showing
  // nothing but the Rendering engine submenu, rather than the full menu the
  // profile asked to hide.
  const menuHiddenByProfile = !isMenuVisible(uiProfile, "view");
  const show = (id: string) => !menuHiddenByProfile && isMenuItemVisible(uiProfile, id);
  const showZoom = show("view.zoomIn") || show("view.zoomOut");
  const showNavigation = show("view.previousView") || show("view.nextView");
  const showResetPitch = show("view.resetPitch");
  const showResetBearing = show("view.resetNorth");
  const showResetPitchBearing = show("view.resetPitchBearing");
  const showReset = showResetPitch || showResetBearing || showResetPitchBearing;
  // The submenu is a dead end when every item it would show is already at its
  // baseline, so disable the trigger then rather than open it to all-greyed
  // items (#720 review). A hidden item can't block, so it counts as "disabled".
  const allResetDisabled =
    (!showResetPitch || pitchIsFlat) &&
    (!showResetBearing || bearingIsNorth) &&
    (!showResetPitchBearing || (bearingIsNorth && pitchIsFlat));
  const showSetView = show("view.setView");
  const showSplitView = show("view.splitView");
  const showOverviewMap = !menuHiddenByProfile && isMenuItemVisible(uiProfile, "controls.minimap");
  // A CSS filter on the map canvases, so it works on every renderer.
  const showColorVision = show("view.colorVision");
  const showOffscreenArrows = show("view.offscreenFeatureArrows");
  // Always offered while the globe owns the primary map, whatever the UI
  // profile says: this submenu is the only way back to the 2D map, and hiding
  // it there would strand a user on a renderer whose tools are all disabled.
  // eslint-disable-next-line local/no-renderer-kind-checks -- the renderer picker's way back to MapLibre
  const showRenderingEngine = show("view.renderingEngine") || primaryRenderer !== "maplibre";
  // Keep Touch interface reachable whenever the user forced Desktop mode so a
  // phone/tablet user who switched to desktop layout always has a way back.
  const showTouchUi = show("view.touchUi") || touchUiMode === "desktop";
  // Zoom, viewport history, orientation, Set View, and the Google Maps/Earth
  // hand-offs read or animate the camera — which every engine has. They were
  // greyed out on the globe only because there was no engine behind the ref to
  // answer them (#2217); `CesiumEngine` answers all of them now, so the gate is
  // gone (#2260). Items that need a capability the engine lacks say so through
  // `capabilities` instead of naming the renderer.
  const showGoogleMaps = show("view.googleMaps");
  const showGoogleEarth = show("view.googleEarth");
  const showExternal = showGoogleMaps || showGoogleEarth;
  const paneCount = mapLayout.rows * mapLayout.cols;
  const gridKey = `${mapLayout.rows}x${mapLayout.cols}`;
  // A custom profile could hide every item; render nothing rather than a menu
  // whose dropdown is an empty shell. (TopToolbar's isMenuVisible guard normally
  // hides the menu first, but don't rely on that invariant here.)
  if (
    !showZoom &&
    !showNavigation &&
    !showReset &&
    !showSetView &&
    !showSplitView &&
    !showOverviewMap &&
    !showColorVision &&
    !showOffscreenArrows &&
    !showRenderingEngine &&
    !showTouchUi &&
    !showExternal
  )
    return null;

  return (
    <DropdownMenu
      onOpenChange={(open: boolean) => {
        if (open) setCamera(getCamera());
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          className={chrome.buttonClass}
          variant="ghost"
          size={chrome.buttonSize}
          aria-label={t("toolbar.menu.view")}
        >
          <Eye className={chrome.iconClassName} />
          {chrome.renderLabel(t("toolbar.menu.view"))}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuLabel>{t("toolbar.menu.view")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {show("view.zoomIn") && (
          <DropdownMenuItem disabled={atMaxZoom} onSelect={onZoomIn}>
            <ZoomIn className="me-2 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("toolbar.item.zoomIn")}</span>
          </DropdownMenuItem>
        )}
        {show("view.zoomOut") && (
          <DropdownMenuItem disabled={atMinZoom} onSelect={onZoomOut}>
            <ZoomOut className="me-2 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("toolbar.item.zoomOut")}</span>
          </DropdownMenuItem>
        )}
        {showZoom && showNavigation && <DropdownMenuSeparator />}
        {show("view.previousView") && (
          <DropdownMenuItem disabled={!history.canGoBack} onSelect={history.goBack}>
            <ArrowLeft className="me-2 h-3.5 w-3.5 shrink-0 rtl:rotate-180" />
            <span className="whitespace-nowrap">{t("toolbar.item.previousView")}</span>
          </DropdownMenuItem>
        )}
        {show("view.nextView") && (
          <DropdownMenuItem disabled={!history.canGoForward} onSelect={history.goForward}>
            <ArrowRight className="me-2 h-3.5 w-3.5 shrink-0 rtl:rotate-180" />
            <span className="whitespace-nowrap">{t("toolbar.item.nextView")}</span>
          </DropdownMenuItem>
        )}
        {(showZoom || showNavigation) && showReset && <DropdownMenuSeparator />}
        {showReset && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger
              disabled={allResetDisabled}
              className="data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">{t("toolbar.item.resetOrientation")}</span>
            </DropdownMenuSubTrigger>
            {/* The wider floor goes through `style`, not a `min-w-*` class:
                DropdownMenuSubContent sets minWidth inline so it can yield to the
                available-width cap on a narrow screen, and an inline declaration
                beats any class. Passing it here folds 12rem into that same cap. */}
            <DropdownMenuSubContent style={{ minWidth: "12rem" }}>
              {showResetPitch && (
                <DropdownMenuItem disabled={pitchIsFlat} onSelect={onResetPitch}>
                  <Mountain className="me-2 h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">{t("toolbar.item.resetPitch")}</span>
                </DropdownMenuItem>
              )}
              {showResetBearing && (
                <DropdownMenuItem disabled={bearingIsNorth} onSelect={onResetNorth}>
                  <Compass className="me-2 h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">{t("toolbar.item.resetBearing")}</span>
                </DropdownMenuItem>
              )}
              {showResetPitchBearing && (
                <DropdownMenuItem
                  disabled={bearingIsNorth && pitchIsFlat}
                  onSelect={onResetPitchBearing}
                >
                  <RotateCcw className="me-2 h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">{t("toolbar.item.resetPitchBearing")}</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {(showZoom || showNavigation || showReset) && showSetView && <DropdownMenuSeparator />}
        {showSetView && (
          <DropdownMenuItem onSelect={onSetView}>
            <Crosshair className="me-2 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("toolbar.item.setView")}</span>
          </DropdownMenuItem>
        )}
        {(showZoom || showNavigation || showReset || showSetView) && showSplitView && (
          <DropdownMenuSeparator />
        )}
        {showSplitView && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">{t("toolbar.item.splitView")}</span>
            </DropdownMenuSubTrigger>
            {/* No `minWidth` override: these labels ("2 × 2", "Single map") are
                short, and a 12rem floor left most of the submenu empty. The
                shared 8rem floor plus the content's own width is enough, and it
                still yields to the available-width cap on a narrow screen. */}
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={gridKey}
                onValueChange={(value: string) => {
                  const [rows, cols] = value.split("x").map(Number);
                  setMapGrid(rows, cols);
                }}
              >
                {SPLIT_VIEW_PRESETS.map((preset) => (
                  <DropdownMenuRadioItem
                    key={`${preset.rows}x${preset.cols}`}
                    value={`${preset.rows}x${preset.cols}`}
                  >
                    <span className="whitespace-nowrap">{t(preset.labelKey)}</span>
                  </DropdownMenuRadioItem>
                ))}
                {/* A grid loaded from a hand-edited project file (e.g. 4x4) may
                    not match any preset; surface it so the radio group still
                    shows the active layout as selected rather than blank. */}
                {!SPLIT_VIEW_PRESETS.some(
                  (preset) => `${preset.rows}x${preset.cols}` === gridKey,
                ) && (
                  <DropdownMenuRadioItem value={gridKey}>
                    <span className="whitespace-nowrap">
                      {`${mapLayout.rows} × ${mapLayout.cols}`}
                    </span>
                  </DropdownMenuRadioItem>
                )}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onSmallMultiples}>
                <Grid3x3 className="me-2 h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">{t("toolbar.item.smallMultiples")}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                checked={mapLayout.syncView}
                disabled={paneCount <= 1}
                onCheckedChange={(checked: boolean) => setSyncView(Boolean(checked))}
                // Radix closes the menu on item select by default; keep it open
                // so toggling sync doesn't dismiss the submenu mid-comparison.
                onSelect={(event: Event) => event.preventDefault()}
              >
                <Link2 className="me-2 h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">{t("toolbar.item.splitViewSync")}</span>
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={Boolean(mapLayout.syncLayers)}
                disabled={paneCount <= 1}
                onCheckedChange={(checked: boolean) => setSyncLayers(Boolean(checked))}
                onSelect={(event: Event) => event.preventDefault()}
              >
                <Lock className="me-2 h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">{t("toolbar.item.splitViewSyncLayers")}</span>
              </DropdownMenuCheckboxItem>
              <DropdownMenuItem
                disabled={
                  paneCount <= 1 || Boolean(mapLayout.syncLayers) || !hasAnySecondaryOverrides
                }
                onSelect={() => mirrorPrimaryLayersToAllPanes()}
              >
                <RotateCcw className="me-2 h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">{t("toolbar.item.splitViewMirrorLayers")}</span>
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {showOverviewMap && (
          <DropdownMenuCheckboxItem
            checked={overviewMapVisible}
            onCheckedChange={(checked: boolean) => {
              if (checked) setOverviewMap({ visible: true, collapsed: false });
              // Closing resets overview options to match docs/plugin-api.md;
              // use the overview's Collapse button to hide it while keeping settings.
              else closeOverviewMapPanel(true);
            }}
          >
            <MapOverviewIcon className="me-2 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("toolbar.item.overviewMap")}</span>
          </DropdownMenuCheckboxItem>
        )}
        {(showZoom ||
          showNavigation ||
          showReset ||
          showSetView ||
          showSplitView ||
          showOverviewMap) &&
          showColorVision && <DropdownMenuSeparator />}
        {showColorVision && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Palette className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">{t("toolbar.item.colorVisionPreview")}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={cvdMode ?? "off"}
                onValueChange={(value: string) => setCvdMode(isCvdMode(value) ? value : null)}
              >
                <DropdownMenuRadioItem value="off">
                  <span className="whitespace-nowrap">{t("toolbar.item.cvdOff")}</span>
                </DropdownMenuRadioItem>
                {CVD_MODES.map((mode) => (
                  <DropdownMenuRadioItem key={mode} value={mode}>
                    <span className="whitespace-nowrap">{t(CVD_MODE_LABEL_KEYS[mode])}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {showOffscreenArrows && (
          <DropdownMenuCheckboxItem
            checked={offscreenFeatureArrows}
            onCheckedChange={(checked: boolean) => {
              const { preferences, setPreferences } = useAppStore.getState();
              setPreferences({
                ...preferences,
                map: { ...preferences.map, offscreenFeatureArrows: Boolean(checked) },
              });
            }}
          >
            <span className="whitespace-nowrap">{t("toolbar.item.offscreenFeatureArrows")}</span>
          </DropdownMenuCheckboxItem>
        )}
        {(showZoom ||
          showNavigation ||
          showReset ||
          showSetView ||
          showSplitView ||
          showOverviewMap ||
          showColorVision ||
          showOffscreenArrows) &&
          showRenderingEngine && <DropdownMenuSeparator />}
        {showRenderingEngine && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Box className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">{t("toolbar.item.renderingEngine")}</span>
            </DropdownMenuSubTrigger>
            {/* No `minWidth` override — see the Split View submenu above. Two
                one-word engine names sized to a 12rem floor read as a mostly
                empty box. */}
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={primaryRenderer}
                onValueChange={(value: string) =>
                  setPrimaryRenderer(
                    value === "cesium" || value === "mapbox" || value === "arcgis"
                      ? value
                      : "maplibre",
                  )
                }
              >
                <DropdownMenuRadioItem value="maplibre">
                  <span className="whitespace-nowrap">{t("toolbar.item.rendererMapLibre")}</span>
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="mapbox">
                  <span className="whitespace-nowrap">{t("toolbar.item.rendererMapbox")}</span>
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="arcgis">
                  <span className="whitespace-nowrap">{t("toolbar.item.rendererArcgis")}</span>
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="cesium">
                  <span className="whitespace-nowrap">{t("toolbar.item.rendererCesium")}</span>
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {(showZoom ||
          showNavigation ||
          showReset ||
          showSetView ||
          showSplitView ||
          showColorVision ||
          showRenderingEngine) &&
          showTouchUi && <DropdownMenuSeparator />}
        {showTouchUi && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Smartphone className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">{t("settings.layout.touchUi")}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={touchUiMode}
                onValueChange={(value: string) => {
                  if (value === "auto" || value === "touch" || value === "desktop") {
                    setTouchUiMode(value);
                  }
                }}
              >
                {TOUCH_UI_MODES.map((mode) => (
                  <DropdownMenuRadioItem key={mode} value={mode}>
                    <span className="whitespace-nowrap">
                      {t(`settings.layout.touchUiMode.${mode}`)}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {(showZoom ||
          showNavigation ||
          showReset ||
          showSetView ||
          showSplitView ||
          showColorVision ||
          showRenderingEngine ||
          showTouchUi) &&
          showExternal && <DropdownMenuSeparator />}
        {showGoogleMaps && (
          <DropdownMenuItem onSelect={onViewInGoogleMaps}>
            <MapIcon className="me-2 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("toolbar.item.viewInGoogleMaps")}</span>
          </DropdownMenuItem>
        )}
        {showGoogleEarth && (
          <DropdownMenuItem onSelect={onViewInGoogleEarth}>
            <Earth className="me-2 h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("toolbar.item.viewInGoogleEarth")}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

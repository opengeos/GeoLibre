import { builtInPluginMetadata } from "@geolibre/plugins/builtin-plugin-metadata";
import {
  CLOUDS_PLUGIN_ID,
  COMPONENTS_PLUGIN_ID,
  EFFECTS_PLUGIN_ID,
  LAYER_CONTROL_PLUGIN_ID,
  DIRECTIONS_PLUGIN_ID,
  GRATICULE_PLUGIN_ID,
  PRECIPITATION_PLUGIN_ID,
  REVERSE_GEOCODE_PLUGIN_ID,
  ROUTE_ANIMATION_PLUGIN_ID,
  SUN_PLUGIN_ID,
  FLIGHT_SIMULATOR_PLUGIN_ID,
} from "@geolibre/plugins/plugin-ids";
import { useAppStore } from "@geolibre/core";
import { rendererCapabilities, TERRAIN_SETTINGS_EVENT } from "@geolibre/map";
import {
  DEFAULT_EFFECTS_SETTINGS,
  HALO_EXTENT_MAX,
  HALO_EXTENT_MIN,
  HALO_OPACITY_MAX,
  HALO_OPACITY_MIN,
} from "@geolibre/plugins/effects-settings";
import {
  type EffectsSettings,
  type WeatherAnimationState,
  type WeatherLayerController,
} from "@geolibre/plugins";
import { cloudsAnimation, precipitationAnimation } from "@geolibre/plugins/weather-animation";

import { isPluginEngineSupported } from "@geolibre/plugins/runtime";

import {
  Button,
  ColorField,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Slider,
} from "@geolibre/ui";
import { Clapperboard, ClipboardList, LocateFixed, SlidersHorizontal, Video } from "lucide-react";
import { type MouseEvent as ReactMouseEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ToolbarPanels } from "../../../hooks/useToolbarPanels";
import { useDeploymentPolicy } from "../../../hooks/useDeploymentPolicy";
import { useDesktopSettingsStore } from "../../../hooks/useDesktopSettings";
import { isBuiltInPluginDisabled } from "../../../lib/plugin-policy";
import { isMaptoolkitBasemapActive } from "../../../lib/maptoolkit-basemap";
import { useNavigationTool } from "../../../lib/navigation/store";
import { isMenuItemVisible } from "../../../lib/ui-profile";
import {
  LOGO_CONTROL_IDS,
  MAP_CONTROL_ITEMS,
  type ToolbarChrome,
  type ToolbarMapControl,
} from "./constants";
import { useMapCapabilities } from "../../../hooks/useMapCapabilities";
import { ImageControlDialog } from "./ImageControlDialog";
import { PluginMenuContributions } from "./PluginMenuContributions";

/**
 * Controls-menu entries that write to the project rather than only changing
 * what the map shows, so the read-only viewer preset hides them. The rest of
 * the menu — on-map controls, panels, Record Tour, Record Video — is part of
 * the viewer chrome and stays.
 */
const AUTHORING_CONTROL_ITEMS = ["controls.fieldCollection", "controls.gpsTracking"];

interface ControlsMenuProps {
  chrome: ToolbarChrome;
  /** The read-only viewer preset; hides {@link AUTHORING_CONTROL_ITEMS}. */
  viewer?: boolean;
  controlsVisible: Record<ToolbarMapControl, boolean>;
  panels: ToolbarPanels;
  effectsActive: boolean;
  layerControlActive: boolean;
  directionsActive: boolean;
  reverseGeocodeActive: boolean;
  graticuleActive: boolean;
  cloudsActive: boolean;
  precipitationActive: boolean;
  onToggleMapControl: (control: ToolbarMapControl) => void;
  onToggleLayerControl: () => void;
  onToggleEffects: () => void;
  getEffectsSettings: () => EffectsSettings;
  onPreviewEffectsSettings: (next: Partial<EffectsSettings>) => void;
  onCommitEffectsSettings: () => void;
  onToggleDirections: () => void;
  onToggleReverseGeocode: () => void;
  onToggleGraticule: () => void;
  onTogglePointerElevation: () => void;
  onToggleClouds: () => void;
  onTogglePrecipitation: () => void;
  onOpenFieldCollection: () => void;
  onOpenGpsTracking: () => void;
  onOpenRecordTour: () => void;
  onOpenRecordVideo: () => void;
}

/**
 * A disabled menu item ignores the pointer by default, which also hides its
 * `title` explaining why; keep pointer events so the reason shows on hover.
 * Radix still refuses to select a disabled item.
 */
const REASON_ON_HOVER = "data-[disabled]:pointer-events-auto";

/** The Controls menu: built-in map controls, atmosphere/routing toggles, and panels. */
export function ControlsMenu({
  chrome,
  viewer = false,
  controlsVisible,
  panels,
  effectsActive,
  layerControlActive,
  directionsActive,
  reverseGeocodeActive,
  graticuleActive,
  cloudsActive,
  precipitationActive,
  onToggleMapControl,
  onToggleLayerControl,
  onToggleEffects,
  getEffectsSettings,
  onPreviewEffectsSettings,
  onCommitEffectsSettings,
  onToggleDirections,
  onToggleReverseGeocode,
  onToggleGraticule,
  onTogglePointerElevation,
  onToggleClouds,
  onTogglePrecipitation,
  onOpenFieldCollection,
  onOpenGpsTracking,
  onOpenRecordTour,
  onOpenRecordVideo,
}: ControlsMenuProps) {
  const { t } = useTranslation();
  const capabilities = useMapCapabilities();
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const directionsSupported = isPluginEngineSupported(
    builtInPluginMetadata(DIRECTIONS_PLUGIN_ID),
    primaryRenderer,
  );
  const reverseGeocodeSupported = isPluginEngineSupported(
    builtInPluginMetadata(REVERSE_GEOCODE_PLUGIN_ID),
    primaryRenderer,
  );
  const directionsDisabled = !directionsSupported && !directionsActive;
  // Navigation draws MapLibre style layers, so it needs a MapLibre primary map.
  const navigationSupported = rendererCapabilities(primaryRenderer).nativeMapInstance;
  // A plugin the live renderer does not support cannot activate, so its entry
  // is greyed with the reason rather than toggling nothing (or opening a panel
  // that stays empty). One already on stays reachable so it can be turned off.
  const unsupported = (plugin: Parameters<typeof isPluginEngineSupported>[0], active: boolean) =>
    !isPluginEngineSupported(plugin, primaryRenderer) && !active;
  const layerControlDisabled = unsupported(
    builtInPluginMetadata(LAYER_CONTROL_PLUGIN_ID),
    layerControlActive,
  );
  const sunDisabled = unsupported(builtInPluginMetadata(SUN_PLUGIN_ID), panels.sun.visible);
  const routeAnimationDisabled = unsupported(
    builtInPluginMetadata(ROUTE_ANIMATION_PLUGIN_ID),
    panels.routeAnimation.visible,
  );
  const flightSimulatorDisabled = unsupported(
    builtInPluginMetadata(FLIGHT_SIMULATOR_PLUGIN_ID),
    panels.flightSimulator.visible,
  );
  const graticuleDisabled = unsupported(
    builtInPluginMetadata(GRATICULE_PLUGIN_ID),
    graticuleActive,
  );
  // The measure control draws its sketch through the MapLibre/Mapbox style
  // API, which the ArcGIS view has no equivalent of.
  const measureDisabled = !capabilities.measureTool && !panels.measure.visible;
  const effectsSupported = isPluginEngineSupported(
    builtInPluginMetadata(EFFECTS_PLUGIN_ID),
    primaryRenderer,
  );
  const reverseGeocodeDisabled = !reverseGeocodeSupported && !reverseGeocodeActive;
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const deploymentPolicy = useDeploymentPolicy();
  const cloudsEnabled = !isBuiltInPluginDisabled(CLOUDS_PLUGIN_ID, deploymentPolicy);
  const precipitationEnabled = !isBuiltInPluginDisabled(PRECIPITATION_PLUGIN_ID, deploymentPolicy);
  const isDisabledControlItem = (id: string): boolean => {
    switch (id) {
      case "controls.layerControl":
        return isBuiltInPluginDisabled(LAYER_CONTROL_PLUGIN_ID, deploymentPolicy);
      case "controls.atmosphereEffects":
        return isBuiltInPluginDisabled(EFFECTS_PLUGIN_ID, deploymentPolicy);
      case "controls.clouds":
        return !cloudsEnabled && !precipitationEnabled;
      case "controls.sun":
        return isBuiltInPluginDisabled(SUN_PLUGIN_ID, deploymentPolicy);
      case "controls.routeAnimation":
        return isBuiltInPluginDisabled(ROUTE_ANIMATION_PLUGIN_ID, deploymentPolicy);
      case "controls.flightSimulator":
        return isBuiltInPluginDisabled(FLIGHT_SIMULATOR_PLUGIN_ID, deploymentPolicy);
      case "controls.graticule":
        return isBuiltInPluginDisabled(GRATICULE_PLUGIN_ID, deploymentPolicy);
      case "controls.directions":
        return isBuiltInPluginDisabled(DIRECTIONS_PLUGIN_ID, deploymentPolicy);
      case "controls.reverseGeocode":
        return isBuiltInPluginDisabled(REVERSE_GEOCODE_PLUGIN_ID, deploymentPolicy);
      case "controls.search":
      case "controls.spinGlobe":
      case "controls.colorbar":
      case "controls.html":
      case "controls.image":
      case "controls.measure":
      case "controls.bookmark":
      case "controls.viewState":
        return isBuiltInPluginDisabled(COMPONENTS_PLUGIN_ID, deploymentPolicy);
      default:
        return false;
    }
  };
  const show = (id: string) =>
    isDisabledControlItem(id) || (viewer && AUTHORING_CONTROL_ITEMS.includes(id))
      ? false
      : isMenuItemVisible(uiProfile, id);
  // Atmospheric effects only render on the globe (the engine idles in Mercator),
  // so the submenu is disabled while the map is in a flat projection (#783). The
  // globe control syncs this preference on every engine that has one — MapLibre
  // through "projectiontransition", Mapbox and ArcGIS through their own toggles
  // — so the menu reacts the moment the user switches projections. Cesium has no
  // flat mode the preference maps onto (`flatProjection`), it is a globe
  // whatever the preference says, and its effects branch drives the native sky
  // box and atmosphere (#2287). Gating on "not a MapLibre map" instead left the
  // submenu enabled on Mapbox in Mercator, where the effects draw nothing
  // (#2475).
  const globeProjection = useAppStore((s) => s.preferences.map.projection === "globe");
  const globeActive = globeProjection || !capabilities.flatProjection;
  const restrictBounds = useAppStore((s) => s.preferences.map.restrictBounds);
  const setPreferences = useAppStore((s) => s.setPreferences);
  // Ground elevation under the pointer in the status bar (#1813). Off by
  // default: without 3D terrain the lookup goes to a public elevation service,
  // so it stays an explicit opt-in rather than something hovering triggers.
  const pointerElevationActive = useAppStore((s) => s.preferences.map.showPointerElevation);
  // The globe cannot spin while the map bounds are locked, so enabling spin
  // while they are locked opens a dialog that unlocks the bounds first (#723).
  const [spinGlobeNoticeOpen, setSpinGlobeNoticeOpen] = useState(false);
  const handleSpinGlobe = () => {
    if (!panels.spinGlobe.visible && restrictBounds) {
      setSpinGlobeNoticeOpen(true);
      return;
    }
    panels.spinGlobe.toggle();
  };
  const confirmSpinGlobe = () => {
    setSpinGlobeNoticeOpen(false);
    // Unlock the bounds so the globe can actually spin, then start spinning.
    // Read live state at click time so a concurrent change isn't clobbered.
    const { preferences } = useAppStore.getState();
    if (preferences.map.restrictBounds) {
      setPreferences({
        ...preferences,
        map: { ...preferences.map, restrictBounds: false },
      });
    }
    if (!panels.spinGlobe.visible) panels.spinGlobe.toggle();
  };
  // Whether the first group (built-in controls + atmosphere/routing toggles) has
  // any visible item, so the separator below it isn't left orphaned.
  const anyTopControls =
    show("controls.layerControl") ||
    MAP_CONTROL_ITEMS.some((control) => show(`controls.mapControl.${control.id}`)) ||
    show("controls.atmosphereEffects") ||
    show("controls.clouds") ||
    show("controls.spinGlobe") ||
    show("controls.graticule") ||
    show("controls.pointerElevation") ||
    show("controls.sun") ||
    show("controls.routeAnimation") ||
    show("controls.flightSimulator") ||
    show("controls.directions") ||
    show("controls.navigation") ||
    show("controls.reverseGeocode");
  // Whether the middle group (panels) has any visible item. The separator that
  // precedes the Field Collection / Record Tour group is gated on this so it
  // never renders as a leading or doubled separator when the group above it is
  // empty (e.g. a custom profile that hides every panel).
  const anyMiddleControls =
    show("controls.search") ||
    show("controls.colorbar") ||
    show("controls.legend") ||
    show("controls.html") ||
    show("controls.image") ||
    show("controls.measure") ||
    show("controls.bookmark") ||
    show("controls.minimap") ||
    show("controls.viewState");

  return (
    <>
      <ImageControlDialog panel={panels.image} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            className={chrome.buttonClass}
            variant="ghost"
            size={chrome.buttonSize}
            aria-label={t("toolbar.menu.controls")}
          >
            <SlidersHorizontal className={chrome.iconClassName} />
            {chrome.renderLabel(t("toolbar.menu.controls"))}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>{t("toolbar.item.mapControls")}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {show("controls.layerControl") && (
            <DropdownMenuItem
              disabled={layerControlDisabled}
              className={REASON_ON_HOVER}
              title={layerControlDisabled ? t("renderer.pluginUnsupported") : undefined}
              onClick={onToggleLayerControl}
            >
              {t("toolbar.plugin.maplibre-layer-control")}
              {layerControlActive ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {MAP_CONTROL_ITEMS.filter(
            (control) =>
              !LOGO_CONTROL_IDS.has(control.id) && show(`controls.mapControl.${control.id}`),
          ).map((control) => (
            <DropdownMenuItem key={control.id} onClick={() => onToggleMapControl(control.id)}>
              {t(control.labelKey)}
              {controlsVisible[control.id] ? " ✓" : ""}
            </DropdownMenuItem>
          ))}
          {show("controls.mapControl.terrain") && (
            <DropdownMenuItem
              onClick={() => window.dispatchEvent(new CustomEvent(TERRAIN_SETTINGS_EVENT))}
            >
              {t("terrainSettings.title")}
            </DropdownMenuItem>
          )}
          {(show("controls.mapControl.logo") || show("controls.mapControl.maptoolkit-logo")) && (
            <LogosSubmenu
              controlsVisible={controlsVisible}
              onToggleMapControl={onToggleMapControl}
              show={show}
            />
          )}
          {show("controls.atmosphereEffects") && (
            <AtmosphereEffectsSubmenu
              active={effectsActive}
              disabled={!globeActive || (!effectsSupported && !effectsActive)}
              disabledReason={
                effectsSupported
                  ? t("toolbar.atmosphere.globeOnly")
                  : t("renderer.pluginUnsupported")
              }
              onToggle={onToggleEffects}
              getSettings={getEffectsSettings}
              onPreview={onPreviewEffectsSettings}
              onCommit={onCommitEffectsSettings}
            />
          )}
          {show("controls.clouds") && (
            <WeatherSubmenu
              showClouds={cloudsEnabled}
              cloudsActive={cloudsActive}
              onToggleClouds={onToggleClouds}
              showPrecipitation={precipitationEnabled}
              precipitationActive={precipitationActive}
              onTogglePrecipitation={onTogglePrecipitation}
            />
          )}
          {show("controls.sun") && (
            <DropdownMenuItem
              disabled={sunDisabled}
              className={REASON_ON_HOVER}
              title={sunDisabled ? t("renderer.pluginUnsupported") : t("toolbar.item.sunTooltip")}
              onSelect={panels.sun.toggle}
            >
              {t("toolbar.item.sun")}
              {panels.sun.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.routeAnimation") && (
            <DropdownMenuItem
              disabled={routeAnimationDisabled}
              className={REASON_ON_HOVER}
              title={
                routeAnimationDisabled
                  ? t("renderer.pluginUnsupported")
                  : t("toolbar.item.routeAnimationTooltip")
              }
              onSelect={panels.routeAnimation.toggle}
            >
              {t("toolbar.item.routeAnimation")}
              {panels.routeAnimation.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.flightSimulator") && (
            <DropdownMenuItem
              disabled={flightSimulatorDisabled}
              className={REASON_ON_HOVER}
              title={
                flightSimulatorDisabled
                  ? t("renderer.pluginUnsupported")
                  : t("toolbar.item.flightSimulatorTooltip")
              }
              onSelect={panels.flightSimulator.toggle}
            >
              {t("toolbar.item.flightSimulator")}
              {panels.flightSimulator.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.spinGlobe") && (
            <DropdownMenuItem onSelect={handleSpinGlobe}>
              {t("toolbar.item.spinGlobe")}
              {panels.spinGlobe.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.graticule") && (
            <DropdownMenuItem
              disabled={graticuleDisabled}
              className={REASON_ON_HOVER}
              title={graticuleDisabled ? t("renderer.pluginUnsupported") : undefined}
              onClick={onToggleGraticule}
            >
              {t("toolbar.item.graticule")}
              {graticuleActive ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.pointerElevation") && (
            <DropdownMenuItem
              onClick={onTogglePointerElevation}
              title={t("toolbar.item.pointerElevationHint")}
            >
              {t("toolbar.item.pointerElevation")}
              {pointerElevationActive ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.directions") && (
            <DropdownMenuItem
              disabled={directionsDisabled}
              className={REASON_ON_HOVER}
              title={
                directionsDisabled
                  ? t("renderer.pluginUnsupported")
                  : t("toolbar.item.directionsTooltip")
              }
              onClick={onToggleDirections}
            >
              {t("toolbar.item.directions")}
              {directionsActive ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.navigation") && (
            <DropdownMenuItem
              disabled={!navigationSupported}
              className={REASON_ON_HOVER}
              title={
                navigationSupported
                  ? t("toolbar.item.navigationTooltip")
                  : t("renderer.pluginUnsupported")
              }
              onClick={() => useNavigationTool.getState().openNavigation()}
            >
              {t("toolbar.item.navigation")}
            </DropdownMenuItem>
          )}
          {show("controls.reverseGeocode") && (
            <DropdownMenuItem
              disabled={reverseGeocodeDisabled}
              className={REASON_ON_HOVER}
              title={
                reverseGeocodeDisabled
                  ? t("renderer.pluginUnsupported")
                  : t("toolbar.item.reverseGeocodeTooltip")
              }
              onClick={onToggleReverseGeocode}
            >
              {t("toolbar.item.reverseGeocode")}
              {reverseGeocodeActive ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {anyTopControls && <DropdownMenuSeparator />}
          {show("controls.search") && (
            <DropdownMenuItem onSelect={panels.searchPlaces.toggle}>
              {t("toolbar.item.search")}
              {panels.searchPlaces.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.colorbar") && (
            <DropdownMenuItem onSelect={panels.colorbar.toggle}>
              {t("toolbar.item.colorbar")}
              {panels.colorbar.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.legend") && (
            <DropdownMenuItem onSelect={panels.legend.toggle}>
              {t("toolbar.item.legend")}
              {panels.legend.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.html") && (
            <DropdownMenuItem onSelect={panels.html.toggle}>
              {t("toolbar.item.html")}
              {panels.html.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.image") && (
            <DropdownMenuItem onSelect={panels.image.toggle}>
              {t("toolbar.item.image")}
              {panels.image.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.measure") && (
            <DropdownMenuItem
              disabled={measureDisabled}
              className={REASON_ON_HOVER}
              title={measureDisabled ? t("renderer.pluginUnsupported") : undefined}
              onSelect={panels.measure.toggle}
            >
              {t("toolbar.item.measure")}
              {panels.measure.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.bookmark") && (
            <DropdownMenuItem onSelect={panels.bookmark.toggle}>
              {t("toolbar.item.bookmark")}
              {panels.bookmark.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.minimap") && (
            <DropdownMenuItem onSelect={panels.minimap.toggle}>
              {t("toolbar.item.minimap")}
              {panels.minimap.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {show("controls.viewState") && (
            <DropdownMenuItem onSelect={panels.viewState.toggle}>
              {t("toolbar.item.viewState")}
              {panels.viewState.visible ? " ✓" : ""}
            </DropdownMenuItem>
          )}
          {anyMiddleControls &&
            (show("controls.fieldCollection") ||
              show("controls.gpsTracking") ||
              show("controls.recordTour") ||
              show("controls.recordVideo")) && <DropdownMenuSeparator />}
          {show("controls.fieldCollection") && (
            <DropdownMenuItem onSelect={onOpenFieldCollection}>
              <ClipboardList className="me-2 h-3.5 w-3.5" />
              {t("toolbar.item.fieldCollection")}
            </DropdownMenuItem>
          )}
          {show("controls.gpsTracking") && (
            <DropdownMenuItem onSelect={onOpenGpsTracking}>
              <LocateFixed className="me-2 h-3.5 w-3.5" />
              {t("toolbar.item.gpsTracking")}
            </DropdownMenuItem>
          )}
          {show("controls.recordTour") && (
            <DropdownMenuItem onSelect={onOpenRecordTour}>
              <Video className="me-2 h-3.5 w-3.5" />
              {t("toolbar.item.recordTour")}
            </DropdownMenuItem>
          )}
          {show("controls.recordVideo") && (
            <DropdownMenuItem onSelect={onOpenRecordVideo}>
              <Clapperboard className="me-2 h-3.5 w-3.5" />
              {t("toolbar.item.recordVideo")}
            </DropdownMenuItem>
          )}
          {/* Plugins are authoring chrome, hidden from the read-only viewer
              like plugin-registered toolbar menus. */}
          {!viewer && <PluginMenuContributions target="controls" />}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={spinGlobeNoticeOpen}
        onOpenChange={(open: boolean) => {
          // Opened programmatically (no trigger), so onOpenChange only fires to
          // close it (Escape/overlay) — treat that as cancel.
          if (!open) setSpinGlobeNoticeOpen(false);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("toolbar.item.spinGlobeBoundsTitle")}</DialogTitle>
            <DialogDescription>{t("toolbar.item.spinGlobeBoundsDesc")}</DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            <p className="text-muted-foreground">{t("toolbar.item.spinGlobeBoundsHint")}</p>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setSpinGlobeNoticeOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button onClick={confirmSpinGlobe}>{t("toolbar.item.spinGlobeBoundsUnlock")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

interface LogosSubmenuProps {
  controlsVisible: Record<ToolbarMapControl, boolean>;
  onToggleMapControl: (control: ToolbarMapControl) => void;
  show: (id: string) => boolean;
}

/**
 * The Logos submenu: groups the on-map logo controls (the MapLibre logo and the
 * Maptoolkit logo). Each is an independent on/off toggle.
 *
 * The Maptoolkit logo is the branding companion to Maptoolkit basemaps added via
 * the basemap control — Maptoolkit's terms require their mark be shown on maps
 * that use their tiles/styles. So that toggle is disabled (with an explanatory
 * hint) until a Maptoolkit basemap is actually in use, unless it is already on,
 * in which case it stays interactive so the user can always turn it back off.
 */
function LogosSubmenu({ controlsVisible, onToggleMapControl, show }: LogosSubmenuProps) {
  const { t } = useTranslation();
  // A Maptoolkit basemap is active either as a whole-map style (its URL lives on
  // styles.maptoolkit.org) or as a stacked raster basemap layer (the basemap
  // control tags those with `metadata.basemapProvider`). Either makes the logo
  // relevant. See maplibre-basemap-control.ts (registerRasterBasemap).
  const maptoolkitBasemapActive = useAppStore((s) =>
    isMaptoolkitBasemapActive(s.basemapStyleUrl, s.layers),
  );

  const mapLibreLogoVisible = show("controls.mapControl.logo");
  const maptoolkitLogoVisible = show("controls.mapControl.maptoolkit-logo");
  const maptoolkitLogoActive = controlsVisible["maptoolkit-logo"];
  // Keep the toggle usable when it is already on (so it can be turned off) even
  // if the Maptoolkit basemap has since been removed.
  const maptoolkitDisabled = !maptoolkitBasemapActive && !maptoolkitLogoActive;
  const anyLogoActive = controlsVisible.logo || maptoolkitLogoActive;

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {t("toolbar.mapControl.logos")}
        {/* Aggregate indicator so an active logo shows without opening the
            submenu (parity with the old top-level logo entry). */}
        {anyLogoActive ? " ✓" : ""}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {mapLibreLogoVisible && (
          <DropdownMenuItem
            onSelect={(e: Event) => {
              // Keep the submenu open after toggling so a second logo can be
              // flipped without reopening it.
              e.preventDefault();
              onToggleMapControl("logo");
            }}
          >
            {t("toolbar.mapControl.logo")}
            {controlsVisible.logo ? " ✓" : ""}
          </DropdownMenuItem>
        )}
        {maptoolkitLogoVisible && (
          <DropdownMenuItem
            disabled={maptoolkitDisabled}
            title={maptoolkitDisabled ? t("toolbar.mapControl.maptoolkitLogoHint") : undefined}
            onSelect={(e: Event) => {
              e.preventDefault();
              if (maptoolkitDisabled) return;
              onToggleMapControl("maptoolkit-logo");
            }}
          >
            {t("toolbar.mapControl.maptoolkitLogo")}
            {maptoolkitLogoActive ? " ✓" : ""}
          </DropdownMenuItem>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

interface AtmosphereEffectsSubmenuProps {
  active: boolean;
  /**
   * Greyed out and non-interactive while the map is not in globe projection,
   * or on a renderer the effects plugin does not support.
   */
  disabled: boolean;
  /** Tooltip explaining why the submenu is disabled. */
  disabledReason: string;
  onToggle: () => void;
  getSettings: () => EffectsSettings;
  onPreview: (next: Partial<EffectsSettings>) => void;
  onCommit: () => void;
}

/**
 * Submenu for the globe atmosphere: an on/off toggle plus live controls for the
 * halo color, how far the halo reaches past the globe (the "floats above the
 * surface" vs "tight to the surface" look), the halo strength, and the deep
 * space backdrop color.
 *
 * Settings live in module state in the effects plugin, so this keeps a local
 * mirror seeded each time the submenu opens. Edits preview live (instant UI +
 * globe redraw) on every change, and persist only when a gesture ends — a
 * slider release, a color input blur, a reset, or the submenu closing — so a
 * color-picker drag doesn't churn the project-dirty flag on every frame.
 */
function AtmosphereEffectsSubmenu({
  active,
  disabled,
  disabledReason,
  onToggle,
  getSettings,
  onPreview,
  onCommit,
}: AtmosphereEffectsSubmenuProps) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<EffectsSettings>(getSettings);

  const preview = (next: Partial<EffectsSettings>) => {
    setSettings((prev) => ({ ...prev, ...next }));
    onPreview(next);
  };

  return (
    <DropdownMenuSub
      onOpenChange={(open: boolean) => {
        if (open) {
          // Re-seed from the source of truth on open so the controls reflect a
          // project that loaded new settings while the menu was closed.
          setSettings(getSettings());
        } else {
          // Backstop: persist any previewed change whose gesture-end commit
          // didn't fire (e.g. a color picked then the menu dismissed).
          onCommit();
        }
      }}
    >
      <DropdownMenuSubTrigger
        // Off the globe the effects render nothing, so disable the submenu and
        // explain why on hover. The trigger keeps pointer-events active (see
        // dropdown-menu.tsx) so the native title tooltip still fires (#783).
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
      >
        {t("toolbar.item.atmosphereEffects")}
        {/* Suppress the check on a disabled (Mercator) row: a ✓ on a greyed,
            non-interactive entry reads ambiguously. The active state is kept and
            the mark returns when globe view re-enables the row. */}
        {!disabled && active ? " ✓" : ""}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <DropdownMenuItem
          // onSelect (not onClick) fires for both mouse and keyboard
          // (Enter/Space); preventDefault keeps the submenu open after toggling.
          onSelect={(e: Event) => {
            e.preventDefault();
            onToggle();
          }}
        >
          {t("toolbar.item.atmosphereEnabled")}
          {active ? " ✓" : ""}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {/* Stop key events from reaching the menu's roving-focus/typeahead
            handlers so sliders respond to arrow keys and the color inputs work. */}
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- isolates child slider/color keystrokes from Radix menu roving focus */}
        <div className="space-y-3 px-2 py-1.5" onKeyDown={(e) => e.stopPropagation()}>
          <ColorRow
            label={t("toolbar.atmosphere.haloColor")}
            value={settings.haloColor}
            onPreview={(haloColor) => preview({ haloColor })}
            onCommit={onCommit}
          />
          <SliderRow
            label={t("toolbar.atmosphere.haloExtent")}
            hint={t("toolbar.atmosphere.haloExtentHint")}
            min={HALO_EXTENT_MIN}
            max={HALO_EXTENT_MAX}
            step={0.05}
            value={settings.haloExtent}
            format={(v) => `${v.toFixed(2)}×`}
            onPreview={(haloExtent) => preview({ haloExtent })}
            onCommit={onCommit}
          />
          <SliderRow
            label={t("toolbar.atmosphere.haloOpacity")}
            min={HALO_OPACITY_MIN}
            max={HALO_OPACITY_MAX}
            step={0.05}
            value={settings.haloOpacity}
            format={(v) => `${Math.round(v * 100)}%`}
            onPreview={(haloOpacity) => preview({ haloOpacity })}
            onCommit={onCommit}
          />
          <ColorRow
            label={t("toolbar.atmosphere.spaceColor")}
            value={settings.spaceColor}
            onPreview={(spaceColor) => preview({ spaceColor })}
            onCommit={onCommit}
          />
        </div>
        <DropdownMenuSeparator />
        {(
          [
            ["showStars", "toolbar.atmosphere.showStars"],
            ["showMilkyWay", "toolbar.atmosphere.showMilkyWay"],
            ["showConstellations", "toolbar.atmosphere.showConstellations"],
          ] as const
        ).map(([key, label]) => (
          <DropdownMenuItem
            key={key}
            onSelect={(e: Event) => {
              e.preventDefault();
              preview({ [key]: !settings[key] });
              onCommit();
            }}
          >
            {t(label)}
            {settings[key] ? " ✓" : ""}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          // onSelect fires for mouse and keyboard alike. A discrete action:
          // preview the defaults, then commit immediately. preventDefault keeps
          // the submenu open so the reset is visible in the controls.
          onSelect={(e: Event) => {
            e.preventDefault();
            preview({ ...DEFAULT_EFFECTS_SETTINGS });
            onCommit();
          }}
        >
          {t("toolbar.atmosphere.reset")}
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

interface WeatherSubmenuProps {
  showClouds: boolean;
  cloudsActive: boolean;
  onToggleClouds: () => void;
  showPrecipitation: boolean;
  precipitationActive: boolean;
  onTogglePrecipitation: () => void;
}

/**
 * The Weather submenu: groups the Clouds and Precipitation overlays. Each nested
 * item is a {@link WeatherLayerSubmenu} with its own on/off toggle and time-scrub
 * animation. The overlays themselves live in the Layers panel as normal tile
 * layers (with their own visibility/opacity); these submenus only drive the
 * animation.
 */
function WeatherSubmenu({
  showClouds,
  cloudsActive,
  onToggleClouds,
  showPrecipitation,
  precipitationActive,
  onTogglePrecipitation,
}: WeatherSubmenuProps) {
  const { t } = useTranslation();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger title={t("toolbar.item.weatherTooltip")}>
        {t("toolbar.item.weather")}
        {/* Aggregate indicator so an active overlay shows without opening the
            submenu (parity with the old top-level Clouds entry). */}
        {(showClouds && cloudsActive) || (showPrecipitation && precipitationActive) ? " ✓" : ""}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {showClouds && (
          <WeatherLayerSubmenu
            label={t("toolbar.item.clouds")}
            showLabel={t("toolbar.item.cloudsShow")}
            tooltip={t("toolbar.item.cloudsTooltip")}
            sliderLabel={t("toolbar.item.cloudsDate")}
            active={cloudsActive}
            onToggle={onToggleClouds}
            controller={CLOUDS_CONTROLLER}
          />
        )}
        {showPrecipitation && (
          <WeatherLayerSubmenu
            label={t("toolbar.item.precipitation")}
            showLabel={t("toolbar.item.precipitationShow")}
            tooltip={t("toolbar.item.precipitationTooltip")}
            sliderLabel={t("toolbar.item.precipitationTime")}
            active={precipitationActive}
            onToggle={onTogglePrecipitation}
            controller={PRECIPITATION_CONTROLLER}
          />
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The plugin animation hooks a {@link WeatherLayerSubmenu} drives. */
// The subset of the plugin's WeatherLayerController this submenu drives (the
// activate/deactivate lifecycle is the plugin's, not the menu's). Derived via
// Pick so it can't drift from the exported type.
type WeatherControllerHandle = Pick<
  WeatherLayerController,
  "getState" | "setFrame" | "togglePlaying" | "subscribe"
>;

// Stable module-level controllers so each submenu's subscribe effect runs once.
const CLOUDS_CONTROLLER: WeatherControllerHandle = cloudsAnimation;
const PRECIPITATION_CONTROLLER: WeatherControllerHandle = precipitationAnimation;

interface WeatherLayerSubmenuProps {
  label: string;
  showLabel: string;
  tooltip: string;
  sliderLabel: string;
  active: boolean;
  onToggle: () => void;
  controller: WeatherControllerHandle;
}

/**
 * A single Weather overlay submenu: an on/off toggle plus a time-scrub animation
 * (play/pause + a frame slider). Animation state lives in module state in the
 * plugin, so this mirrors it locally — seeded on mount/open and refreshed via
 * the controller's subscribe so the slider tracks playback frame by frame.
 */
function WeatherLayerSubmenu({
  label,
  showLabel,
  tooltip,
  sliderLabel,
  active,
  onToggle,
  controller,
}: WeatherLayerSubmenuProps) {
  const { t } = useTranslation();
  const [anim, setAnim] = useState<WeatherAnimationState>(controller.getState);

  useEffect(() => {
    setAnim(controller.getState());
    return controller.subscribe(() => setAnim(controller.getState()));
  }, [controller]);

  // Need at least two frames to animate/scrub; hide the Play + slider otherwise
  // (a single-frame source can't animate, and startPlaying() would no-op).
  const showAnimation = active && anim.labels.length > 1;

  return (
    <DropdownMenuSub
      onOpenChange={(open: boolean) => {
        if (open) setAnim(controller.getState());
      }}
    >
      <DropdownMenuSubTrigger title={tooltip}>
        {label}
        {active ? " ✓" : ""}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <DropdownMenuItem
          // onSelect (not onClick) fires for both mouse and keyboard
          // (Enter/Space); preventDefault keeps the submenu open after toggling.
          onSelect={(e: Event) => {
            e.preventDefault();
            onToggle();
          }}
        >
          {showLabel}
          {active ? " ✓" : ""}
        </DropdownMenuItem>
        {showAnimation && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={(e: Event) => {
                e.preventDefault();
                controller.togglePlaying();
              }}
            >
              {anim.playing ? t("toolbar.item.weatherPause") : t("toolbar.item.weatherPlay")}
            </DropdownMenuItem>
            {/* Stop key events from reaching the menu's roving-focus/typeahead
                handlers so the slider responds to arrow keys. */}
            {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- isolates child slider keystrokes from Radix menu roving focus */}
            <div className="px-2 py-1.5" onKeyDown={(e) => e.stopPropagation()}>
              <SliderRow
                label={sliderLabel}
                min={0}
                max={anim.labels.length - 1}
                step={1}
                value={anim.index}
                format={(v) => anim.labels[Math.round(v)] ?? ""}
                onPreview={(v) => controller.setFrame(v)}
                onCommit={() => {}}
              />
            </div>
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

interface ColorRowProps {
  label: string;
  value: string;
  onPreview: (value: string) => void;
  onCommit: () => void;
}

function ColorRow({ label, value, onPreview, onCommit }: ColorRowProps) {
  return (
    <label className="flex items-center justify-between gap-2 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <ColorField
        fill={false}
        aria-label={label}
        eyedropperLabel={label}
        value={value}
        // onChange fires continuously while dragging in the picker (preview);
        // onBlur fires once when the picker closes / focus leaves (commit). The
        // eyedropper has no blur, so ColorField commits via onCommit instead.
        onChange={onPreview}
        onCommit={onCommit}
        onBlur={onCommit}
        className="h-6 w-10 cursor-pointer p-0.5"
        buttonClassName="h-6 w-6"
      />
    </label>
  );
}

interface SliderRowProps {
  label: string;
  hint?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format: (value: number) => string;
  onPreview: (value: number) => void;
  onCommit: () => void;
}

function SliderRow({
  label,
  hint,
  min,
  max,
  step,
  value,
  format,
  onPreview,
  onCommit,
}: SliderRowProps) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground" title={hint}>
          {label}
        </span>
        <span className="tabular-nums text-foreground">{format(value)}</span>
      </div>
      <Slider
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={[value]}
        // onValueChange streams every scrub frame (preview); onValueCommit
        // fires once on pointer-up / keyboard commit (persist).
        onValueChange={([v]: number[]) => onPreview(v ?? value)}
        onValueCommit={onCommit}
        onClick={(e: ReactMouseEvent) => e.stopPropagation()}
      />
    </div>
  );
}

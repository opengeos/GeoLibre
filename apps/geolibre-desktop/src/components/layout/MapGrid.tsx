import {
  controlRendersLayer,
  hasSecondaryLayerOverride,
  hasSecondaryPaneOverrides,
  isCesiumOnlyLayer,
  normalizeArcgisWkid,
  supportsSecondaryColorOverride,
  useAppStore,
  useLayersWhen,
  type GeoLibreLayer,
  type MapRendererKind,
} from "@geolibre/core";
import {
  arcgisSceneMode,
  isArcgisSupportedLayer,
  isCesiumSupportedLayerType,
  isMapboxSupportedLayer,
  SecondaryMapCanvas,
} from "@geolibre/map";
import { PaneRasterMirror } from "@geolibre/plugins/pane-raster-mirror";
import { isRasterControlStoreLayer } from "@geolibre/plugins/raster-layer-sync";
import {
  Button,
  cn,
  ColorField,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Slider,
} from "@geolibre/ui";
import {
  Check,
  ChevronDown,
  Funnel,
  Globe,
  Layers,
  Lock,
  Map as MapIcon,
  RotateCcw,
  SlidersHorizontal,
  Unlock,
  X,
} from "lucide-react";
import { createPortal } from "react-dom";
import {
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { SectionErrorBoundary } from "../common/error-boundaries";
import { CesiumTokenHint } from "./CesiumTokenHint";
import { DeferredCesiumCanvas } from "./deferredCesiumCanvas";
import { PrimaryArcgisCanvas, PrimaryMapboxCanvas } from "./desktopShellLazyPanels";
import { useCesiumIonToken } from "../../hooks/useCesiumIonToken";
import { ensureCesiumToolbarStylesLoaded } from "../../lib/lazy-plugin-styles";
import { quickFilterTitle } from "../../lib/quick-filter-title";

/**
 * An editable label at the top of a map pane. Empty by default; users type a
 * custom name (e.g. a date or scenario) to tell panes apart. In small multiples
 * it reads what the pane shows until a name is typed.
 */
function PaneLabel({
  value,
  shows,
  onChange,
  ariaLabel,
  className,
}: {
  value: string;
  /** What the pane is narrowed to, standing in for a missing name. */
  shows?: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  className: string;
}) {
  const { t } = useTranslation();
  return (
    <input
      type="text"
      dir="auto"
      value={value}
      size={Math.max(shows ? 5 : 13, (value || shows || "").length)}
      onChange={(event) => onChange(event.target.value)}
      aria-label={ariaLabel}
      placeholder={shows || t("mapGrid.labelPlaceholder")}
      title={value || shows || undefined}
      className={cn(
        "pointer-events-auto h-7 rounded-md border border-input map-glass px-2 text-center text-sm text-ellipsis text-foreground shadow-sm transition-colors focus-visible:border-ring focus-visible:outline-none",
        shows ? "placeholder:text-foreground" : "placeholder:text-muted-foreground",
        className,
      )}
    />
  );
}

/** What a pane's first layer filter keeps, or "" for a pane that shows everything. */
function usePaneFilterTitle(viewId: string): string {
  const { t, i18n } = useTranslation();
  const layerFilters = useAppStore(
    (s) => s.secondaryMapViews.find((p) => p.id === viewId)?.layerFilters,
  );
  const [layerId, filters] = Object.entries(layerFilters ?? {})[0] ?? [];
  const style = useAppStore((s) =>
    layerId ? s.layers.find((layer) => layer.id === layerId)?.style : undefined,
  );
  if (!filters?.length) return "";
  return quickFilterTitle(filters[0], style, t("quickFilters.blankValue"), i18n.language);
}

interface MapGridProps {
  /** The primary map pane (MapCanvas plus its overlays), rendered in cell 0. */
  children: ReactNode;
}

/**
 * Lays out the workspace's map panes.
 *
 * With a single pane (the default) the wrappers are `display: contents`, so the
 * primary map is laid out as if they were absent. They stay in the tree because
 * dropping them would remount the primary map on every layout change, which
 * revokes the session URLs of rasters opened from local files (issue #4286).
 * With a larger grid it tiles
 * the primary map plus one {@link SecondaryMapCanvas} per `secondaryMapViews`
 * entry into a CSS grid, whose last cells stay blank when the panes do not fill
 * it. Every pane shares the primary's basemap and layers;
 * each secondary pane carries a layer-visibility toggle so it can show a
 * different subset of the shared layers, plus a button to drop the pane. Camera
 * sync between panes is handled inside the canvases (via the shared global
 * `mapView`); this component only owns layout and chrome.
 */
export function MapGrid({ children }: MapGridProps) {
  const { t } = useTranslation();
  const rows = useAppStore((s) => s.mapLayout.rows);
  const cols = useAppStore((s) => s.mapLayout.cols);
  const secondaryMapViews = useAppStore((s) => s.secondaryMapViews);
  const primaryMapLabel = useAppStore((s) => s.primaryMapLabel);
  const setPrimaryMapLabel = useAppStore((s) => s.setPrimaryMapLabel);
  const cesiumToken = useCesiumIonToken();

  const split = rows * cols > 1;
  const smallMultiples = secondaryMapViews.some((pane) => pane.layerFilters);
  const blankCells = Math.max(0, rows * cols - 1 - secondaryMapViews.length);

  return (
    <div
      className={split ? "grid h-full w-full gap-0.5 bg-border" : "contents"}
      style={
        split
          ? {
              gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
              gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
            }
          : undefined
      }
      data-testid={split ? "map-grid" : undefined}
    >
      <div
        className={
          split ? "relative isolate min-h-0 min-w-0 overflow-hidden bg-background" : "contents"
        }
      >
        {children}
        {split ? (
          // The wrapper is click-through so it never blocks map interaction;
          // only the centered field itself is interactive. `max-w` keeps it
          // clear of the top-left and top-right control clusters.
          <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center">
            <PaneLabel
              value={primaryMapLabel}
              shows={smallMultiples ? t("quickFilters.allValues") : undefined}
              onChange={setPrimaryMapLabel}
              ariaLabel={t("mapGrid.labelLabel", { number: 1 })}
              className="w-32 max-w-[40%]"
            />
          </div>
        ) : null}
      </div>
      {split
        ? secondaryMapViews.map((pane, index) => (
            <SecondaryMapPane
              key={pane.id}
              viewId={pane.id}
              index={index}
              cesiumToken={cesiumToken}
            />
          ))
        : null}
      {split
        ? Array.from({ length: blankCells }, (_, index) => (
            <div key={index} className="bg-background" data-testid="map-grid-blank" />
          ))
        : null}
    </div>
  );
}

const createPaneRasterMirror = (map: ConstructorParameters<typeof PaneRasterMirror>[0]) =>
  new PaneRasterMirror(map);

interface SecondaryMapPaneProps {
  viewId: string;
  /** Zero-based index among secondary panes, shown in the pane label. */
  index: number;
  /**
   * Current Cesium Ion token. Optional: it upgrades the globe with terrain and
   * Ion imagery, but the pane is offered without one.
   */
  cesiumToken?: string;
}

function SecondaryMapPane({ viewId, index, cesiumToken }: SecondaryMapPaneProps) {
  const { t, i18n } = useTranslation();
  const removeSecondaryMapView = useAppStore((s) => s.removeSecondaryMapView);
  const setSecondaryMapLabel = useAppStore((s) => s.setSecondaryMapLabel);
  const setSecondaryViewKind = useAppStore((s) => s.setSecondaryViewKind);
  const label = useAppStore((s) => s.secondaryMapViews.find((p) => p.id === viewId)?.label ?? "");
  const filterTitle = usePaneFilterTitle(viewId);
  // Absent viewKind means the default 2D map (back-compat with older panes).
  const renderer = useAppStore(
    (s) => s.secondaryMapViews.find((p) => p.id === viewId)?.viewKind ?? "maplibre",
  );
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks which engine's canvas to mount
  const is3d = renderer === "cesium";
  useEffect(() => {
    if (is3d) void ensureCesiumToolbarStylesLoaded();
  }, [is3d]);
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks which engine's canvas to mount
  const mapboxPane = renderer === "mapbox";
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks which engine's canvas to mount
  const arcgisPane = renderer === "arcgis";

  return (
    <div className="relative isolate min-h-0 min-w-0 overflow-hidden bg-background">
      {/* Scoped to the pane, and reset by its renderer menu below, so an engine
          that fails to load does not take the other panes down with it. */}
      <SectionErrorBoundary
        label="Map pane"
        displayName={t("shell.section.map")}
        fallbackClassName="h-full w-full"
        resetKeys={[renderer]}
      >
        {mapboxPane ? (
          <PrimaryMapboxCanvas viewId={viewId} />
        ) : arcgisPane ? (
          <PrimaryArcgisCanvas viewId={viewId} />
        ) : is3d ? (
          // Key on the token so changing the Cesium Ion token in Settings remounts
          // the globe: `Cesium.Ion.defaultAccessToken` is applied once at viewer
          // creation, so without a remount a swapped (e.g. corrected) token would
          // never take effect on an already-mounted pane.
          <DeferredCesiumCanvas key={cesiumToken} viewId={viewId} ionToken={cesiumToken} />
        ) : (
          <SecondaryMapCanvas viewId={viewId} createLayerMirror={createPaneRasterMirror} />
        )}
      </SectionErrorBoundary>
      {is3d && !cesiumToken ? <CesiumTokenHint /> : null}
      {/* The label is centered over the map until it would run into the
          buttons, then sits beside them, and goes below them where even that is
          too narrow. Its padding is the room the map's own buttons take. The
          strip runs left to right in every locale, as those sit at a physical
          corner, and lets clicks between its items through to the map. */}
      <div
        dir="ltr"
        className="@container pointer-events-none absolute inset-x-2 top-2 z-10 flex flex-wrap gap-1.5"
      >
        <div className="min-w-max grow basis-10.5">
          <div dir={i18n.dir()} className="pointer-events-auto flex w-fit items-center gap-1.5">
            {/* Every renderer draws the shared layers, so the per-pane
              layer-visibility toggle applies to each of them. */}
            <PaneLayerToggle viewId={viewId} index={index} renderer={renderer} />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-input map-glass text-muted-foreground shadow-sm hover:bg-accent"
                  aria-label={t("mapGrid.renderingEngineLabel", { number: index + 2 })}
                >
                  {is3d ? <Globe className="h-4 w-4" /> : <MapIcon className="h-4 w-4" />}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuRadioGroup
                  value={renderer}
                  onValueChange={(value) =>
                    setSecondaryViewKind(
                      viewId,
                      value === "cesium" || value === "mapbox" || value === "arcgis"
                        ? value
                        : "maplibre",
                    )
                  }
                >
                  <DropdownMenuRadioItem value="maplibre">
                    {t("toolbar.item.rendererMapLibre")}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="mapbox">
                    {t("toolbar.item.rendererMapbox")}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="arcgis">
                    {t("toolbar.item.rendererArcgis")}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="cesium">
                    {t("toolbar.item.rendererCesium")}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-md border border-input map-glass text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
              aria-label={t("mapGrid.removePane", { number: index + 2 })}
              onClick={() => removeSecondaryMapView(viewId)}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="max-w-full grow pe-12">
          <PaneLabel
            value={label}
            shows={filterTitle}
            onChange={(value) => setSecondaryMapLabel(viewId, value)}
            ariaLabel={t("mapGrid.labelLabel", { number: index + 2 })}
            className="max-w-full"
          />
        </div>
      </div>
    </div>
  );
}

interface PaneLayerToggleProps {
  viewId: string;
  index: number;
  /** The pane's renderer, so layers it can't render are flagged. */
  renderer: MapRendererKind;
}

/**
 * A dropdown of the shared layers controlling visibility, opacity, and primary
 * fill/stroke colors in this secondary pane (issue #4139). When `syncLayers` is
 * locked on, edits write directly to the primary layer so all views stay in
 * sync; otherwise edits are stored as per-pane overrides and can be reset with
 * the Mirror Primary action.
 */
function PaneLayerToggle({ viewId, index, renderer }: PaneLayerToggleProps) {
  const { t, i18n } = useTranslation();
  // eslint-disable-next-line local/no-renderer-kind-checks -- per-engine layer support table
  const is3d = renderer === "cesium";
  // The layer list lives in the dropdown, which renders only while open, so
  // subscribe to the full layers array only then: a closed toggle (one per
  // pane, always mounted) ignores opacity drags and style edits.
  const [menuOpen, setMenuOpen] = useState(false);
  const [expandedLayerId, setExpandedLayerId] = useState<string | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const layers = useLayersWhen(menuOpen);

  // Position the portaled layers dialog against the viewport so multi-row
  // split panes (`overflow-hidden`) never clip its bottom controls.
  useLayoutEffect(() => {
    if (!menuOpen) {
      setPopoverStyle(null);
      return;
    }
    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const panelWidth = 288; // w-72
      const margin = 8;
      const spaceBelow = window.innerHeight - rect.bottom - margin;
      const spaceAbove = rect.top - margin;
      const openAbove = spaceBelow < 200 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(140, Math.min(384, openAbove ? spaceAbove : spaceBelow));
      const top = openAbove ? Math.max(margin, rect.top - maxHeight - 4) : rect.bottom + 4;
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - panelWidth - margin));
      setPopoverStyle({ top, left, maxHeight });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [menuOpen]);

  // Close the layers popover on Escape or outside pointer click while allowing
  // standard Tab/Shift+Tab keyboard navigation through all buttons, sliders,
  // and color pickers inside it.
  const popoverReady = popoverStyle !== null;
  useEffect(() => {
    if (popoverReady) {
      panelRef.current?.focus();
    }
  }, [popoverReady]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !panelRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);
  const arcgisScene = useAppStore(
    (s) =>
      arcgisSceneMode(
        s.preferences.map.projection,
        s.preferences.map.terrainEnabled,
        normalizeArcgisWkid(s.preferences.map.arcgisWkid) !== undefined,
      ) !== "2d",
  );
  const syncLayers = useAppStore((s) => Boolean(s.mapLayout.syncLayers));
  // Select only the visibility and style override maps (never the whole pane
  // record) so camera pan/zoom updates in this pane never re-render the toggle.
  const layerVisibility = useAppStore(
    (s) => s.secondaryMapViews.find((p) => p.id === viewId)?.layerVisibility,
  );
  const layerStyles = useAppStore(
    (s) => s.secondaryMapViews.find((p) => p.id === viewId)?.layerStyles,
  );
  const layerFilters = useAppStore(
    (s) => s.secondaryMapViews.find((p) => p.id === viewId)?.layerFilters,
  );
  const setSyncLayers = useAppStore((s) => s.setSyncLayers);
  const setSecondaryLayerVisibility = useAppStore((s) => s.setSecondaryLayerVisibility);
  const setSecondaryLayerStyle = useAppStore((s) => s.setSecondaryLayerStyle);
  const clearSecondaryLayerOverride = useAppStore((s) => s.clearSecondaryLayerOverride);
  const clearSecondaryLayerFilters = useAppStore((s) => s.clearSecondaryLayerFilters);
  const mirrorPrimaryLayersToPane = useAppStore((s) => s.mirrorPrimaryLayersToPane);
  const setLayerVisibility = useAppStore((s) => s.setLayerVisibility);
  const setLayerOpacity = useAppStore((s) => s.setLayerOpacity);
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);

  const paneOverrides = layerVisibility ? { layerVisibility, layerStyles } : undefined;
  const hasOverrides = hasSecondaryPaneOverrides(paneOverrides);

  const handleVisibilityToggle = (layer: GeoLibreLayer, checked: boolean) => {
    if (syncLayers) {
      setLayerVisibility(layer.id, checked);
      return;
    }
    setSecondaryLayerVisibility(viewId, layer.id, checked);
  };

  const handleOpacityChange = (layer: GeoLibreLayer, opacity: number) => {
    if (syncLayers) {
      setLayerOpacity(layer.id, opacity);
      return;
    }
    setSecondaryLayerStyle(viewId, layer.id, { opacity });
  };

  const handleColorChange = (
    layer: GeoLibreLayer,
    field: "fillColor" | "strokeColor",
    hex: string,
  ) => {
    if (syncLayers) {
      setLayerStyle(layer.id, { [field]: hex });
      return;
    }
    setSecondaryLayerStyle(viewId, layer.id, { [field]: hex });
  };

  const popoverContent =
    menuOpen && popoverStyle ? (
      <div
        ref={panelRef}
        role="dialog"
        tabIndex={-1}
        aria-label={t("mapGrid.layersLabel", { number: index + 2 })}
        className="fixed z-50 w-72 overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-none"
        style={{
          top: popoverStyle.top,
          left: popoverStyle.left,
          maxHeight: popoverStyle.maxHeight,
        }}
      >
        <div className="flex items-center justify-between gap-1 px-2 py-1">
          <span className="text-xs font-semibold text-foreground">{t("mapGrid.layers")}</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs transition-colors hover:bg-accent ${
                syncLayers ? "bg-accent text-foreground" : "text-muted-foreground"
              }`}
              title={t(syncLayers ? "mapGrid.unlockLayersHint" : "mapGrid.lockLayersHint")}
              aria-pressed={syncLayers}
              onClick={() => setSyncLayers(!syncLayers)}
            >
              {syncLayers ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
              <span>{t(syncLayers ? "mapGrid.locked" : "mapGrid.lockLayers")}</span>
            </button>
            <button
              type="button"
              disabled={syncLayers || !hasOverrides}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              title={t("mapGrid.mirrorPrimaryHint")}
              onClick={() => mirrorPrimaryLayersToPane(viewId)}
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("mapGrid.mirrorPrimary")}</span>
            </button>
          </div>
        </div>
        {syncLayers ? (
          <p className="px-2 pb-1 text-[11px] leading-snug text-muted-foreground">
            {t("mapGrid.layersLockedNotice")}
          </p>
        ) : null}
        <div className="-mx-1 my-1 h-px bg-muted" />
        <div className="space-y-0.5 py-0.5">
          {layers.length === 0 ? (
            <div className="px-2 py-1.5 text-sm text-muted-foreground">{t("mapGrid.noLayers")}</div>
          ) : (
            layers.map((layer) => {
              const visOverride =
                !syncLayers && layerVisibility && Object.hasOwn(layerVisibility, layer.id)
                  ? layerVisibility[layer.id]
                  : undefined;
              const visible = visOverride === undefined ? layer.visible : visOverride;
              const styleOverride =
                !syncLayers && layerStyles && Object.hasOwn(layerStyles, layer.id)
                  ? layerStyles[layer.id]
                  : undefined;
              const effectiveOpacity = styleOverride?.opacity ?? layer.opacity;
              const effectiveFill = styleOverride?.fillColor ?? layer.style.fillColor;
              const effectiveStroke = styleOverride?.strokeColor ?? layer.style.strokeColor;
              const supportsColor = supportsSecondaryColorOverride(layer);
              const layerOverridden =
                !syncLayers && hasSecondaryLayerOverride(paneOverrides, layer.id);
              const expanded = expandedLayerId === layer.id;
              const filters =
                layerFilters && Object.hasOwn(layerFilters, layer.id) ? layerFilters[layer.id] : [];

              const only2d = is3d && !isCesiumSupportedLayerType(layer);
              const only3d = !is3d && isCesiumOnlyLayer(layer);
              // eslint-disable-next-line local/no-renderer-kind-checks -- per-engine layer support table
              const noMapbox = renderer === "mapbox" && !isMapboxSupportedLayer(layer);
              const noArcgis =
                // eslint-disable-next-line local/no-renderer-kind-checks -- per-engine layer support table
                renderer === "arcgis" && !isArcgisSupportedLayer(layer, false, arcgisScene);
              // Secondary MapLibre panes skip the global plugin paint/deck
              // bridge (`allowExternalBridge: false`) so unlocked per-pane
              // overrides cannot mutate primary-map plugin controls (Zarr,
              // 3D Tiles). Disable unlocked overrides for those layers. Rasters
              // are the exception: each pane draws them with its own control.
              const mainMapOnlyControl =
                // eslint-disable-next-line local/no-renderer-kind-checks -- MapLibre secondary panes omit primary plugin bridges
                renderer === "maplibre" &&
                !syncLayers &&
                controlRendersLayer(layer) &&
                !isRasterControlStoreLayer(layer);

              return (
                <div
                  key={layer.id}
                  className="rounded-sm border border-transparent hover:bg-accent/40"
                >
                  <div className="flex items-center gap-1.5 px-1.5 py-1">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={visible}
                      aria-label={layer.name}
                      disabled={mainMapOnlyControl}
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        visible
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-input bg-background"
                      }`}
                      onClick={() => handleVisibilityToggle(layer, !visible)}
                    >
                      {visible ? <Check className="h-3 w-3" /> : null}
                    </button>
                    {supportsColor ? (
                      <span
                        className="h-3 w-3 shrink-0 rounded-sm border border-border"
                        style={{ backgroundColor: effectiveFill }}
                        aria-hidden="true"
                      />
                    ) : null}
                    <button
                      type="button"
                      disabled={mainMapOnlyControl}
                      className="flex min-w-0 flex-1 items-center gap-1 text-start text-sm disabled:cursor-not-allowed disabled:opacity-60"
                      onClick={() => handleVisibilityToggle(layer, !visible)}
                    >
                      <span className="truncate">{layer.name}</span>
                      {layerOverridden ? (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                          title={t("mapGrid.layerCustomized")}
                        />
                      ) : null}
                    </button>
                    {only2d || only3d || noMapbox || noArcgis || mainMapOnlyControl ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {t(
                          only2d
                            ? "mapGrid.only2d"
                            : only3d
                              ? "mapGrid.only3d"
                              : noMapbox
                                ? "mapGrid.noMapbox"
                                : noArcgis
                                  ? "mapGrid.noArcgis"
                                  : "overviewMap.mainMapOnly",
                        )}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      disabled={mainMapOnlyControl}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                      aria-expanded={expanded && !mainMapOnlyControl}
                      aria-label={t("mapGrid.styleLayerLabel", { name: layer.name })}
                      title={t("mapGrid.styleLayer")}
                      onClick={() =>
                        setExpandedLayerId((current) => (current === layer.id ? null : layer.id))
                      }
                    >
                      {expanded && !mainMapOnlyControl ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <SlidersHorizontal className="h-3 w-3" />
                      )}
                    </button>
                  </div>
                  {filters.length > 0 ? (
                    <div className="flex items-center gap-1 pb-1 ps-7 pe-1.5 text-xs text-muted-foreground">
                      <Funnel className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">
                        {filters
                          .map((filter) =>
                            t("mapGrid.layerFilter", {
                              field: filter.field,
                              value: quickFilterTitle(
                                filter,
                                layer.style,
                                t("quickFilters.blankValue"),
                                i18n.language,
                              ),
                            }),
                          )
                          .join(", ")}
                      </span>
                      <button
                        type="button"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground"
                        aria-label={t("mapGrid.clearLayerFilter", { name: layer.name })}
                        title={t("mapGrid.clearLayerFilter", { name: layer.name })}
                        onClick={() => clearSecondaryLayerFilters(viewId, layer.id)}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ) : null}
                  {expanded && !mainMapOnlyControl ? (
                    <div className="space-y-2 border-t border-border/60 bg-muted/30 px-2.5 py-2">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">{t("mapGrid.opacity")}</span>
                          <span className="tabular-nums text-foreground">
                            {`${Math.round(effectiveOpacity * 100)}%`}
                          </span>
                        </div>
                        <Slider
                          aria-label={t("mapGrid.opacityForLayer", { name: layer.name })}
                          min={0}
                          max={1}
                          step={0.05}
                          value={[effectiveOpacity]}
                          onValueChange={([value]: number[]) =>
                            handleOpacityChange(layer, value ?? effectiveOpacity)
                          }
                          onClick={(event: ReactMouseEvent) => event.stopPropagation()}
                        />
                      </div>
                      {supportsColor ? (
                        <div className="space-y-1.5">
                          <label className="flex items-center justify-between gap-2 text-xs">
                            <span className="text-muted-foreground">{t("mapGrid.fillColor")}</span>
                            <ColorField
                              fill={false}
                              aria-label={t("mapGrid.fillColorForLayer", { name: layer.name })}
                              eyedropperLabel={t("mapGrid.fillColorForLayer", {
                                name: layer.name,
                              })}
                              value={effectiveFill}
                              onChange={(hex) => handleColorChange(layer, "fillColor", hex)}
                              className="h-6 w-10 cursor-pointer p-0.5"
                              buttonClassName="h-6 w-6"
                            />
                          </label>
                          <label className="flex items-center justify-between gap-2 text-xs">
                            <span className="text-muted-foreground">
                              {t("mapGrid.strokeColor")}
                            </span>
                            <ColorField
                              fill={false}
                              aria-label={t("mapGrid.strokeColorForLayer", { name: layer.name })}
                              eyedropperLabel={t("mapGrid.strokeColorForLayer", {
                                name: layer.name,
                              })}
                              value={effectiveStroke}
                              onChange={(hex) => handleColorChange(layer, "strokeColor", hex)}
                              className="h-6 w-10 cursor-pointer p-0.5"
                              buttonClassName="h-6 w-6"
                            />
                          </label>
                        </div>
                      ) : null}
                      {layerOverridden ? (
                        <div className="flex justify-end pt-0.5">
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            onClick={() => clearSecondaryLayerOverride(viewId, layer.id)}
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>{t("mapGrid.resetLayer")}</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
    ) : null;

  return (
    <div className="relative">
      <Button
        ref={triggerRef}
        // ghost rather than outline: outline carries its own bg-background,
        // which sits in the same cascade layer as map-glass at equal
        // specificity, so this button rendered opaque beside its glass
        // siblings. ghost sets no base background, leaving map-glass to paint
        // it, and still supplies hover:bg-accent. The border the outline
        // variant would have given is restored explicitly to match the
        // sibling controls.
        variant="ghost"
        size="sm"
        className="h-7 gap-1.5 border border-input map-glass px-2 shadow-sm"
        aria-label={t("mapGrid.layersLabel", { number: index + 2 })}
        aria-expanded={menuOpen}
        aria-haspopup="dialog"
        onClick={() => setMenuOpen((open) => !open)}
      >
        <Layers className="h-3.5 w-3.5" />
        {/* The word gives way to the pane's label in a narrow pane. */}
        <span className="hidden @md:inline">{t("mapGrid.layers")}</span>
        {syncLayers ? (
          <Lock className="h-3 w-3 text-primary" aria-hidden="true" />
        ) : hasOverrides ? (
          <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />
        ) : null}
      </Button>
      {popoverContent ? createPortal(popoverContent, document.body) : null}
    </div>
  );
}

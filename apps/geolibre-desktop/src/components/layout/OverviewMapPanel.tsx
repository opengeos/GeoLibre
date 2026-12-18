/**
 * On-map Overview Map / Minimap control (issue #4139).
 *
 * Mounted as a native map control via {@link useMapPanelControl} so it stacks
 * cleanly with other corner controls across every primary renderer (MapLibre,
 * Mapbox, Cesium, ArcGIS) and is captured in video recordings. Unlike the
 * basemap-only vendor minimap, this renders through a lightweight
 * `MapController` so it can display the same layers as the primary map, a
 * user-selected subset of layers (even ones hidden on the primary map), or a
 * standalone overview basemap.
 */
import {
  controlRendersLayer,
  gateRegionalBasemap,
  OPENFREEMAP_BASEMAPS,
  OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS,
  resolveOverviewMapLayers,
  useAppStore,
  type OverviewMapDatasetMode,
  type OverviewMapPosition,
} from "@geolibre/core";
import { createMapController, type MapController, type MapEngine } from "@geolibre/map";
import { Select, Slider } from "@geolibre/ui";
import { Check, ChevronDown, Map as MapIcon, SlidersHorizontal, X } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useMapPanelControl } from "../../hooks/useMapPanelControl";
import {
  closeOverviewMapPanel,
  projectOverviewViewportRect,
  type ProjectedOverviewRect,
} from "../../lib/overview-map-control";

/** Class matched by CSS overrides and video-recording panel capture. */
export const OVERVIEW_MAP_PANEL_CLASS = "geolibre-overview-map-panel";

const POSITIONS: OverviewMapPosition[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

const OVERVIEW_BASEMAP_OPTIONS = Array.from(
  new Map(OPENFREEMAP_BASEMAPS.map((entry) => [entry.styleUrl, entry])).values(),
);

const NO_CONTROLS = {
  navigation: false,
  fullscreen: false,
  compass: false,
  geolocate: false,
  globe: false,
  terrain: false,
  scale: false,
  attribution: false,
  logo: false,
  "maptoolkit-logo": false,
  "layer-control": false,
} as const;

interface OverviewMapPanelProps {
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
}

export function OverviewMapPanel({ mapControllerRef, mapReadyGeneration }: OverviewMapPanelProps) {
  const { t } = useTranslation();
  const overviewMap = useAppStore((s) => s.overviewMap);
  const setOverviewMap = useAppStore((s) => s.setOverviewMap);
  const layers = useAppStore((s) => s.layers);
  const layerGroups = useAppStore((s) => s.layerGroups);
  const basemapStyleUrl = useAppStore((s) => s.basemapStyleUrl);
  const basemapVisible = useAppStore((s) => s.basemapVisible);
  const basemapOpacity = useAppStore((s) => s.basemapOpacity);
  const blankBackgroundColor = useAppStore((s) => s.blankBackgroundColor);
  const regionalBasemapPolicy = useAppStore((s) => s.regionalBasemapPolicy);
  const regionalBasemapAnswers = useAppStore((s) => s.regionalBasemapAnswers);
  const answerRegionalBasemapPrompt = useAppStore((s) => s.answerRegionalBasemapPrompt);

  const [settingsOpen, setSettingsOpen] = useState(false);

  const host = useMapPanelControl(
    mapControllerRef,
    overviewMap.visible,
    overviewMap.position,
    `maplibregl-ctrl ${OVERVIEW_MAP_PANEL_CLASS}`,
    mapReadyGeneration,
  );

  // Close the settings drawer if the panel collapses or closes.
  useEffect(() => {
    if (!overviewMap.visible || overviewMap.collapsed) {
      setSettingsOpen(false);
    }
  }, [overviewMap.visible, overviewMap.collapsed]);

  // Apply the regional-basemap policy to any overview override so an untrusted
  // project cannot fire location-dependent regional tile requests without
  // user consent or while regional basemaps are blocked (CWE-863).
  const gatedOverviewBasemap = overviewMap.basemapStyleUrl
    ? gateRegionalBasemap(
        overviewMap.basemapStyleUrl,
        regionalBasemapPolicy,
        basemapStyleUrl,
        Boolean(regionalBasemapAnswers[overviewMap.basemapStyleUrl]),
      )
    : null;
  const usingCustomBasemap = Boolean(gatedOverviewBasemap && !gatedOverviewBasemap.held);
  const pendingRegionalConsentUrl =
    gatedOverviewBasemap?.held === "prompt" &&
    regionalBasemapPolicy === "prompt" &&
    overviewMap.basemapStyleUrl &&
    !Object.hasOwn(regionalBasemapAnswers, overviewMap.basemapStyleUrl)
      ? overviewMap.basemapStyleUrl
      : null;
  const effectiveStyleUrl = usingCustomBasemap ? gatedOverviewBasemap!.styleUrl : basemapStyleUrl;
  const { datasetMode, layerIds } = overviewMap;
  // Filter out control-managed custom layers (COG, Zarr, LiDAR, 3D Tiles)
  // that depend on primary-map plugin adapters not mounted on the overview.
  const overviewLayers = useMemo(
    () =>
      resolveOverviewMapLayers(layers, layerGroups, { datasetMode, layerIds }).filter(
        (layer) => !controlRendersLayer(layer),
      ),
    [layers, layerGroups, datasetMode, layerIds],
  );

  if (!overviewMap.visible || !host) return null;

  const toggleCustomLayer = (layerId: string) => {
    const current = overviewMap.layerIds;
    const next = current.includes(layerId)
      ? current.filter((id) => id !== layerId)
      : [...current, layerId];
    setOverviewMap({ datasetMode: "custom", layerIds: next });
  };

  const modeSummaryKey =
    overviewMap.datasetMode === "same"
      ? "overviewMap.modeSameShort"
      : overviewMap.datasetMode === "custom"
        ? "overviewMap.modeCustomShort"
        : "overviewMap.modeBasemapShort";

  return createPortal(
    overviewMap.collapsed ? (
      <button
        type="button"
        className="flex h-8 w-8 items-center justify-center rounded-md border border-input bg-background/95 text-foreground shadow-md backdrop-blur transition-colors hover:bg-accent"
        title={t("overviewMap.expand")}
        aria-label={t("overviewMap.expand")}
        data-testid="overview-map-collapsed-button"
        onClick={() => setOverviewMap({ collapsed: false })}
      >
        <MapIcon className="h-4 w-4" />
      </button>
    ) : (
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- prevents map pan and double-click zoom from firing through the panel
      <div
        className="flex flex-col overflow-hidden rounded-md border border-border bg-background/95 text-foreground shadow-lg backdrop-blur"
        style={{ width: overviewMap.width }}
        data-testid="overview-map-panel"
        onMouseDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-1 border-b border-border/70 px-2 py-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <MapIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-xs font-medium">{t("overviewMap.title")}</span>
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
              {t(modeSummaryKey)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className={`flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-accent ${
                settingsOpen ? "bg-accent text-foreground" : "text-muted-foreground"
              }`}
              title={t("overviewMap.configure")}
              aria-label={t("overviewMap.configure")}
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <SlidersHorizontal className="h-3 w-3" />
            </button>
            <button
              type="button"
              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title={t("overviewMap.collapse")}
              aria-label={t("overviewMap.collapse")}
              onClick={() => setOverviewMap({ collapsed: true })}
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title={t("overviewMap.close")}
              aria-label={t("overviewMap.close")}
              onClick={() => closeOverviewMapPanel(true)}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Regional basemap consent bar when a loaded project names a regional overview basemap under the prompt policy */}
        {pendingRegionalConsentUrl ? (
          <div className="flex items-center justify-between gap-1.5 border-b border-border/70 bg-amber-500/10 px-2 py-1 text-[11px]">
            <span className="truncate text-foreground">
              {t("overviewMap.regionalBasemapPrompt")}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className="rounded border border-input bg-background px-1.5 py-0.5 text-[10px] hover:bg-accent"
                onClick={() => answerRegionalBasemapPrompt(pendingRegionalConsentUrl, true)}
              >
                {t("overviewMap.regionalBasemapAllow")}
              </button>
              <button
                type="button"
                className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => answerRegionalBasemapPrompt(pendingRegionalConsentUrl, false)}
              >
                {t("overviewMap.regionalBasemapDecline")}
              </button>
            </div>
          </div>
        ) : null}

        {/* Settings drawer */}
        {settingsOpen ? (
          <div
            className="max-h-60 space-y-2.5 overflow-y-auto border-b border-border/70 bg-muted/30 p-2 text-xs"
            data-testid="overview-map-settings"
          >
            {/* Dataset mode */}
            <div className="space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("overviewMap.datasetLabel")}
              </span>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    ["same", "overviewMap.modeSame"],
                    ["custom", "overviewMap.modeCustom"],
                    ["basemap", "overviewMap.modeBasemap"],
                  ] as const
                ).map(([mode, labelKey]) => (
                  <button
                    key={mode}
                    type="button"
                    className={`rounded border px-1.5 py-1 text-[11px] font-medium transition-colors ${
                      overviewMap.datasetMode === mode
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-input bg-background text-foreground hover:bg-accent"
                    }`}
                    onClick={() => setOverviewMap({ datasetMode: mode as OverviewMapDatasetMode })}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            {/* Custom dataset layer picker */}
            {overviewMap.datasetMode === "custom" ? (
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t("overviewMap.selectLayers")}
                </span>
                {layers.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">{t("mapGrid.noLayers")}</p>
                ) : (
                  <div className="max-h-28 space-y-0.5 overflow-y-auto rounded border border-input bg-background p-1">
                    {layers.map((layer) => {
                      const unsupported = controlRendersLayer(layer);
                      const selected = !unsupported && overviewMap.layerIds.includes(layer.id);
                      return (
                        <button
                          key={layer.id}
                          type="button"
                          role="checkbox"
                          aria-checked={selected}
                          disabled={unsupported}
                          className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-start text-[11px] hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                          onClick={() => toggleCustomLayer(layer.id)}
                        >
                          <span
                            className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border ${
                              selected
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-input bg-background"
                            }`}
                          >
                            {selected ? <Check className="h-2.5 w-2.5" /> : null}
                          </span>
                          <span className="truncate">{layer.name}</span>
                          {unsupported ? (
                            <span className="ms-auto shrink-0 text-[10px] text-muted-foreground">
                              {t("overviewMap.mainMapOnly")}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {/* Basemap override */}
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("overviewMap.basemapLabel")}
              </span>
              <Select
                aria-label={t("overviewMap.basemapLabel")}
                className="h-7 text-xs"
                value={overviewMap.basemapStyleUrl ?? ""}
                onChange={(event) =>
                  setOverviewMap({ basemapStyleUrl: event.target.value || undefined }, true, {
                    trustedBasemapChoice: true,
                  })
                }
              >
                <option value="">{t("overviewMap.followMainBasemap")}</option>
                {overviewMap.basemapStyleUrl &&
                !OVERVIEW_BASEMAP_OPTIONS.some(
                  (entry) => entry.styleUrl === overviewMap.basemapStyleUrl,
                ) ? (
                  <option value={overviewMap.basemapStyleUrl}>{overviewMap.basemapStyleUrl}</option>
                ) : null}
                {OVERVIEW_BASEMAP_OPTIONS.map((entry) => (
                  <option key={entry.styleUrl} value={entry.styleUrl}>
                    {entry.name}
                  </option>
                ))}
              </Select>
            </label>

            {/* Zoom offset */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-muted-foreground">
                  {t("overviewMap.zoomOffset")}
                </span>
                <span className="tabular-nums text-foreground">
                  {overviewMap.zoomOffset > 0
                    ? `+${overviewMap.zoomOffset}`
                    : `${overviewMap.zoomOffset}`}
                </span>
              </div>
              <Slider
                aria-label={t("overviewMap.zoomOffset")}
                min={OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.min}
                max={OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.max}
                step={1}
                value={[overviewMap.zoomOffset]}
                onValueChange={([value]: number[]) =>
                  setOverviewMap({ zoomOffset: value ?? overviewMap.zoomOffset })
                }
              />
            </div>

            {/* Position */}
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("overviewMap.positionLabel")}
              </span>
              <Select
                aria-label={t("overviewMap.positionLabel")}
                className="h-7 text-xs"
                value={overviewMap.position}
                onChange={(event) =>
                  setOverviewMap({
                    position: event.target.value as OverviewMapPosition,
                  })
                }
              >
                {POSITIONS.map((pos) => (
                  <option key={pos} value={pos}>
                    {t(`overviewMap.position.${pos}`)}
                  </option>
                ))}
              </Select>
            </label>
          </div>
        ) : null}

        {/* Interactive overview canvas + viewport rectangle */}
        <OverviewMapViewport
          mapControllerRef={mapControllerRef}
          mapReadyGeneration={mapReadyGeneration}
          width={overviewMap.width}
          height={overviewMap.height}
          zoomOffset={overviewMap.zoomOffset}
          styleUrl={effectiveStyleUrl}
          basemapVisible={usingCustomBasemap ? true : basemapVisible}
          basemapOpacity={usingCustomBasemap ? 1 : basemapOpacity}
          blankBackgroundColor={blankBackgroundColor}
          layers={overviewLayers}
        />
      </div>
    ),
    host,
  );
}

interface OverviewMapViewportProps {
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
  width: number;
  height: number;
  zoomOffset: number;
  styleUrl: string;
  basemapVisible: boolean;
  basemapOpacity: number;
  blankBackgroundColor: string | null;
  layers: ReturnType<typeof resolveOverviewMapLayers>;
}

function sameProjectedRect(
  a: ProjectedOverviewRect | null,
  b: ProjectedOverviewRect | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pointFallback === b.pointFallback &&
    Math.abs(a.x - b.x) < 0.25 &&
    Math.abs(a.y - b.y) < 0.25 &&
    Math.abs(a.width - b.width) < 0.25 &&
    Math.abs(a.height - b.height) < 0.25 &&
    Math.abs(a.centerX - b.centerX) < 0.25 &&
    Math.abs(a.centerY - b.centerY) < 0.25
  );
}

function OverviewMapViewport({
  mapControllerRef,
  mapReadyGeneration,
  width,
  height,
  zoomOffset,
  styleUrl,
  basemapVisible,
  basemapOpacity,
  blankBackgroundColor,
  layers,
}: OverviewMapViewportProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const overviewControllerRef = useRef<MapController | null>(null);
  const draggingRef = useRef(false);
  const [viewportRect, setViewportRect] = useState<ProjectedOverviewRect | null>(null);

  const zoomOffsetRef = useRef(zoomOffset);
  zoomOffsetRef.current = zoomOffset;
  const sizeRef = useRef({ width, height });
  sizeRef.current = { width, height };
  const basemapAppearanceRef = useRef({ visible: basemapVisible, opacity: basemapOpacity });
  basemapAppearanceRef.current = { visible: basemapVisible, opacity: basemapOpacity };

  const syncFromPrimary = useCallback(() => {
    const primary = mapControllerRef.current;
    const overview = overviewControllerRef.current;
    const overviewMap = overview?.getMap();
    if (!primary || !overview || !overviewMap) return;

    const primaryView = primary.readView();
    // Freeze overview camera recentering while the user drags across the
    // overview canvas so pointer unprojection does not chase a moving frame;
    // the viewport extent rectangle still updates live and the overview
    // recenters when the drag completes.
    if (!draggingRef.current) {
      const overviewZoom = Math.max(0, Math.min(20, primaryView.zoom + zoomOffsetRef.current));
      overview.applyView({
        center: primaryView.center,
        zoom: overviewZoom,
        bearing: 0,
        pitch: 0,
      });
    }

    const bounds = primary.getViewBounds();
    const rect = projectOverviewViewportRect(bounds, primaryView.center, sizeRef.current, (ll) =>
      overviewMap.project(ll),
    );
    setViewportRect((prev) => (sameProjectedRect(prev, rect) ? prev : rect));
  }, [mapControllerRef]);

  // Mount the lightweight overview MapLibre instance once while expanded.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || overviewControllerRef.current) return;

    const primary = mapControllerRef.current;
    const initialPrimaryView = primary?.readView() ?? useAppStore.getState().mapView;
    const initialZoom = Math.max(0, Math.min(20, initialPrimaryView.zoom + zoomOffsetRef.current));

    const mc = createMapController();
    const map = mc.init(container, {
      styleUrl,
      mapView: {
        center: initialPrimaryView.center,
        zoom: initialZoom,
        bearing: 0,
        pitch: 0,
      },
      controlVisibility: NO_CONTROLS,
      allowExternalBridge: false,
    });
    // Navigation is driven by clicking/dragging the overview overlay to move
    // the primary map rather than panning the overview canvas independently.
    map.dragPan.disable();
    map.scrollZoom.disable();
    map.doubleClickZoom.disable();
    map.boxZoom.disable();
    map.touchZoomRotate.disable();
    map.keyboard.disable();
    map.dragRotate.disable();

    overviewControllerRef.current = mc;
    map.on("load", () => {
      const appearance = basemapAppearanceRef.current;
      mc.setBasemapVisible(appearance.visible);
      mc.setBasemapOpacity(appearance.opacity);
      syncFromPrimary();
    });
    map.on("render", () => {
      const livePrimary = mapControllerRef.current;
      if (!livePrimary) return;
      const view = livePrimary.readView();
      const bounds = livePrimary.getViewBounds();
      const rect = projectOverviewViewportRect(bounds, view.center, sizeRef.current, (ll) =>
        map.project(ll),
      );
      setViewportRect((prev) => (sameProjectedRect(prev, rect) ? prev : rect));
    });
    syncFromPrimary();

    return () => {
      mc.destroy();
      overviewControllerRef.current = null;
    };
    // Mount once while expanded; reactive effects below update style, layers, size, and camera.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follow primary camera movement across any active renderer.
  useEffect(() => {
    const primary = mapControllerRef.current;
    if (!primary) return;
    syncFromPrimary();
    const offMove = primary.onCameraMove(syncFromPrimary);
    const offIdle = primary.onCameraIdle(syncFromPrimary);
    return () => {
      offMove();
      offIdle();
    };
  }, [mapControllerRef, mapReadyGeneration, zoomOffset, syncFromPrimary]);

  // Keep canvas dimensions in sync if width/height change.
  useEffect(() => {
    const map = overviewControllerRef.current?.getMap();
    if (!map) return;
    map.resize();
    syncFromPrimary();
  }, [width, height, syncFromPrimary]);

  // Sync overview layers whenever dataset mode, selected layers, or styles change.
  useEffect(() => {
    overviewControllerRef.current?.waitAndSyncLayers(layers);
  }, [layers]);

  // Sync basemap style & appearance.
  const prevStyleUrl = useRef(styleUrl);
  useEffect(() => {
    if (prevStyleUrl.current !== styleUrl) {
      prevStyleUrl.current = styleUrl;
      overviewControllerRef.current?.setStyle(styleUrl);
    }
  }, [styleUrl]);

  useEffect(() => {
    overviewControllerRef.current?.setBasemapVisible(basemapVisible);
  }, [basemapVisible]);

  useEffect(() => {
    overviewControllerRef.current?.setBasemapOpacity(basemapOpacity);
  }, [basemapOpacity]);

  useEffect(() => {
    overviewControllerRef.current?.setBlankBackgroundColor(blankBackgroundColor);
  }, [blankBackgroundColor]);

  const navigatePrimaryToPointer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, animate: boolean) => {
      const container = containerRef.current;
      const overviewMap = overviewControllerRef.current?.getMap();
      const primary = mapControllerRef.current;
      if (!container || !overviewMap || !primary) return;
      const rect = container.getBoundingClientRect();
      const lngLat = overviewMap.unproject([event.clientX - rect.left, event.clientY - rect.top]);
      const currentView = primary.readView();
      if (animate) {
        primary.easeToView({ ...currentView, center: [lngLat.lng, lngLat.lat] });
      } else {
        void primary.applyView({ ...currentView, center: [lngLat.lng, lngLat.lat] });
      }
    },
    [mapControllerRef],
  );

  return (
    <div
      className="relative cursor-crosshair select-none overflow-hidden bg-muted"
      style={{ width, height }}
      role="application"
      aria-label={t("overviewMap.canvasAriaLabel")}
      data-testid="overview-map-canvas"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        draggingRef.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        navigatePrimaryToPointer(event, true);
      }}
      onPointerMove={(event) => {
        if (!draggingRef.current) return;
        event.stopPropagation();
        navigatePrimaryToPointer(event, false);
      }}
      onPointerUp={(event) => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        syncFromPrimary();
      }}
      onPointerCancel={() => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        syncFromPrimary();
      }}
    >
      <div ref={containerRef} className="h-full w-full" />
      {viewportRect ? (
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full"
          width={width}
          height={height}
          aria-hidden="true"
        >
          {viewportRect.pointFallback ? (
            <circle
              cx={viewportRect.centerX}
              cy={viewportRect.centerY}
              r={4}
              fill="rgba(37, 99, 235, 0.35)"
              stroke="#2563eb"
              strokeWidth={1.75}
            />
          ) : (
            <rect
              x={viewportRect.x}
              y={viewportRect.y}
              width={viewportRect.width}
              height={viewportRect.height}
              fill="rgba(37, 99, 235, 0.18)"
              stroke="#2563eb"
              strokeWidth={1.75}
              rx={1}
            />
          )}
        </svg>
      ) : null}
    </div>
  );
}

// @refresh reset
import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { MapCanvas, rendererCapabilities } from "@geolibre/map";
import { useTranslation } from "react-i18next";
import { addRasterToMap, openRasterLayerPanel } from "@geolibre/plugins/maplibre-raster";
import {
  getGeometryEditTargetLayerId,
  subscribeGeometryEdit,
} from "@geolibre/plugins/geo-editor-state";
import { openRightPanel } from "@geolibre/plugins/runtime";
import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BROWSER_PANEL_ID, useRegisterBrowserPanel } from "../../hooks/useRegisterBrowserPanel";
import { COMMENTS_PANEL_ID, useRegisterCommentsPanel } from "../../hooks/useRegisterCommentsPanel";
import { useRegisterObiaPanel } from "../../hooks/useRegisterObiaPanel";
import { MountWhenOpened } from "./MountWhenOpened";
import { RightDockPortals } from "./RightDockPortals";
import { CommentMapOverlay } from "../comments/CommentMapOverlay";
import { useCommentTool } from "../comments/useCommentTool";
import { getIsMobileViewport } from "../../hooks/useIsMobileViewport";
import { useApplyTouchUiAttribute, useTouchUi } from "../../hooks/useTouchUi";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import { entryMenuOffered } from "../../lib/deployment-gates";
import { isMenuVisible } from "../../lib/ui-profile";
import { useProjectFileActions } from "../../hooks/useProjectFileActions";
import { useLiveMapUrl } from "../../hooks/useLiveMapUrl";
import { isEmbedded } from "../../hooks/embedHost";
import { useGpsTrackRecovery } from "../../hooks/useGpsTrackRecovery";
import { useProjectHistory } from "../../hooks/useProjectHistory";
import { useScreenshotReadiness } from "../../hooks/useScreenshotReadiness";
import i18n from "../../i18n";
import {
  createAppAPI,
  getPluginManager,
  useExternalPluginsReady,
  useProjectPluginTrust,
  useSwipeSplitViewExclusivity,
  useTimeSliderAutoClose,
} from "../../hooks/usePlugins";
import type { DataUrlLoadState } from "../../hooks/useDataUrlLoader";
import { wikipediaLang } from "../../lib/knowledge";
import { isMapClickModeActive } from "../../lib/map-click-modes";
import { isTauri } from "../../lib/is-tauri";
import { cancelLocalVectorTiles, hasNativeLocalVectorLayers } from "../../lib/native-local-engine";
import { bindNetcdfProfileSamplesToProject } from "../../lib/netcdf-profile-store";
import { useEmbedBridge } from "../../hooks/useEmbedBridge";
import { useRasterIdentify } from "../../hooks/useRasterIdentify";
import { useGlobalRasterIdentify } from "../../hooks/useGlobalRasterIdentify";
import { useNetcdfIdentify } from "../../hooks/useNetcdfIdentify";
import { useZarrIdentify } from "../../hooks/useZarrIdentify";
import { useTerrainRestore } from "../../hooks/useTerrainRestore";
import { useScriptControlRestore } from "../../hooks/useScriptControlRestore";
import { useProjectInteractionRestore } from "../../hooks/useProjectInteractionRestore";
import { useCogSpectralIdentify } from "../../hooks/useCogSpectralIdentify";
import { useRasterViewportStretch } from "../../hooks/useRasterViewportStretch";
import {
  useAutoCollapsedPanel,
  useReplaceLayersPanelId,
  useReplaceStylePanelId,
} from "../../hooks/useRightPanels";
import { BoundsRestrictionIndicator } from "./BoundsRestrictionIndicator";
import { OfflineMapIndicator } from "./OfflineMapIndicator";
import { OffscreenFeatureArrows } from "../map/OffscreenFeatureArrows";
import { CollaborationStatusBadge } from "./CollaborationStatusBadge";
import { CollabFeatureConflictsDialog } from "./CollabFeatureConflictsDialog";
import { useCollaboration } from "../../hooks/useCollaboration";
import { MapModeBanner } from "./MapModeBanner";
import { QuickAnalysisBanner } from "./QuickAnalysisBanner";
import { NetcdfSampleMarkers } from "./NetcdfSampleMarkers";
import { NetcdfCubeSetupDialog } from "./NetcdfCubeSetupDialog";
import { NetcdfProfileWindow } from "./NetcdfProfileWindow";
import {
  getAlongTrackProfileLayerId,
  subscribeAlongTrackProfile,
} from "../../lib/along-track-profile-store";
import { useCogoTool } from "../../lib/cogo-store";
import { useNavigationTool } from "../../lib/navigation/store";
import { hasElevationConsent } from "../../lib/elevation-consent";
import { useLineOfSightTool } from "../../lib/line-of-sight-store";
import { getNetcdfCubeState, subscribeNetcdfCube } from "../../lib/netcdf-cube-store";
import { FloorPickerPanel } from "../floor-picker/FloorPickerPanel";
import { OverviewMapPanel } from "./OverviewMapPanel";
import {
  AlongTrackProfileWindow,
  BasemapExtractPanel,
  CogoTracePanel,
  CollaborateDialog,
  LazyDialogMount,
  LineOfSightPanel,
  MapLegendPanel,
  NavigationPanel,
  NetcdfCubeWindow,
  OfflineDataPackagePanel,
  PixelTimeSeriesControl,
  RasterSubsetPanel,
  StreamingLayers,
} from "./toolbar/LazyDialogs";
import { ensureOfflineDataPackageProtocol } from "../../lib/offline-data-package-protocol";
import { TerrainSettingsDialog } from "./TerrainSettingsDialog";
import { MapContextMenu } from "./MapContextMenu";
import { KnowledgeCardPanel } from "./KnowledgeCardPanel";
import { KnowledgeCardConsentDialog } from "./KnowledgeCardConsentDialog";
import { CvdPreview } from "./CvdPreview";
import { MapGrid } from "./MapGrid";
import { RemoteCursorsOverlay } from "./RemoteCursorsOverlay";
import { useCommandBridge } from "../../hooks/useCommandBridge";
import { useEmbedApi } from "../../hooks/useEmbedApi";
import { useJupyterRelay } from "../../hooks/useJupyterRelay";
import { useLiveMcpStartup } from "../../hooks/useLiveMcpStartup";
import { SectionErrorBoundary, SilentErrorBoundary } from "../common/error-boundaries";
import { LayerPanel } from "../panels/LayerPanel";
import { useLayerRefresh } from "../panels/layer-panel/useLayerRefresh";
import { ViewerLayerPanel } from "../panels/ViewerLayerPanel";
import { FloatingPanels } from "../panels/FloatingPanels";
import { SmartDropSummaryCard } from "../map/SmartDropSummaryCard";
import { DeferredPluginPanels } from "../panels/DeferredPluginPanels";
import { PluginRightPanel } from "../panels/PluginRightPanel";
import { StylePanel } from "../panels/StylePanel";
import { SharedSidebar } from "../panels/SharedSidebar";
import { Layers, SlidersHorizontal } from "lucide-react";
import { StoryMapComposeBar } from "../storymap/StoryMapComposeBar";
import { EmptyCanvasLauncher } from "./EmptyCanvasLauncher";
import { FloatingActionDock } from "./FloatingActionDock";
import { DesktopShellDialogs } from "./desktop-shell/DesktopShellDialogs";
import { serviceUrlParameter } from "../../lib/data-url";
import { isPixelTimeSeriesLayer } from "../../lib/pixel-time-series-layer";
import { isStreamingLayer } from "../../lib/streaming-layer";
import { chromeToggle } from "../../lib/layout-params";
import { projectUrlFromLocation } from "../../lib/project-url";
import { BottomPanels } from "./BottomPanels";
import { MobileBottomNav } from "./mobile/MobileBottomNav";
import { MobileMapOverlays } from "./mobile/MobileMapOverlays";
import { MobileShellSheets, useMobileShellState } from "./mobile/MobileShellSheets";
import { MobileStatusPill } from "./mobile/MobileStatusPill";
import { StatusBar } from "./StatusBar";
import { TopToolbar } from "./TopToolbar";
import type { LayoutOptions } from "../../hooks/useLayoutOptions";
import type { ThemeMode } from "../../hooks/useThemeMode";
import type { ProjectUrlLoadState } from "../../hooks/useProjectUrlLoader";
import { markLayerAsProcessingOutput } from "../../lib/processing-output";
import {
  ModelBuilderPanel,
  NotebookPanel,
  ObjectDetectionDialog,
  PrimaryArcgisCanvas,
  PrimaryCesiumCanvas,
  PrimaryMapboxCanvas,
  SegmentEverythingPanel,
  SelectByExpressionDialog,
  SelectByLocationDialog,
  SimilarFeaturesPanel,
  StyleManagerPanel,
} from "./desktopShellLazyPanels";
import { useCollabShareLinkAutoOpen } from "../../hooks/desktop-shell/useCollabShareLinkAutoOpen";
import { useDataUrlFit } from "../../hooks/desktop-shell/useDataUrlFit";
import { useDropStatus } from "../../hooks/desktop-shell/useDropStatus";
import { useUrlLoadErrorNotices } from "../../hooks/desktop-shell/useUrlLoadErrorNotices";
import { useWebglContextLossNotice } from "../../hooks/desktop-shell/useWebglContextLossNotice";
import { useFileDrop } from "../../hooks/desktop-shell/useFileDrop";
import { useIdentifyAllLabels } from "../../hooks/desktop-shell/useIdentifyAllLabels";
import { useKnowledgeLineOfSightExclusivity } from "../../hooks/desktop-shell/useKnowledgeLineOfSightExclusivity";
import { useMapDiagnosticEvents } from "../../hooks/desktop-shell/useMapDiagnosticEvents";
import { usePluginRegistryPrefetch } from "../../hooks/desktop-shell/usePluginRegistryPrefetch";
import { useProjectReadyMarkers } from "../../hooks/desktop-shell/useProjectReadyMarkers";
import { useProjectUrlSettled } from "../../hooks/desktop-shell/useProjectUrlSettled";
import { useKnowledgeCard } from "../../hooks/desktop-shell/useKnowledgeCard";
import { useLayerEditActions } from "../../hooks/desktop-shell/useLayerEditActions";
import { useIdentifyEditActions } from "../../hooks/desktop-shell/useIdentifyEditActions";
import { useLayerImport } from "../../hooks/desktop-shell/useLayerImport";
import { useMapControlLabels } from "../../hooks/desktop-shell/useMapControlLabels";
import { useMapFullscreenAttribute } from "../../hooks/desktop-shell/useMapFullscreenAttribute";
import { useNativeProjectOpenListener } from "../../hooks/desktop-shell/useNativeProjectOpenListener";
import { usePanelResize } from "../../hooks/desktop-shell/usePanelResize";
import { usePluginStateRestore } from "../../hooks/desktop-shell/usePluginStateRestore";
import { useStartupPanels } from "../../hooks/desktop-shell/useStartupPanels";
import { usePluginDeepLink } from "../../hooks/desktop-shell/usePluginDeepLink";
import { useRasterFileHandlers } from "../../hooks/desktop-shell/useRasterFileHandlers";
import { useRasterSubsetLayer } from "../../hooks/desktop-shell/useRasterSubsetLayer";
import { useRendererHandoff } from "../../hooks/desktop-shell/useRendererHandoff";
import { useRightPanelHost } from "../../hooks/desktop-shell/useRightPanelHost";
import { useTileProtocols } from "../../hooks/desktop-shell/useTileProtocols";
import { useTranslatedPluginLabels } from "../../hooks/desktop-shell/useTranslatedPluginLabels";
import { useViewerPluginGuard } from "../../hooks/desktop-shell/useViewerPluginGuard";
import { useReactiveDataflow } from "../../hooks/desktop-shell/useReactiveDataflow";
import { useDynamicalArrows } from "../../hooks/desktop-shell/useDynamicalArrows";
import { useWarehousePushdown } from "../../hooks/desktop-shell/useWarehousePushdown";

interface DesktopShellProps {
  layoutOptions: LayoutOptions;
  projectUrlLoadState?: ProjectUrlLoadState;
  dataUrlLoadState?: DataUrlLoadState;
  startupProjectSettled?: boolean;
  mapAppAPI: ReturnType<typeof createAppAPI> | null;
  themeMode: ThemeMode;
  onSetThemeMode?: (mode: ThemeMode) => void;
  onToggleThemeMode: () => void;
  onMapReady?: (app: ReturnType<typeof createAppAPI>) => void;
}

/** Whether the NetCDF cube window has a cube to read or show. */
const isNetcdfCubeRead = () => {
  const { layerId, readToken } = getNetcdfCubeState();
  return layerId !== null && readToken !== 0;
};

/** Whether a footprint layer is charted. */
const isAlongTrackProfileOpen = () => getAlongTrackProfileLayerId() !== null;

export function DesktopShell({
  layoutOptions,
  projectUrlLoadState,
  dataUrlLoadState,
  startupProjectSettled,
  mapAppAPI,
  themeMode,
  onSetThemeMode,
  onToggleThemeMode,
  onMapReady,
}: DesktopShellProps) {
  const { t } = useTranslation();
  const identifyRasterLayerAt = useGlobalRasterIdentify();
  const identifyAllLabels = useIdentifyAllLabels(t);
  const shellRef = useRef<HTMLDivElement>(null);
  const verticalResizeGuideRef = useRef<HTMLDivElement>(null);
  useTranslatedPluginLabels(t);
  useMapFullscreenAttribute(shellRef);
  const mapControllerRef = useRef<MapEngine | null>(null);

  useDataUrlFit(dataUrlLoadState, mapControllerRef);
  useReactiveDataflow(mapControllerRef);

  const projectHistory = useProjectHistory(mapControllerRef, {
    suppressRecoveryPrompt: layoutOptions.viewer,
    startupProjectSettled,
  });
  const [projectHistoryOpen, setProjectHistoryOpen] = useState(false);
  const {
    knowledgePlace,
    setKnowledgePlace,
    setPendingKnowledgePlace,
    knowledgeNoticeOpen,
    setKnowledgeNoticeOpen,
    handleExplorePlace,
    confirmKnowledgeConsent,
    handleKnowledgeFlyTo,
  } = useKnowledgeCard(mapControllerRef);
  useKnowledgeLineOfSightExclusivity(knowledgePlace, setKnowledgePlace);
  const [rasterSubsetLayer, setRasterSubsetLayer] = useRasterSubsetLayer();
  // The Offline Basemap Extract panel is a non-modal floating panel over the
  // map (so the map stays interactive for drawing a bbox), mounted here beside
  // the Raster Subset panel and opened from the Add Data menu in the toolbar.
  const [basemapExtractOpen, setBasemapExtractOpen] = useState(false);
  const [offlineDataPackageOpen, setOfflineDataPackageOpen] = useState(false);
  useEffect(() => {
    ensureOfflineDataPackageProtocol();
  }, []);
  const projectGeneration = useAppStore((s) => s.projectGeneration);
  const layerCount = useAppStore((s) => s.layers.length);
  const legendPanelVisible = useAppStore((s) => s.legend.panelVisible === true);
  const hasStreamingLayers = useAppStore((s) => s.layers.some(isStreamingLayer));
  const hasPixelTimeSeriesLayers = useAppStore((s) => s.layers.some(isPixelTimeSeriesLayer));
  // Register the Browser as a movable/dockable right panel; its body is portaled
  // into a dedicated content host (below) that the dock slots adopt.
  useRegisterBrowserPanel();
  useRegisterCommentsPanel();
  useRegisterObiaPanel();
  // One shared project-file-actions instance for both the toolbar and the
  // Browser panel, so their "open recent" calls coordinate their aborts (two
  // instances would race). Lifted here for the same reason as `collaboration`.
  const projectFiles = useProjectFileActions(mapControllerRef);
  const projectFilesRef = useRef(projectFiles);
  projectFilesRef.current = projectFiles;
  useNativeProjectOpenListener(projectFilesRef);
  const notebookOpen = useAppStore((s) => s.ui.notebookOpen);
  const storymapPresenting = useAppStore((s) => s.ui.storymapPresenting);
  // A plugin panel docks at one of four positions beside the Layers/Style
  // panels and the user steps it between them; the built-in panel on the docked
  // side collapses to its rail while the plugin panel is expanded next to it
  // (issue #712). The panel's width is owned here (per app instance) and shared
  // across the dock slots, so a user resize survives moving the panel without a
  // module-level global (which would leak across embeds).
  const autoCollapsedPanel = useAutoCollapsedPanel();
  // When set, a plugin panel is docked in a shared-rail mode and takes over the
  // Style (right) or Layers (left) sidebar surface (issue #765).
  const replaceStylePanelId = useReplaceStylePanelId();
  const replaceLayersPanelId = useReplaceLayersPanelId();
  const layerRefresh = useLayerRefresh({
    isCollapsed:
      layoutOptions.panelsHidden ||
      layoutOptions.viewer ||
      !layoutOptions.layerPanelVisible ||
      layoutOptions.panelsCollapsed ||
      storymapPresenting ||
      autoCollapsedPanel === "layers",
  });
  const enforceViewerPlugins = useViewerPluginGuard(layoutOptions, mapControllerRef);
  const {
    activePanelId,
    browserContentEl,
    commentsContentEl,
    dockContentEl,
    obiaContentEl,
    pluginPanelWidth,
    replaceLayersPanelIds,
    replaceStylePanelIds,
    setPluginPanelWidth,
  } = useRightPanelHost(layoutOptions);
  const geometryEditLayerId = useSyncExternalStore(
    subscribeGeometryEdit,
    getGeometryEditTargetLayerId,
  );
  const [mapReadyGeneration, setMapReadyGeneration] = useState(0);
  useDynamicalArrows(mapControllerRef, mapReadyGeneration);
  const { clearDropMessageLater, setCrsWarning, setDropError, setDropMessage } = useDropStatus();
  useUrlLoadErrorNotices(projectUrlLoadState?.error, dataUrlLoadState?.error);
  const mapAreaRef = useRef<HTMLElement>(null);
  useWebglContextLossNotice(mapAreaRef);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const externalPluginsReady = useExternalPluginsReady(mapControllerRef);
  // Gate plugin URLs carried inside an opened project behind an explicit trust
  // decision before any of their code is fetched or imported (#1062).
  const projectPluginTrust = useProjectPluginTrust();
  // Keep Layer Swipe and split view mutually exclusive (#844): entering a
  // multi-pane grid turns the swipe slider off.
  useSwipeSplitViewExclusivity(mapControllerRef);
  // Close a binding-opened Time Slider once the last temporal layer is gone
  // (#1512), so the dock does not linger over a map with no timeline.
  useTimeSliderAutoClose(mapControllerRef);
  // Live-collaboration session. Owned here (rather than in TopToolbar) so both
  // the Collaborate dialog and the on-canvas status badge share one socket, and
  // so the dialog stays mounted in toolbar-hidden layouts.
  const collaboration = useCollaboration(mapControllerRef, mapReadyGeneration);
  const collaborationSessionName = useAppStore((s) =>
    s.collaboration.isActive ? s.collaboration.selfName : null,
  );
  const commentTool = useCommentTool({
    mapControllerRef,
    collaboration,
    mapReadyGeneration,
    // A Directions or Reverse Geocode click places a waypoint or runs a
    // lookup; it must not also open the comment dialog (#3256).
    isMapClickModeActive: () => isMapClickModeActive(getPluginManager()),
  });
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const collaborateDialogOpen = useAppStore((s) => s.ui.collaborateDialogOpen);
  const setCollaborateDialogOpen = useAppStore((s) => s.setCollaborateDialogOpen);
  useCollabShareLinkAutoOpen(collaboration, setCollaborateDialogOpen);
  // Sync the project with an embedding host (the GeoLibre Jupyter widget) over
  // postMessage. Inert when the app is not embedded.
  useEmbedBridge(mapControllerRef);
  // Request/reply + event channel backing the Python scripting API (live
  // queries, processing, map events). Also inert when not embedded.
  useCommandBridge(mapControllerRef, mapReadyGeneration);
  // Runtime postMessage API for a third-party host page that frames the app
  // (fly to a record, highlight it, open a tool; selection/view/tool events back
  // out). Off unless the deployment configured GEOLIBRE_EMBED_ORIGINS.
  useEmbedApi(mapControllerRef, mapAppAPI, mapReadyGeneration);
  // Same scripting surface, reached over the desktop Jupyter server's relay and
  // the sidecar's Live MCP relay, so a kernel driven from an EXTERNAL client
  // (VS Code's Jupyter extension) or an MCP client can control the map too.
  // Inert until one of those servers is running.
  useJupyterRelay(mapControllerRef);
  // Starts the sidecar at launch when the user allowed Live MCP in Settings.
  useLiveMcpStartup();
  // Routes the Layers-panel Identify action to the raster pixel inspector for
  // COG layers (read band values on click). Inert until a COG is identified.
  useRasterIdentify();
  useNetcdfIdentify(mapControllerRef, mapReadyGeneration);
  useZarrIdentify(mapControllerRef, mapReadyGeneration);
  useCogSpectralIdentify(mapControllerRef, mapReadyGeneration);
  // The sampled pixels (markers + profile) those two hooks record live outside
  // the project, so New/Open and removing the inspected layer clear them here.
  useEffect(() => bindNetcdfProfileSamplesToProject(useAppStore), []);
  useRasterViewportStretch(mapControllerRef, mapReadyGeneration);
  useTerrainRestore(mapControllerRef, mapReadyGeneration, projectGeneration);
  const gpsTrackRecovery = useGpsTrackRecovery({
    enabled: !layoutOptions.viewer && layoutOptions.toolbarVisible && !isEmbedded(),
    suppressed: projectHistory.recovery !== null,
  });
  useWarehousePushdown(mapControllerRef, mapReadyGeneration);
  useScriptControlRestore(mapControllerRef, mapReadyGeneration, projectGeneration);
  useProjectInteractionRestore(mapControllerRef, mapReadyGeneration, projectGeneration);
  const { touchUi, mobileShell } = useTouchUi({
    compact: layoutOptions.compact,
    panelsHidden: layoutOptions.panelsHidden,
    viewer: layoutOptions.viewer,
  });
  useApplyTouchUiAttribute(
    (touchUi && !layoutOptions.compact && !layoutOptions.panelsHidden) || mobileShell,
  );
  const mobile = useMobileShellState(mobileShell);
  const { openMobileTab } = mobile;
  const lineOfSightOpen = useLineOfSightTool((s) => s.open);
  const cogoOpen = useCogoTool((s) => s.open);
  const navigationOpen = useNavigationTool((s) => s.open);
  const netcdfCubeOpen = useSyncExternalStore(subscribeNetcdfCube, isNetcdfCubeRead);
  const alongTrackProfileOpen = useSyncExternalStore(
    subscribeAlongTrackProfile,
    isAlongTrackProfileOpen,
  );
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const deploymentCapabilities = useAppStore((s) => s.deploymentCapabilities);

  const [stylePanelOpenRequest, setStylePanelOpenRequest] = useState(0);
  const openStylePanel = useCallback(() => {
    setStylePanelOpenRequest((request) => request + 1);
    if (mobileShell) openMobileTab("style");
  }, [mobileShell, openMobileTab]);
  const { shellStyle, startLayerPanelResize, startNotebookPanelResize, startStylePanelResize } =
    usePanelResize({ shellRef, verticalResizeGuideRef, layoutOptions, notebookOpen });
  const {
    handleCancelGeometryEdit,
    handleEditFeatureGeometry,
    handleMaterializeDuckDBLayer,
    handleToggleGeometryEdit,
  } = useLayerEditActions({
    mapControllerRef,
    setDropError,
    setDropMessage,
    clearDropMessageLater,
    t,
  });
  const identifyEditActions = useIdentifyEditActions({
    canEditLayer: collaboration.canEditLayer,
    editFeatureGeometry: handleEditFeatureGeometry,
    viewer: layoutOptions.viewer,
  });
  useLiveMapUrl(mapControllerRef);
  useTileProtocols();
  useRasterFileHandlers(mapControllerRef, t);
  usePluginRegistryPrefetch();
  const projectUrlSettled = useProjectUrlSettled(projectUrlLoadState);
  const restoredProjectGeneration = usePluginStateRestore({
    mapControllerRef,
    enforceViewerPlugins,
    externalPluginsReady,
    mapReadyGeneration,
    projectGeneration,
    projectUrlSettled,
  });
  useProjectReadyMarkers({
    projectGeneration,
    externalPluginsReady,
    pendingTrustCount: projectPluginTrust.pendingUrls.length,
    restoredProjectGeneration,
  });
  // After the restore above, so a `?url=` project's plugin state cannot close
  // what the link opened.
  const registryPluginLink = usePluginDeepLink({
    mapControllerRef,
    enforceViewerPlugins,
    layoutOptions,
    externalPluginsReady,
    mapReadyGeneration,
    projectUrlSettled,
  });
  useStartupPanels({
    mapControllerRef,
    viewer: layoutOptions.viewer,
    panelsHidden: layoutOptions.panelsHidden,
    externalPluginsReady,
    mapReadyGeneration,
    projectUrlSettled,
    startupProjectSettled,
  });

  const handleMapControllerReady = useCallback(() => {
    setMapReadyGeneration((generation) => generation + 1);
    onMapReady?.(createAppAPI(mapControllerRef));
  }, [onMapReady]);

  /**
   * Which engine draws the primary map area (issue #2217). `"cesium"` unmounts
   * `MapCanvas` in favour of the globe, so no `MapController` exists while it is
   * selected.
   */
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks which engine's canvas to mount
  const cesiumPrimary = primaryRenderer === "cesium";
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks which engine's canvas to mount
  const mapboxPrimary = primaryRenderer === "mapbox";
  // eslint-disable-next-line local/no-renderer-kind-checks -- picks which engine's canvas to mount
  const arcgisPrimary = primaryRenderer === "arcgis";
  useScreenshotReadiness(
    mapControllerRef,
    mapReadyGeneration,
    externalPluginsReady,
    projectUrlLoadState?.status === "loading" || dataUrlLoadState?.status === "loading",
    projectUrlLoadState?.error ?? dataUrlLoadState?.error ?? null,
    // No MapLibre map to poll for loaded tiles; readiness waits on the engine.
    !rendererCapabilities(primaryRenderer).nativeMapInstance,
  );
  useRendererHandoff({
    primaryRenderer,
    setMapReadyGeneration,
    setRasterSubsetLayer,
    setBasemapExtractOpen,
  });
  useMapControlLabels(mapControllerRef, mapReadyGeneration, t);

  // Actively interrupt stale in-flight Rust `local-vector://` SQLite/DuckDB
  // tile queries on `movestart`/`zoomstart` while any native local vector tile
  // layer is loaded, and repair any still-visible source that received an HTTP
  // 408 cancellation once movement settles (`moveend`).
  useEffect(() => {
    if (!isTauri()) return;
    const map = mapControllerRef.current?.getMap();
    if (!map) return;
    const cancelledSources = new Set<string>();
    const onCancelMove = () => {
      if (!hasNativeLocalVectorLayers(useAppStore.getState().layers)) return;
      void cancelLocalVectorTiles().catch(() => {});
    };
    const onError = (event: unknown) => {
      if (!event || typeof event !== "object") return;
      const sourceId =
        "sourceId" in event && typeof event.sourceId === "string" ? event.sourceId : undefined;
      const error = "error" in event ? event.error : undefined;
      const status =
        error && typeof error === "object" && "status" in error && typeof error.status === "number"
          ? error.status
          : undefined;
      if (sourceId && status === 408) {
        cancelledSources.add(sourceId);
      }
    };
    const onMoveEnd = () => {
      if (cancelledSources.size === 0) return;
      const toRecover = [...cancelledSources];
      cancelledSources.clear();
      for (const sourceId of toRecover) {
        const source = map.getSource(sourceId) as
          | { tiles?: string[]; setTiles?: (tiles: string[]) => void }
          | undefined;
        if (
          source &&
          typeof source.setTiles === "function" &&
          Array.isArray(source.tiles) &&
          source.tiles.some(
            (url) =>
              typeof url === "string" &&
              (url.startsWith("local-vector://") ||
                url.startsWith("http://local-vector.localhost/")),
          )
        ) {
          source.setTiles([...source.tiles]);
        }
      }
    };
    map.on("movestart", onCancelMove);
    map.on("zoomstart", onCancelMove);
    map.on("error", onError);
    map.on("moveend", onMoveEnd);
    return () => {
      map.off("movestart", onCancelMove);
      map.off("zoomstart", onCancelMove);
      map.off("error", onError);
      map.off("moveend", onMoveEnd);
    };
  }, [mapReadyGeneration]);

  const handleMapDiagnosticEvent = useMapDiagnosticEvents(t);

  const { addDroppedPhotos, addDroppedRasters, addFilePath, finishDrop } = useLayerImport({
    mapControllerRef,
    setDropError,
    setDropMessage,
    setCrsWarning,
    viewer: layoutOptions.viewer,
    t,
  });
  const { handleDragEnter, handleDragLeave, handleDragOver, handleDrop, isDraggingFiles } =
    useFileDrop({
      layoutOptions,
      mapControllerRef,
      projectFilesRef,
      setDropError,
      setDropMessage,
      setCrsWarning,
      clearDropMessageLater,
      finishDrop,
      addDroppedRasters,
      addDroppedPhotos,
      t,
    });

  const bottomPanels = (
    <BottomPanels
      attributePanelVisible={layoutOptions.attributePanelVisible}
      mapControllerRef={mapControllerRef}
      layerRefresh={layerRefresh}
      mobileShell={mobileShell}
    />
  );

  const mobileCanAddData = entryMenuOffered("addData", {
    viewer: layoutOptions.viewer,
    capabilities: deploymentCapabilities,
    menuVisible: isMenuVisible(uiProfile, "addData"),
  });

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- app-wide file drop zone; Add Data menu provides the keyboard path
    <div
      ref={shellRef}
      data-testid="desktop-shell"
      data-mobile-shell={mobileShell ? "true" : undefined}
      className="relative flex h-full min-w-0 flex-col overflow-hidden bg-background"
      style={shellStyle}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {layoutOptions.toolbarVisible ? (
        <SectionErrorBoundary label="Toolbar" displayName={t("shell.section.toolbar")}>
          <TopToolbar
            compact={layoutOptions.compact}
            mapControllerRef={mapControllerRef}
            mapReadyGeneration={mapReadyGeneration}
            showLabels={layoutOptions.toolbarLabels}
            showProjectInfo={layoutOptions.showProjectInfo}
            themeMode={themeMode}
            collaboration={collaboration}
            projectFiles={projectFiles}
            onOpenDiagnostics={() => setDiagnosticsOpen(true)}
            onOpenProjectHistory={() => {
              projectHistory.clearRestoreError();
              void projectHistory.refresh();
              setProjectHistoryOpen(true);
            }}
            onToggleThemeMode={onToggleThemeMode}
            onOpenBasemapExtract={() => setBasemapExtractOpen(true)}
            onOpenOfflineDataPackage={() => setOfflineDataPackageOpen(true)}
            onAddComment={commentTool.toggleTool}
            onAddFilePath={addFilePath}
            viewer={layoutOptions.viewer}
            mobileShell={mobileShell}
            activeMobileTab={mobile.activeMobileTab}
            onSelectMobileTab={mobile.handleSelectMobileTab}
            mobileSheetHostEl={mobile.mobileSheetHostEl}
          />
        </SectionErrorBoundary>
      ) : null}
      <div
        ref={mobile.setMobileSheetHostEl}
        data-workspace-row=""
        className="relative flex min-h-0 flex-1 flex-col md:flex-row"
      >
        <RightDockPortals
          activePanelId={activePanelId}
          layoutOptions={layoutOptions}
          mapControllerRef={mapControllerRef}
          hosts={{ browser: browserContentEl, comments: commentsContentEl, obia: obiaContentEl }}
          browser={{
            onOpenRecentProject: projectFiles.handleOpenRecent,
            onAddFilePath: addFilePath,
          }}
          comments={{
            collaboration,
            onActivateCommentTool: commentTool.toggleTool,
            isCommentToolActive: commentTool.isActive,
            onShowResolvedChange: setShowResolvedComments,
            selectedCommentId,
            onClearSelectedComment: () => setSelectedCommentId(null),
          }}
        />
        {/* Map-only / hidden-panels embeds show nothing but the map: skip the
            whole left side-dock (Layers, plugin panels, and the shared rail that
            hosts the Browser entry), not just the built-in Layers panel. In
            mobileShell mode, Layers and plugins are hosted in BottomSheet instead. */}
        {layoutOptions.panelsHidden || mobileShell ? null : (
          <>
            {/* The positional plugin docks flank whichever middle surface the
                Layers side shows (the shared rail or the standalone Layers
                panel): a panel moved to left/right-of-layers must stay
                reachable while a shared-rail panel such as the Browser is
                open. */}
            {!layoutOptions.viewer ? (
              <SectionErrorBoundary
                label="Plugin panel (left of Layers)"
                displayName={t("shell.section.pluginPanelLeftOfLayers")}
              >
                <PluginRightPanel
                  dock="left-of-layers"
                  contentEl={dockContentEl}
                  width={pluginPanelWidth}
                  onWidthChange={setPluginPanelWidth}
                />
              </SectionErrorBoundary>
            ) : null}
            {replaceLayersPanelId && !layoutOptions.viewer ? (
              // Shared-rail mode on the Layers (left) side: the plugin panel shares
              // the Layers sidebar surface, so a single rail lists both the workbench
              // and Layers instead of the built-in panel standing on its own.
              <SectionErrorBoundary
                label="Shared left sidebar"
                displayName={t("shell.section.sharedLeftSidebar")}
              >
                <SharedSidebar
                  key={replaceLayersPanelId}
                  side="layers"
                  pluginId={replaceLayersPanelId}
                  additionalPanelIds={replaceLayersPanelIds}
                  pluginContentEl={dockContentEl}
                  pluginWidth={pluginPanelWidth}
                  onPluginWidthChange={setPluginPanelWidth}
                  builtinVisible={layoutOptions.layerPanelVisible}
                  builtinTitle={t("sharedRail.layers")}
                  builtinIcon={<Layers className="h-4 w-4" />}
                  // The Browser docks here on by default but must not bury Layers:
                  // start with Layers expanded and Browser a collapsed rail entry.
                  // On a phone-width viewport both start collapsed (panels overlay
                  // there), matching the mobile "panels default collapsed" behavior.
                  initialBuiltinExpanded={
                    replaceLayersPanelId === BROWSER_PANEL_ID &&
                    !getIsMobileViewport() &&
                    !layoutOptions.panelsCollapsed
                  }
                  // The story-map presentation is the only standalone Layers
                  // autoCollapse trigger (the notebook collapses Style, not Layers).
                  forceBuiltinCollapsed={storymapPresenting}
                  renderBuiltin={({ collapsed, onCollapsedChange }) => (
                    <LayerPanel
                      refresh={layerRefresh}
                      themeMode={themeMode}
                      mapControllerRef={mapControllerRef}
                      collaborationApi={collaboration}
                      onResizeStart={startLayerPanelResize}
                      geometryEditLayerId={geometryEditLayerId}
                      onToggleGeometryEdit={handleToggleGeometryEdit}
                      onCancelGeometryEdit={handleCancelGeometryEdit}
                      onMaterializeDuckDBLayer={handleMaterializeDuckDBLayer}
                      onOpenRasterStylePanel={() =>
                        openRasterLayerPanel(createAppAPI(mapControllerRef))
                      }
                      onOpenStylePanel={
                        layoutOptions.stylePanelVisible ? openStylePanel : undefined
                      }
                      onOpenRasterSubset={setRasterSubsetLayer}
                      collapsed={collapsed}
                      onCollapsedChange={onCollapsedChange}
                      hideOwnRail
                    />
                  )}
                />
              </SectionErrorBoundary>
            ) : layoutOptions.layerPanelVisible ? (
              <SectionErrorBoundary label="Layer panel" displayName={t("shell.section.layerPanel")}>
                {layoutOptions.viewer ? (
                  <ViewerLayerPanel
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                  />
                ) : (
                  <LayerPanel
                    refresh={layerRefresh}
                    themeMode={themeMode}
                    mapControllerRef={mapControllerRef}
                    collaborationApi={collaboration}
                    onResizeStart={startLayerPanelResize}
                    geometryEditLayerId={geometryEditLayerId}
                    onToggleGeometryEdit={handleToggleGeometryEdit}
                    onCancelGeometryEdit={handleCancelGeometryEdit}
                    onMaterializeDuckDBLayer={handleMaterializeDuckDBLayer}
                    onOpenRasterStylePanel={() =>
                      openRasterLayerPanel(createAppAPI(mapControllerRef))
                    }
                    onOpenStylePanel={layoutOptions.stylePanelVisible ? openStylePanel : undefined}
                    onOpenRasterSubset={setRasterSubsetLayer}
                    autoCollapse={
                      storymapPresenting ||
                      layoutOptions.panelsCollapsed ||
                      autoCollapsedPanel === "layers"
                    }
                  />
                )}
              </SectionErrorBoundary>
            ) : null}
            {!layoutOptions.viewer ? (
              <SectionErrorBoundary
                label="Plugin panel (right of Layers)"
                displayName={t("shell.section.pluginPanelRightOfLayers")}
              >
                <PluginRightPanel
                  dock="right-of-layers"
                  contentEl={dockContentEl}
                  width={pluginPanelWidth}
                  onWidthChange={setPluginPanelWidth}
                />
              </SectionErrorBoundary>
            ) : null}
          </>
        )}
        {/* The map column always wraps <main>, so toggling where the bottom
            panels sit never remounts the map. */}
        <div
          data-map-column=""
          className={`flex min-w-0 flex-1 flex-col ${
            layoutOptions.compact ? "min-h-0" : "md:min-h-0"
          }`}
        >
          <main
            ref={mapAreaRef}
            // `isolate` creates a stacking context so map-panel z-indexes (up to 10000) stay below body-portaled dialogs. See #451.
            className={`relative isolate min-w-0 flex-1 overflow-hidden ${
              layoutOptions.compact ? "min-h-0" : "min-h-72 md:min-h-0"
            }`}
          >
            {/* Visually-hidden page title: gives the document the single
              top-level heading that assistive tech (and the axe
              `page-has-heading-one` check) expect, without altering the
              chrome-free visual layout. Placed inside the main landmark so it
              is not flagged as content outside a landmark. */}
            <h1 className="sr-only">{t("shell.workspaceTitle")}</h1>
            <SectionErrorBoundary
              label="Map"
              displayName={t("shell.section.map")}
              fallbackClassName="h-full w-full"
              // Switching renderer clears a failed engine load without Retry.
              resetKeys={[primaryRenderer]}
            >
              {/* Color vision preview filters the map canvases in every pane. */}
              <CvdPreview>
                <MapGrid>
                  {/* The primary map area is one renderer or the other (#2217).
                  Everything below that takes `mapControllerRef` is MapLibre-only
                  — it drives a `MapController` that the globe does not have — so
                  it mounts with the 2D map and stays unmounted on the globe,
                  where `PrimaryCesiumCanvas` explains the absence. Renderer-
                  neutral, store-driven overlays sit outside the branch and are
                  available under either engine. */}
                  {mapboxPrimary ? (
                    <PrimaryMapboxCanvas
                      canUseRemoteElevation={hasElevationConsent}
                      engineRef={mapControllerRef}
                      identifyAllLabels={identifyAllLabels}
                      identifyRasterLayerAt={identifyRasterLayerAt}
                      identifyEditActions={identifyEditActions}
                      onEngineReady={handleMapControllerReady}
                      onMapDiagnosticEvent={handleMapDiagnosticEvent}
                    />
                  ) : arcgisPrimary ? (
                    <PrimaryArcgisCanvas
                      canUseRemoteElevation={hasElevationConsent}
                      engineRef={mapControllerRef}
                      identifyAllLabels={identifyAllLabels}
                      identifyRasterLayerAt={identifyRasterLayerAt}
                      onEngineReady={handleMapControllerReady}
                      onMapDiagnosticEvent={handleMapDiagnosticEvent}
                    />
                  ) : cesiumPrimary ? (
                    <PrimaryCesiumCanvas
                      engineRef={mapControllerRef}
                      onEngineReady={handleMapControllerReady}
                      onMapDiagnosticEvent={handleMapDiagnosticEvent}
                    />
                  ) : (
                    <>
                      <MapCanvas
                        canUseRemoteElevation={hasElevationConsent}
                        controllerRef={mapControllerRef}
                        identifyAllLabels={identifyAllLabels}
                        identifyRasterLayerAt={identifyRasterLayerAt}
                        identifyEditActions={identifyEditActions}
                        onMapDiagnosticEvent={handleMapDiagnosticEvent}
                        onControllerReady={handleMapControllerReady}
                      />
                      <MountWhenOpened isOpen={(ui) => ui.objectDetectionOpen}>
                        <Suspense fallback={null}>
                          <ObjectDetectionDialog mapControllerRef={mapControllerRef} />
                        </Suspense>
                      </MountWhenOpened>
                      <MountWhenOpened isOpen={(ui) => ui.segmentEverythingOpen}>
                        <Suspense fallback={null}>
                          <SegmentEverythingPanel
                            mapControllerRef={mapControllerRef}
                            mapReadyGeneration={mapReadyGeneration}
                          />
                        </Suspense>
                      </MountWhenOpened>
                    </>
                  )}
                  {/* Renderer-neutral: these use the store or `MapEngine`, so they
                  stay available on every renderer. */}
                  <MapModeBanner mapControllerRef={mapControllerRef} />
                  <LazyDialogMount open={hasStreamingLayers}>
                    <StreamingLayers />
                  </LazyDialogMount>
                  <LazyDialogMount open={hasPixelTimeSeriesLayers}>
                    <PixelTimeSeriesControl
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <NetcdfSampleMarkers
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                  />
                  {/* Its own boundary: the cube window builds a `WebGLRenderer`,
                  whose constructor throws outright when the browser or driver
                  gives it no context. Sharing the map's boundary would turn a
                  failure to draw one panel into the loss of the whole map. */}
                  <SilentErrorBoundary label="NetCDF 3D cube">
                    <LazyDialogMount open={netcdfCubeOpen}>
                      <NetcdfCubeWindow mapControllerRef={mapControllerRef} />
                    </LazyDialogMount>
                  </SilentErrorBoundary>
                  <NetcdfCubeSetupDialog mapControllerRef={mapControllerRef} />
                  <RemoteCursorsOverlay
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                  />
                  <CommentMapOverlay
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                    onSelectComment={(commentId) => {
                      setSelectedCommentId(commentId);
                      openRightPanel(COMMENTS_PANEL_ID);
                    }}
                    showResolved={showResolvedComments}
                  />
                  {/* Isolate the collaboration badge in its own boundary: it renders
                  over the map, so a fault here must never take down the map. */}
                  <SilentErrorBoundary label="Collaboration status">
                    <CollaborationStatusBadge
                      api={collaboration}
                      mapControllerRef={mapControllerRef}
                    />
                  </SilentErrorBoundary>
                  <LazyDialogMount open={legendPanelVisible}>
                    <MapLegendPanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <SilentErrorBoundary label="Overview map">
                    <OverviewMapPanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </SilentErrorBoundary>
                  <SilentErrorBoundary label="Floor picker">
                    <FloorPickerPanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </SilentErrorBoundary>
                  <MapContextMenu
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                    onExplorePlace={handleExplorePlace}
                  />
                  <LazyDialogMount open={lineOfSightOpen}>
                    <LineOfSightPanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <LazyDialogMount open={cogoOpen}>
                    <CogoTracePanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <LazyDialogMount open={navigationOpen}>
                    <NavigationPanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <KnowledgeCardPanel
                    place={knowledgePlace}
                    lang={wikipediaLang(i18n.language)}
                    onClose={() => setKnowledgePlace(null)}
                    onFlyTo={handleKnowledgeFlyTo}
                  />
                  <StoryMapComposeBar
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                  />
                  <TerrainSettingsDialog mapControllerRef={mapControllerRef} />
                  <LazyDialogMount open={rasterSubsetLayer !== null}>
                    <RasterSubsetPanel
                      layer={rasterSubsetLayer}
                      onClose={() => setRasterSubsetLayer(null)}
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <LazyDialogMount open={basemapExtractOpen}>
                    <BasemapExtractPanel
                      open={basemapExtractOpen}
                      onClose={() => setBasemapExtractOpen(false)}
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <LazyDialogMount open={offlineDataPackageOpen}>
                    <OfflineDataPackagePanel
                      open={offlineDataPackageOpen}
                      onClose={() => setOfflineDataPackageOpen(false)}
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                    />
                  </LazyDialogMount>
                  <SilentErrorBoundary label="Empty canvas launcher">
                    <EmptyCanvasLauncher
                      mapControllerRef={mapControllerRef}
                      themeMode={themeMode}
                      addDataReady={
                        !rendererCapabilities(primaryRenderer).deferredEngineReady ||
                        mapControllerRef.current?.kind === primaryRenderer
                      }
                      onSetThemeMode={(mode) => {
                        if (onSetThemeMode) {
                          onSetThemeMode(mode);
                        } else if (mode !== themeMode) {
                          onToggleThemeMode();
                        }
                      }}
                      hidden={
                        mobileShell ||
                        layoutOptions.viewer ||
                        layoutOptions.panelsHidden ||
                        !layoutOptions.toolbarVisible ||
                        storymapPresenting ||
                        startupProjectSettled === false ||
                        (projectUrlLoadState !== undefined &&
                          projectUrlLoadState.status !== "idle") ||
                        (dataUrlLoadState !== undefined && dataUrlLoadState.status !== "idle") ||
                        (typeof window !== "undefined" &&
                          (Boolean(projectUrlFromLocation()) ||
                            Boolean(serviceUrlParameter(window.location.search))))
                      }
                    />
                  </SilentErrorBoundary>
                  <SilentErrorBoundary label="Floating action dock">
                    <FloatingActionDock
                      mapControllerRef={mapControllerRef}
                      themeMode={themeMode}
                      addDataReady={
                        !rendererCapabilities(primaryRenderer).deferredEngineReady ||
                        mapControllerRef.current?.kind === primaryRenderer
                      }
                      stylePanelFixedByUrl={
                        layoutOptions.panelsHidden ||
                        (typeof window !== "undefined" &&
                          chromeToggle(
                            new URLSearchParams(window.location.search),
                            "stylePanel",
                          ) !== undefined)
                      }
                      stylePanelEffectiveVisible={layoutOptions.stylePanelVisible}
                      onSetThemeMode={(mode) => {
                        if (onSetThemeMode) {
                          onSetThemeMode(mode);
                        } else if (mode !== themeMode) {
                          onToggleThemeMode();
                        }
                      }}
                      hidden={
                        mobileShell ||
                        layoutOptions.viewer ||
                        layoutOptions.panelsHidden ||
                        !layoutOptions.toolbarVisible ||
                        storymapPresenting
                      }
                    />
                  </SilentErrorBoundary>
                  <BoundsRestrictionIndicator />
                  <OfflineMapIndicator
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                  />
                  <OffscreenFeatureArrows
                    mapControllerRef={mapControllerRef}
                    mapReadyGeneration={mapReadyGeneration}
                  />
                  <QuickAnalysisBanner />
                  <NetcdfProfileWindow />
                  <LazyDialogMount open={alongTrackProfileOpen}>
                    <AlongTrackProfileWindow mapControllerRef={mapControllerRef} />
                  </LazyDialogMount>
                  <MountWhenOpened isOpen={(ui) => ui.styleManagerOpen}>
                    <Suspense fallback={null}>
                      <StyleManagerPanel />
                    </Suspense>
                  </MountWhenOpened>
                </MapGrid>
              </CvdPreview>
            </SectionErrorBoundary>
            <SectionErrorBoundary
              label="Plugin floating panels"
              displayName={t("shell.section.pluginFloatingPanels")}
            >
              <FloatingPanels mobileSheet={mobileShell} />
              {!layoutOptions.viewer ? <SmartDropSummaryCard /> : null}
            </SectionErrorBoundary>
            {/* Mounted inside the map area (like FloatingPanels) so the canvas
              floats over the map and drag-clamps to it, not to the whole
              window — the user keeps their layers in view while building. */}
            <SectionErrorBoundary
              label="Model Builder"
              displayName={t("shell.section.modelBuilder")}
            >
              <MountWhenOpened isOpen={(ui) => ui.modelBuilderOpen}>
                <Suspense fallback={null}>
                  <ModelBuilderPanel
                    mapControllerRef={mapControllerRef}
                    onAddRaster={async (bytes, name, fileName) => {
                      // Same Uint8Array -> BlobPart cast as ProcessingDialog below.
                      const file = new File([bytes as BlobPart], fileName ?? `${name}.tif`, {
                        type: "image/tiff",
                      });
                      const id = await addRasterToMap(createAppAPI(mapControllerRef), file, {
                        name,
                      });
                      markLayerAsProcessingOutput(id);
                    }}
                    onAddRasterUrl={(url, name) =>
                      addRasterToMap(createAppAPI(mapControllerRef), url, { name })
                    }
                  />
                </Suspense>
              </MountWhenOpened>
            </SectionErrorBoundary>
            {/* Mounted here (inside the map area, like FloatingPanels) so the
              selection panels anchor to the map canvas's top-left corner and
              drag-clamp to the map, not the whole window (#1314). */}
            <SectionErrorBoundary
              label="Selection panels"
              displayName={t("shell.section.selectionPanels")}
            >
              <MountWhenOpened isOpen={(ui) => ui.selectByExpressionOpen}>
                <Suspense fallback={null}>
                  <SelectByExpressionDialog canEditLayer={collaboration.canEditLayer} />
                </Suspense>
              </MountWhenOpened>
              <MountWhenOpened isOpen={(ui) => ui.selectByLocationOpen}>
                <Suspense fallback={null}>
                  <SelectByLocationDialog />
                </Suspense>
              </MountWhenOpened>
              <MountWhenOpened isOpen={(ui) => ui.similarFeaturesOpen}>
                <Suspense fallback={null}>
                  <SimilarFeaturesPanel mapControllerRef={mapControllerRef} />
                </Suspense>
              </MountWhenOpened>
            </SectionErrorBoundary>
            <DeferredPluginPanels
              mapControllerRef={mapControllerRef}
              mapReadyGeneration={mapReadyGeneration}
            />
            <KnowledgeCardConsentDialog
              open={knowledgeNoticeOpen}
              onOpenChange={(open) => {
                setKnowledgeNoticeOpen(open);
                // Clear the paired pending place when the notice is dismissed
                // (Cancel/Escape/overlay), mirroring dismissRoutingNotice so no
                // stale target lingers. Confirm sets the place before this runs.
                if (!open) setPendingKnowledgePlace(null);
              }}
              onConfirm={confirmKnowledgeConsent}
            />
            {/* Rendered here (not in TopToolbar) so the dialog the status badge
              reopens stays mounted even in toolbar-hidden layouts (#754). */}
            {collaboration.enabled && (
              <>
                <LazyDialogMount open={collaborateDialogOpen}>
                  <CollaborateDialog
                    open={collaborateDialogOpen}
                    onOpenChange={setCollaborateDialogOpen}
                    api={collaboration}
                  />
                </LazyDialogMount>
                <CollabFeatureConflictsDialog
                  open={collaboration.conflictsDialogOpen ?? false}
                  onOpenChange={(open) => collaboration.setConflictsDialogOpen?.(open)}
                  api={collaboration}
                  mapControllerRef={mapControllerRef}
                />
              </>
            )}
            {touchUi ? <MobileMapOverlays mapControllerRef={mapControllerRef} /> : null}
          </main>
          {mobileShell && layoutOptions.statusBarVisible ? (
            <MobileStatusPill
              engineRef={mapControllerRef}
              onOpenDiagnostics={() => setDiagnosticsOpen(true)}
            />
          ) : null}
          {!mobileShell && layoutOptions.bottomPanelsUnderMap ? bottomPanels : null}
        </div>
        {/* Same as the left dock: a map-only / hidden-panels embed skips the
            entire right side-dock (Style, plugin panels, and their shared rail).
            In mobileShell mode these are routed into the unified BottomSheet. */}
        {layoutOptions.panelsHidden || layoutOptions.viewer || mobileShell ? null : (
          <>
            {/* Shared-rail panels such as Comments must not remove the ordinary
                positional docks: enabled Web Services panels still live in
                left/right-of-style and need their vertical rail entries. Both
                flank whichever middle surface applies, so they are rendered
                once here rather than duplicated per branch. */}
            <SectionErrorBoundary
              label="Plugin panel (left of Style)"
              displayName={t("shell.section.pluginPanelLeftOfStyle")}
            >
              <PluginRightPanel
                dock="left-of-style"
                contentEl={dockContentEl}
                width={pluginPanelWidth}
                onWidthChange={setPluginPanelWidth}
              />
            </SectionErrorBoundary>
            {replaceStylePanelId ? (
              <SectionErrorBoundary
                label="Shared right sidebar"
                displayName={t("shell.section.sharedRightSidebar")}
              >
                <SharedSidebar
                  // Key by the active panel id so switching between two replace-style
                  // plugins remounts the sidebar, resetting its per-panel local state
                  // (the Style opt-in) rather than carrying the previous plugin over.
                  key={replaceStylePanelId}
                  side="style"
                  pluginId={replaceStylePanelId}
                  additionalPanelIds={replaceStylePanelIds}
                  pluginContentEl={dockContentEl}
                  pluginWidth={pluginPanelWidth}
                  onPluginWidthChange={setPluginPanelWidth}
                  builtinVisible={layoutOptions.stylePanelVisible}
                  builtinTitle={t("sharedRail.style")}
                  builtinIcon={<SlidersHorizontal className="h-4 w-4" />}
                  // Mirror the standalone Style panel's autoCollapse triggers so the
                  // notebook / story-map presentation collapses Style here too.
                  // `autoCollapsedPanel` is omitted because it is always null in a
                  // shared-rail mode (the panel is the sole active one).
                  forceBuiltinCollapsed={notebookOpen || storymapPresenting}
                  renderBuiltin={({ collapsed, onCollapsedChange }) => (
                    <StylePanel
                      mapControllerRef={mapControllerRef}
                      mapReadyGeneration={mapReadyGeneration}
                      onResizeStart={startStylePanelResize}
                      openRequest={stylePanelOpenRequest}
                      collapsed={collapsed}
                      onCollapsedChange={onCollapsedChange}
                      // Controlled mode ignores autoCollapse for collapsing (the
                      // rail owns that via forceBuiltinCollapsed); it is passed so
                      // a layer selection cannot expand Style over the notebook.
                      autoCollapse={notebookOpen || storymapPresenting}
                      hideOwnRail
                    />
                  )}
                />
              </SectionErrorBoundary>
            ) : /* The notebook claims the workspace's right half, so the Style panel
                collapses to its rail while the notebook is open (Processing →
                Jupyter Notebook) rather than unmounting; the user can re-expand it.
                A story map presentation collapses it for the same reason. */
            layoutOptions.stylePanelVisible ? (
              <SectionErrorBoundary label="Style panel" displayName={t("shell.section.stylePanel")}>
                <StylePanel
                  mapControllerRef={mapControllerRef}
                  mapReadyGeneration={mapReadyGeneration}
                  onResizeStart={startStylePanelResize}
                  openRequest={stylePanelOpenRequest}
                  autoCollapse={
                    notebookOpen ||
                    storymapPresenting ||
                    layoutOptions.panelsCollapsed ||
                    autoCollapsedPanel === "style"
                  }
                />
              </SectionErrorBoundary>
            ) : null}
            <SectionErrorBoundary
              label="Plugin panel (right of Style)"
              displayName={t("shell.section.pluginPanelRightOfStyle")}
            >
              <PluginRightPanel
                dock="right-of-style"
                contentEl={dockContentEl}
                width={pluginPanelWidth}
                onWidthChange={setPluginPanelWidth}
              />
            </SectionErrorBoundary>
          </>
        )}
        {notebookOpen ? (
          <SectionErrorBoundary label="Notebook" displayName={t("shell.section.notebook")}>
            <Suspense fallback={null}>
              <NotebookPanel
                onResizeStart={startNotebookPanelResize}
                mapControllerRef={mapControllerRef}
                mapReadyGeneration={mapReadyGeneration}
                themeMode={themeMode}
              />
            </Suspense>
          </SectionErrorBoundary>
        ) : null}
        {mobileShell ? (
          <MobileShellSheets
            activeMobileTab={mobile.activeMobileTab}
            onOpenMobileTab={mobile.openMobileTab}
            onCloseMobileTab={mobile.closeMobileTab}
            expandedPluginPanelId={mobile.expandedPluginPanelId}
            anyBottomPanelOpen={mobile.anyBottomPanelOpen}
            onCloseBottomPanels={mobile.closeAllBottomPanels}
            dockContentEl={dockContentEl}
            layoutOptions={layoutOptions}
            themeMode={themeMode}
            mapControllerRef={mapControllerRef}
            mapReadyGeneration={mapReadyGeneration}
            collaboration={collaboration}
            layerRefresh={layerRefresh}
            geometryEditLayerId={geometryEditLayerId}
            onToggleGeometryEdit={handleToggleGeometryEdit}
            onCancelGeometryEdit={handleCancelGeometryEdit}
            onMaterializeDuckDBLayer={handleMaterializeDuckDBLayer}
            onOpenStylePanel={openStylePanel}
            onOpenRasterSubset={setRasterSubsetLayer}
            startLayerPanelResize={startLayerPanelResize}
            startStylePanelResize={startStylePanelResize}
            stylePanelOpenRequest={stylePanelOpenRequest}
            notebookOpen={notebookOpen}
            storymapPresenting={storymapPresenting}
            bottomPanels={bottomPanels}
          />
        ) : null}
      </div>
      {!mobileShell && !layoutOptions.bottomPanelsUnderMap ? bottomPanels : null}
      {mobileShell ? (
        <MobileBottomNav
          activeTab={mobile.activeMobileTab}
          onSelectTab={mobile.handleSelectMobileTab}
          layerCount={layerCount}
          showLayers={layoutOptions.layerPanelVisible}
          showStyle={layoutOptions.stylePanelVisible}
          showAdd={layoutOptions.toolbarVisible && mobileCanAddData}
          showField={layoutOptions.toolbarVisible && !layoutOptions.viewer}
          showMore={layoutOptions.toolbarVisible}
        />
      ) : layoutOptions.statusBarVisible ? (
        <SectionErrorBoundary label="Status bar" displayName={t("shell.section.statusBar")}>
          <StatusBar
            autosavePaused={projectHistory.autosavePaused}
            autosaveUnavailable={projectHistory.autosaveUnavailable}
            compact={layoutOptions.compact}
            engineRef={mapControllerRef}
            onOpenDiagnostics={() => setDiagnosticsOpen(true)}
          />
        </SectionErrorBoundary>
      ) : null}
      <div
        ref={verticalResizeGuideRef}
        className="pointer-events-none fixed bottom-7 top-11 z-50 hidden w-px bg-primary shadow-[0_0_0_1px_hsl(var(--primary)/0.25)]"
      />
      <DesktopShellDialogs
        mapControllerRef={mapControllerRef}
        mapReadyGeneration={mapReadyGeneration}
        diagnosticsOpen={diagnosticsOpen}
        setDiagnosticsOpen={setDiagnosticsOpen}
        projectHistory={projectHistory}
        projectHistoryOpen={projectHistoryOpen}
        setProjectHistoryOpen={setProjectHistoryOpen}
        gpsTrackRecovery={gpsTrackRecovery}
        projectPluginTrust={projectPluginTrust}
        registryPluginLink={registryPluginLink}
        isDraggingFiles={isDraggingFiles}
        commentTool={commentTool}
        collaborationSessionName={collaborationSessionName}
      />
    </div>
  );
}

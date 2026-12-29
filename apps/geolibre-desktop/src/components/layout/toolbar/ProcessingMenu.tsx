import { type NetworkToolKind, useAppCapability, useAppStore } from "@geolibre/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import { Wrench } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import {
  getProcessingProvidersSnapshot,
  subscribeProcessingProviders,
} from "@geolibre/plugins/processing-provider-registry";
import { useTranslation } from "react-i18next";
import { EARTH_ENGINE_AVAILABLE } from "../../../lib/earth-engine-availability";
import { isMobile } from "../../../lib/is-mobile";
import type { ToolbarPanel } from "../../../hooks/useToolbarPanels";
import type { ParseKeys } from "i18next";
import { useDesktopSettingsStore } from "../../../hooks/useDesktopSettings";
import { masHidesMenuItem } from "../../../lib/mas-build";
import { isMenuItemVisible } from "../../../lib/ui-profile";
import { whiteboxMenuSubcategorySlug } from "../../../lib/processing-tool-i18n";
import { WHITEBOX_MENU_CATALOG } from "../../../lib/whitebox-menu-catalog";
import { DOWNLOAD_GLOBAL_DEM_TOOL_ID } from "../../../lib/global-dem";
import { openObiaWorkbench } from "../../../lib/obia/obia-panel";
import { CapabilityNotice, capabilityNoticeId, useCapabilityReason } from "./CapabilityNotice";
import {
  RASTER_3D_TERRAIN_TOOLS,
  RASTER_CHANGE_TOOLS,
  RASTER_SAR_TOOLS,
  VECTOR_JOIN_TOOL_COMMANDS,
  type ToolbarChrome,
} from "./constants";
import { useMapCapabilities } from "../../../hooks/useMapCapabilities";
import { PlanetaryComputerMenuItem } from "./PlanetaryComputerMenuItem";
import { PluginMenuContributions } from "./PluginMenuContributions";
import type { Command } from "../../../lib/commands";
import { ProcessingMenuSearch } from "./ProcessingMenuSearch";

// aria-describedby targets for the "your role does not allow this" explanations.
// One per privilege rather than one per item: several denied entries share a
// reason, and an element may be described by an id it does not own.
const ASSISTANT_DENIED_ID = "processing-menu-assistant-denied";
const PROCESSING_DENIED_ID = "processing-menu-processing-denied";
const SIDECAR_DENIED_ID = "processing-menu-sidecar-denied";
const ADD_REMOTE_DENIED_ID = "processing-menu-add-remote-denied";

/** Convert a Whitebox subcategory label to its full i18n key. */
function subcatKey(label: string): string {
  return `processing.whitebox.menuSubcategory.${whiteboxMenuSubcategorySlug(label)}`;
}

export interface ProcessingMenuProps {
  chrome: ToolbarChrome;
  commands: Command[];
  earthEnginePanel: ToolbarPanel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenNetworkTool: (kind: NetworkToolKind) => void;
  onOpenPlanetaryComputer: () => void;
  onOpenGeoreferencer: () => void;
}

/** The Processing menu: assistant, toolboxes, conversion/vector/network/statistics/raster submenus. */
export function ProcessingMenu({
  chrome,
  commands,
  earthEnginePanel,
  open,
  onOpenChange,
  onOpenNetworkTool,
  onOpenPlanetaryComputer,
  onOpenGeoreferencer,
}: ProcessingMenuProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const setProcessingOpen = useAppStore((s) => s.setProcessingOpen);
  const setProcessingInitialTool = useAppStore((s) => s.setProcessingInitialTool);
  const setConversionOpen = useAppStore((s) => s.setConversionOpen);
  const setVectorToolOpen = useAppStore((s) => s.setVectorToolOpen);
  const setStatisticsToolOpen = useAppStore((s) => s.setStatisticsToolOpen);
  const setGeocodeOpen = useAppStore((s) => s.setGeocodeOpen);
  const setBatchToolsOpen = useAppStore((s) => s.setBatchToolsOpen);
  const setOgcProcessesOpen = useAppStore((s) => s.setOgcProcessesOpen);
  const setModelBuilderOpen = useAppStore((s) => s.setModelBuilderOpen);
  const setRasterToolOpen = useAppStore((s) => s.setRasterToolOpen);
  const setChangeDetectionOpen = useAppStore((s) => s.setChangeDetectionOpen);
  const setEmbeddingAnalyticsOpen = useAppStore((s) => s.setEmbeddingAnalyticsOpen);
  const setSegmentationOpen = useAppStore((s) => s.setSegmentationOpen);
  const setObjectDetectionOpen = useAppStore((s) => s.setObjectDetectionOpen);
  const setSegmentEverythingOpen = useAppStore((s) => s.setSegmentEverythingOpen);
  // Object detection and segment-everything read pixels off the MapLibre canvas
  // and drive the map directly, so they need a live native map instance — not
  // merely "not Cesium".
  const capabilities = useMapCapabilities();
  const setSqlWorkspaceOpen = useAppStore((s) => s.setSqlWorkspaceOpen);
  const setPythonConsoleOpen = useAppStore((s) => s.setPythonConsoleOpen);
  const setNotebookOpen = useAppStore((s) => s.setNotebookOpen);
  const setAssistantOpen = useAppStore((s) => s.setAssistantOpen);
  const setDashboardOpen = useAppStore((s) => s.setDashboardOpen);
  const setProcessingHistoryOpen = useAppStore((s) => s.setProcessingHistoryOpen);
  const setProviderToolOpen = useAppStore((s) => s.setProviderToolOpen);
  // Runtime processing providers (plugins, sidecar adapters) appear only once
  // one is registered, so a build without any shows no empty entry.
  const providersSnapshot = useSyncExternalStore(
    subscribeProcessingProviders,
    getProcessingProvidersSnapshot,
  );
  const hasProviderTools = providersSnapshot.entries.some(
    (entry) => entry.provider.tools.length > 0,
  );
  const processingCap = useAppCapability("processing:run");
  const sidecarCap = useAppCapability("processing:sidecar");
  const assistantCap = useAppCapability("assistant:use");
  // Planetary Computer and Earth Engine sit under Processing but browse a remote
  // catalog and add imagery from it, so they are data entry rather than tool
  // runs. `deployment-gates.ts` classifies their commands the same way; the two
  // disagreeing is what leaves an action greyed out in the menu but live in the
  // command palette.
  const addRemoteCap = useAppCapability("layers:add-remote");
  // Every entry that actually runs a tool is gated, not just the toolbox items
  // that open a dialog: the Whitebox category submenus reach `openWhiteboxTool`
  // without passing the top-level item, so a gate on that item alone gates
  // nothing. Disabling a DropdownMenuSubTrigger stops Radix opening the submenu,
  // which is what puts its leaves out of reach.
  const processingDenied = !processingCap.granted;
  // Sidecar tools are processing tools first: withholding `processing:run` takes
  // them too, whatever `processing:sidecar` says.
  const sidecarDenied = processingDenied || !sidecarCap.granted;
  const sidecarDeniedCap = processingDenied ? processingCap : sidecarCap;
  const assistantDeniedBy = capabilityNoticeId(ASSISTANT_DENIED_ID, assistantCap);
  const processingDeniedBy = capabilityNoticeId(PROCESSING_DENIED_ID, processingCap);
  const sidecarDeniedBy = capabilityNoticeId(SIDECAR_DENIED_ID, sidecarDeniedCap);
  const addRemoteDeniedBy = capabilityNoticeId(ADD_REMOTE_DENIED_ID, addRemoteCap);
  // A disabled submenu trigger keeps its pointer events on purpose, so it can
  // explain itself with a native tooltip instead of a rendered line. Same text
  // the rendered notes use, generic fallback included.
  const processingDeniedTitle = useCapabilityReason(processingCap);
  const sidecarDeniedTitle = useCapabilityReason(sidecarDeniedCap);

  // Format Conversion, sidecar-backed Raster leaves, and AI Segmentation require
  // the Python sidecar, which cannot run on Android/iOS — hide those entries on
  // mobile so they don't present and then fail. The Global DEM raster downloader,
  // Vector (Turf), SQL (PGlite/DuckDB), Python (Pyodide), geocode, statistics, and
  // the assistant run client-side and stay. The user agent is stable for the
  // session, so evaluate once.
  const mobile = useMemo(() => isMobile(), []);
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  // The Mac App Store build hides sidecar-only items with no client fallback
  // (AI Segmentation); composed with the profile gate like HelpMenu's
  // IS_STORE_BUILD check.
  const show = (id: string) => !masHidesMenuItem(id) && isMenuItemVisible(uiProfile, id);
  // The Whitebox toolbox (and its WASI/GeoLibre tool catalog) runs entirely in
  // the browser via WebAssembly, so unlike the sidecar-backed tools it stays
  // available on mobile.
  const showWhitebox = show("processing.whitebox");
  const showEarthEngine = EARTH_ENGINE_AVAILABLE && show("processing.earthEngine");

  // Open the Whitebox toolbox dialog preselected to a specific tool, used by the
  // per-category submenus below. Two store writes: queue the tool, then open.
  const openWhiteboxTool = (toolId: string) => {
    setProcessingInitialTool(toolId);
    setProcessingOpen(true);
  };

  // Section visibility, so dividers never render with nothing on one side when a
  // UI profile (or mobile) hides whole sections. `showGeolibreTools` are the
  // client tool submenus; `showGeolibreActions` are geocode/batch/segmentation
  // below the in-submenu divider.
  const showGeolibreTools =
    (!mobile && show("processing.conversion")) ||
    show("processing.vector") ||
    show("processing.network") ||
    show("processing.statistics") ||
    show("processing.raster");
  const showGeolibreActions =
    show("processing.geocode") ||
    show("processing.batchTools") ||
    show("processing.ogcProcesses") ||
    (!mobile && show("processing.segmentation")) ||
    show("processing.objectDetection") ||
    show("processing.segmentEverything");
  const showGeolibre = showGeolibreTools || showGeolibreActions;
  const showWorkspacesOrServices =
    show("processing.modelBuilder") ||
    show("processing.obiaWorkbench") ||
    show("processing.providerTools") ||
    show("processing.history") ||
    show("processing.sqlWorkspace") ||
    show("processing.pythonConsole") ||
    show("processing.notebook") ||
    show("processing.dashboard") ||
    show("processing.planetaryComputer") ||
    showEarthEngine;

  const trimmedQuery = query.trim();

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setQuery("");
    }
    onOpenChange(nextOpen);
  };

  const runSearchResult = (command: Command) => {
    command.run();
    handleOpenChange(false);
  };

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          className={chrome.buttonClass}
          variant="ghost"
          size={chrome.buttonSize}
          aria-label={t("toolbar.menu.processing")}
        >
          <Wrench className={chrome.iconClassName} />
          {chrome.renderLabel(t("toolbar.menu.processing"))}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>{t("toolbar.menu.processing")}</DropdownMenuLabel>
        <ProcessingMenuSearch
          commands={commands}
          open={open}
          query={query}
          onQueryChange={setQuery}
          onRun={runSearchResult}
          onDismiss={() => handleOpenChange(false)}
        />
        <DropdownMenuSeparator />
        {!trimmedQuery && show("processing.assistant") && (
          <>
            <DropdownMenuItem
              onSelect={() => setAssistantOpen(true)}
              disabled={!assistantCap.granted}
              aria-describedby={assistantDeniedBy}
            >
              {t("toolbar.command.assistant")}
            </DropdownMenuItem>
            <CapabilityNotice id={ASSISTANT_DENIED_ID} capability={assistantCap} />
            <DropdownMenuSeparator />
          </>
        )}
        {/* Heads the toolbox block below: the nine category submenus render as
            bare siblings of the GeoLibre Toolbox submenu, so "Conversion"
            (Whitebox) and "GeoLibre Toolbox → Conversion" (app dialog)
            otherwise look like peers (GeoLibre#1904). Names the toolbox rather
            than repeating the bare product name, and says what clicking it
            does; pairs with the GeoLibre Toolbox trigger below. Reuses the
            dialog's own heading string, already translated in every locale. */}
        {!trimmedQuery && showWhitebox && (
          <DropdownMenuItem
            onSelect={() => setProcessingOpen(true)}
            disabled={processingDenied}
            aria-describedby={processingDeniedBy}
          >
            {t("processing.whitebox.toolbox")}
          </DropdownMenuItem>
        )}
        {/* Whitebox tools grouped by category/subcategory. Each leaf opens the
            Whitebox toolbox dialog preselected to that tool. Catalog data lives
            in lib/whitebox-menu-catalog.ts; gated with the Whitebox item, which
            runs in the browser via WebAssembly (so available on mobile too). */}
        {!trimmedQuery &&
          showWhitebox &&
          WHITEBOX_MENU_CATALOG.map((cat) => (
            <DropdownMenuSub key={cat.key}>
              <DropdownMenuSubTrigger disabled={processingDenied} title={processingDeniedTitle}>
                {t(cat.labelKey)}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {cat.subcategories.length === 1
                  ? cat.subcategories[0].tools.map((tool) => (
                      <DropdownMenuItem key={tool.id} onSelect={() => openWhiteboxTool(tool.id)}>
                        {t(`processing.whitebox.menuTool.${tool.id}` as ParseKeys, {
                          defaultValue: tool.name,
                        })}
                      </DropdownMenuItem>
                    ))
                  : cat.subcategories.map((sub) => (
                      <DropdownMenuSub key={sub.label}>
                        <DropdownMenuSubTrigger>
                          {t(subcatKey(sub.label) as ParseKeys, {
                            defaultValue: sub.label,
                          })}
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent>
                          {sub.tools.map((tool) => (
                            <DropdownMenuItem
                              key={tool.id}
                              onSelect={() => openWhiteboxTool(tool.id)}
                            >
                              {t(`processing.whitebox.menuTool.${tool.id}` as ParseKeys, {
                                defaultValue: tool.name,
                              })}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
        {/* Divide the toolbox block from GeoLibre's own tools, so the two
            sections read as separate owners rather than one flat list. */}
        {!trimmedQuery && showWhitebox && showGeolibre && <DropdownMenuSeparator />}
        {/* GeoLibre's own tools (Turf vector, rasterio raster, format
            conversion, routing, spatial statistics) plus geocoding, batch &
            models, and AI segmentation. Grouped under a single "GeoLibre
            Toolbox" submenu so their category names don't collide with the
            Whitebox category submenus above, and so the label names a toolbox
            the way its "Whitebox Toolbox" sibling does instead of standing as
            the bare product name (GeoLibre#1904). Each child keeps its own
            visibility gate; the parent shows when any child does. */}
        {!trimmedQuery && showGeolibre && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={processingDenied} title={processingDeniedTitle}>
              {t("toolbar.item.geolibre")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {!mobile && show("processing.conversion") && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={sidecarDenied} title={sidecarDeniedTitle}>
                    {t("toolbar.item.conversion")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem onSelect={() => setConversionOpen("vector-to-vector")}>
                      {t("toolbar.conversion.vectorToVector")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("vector-to-geoparquet")}>
                      {t("toolbar.conversion.vectorToGeoparquet")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("vector-to-flatgeobuf")}>
                      {t("toolbar.conversion.vectorToFlatgeobuf")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("vector-to-shapefile")}>
                      {t("toolbar.conversion.vectorToShapefile")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("vector-to-geopackage")}>
                      {t("toolbar.conversion.vectorToGeopackage")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("csv-to-geoparquet")}>
                      {t("toolbar.conversion.csvToGeoparquet")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("vector-to-pmtiles")}>
                      {t("toolbar.conversion.vectorToPmtiles")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("raster-to-pmtiles")}>
                      {t("toolbar.conversion.rasterToPmtiles")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConversionOpen("raster-to-cog")}>
                      {t("toolbar.conversion.rasterToCog")}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {show("processing.vector") && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{t("toolbar.item.vector")}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupGeometry")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("buffer")}>
                      {t("toolbar.vectorTool.buffer")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("centroids")}>
                      {t("toolbar.vectorTool.centroids")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("convex-hull")}>
                      {t("toolbar.vectorTool.convexHull")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("dissolve")}>
                      {t("toolbar.vectorTool.dissolve")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("bounding-box")}>
                      {t("toolbar.vectorTool.boundingBox")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("simplify")}>
                      {t("toolbar.vectorTool.simplify")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("decode-polyline")}>
                      {t("toolbar.vectorTool.decodePolyline")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("encode-polyline")}>
                      {t("toolbar.vectorTool.encodePolyline")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("reproject")}>
                      {t("toolbar.vectorTool.reproject")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("explode")}>
                      {t("toolbar.vectorTool.explode")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("aggregate")}>
                      {t("toolbar.vectorTool.aggregate")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("smooth")}>
                      {t("toolbar.vectorTool.smooth")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("extract-vertices")}>
                      {t("toolbar.vectorTool.extractVertices")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("points-along-geometry")}>
                      {t("toolbar.vectorTool.pointsAlongGeometry")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("grid")}>
                      {t("toolbar.vectorTool.grid")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("voronoi")}>
                      {t("toolbar.vectorTool.voronoi")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("cell-sectors")}>
                      {t("toolbar.vectorTool.cellSectors")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupOverlay")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("clip")}>
                      {t("toolbar.vectorTool.clip")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("intersection")}>
                      {t("toolbar.vectorTool.intersection")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("difference")}>
                      {t("toolbar.vectorTool.difference")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("union")}>
                      {t("toolbar.vectorTool.union")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupJoin")}
                    </DropdownMenuLabel>
                    {VECTOR_JOIN_TOOL_COMMANDS.map(({ kind, titleKey }) => (
                      <DropdownMenuItem key={kind} onSelect={() => setVectorToolOpen(kind)}>
                        {t(titleKey)}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupSelect")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("select-by-value")}>
                      {t("toolbar.vectorTool.selectByValue")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("select-by-location")}>
                      {t("toolbar.vectorTool.selectByLocation")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("random-extract")}>
                      {t("toolbar.vectorTool.randomExtract")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupMovement")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("trajectory-speed")}>
                      {t("toolbar.vectorTool.trajectorySpeed")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("detect-stops")}>
                      {t("toolbar.vectorTool.detectStops")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("space-time-proximity")}>
                      {t("toolbar.vectorTool.spaceTimeProximity")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupDataManagement")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("merge-layers")}>
                      {t("toolbar.vectorTool.mergeLayers")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupLinearReferencing")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("create-routes")}>
                      {t("toolbar.vectorTool.createRoutes")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => setVectorToolOpen("locate-features-along-routes")}
                    >
                      {t("toolbar.vectorTool.locateFeaturesAlongRoutes")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("dynamic-segmentation")}>
                      {t("toolbar.vectorTool.dynamicSegmentation")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupDataQuality")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("check-validity")}>
                      {t("toolbar.vectorTool.checkValidity")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("fix-geometries")}>
                      {t("toolbar.vectorTool.fixGeometries")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("check-topology-rules")}>
                      {t("toolbar.vectorTool.checkTopologyRules")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("fix-topology")}>
                      {t("toolbar.vectorTool.fixTopology")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("fix-polygon-overlaps")}>
                      {t("toolbar.vectorTool.fixPolygonOverlaps")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("fill-polygon-gaps")}>
                      {t("toolbar.vectorTool.fillPolygonGaps")}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {show("processing.network") && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{t("toolbar.item.network")}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem onSelect={() => onOpenNetworkTool("isochrone")}>
                      {t("toolbar.networkTool.isochrone")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onOpenNetworkTool("od-matrix")}>
                      {t("toolbar.networkTool.odMatrix")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onOpenNetworkTool("sequential-route")}>
                      {t("toolbar.networkTool.sequentialRoute")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => onOpenNetworkTool("local-shortest-path")}>
                      {t("toolbar.networkTool.localShortestPath")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onOpenNetworkTool("local-closest-facility")}>
                      {t("toolbar.networkTool.localClosestFacility")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onOpenNetworkTool("local-service-area")}>
                      {t("toolbar.networkTool.localServiceArea")}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {show("processing.statistics") && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{t("toolbar.item.statistics")}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("global-morans-i")}>
                      {t("toolbar.statisticsTool.globalMoransI")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("local-morans-i")}>
                      {t("toolbar.statisticsTool.localMoransI")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("getis-ord-gi")}>
                      {t("toolbar.statisticsTool.getisOrd")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => setStatisticsToolOpen("average-nearest-neighbor")}
                    >
                      {t("toolbar.statisticsTool.averageNearestNeighbor")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("kernel-density")}>
                      {t("toolbar.statisticsTool.kernelDensity")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("emerging-hot-spot")}>
                      {t("toolbar.statisticsTool.emergingHotSpot")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("composite-score")}>
                      {t("toolbar.statisticsTool.compositeScore")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("ols-regression")}>
                      {t("toolbar.statisticsTool.olsRegression")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("gwr")}>
                      {t("toolbar.statisticsTool.gwr")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("dbscan")}>
                      {t("toolbar.statisticsTool.dbscan")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("hdbscan")}>
                      {t("toolbar.statisticsTool.hdbscan")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setStatisticsToolOpen("kriging-diagnostics")}>
                      {t("toolbar.statisticsTool.krigingDiagnostics")}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {show("processing.raster") && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={processingDenied} title={processingDeniedTitle}>
                    {t("toolbar.item.raster")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem
                      onSelect={() => openWhiteboxTool(DOWNLOAD_GLOBAL_DEM_TOOL_ID)}
                    >
                      {t("toolbar.rasterTool.downloadGlobalDem")}
                    </DropdownMenuItem>
                    {!mobile && <DropdownMenuSeparator />}
                    {!mobile && (
                      <>
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          {t("toolbar.item.subGroupTerrain")}
                        </DropdownMenuLabel>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("hillshade")}
                        >
                          {t("toolbar.rasterTool.hillshade")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("slope")}
                        >
                          {t("toolbar.rasterTool.slope")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("aspect")}
                        >
                          {t("toolbar.rasterTool.aspect")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          {t("toolbar.item.subGroupReproject")}
                        </DropdownMenuLabel>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("reproject")}
                        >
                          {t("toolbar.rasterTool.reproject")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("resample")}
                        >
                          {t("toolbar.rasterTool.resample")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          {t("toolbar.item.subGroupClip")}
                        </DropdownMenuLabel>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("clip-extent")}
                        >
                          {t("toolbar.rasterTool.clipExtent")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("clip-mask")}
                        >
                          {t("toolbar.rasterTool.clipMask")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          {t("toolbar.item.subGroupRasterToVector")}
                        </DropdownMenuLabel>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("polygonize")}
                        >
                          {t("toolbar.rasterTool.polygonize")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("contour")}
                        >
                          {t("toolbar.rasterTool.contour")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          {t("toolbar.item.subGroupVectorToRaster")}
                        </DropdownMenuLabel>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("interpolate")}
                        >
                          {t("toolbar.rasterTool.interpolate")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          {t("toolbar.item.subGroupAnalysis")}
                        </DropdownMenuLabel>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("zonal")}
                        >
                          {t("toolbar.rasterTool.zonal")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("raster-calc")}
                        >
                          {t("toolbar.rasterTool.rasterCalc")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("spectral-index")}
                        >
                          {t("toolbar.rasterTool.spectralIndex")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("reclassify")}
                        >
                          {t("toolbar.rasterTool.reclassify")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("mosaic")}
                        >
                          {t("toolbar.rasterTool.mosaic")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={sidecarDenied}
                          title={sidecarDenied ? sidecarDeniedTitle : undefined}
                          aria-describedby={sidecarDeniedBy}
                          onSelect={() => setRasterToolOpen("focal")}
                        >
                          {t("toolbar.rasterTool.focal")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={onOpenGeoreferencer}>
                          {t("toolbar.item.georeferencing")}
                        </DropdownMenuItem>
                      </>
                    )}
                    <DropdownMenuSeparator />
                    {/* Browser-only tools: no sidecar gate, the submenu
                            trigger already carries the processing gate. */}
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroup3dTerrain")}
                    </DropdownMenuLabel>
                    {RASTER_3D_TERRAIN_TOOLS.map(({ kind, titleKey }) => (
                      <DropdownMenuItem key={kind} onSelect={() => setRasterToolOpen(kind)}>
                        {t(titleKey)}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupChangeDetection")}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setChangeDetectionOpen(true)}>
                      {t("changeDetection.menuItem")}
                    </DropdownMenuItem>
                    {RASTER_CHANGE_TOOLS.map(({ kind, titleKey }) => (
                      <DropdownMenuItem key={kind} onSelect={() => setRasterToolOpen(kind)}>
                        {t(titleKey)}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      {t("toolbar.item.subGroupSar")}
                    </DropdownMenuLabel>
                    {RASTER_SAR_TOOLS.map(({ kind, titleKey }) => (
                      <DropdownMenuItem key={kind} onSelect={() => setRasterToolOpen(kind)}>
                        {t(titleKey)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {show("processing.vector") && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{t("toolbar.item.dggs")}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("dggs-grid")}>
                      {t("toolbar.vectorTool.dggsGenerator")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("dggs-bin")}>
                      {t("toolbar.vectorTool.dggsBinning")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setVectorToolOpen("dggs-compact")}>
                      {t("toolbar.vectorTool.dggsCompact")}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {showGeolibreTools && showGeolibreActions && <DropdownMenuSeparator />}
              {show("processing.geocode") && (
                <DropdownMenuItem onSelect={() => setGeocodeOpen(true)}>
                  {t("toolbar.item.geocode")}
                </DropdownMenuItem>
              )}
              {show("processing.ogcProcesses") && (
                <DropdownMenuItem
                  onSelect={() => setOgcProcessesOpen(true)}
                  disabled={processingDenied}
                  aria-describedby={processingDeniedBy}
                >
                  {t("toolbar.item.ogcProcesses")}
                </DropdownMenuItem>
              )}
              {show("processing.batchTools") && (
                <DropdownMenuItem onSelect={() => setBatchToolsOpen(true)}>
                  {t("toolbar.item.batchTools")}
                </DropdownMenuItem>
              )}
              {!mobile && show("processing.segmentation") && (
                <>
                  <DropdownMenuItem
                    onSelect={() => setSegmentationOpen(true)}
                    disabled={sidecarDenied}
                    aria-describedby={sidecarDeniedBy}
                  >
                    {t("toolbar.command.segmentation")}
                  </DropdownMenuItem>
                </>
              )}
              {/* Detection runs client-side (onnxruntime-web), not via the sidecar,
            so it stays available on mobile/web clients (no `!mobile` gate). */}
              {show("processing.objectDetection") && (
                <DropdownMenuItem
                  disabled={!capabilities.nativeMapInstance}
                  onSelect={() => setObjectDetectionOpen(true)}
                >
                  {t("toolbar.command.objectDetection")}
                </DropdownMenuItem>
              )}
              {/* SlimSAM "segment everything" also runs client-side (onnxruntime-web),
            so it stays available on mobile/web clients (no `!mobile` gate). */}
              {show("processing.segmentEverything") && (
                <DropdownMenuItem
                  disabled={!capabilities.nativeMapInstance}
                  onSelect={() => setSegmentEverythingOpen(true)}
                >
                  {t("toolbar.command.segmentEverything")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => setEmbeddingAnalyticsOpen(true)}>
                {t("embeddingAnalytics.menuItem")}
              </DropdownMenuItem>
              {!mobile && <CapabilityNotice id={SIDECAR_DENIED_ID} capability={sidecarDeniedCap} />}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {/* Divide the tool-category submenus (Whitebox, GeoLibre) from the
            workspaces and consoles below. Only when both sides are present. */}
        {!trimmedQuery && (showWhitebox || showGeolibre) && showWorkspacesOrServices && (
          <DropdownMenuSeparator />
        )}
        {/* The workspaces run tools too — Model Builder composes them, and the
            SQL/Python/notebook consoles execute arbitrary analysis over the
            loaded data — so they carry the same `processing:run` gate as the
            toolboxes. The dashboard and the processing history log below do
            not — they visualize and record rather than run anything — and the
            Planetary Computer / Earth Engine catalogs take `layers:add-remote`
            instead, because they bring imagery in. */}
        {/* Model Builder sits at the top level rather than inside the GeoLibre
            Toolbox submenu: it is a canvas that composes tools from every
            toolbox (Whitebox raster and GeoLibre vector alike), so filing it
            under one of them would misdescribe its reach. It heads the
            workspaces block with its SQL/Python/notebook/dashboard siblings. */}
        {!trimmedQuery && show("processing.modelBuilder") && (
          <DropdownMenuItem
            onSelect={() => setModelBuilderOpen(true)}
            disabled={processingDenied}
            aria-describedby={processingDeniedBy}
          >
            {t("toolbar.item.modelBuilder")}
          </DropdownMenuItem>
        )}
        {/* The OBIA workbench chains segmentation, object features, training
            and classification tools, so it carries the same gate as Model
            Builder. It runs on the WASM tool runner and the store, so it needs
            neither the sidecar nor a 2D map. */}
        {!trimmedQuery && show("processing.obiaWorkbench") && (
          <DropdownMenuItem
            onSelect={openObiaWorkbench}
            disabled={processingDenied}
            aria-describedby={processingDeniedBy}
          >
            {t("toolbar.item.obiaWorkbench")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && show("processing.sqlWorkspace") && (
          <DropdownMenuItem
            onSelect={() => setSqlWorkspaceOpen(true)}
            disabled={processingDenied}
            aria-describedby={processingDeniedBy}
          >
            {t("toolbar.command.sqlWorkspace")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && show("processing.pythonConsole") && (
          <DropdownMenuItem
            onSelect={() => setPythonConsoleOpen(true)}
            disabled={processingDenied}
            aria-describedby={processingDeniedBy}
          >
            {t("toolbar.command.pythonConsole")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && show("processing.notebook") && (
          <DropdownMenuItem
            onSelect={() => setNotebookOpen(true)}
            disabled={processingDenied}
            aria-describedby={processingDeniedBy}
          >
            {t("toolbar.command.notebook")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && show("processing.dashboard") && (
          <DropdownMenuItem onSelect={() => setDashboardOpen(true)}>
            {t("toolbar.command.dashboard")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && hasProviderTools && show("processing.providerTools") && (
          <DropdownMenuItem
            onSelect={() => setProviderToolOpen("")}
            disabled={processingDenied}
            title={processingDenied ? processingDeniedTitle : undefined}
            aria-describedby={processingDeniedBy}
          >
            {t("toolbar.item.providerTools")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && show("processing.history") && (
          <DropdownMenuItem onSelect={() => setProcessingHistoryOpen(true)}>
            {t("toolbar.item.processingHistory")}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && show("processing.planetaryComputer") && (
          <PlanetaryComputerMenuItem
            onSelect={onOpenPlanetaryComputer}
            allowed={addRemoteCap.granted}
            deniedBy={addRemoteDeniedBy}
            nativeMap={capabilities.nativeMapInstance}
          />
        )}
        {!trimmedQuery && showEarthEngine && (
          <DropdownMenuItem
            onSelect={earthEnginePanel.toggle}
            disabled={!addRemoteCap.granted}
            aria-describedby={addRemoteDeniedBy}
          >
            {t("toolbar.command.earthEngine")}
            {earthEnginePanel.visible ? " ✓" : ""}
          </DropdownMenuItem>
        )}
        {!trimmedQuery && (show("processing.planetaryComputer") || showEarthEngine) && (
          <CapabilityNotice id={ADD_REMOTE_DENIED_ID} capability={addRemoteCap} />
        )}
        {!trimmedQuery && <PluginMenuContributions target="processing" />}
        {/* One reason line for the whole menu, at its foot: the entries
            `processing:run` disables are spread across the toolbox block and
            the workspaces block, and each points here with aria-describedby. */}
        {!trimmedQuery && <CapabilityNotice id={PROCESSING_DENIED_ID} capability={processingCap} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

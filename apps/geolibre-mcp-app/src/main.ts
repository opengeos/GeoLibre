import "./maplibre-worker";
import "./style.css";
import type { GeoLibreProject } from "@geolibre/core";
import { App, applyDocumentTheme, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { addProtocol, removeProtocol } from "maplibre-gl";
import {
  createPreviewAuthoringSession,
  type PreviewAuthoringSession,
  type PreviewModelContextHost,
} from "./authoring-bridge";
import { buildPreviewLegendModel } from "./legend-panel";
import { closeMapPreview, createNetworkConsent, type NetworkConsent } from "./network-consent";
import { extractPreviewBookmarks, type PreviewBookmarkItem } from "./preview-controls";
import {
  getPreviewLocale,
  onPreviewLocaleChange,
  previewI18n,
  setPreviewLocale,
} from "./preview-i18n";
import {
  applyPreviewHostContext,
  closedPreviewDrawers,
  createScreenReaderAnnouncer,
  extractPreviewSessionId,
  focusOpenedDrawer,
  focusToolbarButton,
  getPreviewShellElements,
  handlePreviewEscapeKey,
  hasRenderableLegend,
  initialPreviewDrawers,
  isCompactViewport,
  nextPreviewDrawerState,
  parsePreviewResponse,
  parseToolResultPath,
  preserveContainerFocus,
  preserveContainersFocus,
  renderPreviewDrawers,
  renderPreviewToolbar,
  updatePreviewLandmarks,
  type PreviewDrawerState,
} from "./preview-toolbar";
import { renderProject, type PreviewMapController } from "./render";
import { formatStatusAnnouncement, renderStatusBanner } from "./status-banner";
import { previewOrigins, unsupportedContent } from "./unsupported-content";

const tLayers = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");
const tStatus = previewI18n.getFixedT(null, "translation", "mcpPreview.status");
const tErrors = previewI18n.getFixedT(null, "translation", "mcpPreview.errors");

const app = new App({ name: "GeoLibre map preview", version: "1.0.0" });
const els = getPreviewShellElements();
const { shellEl, mapEl, toolbarEl, inspectorEl, bookmarksEl, legendEl, statusEl, consentEl } = els;

let controller: PreviewMapController | undefined;
let consent: NetworkConsent | undefined;
let authoringSession: PreviewAuthoringSession | undefined;
let activeProject: GeoLibreProject | undefined;
let activeBookmarks: PreviewBookmarkItem[] = [];
let lastProjectPath: string | undefined;
let generation = 0;
let loading = "";
let notices: string[] = [];
const failures = new globalThis.Map<string, { count: number; message: string }>();
let drawers: PreviewDrawerState = closedPreviewDrawers();
let statusDetailsExpanded = false;
let noticesDismissed = false;
let compactViewport = false;
let statusFrame: number | undefined;
let lastStatusAnnouncement = "";
const announce = createScreenReaderAnnouncer(els.announcerEl);
const callServerTool: typeof app.callServerTool = (params, options) =>
  app.callServerTool(params, options);
const contextHost: PreviewModelContextHost = {
  getHostCapabilities: () => app.getHostCapabilities(),
  updateModelContext: (params, options) => app.updateModelContext(params, options),
  sendMessage: (params, options) => app.sendMessage(params, options),
};

function updateViewportCompactness(): void {
  const rect = shellEl.getBoundingClientRect();
  compactViewport = isCompactViewport(
    rect.width || window.innerWidth,
    rect.height || window.innerHeight,
  );
  shellEl.dataset.compact = compactViewport ? "true" : "false";
}

function renderStatus(): void {
  const authoring = authoringSession?.getSnapshot(controller?.getVisibilityMap());
  const bannerState = {
    loading,
    blockedOrigins: consent?.getBlockedOrigins() ?? [],
    failures: [...failures].map(([source, { count, message }]) => ({ source, message, count })),
    notices,
    detailsExpanded: statusDetailsExpanded,
    noticesDismissed,
    canRetry: Boolean(controller || lastProjectPath),
    staleConflict: authoring?.staleConflict,
    authoringNotice: authoring?.authoringNotice,
  };
  preserveContainerFocus(statusEl, () =>
    renderStatusBanner(statusEl, bannerState, {
      onReviewConnections: () => void handleReviewConnections(),
      onRetry: () => void handleRetry(),
      onReloadProject: () => lastProjectPath && void loadProjectPath(lastProjectPath),
      onDismissAuthoringNotice: () => authoringSession?.dismissNotice(),
      onToggleDetails: () => {
        statusDetailsExpanded = !statusDetailsExpanded;
        renderStatus();
      },
      onDismissNotices: () => {
        noticesDismissed = true;
        statusDetailsExpanded = false;
        renderStatusAndToolbar();
        focusToolbarButton(toolbarEl, "notices");
      },
    }),
  );
  const summary = formatStatusAnnouncement(bannerState);
  if (summary && summary !== lastStatusAnnouncement) {
    lastStatusAnnouncement = summary;
    announce(summary);
  } else if (!summary) {
    lastStatusAnnouncement = "";
  }
  mapEl.setAttribute("aria-busy", String(Boolean(loading)));
}

function toggleDrawer(kind: "layers" | "bookmarks" | "legend"): void {
  drawers = nextPreviewDrawerState(drawers, kind, compactViewport);
  renderUi();
  focusOpenedDrawer(kind, drawers, { inspectorEl, bookmarksEl, legendEl });
}

function savePreviewState(includeCamera: boolean): void {
  if (!authoringSession || !controller) return;
  void authoringSession.saveState({
    includeCamera,
    currentVisibility: controller.getVisibilityMap(),
    onSavedCamera: (camera) => controller?.setSavedMapView(camera),
  });
}

function renderToolbar(hasLegend: boolean): void {
  const authoring = authoringSession?.getSnapshot(controller?.getVisibilityMap());
  preserveContainerFocus(toolbarEl, () =>
    renderPreviewToolbar(
      toolbarEl,
      {
        visible: Boolean(activeProject && controller),
        layerCount: activeProject?.layers.length ?? 0,
        layersOpen: drawers.layersOpen,
        hasLegend,
        legendOpen: drawers.legendOpen,
        bookmarkCount: activeBookmarks.length,
        bookmarksOpen: drawers.bookmarksOpen,
        blockedOriginCount: consent?.getBlockedOrigins().length ?? 0,
        dismissedNoticeCount: noticesDismissed ? notices.length : 0,
        compact: compactViewport,
        ...authoring,
      },
      {
        onToggleLayers: () => toggleDrawer("layers"),
        onToggleBookmarks: () => toggleDrawer("bookmarks"),
        onToggleLegend: () => toggleDrawer("legend"),
        onResetView: () => {
          controller?.resetView();
          announce(tLayers("announcedResetView"));
        },
        onSaveState: () => savePreviewState(true),
        onReviewConnections: () => void handleReviewConnections(),
        onShowNotices: () => {
          noticesDismissed = false;
          statusDetailsExpanded = true;
          renderStatusAndToolbar();
          statusEl
            .querySelector<HTMLButtonElement>('button[data-status-action="toggle-details"]')
            ?.focus();
        },
      },
    ),
  );
}

const currentLegendModel = () =>
  activeProject && controller
    ? buildPreviewLegendModel(activeProject, controller.getVisibilityMap(), getPreviewLocale())
    : null;

function renderStatusAndToolbar(): void {
  renderToolbar(hasRenderableLegend(currentLegendModel()));
  renderStatus();
}

function scheduleStatusRender(): void {
  if (statusFrame !== undefined) return;
  statusFrame = window.requestAnimationFrame(() => {
    statusFrame = undefined;
    renderStatusAndToolbar();
  });
}

function patchDrawers(patch: Partial<PreviewDrawerState>): void {
  drawers = { ...drawers, ...patch };
  renderUi();
}

function renderUi(): void {
  if (statusFrame !== undefined) {
    window.cancelAnimationFrame(statusFrame);
    statusFrame = undefined;
  }
  updatePreviewLandmarks(shellEl, mapEl, toolbarEl);
  const legendModel = currentLegendModel();
  renderToolbar(hasRenderableLegend(legendModel));
  const authoring = authoringSession?.getSnapshot(controller?.getVisibilityMap());
  preserveContainersFocus([inspectorEl, bookmarksEl, legendEl], () =>
    renderPreviewDrawers({
      inspectorEl,
      bookmarksEl,
      legendEl,
      toolbarEl,
      project: activeProject,
      visibilityById: controller?.getVisibilityMap(),
      discoveredBounds: controller?.getDiscoveredBounds(),
      legendModel,
      bookmarks: activeBookmarks,
      ...drawers,
      ...authoring,
      onToggleVisibility: (id, visible) => controller?.setLayerVisible(id, visible) ?? false,
      onZoomToLayer: (id) => controller?.zoomToLayer(id) ?? false,
      onResetView: () => controller?.resetView(),
      onCloseLayers: () => patchDrawers({ layersOpen: false }),
      onSaveVisibility: () => savePreviewState(false),
      onToggleStyleEditor: (id) => authoringSession?.toggleStyleEditor(id),
      onPreviewStyle: (id, draft) => {
        const mode = authoringSession?.updateStyleDraft(id, draft);
        if (mode) controller?.previewLayerStyle(id, draft, mode);
      },
      onApplyStyle: (id) => void authoringSession?.applyStyle(id),
      onResetStyle: (id) => {
        const reset = authoringSession?.resetStyleDraft(id);
        if (reset) controller?.previewLayerStyle(id, reset.baseline, reset.mode);
      },
      onSelectBookmark: (bookmark) => {
        controller?.jumpToBookmark(bookmark);
        patchDrawers({ bookmarksOpen: false });
      },
      onCloseBookmarks: () => patchDrawers({ bookmarksOpen: false }),
      onToggleLegendCollapsed: () => patchDrawers({ legendCollapsed: !drawers.legendCollapsed }),
      onCloseLegend: () => patchDrawers({ legendOpen: false }),
      onAnnounce: announce,
    }),
  );
  renderStatus();
}

function retryActiveController(): void {
  if (!controller) return;
  failures.clear();
  loading = tStatus("retrying");
  renderStatusAndToolbar();
  if (!controller.retryFailed()) {
    loading = "";
    renderStatusAndToolbar();
  }
}

async function handleReviewConnections(): Promise<void> {
  if (!consent) return;
  const current = generation;
  const allowed = await consent.reviewBlockedOrigins();
  if (current !== generation) return;
  if (allowed) {
    retryActiveController();
    announce(tStatus("announcedAllowed"));
  } else {
    announce(tStatus("announcedKeptBlocked"));
    renderStatusAndToolbar();
  }
  const hasConn = Boolean(toolbarEl.querySelector('button[data-toolbar-action="connections"]'));
  focusToolbarButton(toolbarEl, hasConn ? "connections" : "layers");
}

const handleRetry = async (): Promise<void> =>
  controller
    ? retryActiveController()
    : lastProjectPath
      ? await loadProjectPath(lastProjectPath)
      : undefined;

async function disposePreview(): Promise<void> {
  const [previousConsent, previousController] = [consent, controller];
  consent = controller = authoringSession = activeProject = undefined;
  activeBookmarks = [];
  drawers = closedPreviewDrawers();
  statusDetailsExpanded = noticesDismissed = false;
  previousController?.map.remove();
  removeProtocol("geolibre-preview");
  renderUi();
  await previousConsent?.dispose();
}

function closeLatePreview(data: { structuredContent?: unknown }): void {
  const previewId = extractPreviewSessionId(data.structuredContent);
  if (previewId) void closeMapPreview(previewId, callServerTool);
}

app.onteardown = async () => {
  generation++;
  await disposePreview();
  return {};
};

function showFailure(message: string): void {
  loading = "";
  failures.set("Project", { count: 1, message });
  statusDetailsExpanded = true;
  renderStatusAndToolbar();
}

function applyContext(context: McpUiHostContext): void {
  applyPreviewHostContext(context, {
    shellEl,
    applyTheme: applyDocumentTheme,
    setLocale: setPreviewLocale,
    onResize: () => controller?.map.resize(),
  });
  updateViewportCompactness();
  renderUi();
}

async function loadProjectPath(path: string): Promise<void> {
  const current = ++generation;
  lastProjectPath = path;
  await disposePreview();
  if (current !== generation) return;
  loading = tStatus("loadingProject");
  notices = [];
  failures.clear();
  statusDetailsExpanded = false;
  noticesDismissed = false;
  renderUi();
  if (!app.getHostCapabilities()?.serverTools) {
    showFailure(tErrors("noServerTools"));
    return;
  }
  try {
    const data = await app.callServerTool({ name: "get_map_preview", arguments: { path } });
    if (current !== generation) {
      closeLatePreview(data);
      return;
    }
    const parsed = parsePreviewResponse(data);
    if (!parsed.ok) {
      if (parsed.shouldCloseSession) closeLatePreview(data);
      showFailure(parsed.error);
      return;
    }
    const { project, previewId, projectVersion } = parsed;
    activeProject = project;
    activeBookmarks = extractPreviewBookmarks(project);
    const pushNotice = (notice: string): void => {
      if (current !== generation) return;
      if (!notices.includes(notice)) notices.push(notice);
      scheduleStatusRender();
    };
    const hostCaps = app.getHostCapabilities();
    consent = createNetworkConsent(
      consentEl,
      previewId,
      callServerTool,
      pushNotice,
      previewOrigins(project),
      () => current === generation && renderStatusAndToolbar(),
    );
    addProtocol("geolibre-preview", consent.load);
    notices = unsupportedContent(project);
    loading = tStatus("loadingResources");
    controller = renderProject(mapEl, project, {
      transformRequest: consent.transformRequest,
      fetchRange: consent.fetchRange,
      fetchJson: consent.fetchJson,
      fullscreenContainer: shellEl,
      canShareContext: Boolean(hostCaps?.updateModelContext),
      canSendMessage: Boolean(hostCaps?.message),
      onShareFeature: (item, title, mode, lngLat, camera) =>
        authoringSession?.shareFeature(item, title, mode, lngLat, camera) ?? false,
      onCameraChange: (camera) => {
        if (current !== generation) return;
        authoringSession?.setCurrentCamera(camera);
        scheduleStatusRender();
      },
      onNotice: pushNotice,
      onReady() {
        if (current !== generation) return;
        loading = "";
        renderStatusAndToolbar();
      },
      onError(source, message) {
        if (current !== generation) return;
        const previous = failures.get(source);
        failures.set(source, { count: (previous?.count ?? 0) + 1, message });
        scheduleStatusRender();
      },
      onStateChange: () => current === generation && renderUi(),
      onAnnounce: announce,
    });
    authoringSession = createPreviewAuthoringSession({
      project,
      projectPath: path,
      previewId,
      projectVersion,
      initialVisibility: controller.getVisibilityMap(),
      callTool: callServerTool,
      host: contextHost,
      onChange: () => current === generation && renderUi(),
      onAnnounce: announce,
    });
    updateViewportCompactness();
    drawers = initialPreviewDrawers(
      project,
      activeBookmarks.length,
      currentLegendModel(),
      compactViewport,
    );
    renderUi();
  } catch (error) {
    if (current !== generation) return;
    await disposePreview();
    if (current !== generation) return;
    showFailure(
      tErrors("loadPreviewFailed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

document.addEventListener("keydown", (event) => {
  handlePreviewEscapeKey(event, {
    consentHidden: Boolean(consentEl.hidden),
    closePopup: () => controller?.closePopup() ?? false,
    ...drawers,
    closeLayers: () => patchDrawers({ layersOpen: false }),
    closeBookmarks: () => patchDrawers({ bookmarksOpen: false }),
    closeLegend: () => patchDrawers({ legendOpen: false }),
    toolbarEl,
  });
});

onPreviewLocaleChange(() => {
  if (activeProject) activeBookmarks = extractPreviewBookmarks(activeProject);
  controller?.refreshPopup();
  controller?.refreshControlsLocale();
  renderUi();
});

if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => {
    const wasCompact = compactViewport;
    updateViewportCompactness();
    controller?.map.resize();
    if (compactViewport && (drawers.layersOpen || drawers.bookmarksOpen) && drawers.legendOpen) {
      drawers = { ...drawers, legendOpen: false };
    }
    if (wasCompact !== compactViewport) renderUi();
  }).observe(shellEl);
}

app.addEventListener("hostcontextchanged", applyContext);
app.addEventListener("toolresult", async (result) => {
  const parsed = parseToolResultPath(result);
  if (!parsed.ok) {
    generation++;
    await disposePreview();
    showFailure(parsed.error);
    return;
  }
  await loadProjectPath(parsed.path);
});

setPreviewLocale();
updateViewportCompactness();
updatePreviewLandmarks(shellEl, mapEl, toolbarEl);
try {
  await app.connect();
  applyContext(app.getHostContext() ?? {});
} catch (error) {
  showFailure(
    tErrors("hostConnectFailed", {
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

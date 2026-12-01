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
import * as ui from "./preview-toolbar";
import { renderProject, type PreviewMapController } from "./render";
import { formatStatusAnnouncement, renderStatusBanner } from "./status-banner";
import { applyLiveStyleInput } from "./style-editor";
import { previewOrigins, unsupportedContent } from "./unsupported-content";

const tLayers = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");
const tStatus = previewI18n.getFixedT(null, "translation", "mcpPreview.status");
const tErrors = previewI18n.getFixedT(null, "translation", "mcpPreview.errors");

const app = new App({ name: "GeoLibre map preview", version: "1.0.0" });
const els = ui.getPreviewShellElements();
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
let drawers: ui.PreviewDrawerState = ui.closedPreviewDrawers();
let statusDetailsExpanded = false;
let noticesDismissed = false;
let compactViewport = false;
let statusFrame: number | undefined;
let lastStatusAnnouncement = "";
const announce = ui.createScreenReaderAnnouncer(els.announcerEl);
const callServerTool: typeof app.callServerTool = (params, options) =>
  app.callServerTool(params, options);
const contextHost: PreviewModelContextHost = {
  getHostCapabilities: () => app.getHostCapabilities(),
  updateModelContext: (params, options) => app.updateModelContext(params, options),
  sendMessage: (params, options) => app.sendMessage(params, options),
};

const updateViewportCompactness = (): void => {
  compactViewport = ui.syncViewportCompactness(shellEl);
};

function renderStatus(): void {
  const authoring = authoringSession?.getSnapshot(controller?.getVisibilityMap());
  const bannerState = {
    loading,
    blockedOrigins: consent?.getBlockedOrigins() ?? [],
    failures: ui.formatPreviewFailureEntries(failures),
    notices,
    detailsExpanded: statusDetailsExpanded,
    noticesDismissed,
    canRetry: Boolean(controller || lastProjectPath),
    staleConflict: authoring?.staleConflict,
    authoringNotice: authoring?.authoringNotice,
  };
  ui.preserveContainerFocus(statusEl, () =>
    renderStatusBanner(statusEl, bannerState, {
      onReviewConnections: () => void handleReviewConnections(),
      onRetry: () => void handleRetry(),
      onReloadProject: () => {
        if (lastProjectPath) void loadProjectPath(lastProjectPath);
      },
      onDismissAuthoringNotice: () => authoringSession?.dismissNotice(),
      onToggleDetails: () => {
        statusDetailsExpanded = !statusDetailsExpanded;
        renderStatus();
      },
      onDismissNotices: () => {
        noticesDismissed = true;
        statusDetailsExpanded = false;
        renderStatusAndToolbar();
        ui.focusToolbarButton(toolbarEl, "notices");
      },
    }),
  );
  lastStatusAnnouncement = ui.syncStatusAnnouncement(
    formatStatusAnnouncement(bannerState),
    lastStatusAnnouncement,
    announce,
  );
  mapEl.setAttribute("aria-busy", String(Boolean(loading)));
}

const toggleDrawer = (kind: "layers" | "bookmarks" | "legend"): void => {
  drawers = ui.nextPreviewDrawerState(drawers, kind, compactViewport);
  renderUi();
  ui.focusOpenedDrawer(kind, drawers, els);
};

function savePreviewState(includeCamera: boolean): void {
  if (!authoringSession || !controller) return;
  const target = controller;
  const currentGen = generation;
  void authoringSession.saveState({
    includeCamera,
    currentVisibility: target.getVisibilityMap(),
    onSavedCamera: (camera) => {
      if (currentGen === generation && controller === target) target.setSavedMapView(camera);
    },
  });
}

function renderToolbar(hasLegend: boolean): void {
  const authoring = authoringSession?.getSnapshot(controller?.getVisibilityMap());
  ui.preserveContainerFocus(toolbarEl, () =>
    ui.renderPreviewToolbar(
      toolbarEl,
      ui.buildPreviewToolbarState({
        visible: Boolean(activeProject && controller),
        layerCount: activeProject?.layers.length ?? 0,
        drawers,
        hasLegend,
        bookmarkCount: activeBookmarks.length,
        blockedOriginCount: consent?.getBlockedOrigins().length ?? 0,
        dismissedNoticeCount: noticesDismissed ? notices.length : 0,
        compact: compactViewport,
        authoring,
      }),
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
          ui.focusStatusDetailsToggle(statusEl);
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
  renderToolbar(ui.hasRenderableLegend(currentLegendModel()));
  renderStatus();
}

function scheduleStatusRender(): void {
  if (statusFrame !== undefined) return;
  statusFrame = window.requestAnimationFrame(() => {
    statusFrame = undefined;
    renderStatusAndToolbar();
  });
}

function patchDrawers(patch: Partial<ui.PreviewDrawerState>): void {
  drawers = { ...drawers, ...patch };
  renderUi();
}

function handlePreviewStyleInput(
  layerId: string,
  draft: Parameters<typeof applyLiveStyleInput>[0]["draft"],
): void {
  applyLiveStyleInput({
    layerId,
    draft,
    inspectorEl,
    updateDraft: (id, next) =>
      authoringSession?.updateStyleDraft(id, next, { silent: true }) ?? null,
    previewOnMap: (id, next, mode, baseline) =>
      void controller?.previewLayerStyle(id, next, mode, baseline),
    getSaveFlags: () => authoringSession?.getSnapshot(controller?.getVisibilityMap()),
  });
}

function handleStyleApply(layerId: string): void {
  const target = controller;
  const currentGen = generation;
  void authoringSession?.applyStyle(layerId, (id, saved) => {
    if (currentGen === generation && controller === target) target?.commitLayerStyle(id, saved);
  });
}

function renderUi(): void {
  if (statusFrame !== undefined) {
    window.cancelAnimationFrame(statusFrame);
    statusFrame = undefined;
  }
  ui.updatePreviewLandmarks(shellEl, mapEl, toolbarEl);
  const legendModel = currentLegendModel();
  renderToolbar(ui.hasRenderableLegend(legendModel));
  const authoring = authoringSession?.getSnapshot(controller?.getVisibilityMap());
  ui.preserveContainersFocus([inspectorEl, bookmarksEl, legendEl], () =>
    ui.renderPreviewDrawers({
      ...els,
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
      onPreviewStyle: handlePreviewStyleInput,
      onApplyStyle: handleStyleApply,
      onResetStyle: (id) => {
        const reset = authoringSession?.resetStyleDraft(id);
        if (reset) controller?.previewLayerStyle(id, reset.baseline, reset.mode, reset.baseline);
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
  ui.focusToolbarAfterReview(toolbarEl);
}

const handleRetry = async (): Promise<void> => {
  if (controller) retryActiveController();
  else if (lastProjectPath) await loadProjectPath(lastProjectPath);
};

async function disposePreview(): Promise<void> {
  const previousConsent = consent;
  const previousController = controller;
  authoringSession?.dispose();
  consent = undefined;
  controller = undefined;
  authoringSession = undefined;
  activeProject = undefined;
  activeBookmarks = [];
  drawers = ui.closedPreviewDrawers();
  statusDetailsExpanded = false;
  noticesDismissed = false;
  previousController?.map.remove();
  removeProtocol("geolibre-preview");
  renderUi();
  await previousConsent?.dispose();
}

function closeLatePreview(data: { structuredContent?: unknown }): void {
  const previewId = ui.extractPreviewSessionId(data.structuredContent);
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
  ui.applyPreviewHostContext(context, {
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
    const parsed = ui.parsePreviewResponse(data);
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
        ui.recordPreviewFailure(failures, source, message);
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
    drawers = ui.initialPreviewDrawers(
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
  ui.handlePreviewEscapeKey(event, {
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
    drawers = ui.reconcileCompactDrawers(drawers, compactViewport);
    if (wasCompact !== compactViewport) renderUi();
  }).observe(shellEl);
}

app.addEventListener("hostcontextchanged", applyContext);
app.addEventListener("toolresult", async (result) => {
  const parsed = ui.parseToolResultPath(result);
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
ui.updatePreviewLandmarks(shellEl, mapEl, toolbarEl);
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

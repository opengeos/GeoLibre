import "./maplibre-worker";
import "./style.css";
import type { GeoLibreProject } from "@geolibre/core";
import { App, applyDocumentTheme, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { addProtocol, removeProtocol } from "maplibre-gl";
import { buildPreviewLegendModel } from "./legend-panel";
import { closeMapPreview, createNetworkConsent, type NetworkConsent } from "./network-consent";
import {
  getPreviewLocale,
  onPreviewLocaleChange,
  previewI18n,
  setPreviewLocale,
} from "./preview-i18n";
import {
  createScreenReaderAnnouncer,
  extractPreviewSessionId,
  focusToolbarButton,
  isCompactViewport,
  parsePreviewResponse,
  parseToolResultPath,
  preserveContainerFocus,
  renderPreviewDrawers,
  renderPreviewToolbar,
  resolveHostHeight,
  updatePreviewLandmarks,
} from "./preview-toolbar";
import { renderProject, type PreviewMapController } from "./render";
import {
  formatStatusAnnouncement,
  renderStatusBanner,
  type StatusFailureEntry,
} from "./status-banner";
import { previewOrigins, unsupportedContent } from "./unsupported-content";

const tLayers = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");
const tStatus = previewI18n.getFixedT(null, "translation", "mcpPreview.status");

const app = new App({ name: "GeoLibre map preview", version: "1.0.0" });
const shellEl = document.getElementById("preview-shell")!;
const mapEl = document.getElementById("map")!;
const toolbarEl = document.getElementById("toolbar")!;
const inspectorEl = document.getElementById("inspector-panel")!;
const legendEl = document.getElementById("legend-panel")!;
const statusEl = document.getElementById("status")!;
const announcerEl = document.getElementById("sr-announcer")!;
const consentEl = document.getElementById("network-consent")!;

let controller: PreviewMapController | undefined;
let consent: NetworkConsent | undefined;
let activeProject: GeoLibreProject | undefined;
let lastProjectPath: string | undefined;
let generation = 0;
let loading = "";
let notices: string[] = [];
const failures = new globalThis.Map<string, { count: number; message: string }>();

let layersOpen = false;
let legendOpen = false;
let legendCollapsed = false;
let statusDetailsExpanded = false;
let noticesDismissed = false;
let compactViewport = false;
let statusFrame: number | undefined;
let lastStatusAnnouncement = "";

const announce = createScreenReaderAnnouncer(announcerEl);

function updateViewportCompactness(): void {
  const rect = shellEl.getBoundingClientRect();
  compactViewport = isCompactViewport(
    rect.width || window.innerWidth,
    rect.height || window.innerHeight,
  );
  shellEl.dataset.compact = compactViewport ? "true" : "false";
}

function renderStatus(): void {
  const failureEntries: StatusFailureEntry[] = [];
  for (const [source, failure] of failures) {
    failureEntries.push({ source, message: failure.message, count: failure.count });
  }
  const bannerState = {
    loading,
    blockedOrigins: consent?.getBlockedOrigins() ?? [],
    failures: failureEntries,
    notices,
    detailsExpanded: statusDetailsExpanded,
    noticesDismissed,
    canRetry: Boolean(controller || lastProjectPath),
  };
  preserveContainerFocus(statusEl, () =>
    renderStatusBanner(statusEl, bannerState, {
      onReviewConnections: () => {
        void handleReviewConnections();
      },
      onRetry: () => {
        void handleRetry();
      },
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

function renderToolbar(hasLegend: boolean): void {
  preserveContainerFocus(toolbarEl, () =>
    renderPreviewToolbar(
      toolbarEl,
      {
        visible: Boolean(activeProject && controller),
        layerCount: activeProject?.layers.length ?? 0,
        layersOpen,
        hasLegend,
        legendOpen,
        blockedOriginCount: consent?.getBlockedOrigins().length ?? 0,
        dismissedNoticeCount: noticesDismissed ? notices.length : 0,
        compact: compactViewport,
      },
      {
        onToggleLayers: () => {
          layersOpen = !layersOpen;
          if (layersOpen && compactViewport) legendOpen = false;
          renderUi();
          if (layersOpen) inspectorEl.querySelector<HTMLButtonElement>("button")?.focus();
        },
        onToggleLegend: () => {
          legendOpen = !legendOpen;
          if (legendOpen) {
            legendCollapsed = false;
            if (compactViewport) layersOpen = false;
          }
          renderUi();
          if (legendOpen) legendEl.querySelector<HTMLButtonElement>("button")?.focus();
        },
        onResetView: () => {
          controller?.resetView();
          announce(tLayers("announcedResetView"));
        },
        onReviewConnections: () => {
          void handleReviewConnections();
        },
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

function currentLegendModel() {
  return activeProject && controller
    ? buildPreviewLegendModel(activeProject, controller.getVisibilityMap(), getPreviewLocale())
    : null;
}

/** Update only the status banner and toolbar without rebuilding open drawers. */
function renderStatusAndToolbar(): void {
  const legendModel = currentLegendModel();
  const hasLegend = Boolean(
    legendModel && (legendModel.hasContent || legendModel.hasExplicitContent),
  );
  renderToolbar(hasLegend);
  renderStatus();
}

/** Coalesce bursty error/notice updates into one animation frame. */
function scheduleStatusRender(): void {
  if (statusFrame !== undefined) return;
  statusFrame = window.requestAnimationFrame(() => {
    statusFrame = undefined;
    renderStatusAndToolbar();
  });
}

function renderUi(): void {
  if (statusFrame !== undefined) {
    window.cancelAnimationFrame(statusFrame);
    statusFrame = undefined;
  }
  updatePreviewLandmarks(shellEl, mapEl, toolbarEl);
  const legendModel = currentLegendModel();
  const hasLegend = Boolean(
    legendModel && (legendModel.hasContent || legendModel.hasExplicitContent),
  );
  renderToolbar(hasLegend);
  preserveContainerFocus(inspectorEl, () =>
    preserveContainerFocus(legendEl, () =>
      renderPreviewDrawers({
        inspectorEl,
        legendEl,
        toolbarEl,
        project: activeProject,
        visibilityById: controller?.getVisibilityMap(),
        discoveredBounds: controller?.getDiscoveredBounds(),
        legendModel,
        layersOpen,
        legendOpen,
        legendCollapsed,
        onToggleVisibility: (layerId, visible) =>
          controller?.setLayerVisible(layerId, visible) ?? false,
        onZoomToLayer: (layerId) => controller?.zoomToLayer(layerId) ?? false,
        onResetView: () => controller?.resetView(),
        onCloseLayers: () => {
          layersOpen = false;
          renderUi();
        },
        onToggleLegendCollapsed: () => {
          legendCollapsed = !legendCollapsed;
          renderUi();
        },
        onCloseLegend: () => {
          legendOpen = false;
          renderUi();
        },
        onAnnounce: announce,
      }),
    ),
  );
  renderStatus();
}

async function handleReviewConnections(): Promise<void> {
  if (!consent) return;
  const current = generation;
  const allowed = await consent.reviewBlockedOrigins();
  if (current !== generation) return;
  if (allowed) {
    failures.clear();
    loading = tStatus("retrying");
    renderStatusAndToolbar();
    const reloadingStyle = controller?.retryFailed() ?? false;
    announce(tStatus("announcedAllowed"));
    if (!reloadingStyle) {
      loading = "";
      renderStatusAndToolbar();
    }
  } else {
    announce(tStatus("announcedKeptBlocked"));
    renderStatusAndToolbar();
  }
  const hasConnectionsBtn = Boolean(
    toolbarEl.querySelector('button[data-toolbar-action="connections"]'),
  );
  focusToolbarButton(toolbarEl, hasConnectionsBtn ? "connections" : "layers");
}

async function handleRetry(): Promise<void> {
  if (controller) {
    failures.clear();
    loading = tStatus("retrying");
    renderStatusAndToolbar();
    const reloadingStyle = controller.retryFailed();
    if (!reloadingStyle) {
      loading = "";
      renderStatusAndToolbar();
    }
    return;
  }
  if (lastProjectPath) await loadProjectPath(lastProjectPath);
}

async function disposePreview(): Promise<void> {
  const previousConsent = consent;
  const previousController = controller;
  consent = undefined;
  controller = undefined;
  activeProject = undefined;
  layersOpen = false;
  legendOpen = false;
  legendCollapsed = false;
  statusDetailsExpanded = false;
  noticesDismissed = false;
  previousController?.map.remove();
  removeProtocol("geolibre-preview");
  renderUi();
  await previousConsent?.dispose();
}

function closeLatePreview(data: { structuredContent?: unknown }): void {
  const previewId = extractPreviewSessionId(data.structuredContent);
  if (!previewId) return;
  void closeMapPreview(previewId, (params, options) => app.callServerTool(params, options));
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
  if (context.theme) {
    applyDocumentTheme(context.theme);
    document.documentElement.classList.toggle("dark", context.theme === "dark");
  }
  if (context.locale) setPreviewLocale(context.locale);
  const height = resolveHostHeight(context);
  if (height !== undefined) {
    shellEl.style.height = `${height}px`;
    controller?.map.resize();
  }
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
    showFailure(
      "This host does not let previews call server tools, so the map data cannot be loaded. Reopen this view in a host with server-tool support.",
    );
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
    const { project, previewId } = parsed;
    activeProject = project;
    consent = createNetworkConsent(
      consentEl,
      previewId,
      (params, options) => app.callServerTool(params, options),
      (notice) => {
        if (current !== generation) return;
        if (!notices.includes(notice)) notices.push(notice);
        scheduleStatusRender();
      },
      previewOrigins(project),
      () => {
        if (current !== generation) return;
        renderStatusAndToolbar();
      },
    );
    addProtocol("geolibre-preview", consent.load);
    notices = unsupportedContent(project);
    loading = tStatus("loadingResources");
    controller = renderProject(mapEl, project, {
      transformRequest: consent.transformRequest,
      fetchRange: consent.fetchRange,
      onNotice(notice) {
        if (current !== generation) return;
        if (!notices.includes(notice)) notices.push(notice);
        scheduleStatusRender();
      },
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
      onStateChange() {
        if (current !== generation) return;
        renderUi();
      },
      onAnnounce: announce,
    });

    updateViewportCompactness();
    const legendModel = currentLegendModel();
    if (legendModel && legendModel.hasExplicitContent && legendModel.hasContent) {
      legendOpen = !compactViewport;
      legendCollapsed = legendModel.defaultCollapsed;
    }
    renderUi();
  } catch (error) {
    if (current !== generation) return;
    await disposePreview();
    if (current !== generation) return;
    showFailure(
      `Could not load the preview: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented || !consentEl.hidden) return;
  if (controller?.closePopup()) {
    event.preventDefault();
    return;
  }
  if (layersOpen) {
    event.preventDefault();
    layersOpen = false;
    renderUi();
    focusToolbarButton(toolbarEl, "layers");
    return;
  }
  if (legendOpen) {
    event.preventDefault();
    legendOpen = false;
    renderUi();
    focusToolbarButton(toolbarEl, "legend");
  }
});

onPreviewLocaleChange(() => {
  controller?.refreshPopup();
  renderUi();
});

if (typeof ResizeObserver !== "undefined") {
  const observer = new ResizeObserver(() => {
    const wasCompact = compactViewport;
    updateViewportCompactness();
    controller?.map.resize();
    if (compactViewport && layersOpen && legendOpen) legendOpen = false;
    if (wasCompact !== compactViewport) renderUi();
  });
  observer.observe(shellEl);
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
    `Could not connect to the preview host: ${error instanceof Error ? error.message : String(error)}`,
  );
}

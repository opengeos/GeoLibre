import "./maplibre-worker";
import "./style.css";
import { parseProject, type GeoLibreProject } from "@geolibre/core";
import { App, applyDocumentTheme, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { addProtocol, removeProtocol } from "maplibre-gl";
import { z } from "zod";
import { buildLayerInspectorEntries, renderLayerInspector } from "./layer-inspector";
import { buildPreviewLegendModel, renderLegendPanel } from "./legend-panel";
import { closeMapPreview, createNetworkConsent, type NetworkConsent } from "./network-consent";
import {
  getPreviewLocale,
  onPreviewLocaleChange,
  previewI18n,
  setPreviewLocale,
} from "./preview-i18n";
import {
  createScreenReaderAnnouncer,
  escapeSelectorValue,
  focusToolbarButton,
  isCompactViewport,
  parseToolResultPath,
  renderPreviewToolbar,
  resolveHostHeight,
  updatePreviewLandmarks,
} from "./preview-toolbar";
import { renderProject, type PreviewMapController } from "./render";
import { renderStatusBanner, type StatusFailureEntry } from "./status-banner";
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

const announce = createScreenReaderAnnouncer(announcerEl);
const previewSchema = z.object({ project: z.unknown(), previewId: z.string().min(1) });
const previewSessionSchema = z.object({ previewId: z.string().min(1) });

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
  renderStatusBanner(
    statusEl,
    {
      loading,
      blockedOrigins: consent?.getBlockedOrigins() ?? [],
      failures: failureEntries,
      notices,
      detailsExpanded: statusDetailsExpanded,
      noticesDismissed,
      canRetry: Boolean(controller || lastProjectPath),
    },
    {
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
        renderUi();
      },
    },
  );
  mapEl.setAttribute("aria-busy", String(Boolean(loading)));
}

function renderUi(): void {
  updatePreviewLandmarks(shellEl, mapEl, toolbarEl);
  const legendModel =
    activeProject && controller
      ? buildPreviewLegendModel(activeProject, controller.getVisibilityMap(), getPreviewLocale())
      : null;
  const hasLegend = Boolean(
    legendModel && (legendModel.hasContent || legendModel.hasExplicitContent),
  );

  renderPreviewToolbar(
    toolbarEl,
    {
      visible: Boolean(activeProject && controller),
      layerCount: activeProject?.layers.length ?? 0,
      layersOpen,
      hasLegend,
      legendOpen,
      blockedOriginCount: consent?.getBlockedOrigins().length ?? 0,
      dismissedNoticeCount: noticesDismissed && failures.size === 0 ? notices.length : 0,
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
        renderUi();
      },
    },
  );

  if (!activeProject || !controller) {
    inspectorEl.hidden = true;
    inspectorEl.replaceChildren();
    legendEl.hidden = true;
    legendEl.replaceChildren();
    renderStatus();
    return;
  }

  inspectorEl.hidden = !layersOpen;
  if (layersOpen) {
    const entries = buildLayerInspectorEntries(
      activeProject,
      controller.getVisibilityMap(),
      controller.getDiscoveredBounds(),
    );
    renderLayerInspector(inspectorEl, entries, {
      onToggleVisibility: (layerId, visible) => {
        if (!controller?.setLayerVisible(layerId, visible)) return;
        const entry = entries.find((item) => item.id === layerId);
        if (entry) {
          announce(tLayers(visible ? "announcedShown" : "announcedHidden", { name: entry.name }));
        }
        renderUi();
        inspectorEl
          .querySelector<HTMLButtonElement>(
            `button[data-layer-toggle="${escapeSelectorValue(layerId)}"]`,
          )
          ?.focus();
      },
      onZoomToLayer: (layerId) => {
        if (!controller?.zoomToLayer(layerId)) return;
        const entry = entries.find((item) => item.id === layerId);
        if (entry) announce(tLayers("announcedZoomed", { name: entry.name }));
      },
      onResetView: () => {
        controller?.resetView();
        announce(tLayers("announcedResetView"));
      },
      onClose: () => {
        layersOpen = false;
        renderUi();
        focusToolbarButton(toolbarEl, "layers");
      },
    });
  } else {
    inspectorEl.replaceChildren();
  }

  legendEl.hidden = !legendOpen || !hasLegend || !legendModel;
  if (!legendEl.hidden && legendModel) {
    renderLegendPanel(legendEl, legendModel, legendCollapsed, {
      onToggleCollapsed: () => {
        legendCollapsed = !legendCollapsed;
        renderUi();
        legendEl.querySelector<HTMLButtonElement>('button[data-legend-action="collapse"]')?.focus();
      },
      onClose: () => {
        legendOpen = false;
        renderUi();
        focusToolbarButton(toolbarEl, "legend");
      },
    });
  } else {
    legendEl.replaceChildren();
  }

  renderStatus();
}

async function handleReviewConnections(): Promise<void> {
  if (!consent) return;
  const allowed = await consent.reviewBlockedOrigins();
  if (allowed) {
    failures.clear();
    loading = tStatus("retrying");
    renderUi();
    const reloadingStyle = controller?.retryFailed() ?? false;
    announce(tStatus("announcedAllowed"));
    if (!reloadingStyle) {
      loading = "";
      renderUi();
    }
  } else {
    announce(tStatus("announcedKeptBlocked"));
    renderUi();
  }
}

async function handleRetry(): Promise<void> {
  if (controller) {
    failures.clear();
    loading = tStatus("retrying");
    renderUi();
    const reloadingStyle = controller.retryFailed();
    if (!reloadingStyle) {
      loading = "";
      renderUi();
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
  const parsed = previewSessionSchema.safeParse(data.structuredContent);
  if (!parsed.success) return;
  void closeMapPreview(parsed.data.previewId, (params, options) =>
    app.callServerTool(params, options),
  );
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
  renderUi();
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
    const preview = previewSchema.safeParse(data.structuredContent);
    if (current !== generation) {
      closeLatePreview(data);
      return;
    }
    if (data.isError) {
      showFailure(
        data.content?.find((item) => item.type === "text")?.text ?? "get_map_preview failed",
      );
      return;
    }
    if (!preview.success) {
      closeLatePreview(data);
      throw new Error(
        "The server returned an invalid preview session. Reopen the preview or update the GeoLibre MCP server.",
      );
    }
    let project: ReturnType<typeof parseProject>;
    try {
      project = parseProject(JSON.stringify(preview.data.project));
    } catch (error) {
      closeLatePreview(data);
      throw error;
    }
    activeProject = project;
    consent = createNetworkConsent(
      consentEl,
      preview.data.previewId,
      (params, options) => app.callServerTool(params, options),
      (notice) => {
        if (current !== generation) return;
        if (!notices.includes(notice)) notices.push(notice);
        renderUi();
      },
      previewOrigins(project),
      () => {
        if (current !== generation) return;
        renderUi();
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
        renderUi();
      },
      onReady() {
        if (current !== generation) return;
        loading = "";
        renderUi();
      },
      onError(source, message) {
        if (current !== generation) return;
        const previous = failures.get(source);
        failures.set(source, { count: (previous?.count ?? 0) + 1, message });
        renderUi();
      },
      onStateChange() {
        if (current !== generation) return;
        renderUi();
      },
      onAnnounce: announce,
    });

    updateViewportCompactness();
    const legendModel = buildPreviewLegendModel(
      project,
      controller.getVisibilityMap(),
      getPreviewLocale(),
    );
    if (legendModel.hasExplicitContent && legendModel.hasContent) {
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
  if (event.key !== "Escape" || !consentEl.hidden) return;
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

import { parseProject, type GeoLibreProject } from "@geolibre/core";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { Bookmark, createElement, Info, Layers, List, RotateCcw, Save, ShieldAlert } from "lucide";
import { z } from "zod";
import {
  buildLayerInspectorEntries,
  renderLayerInspector,
  type BoundsTuple,
} from "./layer-inspector";
import { renderLegendPanel, type PreviewLegendModel } from "./legend-panel";
import {
  planPreviewControls,
  renderBookmarksPanel,
  type PreviewBookmarkItem,
} from "./preview-controls";
import { previewI18n } from "./preview-i18n";
import type { LayerStyleDraft } from "./style-editor";

const tToolbar = previewI18n.getFixedT(null, "translation", "mcpPreview.toolbar");
const tLayers = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");
const tBookmarks = previewI18n.getFixedT(null, "translation", "mcpPreview.bookmarks");
const tStatus = previewI18n.getFixedT(null, "translation", "mcpPreview.status");
const tErrors = previewI18n.getFixedT(null, "translation", "mcpPreview.errors");
const summarySchema = z.object({ path: z.string().optional() });
const previewSchema = z.object({
  project: z.unknown(),
  previewId: z.string().min(1),
  projectVersion: z.string().min(1).optional(),
});
const previewSessionSchema = z.object({ previewId: z.string().min(1) });

/** Extract `previewId` from a late or failed `get_map_preview` payload, if present. */
export function extractPreviewSessionId(structuredContent: unknown): string | null {
  const parsed = previewSessionSchema.safeParse(structuredContent);
  return parsed.success ? parsed.data.previewId : null;
}

/** Validate a `get_map_preview` tool result into a parsed project and preview session id. */
export function parsePreviewResponse(data: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}):
  | { ok: true; project: GeoLibreProject; previewId: string; projectVersion?: string }
  | { ok: false; error: string; shouldCloseSession: boolean } {
  if (data.isError) {
    return {
      ok: false,
      error:
        data.content?.find((item) => item.type === "text")?.text ?? tErrors("getMapPreviewFailed"),
      shouldCloseSession: false,
    };
  }
  const preview = previewSchema.safeParse(data.structuredContent);
  if (!preview.success) {
    return {
      ok: false,
      error: tErrors("invalidPreviewSession"),
      shouldCloseSession: true,
    };
  }
  try {
    const project = parseProject(JSON.stringify(preview.data.project));
    return {
      ok: true,
      project,
      previewId: preview.data.previewId,
      projectVersion: preview.data.projectVersion,
    };
  } catch (error) {
    return {
      ok: false,
      error: tErrors("loadPreviewFailed", {
        message: error instanceof Error ? error.message : String(error),
      }),
      shouldCloseSession: true,
    };
  }
}

export interface PreviewDrawersOptions {
  inspectorEl: HTMLElement;
  legendEl: HTMLElement;
  bookmarksEl?: HTMLElement;
  toolbarEl: HTMLElement;
  project: GeoLibreProject | undefined;
  visibilityById: ReadonlyMap<string, boolean> | undefined;
  discoveredBounds: ReadonlyMap<string, BoundsTuple> | undefined;
  legendModel: PreviewLegendModel | null;
  bookmarks?: readonly PreviewBookmarkItem[];
  layersOpen: boolean;
  legendOpen: boolean;
  legendCollapsed: boolean;
  bookmarksOpen?: boolean;
  canSave?: boolean;
  visibilityDirty?: boolean;
  savePending?: boolean;
  expandedStyleLayerId?: string | null;
  styleDrafts?: ReadonlyMap<string, LayerStyleDraft>;
  styleBaselines?: ReadonlyMap<string, LayerStyleDraft>;
  styleSavePendingLayerId?: string | null;
  onToggleVisibility(layerId: string, visible: boolean): boolean;
  onZoomToLayer(layerId: string): boolean;
  onResetView(): void;
  onCloseLayers(): void;
  onSaveVisibility?(): void;
  onToggleStyleEditor?(layerId: string): void;
  onPreviewStyle?(layerId: string, draft: LayerStyleDraft): void;
  onApplyStyle?(layerId: string): void;
  onResetStyle?(layerId: string): void;
  onToggleLegendCollapsed(): void;
  onCloseLegend(): void;
  onSelectBookmark?(bookmark: PreviewBookmarkItem): void;
  onCloseBookmarks?(): void;
  onAnnounce(message: string): void;
}

/** Render or clear the collapsible Layers, Bookmarks, and Legend drawers. */
export function renderPreviewDrawers(opts: PreviewDrawersOptions): void {
  const { inspectorEl, legendEl, bookmarksEl, toolbarEl, project, visibilityById, legendModel } =
    opts;
  if (!project || !visibilityById) {
    inspectorEl.hidden = true;
    inspectorEl.replaceChildren();
    legendEl.hidden = true;
    legendEl.replaceChildren();
    if (bookmarksEl) {
      bookmarksEl.hidden = true;
      bookmarksEl.replaceChildren();
    }
    return;
  }

  inspectorEl.hidden = !opts.layersOpen;
  if (opts.layersOpen) {
    const entries = buildLayerInspectorEntries(project, visibilityById, opts.discoveredBounds);
    renderLayerInspector(
      inspectorEl,
      entries,
      {
        onToggleVisibility: (layerId, visible) => {
          if (!opts.onToggleVisibility(layerId, visible)) return;
          const entry = entries.find((item) => item.id === layerId);
          if (entry) {
            opts.onAnnounce(
              tLayers(visible ? "announcedShown" : "announcedHidden", { name: entry.name }),
            );
          }
          inspectorEl
            .querySelector<HTMLButtonElement>(
              `button[data-layer-toggle="${escapeSelectorValue(layerId)}"]`,
            )
            ?.focus();
        },
        onZoomToLayer: (layerId) => {
          if (!opts.onZoomToLayer(layerId)) return;
          const entry = entries.find((item) => item.id === layerId);
          if (entry) opts.onAnnounce(tLayers("announcedZoomed", { name: entry.name }));
        },
        onResetView: () => {
          opts.onResetView();
          opts.onAnnounce(tLayers("announcedResetView"));
        },
        onClose: () => {
          opts.onCloseLayers();
          focusToolbarButton(toolbarEl, "layers");
        },
        onSaveVisibility: opts.onSaveVisibility,
        onToggleStyleEditor: opts.onToggleStyleEditor,
        onPreviewStyle: opts.onPreviewStyle,
        onApplyStyle: opts.onApplyStyle,
        onResetStyle: opts.onResetStyle,
      },
      {
        canSave: opts.canSave,
        visibilityDirty: opts.visibilityDirty,
        savePending: opts.savePending,
        expandedStyleLayerId: opts.expandedStyleLayerId,
        styleDrafts: opts.styleDrafts,
        styleBaselines: opts.styleBaselines,
        styleSavePendingLayerId: opts.styleSavePendingLayerId,
      },
    );
  } else {
    inspectorEl.replaceChildren();
  }

  const hasLegend = Boolean(
    legendModel && (legendModel.hasContent || legendModel.hasExplicitContent),
  );
  legendEl.hidden = !opts.legendOpen || !hasLegend || !legendModel;
  if (!legendEl.hidden && legendModel) {
    renderLegendPanel(legendEl, legendModel, opts.legendCollapsed, {
      onToggleCollapsed: () => {
        opts.onToggleLegendCollapsed();
        legendEl.querySelector<HTMLButtonElement>('button[data-legend-action="collapse"]')?.focus();
      },
      onClose: () => {
        opts.onCloseLegend();
        focusToolbarButton(toolbarEl, "legend");
      },
    });
  } else {
    legendEl.replaceChildren();
  }

  if (bookmarksEl) {
    const bookmarks = opts.bookmarks ?? [];
    bookmarksEl.hidden = !opts.bookmarksOpen || bookmarks.length === 0;
    if (!bookmarksEl.hidden) {
      renderBookmarksPanel(bookmarksEl, bookmarks, {
        onSelect: (bookmark) => {
          opts.onSelectBookmark?.(bookmark);
          opts.onAnnounce(tBookmarks("announcedJumped", { name: bookmark.name }));
          focusToolbarButton(toolbarEl, "bookmarks");
        },
        onClose: () => {
          opts.onCloseBookmarks?.();
          focusToolbarButton(toolbarEl, "bookmarks");
        },
      });
    } else {
      bookmarksEl.replaceChildren();
    }
  }
}

/** Validate a host `show_map` tool result into a project path or user-facing error. */
export function parseToolResultPath(result: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}): { ok: true; path: string } | { ok: false; error: string } {
  if (result.isError) {
    return {
      ok: false,
      error: result.content?.find((item) => item.type === "text")?.text ?? tErrors("showMapFailed"),
    };
  }
  const summary = summarySchema.safeParse(result.structuredContent ?? {});
  if (!summary.success) {
    return { ok: false, error: tErrors("invalidProjectSummary") };
  }
  if (!summary.data.path) {
    return { ok: false, error: tErrors("missingProjectPath") };
  }
  return { ok: true, path: summary.data.path };
}

/** Create a polite screen-reader announcement helper backed by an aria-live element. */
export function createScreenReaderAnnouncer(el: HTMLElement): (message: string) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (message: string) => {
    if (!message) return;
    if (timer !== undefined) clearTimeout(timer);
    el.textContent = "";
    timer = setTimeout(() => {
      el.textContent = message;
    }, 20);
  };
}

const DEFAULT_PREVIEW_HEIGHT = 480;

/**
 * Extract a usable container height in pixels from host context dimensions.
 * Fixed `height` is applied directly; `maxHeight` caps the 480px default without
 * stretching the preview beyond it.
 */
export function resolveHostHeight(context: McpUiHostContext): number | undefined {
  const dimensions = context.containerDimensions;
  if (!dimensions) return undefined;
  if ("height" in dimensions) {
    const height = dimensions.height;
    return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
  }
  if ("maxHeight" in dimensions) {
    const maxHeight = dimensions.maxHeight;
    return typeof maxHeight === "number" && Number.isFinite(maxHeight) && maxHeight > 0
      ? Math.min(DEFAULT_PREVIEW_HEIGHT, maxHeight)
      : undefined;
  }
  return undefined;
}

/** Escape a layer id safely for CSS attribute selectors. */
export function escapeSelectorValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

/** Focus the toolbar button matching `action`, if present. */
export function focusToolbarButton(toolbar: HTMLElement, action: string): void {
  toolbar.querySelector<HTMLButtonElement>(`button[data-toolbar-action="${action}"]`)?.focus();
}

/** Preserve keyboard focus on a keyed control across a container DOM rebuild. */
export function preserveContainerFocus(container: HTMLElement, render: () => void): void {
  const active =
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  let selector: string | null = null;
  if (active && container.contains(active)) {
    const keyedAttrs: Array<[string, string | undefined]> = [
      ["data-layer-toggle", active.dataset.layerToggle],
      ["data-layer-style-toggle", active.dataset.layerStyleToggle],
      ["data-style-control", active.dataset.styleControl],
      ["data-style-action", active.dataset.styleAction],
      ["data-layer-zoom", active.dataset.layerZoom],
      ["data-inspector-action", active.dataset.inspectorAction],
      ["data-legend-action", active.dataset.legendAction],
      ["data-bookmark-id", active.dataset.bookmarkId],
      ["data-bookmarks-action", active.dataset.bookmarksAction],
      ["data-status-action", active.dataset.statusAction],
      ["data-toolbar-action", active.dataset.toolbarAction],
    ];
    for (const [attr, value] of keyedAttrs) {
      if (value) {
        selector = `[${attr}="${escapeSelectorValue(value)}"]`;
        break;
      }
    }
  }
  render();
  if (selector) {
    const target = container.querySelector<HTMLElement>(selector);
    const isDisabled =
      target instanceof HTMLButtonElement || target instanceof HTMLInputElement
        ? target.disabled
        : false;
    if (target && !isDisabled) {
      target.focus();
      return;
    }
    const fallback =
      container.querySelector<HTMLButtonElement>(
        'button[data-toolbar-action="layers"]:not(:disabled)',
      ) ??
      container.querySelector<HTMLButtonElement>(
        'button[data-toolbar-action="reset-view"]:not(:disabled)',
      ) ??
      container.querySelector<HTMLButtonElement>("button:not(:disabled)");
    fallback?.focus();
  }
}

/** Preserve focus across a rebuild touching several drawer containers at once. */
export function preserveContainersFocus(
  containers: readonly HTMLElement[],
  render: () => void,
): void {
  const active =
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const owner = active ? containers.find((container) => container.contains(active)) : undefined;
  if (owner) {
    preserveContainerFocus(owner, render);
  } else {
    render();
  }
}

/** Apply localized ARIA landmark labels to the preview shell elements. */
export function updatePreviewLandmarks(
  shellEl: HTMLElement,
  mapEl: HTMLElement,
  toolbarEl: HTMLElement,
): void {
  shellEl.setAttribute("aria-label", tToolbar("previewLandmark"));
  mapEl.setAttribute("aria-label", tToolbar("mapLandmark"));
  toolbarEl.setAttribute("aria-label", tToolbar("landmark"));
}

export interface PreviewToolbarState {
  visible: boolean;
  layerCount: number;
  layersOpen: boolean;
  hasLegend: boolean;
  legendOpen: boolean;
  bookmarkCount?: number;
  bookmarksOpen?: boolean;
  blockedOriginCount: number;
  dismissedNoticeCount: number;
  compact: boolean;
  canSave?: boolean;
  cameraDirty?: boolean;
  visibilityDirty?: boolean;
  savePending?: boolean;
}

export interface PreviewToolbarHandlers {
  onToggleLayers(): void;
  onToggleLegend(): void;
  onToggleBookmarks?(): void;
  onResetView(): void;
  onSaveState?(): void;
  onReviewConnections(): void;
  onShowNotices(): void;
}

/** Whether the preview container is compact enough to stack drawers mutually exclusively. */
export function isCompactViewport(width: number, height: number): boolean {
  return (width > 0 && width < 540) || (height > 0 && height < 360);
}

/** Render the top-start inspection toolbar into `container`. */
export function renderPreviewToolbar(
  container: HTMLElement,
  state: PreviewToolbarState,
  handlers: PreviewToolbarHandlers,
): void {
  container.replaceChildren();
  container.setAttribute("aria-label", tToolbar("landmark"));
  if (!state.visible) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  const layersBtn = document.createElement("button");
  layersBtn.type = "button";
  layersBtn.className = "toolbar-btn";
  layersBtn.dataset.toolbarAction = "layers";
  layersBtn.setAttribute("aria-expanded", String(state.layersOpen));
  layersBtn.setAttribute("aria-controls", "inspector-panel");
  layersBtn.classList.toggle("toolbar-btn-active", state.layersOpen);
  layersBtn.append(
    createElement(Layers, { width: 14, height: 14, "aria-hidden": "true" }),
    document.createTextNode(
      state.compact ? tToolbar("layers") : tToolbar("layersCount", { count: state.layerCount }),
    ),
  );
  layersBtn.addEventListener("click", () => handlers.onToggleLayers());
  container.append(layersBtn);

  if (state.hasLegend) {
    const legendBtn = document.createElement("button");
    legendBtn.type = "button";
    legendBtn.className = "toolbar-btn";
    legendBtn.dataset.toolbarAction = "legend";
    legendBtn.setAttribute("aria-expanded", String(state.legendOpen));
    legendBtn.setAttribute("aria-controls", "legend-panel");
    legendBtn.classList.toggle("toolbar-btn-active", state.legendOpen);
    legendBtn.append(
      createElement(List, { width: 14, height: 14, "aria-hidden": "true" }),
      document.createTextNode(tToolbar("legend")),
    );
    legendBtn.addEventListener("click", () => handlers.onToggleLegend());
    container.append(legendBtn);
  }

  const bookmarkCount = state.bookmarkCount ?? 0;
  if (bookmarkCount > 0 && handlers.onToggleBookmarks) {
    const bookmarksBtn = document.createElement("button");
    bookmarksBtn.type = "button";
    bookmarksBtn.className = "toolbar-btn";
    bookmarksBtn.dataset.toolbarAction = "bookmarks";
    bookmarksBtn.setAttribute("aria-expanded", String(Boolean(state.bookmarksOpen)));
    bookmarksBtn.setAttribute("aria-controls", "bookmarks-panel");
    bookmarksBtn.classList.toggle("toolbar-btn-active", Boolean(state.bookmarksOpen));
    bookmarksBtn.append(
      createElement(Bookmark, { width: 14, height: 14, "aria-hidden": "true" }),
      document.createTextNode(
        state.compact
          ? tToolbar("bookmarks")
          : tToolbar("bookmarksCount", { count: bookmarkCount }),
      ),
    );
    bookmarksBtn.addEventListener("click", () => handlers.onToggleBookmarks?.());
    container.append(bookmarksBtn);
  }

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "toolbar-btn toolbar-btn-icon-only";
  resetBtn.dataset.toolbarAction = "reset-view";
  resetBtn.setAttribute("aria-label", tToolbar("resetView"));
  resetBtn.title = tToolbar("resetView");
  resetBtn.append(createElement(RotateCcw, { width: 14, height: 14, "aria-hidden": "true" }));
  resetBtn.addEventListener("click", () => handlers.onResetView());
  container.append(resetBtn);

  const hasDirtyState = Boolean(state.cameraDirty || state.visibilityDirty);
  if (state.canSave && (hasDirtyState || state.savePending) && handlers.onSaveState) {
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "toolbar-btn toolbar-btn-primary";
    saveBtn.dataset.toolbarAction = "save-state";
    saveBtn.disabled = Boolean(state.savePending);
    const label = state.savePending
      ? tToolbar("saving")
      : state.cameraDirty && state.visibilityDirty
        ? tToolbar("saveChanges")
        : state.cameraDirty
          ? tToolbar("saveView")
          : tToolbar("saveLayers");
    saveBtn.setAttribute("aria-label", label);
    saveBtn.title = label;
    saveBtn.append(
      createElement(Save, { width: 14, height: 14, "aria-hidden": "true" }),
      document.createTextNode(label),
    );
    saveBtn.addEventListener("click", () => handlers.onSaveState?.());
    container.append(saveBtn);
  }

  if (state.blockedOriginCount > 0) {
    const connBtn = document.createElement("button");
    connBtn.type = "button";
    connBtn.className = "toolbar-btn toolbar-btn-warn";
    connBtn.dataset.toolbarAction = "connections";
    connBtn.setAttribute("aria-label", tStatus("reviewConnections"));
    connBtn.title = tStatus("reviewConnections");
    connBtn.append(
      createElement(ShieldAlert, { width: 14, height: 14, "aria-hidden": "true" }),
      document.createTextNode(String(state.blockedOriginCount)),
    );
    connBtn.addEventListener("click", () => handlers.onReviewConnections());
    container.append(connBtn);
  }

  if (state.dismissedNoticeCount > 0) {
    const notesBtn = document.createElement("button");
    notesBtn.type = "button";
    notesBtn.className = "toolbar-btn";
    notesBtn.dataset.toolbarAction = "notices";
    notesBtn.setAttribute(
      "aria-label",
      tStatus("notesSummary", { count: state.dismissedNoticeCount }),
    );
    notesBtn.append(
      createElement(Info, { width: 14, height: 14, "aria-hidden": "true" }),
      document.createTextNode(String(state.dismissedNoticeCount)),
    );
    notesBtn.addEventListener("click", () => handlers.onShowNotices());
    container.append(notesBtn);
  }
}

/** Dismiss the topmost open preview overlay on Escape and restore focus. */
export function handlePreviewEscapeKey(
  event: KeyboardEvent,
  state: {
    consentHidden: boolean;
    closePopup(): boolean;
    layersOpen: boolean;
    bookmarksOpen: boolean;
    legendOpen: boolean;
    closeLayers(): void;
    closeBookmarks(): void;
    closeLegend(): void;
    toolbarEl: HTMLElement;
  },
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || !state.consentHidden) return false;
  if (state.closePopup()) {
    event.preventDefault();
    return true;
  }
  if (state.layersOpen) {
    event.preventDefault();
    state.closeLayers();
    focusToolbarButton(state.toolbarEl, "layers");
    return true;
  }
  if (state.bookmarksOpen) {
    event.preventDefault();
    state.closeBookmarks();
    focusToolbarButton(state.toolbarEl, "bookmarks");
    return true;
  }
  if (state.legendOpen) {
    event.preventDefault();
    state.closeLegend();
    focusToolbarButton(state.toolbarEl, "legend");
    return true;
  }
  return false;
}

export interface PreviewDrawerState {
  layersOpen: boolean;
  bookmarksOpen: boolean;
  legendOpen: boolean;
  legendCollapsed: boolean;
}

/** Toggle one preview drawer while enforcing mutual exclusivity on compact viewports. */
export function nextPreviewDrawerState(
  current: PreviewDrawerState,
  kind: "layers" | "bookmarks" | "legend",
  compact: boolean,
): PreviewDrawerState {
  if (kind === "layers") {
    const layersOpen = !current.layersOpen;
    return {
      ...current,
      layersOpen,
      bookmarksOpen: layersOpen ? false : current.bookmarksOpen,
      legendOpen: layersOpen && compact ? false : current.legendOpen,
    };
  }
  if (kind === "bookmarks") {
    const bookmarksOpen = !current.bookmarksOpen;
    return {
      ...current,
      bookmarksOpen,
      layersOpen: bookmarksOpen ? false : current.layersOpen,
      legendOpen: bookmarksOpen && compact ? false : current.legendOpen,
    };
  }
  const legendOpen = !current.legendOpen;
  return {
    layersOpen: legendOpen && compact ? false : current.layersOpen,
    bookmarksOpen: legendOpen && compact ? false : current.bookmarksOpen,
    legendOpen,
    legendCollapsed: legendOpen ? false : current.legendCollapsed,
  };
}

/** Compute the initial drawer open/collapsed state right after loading a project. */
export function initialPreviewDrawers(
  project: GeoLibreProject,
  bookmarkCount: number,
  legendModel: PreviewLegendModel | null,
  compact: boolean,
): PreviewDrawerState {
  const bookmarksOpen =
    planPreviewControls(project).bookmarkOpenOnStart && bookmarkCount > 0 && !compact;
  const showExplicitLegend = Boolean(
    legendModel && legendModel.hasExplicitContent && legendModel.hasContent,
  );
  return {
    layersOpen: false,
    bookmarksOpen,
    legendOpen: showExplicitLegend && !compact,
    legendCollapsed: showExplicitLegend ? Boolean(legendModel?.defaultCollapsed) : false,
  };
}

/** Focus the first button inside whichever drawer just opened. */
export function focusOpenedDrawer(
  kind: "layers" | "bookmarks" | "legend",
  drawers: PreviewDrawerState,
  panels: { inspectorEl: HTMLElement; bookmarksEl: HTMLElement; legendEl: HTMLElement },
): void {
  const target =
    kind === "layers" && drawers.layersOpen
      ? panels.inspectorEl
      : kind === "bookmarks" && drawers.bookmarksOpen
        ? panels.bookmarksEl
        : kind === "legend" && drawers.legendOpen
          ? panels.legendEl
          : null;
  target?.querySelector<HTMLButtonElement>("button")?.focus();
}

/** Whether a built legend model has anything to show in the Legend drawer. */
export function hasRenderableLegend(legendModel: PreviewLegendModel | null): boolean {
  return Boolean(legendModel && (legendModel.hasContent || legendModel.hasExplicitContent));
}

export interface PreviewShellElements {
  shellEl: HTMLElement;
  mapEl: HTMLElement;
  toolbarEl: HTMLElement;
  inspectorEl: HTMLElement;
  bookmarksEl: HTMLElement;
  legendEl: HTMLElement;
  statusEl: HTMLElement;
  announcerEl: HTMLElement;
  consentEl: HTMLElement;
}

/** Resolve all fixed preview shell DOM landmarks once at startup. */
export function getPreviewShellElements(): PreviewShellElements {
  const byId = (id: string): HTMLElement => document.getElementById(id)!;
  return {
    shellEl: byId("preview-shell"),
    mapEl: byId("map"),
    toolbarEl: byId("toolbar"),
    inspectorEl: byId("inspector-panel"),
    bookmarksEl: byId("bookmarks-panel"),
    legendEl: byId("legend-panel"),
    statusEl: byId("status"),
    announcerEl: byId("sr-announcer"),
    consentEl: byId("network-consent"),
  };
}

/** Apply host theme, locale, and container height from an MCP host context update. */
export function applyPreviewHostContext(
  context: McpUiHostContext,
  deps: {
    shellEl: HTMLElement;
    applyTheme(theme: NonNullable<McpUiHostContext["theme"]>): void;
    setLocale(locale: string): void;
    onResize(): void;
  },
): void {
  if (context.theme) {
    deps.applyTheme(context.theme);
    document.documentElement.classList.toggle("dark", context.theme === "dark");
  }
  if (context.locale) deps.setLocale(context.locale);
  const height = resolveHostHeight(context);
  if (height !== undefined) {
    deps.shellEl.style.height = `${height}px`;
    deps.onResize();
  }
}

/** Collapse the Legend drawer if compact layout would otherwise overlap it with another drawer. */
export function reconcileCompactDrawers(
  drawers: PreviewDrawerState,
  compact: boolean,
): PreviewDrawerState {
  if (compact && (drawers.layersOpen || drawers.bookmarksOpen) && drawers.legendOpen) {
    return { ...drawers, legendOpen: false };
  }
  return drawers;
}

/** Build the toolbar render state from the current preview shell fields. */
export function buildPreviewToolbarState(params: {
  visible: boolean;
  layerCount: number;
  drawers: PreviewDrawerState;
  hasLegend: boolean;
  bookmarkCount: number;
  blockedOriginCount: number;
  dismissedNoticeCount: number;
  compact: boolean;
  authoring?: {
    canSave?: boolean;
    cameraDirty?: boolean;
    visibilityDirty?: boolean;
    savePending?: boolean;
  };
}): PreviewToolbarState {
  return {
    visible: params.visible,
    layerCount: params.layerCount,
    layersOpen: params.drawers.layersOpen,
    hasLegend: params.hasLegend,
    legendOpen: params.drawers.legendOpen,
    bookmarkCount: params.bookmarkCount,
    bookmarksOpen: params.drawers.bookmarksOpen,
    blockedOriginCount: params.blockedOriginCount,
    dismissedNoticeCount: params.dismissedNoticeCount,
    compact: params.compact,
    ...params.authoring,
  };
}

/** Map the preview failures map into status banner entries. */
export function formatPreviewFailureEntries(
  failures: ReadonlyMap<string, { count: number; message: string }>,
): Array<{ source: string; message: string; count: number }> {
  return [...failures].map(([source, { count, message }]) => ({ source, message, count }));
}

/** Focus the status details toggle button if present. */
export function focusStatusDetailsToggle(statusEl: HTMLElement): void {
  statusEl.querySelector<HTMLButtonElement>('button[data-status-action="toggle-details"]')?.focus();
}

/** Focus the connections button if present in toolbar, otherwise the layers button. */
export function focusToolbarAfterReview(toolbarEl: HTMLElement): void {
  const hasConn = Boolean(toolbarEl.querySelector('button[data-toolbar-action="connections"]'));
  focusToolbarButton(toolbarEl, hasConn ? "connections" : "layers");
}

/** Update the viewport compactness data attribute and return the new compact flag. */
export function syncViewportCompactness(shellEl: HTMLElement): boolean {
  const rect = shellEl.getBoundingClientRect();
  const compact = isCompactViewport(
    rect.width || window.innerWidth,
    rect.height || window.innerHeight,
  );
  shellEl.dataset.compact = compact ? "true" : "false";
  return compact;
}

/** Announce a status summary only when it changes, returning the updated last value. */
export function syncStatusAnnouncement(
  summary: string,
  previous: string,
  announce: (message: string) => void,
): string {
  if (summary && summary !== previous) {
    announce(summary);
    return summary;
  }
  return summary ? previous : "";
}

/** Increment or insert one source failure entry in the preview failure map. */
export function recordPreviewFailure(
  failures: Map<string, { count: number; message: string }>,
  source: string,
  message: string,
): void {
  const previous = failures.get(source);
  failures.set(source, { count: (previous?.count ?? 0) + 1, message });
}

/** Create a clean closed drawer state. */
export function closedPreviewDrawers(): PreviewDrawerState {
  return { layersOpen: false, bookmarksOpen: false, legendOpen: false, legendCollapsed: false };
}

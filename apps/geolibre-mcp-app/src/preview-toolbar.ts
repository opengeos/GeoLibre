import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { createElement, Info, Layers, List, RotateCcw, ShieldAlert } from "lucide";
import { z } from "zod";
import { previewI18n } from "./preview-i18n";

const tToolbar = previewI18n.getFixedT(null, "translation", "mcpPreview.toolbar");
const tStatus = previewI18n.getFixedT(null, "translation", "mcpPreview.status");
const summarySchema = z.object({ path: z.string().optional() });

/** Validate a host `show_map` tool result into a project path or user-facing error. */
export function parseToolResultPath(result: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}): { ok: true; path: string } | { ok: false; error: string } {
  if (result.isError) {
    return {
      ok: false,
      error: result.content?.find((item) => item.type === "text")?.text ?? "show_map failed",
    };
  }
  const summary = summarySchema.safeParse(result.structuredContent ?? {});
  if (!summary.success) {
    return { ok: false, error: "The tool returned an invalid project summary." };
  }
  if (!summary.data.path) {
    return { ok: false, error: "The tool result carried no project path." };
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

/** Extract a usable container height in pixels from host context dimensions. */
export function resolveHostHeight(context: McpUiHostContext): number | undefined {
  const dimensions = context.containerDimensions;
  const height =
    dimensions && "height" in dimensions
      ? dimensions.height
      : dimensions && "maxHeight" in dimensions
        ? dimensions.maxHeight
        : undefined;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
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
  blockedOriginCount: number;
  dismissedNoticeCount: number;
  compact: boolean;
}

export interface PreviewToolbarHandlers {
  onToggleLayers(): void;
  onToggleLegend(): void;
  onResetView(): void;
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
      state.compact
        ? tToolbar("layers")
        : tToolbar("layersCount", { count: state.layerCount }),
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

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "toolbar-btn toolbar-btn-icon-only";
  resetBtn.dataset.toolbarAction = "reset-view";
  resetBtn.setAttribute("aria-label", tToolbar("resetView"));
  resetBtn.title = tToolbar("resetView");
  resetBtn.append(createElement(RotateCcw, { width: 14, height: 14, "aria-hidden": "true" }));
  resetBtn.addEventListener("click", () => handlers.onResetView());
  container.append(resetBtn);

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

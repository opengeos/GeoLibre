import type { TimeSliderControl } from "maplibre-gl-time-slider";
import type { PluginTranslate } from "../plugin-i18n";
import type { TimeGranularity } from "../time-slider-binding";
import {
  countFeaturesInWindow,
  createDefaultTimeWindow,
  createWindowFromDrag,
  formatWindowDateLabel,
  fractionToEpochMs,
  hasHistogramData,
  isBinInWindow,
  resizeTimeWindow,
  translateTimeWindow,
  windowToFractions,
  type TimeHistogram,
  type TimeWindowRange,
} from "./time-slider-histogram";

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_VIEWBOX_WIDTH = 1000;
const SVG_VIEWBOX_HEIGHT = 100;
const MIN_NONZERO_BAR_HEIGHT = 8;

/** Snapshot rendered by {@link TimeSliderHistogramOverlay.update}. */
export interface HistogramOverlayState {
  histogram: TimeHistogram;
  window: TimeWindowRange | null;
  currentDateMs: number;
  granularity: TimeGranularity;
  locale?: string;
}

/** Handle returned by {@link createTimeSliderHistogramOverlay}. */
export interface TimeSliderHistogramOverlay {
  update: (state: HistogramOverlayState) => void;
  refreshLabels: () => void;
  getTrackWidth: () => number;
  isMountedOn: (targetDock: HTMLElement) => boolean;
  destroy: () => void;
}

/** Options for {@link createTimeSliderHistogramOverlay}. */
export interface HistogramOverlayOptions {
  dock: HTMLElement;
  tr: PluginTranslate;
  onWindowChange: (next: TimeWindowRange | null) => void;
  onTrackResize?: (widthPx: number) => void;
}

type DragState =
  | {
      mode: "translate" | "resize-start" | "resize-end";
      originMs: number;
      originWindow: TimeWindowRange;
    }
  | {
      mode: "brush";
      originMs: number;
    };

/**
 * Locate the `.maplibregl-time-slider-dock` element owned by a live
 * {@link TimeSliderControl}, scoped to that control's map or layout wrapper so
 * multi-map views never collide.
 */
export function findTimeSliderDockElement(control: TimeSliderControl): HTMLElement | null {
  const mapContainer = control.getMap?.()?.getContainer?.();
  if (mapContainer) {
    const direct = mapContainer.querySelector<HTMLElement>(".maplibregl-time-slider-dock");
    if (direct) return direct;
    const parent = mapContainer.parentElement;
    if (parent?.classList.contains("maplibregl-time-slider-layout")) {
      const sibling = parent.querySelector<HTMLElement>(".maplibregl-time-slider-dock");
      if (sibling) return sibling;
    }
  }
  const anchor = control.getContainer?.();
  const layout = anchor?.closest?.(".maplibregl-time-slider-layout");
  if (layout) {
    return layout.querySelector<HTMLElement>(".maplibregl-time-slider-dock");
  }
  return null;
}

function clientXFromEvent(event: MouseEvent | TouchEvent): number | null {
  if ("touches" in event) {
    const touch = event.touches[0] ?? event.changedTouches[0];
    return touch ? touch.clientX : null;
  }
  return event.clientX;
}

function createWindowIconSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");

  const paths = ["M2 12V7", "M5 12V4", "M8 12V6", "M11 12V3", "M14 12V8", "M1.5 13.5H14.5"];
  for (const d of paths) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

/**
 * Mount the histogram bars, draggable/resizable time window brush, and toggle /
 * reset controls inside an existing Time Slider dock element.
 *
 * Returns `null` when the dock lacks `.ts-axis-track`.
 */
export function createTimeSliderHistogramOverlay(
  options: HistogramOverlayOptions,
): TimeSliderHistogramOverlay | null {
  const { dock, tr, onWindowChange, onTrackResize } = options;
  const track = dock.querySelector<HTMLElement>(".ts-axis-track");
  if (!track) return null;

  const doc = dock.ownerDocument;
  const win = doc.defaultView;
  const rightCluster = dock.querySelector<HTMLElement>(".ts-right");

  // 1. Background histogram SVG (inserted behind ticks and marker).
  const histogramRoot = doc.createElement("div");
  histogramRoot.className = "geolibre-ts-histogram";
  histogramRoot.setAttribute("role", "img");
  histogramRoot.hidden = true;

  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "geolibre-ts-histogram-svg");
  svg.setAttribute("viewBox", `0 0 ${SVG_VIEWBOX_WIDTH} ${SVG_VIEWBOX_HEIGHT}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  histogramRoot.appendChild(svg);

  const ticksEl = track.querySelector(".ts-ticks");
  if (ticksEl) {
    track.insertBefore(histogramRoot, ticksEl);
  } else {
    track.prepend(histogramRoot);
  }

  // 2. Draggable time window layer (positioned over bars, handles stop track scrub).
  const windowLayer = doc.createElement("div");
  windowLayer.className = "geolibre-ts-window-layer";
  windowLayer.hidden = true;

  const selectionEl = doc.createElement("div");
  selectionEl.className = "geolibre-ts-window-selection";
  selectionEl.setAttribute("role", "group");
  selectionEl.tabIndex = 0;

  const startHandle = doc.createElement("div");
  startHandle.className = "geolibre-ts-window-handle geolibre-ts-window-handle--start";
  startHandle.setAttribute("role", "slider");
  startHandle.tabIndex = 0;

  const endHandle = doc.createElement("div");
  endHandle.className = "geolibre-ts-window-handle geolibre-ts-window-handle--end";
  endHandle.setAttribute("role", "slider");
  endHandle.tabIndex = 0;

  selectionEl.append(startHandle, endHandle);
  windowLayer.appendChild(selectionEl);
  track.appendChild(windowLayer);

  // 3. Compact window range badge with Full range and Reset buttons.
  const badgeEl = doc.createElement("div");
  badgeEl.className = "geolibre-ts-window-badge";
  badgeEl.hidden = true;

  const rangeTextEl = doc.createElement("span");
  rangeTextEl.className = "geolibre-ts-window-range";

  const fullRangeBtn = doc.createElement("button");
  fullRangeBtn.type = "button";
  fullRangeBtn.className = "geolibre-ts-window-action geolibre-ts-window-full";

  const resetBtn = doc.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "geolibre-ts-window-action geolibre-ts-window-reset";
  resetBtn.textContent = "×";

  badgeEl.append(rangeTextEl, fullRangeBtn, resetBtn);
  track.appendChild(badgeEl);

  // 4. Window-mode toggle button inside the right cluster (hidden when no histogram data).
  const toggleBtn = doc.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "time-slider-btn geolibre-ts-window-toggle";
  toggleBtn.setAttribute("aria-pressed", "false");
  toggleBtn.hidden = true;
  toggleBtn.appendChild(createWindowIconSvg(doc));
  if (rightCluster) {
    const pills = rightCluster.querySelector(".ts-pills");
    if (pills) {
      rightCluster.insertBefore(toggleBtn, pills);
    } else {
      rightCluster.prepend(toggleBtn);
    }
  }

  let currentState: HistogramOverlayState | null = null;
  let drag: DragState | null = null;
  let barSignature = "";
  let barRects: SVGRectElement[] = [];

  const getTrackWidth = (): number => {
    const width = track.getBoundingClientRect?.().width ?? 0;
    return Number.isFinite(width) && width > 0 ? width : 0;
  };

  const fractionFromClientX = (clientX: number): number => {
    const rect = track.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const applyStaticLabels = (): void => {
    histogramRoot.setAttribute(
      "aria-label",
      tr("histogramAria", "Feature count distribution over time"),
    );
    startHandle.setAttribute("aria-label", tr("windowStartHandleAria", "Adjust time window start"));
    endHandle.setAttribute("aria-label", tr("windowEndHandleAria", "Adjust time window end"));
    fullRangeBtn.textContent = tr("fullRange", "Full range");
    fullRangeBtn.title = tr("fullRange", "Full range");
    const resetLabel = tr("resetWindow", "Reset to single step");
    resetBtn.setAttribute("aria-label", resetLabel);
    resetBtn.title = resetLabel;

    const isWindowActive = Boolean(currentState?.window);
    const toggleLabel = isWindowActive
      ? tr("disableWindow", "Exit time window mode")
      : tr("enableWindow", "Filter by time window");
    toggleBtn.setAttribute("aria-label", toggleLabel);
    toggleBtn.title = toggleLabel;
  };

  const renderBars = (state: HistogramOverlayState): void => {
    const { histogram, window: activeWindow } = state;
    const { bins, maxCount } = histogram;
    const nextSignature = `${bins.length}|${maxCount}|${bins.map((b) => b.count).join(",")}`;

    if (nextSignature !== barSignature) {
      barSignature = nextSignature;
      svg.replaceChildren();
      barRects = [];
      const count = bins.length;
      if (count > 0 && maxCount > 0) {
        const slotWidth = SVG_VIEWBOX_WIDTH / count;
        const gap = Math.min(3, slotWidth * 0.16);
        const barWidth = Math.max(1, slotWidth - gap);
        for (let i = 0; i < count; i += 1) {
          const bin = bins[i];
          const rect = doc.createElementNS(SVG_NS, "rect");
          const height =
            bin.count > 0
              ? Math.max(MIN_NONZERO_BAR_HEIGHT, (bin.count / maxCount) * SVG_VIEWBOX_HEIGHT)
              : 0;
          rect.setAttribute("x", (i * slotWidth + gap * 0.5).toFixed(2));
          rect.setAttribute("y", (SVG_VIEWBOX_HEIGHT - height).toFixed(2));
          rect.setAttribute("width", barWidth.toFixed(2));
          rect.setAttribute("height", height.toFixed(2));
          rect.setAttribute("rx", "1");
          rect.dataset.binIndex = String(i);
          rect.setAttribute("class", "geolibre-ts-histogram-bar");
          svg.appendChild(rect);
          barRects.push(rect);
        }
      }
    }

    const totalBins = bins.length;
    for (let i = 0; i < barRects.length; i += 1) {
      const rect = barRects[i];
      const bin = bins[i];
      if (!bin) continue;
      if (activeWindow) {
        const inWindow = isBinInWindow(bin, activeWindow, totalBins);
        rect.setAttribute(
          "class",
          inWindow
            ? "geolibre-ts-histogram-bar geolibre-ts-histogram-bar--active"
            : "geolibre-ts-histogram-bar geolibre-ts-histogram-bar--muted",
        );
      } else {
        const atCursor =
          Number.isFinite(state.currentDateMs) &&
          isBinInWindow(
            bin,
            { startMs: state.currentDateMs, endMs: state.currentDateMs },
            totalBins,
          );
        rect.setAttribute(
          "class",
          atCursor
            ? "geolibre-ts-histogram-bar geolibre-ts-histogram-bar--current"
            : "geolibre-ts-histogram-bar",
        );
      }
    }
  };

  const renderWindow = (state: HistogramOverlayState): void => {
    const { histogram, window: activeWindow, granularity, locale } = state;
    const active = Boolean(activeWindow);
    dock.classList.toggle("geolibre-ts-window-active", active);
    toggleBtn.classList.toggle("ts-active", active);
    toggleBtn.setAttribute("aria-pressed", active ? "true" : "false");
    windowLayer.hidden = !active;
    badgeEl.hidden = !active;

    if (!activeWindow) {
      applyStaticLabels();
      return;
    }

    const { startFraction, endFraction } = windowToFractions(
      activeWindow,
      histogram.minMs,
      histogram.maxMs,
    );
    const widthPct = Math.max(0, (endFraction - startFraction) * 100);
    selectionEl.style.insetInlineStart = `${startFraction * 100}%`;
    selectionEl.style.width = `${widthPct}%`;

    const startLabel = formatWindowDateLabel(activeWindow.startMs, granularity, locale);
    const endLabel = formatWindowDateLabel(activeWindow.endMs, granularity, locale);
    const count = countFeaturesInWindow(histogram, activeWindow);

    startHandle.setAttribute("aria-valuemin", String(histogram.minMs));
    startHandle.setAttribute("aria-valuemax", String(activeWindow.endMs));
    startHandle.setAttribute("aria-valuenow", String(Math.round(activeWindow.startMs)));
    startHandle.setAttribute("aria-valuetext", startLabel);

    endHandle.setAttribute("aria-valuemin", String(activeWindow.startMs));
    endHandle.setAttribute("aria-valuemax", String(histogram.maxMs));
    endHandle.setAttribute("aria-valuenow", String(Math.round(activeWindow.endMs)));
    endHandle.setAttribute("aria-valuetext", endLabel);

    selectionEl.setAttribute(
      "aria-label",
      tr("windowSelectionAria", "Selected time window: {{start}} to {{end}} ({{count}} features)", {
        start: startLabel,
        end: endLabel,
        count,
      }),
    );

    const rangeLabel = tr("windowRangeLabel", "{{start}} to {{end}}", {
      start: startLabel,
      end: endLabel,
    });
    const countLabel = tr(
      "windowFeatureCount",
      count === 1 ? "{{count}} feature" : "{{count}} features",
      { count },
    );
    const formattedCount = histogram.sampled ? `~${countLabel}` : countLabel;
    rangeTextEl.textContent = `${rangeLabel} (${formattedCount})`;
    applyStaticLabels();
  };

  const update = (state: HistogramOverlayState): void => {
    currentState = state;
    const hasData = hasHistogramData(state.histogram);
    const hasActiveWindow = Boolean(state.window);
    const showControls = hasData || hasActiveWindow;
    dock.classList.toggle("geolibre-ts-has-histogram", showControls);
    histogramRoot.hidden = !hasData;
    toggleBtn.hidden = !showControls;
    if (hasData) {
      renderBars(state);
    }
    if (!showControls) {
      dock.classList.remove("geolibre-ts-window-active");
      windowLayer.hidden = true;
      badgeEl.hidden = true;
      return;
    }
    renderWindow(state);
  };

  const startDrag = (event: MouseEvent | TouchEvent, mode: DragState["mode"]): void => {
    if (!("touches" in event) && event.button !== 0) return;
    if (!currentState) return;
    if (mode === "brush" && !hasHistogramData(currentState.histogram)) return;
    const clientX = clientXFromEvent(event);
    if (clientX === null) return;
    event.preventDefault();
    event.stopPropagation();

    const { minMs, maxMs } = currentState.histogram;
    const originMs = fractionToEpochMs(fractionFromClientX(clientX), minMs, maxMs);

    if (mode === "brush") {
      drag = { mode: "brush", originMs };
      onWindowChange(createWindowFromDrag(originMs, originMs, minMs, maxMs));
    } else if (currentState.window) {
      drag = {
        mode,
        originMs,
        originWindow: { ...currentState.window },
      };
    }
    if (drag) {
      dock.classList.add("geolibre-ts-dragging");
    }
  };

  const onDragMove = (event: MouseEvent | TouchEvent): void => {
    if (!drag || !currentState) return;
    const clientX = clientXFromEvent(event);
    if (clientX === null) return;
    const { minMs, maxMs } = currentState.histogram;
    const currentMs = fractionToEpochMs(fractionFromClientX(clientX), minMs, maxMs);

    if (drag.mode === "brush") {
      onWindowChange(createWindowFromDrag(drag.originMs, currentMs, minMs, maxMs));
    } else if (drag.mode === "translate") {
      onWindowChange(
        translateTimeWindow(drag.originWindow, currentMs - drag.originMs, minMs, maxMs),
      );
    } else if (drag.mode === "resize-start") {
      onWindowChange(resizeTimeWindow(drag.originWindow, "start", currentMs, minMs, maxMs));
    } else {
      onWindowChange(resizeTimeWindow(drag.originWindow, "end", currentMs, minMs, maxMs));
    }
  };

  const onDragEnd = (): void => {
    if (!drag) return;
    drag = null;
    dock.classList.remove("geolibre-ts-dragging");
  };

  const onSelectionDown = (event: MouseEvent | TouchEvent): void => {
    startDrag(event, "translate");
  };
  const onStartHandleDown = (event: MouseEvent | TouchEvent): void => {
    startDrag(event, "resize-start");
  };
  const onEndHandleDown = (event: MouseEvent | TouchEvent): void => {
    startDrag(event, "resize-end");
  };
  const onTrackCaptureMouseDown = (event: MouseEvent): void => {
    if (
      event.button !== 0 ||
      !event.shiftKey ||
      !currentState ||
      !hasHistogramData(currentState.histogram)
    ) {
      return;
    }
    const target = event.target as Node | null;
    if (target && (selectionEl.contains(target) || badgeEl.contains(target))) {
      return;
    }
    startDrag(event, "brush");
  };
  const stopTrackEvent = (event: Event): void => {
    event.stopPropagation();
  };

  const onSelectionDoubleClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (!currentState) return;
    const { minMs, maxMs } = currentState.histogram;
    onWindowChange({ startMs: minMs, endMs: maxMs });
  };

  const onToggleClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (!currentState) return;
    if (currentState.window) {
      onWindowChange(null);
      return;
    }
    if (!hasHistogramData(currentState.histogram)) return;
    const { minMs, maxMs } = currentState.histogram;
    const initial = createDefaultTimeWindow(minMs, maxMs, currentState.currentDateMs);
    onWindowChange(initial);
  };

  const onFullRangeClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (!currentState) return;
    onWindowChange({
      startMs: currentState.histogram.minMs,
      endMs: currentState.histogram.maxMs,
    });
  };

  const onResetClick = (event: MouseEvent): void => {
    event.stopPropagation();
    onWindowChange(null);
  };

  const stepMs = (shiftKey: boolean): number => {
    if (!currentState) return 0;
    const { minMs, maxMs, bins } = currentState.histogram;
    const base = (maxMs - minMs) / Math.max(1, bins.length);
    return shiftKey ? base * 5 : base;
  };

  const onKeyDown =
    (target: "selection" | "start" | "end") =>
    (event: KeyboardEvent): void => {
      if (!currentState?.window) return;
      const { minMs, maxMs } = currentState.histogram;
      const active = currentState.window;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onWindowChange(null);
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        const delta = (event.key === "ArrowRight" ? 1 : -1) * stepMs(event.shiftKey);
        if (target === "selection") {
          onWindowChange(translateTimeWindow(active, delta, minMs, maxMs));
        } else if (target === "start") {
          onWindowChange(resizeTimeWindow(active, "start", active.startMs + delta, minMs, maxMs));
        } else {
          onWindowChange(resizeTimeWindow(active, "end", active.endMs + delta, minMs, maxMs));
        }
        return;
      }
      if (event.key === "Home" && target === "start") {
        event.preventDefault();
        event.stopPropagation();
        onWindowChange(resizeTimeWindow(active, "start", minMs, minMs, maxMs));
      } else if (event.key === "End" && target === "end") {
        event.preventDefault();
        event.stopPropagation();
        onWindowChange(resizeTimeWindow(active, "end", maxMs, minMs, maxMs));
      }
    };

  const onSelectionKeyDown = onKeyDown("selection");
  const onStartKeyDown = onKeyDown("start");
  const onEndKeyDown = onKeyDown("end");

  selectionEl.addEventListener("mousedown", onSelectionDown);
  selectionEl.addEventListener("touchstart", onSelectionDown, { passive: false });
  selectionEl.addEventListener("dblclick", onSelectionDoubleClick);
  selectionEl.addEventListener("keydown", onSelectionKeyDown);

  startHandle.addEventListener("mousedown", onStartHandleDown);
  startHandle.addEventListener("touchstart", onStartHandleDown, { passive: false });
  startHandle.addEventListener("keydown", onStartKeyDown);

  endHandle.addEventListener("mousedown", onEndHandleDown);
  endHandle.addEventListener("touchstart", onEndHandleDown, { passive: false });
  endHandle.addEventListener("keydown", onEndKeyDown);

  track.addEventListener("mousedown", onTrackCaptureMouseDown, true);

  badgeEl.addEventListener("mousedown", stopTrackEvent);
  badgeEl.addEventListener("touchstart", stopTrackEvent);
  toggleBtn.addEventListener("click", onToggleClick);
  fullRangeBtn.addEventListener("click", onFullRangeClick);
  resetBtn.addEventListener("click", onResetClick);

  win?.addEventListener("mousemove", onDragMove);
  win?.addEventListener("touchmove", onDragMove, { passive: true });
  win?.addEventListener("mouseup", onDragEnd);
  win?.addEventListener("touchend", onDragEnd);
  win?.addEventListener("touchcancel", onDragEnd);

  let resizeRaf = 0;
  let lastObservedWidth = getTrackWidth();
  const resizeObserver =
    typeof ResizeObserver !== "undefined" && onTrackResize
      ? new ResizeObserver(() => {
          if (resizeRaf) return;
          const schedule = win?.requestAnimationFrame ?? ((cb: () => void) => setTimeout(cb, 0));
          resizeRaf = schedule(() => {
            resizeRaf = 0;
            const nextWidth = getTrackWidth();
            if (Math.abs(nextWidth - lastObservedWidth) >= 16) {
              lastObservedWidth = nextWidth;
              onTrackResize(nextWidth);
            }
          }) as unknown as number;
        })
      : null;
  resizeObserver?.observe(track);

  applyStaticLabels();

  const destroy = (): void => {
    resizeObserver?.disconnect();
    if (resizeRaf) {
      if (win?.cancelAnimationFrame) win.cancelAnimationFrame(resizeRaf);
      else clearTimeout(resizeRaf);
    }
    selectionEl.removeEventListener("mousedown", onSelectionDown);
    selectionEl.removeEventListener("touchstart", onSelectionDown);
    selectionEl.removeEventListener("dblclick", onSelectionDoubleClick);
    selectionEl.removeEventListener("keydown", onSelectionKeyDown);

    startHandle.removeEventListener("mousedown", onStartHandleDown);
    startHandle.removeEventListener("touchstart", onStartHandleDown);
    startHandle.removeEventListener("keydown", onStartKeyDown);

    endHandle.removeEventListener("mousedown", onEndHandleDown);
    endHandle.removeEventListener("touchstart", onEndHandleDown);
    endHandle.removeEventListener("keydown", onEndKeyDown);

    track.removeEventListener("mousedown", onTrackCaptureMouseDown, true);

    badgeEl.removeEventListener("mousedown", stopTrackEvent);
    badgeEl.removeEventListener("touchstart", stopTrackEvent);
    toggleBtn.removeEventListener("click", onToggleClick);
    fullRangeBtn.removeEventListener("click", onFullRangeClick);
    resetBtn.removeEventListener("click", onResetClick);

    win?.removeEventListener("mousemove", onDragMove);
    win?.removeEventListener("touchmove", onDragMove);
    win?.removeEventListener("mouseup", onDragEnd);
    win?.removeEventListener("touchend", onDragEnd);
    win?.removeEventListener("touchcancel", onDragEnd);

    histogramRoot.remove();
    windowLayer.remove();
    badgeEl.remove();
    toggleBtn.remove();
    dock.classList.remove(
      "geolibre-ts-has-histogram",
      "geolibre-ts-window-active",
      "geolibre-ts-dragging",
    );
  };

  return {
    update,
    refreshLabels: () => {
      if (currentState) renderWindow(currentState);
      else applyStaticLabels();
    },
    getTrackWidth,
    isMountedOn: (targetDock: HTMLElement) =>
      dock === targetDock && histogramRoot.parentElement !== null && dock.contains(histogramRoot),
    destroy,
  };
}

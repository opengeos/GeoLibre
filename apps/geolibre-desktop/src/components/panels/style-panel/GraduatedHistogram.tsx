import type { VectorStyleStop } from "@geolibre/core";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { clampDraggedBreakValue, computeGraduatedHistogram } from "./graduated-histogram";

interface GraduatedHistogramProps {
  values: readonly unknown[] | undefined;
  stops: readonly VectorStyleStop[];
  binCount?: number;
  /**
   * Optional callback invoked when the user drags a vertical break handle (or
   * adjusts it via Left/Right arrow keys). Enables interactive direct editing
   * of graduated class breaks directly on the distribution histogram.
   */
  onBreakChange?: (stopIndex: number, nextValue: number) => void;
}

export function formatAxisNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  if (abs < 0.001) return value.toExponential(2);
  if (abs < 1) return Number(value.toPrecision(3)).toString();
  return abs >= 100 ? value.toFixed(1) : value.toFixed(2);
}

/**
 * Compact inline SVG distribution histogram for Graduated Symbology, colored
 * by the active stop ramp with interactive draggable class-break handles.
 */
const HISTOGRAM_VIEWBOX_WIDTH = 240;
const HISTOGRAM_VIEWBOX_HEIGHT = 56;

export function GraduatedHistogram({
  values,
  stops,
  binCount = 20,
  onBreakChange,
}: GraduatedHistogramProps) {
  const { t } = useTranslation();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const data = useMemo(
    () => computeGraduatedHistogram(values, stops, binCount),
    [values, stops, binCount],
  );
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [draggingStopIdx, setDraggingStopIdx] = useState<number | null>(null);

  const updateBreakFromClientX = useCallback(
    (stopIndex: number, clientX: number, clientY = 0) => {
      if (!data || !onBreakChange || !svgRef.current) return;
      const svg = svgRef.current;
      let svgX: number | null = null;
      const ctm = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
      if (ctm) {
        const pt = svg.createSVGPoint();
        pt.x = clientX;
        pt.y = clientY;
        svgX = pt.matrixTransform(ctm.inverse()).x;
      } else {
        const rect = svg.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const scale = Math.min(
          rect.width / HISTOGRAM_VIEWBOX_WIDTH,
          rect.height / HISTOGRAM_VIEWBOX_HEIGHT,
        );
        const contentW = HISTOGRAM_VIEWBOX_WIDTH * scale;
        const offsetX = (rect.width - contentW) / 2;
        svgX = ((clientX - rect.left - offsetX) / contentW) * HISTOGRAM_VIEWBOX_WIDTH;
      }
      const ratio = Math.max(0, Math.min(1, svgX / HISTOGRAM_VIEWBOX_WIDTH));
      const rawValue = data.min + ratio * (data.max - data.min);
      const next = clampDraggedBreakValue(stops, stopIndex, rawValue, data.min, data.max);
      onBreakChange(stopIndex, next);
    },
    [data, onBreakChange, stops],
  );

  const handleBreakPointerDown = useCallback(
    (stopIndex: number, event: PointerEvent<SVGGElement>) => {
      if (!onBreakChange) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setDraggingStopIdx(stopIndex);
      updateBreakFromClientX(stopIndex, event.clientX, event.clientY);
    },
    [onBreakChange, updateBreakFromClientX],
  );

  const handleBreakPointerMove = useCallback(
    (stopIndex: number, event: PointerEvent<SVGGElement>) => {
      if (draggingStopIdx !== stopIndex) return;
      updateBreakFromClientX(stopIndex, event.clientX, event.clientY);
    },
    [draggingStopIdx, updateBreakFromClientX],
  );

  const handleBreakPointerUp = useCallback(
    (stopIndex: number, event: PointerEvent<SVGGElement>) => {
      if (draggingStopIdx !== stopIndex) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      setDraggingStopIdx(null);
    },
    [draggingStopIdx],
  );

  const handleBreakKeyDown = useCallback(
    (stopIndex: number, currentValue: number, event: KeyboardEvent<SVGGElement>) => {
      if (!data || !onBreakChange) return;
      const span = data.max - data.min;
      if (span <= 0) return;
      const step = event.shiftKey ? span * 0.05 : span * 0.01;
      if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
        event.preventDefault();
        onBreakChange(
          stopIndex,
          clampDraggedBreakValue(stops, stopIndex, currentValue - step, data.min, data.max),
        );
      } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
        event.preventDefault();
        onBreakChange(
          stopIndex,
          clampDraggedBreakValue(stops, stopIndex, currentValue + step, data.min, data.max),
        );
      }
    },
    [data, onBreakChange, stops],
  );

  if (!data || data.maxCount === 0) return null;

  const width = HISTOGRAM_VIEWBOX_WIDTH;
  const height = HISTOGRAM_VIEWBOX_HEIGHT;
  const barWidth = width / data.bins.length;
  const activeBin = activeIdx !== null ? data.bins[activeIdx] : null;
  const activeDraggedBreak =
    draggingStopIdx !== null
      ? (data.breakPositions.find((brk) => brk.stopIndex === draggingStopIdx) ?? null)
      : null;

  return (
    <div className="space-y-1 rounded-md border bg-muted/20 p-2" data-testid="graduated-histogram">
      <div className="flex items-center justify-between text-[10px] text-muted-foreground">
        <span>
          {activeDraggedBreak
            ? t("style.graduatedHistogram.draggingBreak", {
                value: formatAxisNumber(activeDraggedBreak.value),
              })
            : activeBin
              ? `${formatAxisNumber(activeBin.min)} .. ${formatAxisNumber(activeBin.max)} (${activeBin.count})`
              : t("style.graduatedHistogram.sampleCount", { count: data.totalCount })}
        </span>
        <span>
          {formatAxisNumber(data.min)} .. {formatAxisNumber(data.max)}
        </span>
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${width} ${height}`}
        className="h-14 w-full select-none overflow-visible"
        role={onBreakChange ? "group" : "img"}
        aria-label={t("style.graduatedHistogram.ariaLabel")}
        onMouseLeave={() => setActiveIdx(null)}
      >
        {data.bins.map((bin, idx) => {
          const barHeight =
            bin.count > 0 ? Math.max(2, (bin.count / data.maxCount) * (height - 4)) : 0;
          const x = idx * barWidth;
          const y = height - barHeight;
          const binLabel = t("style.graduatedHistogram.binSummary", {
            min: formatAxisNumber(bin.min),
            max: formatAxisNumber(bin.max),
            count: bin.count,
          });
          return (
            <rect
              key={idx}
              x={x + 0.5}
              y={y}
              width={Math.max(1, barWidth - 1)}
              height={barHeight}
              rx={1}
              fill={bin.color}
              fillOpacity={activeIdx === null || activeIdx === idx ? 0.88 : 0.45}
              tabIndex={bin.count > 0 ? 0 : undefined}
              role={bin.count > 0 ? "button" : undefined}
              aria-label={bin.count > 0 ? binLabel : undefined}
              className="focus:outline-none focus:stroke-foreground"
              onMouseEnter={() => setActiveIdx(idx)}
              onFocus={() => setActiveIdx(idx)}
              onBlur={() => setActiveIdx((prev) => (prev === idx ? null : prev))}
            >
              <title>{binLabel}</title>
            </rect>
          );
        })}
        {data.breakPositions.map((brk) => {
          const x = Math.max(2, Math.min(width - 2, brk.position * width));
          const isDragging = draggingStopIdx === brk.stopIndex;
          if (!onBreakChange) {
            return (
              <line
                key={`brk-${brk.stopIndex}`}
                x1={x}
                x2={x}
                y1={0}
                y2={height}
                stroke="currentColor"
                strokeOpacity={0.55}
                strokeWidth={1}
                strokeDasharray="2 2"
                className="pointer-events-none text-foreground"
              />
            );
          }
          return (
            <g
              key={`brk-${brk.stopIndex}`}
              role="slider"
              tabIndex={0}
              aria-label={t("style.graduatedHistogram.breakHandleAria", {
                index: brk.stopIndex + 1,
                value: formatAxisNumber(brk.value),
              })}
              aria-valuemin={data.min}
              aria-valuemax={data.max}
              aria-valuenow={brk.value}
              className="cursor-ew-resize text-foreground focus:outline-none focus-visible:[&_circle]:stroke-primary focus-visible:[&_circle]:stroke-2 focus-visible:[&_line]:stroke-primary"
              onPointerDown={(event) => handleBreakPointerDown(brk.stopIndex, event)}
              onPointerMove={(event) => handleBreakPointerMove(brk.stopIndex, event)}
              onPointerUp={(event) => handleBreakPointerUp(brk.stopIndex, event)}
              onPointerCancel={() => setDraggingStopIdx(null)}
              onKeyDown={(event) => handleBreakKeyDown(brk.stopIndex, brk.value, event)}
            >
              <rect x={x - 5} y={0} width={10} height={height} fill="transparent" />
              <line
                x1={x}
                x2={x}
                y1={4}
                y2={height}
                stroke="currentColor"
                strokeOpacity={isDragging ? 0.95 : 0.65}
                strokeWidth={isDragging ? 1.75 : 1.25}
                strokeDasharray={isDragging ? undefined : "2 2"}
              />
              <circle
                cx={x}
                cy={4}
                r={isDragging ? 4 : 3}
                fill={brk.color}
                stroke="currentColor"
                strokeWidth={1.25}
              />
              <title>
                {t("style.graduatedHistogram.breakHandleTooltip", {
                  value: formatAxisNumber(brk.value),
                })}
              </title>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

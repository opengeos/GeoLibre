import type { MapEngine } from "@geolibre/map";
import type {
  RasterBandStats,
  RasterClassificationMethod,
  RasterSymbology,
} from "@geolibre/plugins";
import { readRasterWindow } from "@geolibre/plugins/maplibre-raster";
import { RASTER_MAX_CLASSES, RASTER_MIN_CLASSES } from "@geolibre/plugins/raster-symbology";
import { Button, ColorField, Input, Label, Select } from "@geolibre/ui";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { formatLegendNumber } from "../../../lib/auto-legend";
import {
  stretchSamples,
  viewportRange,
  type ViewportStretchMethod,
} from "../../../lib/viewport-stretch";
import { NumberField } from "./RasterFieldControls";
import { CLASSIFICATION_METHODS, sameExtent } from "./raster-state";

export function ClassificationControls({
  symbology,
  stats,
  onMethod,
  onClassCount,
  onManualBreaks,
  onRange,
  classColors,
  onClassColor,
  onClassOpacity,
}: {
  symbology: RasterSymbology;
  stats: RasterBandStats | null;
  onMethod: (method: RasterClassificationMethod) => void;
  onClassCount: (count: number) => void;
  onManualBreaks: (breaks: number[]) => void;
  onRange: (range: [number, number]) => void;
  classColors: string[];
  onClassColor: (index: number, color: string) => void;
  onClassOpacity: (index: number, opacity: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const min = symbology.breaks[0];
  const max = symbology.breaks[symbology.breaks.length - 1];
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-2">
          <Label htmlFor="rasterMethod">{t("rasterSymbology.method")}</Label>
          <Select
            id="rasterMethod"
            value={symbology.method}
            onChange={(event) => onMethod(event.target.value as RasterClassificationMethod)}
          >
            {CLASSIFICATION_METHODS.map((option) => (
              <option key={option.value} value={option.value}>
                {t(option.labelKey)}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="rasterClasses">{t("rasterSymbology.classes")}</Label>
          <Select
            id="rasterClasses"
            value={String(symbology.classCount)}
            onChange={(event) => onClassCount(Number(event.target.value))}
          >
            {Array.from(
              { length: RASTER_MAX_CLASSES - RASTER_MIN_CLASSES + 1 },
              (_, index) => RASTER_MIN_CLASSES + index,
            ).map((count) => (
              <option key={count} value={count}>
                {count}
              </option>
            ))}
            {symbology.classCount > RASTER_MAX_CLASSES ? (
              // A categorical symbology applied from the Raster Attribute Table can
              // carry more classes than the authoring cap; show the real count instead
              // of letting the native select fall back to the first option.
              <option value={symbology.classCount}>{symbology.classCount}</option>
            ) : null}
          </Select>
        </div>
      </div>

      {symbology.method !== "manual" && (
        <div className="grid grid-cols-2 gap-3">
          <NumberField
            label={t("rasterSymbology.min")}
            value={min}
            step={Number.isFinite(max - min) ? (max - min) / 100 || 0.1 : 0.1}
            disabled={symbology.method === "quantile"}
            onCommit={(value) => onRange([value, max])}
          />
          <NumberField
            label={t("rasterSymbology.max")}
            value={max}
            step={Number.isFinite(max - min) ? (max - min) / 100 || 0.1 : 0.1}
            disabled={symbology.method === "quantile"}
            onCommit={(value) => onRange([min, value])}
          />
        </div>
      )}

      {symbology.method === "manual" && (
        <div className="space-y-2">
          <Label className="text-xs">{t("rasterSymbology.classEdges")}</Label>
          {symbology.breaks.map((edge, index) => (
            <NumberField
              key={index}
              label={`Edge ${index + 1}`}
              value={edge}
              step={0.1}
              onCommit={(value) => {
                const next = [...symbology.breaks];
                next[index] = value;
                onManualBreaks(next);
              }}
            />
          ))}
        </div>
      )}

      <div className="space-y-2">
        <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-2 text-[10px] font-medium text-muted-foreground">
          <span>{t("rasterSymbology.classes")}</span>
          <span>{t("layers.opacity")}</span>
        </div>
        {Array.from({ length: symbology.classCount }, (_, index) => (
          <div key={index} className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <ColorField
                fill={false}
                className="h-7 w-8 p-0.5"
                buttonClassName="h-7 w-7"
                aria-label={t("style.symbology.classColor", { index: index + 1 })}
                eyedropperLabel={t("style.symbology.classColorPick", { index: index + 1 })}
                value={classColors[index] ?? "#808080"}
                onChange={(color) => onClassColor(index, color)}
              />
              <span className="truncate text-[10px] text-muted-foreground">
                {formatLegendNumber(symbology.breaks[index], i18n.language)} -{" "}
                {formatLegendNumber(symbology.breaks[index + 1], i18n.language)}
              </span>
            </div>
            <ClassOpacityInput
              index={index}
              value={symbology.classOpacities?.[index] ?? 1}
              onCommit={(opacity) => onClassOpacity(index, opacity)}
            />
          </div>
        ))}
      </div>

      {symbology.method !== "manual" && !stats && (
        <p className="text-[10px] text-muted-foreground">Computing data range…</p>
      )}
    </div>
  );
}

/** A compact percentage editor for one classified raster value range. */
function ClassOpacityInput({
  index,
  value,
  onCommit,
}: {
  index: number;
  value: number;
  onCommit: (value: number) => void;
}) {
  const { t } = useTranslation();
  const percent = String(Math.round(value * 100));
  const [draft, setDraft] = useState(percent);
  useEffect(() => setDraft(percent), [percent]);
  const commitDraft = () => {
    if (!draft.trim()) {
      setDraft(percent);
      return;
    }
    const parsed = Number(draft);
    if (!Number.isFinite(parsed)) {
      setDraft(percent);
      return;
    }
    const clamped = Math.min(100, Math.max(0, parsed));
    setDraft(String(clamped));
    onCommit(clamped / 100);
  };
  return (
    <div className="relative">
      <Input
        type="number"
        inputMode="decimal"
        min={0}
        max={100}
        step={1}
        className="h-7 pe-6 text-xs"
        aria-label={t("style.symbology.classOpacity", { index: index + 1 })}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      <span className="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 text-[10px] text-muted-foreground">
        %
      </span>
    </div>
  );
}

async function readViewportValues(
  layerId: string,
  band: number,
  bounds: [number, number, number, number],
  signal?: AbortSignal,
): Promise<number[]> {
  const reading = await readRasterWindow(layerId, {
    bounds,
    band,
    width: 32,
    height: 32,
    signal,
  });
  return stretchSamples(reading);
}

export function ViewportStretchControls({
  layerId,
  band,
  mapControllerRef,
  autoUpdateInitial,
  onAutoUpdate,
  methodInitial,
  onMethod,
  onChange,
}: {
  layerId: string;
  band: number;
  mapControllerRef?: RefObject<MapEngine | null>;
  autoUpdateInitial: boolean;
  onAutoUpdate: (enabled: boolean) => void;
  methodInitial: ViewportStretchMethod;
  onMethod: (method: ViewportStretchMethod) => void;
  onChange: (rescale: [number, number][] | null) => void;
}) {
  const { t } = useTranslation();
  const [method, setMethod] = useState<ViewportStretchMethod>(methodInitial);
  const [autoUpdate, setAutoUpdate] = useState(autoUpdateInitial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  // The parent rebuilds its onChange on every render and applying a range
  // updates the layer, which re-renders the parent. Reading the callback from a
  // ref keeps `apply` stable, so the auto-update effect isn't torn down and
  // re-fired by its own write (a loop that would keep reading the raster
  // without the camera ever moving).
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    setAutoUpdate(autoUpdateInitial);
  }, [autoUpdateInitial]);

  useEffect(() => {
    setMethod(methodInitial);
  }, [methodInitial]);

  const apply = useCallback(
    async (silent = false): Promise<void> => {
      const bounds = mapControllerRef?.current?.getViewBounds?.();
      if (!bounds) {
        if (!silent) setMessage(t("rasterSymbology.viewportStretchNoView"));
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);
      if (!silent) setMessage("");
      try {
        const values = await readViewportValues(layerId, band, bounds, controller.signal);
        if (controller.signal.aborted) return;
        // Drop stale reads when the camera has moved while the async raster
        // sample was in flight, so an outdated extent never overwrites the
        // current view's stretch.
        if (!sameExtent(mapControllerRef?.current?.getViewBounds?.(), bounds)) {
          if (!silent) setMessage(t("rasterSymbology.viewportStretchMoved"));
          return;
        }
        if (values.length === 0) {
          if (!silent) setMessage(t("rasterSymbology.viewportStretchNoValues"));
          return;
        }
        const range = viewportRange(values, method);
        if (range[0] >= range[1]) {
          if (!silent) setMessage(t("rasterSymbology.viewportStretchNoRange"));
          return;
        }
        onChangeRef.current([range]);
        if (!silent) setMessage(t("rasterSymbology.viewportStretchApplied"));
      } catch (error) {
        if (!controller.signal.aborted && !silent) {
          setMessage(error instanceof Error ? error.message : String(error));
        }
      } finally {
        // Only the latest in-flight request owns the abort slot and busy state;
        // a superseded request finishing late must not clear its successor.
        if (abortRef.current === controller) {
          abortRef.current = null;
          setBusy(false);
        }
      }
    },
    [band, layerId, mapControllerRef, method, t],
  );

  // A read is only meaningful for the layer, band, and method it started under,
  // so drop it when any of those change. Without this, a manual read could land
  // after a band switch and apply the previous band's range.
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [band, layerId, method],
  );

  return (
    <div className="mt-3 space-y-2 border-t pt-3">
      <Label htmlFor="rasterViewportStretch">{t("rasterSymbology.viewportStretch")}</Label>
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Select
          id="rasterViewportStretch"
          value={method}
          onChange={(event) => {
            const next = event.target.value as ViewportStretchMethod;
            setMethod(next);
            onMethod(next);
          }}
        >
          <option value="minmax">{t("rasterSymbology.viewportMinMax")}</option>
          <option value="percentile">{t("rasterSymbology.viewportPercentile")}</option>
          <option value="stddev">{t("rasterSymbology.viewportStddev")}</option>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void apply()}
        >
          {busy ? t("rasterSymbology.viewportStretching") : t("rasterSymbology.viewportApply")}
        </Button>
      </div>
      <label className="flex items-center gap-2 text-xs">
        <Input
          type="checkbox"
          className="h-4 w-4"
          checked={autoUpdate}
          onChange={(event) => {
            setAutoUpdate(event.target.checked);
            onAutoUpdate(event.target.checked);
          }}
        />
        {t("rasterSymbology.viewportAuto")}
      </label>
      {message && <p className="text-[10px] text-muted-foreground">{message}</p>}
    </div>
  );
}

import type {
  RasterBandStats,
  RasterClassificationMethod,
  RasterSymbology,
} from "@geolibre/plugins";
import { RASTER_MAX_CLASSES, RASTER_MIN_CLASSES } from "@geolibre/plugins/raster-symbology";
import { ColorField, Input, Label, Select } from "@geolibre/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatLegendNumber } from "../../../lib/auto-legend";
import { NumberField } from "./RasterFieldControls";
import { CLASSIFICATION_METHODS } from "./raster-state";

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

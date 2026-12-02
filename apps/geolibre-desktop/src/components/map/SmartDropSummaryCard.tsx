import { DEFAULT_LAYER_STYLE, useAppStore } from "@geolibre/core";
import { Button } from "@geolibre/ui";
import { RotateCcw, Sparkles, Tag, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  buildDirectCanvasStylePatch,
  type SmartCartographyMode,
} from "../../lib/smart-auto-cartography";
import { useSmartDropCardStore } from "../../lib/smart-drop-card-store";

const QUICK_RAMPS = ["viridis", "plasma", "blues", "rdbu", "spectral"] as const;

/**
 * Concise floating summary card shown after dropping a dataset onto the map,
 * offering direct-on-canvas styling handles (opacity, size/width, labels,
 * color ramp, renderer mode, and reset).
 */
export function SmartDropSummaryCard() {
  const { t } = useTranslation();
  const activeCard = useSmartDropCardStore((s) => s.activeCard);
  const dismissCard = useSmartDropCardStore((s) => s.dismissCard);
  const layer = useAppStore((s) =>
    activeCard
      ? s.layers.find((candidate) => candidate.id === activeCard.plan.summary.layerId)
      : undefined,
  );
  const updateLayer = useAppStore((s) => s.updateLayer);

  if (!activeCard || !layer) return null;

  const { summary } = activeCard.plan;
  const style = { ...DEFAULT_LAYER_STYLE, ...layer.style };
  const isPoint = summary.geometryFamily === "point";
  const currentSize = isPoint ? (style.circleRadius ?? 6) : (style.strokeWidth ?? 2);
  const labelsEnabled = Boolean(style.labels?.enabled);
  const activeMode: SmartCartographyMode =
    style.pointRenderer === "heatmap"
      ? "heatmap"
      : style.vectorStyleMode === "graduated"
        ? "graduated"
        : style.vectorStyleMode === "categorized"
          ? "categorized"
          : "single";

  const applyHandle = (update: Parameters<typeof buildDirectCanvasStylePatch>[1]) => {
    const patch = buildDirectCanvasStylePatch(layer, update);
    updateLayer(layer.id, patch);
  };

  return (
    <div
      aria-label={t("smartDropCard.ariaLabel")}
      className="pointer-events-auto absolute bottom-4 start-4 z-20 w-72 rounded-lg border bg-background/95 p-3 shadow-lg backdrop-blur"
      role="region"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
            <span className="truncate">{summary.layerName}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {t("smartDropCard.summaryLine", {
              count: summary.featureCount,
              fields: summary.fieldCount,
              geometry: t(`smartDropCard.geometry.${summary.geometryFamily}`),
            })}
          </p>
        </div>
        <Button
          aria-label={t("smartDropCard.dismiss")}
          className="h-6 w-6 shrink-0"
          onClick={dismissCard}
          size="icon"
          variant="ghost"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="mt-2.5 space-y-2 text-[11px]">
        <label className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{t("smartDropCard.opacity")}</span>
          <input
            aria-label={t("smartDropCard.opacity")}
            className="w-36 accent-primary"
            max={1}
            min={0.1}
            onChange={(e) => applyHandle({ kind: "opacity", opacity: Number(e.target.value) })}
            step={0.05}
            type="range"
            value={layer.opacity}
          />
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">
            {isPoint ? t("smartDropCard.pointSize") : t("smartDropCard.strokeWidth")}
          </span>
          <input
            aria-label={isPoint ? t("smartDropCard.pointSize") : t("smartDropCard.strokeWidth")}
            className="w-36 accent-primary"
            max={16}
            min={1}
            onChange={(e) =>
              applyHandle({
                kind: "size",
                value: Number(e.target.value),
                geometryFamily: summary.geometryFamily,
              })
            }
            step={0.5}
            type="range"
            value={currentSize}
          />
        </label>

        {activeMode === "graduated" || activeMode === "categorized" || activeMode === "heatmap" ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("smartDropCard.colorRamp")}</span>
            <div className="flex items-center gap-1">
              {QUICK_RAMPS.map((ramp) => {
                const activeRamp =
                  activeMode === "heatmap" ? style.heatmapColorRamp : style.vectorStyleColorRamp;
                return (
                  <button
                    key={ramp}
                    className={`rounded border px-1.5 py-0.5 text-[10px] ${
                      activeRamp === ramp
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : "border-border text-muted-foreground hover:text-foreground"
                    }`}
                    onClick={() => applyHandle({ kind: "colorRamp", ramp })}
                    type="button"
                  >
                    {t(`smartDropCard.ramps.${ramp}`)}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-1 pt-1">
          {(["single", "categorized", "graduated"] as const).map((mode) => {
            const disabled =
              mode !== "single" && !style.vectorStyleProperty && !summary.chosenProperty;
            return (
              <button
                key={mode}
                className={`rounded border px-1.5 py-0.5 text-[10px] disabled:opacity-40 ${
                  activeMode === mode
                    ? "border-primary bg-primary/10 font-medium text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground"
                }`}
                disabled={disabled}
                onClick={() =>
                  applyHandle({ kind: "mode", mode, property: summary.chosenProperty })
                }
                type="button"
              >
                {t(`smartDropCard.modes.${mode}`)}
              </button>
            );
          })}
          {summary.labelField ? (
            <Button
              className="ms-auto h-6 gap-1 px-1.5 text-[10px]"
              onClick={() => applyHandle({ kind: "labels", enabled: !labelsEnabled })}
              size="sm"
              variant={labelsEnabled ? "secondary" : "ghost"}
            >
              <Tag className="h-3 w-3" />
              {t("smartDropCard.labels")}
            </Button>
          ) : null}
          <Button
            className="h-6 gap-1 px-1.5 text-[10px]"
            onClick={() => {
              updateLayer(layer.id, {
                style: { ...DEFAULT_LAYER_STYLE, ...activeCard.previousStyle },
                opacity: activeCard.previousOpacity,
              });
              dismissCard();
            }}
            size="sm"
            variant="ghost"
          >
            <RotateCcw className="h-3 w-3" />
            {t("smartDropCard.reset")}
          </Button>
        </div>
      </div>
    </div>
  );
}

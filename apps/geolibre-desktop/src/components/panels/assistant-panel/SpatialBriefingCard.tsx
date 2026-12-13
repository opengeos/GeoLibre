import { Button } from "@geolibre/ui";
import { MapPin, Send, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AreaBriefing, AssistantPreviewCard } from "../../../lib/spatial-briefing";

interface SpatialBriefingCardProps {
  briefing: AreaBriefing;
  canSend: boolean;
  onSend: (promptMarkdown: string) => void;
  onDismiss: () => void;
}

function SparklinePreview({ values, unit }: { values: readonly number[]; unit?: string }) {
  if (values.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min || 1;
  const width = 180;
  const height = 36;
  const points = values
    .map((v, idx) => {
      const x = values.length === 1 ? width / 2 : (idx / (values.length - 1)) * width;
      const y = height - 4 - ((v - min) / span) * (height - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <div className="flex items-center gap-3">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-9 w-44 text-primary" aria-hidden="true">
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={points}
        />
      </svg>
      <span className="font-mono text-[11px] text-muted-foreground">
        {min.toFixed(1)}–{max.toFixed(1)}
        {unit ? ` ${unit}` : ""}
      </span>
    </div>
  );
}

function PreviewCardView({ card }: { card: AssistantPreviewCard }) {
  if (card.kind === "kpi-row") {
    return (
      <div className="rounded-md border bg-background/60 p-2" data-preview-card="kpi-row">
        <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">{card.title}</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {card.items.map((item) => (
            <div key={item.label} className="min-w-0">
              <div className="truncate text-[10px] text-muted-foreground">{item.label}</div>
              <div className="truncate font-mono text-xs font-semibold text-foreground">
                {item.value}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (card.kind === "feature-table") {
    return (
      <div className="rounded-md border bg-background/60 p-2" data-preview-card="feature-table">
        <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">{card.title}</p>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-start text-[11px]">
            <thead>
              <tr className="border-b text-muted-foreground">
                {card.columns.map((col) => (
                  <th key={col} className="pe-3 pb-1 text-start font-medium whitespace-nowrap">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {card.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-b border-border/50 last:border-b-0">
                  {row.map((cell, cellIndex) => (
                    <td
                      key={cellIndex}
                      className="max-w-[14rem] truncate pe-3 py-1 font-mono text-foreground"
                      title={cell}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-md border bg-background/60 p-2" data-preview-card="sparkline">
      <p className="mb-1 text-[11px] font-medium text-muted-foreground">{card.title}</p>
      <SparklinePreview values={card.values} unit={card.unit} />
    </div>
  );
}

/**
 * Renders an "Explain This Area" {@link AreaBriefing} preview card strip inside
 * the AI Assistant panel with one-click prompt execution.
 */
export function SpatialBriefingCard({
  briefing,
  canSend,
  onSend,
  onDismiss,
}: SpatialBriefingCardProps) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="spatial-briefing-card"
      className="space-y-2 rounded-md border bg-muted/30 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate text-xs font-semibold text-foreground">
            {t("assistant.briefing.title")}
          </span>
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {briefing.center[1].toFixed(4)}, {briefing.center[0].toFixed(4)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="secondary"
            className="h-7 px-2 text-xs"
            disabled={!canSend}
            title={
              canSend
                ? t("assistant.briefing.sendHint")
                : t("assistant.briefing.configureProviderHint")
            }
            onClick={() => onSend(briefing.promptMarkdown)}
          >
            <Send className="me-1 h-3 w-3" />
            {t("assistant.briefing.askAssistant")}
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7"
            title={t("assistant.briefing.dismiss")}
            aria-label={t("assistant.briefing.dismiss")}
            onClick={onDismiss}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        {briefing.previewCards.map((card, index) => (
          <PreviewCardView key={`${card.kind}-${card.title}-${index}`} card={card} />
        ))}
      </div>
    </div>
  );
}

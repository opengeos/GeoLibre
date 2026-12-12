import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Input } from "@geolibre/ui";
import { ArrowRight, Bot, Compass, Database, Link2, X } from "lucide-react";
import { useMemo, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { ThemeMode } from "../../hooks/useThemeMode";
import { sniffDataUrl } from "../../lib/url-sniffer";
import { openAddDataHub, openProjectGallery } from "./add-data/open-add-data";
import { MapRecipePicker } from "./MapRecipePicker";

interface EmptyCanvasLauncherProps {
  mapControllerRef: RefObject<MapEngine | null>;
  onSetThemeMode: (mode: ThemeMode) => void;
  hidden?: boolean;
}

/**
 * Translucent `map-glass` quick-start launcher shown gently on an empty map
 * canvas (when no layers are loaded yet). Dismissible for the session and
 * automatically hides as soon as any layer is added.
 */
export function EmptyCanvasLauncher({
  mapControllerRef,
  onSetThemeMode,
  hidden = false,
}: EmptyCanvasLauncherProps) {
  const { t } = useTranslation();
  const layerCount = useAppStore((s) => s.layers.length);
  const setAssistantOpen = useAppStore((s) => s.setAssistantOpen);
  const [dismissed, setDismissed] = useState(false);
  const [quickUrl, setQuickUrl] = useState("");

  const sniffed = useMemo(() => sniffDataUrl(quickUrl), [quickUrl]);

  if (hidden || dismissed || layerCount > 0) return null;

  const handleLaunchUrl = () => {
    const trimmed = quickUrl.trim();
    openAddDataHub(trimmed || undefined);
    setQuickUrl("");
  };

  return (
    <div
      data-testid="empty-canvas-launcher"
      className="pointer-events-auto absolute bottom-16 start-1/2 z-10 w-[min(92vw,30rem)] -translate-x-1/2 rounded-xl border border-input map-glass p-3 shadow-lg rtl:translate-x-1/2"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-foreground">
            {t("emptyCanvasLauncher.title")}
          </h3>
          <p className="text-[11px] text-muted-foreground">
            {t("emptyCanvasLauncher.subtitle")}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0 rounded-full text-muted-foreground"
          onClick={() => setDismissed(true)}
          aria-label={t("common.close")}
          title={t("common.close")}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5">
        <div className="relative flex-1">
          <Link2 className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={quickUrl}
            onChange={(event) => setQuickUrl(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleLaunchUrl();
              }
            }}
            placeholder={t("emptyCanvasLauncher.urlPlaceholder")}
            className="h-8 bg-background/80 ps-8 pe-2 text-xs"
            aria-label={t("emptyCanvasLauncher.urlPlaceholder")}
          />
        </div>
        <Button
          type="button"
          size="sm"
          className="h-8 shrink-0 gap-1 px-2.5 text-xs"
          onClick={handleLaunchUrl}
        >
          <span>
            {sniffed
              ? t(`addDataHub.reason.${sniffed.reasonKey}`)
              : t("emptyCanvasLauncher.openHub")}
          </span>
          <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
        </Button>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 rounded-full text-xs"
          onClick={() => openAddDataHub()}
        >
          <Database className="h-3.5 w-3.5" />
          <span>{t("emptyCanvasLauncher.browseSources")}</span>
        </Button>
        <MapRecipePicker
          mapControllerRef={mapControllerRef}
          onSetThemeMode={onSetThemeMode}
          variant="pill"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 rounded-full text-xs"
          onClick={() => setAssistantOpen(true)}
        >
          <Bot className="h-3.5 w-3.5" />
          <span>{t("emptyCanvasLauncher.askAi")}</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 rounded-full text-xs"
          onClick={() => openProjectGallery()}
        >
          <Compass className="h-3.5 w-3.5" />
          <span>{t("emptyCanvasLauncher.exploreGallery")}</span>
        </Button>
      </div>
    </div>
  );
}

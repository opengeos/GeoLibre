import { useAppCapability, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Input } from "@geolibre/ui";
import { ArrowRight, Bot, Compass, Database, HardDrive, Link2, Sparkles, X } from "lucide-react";
import { useMemo, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import type { ThemeMode } from "../../hooks/useThemeMode";
import { IS_MAS_BUILD } from "../../lib/build-flags";
import { detectLocalFilePathInput } from "../../lib/quick-data-sources";
import { sniffDataUrl } from "../../lib/url-sniffer";
import { openAddDataHub, openProjectGallery } from "./add-data/open-add-data";
import { MapRecipePicker } from "./MapRecipePicker";

interface EmptyCanvasLauncherProps {
  mapControllerRef: RefObject<MapEngine | null>;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  /** False while a deferred renderer (Mapbox/ArcGIS) has not published its engine yet. */
  addDataReady?: boolean;
  hidden?: boolean;
}

/**
 * Translucent `map-glass` quick-start launcher shown gently on an empty map
 * canvas (when no layers are loaded yet). Dismissible for the session and
 * automatically hides as soon as any layer is added.
 */
export function EmptyCanvasLauncher({
  mapControllerRef,
  themeMode,
  onSetThemeMode,
  addDataReady = true,
  hidden = false,
}: EmptyCanvasLauncherProps) {
  const { t } = useTranslation();
  const layerCount = useAppStore((s) => s.layers.length);
  const projectLoaded = useAppStore((s) => s.projectLoaded);
  const projectPath = useAppStore((s) => s.projectPath);
  const canAddData = useAppStore((s) => s.deploymentCapabilities.has("data:add"));
  const canEditProject = useAppStore((s) => s.deploymentCapabilities.has("project:edit"));
  const assistantCap = useAppCapability("assistant:use");
  const setAssistantOpen = useAppStore((s) => s.setAssistantOpen);
  const launcherVisible = useDesktopSettingsStore(
    (s) => s.desktopSettings.layout.emptyCanvasLauncherVisible,
  );
  const setDesktopSettings = useDesktopSettingsStore((s) => s.setDesktopSettings);
  const [dismissed, setDismissed] = useState(false);
  const [quickUrl, setQuickUrl] = useState("");

  const sniffed = useMemo(() => sniffDataUrl(quickUrl), [quickUrl]);
  const detectedLocalFile = useMemo(
    () => (sniffed ? null : detectLocalFilePathInput(quickUrl, { masBuild: IS_MAS_BUILD })),
    [quickUrl, sniffed],
  );

  if (
    hidden ||
    !launcherVisible ||
    dismissed ||
    layerCount > 0 ||
    projectLoaded ||
    projectPath !== null
  ) {
    return null;
  }

  const handleHidePermanently = () => {
    const current = useDesktopSettingsStore.getState().desktopSettings;
    setDesktopSettings({
      ...current,
      layout: { ...current.layout, emptyCanvasLauncherVisible: false },
    });
  };

  const handleLaunchUrl = () => {
    if (!canAddData || !addDataReady) return;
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
          <p className="text-[11px] text-muted-foreground">{t("emptyCanvasLauncher.subtitle")}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={handleHidePermanently}
          >
            {t("emptyCanvasLauncher.dontShowAgain")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 rounded-full text-muted-foreground"
            onClick={() => setDismissed(true)}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {canAddData && (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Link2 className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={quickUrl}
                onChange={(event) => setQuickUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.nativeEvent.isComposing &&
                    event.keyCode !== 229
                  ) {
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
              disabled={!addDataReady}
              className="h-8 shrink-0 gap-1 px-2.5 text-xs"
              onClick={handleLaunchUrl}
            >
              <span>{t("emptyCanvasLauncher.openHub")}</span>
              <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
            </Button>
          </div>
          {sniffed && (
            <div className="flex items-center gap-1.5 text-[11px] text-primary">
              <Sparkles className="h-3 w-3 shrink-0" />
              <span>{t(`addDataHub.reason.${sniffed.reasonKey}`)}</span>
            </div>
          )}
          {detectedLocalFile && (
            <div className="flex items-center gap-1.5 text-[11px] text-primary">
              <HardDrive className="h-3 w-3 shrink-0" />
              <span>
                {t(
                  detectedLocalFile.blockedReason === "uncPathBlocked"
                    ? "addDataHub.localFile.uncBlockedLabel"
                    : detectedLocalFile.blockedReason === "masLooseShapefile"
                      ? "addDataHub.localFile.masLooseShapefileLabel"
                      : !detectedLocalFile.supported
                        ? "addDataHub.localFile.unsupportedLabel"
                        : detectedLocalFile.kind === "raster"
                          ? "addDataHub.localFile.rasterLabel"
                          : "addDataHub.localFile.vectorLabel",
                )}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {canAddData && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!addDataReady}
            className="h-7 gap-1.5 map-pill text-xs"
            onClick={() => openAddDataHub()}
          >
            <Database className="h-3.5 w-3.5" />
            <span>{t("emptyCanvasLauncher.browseSources")}</span>
          </Button>
        )}
        <MapRecipePicker
          mapControllerRef={mapControllerRef}
          themeMode={themeMode}
          onSetThemeMode={onSetThemeMode}
          disabled={!addDataReady}
          variant="pill"
        />
        {assistantCap.granted && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 map-pill text-xs"
            onClick={() => setAssistantOpen(true)}
          >
            <Bot className="h-3.5 w-3.5" />
            <span>{t("emptyCanvasLauncher.askAi")}</span>
          </Button>
        )}
        {canEditProject && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 map-pill text-xs"
            onClick={() => openProjectGallery()}
          >
            <Compass className="h-3.5 w-3.5" />
            <span>{t("emptyCanvasLauncher.exploreGallery")}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

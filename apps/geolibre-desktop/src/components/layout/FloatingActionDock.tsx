import { useAppCapability, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, cn } from "@geolibre/ui";
import { Bot, Command, Palette, Plus, Ruler } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import { useMapCapabilities } from "../../hooks/useMapCapabilities";
import type { ThemeMode } from "../../hooks/useThemeMode";
import { openAddDataHub, openCommandPalette, toggleMeasureTool } from "./add-data/open-add-data";
import { MapRecipePicker } from "./MapRecipePicker";

interface FloatingActionDockProps {
  mapControllerRef: RefObject<MapEngine | null>;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  /** False while a deferred renderer (Mapbox/ArcGIS) has not published its engine yet. */
  addDataReady?: boolean;
  /** True when a URL query parameter fixes Style panel visibility (`?stylePanel=` / `?panels=hidden`). */
  stylePanelFixedByUrl?: boolean;
  /** Effective visibility of the Style panel. */
  stylePanelEffectiveVisible?: boolean;
  hidden?: boolean;
}

/**
 * Floating bottom-center translucent `map-glass` contextual action dock for
 * rapid access to Add Data Hub, Cartographic Map Recipes, Style panel, Measure
 * tool, AI Assistant, and the Command Palette.
 */
export function FloatingActionDock({
  mapControllerRef,
  themeMode,
  onSetThemeMode,
  addDataReady = true,
  stylePanelFixedByUrl = false,
  stylePanelEffectiveVisible,
  hidden = false,
}: FloatingActionDockProps) {
  const { t } = useTranslation();
  const visible = useDesktopSettingsStore(
    (s) => s.desktopSettings.layout.floatingActionDockVisible,
  );
  const stylePanelVisible = useDesktopSettingsStore(
    (s) => s.desktopSettings.layout.stylePanelVisible,
  );
  const setDesktopSettings = useDesktopSettingsStore((s) => s.setDesktopSettings);
  const canAddData = useAppStore((s) => s.deploymentCapabilities.has("data:add"));
  const assistantCap = useAppCapability("assistant:use");
  const assistantOpen = useAppStore((s) => s.ui.assistantOpen);
  const setAssistantOpen = useAppStore((s) => s.setAssistantOpen);
  const capabilities = useMapCapabilities();

  if (hidden || !visible) return null;

  const isStylePressed = stylePanelEffectiveVisible ?? stylePanelVisible;
  const styleToggleAllowed = !stylePanelFixedByUrl;

  const toggleStylePanel = () => {
    const current = useDesktopSettingsStore.getState().desktopSettings;
    setDesktopSettings({
      ...current,
      layout: { ...current.layout, stylePanelVisible: !current.layout.stylePanelVisible },
    });
  };

  return (
    // On a main map narrower than the dock (one of many in a split view) only
    // the map recipes stay: the toolbar offers all of the other actions.
    <div className="@container pointer-events-none absolute inset-x-0 bottom-3 z-20">
      <div
        role="toolbar"
        aria-label={t("floatingDock.ariaLabel")}
        data-testid="floating-action-dock"
        className="pointer-events-auto mx-auto flex w-fit items-center gap-1 map-glass map-dock px-2 py-1"
      >
        {canAddData && (
          <>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={!addDataReady}
              className="hidden h-8 gap-1 rounded-full px-3 text-xs font-medium shadow-xs @xs:inline-flex"
              onClick={() => openAddDataHub()}
              title={t("floatingDock.addDataTitle")}
              aria-label={t("floatingDock.addDataTitle")}
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("floatingDock.addData")}</span>
            </Button>
            <div className="mx-0.5 hidden h-4 w-px bg-border/80 @xs:block" aria-hidden="true" />
          </>
        )}

        <MapRecipePicker
          mapControllerRef={mapControllerRef}
          themeMode={themeMode}
          onSetThemeMode={onSetThemeMode}
          disabled={!addDataReady}
          variant="dock"
        />

        {styleToggleAllowed && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-pressed={isStylePressed}
            className={cn(
              "hidden h-8 w-8 rounded-full @xs:inline-flex",
              isStylePressed && "bg-accent text-primary",
            )}
            onClick={toggleStylePanel}
            title={t("floatingDock.styleTitle")}
            aria-label={t("floatingDock.styleTitle")}
          >
            <Palette className="h-4 w-4" />
          </Button>
        )}

        {capabilities.measureTool && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="hidden h-8 w-8 rounded-full @xs:inline-flex"
            onClick={() => toggleMeasureTool()}
            title={t("floatingDock.measureTitle")}
            aria-label={t("floatingDock.measureTitle")}
          >
            <Ruler className="h-4 w-4" />
          </Button>
        )}

        {assistantCap.granted && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-pressed={assistantOpen}
            className={cn(
              "hidden h-8 w-8 rounded-full @xs:inline-flex",
              assistantOpen && "bg-accent text-primary",
            )}
            onClick={() => setAssistantOpen(!assistantOpen)}
            title={t("floatingDock.assistantTitle")}
            aria-label={t("floatingDock.assistantTitle")}
          >
            <Bot className="h-4 w-4" />
          </Button>
        )}

        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="hidden h-8 w-8 rounded-full @xs:inline-flex"
          onClick={() => openCommandPalette()}
          title={t("floatingDock.commandPaletteTitle")}
          aria-label={t("floatingDock.commandPaletteTitle")}
        >
          <Command className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

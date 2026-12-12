import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import { Check, Sparkles } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import { useMapCapabilities } from "../../hooks/useMapCapabilities";
import type { ThemeMode } from "../../hooks/useThemeMode";
import { applyMapRecipe, MAP_RECIPES, type MapRecipeId } from "../../lib/map-recipes";
import { notify } from "../../lib/notify";

interface MapRecipePickerProps {
  mapControllerRef: RefObject<MapEngine | null>;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  /** Disable recipe selection while a deferred map engine has not published yet. */
  disabled?: boolean;
  /** Render a compact icon-only button for the floating dock vs a labelled pill. */
  variant?: "dock" | "pill";
}

/**
 * One-click Cartographic Map Recipes popover applying coordinated basemap,
 * UI light/dark mode, accent scheme, 3D terrain, and camera pitch.
 */
export function MapRecipePicker({
  mapControllerRef,
  themeMode,
  onSetThemeMode,
  disabled = false,
  variant = "dock",
}: MapRecipePickerProps) {
  const { t } = useTranslation();
  const basemapStyleUrl = useAppStore((s) => s.basemapStyleUrl);
  const terrainEnabled = useAppStore((s) => s.preferences.map.terrainEnabled);
  const setBasemapStyleUrl = useAppStore((s) => s.setBasemapStyleUrl);
  const setPreferences = useAppStore((s) => s.setPreferences);
  const themeScheme = useDesktopSettingsStore((s) => s.desktopSettings.theme.scheme);
  const setDesktopSettings = useDesktopSettingsStore((s) => s.setDesktopSettings);
  const capabilities = useMapCapabilities();

  const handleSelectRecipe = (recipeId: MapRecipeId) => {
    const applied = applyMapRecipe(recipeId, {
      setBasemapStyleUrl,
      updateMapPreferences: (patch) => {
        const current = useAppStore.getState().preferences;
        setPreferences({ ...current, map: { ...current.map, ...patch } });
      },
      setThemeMode: onSetThemeMode,
      setThemeScheme: (scheme) => {
        const current = useDesktopSettingsStore.getState().desktopSettings;
        setDesktopSettings({ ...current, theme: { ...current.theme, scheme } });
      },
      setPitch: (pitch) => {
        const engine = mapControllerRef.current;
        if (!engine) return;
        const current = engine.readView();
        if (Math.abs(current.pitch - pitch) < 0.5) return;
        // Defer one frame so any renderer/terrain transition settles first.
        requestAnimationFrame(() => {
          const liveEngine = mapControllerRef.current;
          if (!liveEngine) return;
          const liveView = liveEngine.readView();
          liveEngine.flyTo({
            center: liveView.center,
            zoom: liveView.zoom,
            bearing: liveView.bearing,
            pitch,
          });
        });
      },
      supportsTerrain: capabilities.terrain,
    });
    if (applied) {
      notify.success(t("mapRecipes.applied", { name: t(applied.labelKey) }), {
        dedupeKey: "map-recipe-applied",
      });
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {variant === "dock" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={disabled}
            className="h-8 w-8 rounded-full"
            title={t("mapRecipes.title")}
            aria-label={t("mapRecipes.title")}
          >
            <Sparkles className="h-4 w-4" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            className="h-7 gap-1.5 rounded-full text-xs"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{t("mapRecipes.buttonLabel")}</span>
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" side="top" sideOffset={8} className="w-72">
        <DropdownMenuLabel className="flex flex-col gap-0.5">
          <span className="text-xs font-semibold">{t("mapRecipes.title")}</span>
          <span className="text-[11px] font-normal text-muted-foreground">
            {t("mapRecipes.subtitle")}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {MAP_RECIPES.map((recipe) => {
          const terrainMatches = !capabilities.terrain || terrainEnabled === recipe.terrainEnabled;
          const isCurrent =
            basemapStyleUrl === recipe.basemapStyleUrl &&
            themeScheme === recipe.themeScheme &&
            themeMode === recipe.themeMode &&
            terrainMatches;
          return (
            <DropdownMenuItem
              key={recipe.id}
              className="flex items-start gap-2.5 py-2"
              onSelect={() => handleSelectRecipe(recipe.id)}
            >
              <span
                aria-hidden="true"
                className="mt-0.5 flex h-5 w-8 shrink-0 overflow-hidden rounded border border-border/80 shadow-xs"
              >
                {recipe.swatchColors.map((hex, idx) => (
                  <span key={idx} className="h-full flex-1" style={{ backgroundColor: hex }} />
                ))}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2 text-xs font-medium">
                  <span className="truncate">{t(recipe.labelKey)}</span>
                  {isCurrent && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                </span>
                <span className="block text-[11px] leading-snug text-muted-foreground">
                  {t(recipe.descriptionKey)}
                </span>
              </span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One-click Cartographic Map Recipes: curated, coordinated combinations of
 * basemap style, UI light/dark mode, accent scheme, 3D terrain relief, and
 * camera pitch so any map looks publication-ready in a single click.
 */

import { OPENFREEMAP_BASEMAPS, type MapPreferences, type MapViewState } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { ThemeMode } from "../hooks/useThemeMode";
import type { ThemeScheme } from "./theme-schemes";

export type MapRecipeId =
  | "editorial-print"
  | "dark-neon-analytics"
  | "alpine-relief"
  | "minimalist-swiss"
  | "oceanic-slate";

export interface MapRecipe {
  readonly id: MapRecipeId;
  readonly labelKey: `mapRecipes.items.${MapRecipeId}.label`;
  readonly descriptionKey: `mapRecipes.items.${MapRecipeId}.description`;
  readonly basemapStyleUrl: string;
  readonly themeMode: Exclude<ThemeMode, "system">;
  readonly themeScheme: Exclude<ThemeScheme, "custom">;
  readonly terrainEnabled: boolean;
  readonly terrainExaggeration?: number;
  readonly pitch: number;
  /** Representative 3-stop palette preview shown in the recipe picker card. */
  readonly swatchColors: readonly [string, string, string];
}

function openFreeMapUrl(id: (typeof OPENFREEMAP_BASEMAPS)[number]["id"]): string {
  const match = OPENFREEMAP_BASEMAPS.find((item) => item.id === id);
  return match ? match.styleUrl : OPENFREEMAP_BASEMAPS[0].styleUrl;
}

export const MAP_RECIPES: readonly MapRecipe[] = [
  {
    id: "editorial-print",
    labelKey: "mapRecipes.items.editorial-print.label",
    descriptionKey: "mapRecipes.items.editorial-print.description",
    basemapStyleUrl: openFreeMapUrl("positron"),
    themeMode: "light",
    themeScheme: "blue",
    terrainEnabled: false,
    pitch: 0,
    swatchColors: ["#f8fafc", "#cbd5e1", "#2563eb"],
  },
  {
    id: "dark-neon-analytics",
    labelKey: "mapRecipes.items.dark-neon-analytics.label",
    descriptionKey: "mapRecipes.items.dark-neon-analytics.description",
    basemapStyleUrl: openFreeMapUrl("dark"),
    themeMode: "dark",
    themeScheme: "violet",
    terrainEnabled: false,
    pitch: 0,
    swatchColors: ["#0f172a", "#1e293b", "#8b5cf6"],
  },
  {
    id: "alpine-relief",
    labelKey: "mapRecipes.items.alpine-relief.label",
    descriptionKey: "mapRecipes.items.alpine-relief.description",
    basemapStyleUrl: openFreeMapUrl("liberty"),
    themeMode: "light",
    themeScheme: "emerald",
    terrainEnabled: true,
    terrainExaggeration: 1.4,
    pitch: 45,
    swatchColors: ["#ecfdf5", "#86efac", "#059669"],
  },
  {
    id: "minimalist-swiss",
    labelKey: "mapRecipes.items.minimalist-swiss.label",
    descriptionKey: "mapRecipes.items.minimalist-swiss.description",
    basemapStyleUrl: openFreeMapUrl("bright"),
    themeMode: "light",
    themeScheme: "rose",
    terrainEnabled: false,
    pitch: 0,
    swatchColors: ["#ffffff", "#e2e8f0", "#e11d48"],
  },
  {
    id: "oceanic-slate",
    labelKey: "mapRecipes.items.oceanic-slate.label",
    descriptionKey: "mapRecipes.items.oceanic-slate.description",
    basemapStyleUrl: openFreeMapUrl("fiord"),
    themeMode: "dark",
    themeScheme: "amber",
    terrainEnabled: false,
    pitch: 0,
    swatchColors: ["#1e293b", "#334155", "#f59e0b"],
  },
];

export function getMapRecipeById(id: string): MapRecipe | undefined {
  return MAP_RECIPES.find((recipe) => recipe.id === id);
}

/**
 * Derive the `MapPreferences` patch applied by `recipe`. Terrain settings are
 * omitted when the active renderer does not support 3D terrain.
 */
export function buildRecipeMapPreferencesPatch(
  recipe: MapRecipe,
  supportsTerrain: boolean,
): Partial<MapPreferences> {
  if (!supportsTerrain) {
    return {};
  }
  return {
    terrainEnabled: recipe.terrainEnabled,
    ...(recipe.terrainExaggeration !== undefined
      ? { terrainExaggeration: recipe.terrainExaggeration }
      : {}),
  };
}

export interface ApplyMapRecipeTarget {
  setBasemapStyleUrl: (url: string) => void;
  updateMapPreferences: (patch: Partial<MapPreferences>) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setThemeScheme: (scheme: ThemeScheme) => void;
  engine?: Pick<MapEngine, "readView" | "applyView" | "setTerrainExaggeration"> | null;
  /**
   * Record the recipe's camera in the shared map view. A renderer that places
   * the camera itself (the Cesium globe) treats its own placement as an echo
   * and never reports it, so synchronized panes would keep the old pitch.
   */
  publishView?: (view: MapViewState) => void;
  supportsTerrain?: boolean;
}

/**
 * Apply a cartographic recipe across basemap, UI theme, accent scheme, terrain,
 * and camera pitch. Returns the applied recipe or `null` if `recipeId` is unknown.
 */
export function applyMapRecipe(
  recipeId: MapRecipeId,
  target: ApplyMapRecipeTarget,
): MapRecipe | null {
  const recipe = getMapRecipeById(recipeId);
  if (!recipe) return null;
  target.setBasemapStyleUrl(recipe.basemapStyleUrl);
  const prefPatch = buildRecipeMapPreferencesPatch(recipe, target.supportsTerrain ?? true);
  if (Object.keys(prefPatch).length > 0) {
    target.updateMapPreferences(prefPatch);
  }
  target.setThemeMode(recipe.themeMode);
  target.setThemeScheme(recipe.themeScheme);
  const engine = target.engine;
  if (engine) {
    // The terrain restore hook only reapplies exaggeration on engine or project changes.
    if (prefPatch.terrainExaggeration !== undefined) {
      engine.setTerrainExaggeration(prefPatch.terrainExaggeration);
    }
    // Commit the pitch now. A deferred flight can outlive the selection that
    // queued it, even when the next recipe already matches the current pitch.
    const view = engine.readView();
    if (view.pitch !== recipe.pitch) {
      const next = { ...view, pitch: recipe.pitch };
      // ArcGIS places asynchronously and reports its own failures.
      void engine.applyView(next);
      // An engine can decline the placement (mid-drag, mid-morph); publish
      // only a pitch the camera reached, so the store and map agree. The
      // globe's readback is close to, not exactly, the pitch it was given.
      if (Math.abs(engine.readView().pitch - recipe.pitch) < 0.01) target.publishView?.(next);
    }
  }
  return recipe;
}

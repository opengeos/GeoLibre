import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyMapRecipe,
  buildRecipeMapPreferencesPatch,
  getMapRecipeById,
  MAP_RECIPES,
} from "../apps/geolibre-desktop/src/lib/map-recipes";

describe("map-recipes", () => {
  it("exposes curated recipes with unique ids and valid style URLs", () => {
    assert.ok(MAP_RECIPES.length >= 5);
    const ids = new Set(MAP_RECIPES.map((r) => r.id));
    assert.equal(ids.size, MAP_RECIPES.length);
    for (const recipe of MAP_RECIPES) {
      assert.ok(recipe.basemapStyleUrl.startsWith("https://"));
      assert.equal(recipe.swatchColors.length, 3);
      assert.equal(getMapRecipeById(recipe.id)?.id, recipe.id);
    }
    assert.equal(getMapRecipeById("nonexistent"), undefined);
  });

  it("applies coordinated basemap, theme, scheme, terrain, and pitch", () => {
    const applied: Record<string, unknown> = {};
    const result = applyMapRecipe("alpine-relief", {
      setBasemapStyleUrl: (url) => {
        applied.basemap = url;
      },
      updateMapPreferences: (patch) => {
        applied.prefs = patch;
      },
      setThemeMode: (mode) => {
        applied.themeMode = mode;
      },
      setThemeScheme: (scheme) => {
        applied.themeScheme = scheme;
      },
      setPitch: (pitch) => {
        applied.pitch = pitch;
      },
      supportsTerrain: true,
    });
    assert.equal(result?.id, "alpine-relief");
    assert.equal(applied.themeMode, "light");
    assert.equal(applied.themeScheme, "emerald");
    assert.equal(applied.pitch, 45);
    assert.deepEqual(applied.prefs, { terrainEnabled: true, terrainExaggeration: 1.4 });
  });

  it("omits terrain preference patch when the active renderer lacks terrain support", () => {
    const alpine = getMapRecipeById("alpine-relief")!;
    assert.deepEqual(buildRecipeMapPreferencesPatch(alpine, false), {});
    assert.deepEqual(buildRecipeMapPreferencesPatch(alpine, true), {
      terrainEnabled: true,
      terrainExaggeration: 1.4,
    });
  });
});

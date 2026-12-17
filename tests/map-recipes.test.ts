import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MapViewState } from "@geolibre/core";
import {
  type ApplyMapRecipeTarget,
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
      engine: {
        readView: () =>
          (applied.view as MapViewState | undefined) ?? {
            center: [113, 23],
            zoom: 7,
            bearing: 30,
            pitch: 0,
          },
        applyView: (view) => {
          applied.view = view;
        },
        setTerrainExaggeration: (value) => {
          applied.exaggeration = value;
        },
      },
      publishView: (view) => {
        applied.published = view;
      },
      supportsTerrain: true,
    });
    assert.equal(result?.id, "alpine-relief");
    assert.equal(applied.themeMode, "light");
    assert.equal(applied.themeScheme, "emerald");
    assert.deepEqual(applied.view, { center: [113, 23], zoom: 7, bearing: 30, pitch: 45 });
    assert.equal(applied.exaggeration, 1.4);
    // The shared camera gets the recipe's view, so synchronized panes follow.
    assert.deepEqual(applied.published, applied.view);
    assert.deepEqual(applied.prefs, { terrainEnabled: true, terrainExaggeration: 1.4 });
  });

  it("switches from Alpine Relief to a flat recipe before the next frame", () => {
    let pitch = 0;
    const target: ApplyMapRecipeTarget = {
      supportsTerrain: false,
      setBasemapStyleUrl: () => {},
      updateMapPreferences: () => {},
      setThemeMode: () => {},
      setThemeScheme: () => {},
      engine: {
        readView: () => ({ center: [113, 23], zoom: 7, bearing: 30, pitch }),
        applyView: (view) => {
          pitch = view.pitch;
        },
        setTerrainExaggeration: () => assert.fail("terrain is unsupported"),
      },
    };

    applyMapRecipe("alpine-relief", target);
    assert.equal(pitch, 45);
    applyMapRecipe("editorial-print", target);
    assert.equal(pitch, 0);
  });

  it("publishes a placement whose readback is only close to the recipe pitch", () => {
    let pitch = 0;
    let published: MapViewState | undefined;
    applyMapRecipe("alpine-relief", {
      supportsTerrain: false,
      setBasemapStyleUrl: () => {},
      updateMapPreferences: () => {},
      setThemeMode: () => {},
      setThemeScheme: () => {},
      engine: {
        readView: () => ({ center: [113, 23], zoom: 7, bearing: 30, pitch }),
        // The Cesium globe reads a placed pitch back through its camera.
        applyView: (view) => {
          pitch = view.pitch - 1e-6;
        },
        setTerrainExaggeration: () => {},
      },
      publishView: (view) => {
        published = view;
      },
    });
    assert.equal(published?.pitch, 45);
  });

  it("does not publish a camera the engine declined to place", () => {
    let published = false;
    applyMapRecipe("alpine-relief", {
      supportsTerrain: false,
      setBasemapStyleUrl: () => {},
      updateMapPreferences: () => {},
      setThemeMode: () => {},
      setThemeScheme: () => {},
      // MapLibre skips the jump while the user is dragging the map.
      engine: {
        readView: () => ({ center: [113, 23], zoom: 7, bearing: 30, pitch: 0 }),
        applyView: () => {},
        setTerrainExaggeration: () => {},
      },
      publishView: () => {
        published = true;
      },
    });
    assert.equal(published, false);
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

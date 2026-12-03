import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { FeatureCollection, Point, Polygon } from "geojson";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "../packages/core/src/index";
import {
  DEFAULT_UI_PROFILE_SETTINGS,
  useDesktopSettingsStore,
} from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import {
  WORKSPACE_MODES,
  activeWorkspaceMode,
  applyWorkspaceMode,
  buildWorkspaceModeLayoutPatch,
  buildWorkspaceModeProfile,
} from "../apps/geolibre-desktop/src/lib/workspace-modes";
import {
  analyzeNumericDistribution,
  buildDirectCanvasStylePatch,
  chooseBasemapContrastingStroke,
  chooseSensibleLabelConfig,
  computeSmartAutoCartography,
  hexContrastRatio,
  inferBasemapTone,
  smartDropModeOptions,
} from "../apps/geolibre-desktop/src/lib/smart-auto-cartography";
import { useSmartDropCardStore } from "../apps/geolibre-desktop/src/lib/smart-drop-card-store";
import {
  chooseGraduatedProperty,
  isCategoricalProperty,
  isNumericProperty,
} from "../apps/geolibre-desktop/src/lib/vector-style-classification";
import { isDataSourceVisible, isMenuVisible } from "../apps/geolibre-desktop/src/lib/ui-profile";

function makeLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: overrides.id ?? "drop-1",
    name: overrides.name ?? "Dropped Data",
    type: overrides.type ?? "geojson",
    source: overrides.source ?? { type: "geojson" },
    visible: overrides.visible ?? true,
    opacity: overrides.opacity ?? 1,
    style: { ...DEFAULT_LAYER_STYLE, ...(overrides.style ?? {}) },
    metadata: overrides.metadata ?? {},
    geojson: overrides.geojson,
  };
}

describe("Pillar 5.1: Built-in Workspace Modes (Personas)", () => {
  const samplePlugins = [
    "maplibre-basemap-control",
    "maplibre-duckdb",
    "maplibre-lidar",
    "maplibre-storymap",
    "maplibre-geo-editor",
  ];

  beforeEach(() => {
    const current = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...current,
      uiProfile: { ...DEFAULT_UI_PROFILE_SETTINGS },
    });
  });

  it("defines all 6 personas and builds concrete UiProfileSettings per role", () => {
    assert.deepEqual(
      WORKSPACE_MODES.map((m) => m.id),
      ["explorer", "analyst", "cartographer", "3d-remote-sensing", "field", "developer"],
    );

    const explorer = buildWorkspaceModeProfile("explorer", samplePlugins);
    assert.equal(explorer.enabled, true);
    assert.equal(activeWorkspaceMode(explorer), "explorer");
    assert.equal(isMenuVisible(explorer, "processing"), false);
    assert.equal(isDataSourceVisible(explorer, "vector"), true);
    assert.equal(isDataSourceVisible(explorer, "postgres"), false);
    assert.equal(buildWorkspaceModeLayoutPatch("explorer").browserPanelVisible, false);

    const remoteSensing = buildWorkspaceModeProfile("3d-remote-sensing", samplePlugins);
    assert.equal(activeWorkspaceMode(remoteSensing), "3d-remote-sensing");
    assert.equal(isDataSourceVisible(remoteSensing, "zarr"), true);
    assert.equal(isDataSourceVisible(remoteSensing, "lidar"), true);
    assert.equal(isDataSourceVisible(remoteSensing, "3d-tiles"), true);
    assert.equal(isDataSourceVisible(remoteSensing, "postgres"), false);

    const field = buildWorkspaceModeProfile("field", samplePlugins);
    assert.equal(isDataSourceVisible(field, "gpx"), true);
    assert.equal(isDataSourceVisible(field, "photos"), true);
    assert.equal(buildWorkspaceModeLayoutPatch("field").compactLayerList, true);

    const dev = buildWorkspaceModeProfile("developer", samplePlugins);
    assert.equal(dev.enabled, false);
    assert.equal(activeWorkspaceMode(dev), "developer");
    assert.equal(dev.hiddenMenus.length, 0);
    assert.equal(dev.hiddenDataSources.length, 0);
  });

  it("applies workspace modes to desktop settings and respects locked admin policies", () => {
    assert.equal(applyWorkspaceMode("cartographer", samplePlugins), true);
    const afterCarto = useDesktopSettingsStore.getState().desktopSettings;
    assert.equal(activeWorkspaceMode(afterCarto.uiProfile), "cartographer");
    assert.equal(afterCarto.layout.stylePanelVisible, true);
    assert.equal(afterCarto.layout.browserPanelVisible, false);

    // Locked profile must refuse workspace mode changes
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...afterCarto,
      uiProfile: { ...afterCarto.uiProfile, locked: true },
    });
    assert.equal(applyWorkspaceMode("explorer", samplePlugins), false);
    assert.equal(
      activeWorkspaceMode(useDesktopSettingsStore.getState().desktopSettings.uiProfile),
      "cartographer",
    );
    // Reset to unlocked defaults after verifying lock enforcement
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...afterCarto,
      uiProfile: { ...DEFAULT_UI_PROFILE_SETTINGS },
    });
  });
});

describe("Pillar 5.2: Smart Auto-Cartography on Drop & Direct Canvas Handles", () => {
  beforeEach(() => {
    useSmartDropCardStore.getState().dismissCard();
  });

  it("analyzes numeric distributions for skewed, diverging, and uniform data", () => {
    // Heavily right-skewed distribution -> quantile
    const skewed = [1, 1, 2, 2, 3, 3, 4, 5, 6, 8, 12, 20, 40, 200, 1000];
    const skewedResult = analyzeNumericDistribution(skewed, "light")!;
    assert.equal(skewedResult.recommendedScheme, "quantile");
    assert.equal(skewedResult.isDiverging, false);
    assert.equal(skewedResult.recommendedRamp, "viridis");

    // Diverging temperature anomaly around 0 -> rdbu on light, coolwarm on dark
    const diverging = [-8, -5, -3, -1, 0, 1, 2, 4, 6, 9];
    const divLight = analyzeNumericDistribution(diverging, "light")!;
    assert.equal(divLight.isDiverging, true);
    assert.equal(divLight.recommendedRamp, "rdbu");
    const divDark = analyzeNumericDistribution(diverging, "dark")!;
    assert.equal(divDark.recommendedRamp, "coolwarm");

    // Uniform sequential -> equal-interval
    const uniform = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    const uniResult = analyzeNumericDistribution(uniform, "dark")!;
    assert.equal(uniResult.recommendedScheme, "equal-interval");
    assert.equal(uniResult.recommendedRamp, "plasma");
  });

  it("chooses basemap-contrasting strokes and sensible density-aware labels", () => {
    assert.equal(
      inferBasemapTone("https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png"),
      "dark",
    );
    assert.equal(inferBasemapTone("https://tiles.openfreemap.org/styles/positron"), "light");

    const strokeOnDark = chooseBasemapContrastingStroke("#2563eb", "dark");
    const strokeOnLight = chooseBasemapContrastingStroke("#fde047", "light");
    assert.ok(hexContrastRatio(strokeOnDark, "#0f172a") >= 4.5);
    assert.ok(hexContrastRatio(strokeOnLight, "#f8fafc") >= 4.5);

    const smallPoints: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: Array.from({ length: 12 }, (_, i) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [-122 + i * 0.1, 37 + i * 0.05] },
        properties: { id: i, name: `Station ${i}`, updated_at: "2026-01-01" },
      })),
    };
    const labelDecision = chooseSensibleLabelConfig(smallPoints.features, "dark")!;
    assert.equal(labelDecision.property, "name");
    assert.equal(labelDecision.enabled, true);
    assert.equal(labelDecision.minZoom, 0);
    assert.equal(labelDecision.textColor, "#f8fafc");
  });

  it("computes end-to-end auto-cartography plan, direct canvas handle patches, and card store", () => {
    const counties: FeatureCollection<Polygon> = {
      type: "FeatureCollection",
      features: Array.from({ length: 24 }, (_, i) => ({
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-122 + i * 0.1, 37],
              [-121.9 + i * 0.1, 37],
              [-121.9 + i * 0.1, 37.1],
              [-122 + i * 0.1, 37.1],
              [-122 + i * 0.1, 37],
            ],
          ],
        },
        properties: {
          name: `County ${i}`,
          pop_change: (i - 10) * 1200,
        },
      })),
    };
    const layer = makeLayer({ id: "counties", name: "Counties", geojson: counties });
    const plan = computeSmartAutoCartography(layer, {
      basemapStyleUrl: "https://tiles.openfreemap.org/styles/positron",
    });

    assert.equal(plan.summary.chosenMode, "graduated");
    assert.equal(plan.summary.chosenProperty, "pop_change");
    assert.equal(plan.summary.colorRampId, "rdbu");
    assert.equal(plan.summary.labelField, "name");
    assert.equal(plan.stylePatch.vectorStyleMode, "graduated");
    assert.ok((plan.stylePatch.vectorStyleStops?.length ?? 0) >= 4);

    // Direct canvas handles produce valid update patches
    const styledLayer = { ...layer, style: { ...layer.style, ...plan.stylePatch } };
    const opacityPatch = buildDirectCanvasStylePatch(styledLayer, {
      kind: "opacity",
      opacity: 0.4,
    });
    assert.equal(opacityPatch.opacity, 0.4);

    const rampPatch = buildDirectCanvasStylePatch(styledLayer, {
      kind: "colorRamp",
      ramp: "spectral",
    });
    assert.equal(rampPatch.style?.vectorStyleColorRamp, "spectral");
    assert.ok((rampPatch.style?.vectorStyleStops?.length ?? 0) >= 4);

    const labelPatch = buildDirectCanvasStylePatch(styledLayer, { kind: "labels", enabled: false });
    assert.equal(labelPatch.style?.labels?.enabled, false);

    // SmartDropCardStore lifecycle
    useSmartDropCardStore.getState().showCard(plan, layer.style);
    assert.equal(useSmartDropCardStore.getState().activeCard?.plan.summary.layerId, "counties");
    useSmartDropCardStore.getState().dismissCard();
    assert.equal(useSmartDropCardStore.getState().activeCard, null);
  });

  describe("summary card mode handles classify by a column that suits the mode", () => {
    const zones = ["residential", "commercial", "park", "mixed"];
    function lots(properties: (i: number) => Record<string, unknown>): FeatureCollection<Polygon> {
      return {
        type: "FeatureCollection",
        features: Array.from({ length: 36 }, (_, i) => ({
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-9.15 + i * 0.002, 38.71],
                [-9.149 + i * 0.002, 38.71],
                [-9.149 + i * 0.002, 38.711],
                [-9.15 + i * 0.002, 38.71],
              ],
            ],
          },
          properties: properties(i),
        })),
      };
    }
    const styled = (layer: GeoLibreLayer) => {
      const plan = computeSmartAutoCartography(layer);
      return { plan, layer: { ...layer, style: { ...layer.style, ...plan.stylePatch } } };
    };
    const option = (plan: ReturnType<typeof computeSmartAutoCartography>, mode: string) =>
      smartDropModeOptions(plan.summary).find((candidate) => candidate.mode === mode);

    it("switches a graduated drop to categorized on the categorical column, not one class per number", () => {
      const { plan, layer } = styled(
        makeLayer({
          geojson: lots((i) => ({
            name: `Lote ${i}`,
            zone: zones[i % 4],
            area_m2: 100 + i * i * 37,
          })),
        }),
      );
      assert.equal(plan.summary.chosenMode, "graduated");
      assert.equal(plan.summary.chosenProperty, "area_m2");
      assert.equal(plan.summary.graduatedProperty, "area_m2");
      assert.equal(plan.summary.categorizedProperty, "zone");

      const categorized = option(plan, "categorized")!;
      assert.equal(categorized.disabled, false);
      const patch = buildDirectCanvasStylePatch(layer, {
        kind: "mode",
        mode: "categorized",
        property: categorized.property,
      });
      assert.equal(patch.style?.vectorStyleMode, "categorized");
      assert.equal(patch.style?.vectorStyleProperty, "zone");
      assert.deepEqual(
        patch.style?.vectorStyleStops?.map((stop) => stop.value).sort(),
        [...zones].sort(),
      );

      // Without a suggested column, a high-cardinality numeric field is not
      // split into categories either.
      assert.deepEqual(
        buildDirectCanvasStylePatch(layer, { kind: "mode", mode: "categorized", property: null }),
        {},
      );
    });

    it("never draws a text column as a graduated ramp", () => {
      const { plan, layer } = styled(
        makeLayer({ geojson: lots((i) => ({ name: `Lote ${i}`, zone: zones[i % 4] })) }),
      );
      assert.equal(plan.summary.chosenMode, "categorized");
      assert.equal(plan.summary.chosenProperty, "zone");
      assert.equal(plan.summary.graduatedProperty, null);

      const graduated = option(plan, "graduated")!;
      assert.equal(graduated.disabled, true);
      // Even when asked, the layer's categorical column is no graduated field:
      // createGraduatedStops returns placeholder stops for it, which would draw
      // every feature in one color.
      assert.deepEqual(
        buildDirectCanvasStylePatch(layer, { kind: "mode", mode: "graduated", property: "zone" }),
        {},
      );
    });

    it("keeps the layer's own field when it already suits the target mode", () => {
      const { layer } = styled(
        makeLayer({
          geojson: lots((i) => ({ zone: zones[i % 4], area_m2: 100 + i * i * 37, floors: i % 5 })),
        }),
      );
      const restyled = {
        ...layer,
        style: {
          ...layer.style,
          vectorStyleMode: "single" as const,
          vectorStyleProperty: "floors",
        },
      };
      const patch = buildDirectCanvasStylePatch(restyled, {
        kind: "mode",
        mode: "graduated",
        property: "area_m2",
      });
      assert.equal(patch.style?.vectorStyleProperty, "floors");
    });

    it("offers a way back to the heatmap for point drops only", () => {
      const points: FeatureCollection<Point> = {
        type: "FeatureCollection",
        features: Array.from({ length: 300 }, (_, i) => ({
          type: "Feature",
          geometry: { type: "Point", coordinates: [-9.14 + (i % 20) * 0.001, 38.71 + i * 0.0001] },
          properties: { fid: i + 1 },
        })),
      };
      const { plan } = styled(makeLayer({ geojson: points }));
      assert.equal(plan.summary.chosenMode, "heatmap");
      assert.deepEqual(
        smartDropModeOptions(plan.summary).map(({ mode, disabled }) => [mode, disabled]),
        [
          ["single", false],
          ["categorized", true],
          ["graduated", true],
          ["heatmap", false],
        ],
      );

      const { plan: polygonPlan } = styled(
        makeLayer({ geojson: lots((i) => ({ zone: zones[i % 4] })) }),
      );
      assert.equal(option(polygonPlan, "heatmap"), undefined);
    });

    it("never draws a boolean column as a graduated ramp", () => {
      const { layer } = styled(
        makeLayer({ geojson: lots((i) => ({ zone: zones[i % 4], is_listed: i % 2 === 0 })) }),
      );
      // Number(true) is 1, but createGraduatedStops reads no numbers from a
      // boolean column and would return placeholder stops.
      assert.deepEqual(
        buildDirectCanvasStylePatch(layer, {
          kind: "mode",
          mode: "graduated",
          property: "is_listed",
        }),
        {},
      );
    });

    it("counts categories the way the renderer labels them", () => {
      const { layer } = styled(
        makeLayer({
          geojson: lots((i) => ({
            zone: zones[i % 4],
            // One `match` label ("1") however it is typed: two stops would
            // collide in the renderer's expression.
            code: i % 2 ? 1 : "1",
            // Booleans are no categorized stop value at all.
            is_listed: i % 2 === 0,
          })),
        }),
      );
      for (const field of ["code", "is_listed"]) {
        const restyled = {
          ...layer,
          style: { ...layer.style, vectorStyleMode: "single" as const, vectorStyleProperty: field },
        };
        const patch = buildDirectCanvasStylePatch(restyled, {
          kind: "mode",
          mode: "categorized",
          property: null,
        });
        assert.notEqual(patch.style?.vectorStyleProperty, field);
      }
      assert.equal(isCategoricalProperty(layer, "code"), false);
      assert.equal(isCategoricalProperty(layer, "is_listed"), false);
      assert.equal(isCategoricalProperty(layer, "zone"), true);

      // Strings that only differ by surrounding space collide the same way.
      const padded = makeLayer({
        geojson: lots((i) => ({ zone: i % 3 === 0 ? " A" : ["A", "B"][i % 2] })),
      });
      assert.equal(isCategoricalProperty(padded, "zone"), false);
    });

    it("never offers a boolean or blank column as graduated in the Style panel either", () => {
      const layer = makeLayer({
        geojson: lots((i) => ({
          is_listed: i % 2 === 0,
          blank: i % 2 ? "" : " ",
          area_m2: i * 10,
        })),
      });
      assert.equal(isNumericProperty(layer, "is_listed"), false);
      assert.equal(isNumericProperty(layer, "blank"), false);
      assert.equal(chooseGraduatedProperty(layer, ["is_listed", "blank"]), "");
      assert.equal(chooseGraduatedProperty(layer, ["is_listed", "area_m2"]), "area_m2");
    });

    it("falls back to another categorical column when the sampled suggestion has too many values", () => {
      const districts = Array.from({ length: 15 }, (_, i) => `D${i}`);
      const { plan } = styled(
        makeLayer({
          geojson: {
            type: "FeatureCollection",
            features: Array.from({ length: 1000 }, (_, i) => ({
              type: "Feature",
              geometry: { type: "Point", coordinates: [-9.14 + (i % 40) * 0.001, 38.71] },
              properties: {
                // Two values across the first 500 rows (the suggestion sample),
                // fifteen across the whole layer.
                district: i < 500 ? districts[i % 2] : districts[i % 15],
                zone: zones[i % 4],
              },
            })),
          },
        }),
      );
      assert.equal(plan.summary.categorizedProperty, "zone");
      assert.equal(option(plan, "categorized")?.disabled, false);
      // The drop classifies by the same column the Categorized button uses.
      assert.equal(plan.summary.chosenMode, "categorized");
      assert.equal(plan.summary.chosenProperty, "zone");
    });

    it("enables a mode for the layer's own field when no column was suggested", () => {
      const { plan, layer } = styled(
        makeLayer({ geojson: lots((i) => ({ zone: zones[i % 4], area_m2: 100 + i * i * 37 })) }),
      );
      const summary = { ...plan.summary, categorizedProperty: null, graduatedProperty: null };
      const restyled = {
        ...layer,
        style: { ...layer.style, vectorStyleMode: "single" as const, vectorStyleProperty: "zone" },
      };
      const modes = (target: GeoLibreLayer | undefined) =>
        smartDropModeOptions(summary, target)
          .filter(({ mode }) => mode === "categorized" || mode === "graduated")
          .map(({ mode, disabled }) => [mode, disabled]);
      assert.deepEqual(modes(undefined), [
        ["categorized", true],
        ["graduated", true],
      ]);
      assert.deepEqual(modes(restyled), [
        ["categorized", false],
        ["graduated", true],
      ]);
    });
  });
});

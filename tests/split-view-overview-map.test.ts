import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  applyProjectToStore,
  applySecondaryPaneOverrides,
  DEFAULT_BASEMAP,
  DEFAULT_LAYER_STYLE,
  DEFAULT_OVERVIEW_MAP_CONFIG,
  DEFAULT_PROJECT_PREFERENCES,
  hasSecondaryLayerOverride,
  hasSecondaryPaneOverrides,
  normalizeOverviewMapConfig,
  normalizeSecondaryMapViews,
  OVERVIEW_MAP_HEIGHT_BOUNDS,
  OVERVIEW_MAP_WIDTH_BOUNDS,
  OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS,
  parseProject,
  projectFromStore,
  resolveOverviewMapLayers,
  serializeProject,
  setExternalNativePaintBridge,
  supportsSecondaryColorOverride,
  useAppStore,
  type GeoLibreLayer,
} from "../packages/core/src/index";
import { scrubSecondaryPaneLayerVisibility } from "../packages/core/src/store/layer-removal";
import { syncLayer } from "../packages/map/src/layer-sync";
import { restoreLayerReferencesFromSnapshot } from "../apps/geolibre-desktop/src/lib/snapshot-layer-restore";
import {
  closeOverviewMapPanel,
  isOverviewMapPanelVisible,
  openOverviewMapPanel,
  projectOverviewViewportRect,
  validateMinimapOptions,
} from "../apps/geolibre-desktop/src/lib/overview-map-control";

function makeLayer(id: string, overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id,
    name: `Layer ${id}`,
    type: "geojson",
    source: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
    visible: true,
    opacity: 0.9,
    style: {
      ...DEFAULT_LAYER_STYLE,
      fillColor: "#3388ff",
      strokeColor: "#112233",
    },
    metadata: {},
    ...overrides,
  };
}

describe("split-view layer styling parity and lock/mirror sync (#4139)", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "Split View Test" });
  });

  it("applies per-pane visibility, opacity, and fill/stroke color overrides and respects syncLayers lock", () => {
    const a = makeLayer("a");
    const b = makeLayer("b", { type: "raster", opacity: 0.8 });
    const layers = [a, b];

    // No overrides preserves referential identity.
    assert.equal(applySecondaryPaneOverrides(layers, { layerVisibility: {} }), layers);

    const pane = {
      layerVisibility: { a: false },
      layerStyles: {
        a: { opacity: 0.4, fillColor: "#ff0000", strokeColor: "#00ff00" },
        b: { opacity: 0.25 },
      },
    };

    const overridden = applySecondaryPaneOverrides(layers, pane, false);
    assert.equal(overridden[0].visible, false);
    assert.equal(overridden[0].opacity, 0.4);
    assert.equal(overridden[0].style.fillColor, "#ff0000");
    assert.equal(overridden[0].style.strokeColor, "#00ff00");
    assert.equal(overridden[1].visible, true);
    assert.equal(overridden[1].opacity, 0.25);
    assert.equal(overridden[1].style, b.style);

    // When syncLayers is locked on, per-pane overrides are ignored so every pane matches primary.
    assert.equal(applySecondaryPaneOverrides(layers, pane, true), layers);

    // Vector layers support color override; raster layers and raster archives do not.
    assert.equal(supportsSecondaryColorOverride(a), true);
    assert.equal(supportsSecondaryColorOverride(b), false);
    assert.equal(
      supportsSecondaryColorOverride(
        makeLayer("mbt-raster", {
          type: "mbtiles",
          source: { type: "raster" },
          metadata: { tileType: "raster" },
        }),
      ),
      false,
    );
    assert.equal(
      supportsSecondaryColorOverride(
        makeLayer("mbt-vector", {
          type: "mbtiles",
          source: { type: "vector" },
          metadata: { tileType: "vector" },
        }),
      ),
      true,
    );
  });

  it("preserves __proto__ layer keys and prevents secondary sync from mutating primary paint bridges", () => {
    const rawStyleMap = Object.fromEntries([
      ["__proto__", { opacity: 0.4, fillColor: "#112233" }],
      ["drop", { opacity: 0.7 }],
    ]);
    const normalized = normalizeSecondaryMapViews([
      {
        id: "pane-proto",
        view: { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 },
        layerVisibility: Object.fromEntries([["__proto__", false]]),
        layerStyles: rawStyleMap,
      },
    ]);
    assert.ok(normalized);
    assert.equal(Object.hasOwn(normalized[0].layerVisibility, "__proto__"), true);
    assert.equal(Object.hasOwn(normalized[0].layerStyles!, "__proto__"), true);

    const scrubbed = scrubSecondaryPaneLayerVisibility(normalized, "drop");
    assert.equal(Object.hasOwn(scrubbed[0].layerStyles!, "__proto__"), true);
    assert.equal(Object.hasOwn(scrubbed[0].layerStyles!, "drop"), false);

    // Secondary-pane sync (`allowExternalBridge = false`) must not invoke the primary paint bridge.
    const bridgedOpacities: number[] = [];
    setExternalNativePaintBridge("zarr-1", {
      setOpacity: (opacity) => bridgedOpacities.push(opacity),
    });
    try {
      const fakeMap = { getLayer: () => undefined, getSource: () => undefined };
      const zarrLayer = makeLayer("zarr-1", {
        type: "zarr",
        opacity: 0.25,
        metadata: {
          externalNativeLayer: true,
          nativeLayerIds: ["zarr-native-1"],
          customLayerType: "zarr",
          paintMode: "plugin",
        },
      });
      // Secondary-pane sync (`allowExternalBridge = false`) must not invoke the primary paint bridge.
      syncLayer(fakeMap as never, zarrLayer, undefined, false);
      assert.deepEqual(bridgedOpacities, []);
      // Positive control: primary sync (`allowExternalBridge = true`) invokes the paint bridge.
      syncLayer(fakeMap as never, zarrLayer, undefined, true);
      assert.deepEqual(bridgedOpacities, [0.25]);
    } finally {
      setExternalNativePaintBridge("zarr-1", undefined);
    }
  });

  it("supports per-pane style edits, single-layer reset, mirror-primary, and lock toggle in the store", () => {
    const store = useAppStore.getState();
    store.addLayer(makeLayer("l1"));
    store.addLayer(makeLayer("l2"));
    store.setMapGrid(1, 2);

    const paneId = useAppStore.getState().secondaryMapViews[0].id;
    assert.equal(hasSecondaryPaneOverrides(useAppStore.getState().secondaryMapViews[0]), false);

    useAppStore.getState().setSecondaryLayerVisibility(paneId, "l1", false);
    useAppStore
      .getState()
      .setSecondaryLayerStyle(paneId, "l1", { opacity: 0.35, fillColor: "#aa1122" });
    useAppStore
      .getState()
      .setSecondaryLayerStyle(paneId, "l2", { opacity: 1.5, strokeColor: "nope" });

    let pane = useAppStore.getState().secondaryMapViews[0];
    assert.equal(hasSecondaryPaneOverrides(pane), true);
    assert.equal(hasSecondaryLayerOverride(pane, "l1"), true);
    assert.deepEqual(pane.layerStyles?.l1, { opacity: 0.35, fillColor: "#aa1122" });
    // Opacity is clamped to [0, 1] and invalid colors are dropped.
    assert.deepEqual(pane.layerStyles?.l2, { opacity: 1 });

    // Passing null clears style overrides for that layer while preserving visibility override.
    useAppStore.getState().setSecondaryLayerStyle(paneId, "l1", null);
    pane = useAppStore.getState().secondaryMapViews[0];
    assert.equal(pane.layerStyles?.l1, undefined);
    assert.equal(pane.layerVisibility.l1, false);

    // Single-layer reset clears both visibility and style overrides for that layer only.
    useAppStore.getState().clearSecondaryLayerOverride(paneId, "l1");
    pane = useAppStore.getState().secondaryMapViews[0];
    assert.equal(hasSecondaryLayerOverride(pane, "l1"), false);
    assert.equal(hasSecondaryLayerOverride(pane, "l2"), true);

    // Mirror primary resets the remaining overrides.
    useAppStore.getState().mirrorPrimaryLayersToPane(paneId);
    pane = useAppStore.getState().secondaryMapViews[0];
    assert.equal(hasSecondaryPaneOverrides(pane), false);

    // Mirror across all panes works for multi-pane grids.
    useAppStore.getState().setMapGrid(2, 2);
    for (const p of useAppStore.getState().secondaryMapViews) {
      useAppStore.getState().setSecondaryLayerStyle(p.id, "l1", { fillColor: "#123456" });
    }
    assert.equal(
      useAppStore.getState().secondaryMapViews.every((p) => hasSecondaryPaneOverrides(p)),
      true,
    );
    useAppStore.getState().mirrorPrimaryLayersToAllPanes();
    assert.equal(
      useAppStore.getState().secondaryMapViews.every((p) => !hasSecondaryPaneOverrides(p)),
      true,
    );

    // Lock toggle sets and clears syncLayers cleanly.
    useAppStore.getState().setSyncLayers(true);
    assert.equal(useAppStore.getState().mapLayout.syncLayers, true);
    useAppStore.getState().setSyncLayers(false);
    assert.equal(useAppStore.getState().mapLayout.syncLayers, undefined);
  });

  it("scrubs deleted layers from secondary pane styles and overview map custom layerIds", () => {
    const store = useAppStore.getState();
    store.addLayer(makeLayer("keep"));
    store.addLayer(makeLayer("drop"));
    store.setMapGrid(1, 2);
    const paneId = useAppStore.getState().secondaryMapViews[0].id;

    useAppStore.getState().setSecondaryLayerStyle(paneId, "drop", { fillColor: "#ff00ff" });
    useAppStore.getState().setSecondaryLayerStyle(paneId, "keep", { opacity: 0.5 });
    useAppStore.getState().setOverviewMap({
      visible: true,
      datasetMode: "custom",
      layerIds: ["keep", "drop"],
    });

    useAppStore.getState().removeLayer("drop");

    const pane = useAppStore.getState().secondaryMapViews[0];
    assert.equal(pane.layerStyles?.drop, undefined);
    assert.deepEqual(pane.layerStyles?.keep, { opacity: 0.5 });
    assert.deepEqual(useAppStore.getState().overviewMap.layerIds, ["keep"]);
  });

  it("round-trips split-view layerStyles, syncLayers, and overviewMap in project serialization", () => {
    const l1 = makeLayer("l1");
    const l2 = makeLayer("l2");
    const project = projectFromStore({
      projectName: "Roundtrip",
      mapView: { center: [0, 0], zoom: 4, bearing: 0, pitch: 0 },
      basemapStyleUrl: DEFAULT_BASEMAP,
      basemapVisible: true,
      basemapOpacity: 1,
      layers: [l1, l2],
      preferences: DEFAULT_PROJECT_PREFERENCES,
      mapLayout: { rows: 1, cols: 2, syncView: true, syncLayers: true },
      secondaryMapViews: [
        {
          id: "pane-1",
          view: { center: [10, 20], zoom: 5, bearing: 0, pitch: 0 },
          layerVisibility: { l1: false, orphan: true },
          layerStyles: {
            l1: { opacity: 0.6, fillColor: "#abcdef", strokeColor: "#111111" },
            orphan: { opacity: 0.2 },
          },
        },
      ],
      overviewMap: {
        visible: true,
        collapsed: false,
        position: "top-right",
        width: 280,
        height: 200,
        zoomOffset: -5,
        datasetMode: "custom",
        layerIds: ["l2", "orphan"],
        basemapStyleUrl: "https://tiles.openfreemap.org/styles/positron",
      },
      metadata: {},
    });

    const parsed = parseProject(serializeProject(project));
    assert.equal(parsed.mapLayout?.syncLayers, true);
    assert.deepEqual(parsed.secondaryMapViews?.[0].layerStyles?.l1, {
      opacity: 0.6,
      fillColor: "#abcdef",
      strokeColor: "#111111",
    });
    assert.equal(parsed.overviewMap?.datasetMode, "custom");
    assert.equal(parsed.overviewMap?.position, "top-right");

    const hydrated = applyProjectToStore(parsed);
    assert.equal(hydrated.mapLayout.syncLayers, true);
    // Orphan layer ids are scrubbed on hydration.
    assert.equal(hydrated.secondaryMapViews[0].layerVisibility.orphan, undefined);
    assert.equal(hydrated.secondaryMapViews[0].layerStyles?.orphan, undefined);
    assert.deepEqual(hydrated.overviewMap.layerIds, ["l2"]);

    // Default overviewMap is omitted from serialized JSON so legacy projects stay unchanged.
    const minimal = projectFromStore({
      projectName: "Minimal",
      mapView: { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 },
      basemapStyleUrl: DEFAULT_BASEMAP,
      basemapVisible: true,
      basemapOpacity: 1,
      layers: [],
      preferences: DEFAULT_PROJECT_PREFERENCES,
      overviewMap: { ...DEFAULT_OVERVIEW_MAP_CONFIG, layerIds: [] },
      metadata: {},
    });
    assert.equal("overviewMap" in minimal, false);
  });
});

describe("data-aware overview map / minimap (#4139)", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "Overview Test" });
  });

  it("resolves basemap-only, mirrored, and custom dataset layer stacks", () => {
    const visibleLayer = makeLayer("main", { visible: true });
    const hiddenContextLayer = makeLayer("context", { visible: false });
    const layers = [visibleLayer, hiddenContextLayer];

    assert.deepEqual(
      resolveOverviewMapLayers(layers, [], { datasetMode: "basemap", layerIds: ["context"] }),
      [],
    );

    const same = resolveOverviewMapLayers(layers, [], { datasetMode: "same", layerIds: [] });
    assert.equal(same.length, 2);
    assert.equal(same[0].visible, true);
    assert.equal(same[1].visible, false);

    // Custom mode forces selected layers visible even when hidden on the main map.
    const custom = resolveOverviewMapLayers(layers, [], {
      datasetMode: "custom",
      layerIds: ["context"],
    });
    assert.equal(custom.length, 1);
    assert.equal(custom[0].id, "context");
    assert.equal(custom[0].visible, true);
  });

  it("validates minimap options and bridges open/close state to the store", () => {
    assert.equal(isOverviewMapPanelVisible(), false);
    openOverviewMapPanel({
      zoomOffset: -6,
      width: 300,
      height: 200,
      collapsed: true,
      datasetMode: "custom",
      layerIds: ["a", "a", " b "],
      position: "top-left",
    });
    assert.equal(isOverviewMapPanelVisible(), true);
    const state = useAppStore.getState().overviewMap;
    assert.equal(state.zoomOffset, -6);
    assert.equal(state.width, 300);
    assert.equal(state.height, 200);
    assert.equal(state.collapsed, true);
    assert.equal(state.datasetMode, "custom");
    assert.deepEqual(state.layerIds, ["a", "b"]);
    assert.equal(state.position, "top-left");

    // Reopening without collapsed keeps the current collapsed state.
    openOverviewMapPanel({
      zoomOffset: -5,
      basemapStyleUrl: "https://tiles.openfreemap.org/styles/positron",
    });
    assert.equal(useAppStore.getState().overviewMap.collapsed, true);
    assert.equal(useAppStore.getState().overviewMap.zoomOffset, -5);
    assert.equal(
      useAppStore.getState().overviewMap.basemapStyleUrl,
      "https://tiles.openfreemap.org/styles/positron",
    );

    // Closing resets all overview options, including custom basemapStyleUrl, datasetMode, and layerIds.
    closeOverviewMapPanel();
    assert.equal(isOverviewMapPanelVisible(), false);
    assert.equal(useAppStore.getState().overviewMap.basemapStyleUrl, undefined);
    assert.equal(
      useAppStore.getState().overviewMap.datasetMode,
      DEFAULT_OVERVIEW_MAP_CONFIG.datasetMode,
    );
    assert.deepEqual(useAppStore.getState().overviewMap.layerIds, []);

    // Rejects invalid options cleanly.
    assert.throws(() => validateMinimapOptions({ width: 0 }), /positive number/);
    assert.throws(() => validateMinimapOptions({ zoomOffset: Number.NaN }), /finite/);
    assert.throws(
      () => validateMinimapOptions({ collapsed: "yes" as unknown as boolean }),
      /boolean/,
    );
    assert.throws(() => validateMinimapOptions({ datasetMode: "other" as "same" }), /datasetMode/);

    // Clamping bounds match normalizeOverviewMapConfig so plugin values survive save/reload.
    const clampedFromOptions = validateMinimapOptions({
      width: 50,
      height: 550,
      zoomOffset: -20,
    });
    assert.equal(clampedFromOptions.width, OVERVIEW_MAP_WIDTH_BOUNDS.min);
    assert.equal(clampedFromOptions.height, OVERVIEW_MAP_HEIGHT_BOUNDS.max);
    assert.equal(clampedFromOptions.zoomOffset, OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.min);

    const normalizedFromProject = normalizeOverviewMapConfig({
      width: 50,
      height: 550,
      zoomOffset: -20,
      position: "nowhere" as "bottom-left",
      datasetMode: "unknown" as "same",
      layerIds: ["a", 42 as unknown as string, "a", " "],
    });
    assert.ok(normalizedFromProject);
    assert.equal(normalizedFromProject.width, OVERVIEW_MAP_WIDTH_BOUNDS.min);
    assert.equal(normalizedFromProject.height, OVERVIEW_MAP_HEIGHT_BOUNDS.max);
    assert.equal(normalizedFromProject.zoomOffset, OVERVIEW_MAP_ZOOM_OFFSET_BOUNDS.min);
    assert.equal(normalizedFromProject.position, DEFAULT_OVERVIEW_MAP_CONFIG.position);
    assert.equal(normalizedFromProject.datasetMode, DEFAULT_OVERVIEW_MAP_CONFIG.datasetMode);
    assert.deepEqual(normalizedFromProject.layerIds, ["a"]);
  });

  it("restores overviewMap custom layerIds and secondary pane styles from a project snapshot", () => {
    const store = useAppStore.getState();
    const l1 = makeLayer("l1");
    store.addLayer(l1);
    store.setMapGrid(1, 2);
    const paneId = useAppStore.getState().secondaryMapViews[0].id;
    useAppStore.getState().setSecondaryLayerStyle(paneId, "l1", { fillColor: "#224466" });
    useAppStore.getState().setOverviewMap({
      visible: true,
      datasetMode: "custom",
      layerIds: ["l1"],
    });

    const snapshot = projectFromStore({
      projectName: "Snap",
      mapView: useAppStore.getState().mapView,
      basemapStyleUrl: DEFAULT_BASEMAP,
      basemapVisible: true,
      basemapOpacity: 1,
      layers: useAppStore.getState().layers,
      preferences: DEFAULT_PROJECT_PREFERENCES,
      mapLayout: useAppStore.getState().mapLayout,
      secondaryMapViews: useAppStore.getState().secondaryMapViews,
      overviewMap: useAppStore.getState().overviewMap,
      metadata: {},
    });

    useAppStore.getState().removeLayer("l1");
    assert.deepEqual(useAppStore.getState().overviewMap.layerIds, []);

    const patch = restoreLayerReferencesFromSnapshot(useAppStore.getState(), snapshot, "l1");
    assert.deepEqual(patch.overviewMap?.layerIds, ["l1"]);
    assert.deepEqual(patch.secondaryMapViews?.[0].layerStyles?.l1, { fillColor: "#224466" });
  });

  it("projects viewport extent bounds, antimeridian wrap, and falls back to center marker when tiny or missing", () => {
    const project = ([lng, lat]: [number, number]) => ({
      x: 125 + lng * 5,
      y: 90 - lat * 5,
    });

    const box = projectOverviewViewportRect(
      [-10, -5, 10, 5],
      [0, 0],
      { width: 250, height: 180 },
      project,
    );
    assert.ok(box);
    assert.equal(box.pointFallback, false);
    assert.equal(box.x, 75);
    assert.equal(box.y, 65);
    assert.equal(box.width, 100);
    assert.equal(box.height, 50);

    // Unwrapped Cesium antimeridian bounds (170..200) shift into center -175's world copy (-190..-160).
    const shiftedProject = ([lng, lat]: [number, number]) => ({
      x: 125 + (lng - -175) * 2,
      y: 90 - lat * 2,
    });
    const unwrapped = projectOverviewViewportRect(
      [170, -10, 200, 10],
      [-175, 0],
      { width: 250, height: 180 },
      shiftedProject,
    );
    assert.ok(unwrapped);
    assert.equal(unwrapped.pointFallback, false);
    // -190 -> 125 - 30 = 95, -160 -> 125 + 30 = 155, width = 60.
    assert.equal(unwrapped.x, 95);
    assert.equal(unwrapped.width, 60);

    // Very small extent falls back to a center point marker.
    const tiny = projectOverviewViewportRect(
      [-0.1, -0.1, 0.1, 0.1],
      [0, 0],
      { width: 250, height: 180 },
      project,
    );
    assert.ok(tiny);
    assert.equal(tiny.pointFallback, true);

    // Missing bounds also falls back to a center marker.
    const noBounds = projectOverviewViewportRect(
      null,
      [0, 0],
      { width: 250, height: 180 },
      project,
    );
    assert.ok(noBounds);
    assert.equal(noBounds.pointFallback, true);
  });

  it("blocks regional basemap overrides on overviewMap when regional policy is block", () => {
    useAppStore.getState().setRegionalBasemapPolicy("block");
    useAppStore.getState().setOverviewMap({
      visible: true,
      basemapStyleUrl: "geolibre://regional-basemap/amap-street",
    });
    assert.equal(useAppStore.getState().overviewMap.basemapStyleUrl, undefined);

    // Programmatic/untrusted openOverviewMapPanel under prompt policy must NOT auto-grant consent.
    useAppStore.getState().setRegionalBasemapPolicy("prompt");
    openOverviewMapPanel({ basemapStyleUrl: "geolibre://regional-basemap/amap-street" });
    assert.equal(
      Object.hasOwn(
        useAppStore.getState().regionalBasemapAnswers,
        "geolibre://regional-basemap/amap-street",
      ),
      false,
    );

    // Declining a prompted regional overview basemap clears the override and marks dirty.
    useAppStore.setState({ isDirty: false });
    useAppStore
      .getState()
      .answerRegionalBasemapPrompt("geolibre://regional-basemap/amap-street", false);
    assert.equal(useAppStore.getState().overviewMap.basemapStyleUrl, undefined);
    assert.equal(useAppStore.getState().isDirty, true);
    assert.equal(
      useAppStore.getState().regionalBasemapAnswers["geolibre://regional-basemap/amap-street"],
      false,
    );
  });
});

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  applySecondaryPaneOverrides,
  clearHistory,
  hasSecondaryPaneOverrides,
  MAX_SMALL_MULTIPLES,
  normalizeQuickFilters,
  parseProject,
  projectFromStore,
  serializeProject,
  setHistoryCoalesceMs,
  undo,
  useAppStore,
  type LayerQuickFilter,
} from "../packages/core/src/index";
import { restoreLayerReferencesFromSnapshot } from "../apps/geolibre-desktop/src/lib/snapshot-layer-restore";

const store = () => useAppStore.getState();

const kindFilter = (value: string): LayerQuickFilter => ({
  id: `kind-${value}`,
  field: "kind",
  kind: "categorical",
  values: [value],
});

const kinds = (count: number) =>
  Array.from({ length: count }, (_, index) => kindFilter(`k${index}`));

const shownKinds = () =>
  store().secondaryMapViews.map((pane) => pane.layerFilters?.[layerId]?.[0].values?.[0]);

let layerId = "";

beforeEach(() => {
  setHistoryCoalesceMs(0);
  store().newProject({ name: "Small multiples" });
  layerId = store().addGeoJsonLayer("Parcels", { type: "FeatureCollection", features: [] });
  clearHistory();
});

describe("setSmallMultiples", () => {
  it("gives each filter a synchronized map beside the primary map", () => {
    store().setPrimaryMapLabel("Before");
    store().setSmallMultiples(layerId, kinds(3));

    assert.deepEqual(store().mapLayout, { rows: 2, cols: 2, syncView: true });
    assert.deepEqual(shownKinds(), ["k0", "k1", "k2"]);
    assert.deepEqual(store().secondaryMapViews[0].layerVisibility, {});
    assert.equal(store().layers[0].quickFilters, undefined, "the shared layer keeps every feature");
    assert.equal(store().primaryMapLabel, "");
    assert.equal(store().isDirty, true);
  });

  it("arranges the maps in a compact block along the longer side", () => {
    const grid = (total: number, portrait: boolean) => {
      store().setMapGrid(1, 1);
      store().setSmallMultiples(layerId, kinds(total - 1), portrait);
      const { rows, cols, emptyCells = 0 } = store().mapLayout;
      assert.equal(rows * cols - emptyCells, total);
      return `${rows}x${cols}`;
    };
    assert.deepEqual(
      [2, 3, 4, 5, 6, 7, 9, 10, 12, 13].map((total) => grid(total, false)),
      ["1x2", "1x3", "2x2", "2x3", "2x3", "3x3", "3x3", "3x4", "3x4", "4x4"],
    );
    assert.deepEqual(
      [3, 5, 7, 12].map((total) => grid(total, true)),
      ["3x1", "3x2", "3x3", "4x3"],
    );
  });

  it("stops at the number of maps a browser can keep alive", () => {
    store().setSmallMultiples(layerId, kinds(20));
    assert.equal(store().secondaryMapViews.length, MAX_SMALL_MULTIPLES - 1);
  });

  it("keeps the area a single map shows in view, whatever grid came before", () => {
    // How much of a square space's width and height one map shows.
    const extent = () => {
      const { mapLayout, mapView } = store();
      return [mapLayout.cols, mapLayout.rows].map((count) => 1 / count / 2 ** mapView.zoom);
    };
    store().setMapView({ zoom: 12 });
    const [single] = extent();
    for (const total of [4, 12, 2, 6, 3]) {
      store().setSmallMultiples(layerId, kinds(total - 1));
      assert.ok(Math.abs(Math.min(...extent()) / single - 1) < 1e-9, `${total} maps`);
      assert.equal(store().secondaryMapViews.at(-1)?.view.zoom, store().mapView.zoom);
    }
    store().setMapView({ zoom: 0.2 });
    store().setSmallMultiples(layerId, kinds(11));
    assert.equal(store().mapView.zoom, 0);
  });

  const waysBack: Record<string, () => void> = {
    "Single map": () => store().setMapGrid(1, 1),
    "closing one map after another": () => {
      for (const { id } of store().secondaryMapViews) store().removeSecondaryMapView(id);
    },
    "other grids": () => {
      for (const [rows, cols] of [
        [4, 4],
        [2, 1],
        [1, 1],
      ])
        store().setMapGrid(rows, cols);
    },
  };
  for (const [way, goBack] of Object.entries(waysBack)) {
    it(`zooms back in on the way to a single map: ${way}`, () => {
      store().setMapView({ zoom: 12 });
      for (const portrait of [false, true]) {
        store().setSmallMultiples(layerId, kinds(5), portrait);
        goBack();
        assert.equal(store().secondaryMapViews.length, 0);
        assert.ok(Math.abs(store().mapView.zoom - 12) < 1e-9, `${store().mapView.zoom}`);
      }
    });
  }

  it("zooms maps with cameras of their own as well, but no ordinary split view", () => {
    store().setSmallMultiples(layerId, kinds(3));
    const [{ id }] = store().secondaryMapViews;
    store().setSyncView(false);
    store().setSecondaryMapView(id, { zoom: 9 });
    store().setMapGrid(1, 2);
    assert.equal(store().secondaryMapViews[0].view.zoom, 9);
    store().setMapGrid(2, 4);
    assert.equal(store().secondaryMapViews[0].view.zoom, 8);

    store().setMapGrid(1, 1);
    store().setMapView({ zoom: 12 });
    store().setMapGrid(2, 2);
    store().removeSecondaryMapView(store().secondaryMapViews[0].id);
    assert.equal(store().mapView.zoom, 12);
  });

  it("keeps the maps that stay, with their engine, label and styling", () => {
    store().setSmallMultiples(layerId, kinds(2));
    const [first, second] = store().secondaryMapViews;
    store().setSecondaryViewKind(second.id, "cesium");
    store().setSecondaryMapLabel(second.id, "Kind one");
    store().setPrimaryMapLabel("Everything");

    store().setSmallMultiples(layerId, [kindFilter("k9"), { ...kindFilter("k1"), id: "other" }]);
    const panes = store().secondaryMapViews;
    assert.deepEqual(shownKinds(), ["k9", "k1"]);
    assert.notEqual(panes[0].id, first.id);
    assert.equal(panes[1].id, second.id);
    assert.equal(panes[1].viewKind, "cesium");
    assert.equal(panes[1].label, "Kind one");
    assert.equal(store().primaryMapLabel, "Everything");
  });

  it("zooms the maps that stay along with the grid, for when they stop moving together", () => {
    store().setMapView({ zoom: 12 });
    store().setSmallMultiples(layerId, kinds(3));
    const kept = store().secondaryMapViews[0];
    store().setSmallMultiples(layerId, kinds(12));
    assert.equal(store().secondaryMapViews[0].id, kept.id);
    assert.equal(store().secondaryMapViews[0].view.zoom, store().mapView.zoom);
    // The grid keeps its size here, so nothing changes.
    const panes = store().secondaryMapViews;
    store().setSmallMultiples(layerId, kinds(12));
    assert.deepEqual(store().secondaryMapViews, panes);
  });

  it("ignores an unknown layer and an empty list", () => {
    const before = store();
    before.setSmallMultiples("missing", kinds(2));
    before.setSmallMultiples(layerId, []);
    assert.equal(store().mapLayout, before.mapLayout);
    assert.equal(store().secondaryMapViews.length, 0);
  });
});

describe("pane filters", () => {
  it("narrow the layer on top of its own filters, also while the panes are locked", () => {
    store().updateLayer(layerId, { quickFilters: [{ ...kindFilter("k5"), id: "own" }] });
    store().setSmallMultiples(layerId, kinds(1));
    const [pane] = store().secondaryMapViews;
    for (const locked of [false, true]) {
      const [layer] = applySecondaryPaneOverrides(store().layers, pane, locked);
      assert.deepEqual(
        layer.quickFilters?.map((filter) => filter.id),
        ["own", "kind-k0"],
      );
    }
  });

  it("hand renderers the same objects until something changes", () => {
    store().setSmallMultiples(layerId, kinds(1));
    const [pane] = store().secondaryMapViews;
    const narrowed = () => applySecondaryPaneOverrides(store().layers, pane)[0];
    const first = narrowed();
    assert.equal(narrowed(), first);
    store().setLayerOpacity(layerId, 0.5);
    const restyled = narrowed();
    assert.equal(restyled.opacity, 0.5);
    assert.equal(restyled.quickFilters, first.quickFilters);
    store().updateLayer(layerId, { quickFilters: [{ ...kindFilter("k5"), id: "own" }] });
    assert.equal(narrowed().quickFilters?.length, 2);
  });

  it("survive a reset of the pane's visibility and styling, and clear on their own", () => {
    store().setSmallMultiples(layerId, kinds(2));
    const [{ id }] = store().secondaryMapViews;
    assert.equal(hasSecondaryPaneOverrides(store().secondaryMapViews[0]), false);
    store().setSecondaryLayerVisibility(id, layerId, false);
    store().setSecondaryLayerStyle(id, layerId, { opacity: 0.3 });
    store().mirrorPrimaryLayersToPane(id);
    store().mirrorPrimaryLayersToAllPanes();
    store().clearSecondaryLayerOverride(id, layerId);
    assert.deepEqual(shownKinds(), ["k0", "k1"]);

    store().clearSecondaryLayerFilters(id, layerId);
    assert.deepEqual(shownKinds(), [undefined, "k1"]);
    assert.equal("layerFilters" in store().secondaryMapViews[0], false);
    const before = store().secondaryMapViews;
    store().clearSecondaryLayerFilters(id, layerId);
    assert.equal(store().secondaryMapViews, before);
  });

  it("go with the layer, and come back when it is restored from history", () => {
    store().setSmallMultiples(layerId, kinds(2));
    const snapshot = parseProject(serializeProject(projectFromStore(store())));
    store().removeLayer(layerId);
    assert.ok(store().secondaryMapViews.every((pane) => pane.layerFilters === undefined));
    const restored = restoreLayerReferencesFromSnapshot(store(), snapshot, layerId);
    assert.deepEqual(
      restored.secondaryMapViews?.map((pane) => pane.layerFilters?.[layerId]?.[0].values?.[0]),
      ["k0", "k1"],
    );
  });

  it("go when undo takes the layer away", () => {
    layerId = store().addGeoJsonLayer("Permits", { type: "FeatureCollection", features: [] });
    store().setSmallMultiples(layerId, kinds(1));
    undo();
    assert.equal(store().secondaryMapViews[0].layerFilters, undefined);
  });
});

describe("saving small multiples", () => {
  const reopen = () => {
    const file = serializeProject(projectFromStore(store()));
    store().newProject();
    store().loadProject(parseProject(file));
    return JSON.parse(file) as { mapLayout: { emptyCells?: number } };
  };

  it("brings back the filters and the empty cells", () => {
    store().setSmallMultiples(layerId, kinds(4));
    assert.equal(reopen().mapLayout.emptyCells, 1);
    assert.deepEqual(shownKinds(), ["k0", "k1", "k2", "k3"]);
    assert.deepEqual(store().mapLayout, { rows: 2, cols: 3, syncView: true, emptyCells: 1 });
  });

  it("does not bring back a removed map as an unfiltered copy", () => {
    store().setSmallMultiples(layerId, kinds(5));
    store().removeSecondaryMapView(store().secondaryMapViews[1].id);
    store().setSyncLayers(true);
    store().setSyncLayers(false);
    reopen();
    assert.deepEqual(shownKinds(), ["k0", "k2", "k3", "k4"]);
  });

  it("fills every cell again when a grid is chosen", () => {
    store().setSmallMultiples(layerId, kinds(4));
    store().setMapGrid(2, 3);
    assert.equal(store().secondaryMapViews.length, 5);
    assert.equal(reopen().mapLayout.emptyCells, undefined);
  });

  it("keeps a map the file lists for a cell it calls empty", () => {
    store().setSmallMultiples(layerId, kinds(3));
    const project = JSON.parse(serializeProject(projectFromStore(store())));
    project.mapLayout.emptyCells = 1;
    store().loadProject(parseProject(JSON.stringify(project)));
    assert.deepEqual(shownKinds(), ["k0", "k1", "k2"]);
    assert.deepEqual(store().mapLayout, { rows: 2, cols: 2, syncView: true });
  });

  it("drops filters for layers the file does not hold, and values it cannot use", () => {
    const project = JSON.parse(serializeProject(projectFromStore(store())));
    const view = { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 };
    project.mapLayout = { rows: 1, cols: 3, syncView: true, emptyCells: 99 };
    project.secondaryMapViews = [
      { id: "a", view, layerFilters: { missing: [kindFilter("k0")], [layerId]: "nonsense" } },
      { id: "b", view, layerFilters: { [layerId]: [kindFilter("k1"), null, { field: "kind" }] } },
    ];
    store().loadProject(parseProject(JSON.stringify(project)));
    assert.deepEqual(shownKinds(), [undefined, "k1"]);
    assert.equal("layerFilters" in store().secondaryMapViews[0], false);
    assert.equal(store().secondaryMapViews[1].layerFilters?.[layerId].length, 1);
  });
});

describe("normalizeQuickFilters", () => {
  it("keeps valid controls as they are and drops what the compiler cannot read", () => {
    const valid: LayerQuickFilter[] = [
      { ...kindFilter("a"), includeBlank: true, enabled: false },
      { id: "r", field: "size", kind: "range", min: 1, max: 5 },
      {
        id: "d",
        field: "built",
        kind: "date",
        start: "2024-01-01",
        end: "2024-12-31",
        dateKind: "epochMs",
      },
      { id: "t", field: "name", kind: "text", text: "river", operator: "startsWith" },
    ];
    assert.deepEqual(normalizeQuickFilters(valid), valid);
    assert.deepEqual(
      normalizeQuickFilters([
        { ...kindFilter("a"), values: "a" },
        { ...kindFilter("a"), values: ["a", { b: 1 }] },
        { id: "r", field: "size", kind: "range", min: "low" },
        { id: "d", field: "built", kind: "date", start: 2024 },
        { id: "t", field: "name", kind: "text", text: 5 },
        { id: "x", field: "", kind: "range" },
        { id: "y", field: "kind", kind: "sql" },
        "kind",
        null,
      ]),
      [],
    );
    assert.deepEqual(normalizeQuickFilters({ 0: valid[0] }), []);
  });
});

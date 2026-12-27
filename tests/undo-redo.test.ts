import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  getHistoryCoalesceMs,
  getMaxHistoryFeatureCount,
  leadingDebounce,
  setHistoryCoalesceMs,
  setMaxHistoryFeatureCount,
  trimHistoryBySize,
} from "../packages/core/src/history";
import {
  clearHistory,
  redo,
  registerProjectRestoreHistory,
  runQuietly,
  setHistoryDelegate,
  subscribeHistoryStep,
  undo,
  useAppStore,
  withoutHistory,
} from "../packages/core/src/store";
import { createEmptyProject } from "../packages/core/src/project";
import type { GeoLibreLayer } from "../packages/core/src/types";
import { geojsonLayer } from "./helpers/layer-fixtures";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("leadingDebounce", () => {
  it("passes every call through when the wait is <= 0", () => {
    const calls: number[] = [];
    const fn = leadingDebounce(
      (n: number) => calls.push(n),
      () => 0,
    );
    fn(1);
    fn(2);
    fn(3);
    assert.deepEqual(calls, [1, 2, 3]);
  });

  it("fires on the leading edge and suppresses the rest of a burst", async () => {
    const calls: number[] = [];
    const fn = leadingDebounce(
      (n: number) => calls.push(n),
      () => 20,
    );
    fn(1); // leading edge -> fires
    fn(2); // within window -> suppressed
    fn(3); // within window -> suppressed
    assert.deepEqual(calls, [1]);
    // Wait well past the 20 ms window so the timer has cleared even on a loaded
    // CI runner (wide margin avoids flakiness from late setTimeout firing).
    await sleep(150); // quiet period elapses
    fn(4); // new burst -> fires
    assert.deepEqual(calls, [1, 4]);
  });

  it("cancel() resets the window so the next call fires immediately", () => {
    const calls: number[] = [];
    const fn = leadingDebounce(
      (n: number) => calls.push(n),
      () => 1000,
    );
    fn(1); // leading edge -> fires
    fn(2); // within window -> suppressed
    assert.deepEqual(calls, [1]);
    fn.cancel(); // clear the active window
    fn(3); // window reset -> fires again
    assert.deepEqual(calls, [1, 3]);
  });
});

describe("history coalesce config", () => {
  it("round-trips the coalesce window", () => {
    const original = getHistoryCoalesceMs();
    setHistoryCoalesceMs(0);
    assert.equal(getHistoryCoalesceMs(), 0);
    setHistoryCoalesceMs(250);
    assert.equal(getHistoryCoalesceMs(), 250);
    setHistoryCoalesceMs(original);
  });
});

/** A snapshot with one layer whose geojson holds `n` placeholder features. */
function snapshot(features: number, geojson?: { features: unknown[] }) {
  const gj = geojson ?? { features: Array.from({ length: features }) };
  return { layers: [{ geojson: gj }] };
}

describe("trimHistoryBySize", () => {
  it("returns the input unchanged when under the budget", () => {
    const past = [snapshot(10), snapshot(10), snapshot(10)];
    assert.equal(trimHistoryBySize(past, 1000), past);
  });

  it("does not trim a zero- or one-entry history", () => {
    assert.deepEqual(trimHistoryBySize([], 0), []);
    const one = [snapshot(10_000)];
    assert.equal(trimHistoryBySize(one, 1), one);
  });

  it("drops the oldest snapshots once the budget is exceeded", () => {
    // Each snapshot carries 100 distinct features; budget 250 keeps the newest 2.
    const past = [snapshot(100), snapshot(100), snapshot(100), snapshot(100)];
    const trimmed = trimHistoryBySize(past, 250);
    assert.deepEqual(trimmed, [past[2], past[3]]);
  });

  it("always keeps the newest snapshot even if it alone exceeds the budget", () => {
    const past = [snapshot(100), snapshot(5000)];
    const trimmed = trimHistoryBySize(past, 250);
    assert.deepEqual(trimmed, [past[1]]);
  });

  it("counts feature sets shared by reference only once", () => {
    // An unchanged layer keeps the same geojson reference across snapshots, so a
    // long history of shared payloads stays cheap and is never trimmed.
    const shared = { features: Array.from({ length: 1000 }) };
    const past = Array.from({ length: 50 }, () => snapshot(0, shared));
    assert.equal(trimHistoryBySize(past, 1500), past);
  });
});

const emptyFC = { type: "FeatureCollection" as const, features: [] };

function bigFC(n: number) {
  return {
    type: "FeatureCollection" as const,
    features: Array.from({ length: n }, (_, i) => ({
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [i, i] },
      properties: { i },
    })),
  };
}

function pastLen(): number {
  return useAppStore.temporal.getState().pastStates.length;
}

describe("store history tracking", () => {
  beforeEach(() => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "reset" });
    useAppStore.temporal.getState().clear();
  });

  it("records tracked changes and ignores transient changes", () => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "T" });
    assert.equal(pastLen(), 0);

    // Tracked change: adding a layer.
    useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    assert.equal(pastLen(), 1);

    // Tracked change: basemap opacity.
    useAppStore.getState().setBasemapOpacity(0.5);
    assert.equal(pastLen(), 2);

    // Transient changes must NOT create history entries.
    const before = pastLen();
    const id = useAppStore.getState().layers[0].id;
    useAppStore.getState().selectLayer(id);
    useAppStore.getState().setAttributeTableOpen(true);
    useAppStore.getState().setMapView({ zoom: 7 });
    useAppStore.getState().setPointerCoords([1, 2]);
    useAppStore.getState().setAttributeFilter("abc");
    assert.equal(pastLen(), before);
  });
});

describe("project restore history", () => {
  beforeEach(() => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "reset" });
  });

  it("undoes and redoes a whole-project snapshot restore", () => {
    const before = createEmptyProject("Before restore");
    const after = createEmptyProject("Restored snapshot");
    useAppStore.getState().loadProject(after, null, { rememberRecent: false, presenting: false });
    registerProjectRestoreHistory(
      before,
      "/tmp/before.geolibre.json",
      after,
      "/tmp/before.geolibre.json",
    );

    undo();
    assert.equal(useAppStore.getState().projectName, "Before restore");
    assert.equal(useAppStore.getState().projectPath, "/tmp/before.geolibre.json");
    assert.equal(useAppStore.getState().isDirty, true);

    redo();
    assert.equal(useAppStore.getState().projectName, "Restored snapshot");
    assert.equal(useAppStore.getState().projectPath, "/tmp/before.geolibre.json");
    assert.equal(useAppStore.getState().isDirty, true);
  });

  it("invalidates restore redo when a normal edit follows undo", () => {
    const before = createEmptyProject("Before restore");
    const after = createEmptyProject("Restored snapshot");
    useAppStore.getState().loadProject(after, null, { rememberRecent: false, presenting: false });
    registerProjectRestoreHistory(before, null, after);

    undo();
    useAppStore.getState().setBasemapOpacity(0.5);
    redo();

    assert.equal(useAppStore.getState().projectName, "Before restore");
    assert.equal(useAppStore.getState().basemapOpacity, 0.5);
  });
});

describe("history size budget (issue #341)", () => {
  beforeEach(() => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "reset" });
    useAppStore.temporal.getState().clear();
  });

  it("caps retained snapshots by feature payload for a large layer", () => {
    const original = getMaxHistoryFeatureCount();
    setMaxHistoryFeatureCount(250); // budget fits ~2 snapshots of a 100-feature layer
    try {
      const id = useAppStore.getState().addGeoJsonLayer("big", bigFC(100));
      // Each edit replaces the layer's geojson with a fresh 100-feature set, so
      // every edit would otherwise retain another full copy in history.
      for (let i = 0; i < 10; i++) {
        useAppStore.getState().updateLayer(id, { geojson: bigFC(100) });
      }
      // Without the budget this would be 11 snapshots (add + 10 edits); the
      // budget (250) keeps exactly the newest 2 of the 100-feature snapshots.
      assert.equal(pastLen(), 2, `got ${pastLen()} snapshots`);
      // The most recent edit is still undoable: undo swaps in the prior payload.
      const latestGeojson = useAppStore.getState().layers[0].geojson;
      undo();
      const revertedGeojson = useAppStore.getState().layers[0].geojson;
      assert.notStrictEqual(revertedGeojson, latestGeojson);
      assert.equal(revertedGeojson?.features.length, 100);
    } finally {
      setMaxHistoryFeatureCount(original);
    }
  });

  it("keeps full history depth for small layers under the budget", () => {
    const original = getMaxHistoryFeatureCount();
    setMaxHistoryFeatureCount(500_000);
    try {
      const id = useAppStore.getState().addGeoJsonLayer("small", bigFC(1));
      for (let i = 0; i < 10; i++) {
        useAppStore.getState().updateLayer(id, { geojson: bigFC(1) });
      }
      assert.equal(pastLen(), 11); // add + 10 edits, nothing trimmed
    } finally {
      setMaxHistoryFeatureCount(original);
    }
  });

  it("round-trips the feature-count budget", () => {
    const original = getMaxHistoryFeatureCount();
    setMaxHistoryFeatureCount(1234);
    assert.equal(getMaxHistoryFeatureCount(), 1234);
    setMaxHistoryFeatureCount(original);
  });

  it("rejects non-finite or negative budgets", () => {
    const original = getMaxHistoryFeatureCount();
    assert.throws(() => setMaxHistoryFeatureCount(Number.NaN), RangeError);
    assert.throws(() => setMaxHistoryFeatureCount(-1), RangeError);
    assert.throws(() => setMaxHistoryFeatureCount(Infinity), RangeError);
    assert.throws(() => trimHistoryBySize([], Number.NaN), RangeError);
    assert.equal(getMaxHistoryFeatureCount(), original); // unchanged by failed sets
  });
});

function futureLen(): number {
  return useAppStore.temporal.getState().futureStates.length;
}

describe("undo/redo behavior", () => {
  beforeEach(() => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "reset" });
  });

  it("restores a removed layer with its style and stack position", () => {
    const a = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    useAppStore.getState().addGeoJsonLayer("B", emptyFC);
    useAppStore.getState().setLayerStyle(a, { fillColor: "#abcdef" });
    useAppStore.getState().removeLayer(a);
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === a),
      undefined,
    );

    undo(); // reverts the remove
    const restored = useAppStore.getState().layers;
    assert.equal(restored[0].id, a); // original index 0
    assert.equal(restored[0].style.fillColor, "#abcdef"); // style preserved

    redo(); // re-removes it
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === a),
      undefined,
    );
  });

  it("undoes and redoes a style edit", () => {
    const a = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    useAppStore.getState().setLayerStyle(a, { fillColor: "#abcdef" });

    undo();
    assert.equal(useAppStore.getState().layers[0].style.fillColor, "#3b82f6");
    redo();
    assert.equal(useAppStore.getState().layers[0].style.fillColor, "#abcdef");
  });

  it("undoes a reorder", () => {
    const a = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    const b = useAppStore.getState().addGeoJsonLayer("B", emptyFC);
    useAppStore.getState().moveLayer(a, 1); // [B, A]
    assert.deepEqual(
      useAppStore.getState().layers.map((l) => l.id),
      [b, a],
    );
    undo();
    assert.deepEqual(
      useAppStore.getState().layers.map((l) => l.id),
      [a, b],
    );
  });

  it("undoes a basemap change", () => {
    useAppStore.getState().setBasemapOpacity(0.4);
    assert.equal(useAppStore.getState().basemapOpacity, 0.4);
    undo();
    assert.equal(useAppStore.getState().basemapOpacity, 1);
  });

  it("marks the project dirty on undo and redo", () => {
    useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    useAppStore.getState().markSaved();
    assert.equal(useAppStore.getState().isDirty, false);
    undo();
    assert.equal(useAppStore.getState().isDirty, true);
    useAppStore.getState().markSaved();
    redo();
    assert.equal(useAppStore.getState().isDirty, true);
  });

  it("clears history when a new project is created", () => {
    useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    assert.ok(pastLen() > 0);
    useAppStore.getState().newProject({ name: "U" });
    assert.equal(pastLen(), 0);
    assert.equal(futureLen(), 0);
  });

  it("clearHistory empties both stacks", () => {
    useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    assert.ok(pastLen() > 0);
    clearHistory();
    assert.equal(pastLen(), 0);
    assert.equal(futureLen(), 0);
  });

  it("clears the redo stack when a new action follows an undo", () => {
    useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    useAppStore.getState().addGeoJsonLayer("B", emptyFC);
    undo(); // removes B -> futureStates has 1
    assert.equal(futureLen(), 1);
    useAppStore.getState().addGeoJsonLayer("C", emptyFC); // new branch
    assert.equal(futureLen(), 0); // redo stack discarded
  });

  it("undo/redo are no-ops on an empty stack and leave isDirty unchanged", () => {
    useAppStore.getState().markSaved();
    assert.equal(pastLen(), 0);
    undo(); // nothing to undo
    assert.equal(useAppStore.getState().isDirty, false);
    redo(); // nothing to redo
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("drops a selectedLayerId that no longer exists after undo", () => {
    const a = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    assert.equal(useAppStore.getState().selectedLayerId, a); // add selects it
    undo(); // removes A; selection would otherwise dangle
    assert.equal(useAppStore.getState().selectedLayerId, null);
  });

  it("brings back a removed layer's widgets and legend entries on undo", () => {
    const a = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    useAppStore.getState().addWidget({ id: "w1", layerId: a, type: "histogram", field: "v" });
    useAppStore
      .getState()
      .setLegend({ ...useAppStore.getState().legend, overrides: { [a]: { label: "Alpha" } } });
    useAppStore.getState().removeLayer(a);
    assert.equal(useAppStore.getState().widgets.length, 0);
    assert.deepEqual(useAppStore.getState().legend.overrides, {});

    undo();
    assert.deepEqual(
      useAppStore.getState().widgets.map((w) => w.id),
      ["w1"],
    );
    assert.deepEqual(useAppStore.getState().legend.overrides, { [a]: { label: "Alpha" } });
  });

  it("records a legend edit as its own undo step", () => {
    useAppStore.getState().setLegend({ ...useAppStore.getState().legend, title: "Before" });
    useAppStore.getState().setLegend({ ...useAppStore.getState().legend, title: "After" });
    undo();
    assert.equal(useAppStore.getState().legend.title, "Before");
  });

  it("scrubs pane visibility and Print Layout blocks left pointing at a layer undo removed", () => {
    useAppStore.getState().setMapGrid(1, 2);
    const a = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    // Untracked sections that reference A, as a snapshot layer restore leaves them.
    useAppStore.setState((s) => ({
      secondaryMapViews: s.secondaryMapViews.map((pane) => ({
        ...pane,
        layerVisibility: { [a]: false },
      })),
      printLayout: { ...s.printLayout, tableLayerId: a, showDataTable: true },
    }));
    undo(); // removes A
    assert.deepEqual(useAppStore.getState().secondaryMapViews[0].layerVisibility, {});
    assert.equal(useAppStore.getState().printLayout.tableLayerId, "");
    assert.equal(useAppStore.getState().printLayout.showDataTable, false);
  });

  it("resets the coalesce window when history is cleared mid-burst", () => {
    setHistoryCoalesceMs(50); // non-zero so a burst window is active
    useAppStore.getState().addGeoJsonLayer("A", emptyFC); // opens the window
    assert.equal(pastLen(), 1);
    clearHistory(); // must cancel the active window
    useAppStore.getState().addGeoJsonLayer("B", emptyFC); // would be suppressed
    assert.equal(pastLen(), 1); // records despite being within the window
    setHistoryCoalesceMs(0);
  });

  it("cancels an in-flight coalesce window on undo so the next edit records", () => {
    setHistoryCoalesceMs(50); // non-zero so a burst window is active
    useAppStore.getState().addGeoJsonLayer("A", emptyFC); // opens the window
    assert.equal(pastLen(), 1);
    undo(); // must cancel the active window while stepping back
    assert.equal(pastLen(), 0);
    useAppStore.getState().addGeoJsonLayer("B", emptyFC); // would be suppressed
    assert.equal(pastLen(), 1); // records despite being within the window
    setHistoryCoalesceMs(0);
  });

  it("clears history when a project is loaded", () => {
    useAppStore.getState().addGeoJsonLayer("A", emptyFC);
    assert.ok(pastLen() > 0);
    useAppStore.getState().loadProject(createEmptyProject("loaded"));
    assert.equal(pastLen(), 0);
    assert.equal(futureLen(), 0);
  });

  it("tracks nesting depth in withoutHistory and cancels active coalesce bursts on outermost entry", () => {
    setHistoryCoalesceMs(50);
    try {
      const id = useAppStore.getState().addGeoJsonLayer("A", emptyFC);
      assert.equal(pastLen(), 1);
      withoutHistory(() => {
        withoutHistory(() => {
          useAppStore.getState().setLayerOpacity(id, 0.7);
        });
        // Inner withoutHistory must not prematurely resume recording.
        useAppStore.getState().setLayerOpacity(id, 0.5);
      });
      assert.equal(pastLen(), 1);
      // Outermost withoutHistory cancelled the prior coalesce window so the
      // next user edit records its own step instead of rolling back the
      // unrecorded change on undo.
      useAppStore.getState().setLayerOpacity(id, 0.4);
      assert.equal(pastLen(), 2);
      undo();
      assert.equal(useAppStore.getState().layers[0].opacity, 0.5);
    } finally {
      setHistoryCoalesceMs(0);
    }
  });

  it("prunes dangling selectedFeatureIds on a surviving layer after undo", () => {
    const id = useAppStore.getState().addGeoJsonLayer("Pts", {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "f1",
          properties: {},
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    });
    useAppStore.getState().updateLayer(id, {
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "f1",
            properties: {},
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            id: "f2",
            properties: {},
            geometry: { type: "Point", coordinates: [1, 1] },
          },
        ],
      },
    });
    useAppStore.getState().selectFeatures(["f1", "f2"], "f2");
    undo();
    assert.deepEqual(useAppStore.getState().selectedFeatureIds, ["f1"]);
    assert.equal(useAppStore.getState().selectedFeatureId, "f1");
  });
});

describe("subscribeHistoryStep", () => {
  const cities = (...ids: string[]) => ({
    type: "FeatureCollection" as const,
    features: ids.map((id) => ({
      type: "Feature" as const,
      id,
      properties: {},
      geometry: { type: "Point" as const, coordinates: [0, 0] },
    })),
  });
  const layer = () => useAppStore.getState().layers[0];
  let id: string;
  let unsubscribe = () => {};

  beforeEach(() => {
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "reset" });
    id = useAppStore.getState().addGeoJsonLayer("Cities", cities("west"));
  });
  afterEach(() => unsubscribe());

  it("tells of each undo and redo, with the layers from before it", () => {
    const steps: [number, number][] = [];
    unsubscribe = subscribeHistoryStep(([before]) => steps.push([before.opacity, layer().opacity]));
    useAppStore.getState().setLayerOpacity(id, 0.5);
    undo();
    redo();
    assert.deepEqual(steps, [
      [0.5, 1],
      [1, 0.5],
    ]);
    unsubscribe();
    undo();
    assert.equal(steps.length, 2);
  });

  it("lets the listener put features back that loaded since the step", () => {
    unsubscribe = subscribeHistoryStep(([before]) =>
      runQuietly(() => useAppStore.getState().updateLayer(id, { geojson: before.geojson })),
    );
    useAppStore.getState().setLayerOpacity(id, 0.8);
    useAppStore.getState().setLayerOpacity(id, 0.5);
    runQuietly(() => useAppStore.getState().updateLayer(id, { geojson: cities("east") }));
    useAppStore.getState().selectFeatures(["east"], "east");
    const opacities = [undo, undo, redo, redo].map((step) => {
      step();
      assert.deepEqual(layer().geojson, cities("east"));
      assert.deepEqual(useAppStore.getState().selectedFeatureIds, ["east"]);
      return layer().opacity;
    });
    assert.deepEqual(opacities, [0.8, 1, 0.8, 0.5]);
    assert.equal(useAppStore.getState().isDirty, true, "the step itself is a change");
  });

  it("finishes the step, and tells the others, if a listener fails", (t) => {
    const logged = t.mock.method(console, "error", () => {});
    let told = 0;
    const others = [
      subscribeHistoryStep(() => {
        throw new Error("listener failed");
      }),
      subscribeHistoryStep(() => (told += 1)),
    ];
    unsubscribe = () => others.forEach((stop) => stop());
    useAppStore.getState().selectLayer(id);
    useAppStore.setState({ isDirty: false });
    undo();
    assert.equal(useAppStore.getState().layers.length, 0);
    assert.equal(useAppStore.getState().selectedLayerId, null);
    assert.equal(useAppStore.getState().isDirty, true);
    assert.equal(told, 1);
    assert.equal(logged.mock.callCount(), 1);
  });

  it("says nothing if there is no step, or if it is not the store's own", () => {
    let told = 0;
    unsubscribe = subscribeHistoryStep(() => (told += 1));
    redo();
    clearHistory();
    undo();
    const always = () => true;
    setHistoryDelegate({ undo() {}, redo() {}, canUndo: always, canRedo: always });
    try {
      undo();
      redo();
    } finally {
      setHistoryDelegate(null);
    }
    assert.equal(told, 0);
  });
});

describe("features that load in after an edit", () => {
  /** A layer opened by URL whose features are still on their way. */
  const waitingLayer = (patch: Partial<GeoLibreLayer> = {}) =>
    geojsonLayer({
      id: "late",
      name: "Late",
      source: { type: "geojson", data: "https://data.example/late.geojson" },
      geojson: undefined,
      ...patch,
    });
  const otherLayer = geojsonLayer({ id: "other", name: "Other" });
  const table = (...rows: Record<string, unknown>[]) => ({
    type: "FeatureCollection" as const,
    features: rows.map((properties, i) => ({
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [i, i] },
      properties,
    })),
  });
  const open = (...layers: GeoLibreLayer[]) =>
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers }, null);
  const get = (id: string) => {
    const layer = useAppStore.getState().layers.find((candidate) => candidate.id === id);
    assert.ok(layer, `no layer ${id}`);
    return layer;
  };
  const rows = (id: string) => get(id).geojson?.features.map((feature) => feature.properties);
  /** Load a layer's features the way the loaders do: in the background. */
  const arrive = (id: string, geojson: ReturnType<typeof table>) =>
    withoutHistory(() => {
      const metadata = { ...get(id).metadata, featureCount: geojson.features.length };
      useAppStore.getState().updateLayer(id, { geojson, metadata });
    });

  beforeEach(() => setHistoryCoalesceMs(0));

  it("stay when the edit is undone and redone", () => {
    open(waitingLayer(), otherLayer);
    useAppStore.getState().setLayerVisibility("other", false);
    arrive("late", table({ name: "a" }, { name: "b" }));
    const late = get("late");
    assert.deepEqual(rows("late"), [{ name: "a" }, { name: "b" }]);
    assert.equal(late.metadata.featureCount, 2);

    // The very same layer object, so the map has nothing to update for it.
    undo();
    assert.equal(get("other").visible, true);
    assert.equal(get("late"), late);

    redo();
    assert.equal(get("other").visible, false);
    assert.equal(get("late"), late);
  });

  it("stay when the undone edits are to their own layer", () => {
    open(waitingLayer({ metadata: { group: "opened" } }));
    const { updateLayer, setLayerOpacity } = useAppStore.getState();
    setLayerOpacity("late", 0.5);
    updateLayer("late", { metadata: { ...get("late").metadata, group: "edited" } });
    const loaded = table({ name: "a" });
    arrive("late", loaded);

    undo();
    assert.deepEqual(get("late").metadata, { group: "opened", featureCount: 1 });
    assert.equal(get("late").opacity, 0.5);
    assert.equal(get("late").geojson, loaded);

    undo();
    assert.equal(get("late").opacity, 1);
    assert.equal(get("late").geojson, loaded);
    assert.equal(get("late").metadata.featureCount, 1);
  });

  it("do not bring back an undone edit to a field that the load changed too", () => {
    // As when a layer is restyled just before the vector control hands it over.
    const styled = (fillColor: string) => ({ vectorState: { style: { fillColor } } });
    open(waitingLayer({ metadata: styled("#ff0000") }));
    const { updateLayer } = useAppStore.getState();
    updateLayer("late", { metadata: styled("#0000ff") });
    const geojson = table({ name: "a" });
    withoutHistory(() => updateLayer("late", { geojson, metadata: styled("#0000ff") }));

    undo();
    assert.deepEqual(get("late").metadata, styled("#ff0000"));
    assert.equal(get("late").geojson, geojson);
  });

  it("reach a step that holds equal values in other objects", () => {
    open(waitingLayer({ metadata: { bounds: [0, 0, 0, 0] } }));
    const { updateLayer } = useAppStore.getState();
    // As the map controls do, which write a layer anew when anything on it changes.
    const source = { ...get("late").source };
    updateLayer("late", { opacity: 0.5, source, metadata: { bounds: [0, 0, 0, 0] } });
    const geojson = table({ name: "a" });
    withoutHistory(() => updateLayer("late", { geojson, metadata: { bounds: [0, 0, 1, 1] } }));

    undo();
    assert.equal(get("late").opacity, 1);
    assert.equal(get("late").geojson, geojson);
    assert.deepEqual(get("late").metadata, { bounds: [0, 0, 1, 1] });
  });

  it("reach the steps that were undone before they arrived", () => {
    open(waitingLayer(), otherLayer);
    useAppStore.getState().setLayerVisibility("other", false);
    undo();
    const loaded = table({ name: "a" });
    arrive("late", loaded);

    redo();
    assert.equal(get("other").visible, false);
    assert.equal(get("late").geojson, loaded);
  });

  it("do not reach a step that holds another source, or no such layer", () => {
    open(otherLayer);
    useAppStore.getState().addLayer(waitingLayer());
    useAppStore.getState().updateLayer("late", {
      source: { type: "geojson", data: "https://data.example/moved.geojson" },
    });
    arrive("late", table({ name: "moved" }));

    undo();
    assert.equal(get("late").source.data, "https://data.example/late.geojson");
    assert.equal(get("late").geojson, undefined);
    undo();
    assert.deepEqual(
      useAppStore.getState().layers.map((layer) => layer.id),
      ["other"],
    );
  });

  it("do not replace the features a step has of its own", () => {
    open(waitingLayer());
    const { updateLayer } = useAppStore.getState();
    // Refreshed by hand while the first download was still running.
    const refreshed = table({ n: 1 }, { n: 2 }, { n: 3 });
    updateLayer("late", { geojson: refreshed });
    const [first, ...rest] = refreshed.features;
    const edited = { ...refreshed, features: [{ ...first, properties: { n: 9 } }, ...rest] };
    updateLayer("late", { geojson: edited });
    undo();
    undo();
    const loaded = table({ n: 0 });
    arrive("late", loaded);

    redo();
    assert.deepEqual(rows("late"), [{ n: 1 }, { n: 2 }, { n: 3 }]);
    assert.deepEqual(get("late").metadata, {});
    redo();
    assert.deepEqual(rows("late"), [{ n: 9 }, { n: 2 }, { n: 3 }]);
    undo();
    undo();
    assert.equal(get("late").geojson, loaded);
  });

  it("cost no undo steps, however many they are", () => {
    const budget = getMaxHistoryFeatureCount();
    setMaxHistoryFeatureCount(3);
    try {
      open(waitingLayer(), otherLayer);
      for (const opacity of [0.8, 0.6, 0.4]) {
        useAppStore.getState().setLayerOpacity("other", opacity);
      }
      const loaded = bigFC(10);
      arrive("late", loaded);
      assert.equal(pastLen(), 3);
      for (const opacity of [0.6, 0.8, 1]) {
        undo();
        assert.equal(get("other").opacity, opacity);
        assert.equal(get("late").geojson, loaded);
      }
    } finally {
      setMaxHistoryFeatureCount(budget);
    }
  });

  it("leave the history alone when a background change brings none", () => {
    open(waitingLayer(), otherLayer);
    useAppStore.getState().setLayerVisibility("other", false);
    const { pastStates, futureStates } = useAppStore.temporal.getState();
    withoutHistory(() =>
      useAppStore.getState().updateLayer("late", { metadata: { error: "offline" } }),
    );
    assert.equal(useAppStore.temporal.getState().pastStates, pastStates);
    assert.equal(useAppStore.temporal.getState().futureStates, futureStates);
  });

  it("leave the history alone when no snapshot needs the arriving features", () => {
    open(otherLayer);
    useAppStore.getState().setLayerVisibility("other", false);
    useAppStore.getState().addLayer(waitingLayer());
    const { pastStates, futureStates } = useAppStore.temporal.getState();
    assert.equal(pastStates.length, 2);
    arrive("late", table({ name: "a" }));
    assert.equal(useAppStore.temporal.getState().pastStates, pastStates);
    assert.equal(useAppStore.temporal.getState().futureStates, futureStates);
  });

  it("fill multiple layers arriving in one withoutHistory call in a single pass", () => {
    open(
      waitingLayer({ id: "late-1", source: { type: "geojson", data: "https://data.example/1" } }),
      waitingLayer({ id: "late-2", source: { type: "geojson", data: "https://data.example/2" } }),
      otherLayer,
    );
    useAppStore.getState().setLayerVisibility("other", false);
    const first = table({ name: "one" });
    const second = table({ name: "two" });
    let stackRewrites = 0;
    const unsub = useAppStore.temporal.subscribe((state, prev) => {
      if (state.pastStates !== prev.pastStates || state.futureStates !== prev.futureStates) {
        stackRewrites += 1;
      }
    });
    try {
      withoutHistory(() => {
        useAppStore.getState().updateLayer("late-1", { geojson: first });
        useAppStore.getState().updateLayer("late-2", { geojson: second });
      });
    } finally {
      unsub();
    }
    assert.equal(stackRewrites, 1);
    undo();
    assert.equal(get("late-1").geojson, first);
    assert.equal(get("late-2").geojson, second);
  });

  describe("with joins", () => {
    const joinTo = (joinLayerId: string) => [
      { id: "j", joinLayerId, joinField: "code", targetField: "code" },
    ];
    const setPop = (index: number, pop: number) => {
      const geojson = get("table").geojson;
      assert.ok(geojson);
      const features = geojson.features.map((feature, i) =>
        i === index ? { ...feature, properties: { ...feature.properties, pop } } : feature,
      );
      useAppStore.getState().updateLayer("table", { geojson: { ...geojson, features } });
    };
    const codes = table({ code: "a", pop: 1 }, { code: "b", pop: 2 }, { code: "c", pop: 3 });

    it("keep their joined and virtual columns", () => {
      open(
        waitingLayer({
          joins: joinTo("table"),
          virtualFields: [{ id: "v", name: "double", expression: '["*", ["get", "pop"], 2]' }],
        }),
        geojsonLayer({ id: "table", geojson: codes }),
      );
      useAppStore.getState().setLayerVisibility("table", false);
      arrive("late", table({ code: "a" }));
      const derived = get("late").geojson;
      assert.deepEqual(rows("late"), [{ code: "a", pop: 1, double: 2 }]);

      undo();
      // The same collection, so the map has nothing to load again.
      assert.equal(get("late").geojson, derived);
      assert.deepEqual(get("late").joins?.[0].addedFields, ["pop"]);
    });

    it("show the join table as it was at each step", () => {
      open(waitingLayer({ joins: joinTo("table") }), geojsonLayer({ id: "table", geojson: codes }));
      setPop(0, 10);
      setPop(0, 100);
      arrive("late", table({ code: "a" }, { code: "c" }));
      assert.deepEqual(rows("late"), [
        { code: "a", pop: 100 },
        { code: "c", pop: 3 },
      ]);
      // Both steps hold one copy, so more steps take no more memory.
      const copies = useAppStore.temporal
        .getState()
        .pastStates.map(({ layers }) => layers?.find(({ id }) => id === "late")?.geojson);
      assert.ok(copies[0]);
      assert.equal(copies[1], copies[0]);

      for (const pop of [10, 1]) {
        undo();
        assert.equal(rows("table")?.[0]?.pop, pop);
        assert.deepEqual(rows("late"), [
          { code: "a", pop },
          { code: "c", pop: 3 },
        ]);
      }
      redo();
      assert.equal(rows("table")?.[0]?.pop, 10);
      assert.equal(rows("late")?.[0]?.pop, 10);
    });

    it("get the joins and virtual fields that each step defines", () => {
      open(waitingLayer(), geojsonLayer({ id: "table", geojson: codes }));
      const { setLayerJoins, setLayerVirtualFields } = useAppStore.getState();
      const field = (expression: string) => [{ id: "v", name: "v", expression }];
      setLayerVirtualFields("late", field('["upcase", ["get", "code"]]'));
      setLayerVirtualFields("late", field('["length", ["get", "code"]]'));
      setLayerJoins("late", joinTo("table"));
      arrive("late", table({ code: "a" }));

      assert.deepEqual(rows("late"), [{ code: "a", pop: 1, v: 1 }]);
      for (const row of [{ code: "a", v: 1 }, { code: "a", v: "A" }, { code: "a" }]) {
        undo();
        assert.deepEqual(rows("late"), [row]);
      }
    });

    it("are joined in whichever order two joined layers load", () => {
      for (const order of [
        ["late", "table"],
        ["table", "late"],
      ]) {
        open(
          waitingLayer({ joins: joinTo("table") }),
          waitingLayer({ id: "table", source: { type: "geojson", url: "/table.geojson" } }),
          otherLayer,
        );
        useAppStore.getState().setLayerVisibility("other", false);
        for (const id of order) arrive(id, id === "table" ? codes : table({ code: "b" }));
        assert.deepEqual(rows("late"), [{ code: "b", pop: 2 }]);
        undo();
        assert.equal(get("other").visible, true);
        assert.deepEqual(rows("late"), [{ code: "b", pop: 2 }], order.join(", then "));
      }
    });

    it("leave joined columns that are complete as they are", () => {
      open(
        geojsonLayer({ id: "table", geojson: codes }),
        geojsonLayer({ id: "shapes", geojson: table({ code: "a" }), joins: joinTo("table") }),
        geojsonLayer({
          id: "off",
          geojson: table({ code: "a" }),
          joins: [{ ...joinTo("table")[0], enabled: false }],
        }),
        // Only a project edited by hand can hold a layer that joins itself.
        geojsonLayer({ id: "self", geojson: table({ code: "a" }), joins: joinTo("self") }),
        geojsonLayer({ id: "early", geojson: table({ code: "a" }), joins: joinTo("late") }),
        waitingLayer({ joins: joinTo("table") }),
      );
      useAppStore.getState().setLayerVisibility("table", false);
      const before = ["shapes", "off", "self", "early", "late"].map((id) => get(id));
      undo();
      assert.deepEqual(rows("shapes"), [{ code: "a", pop: 1 }]);
      for (const layer of before) assert.equal(get(layer.id), layer, layer.id);
    });

    it("stay joined to the layers that use them", () => {
      open(
        geojsonLayer({
          id: "shapes",
          geojson: table({ code: "a", name: "A" }, { code: "b", name: "B" }),
          joins: joinTo("late"),
        }),
        waitingLayer(),
      );
      const rename = (name: string) => {
        const geojson = get("shapes").geojson;
        assert.ok(geojson);
        const [first, ...rest] = geojson.features;
        const renamed = { ...first, properties: { ...first.properties, name } };
        useAppStore
          .getState()
          .updateLayer("shapes", { geojson: { ...geojson, features: [renamed, ...rest] } });
      };
      rename("A1");
      rename("A2");
      arrive("late", codes);

      for (const name of ["A1", "A"]) {
        undo();
        assert.deepEqual(rows("shapes"), [
          { code: "a", name, pop: 1 },
          { code: "b", name: "B", pop: 2 },
        ]);
      }
      for (const name of ["A1", "A2"]) {
        redo();
        assert.deepEqual(rows("shapes"), [
          { code: "a", name, pop: 1 },
          { code: "b", name: "B", pop: 2 },
        ]);
      }
    });
  });
});

describe("trimHistoryBySize with inline image payloads", () => {
  /** A snapshot holding one image layer whose source is a data URL of `bytes`. */
  function imageSnapshot(bytes: number, seed = "a") {
    return { layers: [{ source: { url: `data:image/png;base64,${seed.repeat(bytes)}` } }] };
  }

  it("charges a data URL against the budget", () => {
    // A NetCDF grid baked to pixels holds a whole PNG on `source.url`, which the
    // feature-count heuristic alone would score as free.
    const past = [imageSnapshot(100_000, "a"), imageSnapshot(100_000, "b")];
    // 100k chars each at 200 bytes per equivalent is 500 units apiece.
    assert.equal(trimHistoryBySize(past, 10_000).length, 2);
    assert.equal(trimHistoryBySize(past, 600).length, 1);
  });

  it("charges an unchanged URL once across snapshots", () => {
    // Editing something else must not evict history just because an image layer
    // is present; the same URL repeated is one payload.
    const url = `data:image/png;base64,${"a".repeat(100_000)}`;
    const past = [
      { layers: [{ source: { url } }] },
      { layers: [{ source: { url } }] },
      { layers: [{ source: { url } }] },
    ];
    assert.equal(trimHistoryBySize(past, 600).length, 3);
  });

  it("ignores a non-inline source url", () => {
    const past = [
      { layers: [{ source: { url: "https://example.com/a.png" } }] },
      { layers: [{ source: { url: "https://example.com/b.png" } }] },
    ];
    assert.equal(trimHistoryBySize(past, 0).length, 2);
  });
});

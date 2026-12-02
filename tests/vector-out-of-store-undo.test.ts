import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, describe, it } from "node:test";
import * as viteHooks from "./helpers/vite-hooks";

registerHooks(viteHooks);
import type { Feature, FeatureCollection, Point } from "geojson";
import {
  IDENTITY_VECTOR_PATCH,
  LARGE_VECTOR_FEATURE_THRESHOLD,
  applyJoinsToLayer,
  applyVectorFeaturePatch,
  assignSqlTableNames,
  clearHistory,
  clearVectorDatasets,
  computeVectorFeatureDiff,
  estimateGeoArrowSerializedGeoJsonBytes,
  excludeHiddenFieldsFromProject,
  featureCollectionToGeoArrow,
  getGeoArrowFeature,
  getHistoryLayerPatch,
  getLayerFeatureCount,
  getLayerFieldNames,
  getLayerSampleFeatures,
  getVectorDataset,
  hasLayerVectorData,
  hasMixedCoordinateDimensions,
  layerHasZCoordinates,
  materializeLayerGeoJson,
  projectFromStore,
  redo,
  registerVectorDataset,
  resolveLevelLinks,
  sampleGeoArrowFeatures,
  serializeProject,
  undo,
  useAppStore,
  withoutHistory,
  type GeoLibreLayer,
} from "../packages/core/src/index";
import {
  getMaxHistoryFeatureCount,
  setHistoryCoalesceMs,
  setMaxHistoryFeatureCount,
} from "../packages/core/src/history";
import {
  addColumn,
  calculateField,
  deleteColumn,
  renameColumn,
} from "../apps/geolibre-desktop/src/lib/attribute-columns";
import { canEditAttributeValues } from "../apps/geolibre-desktop/src/lib/attribute-table-source";
import { markAttributeEdit } from "../apps/geolibre-desktop/src/lib/edited-geometry-save";
import {
  isSearchableLayer,
  searchLayerFeatures,
} from "../apps/geolibre-desktop/src/lib/feature-search";
import { layerSwatch } from "../apps/geolibre-desktop/src/lib/layer-swatch";
import {
  exportSelectionAsLayer,
  invertLayerSelection,
  pinSelectedFeature,
} from "../apps/geolibre-desktop/src/lib/selection-actions";
import { buildStyleSuggestions } from "../apps/geolibre-desktop/src/lib/style-suggestions";
import {
  layerSupportsPolylineExport,
  resolveLayerGeojson,
} from "../apps/geolibre-desktop/src/lib/vector-export";

function makePoints(count: number): FeatureCollection<Point> {
  return {
    type: "FeatureCollection",
    features: Array.from({ length: count }, (_, i) => ({
      type: "Feature" as const,
      id: `pt-${i}`,
      geometry: { type: "Point" as const, coordinates: [-120 + i * 0.01, 35 + i * 0.01] },
      properties: {
        name: `Point ${i}`,
        category: i % 3 === 0 ? "A" : i % 3 === 1 ? "B" : "C",
        value: (i + 1) * 10,
      },
    })),
  };
}

function makeLines(count: number): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: Array.from({ length: count }, (_, i) => ({
      type: "Feature" as const,
      id: `ln-${i}`,
      geometry: {
        type: "LineString" as const,
        coordinates: [
          [-100 + i * 0.1, 40],
          [-99 + i * 0.1, 41],
        ],
      },
      properties: { road: `R-${i}` },
    })),
  };
}

describe("vector-diff op-based reversible patches", () => {
  it("emits a property-only op without retaining geometry and round-trips preserving unchanged refs", () => {
    const before = makePoints(100);
    const edited: Feature<Point> = {
      ...before.features[42],
      properties: { ...before.features[42].properties, value: 9999 },
    };
    const after: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: before.features.map((f, idx) => (idx === 42 ? edited : f)),
    };

    const patch = computeVectorFeatureDiff(before, after);
    assert.ok(patch);
    assert.equal(patch.changedFeatureCount, 1);
    assert.equal(patch.ops.length, 1);
    assert.equal(patch.ops[0].kind, "properties");

    const restoredBefore = applyVectorFeaturePatch(after, patch, "inverse");
    assert.equal(restoredBefore.features.length, 100);
    assert.equal(restoredBefore.features[42].properties?.value, 430);
    assert.strictEqual(restoredBefore.features[0], after.features[0]);
    assert.strictEqual(restoredBefore.features[99], after.features[99]);

    const reappliedAfter = applyVectorFeaturePatch(restoredBefore, patch, "forward");
    assert.equal(reappliedAfter.features[42].properties?.value, 9999);
    assert.strictEqual(reappliedAfter.features[10], restoredBefore.features[10]);
  });

  it("emits a geometry-only op when only coordinates change", () => {
    const before = makePoints(20);
    const after: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: before.features.map((f, idx) =>
        idx === 5 ? { ...f, geometry: { type: "Point", coordinates: [12.5, 34.5] } } : f,
      ),
    };

    const patch = computeVectorFeatureDiff(before, after);
    assert.ok(patch);
    assert.equal(patch.ops.length, 1);
    assert.equal(patch.ops[0].kind, "geometry");

    const inverse = applyVectorFeaturePatch(after, patch, "inverse");
    assert.deepEqual(
      (inverse.features[5].geometry as Point).coordinates,
      before.features[5].geometry.coordinates,
    );
    const forward = applyVectorFeaturePatch(inverse, patch, "forward");
    assert.deepEqual((forward.features[5].geometry as Point).coordinates, [12.5, 34.5]);
  });

  it("handles feature inserts and deletes via minimal splice ops", () => {
    const before = makePoints(50);
    const extra: Feature<Point> = {
      type: "Feature",
      id: "pt-new",
      geometry: { type: "Point", coordinates: [1, 2] },
      properties: { name: "New", category: "A", value: 1 },
    };
    const afterInsert: FeatureCollection = {
      type: "FeatureCollection",
      features: [...before.features.slice(0, 10), extra, ...before.features.slice(10)],
    };

    const insertPatch = computeVectorFeatureDiff(before, afterInsert);
    assert.ok(insertPatch);
    assert.equal(insertPatch.changedFeatureCount, 1);
    assert.equal(insertPatch.ops[0].kind, "splice");

    const undoneInsert = applyVectorFeaturePatch(afterInsert, insertPatch, "inverse");
    assert.equal(undoneInsert.features.length, 50);
    assert.equal(undoneInsert.features[10].id, "pt-10");
    assert.strictEqual(undoneInsert.features[0], before.features[0]);
    assert.strictEqual(undoneInsert.features[49], before.features[49]);

    const redoneInsert = applyVectorFeaturePatch(undoneInsert, insertPatch, "forward");
    assert.equal(redoneInsert.features.length, 51);
    assert.equal(redoneInsert.features[10].id, "pt-new");
  });

  it("falls back to null when more than 50% of features are replaced", () => {
    const before = makePoints(20);
    const after = makePoints(20); // 100% distinct feature objects
    assert.equal(computeVectorFeatureDiff(before, after), null);
  });

  it("rejects applying a patch to a FeatureCollection with mismatched length", () => {
    const before = makePoints(10);
    const after: FeatureCollection = {
      type: "FeatureCollection",
      features: before.features.map((f, i) =>
        i === 0 ? { ...f, properties: { ...f.properties, value: 0 } } : f,
      ),
    };
    const patch = computeVectorFeatureDiff(before, after)!;
    assert.throws(() => applyVectorFeaturePatch(makePoints(5), patch, "inverse"), /expected 10/);
    assert.strictEqual(applyVectorFeaturePatch(before, IDENTITY_VECTOR_PATCH, "inverse"), before);
  });
});

describe("op-based undo/redo history compaction", () => {
  beforeEach(() => {
    clearVectorDatasets();
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "op-undo-test" });
    clearHistory();
  });

  it("retains deep edit history under a tight feature budget by storing compact op diffs", () => {
    const originalBudget = getMaxHistoryFeatureCount();
    setMaxHistoryFeatureCount(150); // smaller than even 1 full snapshot of a 200-feature layer
    try {
      const id = useAppStore.getState().addGeoJsonLayer("Pts", makePoints(200));
      clearHistory();

      // Edit 1 feature per step for 15 steps. Full snapshots would cost 3,000 features
      // and trim to 1 step; op-based diffs cost 1 feature per step (15 total).
      for (let step = 1; step <= 15; step++) {
        const current = useAppStore.getState().layers[0].geojson!;
        const next: FeatureCollection = {
          type: "FeatureCollection",
          features: current.features.map((f, idx) =>
            idx === step ? { ...f, properties: { ...f.properties, value: step * 1000 } } : f,
          ),
        };
        useAppStore.getState().updateLayer(id, { geojson: next });
      }

      const past = useAppStore.temporal.getState().pastStates;
      assert.equal(past.length, 15, "all 15 op-diff steps should stay under budget");
      // Verify snapshots do not retain full geojson payloads
      for (const snap of past) {
        assert.equal(snap.layers?.[0]?.geojson, undefined);
        assert.ok(getHistoryLayerPatch(snap.layers?.[0]));
      }

      // Undo all 15 steps and verify every intermediate edit reverses cleanly
      for (let step = 15; step >= 1; step--) {
        assert.equal(
          useAppStore.getState().layers[0].geojson!.features[step].properties?.value,
          step * 1000,
        );
        undo();
        assert.equal(
          useAppStore.getState().layers[0].geojson!.features[step].properties?.value,
          (step + 1) * 10,
        );
      }

      // Verify futureStates are also compacted
      const future = useAppStore.temporal.getState().futureStates;
      assert.equal(future.length, 15);
      for (const snap of future) {
        assert.equal(snap.layers?.[0]?.geojson, undefined);
        assert.ok(getHistoryLayerPatch(snap.layers?.[0]));
      }

      // Redo all 15 steps
      for (let step = 1; step <= 15; step++) {
        redo();
        assert.equal(
          useAppStore.getState().layers[0].geojson!.features[step].properties?.value,
          step * 1000,
        );
      }
    } finally {
      setMaxHistoryFeatureCount(originalBudget);
    }
  });

  it("handles interleaved non-geometry edits and strips superseded geojson via identity patches", () => {
    const id = useAppStore.getState().addGeoJsonLayer("Pts", makePoints(50));
    clearHistory();

    const editFeature = (idx: number, val: number) => {
      const current = useAppStore.getState().layers[0].geojson!;
      useAppStore.getState().updateLayer(id, {
        geojson: {
          type: "FeatureCollection",
          features: current.features.map((f, i) =>
            i === idx ? { ...f, properties: { ...f.properties, value: val } } : f,
          ),
        },
      });
    };

    editFeature(0, 111);
    useAppStore.getState().setLayerOpacity(id, 0.5);
    useAppStore.getState().setLayerOpacity(id, 0.25);
    editFeature(1, 222);

    const past = useAppStore.temporal.getState().pastStates;
    assert.equal(past.length, 4);
    // Intermediate opacity snapshots should have been stripped to IDENTITY_VECTOR_PATCH
    assert.equal(past[1].layers?.[0]?.geojson, undefined);
    assert.equal(past[2].layers?.[0]?.geojson, undefined);
    assert.equal(getHistoryLayerPatch(past[1].layers?.[0]), IDENTITY_VECTOR_PATCH);
    assert.equal(getHistoryLayerPatch(past[2].layers?.[0]), IDENTITY_VECTOR_PATCH);

    undo(); // reverts editFeature(1, 222)
    assert.equal(useAppStore.getState().layers[0].geojson!.features[1].properties?.value, 20);
    assert.equal(useAppStore.getState().layers[0].opacity, 0.25);

    undo(); // reverts opacity 0.25 -> 0.5
    assert.equal(useAppStore.getState().layers[0].opacity, 0.5);
    assert.equal(useAppStore.getState().layers[0].geojson!.features[0].properties?.value, 111);

    undo(); // reverts opacity 0.5 -> 1
    assert.equal(useAppStore.getState().layers[0].opacity, 1);

    undo(); // reverts editFeature(0, 111)
    assert.equal(useAppStore.getState().layers[0].geojson!.features[0].properties?.value, 10);

    redo();
    redo();
    redo();
    redo();
    assert.equal(useAppStore.getState().layers[0].opacity, 0.25);
    assert.equal(useAppStore.getState().layers[0].geojson!.features[0].properties?.value, 111);
    assert.equal(useAppStore.getState().layers[0].geojson!.features[1].properties?.value, 222);
  });

  it("reconciles coalesced burst edits and withoutHistory mutations cleanly", () => {
    setHistoryCoalesceMs(500);
    try {
      const id = useAppStore.getState().addGeoJsonLayer("Pts", makePoints(30));
      clearHistory();

      // Two rapid edits inside the same coalesce window
      const g0 = useAppStore.getState().layers[0].geojson!;
      const g1: FeatureCollection = {
        type: "FeatureCollection",
        features: g0.features.map((f, i) =>
          i === 2 ? { ...f, properties: { ...f.properties, value: 2000 } } : f,
        ),
      };
      const g2: FeatureCollection = {
        type: "FeatureCollection",
        features: g1.features.map((f, i) =>
          i === 3 ? { ...f, properties: { ...f.properties, value: 3000 } } : f,
        ),
      };
      useAppStore.getState().updateLayer(id, { geojson: g1 });
      useAppStore.getState().updateLayer(id, { geojson: g2 });

      assert.equal(useAppStore.temporal.getState().pastStates.length, 1);
      undo();
      const afterUndo = useAppStore.getState().layers[0].geojson!;
      assert.equal(afterUndo.features[2].properties?.value, 30);
      assert.equal(afterUndo.features[3].properties?.value, 40);

      redo();
      const afterRedo = useAppStore.getState().layers[0].geojson!;
      assert.equal(afterRedo.features[2].properties?.value, 2000);
      assert.equal(afterRedo.features[3].properties?.value, 3000);

      // Untracked external mutation via withoutHistory must rehydrate boundary stub
      withoutHistory(() => {
        useAppStore.getState().updateLayer(id, { geojson: makePoints(5) });
      });
      assert.equal(useAppStore.getState().layers[0].geojson!.features.length, 5);
      undo();
      assert.equal(useAppStore.getState().layers[0].geojson!.features.length, 30);
      assert.equal(useAppStore.getState().layers[0].geojson!.features[2].properties?.value, 30);
    } finally {
      setHistoryCoalesceMs(0);
    }
  });
});

describe("out-of-store GeoArrow layers and lazy GeoJSON consumers", () => {
  beforeEach(() => {
    clearVectorDatasets();
    setHistoryCoalesceMs(0);
    useAppStore.getState().newProject({ name: "out-of-store-test" });
    clearHistory();
  });

  it("supports addGeoArrowLayer and deferGeojson with zero inline geojson in Zustand", async () => {
    const pts = makePoints(300);
    const batch = featureCollectionToGeoArrow(pts, { columnar: true })!;
    const datasetId = registerVectorDataset(batch);

    const layerId = useAppStore.getState().addGeoArrowLayer("BigPoints", datasetId);
    const layer = useAppStore.getState().layers.find((l) => l.id === layerId)!;

    assert.equal(layer.geojson, undefined);
    assert.equal(layer.datasetId, datasetId);
    assert.equal(hasLayerVectorData(layer), true);
    assert.equal(getLayerFeatureCount(layer), 300);
    assert.deepEqual(getLayerFieldNames(layer), ["name", "category", "value"]);
    assert.equal(getLayerSampleFeatures(layer, 10).length, 10);
    assert.equal(getGeoArrowFeature(batch, 5)?.properties?.name, "Point 5");
    assert.equal(sampleGeoArrowFeatures(batch, 7).features.length, 7);

    // Swatch, expressions, style suggestions, SQL table assignment, and editability work without geojson
    const { getAttributePropertyNames } =
      await import("../apps/geolibre-desktop/src/lib/expression-inputs");
    assert.equal(layerSwatch(layer).shape, "circle");
    assert.deepEqual(getAttributePropertyNames(layer), ["category", "name", "value"]);
    const suggestions = buildStyleSuggestions(layer, ["category", "name", "value"], {
      supportsPointRenderer: true,
    });
    assert.ok(suggestions.some((s) => s.kind === "categorized" && s.property === "category"));
    assert.ok(suggestions.some((s) => s.kind === "graduated" && s.property === "value"));
    assert.ok(suggestions.some((s) => s.kind === "heatmap"));
    assert.equal(canEditAttributeValues(layer, null), true);
    assert.equal(assignSqlTableNames([layer]).length, 1);

    // Default one-shot materialization does not pin a permanent cache copy;
    // opt-in { cache: true } caches by immutable GeoArrowBatch reference.
    const matOneShot = materializeLayerGeoJson(layer);
    assert.ok(matOneShot);
    assert.equal(matOneShot.features.length, 300);
    const mat1 = materializeLayerGeoJson(layer, { cache: true });
    const mat2 = materializeLayerGeoJson(layer, { cache: true });
    assert.ok(mat1);
    assert.strictEqual(mat1, mat2);
    assert.notStrictEqual(matOneShot, mat1);
    assert.equal(mat1.features.length, 300);
    assert.equal(layer.geojson, undefined, "materialization must not mutate the store layer");

    // Export resolution uses lazy materialization
    const resolved = await resolveLayerGeojson(layer, undefined);
    assert.equal(resolved?.features.length, 300);

    // Polyline export support works from GeoArrow geometryType in O(1)
    const lineBatch = featureCollectionToGeoArrow(makeLines(5), { columnar: true })!;
    const lineDatasetId = registerVectorDataset(lineBatch);
    const lineLayerId = useAppStore.getState().addGeoArrowLayer("Roads", lineDatasetId);
    const lineLayer = useAppStore.getState().layers.find((l) => l.id === lineLayerId)!;
    assert.equal(layerSupportsPolylineExport(lineLayer), true);
    assert.equal(layerSwatch(lineLayer).shape, "line");
    assert.equal(layerSupportsPolylineExport(layer), false);
  });

  it("lazily materializes on column edits, joins, field exclusion, and project save (while skipping reloadable local files)", () => {
    const pts = makePoints(10);
    const batch = featureCollectionToGeoArrow(pts, { columnar: true })!;
    const datasetId = registerVectorDataset(batch);
    const layerId = useAppStore.getState().addGeoArrowLayer("Sensors", datasetId);
    const layer = useAppStore.getState().layers.find((l) => l.id === layerId)!;

    // Column operations lazily materialize
    const added = addColumn(layer, ["name", "category", "value"], "status", "text", "ok");
    assert.equal(added?.geojson?.features[0].properties?.status, "ok");

    const renamed = renameColumn(layer, ["name", "category", "value"], "value", "score");
    assert.equal(renamed?.geojson?.features[0].properties?.score, 10);

    const deleted = deleteColumn(layer, "category");
    assert.equal("category" in (deleted?.geojson?.features[0].properties ?? {}), false);

    const calc = calculateField(
      layer,
      ["name", "category", "value"],
      "doubled",
      true,
      "value * 2",
      "number",
    );
    assert.ok(calc && "patch" in calc);
    assert.equal(calc.patch.geojson?.features[0].properties?.doubled, 20);

    // Joins lazily materialize
    const lookup: GeoLibreLayer = {
      ...layer,
      id: "lookup",
      name: "Lookup",
      datasetId: undefined,
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: null as unknown as Point,
            properties: { category: "A", label: "Alpha" },
          },
        ],
      },
    };
    const joined = applyJoinsToLayer(
      layer,
      [layer, lookup],
      [
        {
          id: "j1",
          joinLayerId: "lookup",
          targetField: "category",
          joinField: "category",
          fields: ["label"],
        },
      ],
    );
    assert.equal(joined.geojson?.features[0].properties?.label, "Alpha");

    // Non-reloadable dataset-only layer materializes geojson on serializeProject
    const project = projectFromStore(useAppStore.getState());
    const serialized = JSON.parse(serializeProject(project));
    assert.equal(serialized.layers[0].datasetId, undefined);
    assert.equal(serialized.layers[0].geojson.features.length, 10);

    // Reloadable local file layer skips materializing geojson on serializeProject
    useAppStore.getState().updateLayer(layerId, {
      metadata: { ...layer.metadata, localFileReloadable: true },
    });
    const reloadableProject = projectFromStore(useAppStore.getState());
    const reloadableSerialized = JSON.parse(serializeProject(reloadableProject));
    assert.equal(reloadableSerialized.layers[0].geojson, undefined);
    assert.equal(reloadableSerialized.layers[0].datasetId, undefined);

    // Hidden field exclusion works on dataset-only layer
    const withVisibility = {
      ...project,
      layers: [{ ...layer, fieldVisibility: { value: "excluded" as const } }],
    };
    const stripped = excludeHiddenFieldsFromProject(withVisibility);
    assert.equal("value" in (stripped.layers[0].geojson?.features[0].properties ?? {}), false);
  });

  it("supports undo back to datasetId-only handle after first edit materializes geojson", () => {
    const pts = makePoints(20);
    const batch = featureCollectionToGeoArrow(pts, { columnar: true })!;
    const datasetId = registerVectorDataset(batch);
    const layerId = useAppStore.getState().addGeoArrowLayer("OutOfStore", datasetId);

    const mat = materializeLayerGeoJson(useAppStore.getState().layers[0])!;
    const edited: FeatureCollection = {
      type: "FeatureCollection",
      features: mat.features.map((f, i) =>
        i === 0 ? { ...f, properties: { ...f.properties, value: 999 } } : f,
      ),
    };
    useAppStore.getState().updateLayer(layerId, { geojson: edited });
    assert.equal(useAppStore.getState().layers[0].datasetId, undefined);
    assert.equal(useAppStore.getState().layers[0].geojson?.features[0].properties?.value, 999);

    // Undo restores the datasetId-only layer without losing the registry batch
    undo();
    const reverted = useAppStore.getState().layers[0];
    assert.equal(reverted.geojson, undefined);
    assert.equal(reverted.datasetId, datasetId);
    assert.ok(getVectorDataset(datasetId));

    // Redo restores the edited geojson
    redo();
    assert.equal(useAppStore.getState().layers[0].geojson?.features[0].properties?.value, 999);
  });

  it("deferGeojson omits inline geojson on large addGeoJsonLayer imports", () => {
    const big = makePoints(LARGE_VECTOR_FEATURE_THRESHOLD + 5);
    const layerId = useAppStore
      .getState()
      .addGeoJsonLayer("Huge", big, undefined, null, { deferGeojson: true });
    const layer = useAppStore.getState().layers.find((l) => l.id === layerId)!;
    assert.equal(layer.geojson, undefined);
    assert.ok(layer.datasetId);
    assert.equal(getLayerFeatureCount(layer), LARGE_VECTOR_FEATURE_THRESHOLD + 5);
  });

  it("handles large 160k-feature splices without overflowing V8 call stack", () => {
    const baseFeatures = makePoints(160_000).features;
    const appendedFeatures = makePoints(160_000).features;
    const before: FeatureCollection = { type: "FeatureCollection", features: baseFeatures };
    const after: FeatureCollection = {
      type: "FeatureCollection",
      features: baseFeatures.concat(appendedFeatures),
    };
    const patch = computeVectorFeatureDiff(before, after);
    assert.ok(patch);
    assert.equal(patch.changedFeatureCount, 160_000);

    const undone = applyVectorFeaturePatch(after, patch, "inverse");
    assert.equal(undone.features.length, 160_000);
    assert.strictEqual(undone.features[0], before.features[0]);

    const redone = applyVectorFeaturePatch(undone, patch, "forward");
    assert.equal(redone.features.length, 320_000);
    assert.strictEqual(redone.features[160_000], appendedFeatures[0]);
  });

  it("preserves foreign members, honors maxChangedRatio: 0, and guards NaN sample limits", () => {
    const base = makePoints(4);
    const withTitleBefore = { ...base, title: "Old" } as FeatureCollection;
    const withTitleAfter = { ...base, title: "New" } as FeatureCollection;
    assert.equal(computeVectorFeatureDiff(withTitleBefore, withTitleAfter), null);

    // Feature-level foreign member change must emit replace, not properties
    const featEdited: FeatureCollection = {
      type: "FeatureCollection",
      features: base.features.map((f, i) =>
        i === 0
          ? ({ ...f, title: "Custom", properties: { ...f.properties, value: 42 } } as Feature)
          : f,
      ),
    };
    const featPatch = computeVectorFeatureDiff(base, featEdited);
    assert.ok(featPatch);
    assert.equal(featPatch.ops[0].kind, "replace");
    const reverted = applyVectorFeaturePatch(featEdited, featPatch, "inverse");
    assert.equal("title" in reverted.features[0], false);

    // maxChangedRatio: 0 rejects even a 1-feature edit
    const single = makePoints(1);
    const singleAfter: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        { ...single.features[0], properties: { ...single.features[0].properties, value: 99 } },
      ],
    };
    assert.equal(computeVectorFeatureDiff(single, singleAfter, { maxChangedRatio: 0 }), null);

    // NaN sample limits never throw RangeError
    const batch = featureCollectionToGeoArrow(base, { columnar: true })!;
    assert.equal(sampleGeoArrowFeatures(batch, Number.NaN).features.length, 0);
    assert.equal(getLayerSampleFeatures({ geoarrow: batch }, Number.NaN).length, 0);
  });

  it("accounts for repeated dictionary strings, preserves mixed 2D/3D, marks first edit, and supports selection actions", () => {
    const bigLabel = "x".repeat(512);
    const repeatedFc: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: Array.from({ length: 1000 }, (_, i) => ({
        type: "Feature",
        id: `r-${i}`,
        geometry: { type: "Point", coordinates: [0, 0] },
        properties: { text: bigLabel },
      })),
    };
    const repeatedBatch = featureCollectionToGeoArrow(repeatedFc, { columnar: true })!;
    const estimated = estimateGeoArrowSerializedGeoJsonBytes(repeatedBatch);
    assert.ok(estimated > 500_000, `expected >500KB serialized estimate, got ${estimated}`);

    // Mixed 2D/3D detection
    const mixed: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", geometry: { type: "Point", coordinates: [1, 2] }, properties: {} },
        { type: "Feature", geometry: { type: "Point", coordinates: [3, 4, 5] }, properties: {} },
      ],
    };
    assert.equal(hasMixedCoordinateDimensions(mixed), true);
    assert.equal(hasMixedCoordinateDimensions(makePoints(2)), false);

    // markAttributeEdit flags the first edit on a dataset-backed reloadable local file
    const batch = featureCollectionToGeoArrow(makePoints(5), { columnar: true })!;
    const datasetId = registerVectorDataset(batch);
    const layerId = useAppStore
      .getState()
      .addGeoArrowLayer("LocalPts", datasetId, "/data/pts.geojson", null, {
        metadata: { localFileReloadable: true },
      });
    const localLayer = useAppStore.getState().layers.find((l) => l.id === layerId)!;
    const marked = markAttributeEdit(localLayer, { geojson: makePoints(5) });
    assert.equal(marked.metadata?.geometryEdited, true);

    // Selection actions work on dataset-backed layer
    useAppStore.getState().selectLayer(layerId);
    useAppStore.getState().selectFeatures(["pt-0"]);
    assert.equal(pinSelectedFeature(), true);
    assert.equal(useAppStore.getState().comparePin?.featureId, "pt-0");

    invertLayerSelection();
    assert.equal(useAppStore.getState().selectedFeatureIds.length, 4);

    const exportedId = exportSelectionAsLayer("Selected Pts");
    assert.ok(exportedId);
    const exportedLayer = useAppStore.getState().layers.find((l) => l.id === exportedId)!;
    assert.equal(exportedLayer.geojson?.features.length, 4);
  });

  it("handles UTF-8 estimates, foreign member retention, 3D Z detection, feature search, and level links on dataset-backed layers", () => {
    // Multi-byte UTF-8 Chinese strings reflect real UTF-8 serialized size (>70 MB for 100k * 256 chars)
    const chineseText = "地".repeat(256); // 3 UTF-8 bytes per char = 768 bytes
    const utf8Fc: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: Array.from({ length: 1000 }, (_, i) => ({
        type: "Feature",
        id: `cn-${i}`,
        geometry: { type: "Point", coordinates: [0, 0] },
        properties: { text: chineseText },
      })),
    };
    const utf8Batch = featureCollectionToGeoArrow(utf8Fc, { columnar: true })!;
    const utf8Bytes = estimateGeoArrowSerializedGeoJsonBytes(utf8Batch);
    assert.ok(utf8Bytes > 750_000, `expected >750KB UTF-8 estimate, got ${utf8Bytes}`);

    // Feature foreign member prevents deferGeojson from discarding inline geojson
    const foreignBig = makePoints(LARGE_VECTOR_FEATURE_THRESHOLD + 2);
    (foreignBig.features[0] as Feature & { title?: string }).title = "Preserved";
    const foreignId = useAppStore
      .getState()
      .addGeoJsonLayer("Foreign", foreignBig, undefined, null, { deferGeojson: true });
    const foreignLayer = useAppStore.getState().layers.find((l) => l.id === foreignId)!;
    assert.ok(foreignLayer.geojson, "inline geojson must be kept when foreign members exist");
    assert.equal(
      (foreignLayer.geojson.features[0] as Feature & { title?: string }).title,
      "Preserved",
    );

    // Dataset-backed 3D Z detection without materialization
    const pts3d: FeatureCollection<Point> = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "z-1",
          geometry: { type: "Point", coordinates: [10, 20, 150] },
          properties: { level: "1", name: "FloorOne" },
        },
        {
          type: "Feature",
          id: "z-2",
          geometry: { type: "Point", coordinates: [10, 21, 200] },
          properties: { level: "2", name: "SkyDeck" },
        },
      ],
    };
    const batch3d = featureCollectionToGeoArrow(pts3d, { columnar: true })!;
    const ds3d = registerVectorDataset(batch3d);
    const layer3dId = useAppStore.getState().addGeoArrowLayer("Tower", ds3d);
    const layer3d = useAppStore.getState().layers.find((l) => l.id === layer3dId)!;
    assert.equal(layer3d.geojson, undefined);
    assert.equal(layerHasZCoordinates(layer3d), true);

    // Feature search finds matches directly in dataset-backed layer
    assert.equal(isSearchableLayer(layer3d), true);
    const searchResult = searchLayerFeatures([layer3d], "SkyDeck");
    assert.equal(searchResult.length, 1);
    assert.equal(searchResult[0].matches[0].featureId, "z-2");

    // Level links resolve floor values directly from dataset-backed layer
    const levelUpdates = resolveLevelLinks(
      [{ ...layer3d, levelFilter: { field: "level", mode: "only", level: "2", values: [] } }],
      { level: "2", mode: "only" },
    );
    assert.equal(levelUpdates.length, 1);
    assert.deepEqual(levelUpdates[0].levelFilter.values, ["2"]);
  });
});

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import { setHistoryCoalesceMs } from "../packages/core/src/history";
import { createEmptyProject } from "../packages/core/src/project";
import { type AppState, redo, undo, useAppStore } from "../packages/core/src/store";
import { findSimilarToSelection } from "../apps/geolibre-desktop/src/lib/selection-actions";
import { geojsonLayer } from "./helpers/layer-fixtures";

// The feature a Find similar features search starts from is session state
// naming a layer, so it has to go when the layer does.

function store(): AppState {
  return useAppStore.getState();
}

const reference = () => store().ui.similarFeaturesReference;

const towns: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "a",
      properties: { name: "Alder", residents: 900 },
      geometry: null as never,
    },
    {
      type: "Feature",
      id: "b",
      properties: { name: "Birch", residents: 4200 },
      geometry: null as never,
    },
    { type: "Feature", properties: { name: "Cedar", residents: 150 }, geometry: null as never },
  ],
};

describe("the feature a similarity search starts from", () => {
  let layerId: string;
  beforeEach(() => {
    setHistoryCoalesceMs(0);
    store().newProject({ name: "similar" });
    layerId = store().addGeoJsonLayer("Towns", towns);
    useAppStore.temporal.getState().clear();
  });

  it("is set when the panel opens on a feature, and replaced by the next one", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    assert.equal(store().ui.similarFeaturesOpen, true);
    assert.deepEqual(reference(), { layerId, featureId: "a" });

    store().setSimilarFeaturesOpen(true, { layerId, featureId: "b" });
    assert.deepEqual(reference(), { layerId, featureId: "b" });
    // Not an edit: nothing to undo, and the project is not marked changed.
    assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
  });

  it("is empty when the panel opens without one", () => {
    store().setSimilarFeaturesOpen(true);
    assert.equal(store().ui.similarFeaturesOpen, true);
    assert.equal(reference(), null);
  });

  it("is forgotten when the panel closes", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().setSimilarFeaturesOpen(false);
    assert.equal(store().ui.similarFeaturesOpen, false);
    assert.equal(reference(), null);
    // A reference handed over while closing is not kept either.
    store().setSimilarFeaturesOpen(false, { layerId, featureId: "a" });
    assert.equal(reference(), null);
  });

  it("is cleared with its layer, and kept when another layer goes", () => {
    const other = store().addGeoJsonLayer("Roads", towns);
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().removeLayer(other);
    assert.deepEqual(reference(), { layerId, featureId: "a" });
    store().removeLayer(layerId);
    assert.equal(reference(), null);
    // The panel stays open, asking for a feature.
    assert.equal(store().ui.similarFeaturesOpen, true);
  });

  it("is cleared when its layer's group is deleted with its layers", () => {
    const groupId = store().addLayerGroup("Coast", [layerId]);
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().removeLayerGroup(groupId);
    assert.deepEqual(reference(), { layerId, featureId: "a" }, "ungrouping keeps the layer");
    const regrouped = store().addLayerGroup("Coast", [layerId]);
    store().removeLayerGroup(regrouped, { removeChildren: true });
    assert.equal(reference(), null);
  });

  it("is kept when another group is deleted with its layers", () => {
    const other = store().addGeoJsonLayer("Roads", towns);
    const groupId = store().addLayerGroup("Inland", [other]);
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().removeLayerGroup(groupId, { removeChildren: true });
    assert.deepEqual(reference(), { layerId, featureId: "a" });
  });

  it("is cleared when undo removes its layer, and stays cleared on redo", () => {
    const added = store().addGeoJsonLayer("Roads", towns);
    store().setSimilarFeaturesOpen(true, { layerId: added, featureId: "a" });
    undo();
    assert.equal(
      store().layers.some((layer) => layer.id === added),
      false,
    );
    assert.equal(reference(), null);
    redo();
    assert.equal(
      store().layers.some((layer) => layer.id === added),
      true,
    );
    assert.equal(reference(), null);
  });

  it("is kept when undo leaves its layer in place", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().addGeoJsonLayer("Roads", towns);
    undo();
    assert.deepEqual(reference(), { layerId, featureId: "a" });
  });

  it("is cleared, and the panel closed, by a new project", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().newProject({ name: "next" });
    assert.equal(store().ui.similarFeaturesOpen, false);
    assert.equal(reference(), null);
  });

  it("is cleared, and the panel closed, by opening a project", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().loadProject({ ...createEmptyProject("Opened"), layers: [] });
    assert.equal(store().ui.similarFeaturesOpen, false);
    assert.equal(reference(), null);
  });
});

describe("Edit → Find similar features", () => {
  let layerId: string;
  beforeEach(() => {
    store().newProject({ name: "similar" });
    layerId = store().addGeoJsonLayer("Towns", towns);
  });

  it("starts from the one selected feature", () => {
    store().selectLayer(layerId);
    store().selectFeatures(["b"]);
    assert.equal(findSimilarToSelection(), true);
    assert.equal(store().ui.similarFeaturesOpen, true);
    assert.deepEqual(reference(), { layerId, featureId: "b" });
    // The selection is the panel's to change, not the command's.
    assert.deepEqual(store().selectedFeatureIds, ["b"]);
  });

  it("names a feature with no id of its own by its place in the layer", () => {
    store().selectLayer(layerId);
    store().selectFeatures(["2"]);
    assert.equal(findSimilarToSelection(), true);
    assert.deepEqual(reference(), { layerId, featureId: "2" });
  });

  it("records the matched feature's id when a stale id is selected too", () => {
    store().selectLayer(layerId);
    store().selectFeatures(["gone", "b"]);
    assert.equal(findSimilarToSelection(), true);
    assert.deepEqual(reference(), { layerId, featureId: "b" });
  });

  it("opens asking for a feature when none is selected", () => {
    assert.equal(findSimilarToSelection(), false);
    assert.equal(store().ui.similarFeaturesOpen, true);
    assert.equal(reference(), null);

    store().selectLayer(layerId);
    assert.equal(findSimilarToSelection(), false);
    assert.equal(reference(), null);
  });

  it("opens asking for a feature when several are selected", () => {
    store().selectLayer(layerId);
    store().selectFeatures(["a", "b"]);
    assert.equal(findSimilarToSelection(), false);
    assert.equal(store().ui.similarFeaturesOpen, true);
    assert.equal(reference(), null);
  });

  it("keeps the search already shown, whose matches are the selection", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().selectLayer(layerId);
    store().selectFeatures(["a", "b", "2"]);
    assert.equal(findSimilarToSelection(), false);
    assert.deepEqual(reference(), { layerId, featureId: "a" });
  });

  it("moves an open search to the one feature selected since", () => {
    store().setSimilarFeaturesOpen(true, { layerId, featureId: "a" });
    store().selectLayer(layerId);
    store().selectFeatures(["b"]);
    assert.equal(findSimilarToSelection(), true);
    assert.deepEqual(reference(), { layerId, featureId: "b" });
  });

  it("starts the search afresh when asked again for the same feature", () => {
    store().selectLayer(layerId);
    store().selectFeatures(["b"]);
    findSimilarToSelection();
    const first = reference();
    findSimilarToSelection();
    // The same feature, picked anew: the panel selects its matches again.
    assert.deepEqual(reference(), first);
    assert.notEqual(reference(), first);
  });

  describe("on a layer whose features GeoLibre does not hold", () => {
    beforeEach(() => {
      // Drawn from vector tiles: a click selects a feature, but there is no
      // table of features to read.
      store().addLayer(
        geojsonLayer({
          id: "tiles",
          name: "Coastline tiles",
          type: "vector-tiles",
          source: { type: "vector", url: "https://tiles.example.com/coast.json" },
          geojson: undefined,
        }),
      );
      store().selectLayer("tiles");
    });

    it("points the panel at the one feature selected, for the panel to explain", () => {
      store().selectFeatures(["7"]);
      assert.equal(findSimilarToSelection(), true);
      assert.equal(store().ui.similarFeaturesOpen, true);
      assert.deepEqual(reference(), { layerId: "tiles", featureId: "7" });
    });

    it("opens asking for a feature when none or several are selected", () => {
      assert.equal(findSimilarToSelection(), false);
      assert.equal(reference(), null);
      store().selectFeatures(["7", "9"]);
      assert.equal(findSimilarToSelection(), false);
      assert.equal(store().ui.similarFeaturesOpen, true);
      assert.equal(reference(), null);
    });
  });

  it("does not take one stale id on a layer with features for a feature", () => {
    // The layer holds its features and none of them is selected.
    store().selectLayer(layerId);
    store().selectFeatures(["gone"]);
    assert.equal(findSimilarToSelection(), false);
    assert.equal(reference(), null);
  });
});

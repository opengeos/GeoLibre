import { act, fireEvent, render, screen, useAppStore, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { featureCollectionToGeoArrow } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { FeatureCollection } from "geojson";
import { createElement, type RefObject } from "react";
import { geojsonLayer } from "./helpers/layer-fixtures";

const { SimilarFeaturesPanel } =
  await import("../apps/geolibre-desktop/src/components/selection/SimilarFeaturesPanel");

// The Find similar features panel: its controls, its list, and the selection
// it makes. tests/similar-features.test.ts covers the scoring.

type Row = Record<string, unknown>;

/** One 2° square per row, side by side, so each feature has its own extent. */
function squares(rows: Row[], ids?: string[]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: rows.map((properties, index) => {
      const west = index * 4;
      return {
        type: "Feature",
        ...(ids ? { id: ids[index] } : {}),
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [west, 0],
              [west + 2, 0],
              [west + 2, 2],
              [west, 2],
              [west, 0],
            ],
          ],
        },
        properties,
      };
    }),
  };
}

// By residents the towns stand at 0, 0.2, 0.4, 0.6, 0.8 and 1 in this order;
// by area Fir (0.6) comes before Dogwood (0.8) and Elm (1).
const TOWNS: Row[] = [
  { name: "Alder", residents: 400, "area km2": 2, kind: "fishing" },
  { name: "Birch", residents: 600, "area km2": 3, kind: "fishing" },
  { name: "Cedar", residents: 5000, "area km2": 12, kind: "ferry" },
  { name: "Dogwood", residents: 5200, "area km2": 30, kind: "ferry" },
  { name: "Elm", residents: 40000, "area km2": 45, kind: "cargo" },
  { name: "Fir", residents: 61000, "area km2": 14, kind: "cargo" },
];
const CEDAR = "2";

interface Harness {
  /** Each `fitBounds` call's extent. */
  fits: unknown[];
}

/** Render the panel over a map that records where it is asked to zoom. */
function renderPanel(): Harness {
  const fits: unknown[] = [];
  const mapControllerRef = {
    current: { fitBounds: (bounds: unknown) => fits.push(bounds) },
  } as unknown as RefObject<MapEngine | null>;
  render(createElement(SimilarFeaturesPanel, { mapControllerRef }));
  return { fits };
}

/** Add a layer of towns and open the panel on one of them. */
function openOn(
  featureId: string | null,
  rows: Row[] = TOWNS,
  patch: Parameters<typeof geojsonLayer>[0] = {},
): Harness {
  act(() => {
    const store = useAppStore.getState();
    store.addLayer(
      geojsonLayer({ id: "towns", name: "Harbour towns", geojson: squares(rows), ...patch }),
    );
    store.setSimilarFeaturesOpen(true, featureId === null ? null : { layerId: "towns", featureId });
  });
  return renderPanel();
}

const panel = () => screen.getByRole("dialog", { name: "Find similar features" });
const matchItems = () => screen.queryAllByTestId("similar-match");
const matchText = () => matchItems().map((item) => item.textContent ?? "");
/** The features listed, most similar first. */
const listed = () => screen.queryAllByTestId("similar-match-name").map((el) => el.textContent);
/** How similar each listed feature is said to be. */
const shares = () => screen.queryAllByTestId("similar-match-share").map((el) => el.textContent);
const field = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const selection = () => useAppStore.getState().selectedFeatureIds;
const useSelected = () =>
  screen.getByRole("button", { name: "Use the selected feature" }) as HTMLButtonElement;

/**
 * Thirty towns in a row by size, the largest counting every reading of its
 * residents. Searched from the small end it is never listed, so the panel
 * never prints it: each reading is the search going through the layer, once
 * to learn the fields' kinds and once to rank the field.
 */
function countingTowns(): { rows: Row[]; reads: () => number } {
  let reads = 0;
  const rows: Row[] = Array.from({ length: 29 }, (_, index) => ({
    name: `Town ${index}`,
    residents: (index + 1) * 100,
  }));
  const largest: Row = { name: "Town 29" };
  Object.defineProperty(largest, "residents", {
    enumerable: true,
    get() {
      reads++;
      return 3000;
    },
  });
  return { rows: [...rows, largest], reads: () => reads };
}

/** A cloud warehouse layer's own record of its query. */
const warehouse = (patch: Record<string, unknown>) => ({
  sourceKind: "warehouse-pushdown",
  warehousePushdown: {
    config: {
      dialect: "motherduck",
      table: "harbour_towns",
      geometryColumn: "geom",
      endpointUrl: "https://warehouse.example.com/sql",
    },
    mode: "features",
    limit: 1200,
    autoViewportRefresh: false,
    ...patch,
  },
});

describe("Find similar features panel", () => {
  it("renders nothing while closed", () => {
    renderPanel();
    assert.equal(screen.queryAllByRole("dialog").length, 0);
  });

  it("asks for a feature when opened without one", () => {
    openOn(null);
    assert.match(panel().textContent ?? "", /None yet/);
    assert.match(panel().textContent ?? "", /Select one feature on the map/);
    const useSelected = screen.getByRole("button", { name: "Use the selected feature" });
    assert.equal((useSelected as HTMLButtonElement).disabled, true);
    assert.deepEqual(selection(), []);
  });

  it("lists the features most like the picked one, by the number fields", () => {
    openOn(CEDAR);
    assert.equal(screen.getByTestId("similar-reference").textContent, "Cedar");
    assert.match(panel().textContent ?? "", /Harbour towns/);

    // Numbers are ticked to start with; text is offered and left unticked.
    assert.equal(field(/residents/).checked, true);
    assert.equal(field(/area km2/).checked, true);
    assert.equal(field(/kind/).checked, false);
    assert.equal(field(/name/).checked, false);

    // Alder and Fir are level, so they keep the layer's order.
    assert.deepEqual(listed(), ["Birch", "Dogwood", "Alder", "Fir", "Elm"]);
    assert.deepEqual(shares(), ["80%", "70%", "60%", "60%", "50%"]);
    assert.match(panel().textContent ?? "", /Compared with 5 other features\./);
  });

  it("keeps 100% for an exact match: a near one reads 99%", () => {
    // 400 towns a place apart, and one twin of the picked town.
    const rows = Array.from({ length: 400 }, (_, index) => ({
      name: `Town ${index}`,
      residents: index === 151 ? 1500 : index * 10,
    }));
    openOn("150", rows);
    assert.deepEqual(listed().slice(0, 3), ["Town 151", "Town 149", "Town 152"]);
    // The neighbours are a place and a half of 399 away: 99.62% alike, which
    // would round to 100%.
    assert.deepEqual(shares().slice(0, 3), ["100%", "99%", "99%"]);
  });

  it("numbers the matches from 1", () => {
    openOn(CEDAR);
    assert.deepEqual(
      matchText().map((text) => /^\d+/.exec(text)?.[0]),
      ["1", "2", "3", "4", "5"],
    );
    assert.match(matchText()[0], /^1Birch/);
  });

  it("names each box by its field, and describes it by how it is compared", () => {
    openOn(CEDAR);
    // A screen reader's list of the boxes reads as the field names.
    assert.deepEqual(
      within(panel())
        .getAllByRole("checkbox")
        .map((box) => box.getAttribute("aria-labelledby"))
        .map((id) => (id ? document.getElementById(id)?.textContent : null)),
      ["name", "residents", "area km2", "kind"],
    );
    const described = (name: string, description: RegExp) =>
      screen.getAllByRole("checkbox", { name, description }).length;
    assert.equal(described("residents", /^Number: compared by where the value stands.* 5000$/), 1);
    assert.equal(
      described("kind", /^Text or yes\/no: compared as the same or different ferry$/),
      1,
    );
  });

  it("says which fields make a match similar, and which speaks against it", () => {
    openOn(CEDAR);
    const [, dogwood] = matchText();
    // Dogwood is next to Cedar by residents and two places off by area.
    assert.match(dogwood, /Closest on: residents 5200/);
    assert.match(dogwood, /Furthest apart on: area km2 30/);
  });

  it("selects the picked feature and its matches, the picked one as the anchor", () => {
    openOn(CEDAR);
    const state = useAppStore.getState();
    assert.equal(state.selectedLayerId, "towns");
    assert.deepEqual(state.selectedFeatureIds, ["2", "1", "3", "0", "5", "4"]);
    assert.equal(state.selectedFeatureId, CEDAR);
    assert.match(panel().textContent ?? "", /are selected on the map/);
    assert.equal(screen.queryAllByRole("button", { name: "Select them on the map" }).length, 0);
  });

  it("compares by the fields ticked, a field name with a space included", () => {
    openOn(CEDAR);
    // Every checkbox has an id a label can point at, whatever its field is called.
    for (const box of within(panel()).getAllByRole("checkbox")) {
      assert.match(box.id, /^similar-field-\d+$/);
    }

    fireEvent.click(field(/area km2/));
    assert.equal(field(/area km2/).checked, false);
    // By residents alone, Birch and Dogwood are both one place from Cedar.
    assert.deepEqual(listed(), ["Birch", "Dogwood", "Alder", "Elm", "Fir"]);

    fireEvent.click(field(/kind/));
    // Dogwood is a ferry port like Cedar; Birch is not.
    assert.deepEqual(listed().slice(0, 2), ["Dogwood", "Birch"]);
    assert.deepEqual(selection().slice(0, 3), ["2", "3", "1"]);
  });

  it("goes back to the number fields, or to none", () => {
    openOn(CEDAR);
    fireEvent.click(field(/kind/));
    fireEvent.click(field(/residents/));
    fireEvent.click(screen.getByRole("button", { name: "Number fields" }));
    assert.equal(field(/residents/).checked, true);
    assert.equal(field(/area km2/).checked, true);
    assert.equal(field(/kind/).checked, false);
    assert.deepEqual(listed(), ["Birch", "Dogwood", "Alder", "Fir", "Elm"]);

    fireEvent.click(screen.getByRole("button", { name: "None" }));
    assert.equal(field(/residents/).checked, false);
    assert.equal(matchItems().length, 0);
    assert.match(panel().textContent ?? "", /Tick at least one field to compare by\./);
  });

  it("lists as many matches as asked for", () => {
    const rows = Array.from({ length: 14 }, (_, index) => ({ name: `Town ${index}`, n: index }));
    openOn("0", rows);
    assert.equal(matchItems().length, 10);
    assert.equal(selection().length, 11);

    assert.match(panel().textContent ?? "", /Compared with 13 other features\./);

    fireEvent.change(screen.getByLabelText("Results to show"), { target: { value: "5" } });
    assert.equal(matchItems().length, 5);
    assert.deepEqual(selection(), ["0", "1", "2", "3", "4", "5"]);
    // Every other town was compared, however many are listed.
    assert.match(panel().textContent ?? "", /Compared with 13 other features\./);

    fireEvent.change(screen.getByLabelText("Results to show"), { target: { value: "25" } });
    assert.equal(matchItems().length, 13);
    assert.match(panel().textContent ?? "", /Compared with 13 other features\./);
  });

  it("opens a match to show every compared field, and zooms the map to it", () => {
    const { fits } = openOn(CEDAR);
    const toggle = within(matchItems()[1]).getByRole("button");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    fireEvent.click(toggle);

    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    // Dogwood is the fourth square: 12° to 14° east.
    assert.deepEqual(fits, [[12, 0, 14, 2]]);
    const cells = within(within(matchItems()[1]).getByRole("table"))
      .getAllByRole("row")
      .map((row) => Array.from(row.children, (cell) => cell.textContent));
    assert.deepEqual(cells, [
      ["Field", "This feature", "Picked feature", "Match"],
      ["residents", "5200", "5000", "80%"],
      ["area km2", "30", "12", "60%"],
    ]);

    // Closing it again leaves the map where it is.
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(within(matchItems()[1]).queryAllByRole("table").length, 0);
    assert.equal(fits.length, 1);
  });

  it("opens one match at a time", () => {
    openOn(CEDAR);
    fireEvent.click(within(matchItems()[0]).getByRole("button"));
    fireEvent.click(within(matchItems()[2]).getAllByRole("button")[0]);
    assert.equal(screen.getAllByRole("table").length, 1);
    assert.equal(within(matchItems()[0]).queryAllByRole("table").length, 0);
  });

  it("searches again from a match", () => {
    openOn(CEDAR);
    fireEvent.click(within(matchItems()[1]).getByRole("button"));
    fireEvent.click(screen.getByRole("button", { name: "Find features similar to this one" }));

    assert.deepEqual(useAppStore.getState().ui.similarFeaturesReference, {
      layerId: "towns",
      featureId: "3",
    });
    assert.equal(screen.getByTestId("similar-reference").textContent, "Dogwood");
    // Elm is one place from Dogwood on both fields; Cedar and Fir are level.
    assert.deepEqual(listed(), ["Elm", "Cedar", "Fir", "Birch", "Alder"]);
    // The new list starts closed, and the new search is the selection.
    assert.equal(screen.queryAllByRole("table").length, 0);
    assert.equal(useAppStore.getState().selectedFeatureId, "3");
    assert.equal(selection()[0], "3");
  });

  it("starts every match closed when another feature is picked from outside the panel", () => {
    openOn(CEDAR);
    fireEvent.click(within(matchItems()[1]).getByRole("button"));
    assert.equal(screen.getAllByRole("table").length, 1);

    // The Edit menu command picks the selected feature through the store.
    act(() => {
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: "1" });
    });
    assert.equal(screen.getByTestId("similar-reference").textContent, "Birch");
    // Dogwood, whose details were open, is a match of Birch's too.
    assert.equal(listed().includes("Dogwood"), true);
    assert.equal(screen.queryAllByRole("table").length, 0);
  });

  it("starts every match closed when an earlier feature is picked again", () => {
    openOn(CEDAR);
    fireEvent.click(within(matchItems()[1]).getByRole("button"));
    assert.equal(screen.getAllByRole("table").length, 1);

    const pick = (featureId: string) =>
      act(() => {
        useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId });
      });
    pick("1");
    pick(CEDAR);
    assert.equal(screen.getByTestId("similar-reference").textContent, "Cedar");
    assert.equal(screen.queryAllByRole("table").length, 0);
  });

  it("searches from the one feature selected since", () => {
    openOn(CEDAR);
    // The search's own selection is several features: nothing to switch to.
    assert.equal(useSelected().disabled, true);

    act(() => useAppStore.getState().selectFeatures([CEDAR]));
    assert.equal(useSelected().disabled, true, "the picked feature itself");

    act(() => useAppStore.getState().selectFeatures(["5", "4"]));
    assert.equal(useSelected().disabled, true, "two features, neither the picked one");

    act(() => useAppStore.getState().selectFeatures(["5"]));
    assert.equal(useSelected().disabled, false);
    fireEvent.click(useSelected());
    assert.equal(screen.getByTestId("similar-reference").textContent, "Fir");
    assert.equal(selection()[0], "5");
    assert.equal(selection().length, 6);
  });

  it("leaves the selection alone when the data changes under an open search", () => {
    openOn(CEDAR);
    // The user moves on to one row, say to edit it in the attribute table.
    act(() => useAppStore.getState().selectFeatures(["4"]));
    assert.match(panel().textContent ?? "", /Select them on the map/);

    // Elm shrinks to just above Cedar: the list re-ranks.
    act(() => {
      const rows = TOWNS.map((town) => (town.name === "Elm" ? { ...town, residents: 5100 } : town));
      useAppStore.getState().updateLayer("towns", { geojson: squares(rows) });
    });
    assert.equal(listed().indexOf("Elm") < 4, true, "Elm moved up the list");
    assert.deepEqual(selection(), ["4"], "the row being edited is still the selection");

    fireEvent.click(screen.getByRole("button", { name: "Select them on the map" }));
    assert.equal(selection().length, 6);
    assert.equal(useAppStore.getState().selectedFeatureId, CEDAR);
    assert.match(panel().textContent ?? "", /are selected on the map/);
  });

  it("leaves the selection alone when an edit changes the fields on offer", () => {
    openOn(CEDAR);
    act(() => useAppStore.getState().selectFeatures(["4"]));

    // A calculated field arrives: one more number field, ticked like the rest.
    act(() => {
      const rows = TOWNS.map((town, index) => ({ ...town, berths: (index * 5) % 7 }));
      useAppStore.getState().updateLayer("towns", { geojson: squares(rows) });
    });
    assert.equal(field(/berths/).checked, true);
    assert.deepEqual(selection(), ["4"], "the row being edited is still the selection");

    // And a field that was compared by is removed from the data.
    act(() => {
      const rows = TOWNS.map(({ residents: _residents, ...town }) => town);
      useAppStore.getState().updateLayer("towns", { geojson: squares(rows) });
    });
    assert.equal(screen.queryAllByRole("checkbox", { name: /residents/ }).length, 0);
    // By area alone: Birch and Fir are one place from Cedar, Alder and
    // Dogwood two, and level features keep the layer's order.
    assert.deepEqual(listed(), ["Birch", "Fir", "Alder", "Dogwood", "Elm"]);
    assert.deepEqual(selection(), ["4"]);
    assert.match(panel().textContent ?? "", /Select them on the map/);
  });

  it("keeps the user's own ticks through an edit, and the selection with them", () => {
    openOn(CEDAR);
    fireEvent.click(field(/kind/));
    act(() => useAppStore.getState().selectFeatures(["4"]));
    // The ticked text field turns into a number field.
    act(() => {
      const rows = TOWNS.map((town, index) => ({ ...town, kind: index }));
      useAppStore.getState().updateLayer("towns", { geojson: squares(rows) });
    });
    assert.equal(field(/kind/).checked, true);
    assert.deepEqual(selection(), ["4"]);
  });

  it("selects again when the same feature is picked anew", () => {
    openOn(CEDAR);
    act(() => useAppStore.getState().selectFeatures([CEDAR]));
    assert.match(panel().textContent ?? "", /Select them on the map/);
    // The Edit menu command, run again with the picked feature selected.
    act(() =>
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: CEDAR }),
    );
    assert.equal(selection().length, 6);
    assert.match(panel().textContent ?? "", /are selected on the map/);
  });

  it("says the matches are selected only while they are the selection", () => {
    openOn(CEDAR);
    assert.match(panel().textContent ?? "", /are selected on the map/);

    // As many features, but not the same ones.
    act(() => useAppStore.getState().selectFeatures(["0", "1", "2", "3", "4", "4"]));
    assert.doesNotMatch(panel().textContent ?? "", /are selected on the map/);
    fireEvent.click(screen.getByRole("button", { name: "Select them on the map" }));
    assert.match(panel().textContent ?? "", /are selected on the map/);

    // The same ids, selected on another layer.
    act(() => {
      const store = useAppStore.getState();
      store.addLayer(
        geojsonLayer({ id: "buoys", name: "Buoys", geojson: squares(TOWNS.map(() => ({}))) }),
      );
      store.selectLayer("buoys");
      store.selectFeatures(["2", "1", "3", "0", "5", "4"]);
    });
    assert.doesNotMatch(panel().textContent ?? "", /are selected on the map/);
    fireEvent.click(screen.getByRole("button", { name: "Select them on the map" }));
    assert.equal(useAppStore.getState().selectedLayerId, "towns");
  });

  it("works a layer out once while open, and lets go of it when closed", () => {
    const { rows, reads } = countingTowns();
    openOn("0", rows);
    assert.equal(reads(), 2, "once for the fields' kinds, once to rank the field");

    // Another count, another feature: the standings are remembered.
    fireEvent.change(screen.getByLabelText("Results to show"), { target: { value: "25" } });
    act(() =>
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: "1" }),
    );
    assert.equal(matchItems().length, 25);
    assert.equal(reads(), 2);

    fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    act(() =>
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: "0" }),
    );
    assert.equal(reads(), 4, "worked out afresh once reopened");
  });

  it("lets go of a layer's old features when an edit replaces them", () => {
    const { rows, reads } = countingTowns();
    openOn("0", rows);
    const before = useAppStore.getState().layers.find((layer) => layer.id === "towns")?.geojson;
    assert.ok(before);
    assert.equal(reads(), 2);

    // An edit: the store replaces the layer's features.
    act(() => {
      const edited = rows.slice(0, 29).map((town) => ({ ...town }));
      useAppStore.getState().updateLayer("towns", { geojson: squares(edited) });
    });
    assert.equal(matchItems().length, 10);
    assert.equal(reads(), 2);
    // Undo brings the old features back. Nothing was kept for them, so an
    // undo history full of edits holds no standings: they are worked out anew.
    act(() => {
      useAppStore.getState().updateLayer("towns", { geojson: before });
    });
    assert.equal(reads(), 4);
  });

  it("does not search again when only the layer's look changes", () => {
    openOn(CEDAR);
    act(() => useAppStore.getState().selectFeatures(["4"]));
    act(() => useAppStore.getState().setLayerOpacity("towns", 0.4));
    act(() => useAppStore.getState().setLayerVisibility("towns", false));
    assert.deepEqual(selection(), ["4"]);
    assert.deepEqual(listed(), ["Birch", "Dogwood", "Alder", "Fir", "Elm"]);
  });

  it("selects the layer of the picked feature when another layer is active", () => {
    act(() => {
      const store = useAppStore.getState();
      store.addLayer(
        geojsonLayer({ id: "roads", name: "Roads", geojson: squares([{ n: 1 }, { n: 2 }]) }),
      );
      store.addLayer(geojsonLayer({ id: "towns", name: "Harbour towns", geojson: squares(TOWNS) }));
      store.selectLayer("roads");
      store.selectFeatures(["0"]);
      store.setSimilarFeaturesOpen(true, { layerId: "towns", featureId: CEDAR });
    });
    renderPanel();
    assert.equal(useAppStore.getState().selectedLayerId, "towns");
    assert.equal(selection().length, 6);
  });

  it("notes a match compared on fewer fields than were ticked", () => {
    openOn("0", [
      { name: "Ref", a: 10, b: 10 },
      { name: "Full", a: 20, b: 20 },
      { name: "Half", a: 20 },
      { name: "Far", a: 30, b: 30 },
    ]);
    const [full, half] = matchText();
    assert.match(full, /Full/);
    assert.doesNotMatch(full, /Compared on/);
    // Level with Full on the one field it can be compared on, so listed after it.
    assert.match(half, /Half/);
    assert.match(half, /Compared on 1 of 2 fields: it has no value for the rest\./);

    fireEvent.click(within(matchItems()[1]).getByRole("button"));
    const cells = within(within(matchItems()[1]).getByRole("table"))
      .getAllByRole("row")
      .map((row) => Array.from(row.children, (cell) => cell.textContent));
    assert.deepEqual(cells.slice(1), [
      ["a", "20", "10", "50%"],
      ["b", "No value", "10", "–"],
    ]);
  });

  it("says so when the picked feature has no value for a ticked field", () => {
    openOn("2", [
      { name: "Ref", a: 10, b: 10 },
      { name: "Full", a: 20, b: 20 },
      { name: "Half", a: 20 },
      { name: "Far", a: 30, b: 30 },
    ]);
    // b is ticked but cannot be compared from Half.
    const uncomparable = screen.getByRole("checkbox", {
      name: "b",
      description: /^Number.* No value$/,
    }) as HTMLInputElement;
    assert.equal(uncomparable.checked, true);
    assert.deepEqual(
      matchText().map((text) => /Compared on/.test(text)),
      [false, false, false],
    );

    fireEvent.click(field(/^a$/));
    assert.match(
      panel().textContent ?? "",
      /The picked feature has no value for the fields ticked/,
    );
    assert.equal(matchItems().length, 0);
  });

  it("prints no value for a field the picked feature lacks, whatever it is called", () => {
    // "Constructor" is Spanish for builder; every object has one of its own.
    openOn("2", [
      { name: "Muelle Norte", constructor: "Obras Marea", berths: 4 },
      { name: "Muelle Sur", constructor: "Hermanos Cala", berths: 9 },
      { name: "Muelle Viejo", berths: 6 },
    ]);
    // Muelle Viejo has no builder on record.
    const row = screen.getByRole("checkbox", { name: "constructor" }).closest("label");
    assert.match(row?.textContent ?? "", /constructorNo value$/);
    assert.doesNotMatch(panel().innerHTML, /native code/);

    // Seen from a wharf that has one, it is compared on the berths alone.
    act(() =>
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: "0" }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "constructor" }));
    assert.deepEqual(listed(), ["Muelle Viejo", "Muelle Sur"]);
    assert.deepEqual(shares(), ["50%", "0%"]);
    fireEvent.click(within(matchItems()[0]).getByRole("button"));
    const cells = within(within(matchItems()[0]).getByRole("table"))
      .getAllByRole("row")
      .map((row) => Array.from(row.children, (cell) => cell.textContent));
    assert.deepEqual(cells.slice(1), [
      ["constructor", "No value", "Obras Marea", "–"],
      ["berths", "6", "4", "50%"],
    ]);
    assert.doesNotMatch(panel().innerHTML, /native code/);
  });

  it("marks a ticked field the picked feature holds only a list for", () => {
    const berths = (name: string) => screen.getByRole("checkbox", { name }).closest("label");
    openOn("0", [
      { name: "Muelle Norte", berths: 4, cargo: ["grain", "salt"] },
      { name: "Muelle Sur", berths: 9, cargo: "grain" },
      { name: "Muelle Viejo", berths: 6, cargo: "salt" },
    ]);
    // The list prints like it does in the popup while the field is not ticked.
    assert.match(berths("cargo")?.textContent ?? "", /grain/);
    fireEvent.click(screen.getByRole("checkbox", { name: "cargo" }));
    // Ticked, it cannot be compared with text, so the search goes by the rest.
    assert.match(berths("cargo")?.textContent ?? "", /cargoNo value$/);
    assert.match(berths("berths")?.textContent ?? "", /berths4$/);
    assert.deepEqual(listed(), ["Muelle Viejo", "Muelle Sur"]);
    assert.doesNotMatch(panel().textContent ?? "", /Compared on/);
  });

  it("asks for a tick when an edit leaves no number field", () => {
    openOn("0", [
      { name: "Ref", a: 10, b: 1 },
      { name: "Other", b: 2 },
      { name: "Another", b: 3 },
    ]);
    // `a` holds one value, so it is not offered; `b` is the one number field.
    assert.deepEqual(listed().length, 2);
    act(() => {
      useAppStore.getState().updateLayer("towns", {
        geojson: squares([
          { name: "Ref", b: 1, c: "x" },
          { name: "Other", c: "y" },
          { name: "Another", b: 1 },
        ]),
      });
    });
    // Now only `c` tells features apart, and nothing is ticked by default.
    assert.match(panel().textContent ?? "", /Tick at least one field to compare by\./);
  });

  it("explains a layer with no field that tells its features apart", () => {
    openOn("0", [{ country: "Elbonia" }, { country: "Elbonia" }]);
    assert.match(panel().textContent ?? "", /no field to compare by/);
    assert.equal(screen.queryAllByRole("checkbox").length, 0);
    assert.deepEqual(selection(), ["0"], "the picked feature alone");
  });

  it("names a feature by its id when it has no name", () => {
    const rows = [{ n: 1 }, { n: 2 }, { n: 3 }];
    openOn("b", rows, { geojson: squares(rows, ["a", "b", "c"]) });
    assert.equal(screen.getByTestId("similar-reference").textContent, "Feature b");
    assert.deepEqual(listed(), ["Feature a", "Feature c"]);
    assert.deepEqual(selection(), ["b", "a", "c"]);
  });

  it("words fields and values the way the layer's popup does", () => {
    openOn(CEDAR, TOWNS, {
      popup: {
        titleField: "kind",
        fields: [
          { field: "residents", label: "Residents", kind: "number", format: { thousands: true } },
        ],
      },
    });
    assert.equal(screen.getByTestId("similar-reference").textContent, "ferry");
    const residents = screen.getByRole("checkbox", {
      name: "Residents",
      description: /5,000$/,
    }) as HTMLInputElement;
    assert.equal(residents.checked, true);
    assert.match(matchText()[1], /Closest on: Residents 5,200/);
  });

  it("leaves a hidden field out of the list", () => {
    openOn(CEDAR, TOWNS, { fieldVisibility: { residents: "hidden" } });
    assert.equal(screen.queryAllByRole("checkbox", { name: /residents/ }).length, 0);
    assert.equal(field(/area km2/).checked, true);
    assert.doesNotMatch(panel().textContent ?? "", /5000/);
  });

  it("explains a layer that holds only the features in view", () => {
    openOn(CEDAR, TOWNS, { metadata: { viewportLoading: true } });
    assert.match(panel().textContent ?? "", /loads only the features in view/);
    assert.equal(matchItems().length, 0);
    assert.deepEqual(selection(), []);
  });

  it("explains a warehouse layer that queries again as the map moves", () => {
    openOn(CEDAR, TOWNS, { metadata: warehouse({ autoViewportRefresh: true }) });
    assert.match(panel().textContent ?? "", /loads only the features in view/);
    assert.equal(matchItems().length, 0);
    assert.deepEqual(selection(), []);
  });

  it("searches a warehouse layer that holds the rows of one query", () => {
    openOn(CEDAR, TOWNS, { metadata: warehouse({}) });
    assert.equal(matchItems().length, 5);
    assert.doesNotMatch(panel().textContent ?? "", /loaded in part|features in view/);
  });

  it("explains a layer whose features are not loaded", () => {
    openOn(CEDAR, TOWNS, { geojson: undefined });
    assert.match(panel().textContent ?? "", /features are not loaded into GeoLibre/);
    assert.equal(screen.getByTestId("similar-reference").textContent, "Feature 2");
  });

  it("notes a layer that was loaded in part", () => {
    openOn(CEDAR, TOWNS, { metadata: { truncated: true } });
    assert.equal(matchItems().length, 5);
    assert.match(panel().textContent ?? "", /loaded in part/);
  });

  it("notes an Iceberg or warehouse layer that stopped at its cap", () => {
    openOn(CEDAR, TOWNS, { metadata: { icebergTruncated: true } });
    assert.match(panel().textContent ?? "", /loaded in part/);

    act(() => {
      useAppStore.getState().updateLayer("towns", { metadata: warehouse({ truncated: true }) });
    });
    assert.equal(matchItems().length, 5);
    assert.match(panel().textContent ?? "", /loaded in part/);

    act(() => useAppStore.getState().updateLayer("towns", { metadata: {} }));
    assert.doesNotMatch(panel().textContent ?? "", /loaded in part/);
  });

  it("searches a layer held as a packed batch, and says the map draws no highlight", () => {
    const batch = featureCollectionToGeoArrow(squares(TOWNS), { columnar: true });
    assert.ok(batch, "the towns pack into a batch");
    const { fits } = openOn(CEDAR, TOWNS, { geojson: undefined, geoarrow: batch });
    assert.deepEqual(listed(), ["Birch", "Dogwood", "Alder", "Fir", "Elm"]);
    assert.deepEqual(shares(), ["80%", "70%", "60%", "60%", "50%"]);
    // The features are selected all the same, for the table and for export.
    assert.deepEqual(useAppStore.getState().selectedFeatureIds, ["2", "1", "3", "0", "5", "4"]);
    assert.match(panel().textContent ?? "", /does not highlight a selection on this layer/);
    assert.doesNotMatch(panel().textContent ?? "", /are selected on the map/);
    // Opening a result still moves the map to it.
    fireEvent.click(within(matchItems()[1]).getByRole("button", { name: /Dogwood/ }));
    assert.deepEqual(fits, [[12, 0, 14, 2]]);
  });

  it("notes that a filtered layer's hidden features are compared too", () => {
    openOn(CEDAR, TOWNS, { filterExpression: ["==", ["get", "name"], "Cedar"] });
    // The filter hides every town but the picked one; they are still listed.
    assert.equal(matchItems().length, 5);
    assert.match(panel().textContent ?? "", /features hidden on the map are compared too/);
  });

  it("notes the Time Slider's window and an embedding page's filter the same way", () => {
    openOn(CEDAR, TOWNS, { timeFilter: ["<", ["get", "residents"], 1000] });
    assert.equal(matchItems().length, 5);
    assert.match(panel().textContent ?? "", /features hidden on the map are compared too/);

    act(() => {
      useAppStore.getState().updateLayer("towns", {
        timeFilter: undefined,
        embedFilter: ["==", ["get", "kind"], "ferry"],
      });
    });
    assert.match(panel().textContent ?? "", /features hidden on the map are compared too/);

    act(() => useAppStore.getState().updateLayer("towns", { embedFilter: undefined }));
    assert.doesNotMatch(panel().textContent ?? "", /hidden on the map/);
  });

  it("says nothing about filters on a layer without one", () => {
    openOn(CEDAR);
    assert.doesNotMatch(panel().textContent ?? "", /filter/);
  });

  it("says so when the picked feature leaves its layer", () => {
    openOn("5");
    act(() => {
      useAppStore.getState().updateLayer("towns", { geojson: squares(TOWNS.slice(0, 5)) });
    });
    assert.match(panel().textContent ?? "", /no longer in its layer/);
    assert.equal(matchItems().length, 0);
  });

  it("asks for a feature again when its layer is removed", () => {
    openOn(CEDAR);
    act(() => useAppStore.getState().removeLayer("towns"));
    assert.match(panel().textContent ?? "", /None yet/);
    assert.equal(matchItems().length, 0);
  });

  it("forgets the picked feature when closed, and keeps the selection", () => {
    openOn(CEDAR);
    fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    assert.equal(screen.queryAllByRole("dialog").length, 0);
    const state = useAppStore.getState();
    assert.equal(state.ui.similarFeaturesOpen, false);
    assert.equal(state.ui.similarFeaturesReference, null);
    assert.equal(state.selectedFeatureIds.length, 6);
  });

  it("selects again when reopened on the same feature", () => {
    openOn(CEDAR);
    fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    act(() => useAppStore.getState().selectFeatures([]));
    act(() =>
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: CEDAR }),
    );
    assert.equal(selection().length, 6);
  });

  it("keeps the fields ticked for the next feature of the same layer", () => {
    openOn(CEDAR);
    fireEvent.click(field(/kind/));
    fireEvent.click(field(/area km2/));
    act(() =>
      useAppStore.getState().setSimilarFeaturesOpen(true, { layerId: "towns", featureId: "0" }),
    );
    assert.equal(screen.getByTestId("similar-reference").textContent, "Alder");
    assert.equal(field(/kind/).checked, true);
    assert.equal(field(/area km2/).checked, false);
  });

  it("starts another layer from its own number fields", () => {
    openOn(CEDAR);
    fireEvent.click(field(/kind/));
    act(() => {
      const store = useAppStore.getState();
      store.addLayer(
        geojsonLayer({
          id: "ships",
          name: "Ships",
          geojson: squares([
            { name: "Wren", kind: "tug", length: 20 },
            { name: "Heron", kind: "ferry", length: 90 },
            { name: "Gull", kind: "tug", length: 25 },
          ]),
        }),
      );
      store.setSimilarFeaturesOpen(true, { layerId: "ships", featureId: "0" });
    });
    assert.equal(field(/length/).checked, true);
    assert.equal(field(/kind/).checked, false);
    assert.deepEqual(listed(), ["Gull", "Heron"]);
  });
});

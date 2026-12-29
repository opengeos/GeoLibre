import { act, fireEvent, render, screen, useAppStore, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import type { FeatureCollection } from "geojson";
import {
  STROKE_DASH_PRESETS,
  clearVectorDatasets,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  type GeoLibreLayer,
  type PopupFieldConfig,
} from "@geolibre/core";
import { geojsonLayer } from "./helpers/layer-fixtures";

// Loaded after the harness so its CSS imports and Vite globals are handled.
const { StylePanel } = await import("../apps/geolibre-desktop/src/components/panels/StylePanel");

const polygons: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "Block A", area: 12 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    },
  ],
};

/**
 * Render the Style panel expanded (controlled `collapsed={false}`; standalone
 * it starts collapsed) with no map behind it.
 */
function renderStylePanel() {
  return render(
    createElement(StylePanel, {
      mapControllerRef: { current: null },
      onResizeStart: () => {},
      collapsed: false,
      onCollapsedChange: () => {},
    }),
  );
}

function selectPolygonLayer() {
  useAppStore.setState({
    layers: [
      geojsonLayer({ id: "blocks", name: "Blocks", geojson: polygons }),
      geojsonLayer({ id: "other", name: "Other" }),
    ],
    selectedLayerId: "blocks",
  });
}

/** A fresh copy of the default layer style. */
function style0() {
  return { ...geojsonLayer().style };
}

function style(id: string) {
  const layer = useAppStore.getState().layers.find((entry) => entry.id === id);
  assert.ok(layer, `no layer ${id}`);
  return layer.style;
}

function input(label: string): HTMLInputElement {
  return screen.getByLabelText(label) as HTMLInputElement;
}

/** Made-up towns. One column name has a space, as imported columns often do. */
function towns(count = 3): FeatureCollection {
  const named = ["Alder", "Birch", "Cedar"];
  return {
    type: "FeatureCollection",
    features: Array.from({ length: count }, (_, index) => ({
      type: "Feature",
      properties: {
        name: named[index] ?? `Town ${index + 1}`,
        "Total residents": 100 + index * 7,
      },
      geometry: { type: "Point", coordinates: [index % 60, Math.floor(index / 60)] },
    })),
  };
}

/**
 * Select a layer that keeps its features out of the store, the way a large
 * import does: the layer record carries no `geojson`, only the handle of a
 * GeoArrow batch in the dataset registry.
 */
function selectOutOfStoreLayer(collection = towns(), patch: Partial<GeoLibreLayer> = {}) {
  const batch = featureCollectionToGeoArrow(collection, { columnar: true });
  assert.ok(batch, "the towns did not pack into a batch");
  useAppStore.setState({
    layers: [
      geojsonLayer({
        id: "towns",
        name: "Towns",
        geojson: undefined,
        datasetId: registerVectorDataset(batch),
        ...patch,
      }),
    ],
    selectedLayerId: "towns",
  });
}

/** Open the Expression Builder on the popup designer's title expression. */
function openPopupTitleBuilder(): HTMLElement {
  const designer = screen.getByTestId("popup-section");
  // Title expression first, body expression second.
  const [title] = within(designer).getAllByRole("button", { name: "Open expression builder" });
  fireEvent.click(title);
  return screen.getByRole("dialog");
}

afterEach(() => {
  clearVectorDatasets();
});

/** Select the polygon layer with a designed popup, and return a reader of its saved fields. */
function selectLayerWithPopupFields(fields: PopupFieldConfig[]) {
  useAppStore.setState({
    layers: [geojsonLayer({ id: "blocks", name: "Blocks", geojson: polygons, popup: { fields } })],
    selectedLayerId: "blocks",
  });
  return () => useAppStore.getState().layers[0]?.popup?.fields;
}

describe("StylePanel", () => {
  it("shows the selected layer's name and current style values", () => {
    selectPolygonLayer();
    renderStylePanel();

    assert.equal(screen.getByText(/^Style - /).textContent, "Style - Blocks");
    assert.equal(input("Fill color").value, style("blocks").fillColor);
    assert.equal(input("Outline color").value, style("blocks").strokeColor);
    assert.equal(Number(input("Fill opacity").value), style("blocks").fillOpacity);
    assert.equal(Number(input("Stroke width").value), style("blocks").strokeWidth);
  });

  it("writes a new fill color to the selected layer only", () => {
    selectPolygonLayer();
    const otherBefore = structuredClone(style("other"));
    renderStylePanel();

    fireEvent.change(input("Fill color"), { target: { value: "#ff0000" } });

    assert.equal(style("blocks").fillColor, "#ff0000");
    assert.equal(input("Fill color").value, "#ff0000");
    assert.deepEqual(style("other"), otherBefore);
  });

  it("coalesces a fill color drag into one store write per frame", async () => {
    selectPolygonLayer();
    const before = style("blocks").fillColor;
    renderStylePanel();
    let writes = 0;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.layers !== previous.layers) writes++;
    });

    // A native picker streams an `input` event per pointer move (issue #3162).
    for (const color of ["#110000", "#220000", "#330000"]) {
      fireEvent.input(input("Fill color"), { target: { value: color } });
    }
    // The swatch follows the drag at once; the store waits for the frame.
    assert.equal(input("Fill color").value, "#330000");
    assert.equal(style("blocks").fillColor, before);

    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));

    assert.equal(style("blocks").fillColor, "#330000");
    assert.equal(writes, 1);
    assert.equal(input("Fill color").value, "#330000");
    unsubscribe();
  });

  it("drops an unsent drag color when the fill color changes elsewhere", async () => {
    selectPolygonLayer();
    renderStylePanel();

    fireEvent.input(input("Fill color"), { target: { value: "#110000" } });
    // A pasted style or an undo lands before the drag's frame.
    act(() => {
      useAppStore.getState().setLayerStyle("blocks", { fillColor: "#00ff00" });
    });
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));

    assert.equal(style("blocks").fillColor, "#00ff00");
    assert.equal(input("Fill color").value, "#00ff00");
  });

  it("writes a typed fill opacity to the store", () => {
    selectPolygonLayer();
    renderStylePanel();

    fireEvent.change(input("Fill opacity"), { target: { value: "0.25" } });

    assert.equal(style("blocks").fillOpacity, 0.25);
  });

  it("drops Custom once a preset is applied elsewhere while the custom field is open", () => {
    selectPolygonLayer();
    renderStylePanel();

    fireEvent.change(screen.getByLabelText("Line style"), { target: { value: "custom" } });
    assert.equal((screen.getByLabelText("Line style") as HTMLSelectElement).value, "custom");

    act(() => {
      useAppStore.getState().setLayerStyle("blocks", {
        strokeDash: [...STROKE_DASH_PRESETS.dotted],
      });
    });

    assert.equal((screen.getByLabelText("Line style") as HTMLSelectElement).value, "dotted");

    // Custom was opened for the dashed seed; applying Dashed again from
    // elsewhere shows Dashed, not the stale Custom.
    act(() => {
      useAppStore.getState().setLayerStyle("blocks", {
        strokeDash: [...STROKE_DASH_PRESETS.dashed],
      });
    });
    assert.equal((screen.getByLabelText("Line style") as HTMLSelectElement).value, "dashed");
  });

  it("steps stroke width with the increase button", () => {
    selectPolygonLayer();
    const before = style("blocks").strokeWidth;
    renderStylePanel();

    fireEvent.click(screen.getByRole("button", { name: "Increase Stroke width" }));

    // The Stroke width input steps by 0.5.
    assert.equal(style("blocks").strokeWidth, before + 0.5);
  });

  it("marks a fill transparent from its checkbox", () => {
    selectPolygonLayer();
    renderStylePanel();

    // ColorField renders the swatch in its own wrapper next to the checkbox,
    // so the swatch's grandparent is the field holding this color's checkbox.
    const fillField = input("Fill color").parentElement?.parentElement;
    assert.ok(fillField, "fill color field not found");
    fireEvent.click(within(fillField).getByLabelText("Transparent"));

    assert.equal(style("blocks").fillColor, "transparent");
  });

  it("draws arrows by a value field, scaled to the field's data", () => {
    const geojson = towns();
    const changes = [4, -23.71, 0.5];
    geojson.features.forEach((feature, index) => {
      feature.properties = { change: changes[index], from: 90 * index };
    });
    useAppStore.setState({
      layers: [geojsonLayer({ id: "towns", name: "Towns", geojson })],
      selectedLayerId: "towns",
    });
    renderStylePanel();
    const select = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });

    select("Derived geometry", "arrow");
    // A point's size and the other generators' colors say nothing about arrows.
    assert.equal(screen.queryByLabelText("Generated fill color"), null);
    select("Value field", "change");
    assert.equal(style("towns").geometryGeneratorArrowProperty, "change");
    assert.equal(style("towns").geometryGeneratorArrowMaxValue, 25);

    // Any scale can be typed, however far from the one the data gave.
    const scale = input("Longest at value");
    for (const [value, stored] of [
      ["12.5", 12.5],
      ["0", 12.5],
      ["0.04", 0.04],
      ["3000", 3000],
    ] as const) {
      fireEvent.change(scale, { target: { value } });
      assert.equal(style("towns").geometryGeneratorArrowMaxValue, stored, value);
    }
    fireEvent.change(scale, { target: { value: "0" } });
    fireEvent.blur(scale);
    assert.equal(scale.value, "3000", "no arrow can stand for zero");
    // The buttons change the second digit, whatever the size of the number.
    for (const [value, raised] of [
      ["0.00000004", 0.000000041],
      ["30000000000000", 31000000000000],
      ["3000", 3100],
    ] as const) {
      fireEvent.change(scale, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Increase Longest at value" }));
      assert.equal(style("towns").geometryGeneratorArrowMaxValue, raised);
    }

    assert.equal(screen.queryByLabelText(/^Bearing field/), null);
    select("Direction", "bearing");
    select("Bearing field (degrees from north)", "from");
    fireEvent.click(screen.getByLabelText(/^Bearings say where it comes from/));
    assert.equal(style("towns").geometryGeneratorArrowBearingProperty, "from");
    assert.equal(style("towns").geometryGeneratorArrowBearingFrom, true);
  });

  it("switches to the newly selected layer", () => {
    selectPolygonLayer();
    renderStylePanel();

    act(() => {
      useAppStore.getState().selectLayer("other");
    });

    assert.equal(screen.getByText(/^Style - /).textContent, "Style - Other");
  });

  it("offers the layer's attribute fields as popup title choices", () => {
    selectPolygonLayer();
    renderStylePanel();

    const titleField = screen.getByLabelText("Title field") as HTMLSelectElement;
    // "Layer name" (the empty value) first, then the fields sorted by name.
    assert.deepEqual(
      [...titleField.options].map((option) => option.value),
      ["", "area", "name"],
    );
  });

  it("offers a rank on a number popup field and saves the order chosen", () => {
    const savedFields = selectLayerWithPopupFields([
      { field: "name" },
      { field: "area", kind: "number" },
    ]);
    renderStylePanel();

    // One control, though the popup has two fields: only a number ranks.
    const rank = screen.getByLabelText("Rank in layer") as HTMLSelectElement;
    assert.deepEqual(
      [...rank.options].map((option) => [option.value, option.textContent]),
      [
        ["", "No rank"],
        ["highest", "Highest is 1st"],
        ["lowest", "Lowest is 1st"],
      ],
    );
    assert.equal(rank.value, "");
    assert.equal(screen.queryByText(/12th highest of 67/), null);

    fireEvent.change(rank, { target: { value: "lowest" } });
    assert.deepEqual(savedFields(), [
      { field: "name" },
      { field: "area", kind: "number", rank: "lowest" },
    ]);
    assert.equal((screen.getByLabelText("Rank in layer") as HTMLSelectElement).value, "lowest");
    // Choosing an order explains what the popup will now show.
    assert.ok(screen.getByText(/12th highest of 67/));

    fireEvent.change(screen.getByLabelText("Rank in layer"), { target: { value: "" } });
    // "No rank" removes the setting rather than saving an empty one.
    assert.deepEqual(savedFields(), [{ field: "name" }, { field: "area", kind: "number" }]);
  });

  it("drops a popup field's rank once the field is no longer a number", () => {
    const savedFields = selectLayerWithPopupFields([
      { field: "area", kind: "number", format: { thousands: true }, rank: "highest" },
    ]);
    renderStylePanel();
    assert.equal((screen.getByLabelText("Rank in layer") as HTMLSelectElement).value, "highest");

    // A change to the field that leaves it a number keeps the rank.
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Area" } });
    assert.deepEqual(savedFields(), [
      {
        field: "area",
        label: "Area",
        kind: "number",
        format: { thousands: true },
        rank: "highest",
      },
    ]);

    fireEvent.change(screen.getByLabelText("Value type"), { target: { value: "text" } });
    assert.deepEqual(savedFields(), [{ field: "area", label: "Area", kind: "text" }]);
    assert.equal(screen.queryByLabelText("Rank in layer"), null);
  });

  it("clears a rank order it does not know on the field's next edit", () => {
    // A hand-edited project. The control can only show the order as "No
    // rank", so the saved field says the same once it is touched.
    const savedFields = selectLayerWithPopupFields([
      { field: "area", kind: "number", rank: "top" as PopupFieldConfig["rank"] },
    ]);
    renderStylePanel();
    assert.equal((screen.getByLabelText("Rank in layer") as HTMLSelectElement).value, "");

    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Area" } });
    assert.deepEqual(savedFields(), [{ field: "area", label: "Area", kind: "number" }]);
  });

  it("ties the rank control to the hint that explains a chosen order", () => {
    selectLayerWithPopupFields([{ field: "area", kind: "number", rank: "highest" }]);
    renderStylePanel();

    const hintId = screen.getByLabelText("Rank in layer").getAttribute("aria-describedby");
    assert.ok(hintId, "the rank control names no hint");
    assert.match(document.getElementById(hintId)?.textContent ?? "", /where the value stands/);

    fireEvent.change(screen.getByLabelText("Rank in layer"), { target: { value: "" } });
    assert.equal(screen.getByLabelText("Rank in layer").getAttribute("aria-describedby"), null);
    assert.equal(document.getElementById(hintId), null);
  });

  it("names the rank hint with a single id when the field name has a space", () => {
    // aria-describedby is a space-separated list of ids, so a raw "Total
    // Population" would name two ids and the hint would never be announced.
    selectLayerWithPopupFields([{ field: "Total Population", kind: "number", rank: "highest" }]);
    renderStylePanel();

    const hintId = screen.getByLabelText("Rank in layer").getAttribute("aria-describedby");
    assert.ok(hintId && !/\s/.test(hintId), `expected one id, got ${hintId}`);
    assert.match(document.getElementById(hintId)?.textContent ?? "", /where the value stands/);
  });

  it("offers no rank on a layer that holds only the features in view", () => {
    // An ArcGIS feature layer on the MapLibre map swaps its features on every
    // pan, so there is no whole to rank against. An order set elsewhere (the
    // Python package, a project file) is left as it is.
    useAppStore.setState({
      layers: [
        geojsonLayer({
          id: "blocks",
          name: "Blocks",
          geojson: polygons,
          popup: { fields: [{ field: "area", kind: "number", rank: "highest" }] },
          metadata: { viewportLoading: true },
        }),
      ],
      selectedLayerId: "blocks",
    });
    renderStylePanel();
    assert.equal((screen.getByLabelText("Value type") as HTMLSelectElement).value, "number");
    assert.equal(screen.queryByLabelText("Rank in layer"), null);

    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Area" } });
    assert.deepEqual(useAppStore.getState().layers[0]?.popup?.fields, [
      { field: "area", label: "Area", kind: "number", rank: "highest" },
    ]);
  });

  it("designs the popup of a layer that keeps its features out of the store", () => {
    selectOutOfStoreLayer();
    renderStylePanel();

    const designer = screen.getByTestId("popup-section");
    // The fields are the batch's columns, sorted by name like any layer's.
    const titleField = within(designer).getByLabelText("Title field") as HTMLSelectElement;
    assert.deepEqual(
      [...titleField.options].map((option) => option.value),
      ["", "name", "Total residents"],
    );

    fireEvent.change(within(designer).getByLabelText("Add a field…"), {
      target: { value: "Total residents" },
    });
    fireEvent.change(within(designer).getByLabelText("Value type"), {
      target: { value: "number" },
    });
    // The whole layer is there to rank against, wherever it is held.
    fireEvent.change(within(designer).getByLabelText("Rank in layer"), {
      target: { value: "highest" },
    });

    const [layer] = useAppStore.getState().layers;
    assert.deepEqual(layer?.popup, {
      fields: [{ field: "Total residents", kind: "number", rank: "highest" }],
    });
    // Designing the popup reads the features; it does not move them into the store.
    assert.equal(layer?.geojson, undefined);
    const hintId = within(designer)
      .getByLabelText("Rank in layer")
      .getAttribute("aria-describedby");
    assert.ok(hintId && !/\s/.test(hintId), `expected one id, got ${hintId}`);
  });

  // Each case lists what the same towns give when their features are in the store.
  const classifiedTowns: { mode: string; property: string; stops: unknown[] }[] = [
    { mode: "graduated", property: "Total residents", stops: [100, 135, 170, 205, 240] },
    { mode: "categorized", property: "district", stops: ["North", "South", "East"] },
  ];
  for (const { mode, property, stops } of classifiedTowns) {
    for (const kept of ["in the store", "out of the store"]) {
      it(`applies ${mode} classes to a layer that keeps its features ${kept}`, () => {
        const collection = towns(27);
        const districts = ["North", "South", "East"];
        collection.features.forEach((feature, index) => {
          feature.properties = { ...feature.properties, district: districts[index % 3] };
        });
        // One blank in each column: it belongs to no class.
        collection.features[26].properties = { name: "Unknown" };
        if (kept === "in the store") {
          useAppStore.setState({
            layers: [geojsonLayer({ id: "towns", name: "Towns", geojson: collection })],
            selectedLayerId: "towns",
          });
        } else {
          selectOutOfStoreLayer(collection);
        }
        renderStylePanel();

        fireEvent.change(screen.getByLabelText("Style type"), { target: { value: mode } });
        fireEvent.change(screen.getByLabelText("Attribute"), { target: { value: property } });
        fireEvent.click(screen.getByRole("button", { name: "Apply style type" }));

        const applied = style("towns");
        assert.equal(applied.vectorStyleMode, mode);
        assert.equal(applied.vectorStyleProperty, property);
        assert.deepEqual(
          applied.vectorStyleStops.map((stop) => stop.value),
          stops,
        );
      });
    }
  }

  it("gives one category to values that read the same", () => {
    // MapLibre rejects a color expression that lists a label twice.
    const collection = towns(4);
    ["A", "B", " A", "A"].forEach((zone, index) => {
      collection.features[index].properties = { zone };
    });
    selectOutOfStoreLayer(collection);
    renderStylePanel();

    fireEvent.change(screen.getByLabelText("Style type"), { target: { value: "categorized" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply style type" }));
    assert.deepEqual(
      style("towns").vectorStyleStops.map((stop) => stop.value),
      ["A", "B"],
    );
  });

  it("sizes points by a value on a layer that keeps its features out of the store", () => {
    selectOutOfStoreLayer();
    renderStylePanel();

    fireEvent.click(screen.getByLabelText("Size by value"));
    fireEvent.change(screen.getByLabelText("Size field"), { target: { value: "Total residents" } });
    assert.equal(style("towns").proportionalSizeMinValue, 100);
    assert.equal(style("towns").proportionalSizeMaxValue, 114);

    // The names are all there to read, so the panel can say they are no numbers.
    fireEvent.change(screen.getByLabelText("Size field"), { target: { value: "name" } });
    assert.equal(style("towns").proportionalSizeProperty, "");
  });

  it("offers a row-oriented batch's fields to the popup designer", () => {
    // A batch carried on the layer itself, its attributes still row objects.
    const batch = featureCollectionToGeoArrow(towns());
    assert.ok(batch?.properties, "expected a row-oriented batch");
    useAppStore.setState({
      layers: [geojsonLayer({ id: "towns", name: "Towns", geojson: undefined, geoarrow: batch })],
      selectedLayerId: "towns",
    });
    renderStylePanel();

    const titleField = screen.getByLabelText("Title field") as HTMLSelectElement;
    assert.deepEqual(
      [...titleField.options].map((option) => option.value),
      ["", "name", "Total residents"],
    );
  });

  it("offers no popup designer on a layer that holds no features", () => {
    // Neither features in the store nor a batch behind the handle it names.
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "towns", name: "Towns", geojson: undefined, datasetId: "vec-ds-gone" }),
      ],
      selectedLayerId: "towns",
    });
    renderStylePanel();

    assert.equal(screen.getByText(/^Style - /).textContent, "Style - Towns");
    assert.equal(screen.queryAllByTestId("popup-section").length, 0);
  });

  it("previews a popup expression on a feature held in the store", () => {
    selectPolygonLayer();
    renderStylePanel();

    const dialog = openPopupTitleBuilder();
    within(dialog).getByText("Feature 1 of 1");
    fireEvent.change(within(dialog).getByLabelText("Expression"), {
      target: { value: '["get", "name"]' },
    });
    within(dialog).getByText('"Block A"');
    // Every feature is there to step through, so nothing is said of a sample.
    assert.equal(within(dialog).queryAllByText(/^The preview uses the first/).length, 0);
  });

  it("previews a popup expression on features held out of the store", () => {
    selectOutOfStoreLayer();
    renderStylePanel();

    const dialog = openPopupTitleBuilder();
    within(dialog).getByText("Feature 1 of 3");
    // All three of them, so the preview is not a sample of the layer.
    assert.equal(within(dialog).queryAllByText(/^The preview uses the first/).length, 0);
    // The value types behind the field badges are read from the same features.
    assert.match(within(dialog).getByTitle("Insert field name").textContent ?? "", /abc$/);
    assert.match(
      within(dialog).getByTitle("Insert field Total residents").textContent ?? "",
      /123$/,
    );

    fireEvent.change(within(dialog).getByLabelText("Expression"), {
      target: { value: '["concat", ["get", "name"], " of ", ["to-string", "@feature_count"]]' },
    });
    within(dialog).getByText('"Alder of 3"');
    fireEvent.click(within(dialog).getByRole("button", { name: "Next feature" }));
    within(dialog).getByText("Feature 2 of 3");
    within(dialog).getByText('"Birch of 3"');

    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    assert.equal(
      useAppStore.getState().layers[0]?.popup?.titleExpression,
      '["concat",["get","name"]," of ",["to-string",3]]',
    );
  });

  it("previews a large out-of-store layer on a sample, and counts all of it", () => {
    const total = 1200;
    selectOutOfStoreLayer(towns(total));
    renderStylePanel();

    const dialog = openPopupTitleBuilder();
    // The preview steps through a leading sample of the batch, not a copy of
    // every feature in it.
    const stepper = within(dialog).getByText(/^Feature 1 of \d+$/).textContent ?? "";
    const sampled = Number(stepper.replace("Feature 1 of ", ""));
    assert.ok(sampled > 0 && sampled < total, `expected a sample, got ${stepper}`);
    // The builder says so, against the layer's own count.
    within(dialog).getByText(`The preview uses the first ${sampled} of 1,200 features.`);

    // `@feature_count` is still the layer's, not the sample's.
    fireEvent.change(within(dialog).getByLabelText("Expression"), {
      target: { value: '["to-string", "@feature_count"]' },
    });
    within(dialog).getByText(`"${total}"`);
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    assert.equal(
      useAppStore.getState().layers[0]?.popup?.titleExpression,
      `["to-string",${total}]`,
    );
  });

  it("opens the Expression Builder from a 3D tileset's symbology and applies to its draft", () => {
    // A tileset has no MapLibre paint controls, so it takes the no-paint panel;
    // the builder dialog used to be drawn only in the full vector panel, so
    // this button set a target and nothing opened.
    useAppStore.setState({
      layers: [
        geojsonLayer({
          id: "buildings",
          name: "Buildings",
          type: "3d-tiles",
          source: { type: "3d-tiles", url: "https://example.test/tileset.json" },
          geojson: undefined,
          style: { ...style0(), vectorStyleMode: "expression" },
          metadata: { fields: [{ name: "height", type: "number" }] },
        }),
      ],
      selectedLayerId: "buildings",
    });
    renderStylePanel();

    assert.equal(screen.queryAllByRole("dialog").length, 0);
    fireEvent.click(screen.getByRole("button", { name: "Open expression builder" }));

    const dialog = screen.getByRole("dialog");
    within(dialog).getByText("Expression builder");
    const expression = '["case", [">", ["get", "height"], 50], "#ff0000", "#0000ff"]';
    fireEvent.change(within(dialog).getByLabelText("Expression"), {
      target: { value: expression },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));

    assert.equal(screen.queryAllByRole("dialog").length, 0);
    // The builder re-serializes the expression compactly on apply.
    assert.deepEqual(
      JSON.parse((screen.getByLabelText("Color expression") as HTMLTextAreaElement).value),
      JSON.parse(expression),
    );
  });
});

describe("StylePanel raster controls", () => {
  it("holds the panel's place while the raster controls load, then shows them", async () => {
    useAppStore.setState({
      layers: [
        {
          ...geojsonLayer({ id: "tiles", name: "Relief", geojson: undefined }),
          type: "raster",
          source: { type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.png"] },
        },
      ],
      selectedLayerId: "tiles",
    });
    renderStylePanel();
    // The heading and the collapse button are there before the controls are.
    assert.ok(screen.getByText("Style - Relief"));
    const collapse = screen.getByRole("button", { name: "Collapse style" });
    act(() => collapse.focus());
    assert.equal(screen.queryByRole("button", { name: "Reset" }), null);

    assert.ok(await screen.findByRole("button", { name: "Reset" }, { timeout: 10_000 }));
    assert.equal(document.activeElement, collapse, "loading the controls moved the focus");
    assert.ok(screen.getByText("Style - Relief"));
  });
});

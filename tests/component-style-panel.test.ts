import { act, fireEvent, render, screen, useAppStore, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { FeatureCollection } from "geojson";
import { STROKE_DASH_PRESETS, type PopupFieldConfig } from "@geolibre/core";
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

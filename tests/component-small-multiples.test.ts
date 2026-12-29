import { fireEvent, render, screen, useAppStore, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  type GeoLibreLayer,
  type LayerQuickFilter,
} from "@geolibre/core";
import { createElement } from "react";

const { MapGrid } = await import("../apps/geolibre-desktop/src/components/layout/MapGrid");
const { SmallMultiplesDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/SmallMultiplesDialog");

/** Three parks, two schools and a shop, built in sixteen different years. */
function places(patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  const kinds = ["Park", "Park", "Park", "School", "School", "Shop"];
  return {
    id: "places",
    name: "Places",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: {
      ...DEFAULT_LAYER_STYLE,
      vectorStyleMode: "categorized",
      vectorStyleProperty: "kind",
      vectorStyleStops: [{ value: "Park", color: "#00ff00", label: "Green space" }],
    },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: Array.from({ length: 32 }, (_, i) => ({
        type: "Feature",
        id: i,
        geometry: { type: "Point", coordinates: [i / 100, 0] },
        properties: { kind: kinds[i % kinds.length], year: 2005 + (i % 16) },
      })),
    },
    ...patch,
  };
}

function openDialog(): void {
  render(
    createElement(SmallMultiplesDialog, {
      open: true,
      onOpenChange: () => {},
      mapControllerRef: { current: null },
      mapReadyGeneration: 0,
    }),
  );
}

const boxes = () => screen.getAllByRole("checkbox") as HTMLInputElement[];
const labelOf = (box: HTMLInputElement) => box.closest("label")?.textContent ?? "";
const button = (name: RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const field = () => screen.getByLabelText("Field") as HTMLSelectElement;
const paneFilters = () =>
  useAppStore.getState().secondaryMapViews.map((pane) => pane.layerFilters?.places?.[0]);

describe("SmallMultiplesDialog", () => {
  beforeEach(() => useAppStore.setState({ layers: [places()], selectedLayerId: "places" }));

  it("offers a map per class of the field the layer is colored by", () => {
    openDialog();
    assert.equal(field().value, "kind");
    assert.deepEqual(boxes().map(labelOf), ["Green space17", "School10", "Shop5"]);

    fireEvent.click(boxes()[1]);
    fireEvent.click(button(/Show 3 maps/));
    assert.deepEqual(
      paneFilters().map((filter) => filter?.values),
      [["Park"], ["Shop"]],
    );
    assert.equal(useAppStore.getState().mapLayout.syncView, true);
  });

  it("starts with the latest twelve years and frees a place when one is cleared", () => {
    openDialog();
    fireEvent.change(field(), { target: { value: "year" } });
    assert.equal(boxes().length, 16);
    assert.deepEqual(
      boxes().map((box) => box.checked),
      Array.from({ length: 16 }, (_, i) => i >= 4),
    );
    assert.equal(boxes()[0].disabled, true);
    assert.equal(screen.queryByRole("button", { name: "Select all" }), null);

    fireEvent.click(boxes()[15]);
    assert.equal(boxes()[0].disabled, false);
    fireEvent.click(boxes()[0]);
    fireEvent.click(button(/Show 13 maps/));
    assert.deepEqual(
      paneFilters().map((filter) => filter?.values?.[0]),
      [2005, ...Array.from({ length: 11 }, (_, i) => 2009 + i)],
    );
  });

  it("starts from the maps shown now", () => {
    const shop: LayerQuickFilter = {
      id: "f",
      field: "kind",
      kind: "categorical",
      values: ["Shop"],
    };
    useAppStore.setState({
      layers: [places({ id: "other", name: "Other" }), places()],
      selectedLayerId: "other",
    });
    useAppStore.getState().setSmallMultiples("places", [shop]);
    openDialog();
    assert.equal((screen.getByLabelText("Layer") as HTMLSelectElement).value, "places");
    assert.deepEqual(
      boxes().map((box) => box.checked),
      [false, false, true],
    );
  });

  it("keeps the shown years when no loaded feature has the field", () => {
    useAppStore.getState().setSmallMultiples("places", [
      {
        id: "f",
        field: "opened",
        kind: "date",
        dateKind: "iso",
        start: "2023-01-01",
        end: "2023-12-31",
      },
    ]);
    openDialog();
    assert.equal(field().value, "opened");
    assert.deepEqual(
      boxes().map((box) => [labelOf(box), box.checked]),
      [["2023", true]],
    );
    assert.equal(button(/Show 2 maps/).disabled, false);
  });

  it("keeps the shown field and its maps when no loaded feature has it", () => {
    useAppStore
      .getState()
      .setSmallMultiples("places", [
        { id: "f", field: "zone", kind: "categorical", values: ["Harbor"] },
      ]);
    openDialog();
    assert.equal(field().value, "zone");
    assert.deepEqual(
      boxes().map((box) => [labelOf(box), box.checked]),
      [["Harbor", true]],
    );
    assert.equal(button(/Show 2 maps/).disabled, false);
  });

  it("shows a hidden layer and the hidden groups it is in", () => {
    const group = { collapsed: false, opacity: 1, visible: false };
    useAppStore.setState({
      layers: [places({ visible: false, groupId: "inner" })],
      layerGroups: [
        { ...group, id: "outer", name: "Outer" },
        { ...group, id: "inner", name: "Inner", parentId: "outer" },
        { ...group, id: "other", name: "Other" },
      ],
    });
    openDialog();
    fireEvent.click(button(/Show 4 maps/));
    const { layers, layerGroups } = useAppStore.getState();
    assert.equal(layers[0].visible, true);
    assert.deepEqual(
      layerGroups.map(({ visible }) => visible),
      [true, true, false],
    );
  });

  it("splits long numbers by date until asked for their values", () => {
    const codes = places();
    for (const [index, feature] of codes.geojson!.features.entries()) {
      feature.properties!.code = index % 2 === 0 ? 20401010101 : 20401010102;
    }
    useAppStore.setState({ layers: [codes] });
    openDialog();
    assert.equal(screen.queryByLabelText("Split by"), null, "kinds have no dates");
    fireEvent.change(field(), { target: { value: "code" } });
    const splitBy = () => screen.getByLabelText("Split by") as HTMLSelectElement;
    assert.equal(splitBy().value, "date");
    assert.deepEqual(boxes().map(labelOf), ["Jun 25, 261632"]);

    fireEvent.change(splitBy(), { target: { value: "categorical" } });
    assert.deepEqual(boxes().map(labelOf), ["2040101010116", "2040101010216"]);
    fireEvent.click(button(/Show 3 maps/));
    assert.deepEqual(
      paneFilters().map((filter) => filter?.values),
      [[20401010101], [20401010102]],
    );
  });

  it("opens on values when the maps show the values of a date field", () => {
    const dated = places();
    for (const [index, feature] of dated.geojson!.features.entries()) {
      feature.properties!.built = `202${index % 4}-05-01`;
    }
    useAppStore.setState({ layers: [dated] });
    useAppStore
      .getState()
      .setSmallMultiples("places", [
        { id: "f", field: "built", kind: "categorical", values: ["2021-05-01"] },
      ]);
    openDialog();
    assert.equal((screen.getByLabelText("Split by") as HTMLSelectElement).value, "categorical");
    assert.deepEqual(
      boxes().map((box) => box.checked),
      [false, true, false, false],
    );
  });

  for (const kind of ["GeoJSON", "GeoArrow"]) {
    it(`reads every feature of a very large ${kind} layer`, async () => {
      const large = places();
      const [first] = large.geojson!.features;
      large.geojson!.features = Array.from({ length: 50_002 }, (_, i) => ({
        ...first,
        id: i,
        properties: i < 50_000 ? { kind: "Park" } : { kind: "Zoo", keeper: "Ada" },
      }));
      if (kind === "GeoArrow") {
        large.geoarrow = featureCollectionToGeoArrow(large.geojson!, { columnar: true })!;
        delete large.geojson;
      }
      useAppStore.setState({ layers: [large] });
      openDialog();
      await screen.findAllByRole("checkbox");
      assert.deepEqual(boxes().map(labelOf), ["Green space50,000", "Zoo2"]);
      assert.deepEqual(
        [...field().options].map(({ value }) => value),
        ["", "keeper", "kind"],
      );
    });
  }

  it("asks for a layer when there is none to split", () => {
    const image = { type: "raster", geojson: undefined, metadata: { nativeLayerIds: ["image"] } };
    useAppStore.setState({ layers: [places(image as Partial<GeoLibreLayer>)] });
    openDialog();
    assert.notEqual(screen.queryByText("Add a vector layer first."), null);
    assert.equal(button(/^Show/).disabled, true);
  });
});

describe("the map grid of small multiples", () => {
  // happy-dom has no WebGL, so every map reports that it cannot start.
  beforeEach(() => void mock.method(console, "error", () => {}));
  afterEach(() => mock.restoreAll());

  it("titles each map by its value until a name is typed", () => {
    useAppStore.setState({ layers: [places()] });
    const values = ["Park", "School", "Shop", "Museum"];
    useAppStore.getState().setSmallMultiples(
      "places",
      values.map((value) => ({ id: "f", field: "kind", kind: "categorical", values: [value] })),
    );
    render(createElement(MapGrid, null, createElement("div")));

    const titles = () =>
      (screen.getAllByLabelText(/^Label for map/) as HTMLInputElement[]).map(
        (input) => input.value || input.placeholder,
      );
    assert.deepEqual(titles(), ["All values", "Green space", "School", "Shop", "Museum"]);
    // Five maps in a grid of six.
    assert.equal(screen.getAllByTestId("map-grid-blank").length, 1);

    fireEvent.change(screen.getByLabelText("Label for map 3"), { target: { value: "Learning" } });
    assert.equal(titles()[2], "Learning");
    fireEvent.change(screen.getByLabelText("Label for map 3"), { target: { value: "" } });
    assert.equal(titles()[2], "School");
  });

  it("names a map's filter in its layer list and can drop it", () => {
    useAppStore.setState({ layers: [places()] });
    useAppStore
      .getState()
      .setSmallMultiples("places", [
        { id: "f", field: "kind", kind: "categorical", values: ["Park"] },
      ]);
    render(createElement(MapGrid, null, createElement("div")));
    fireEvent.click(screen.getByRole("button", { name: "Layer visibility for map 2" }));
    const list = within(screen.getByRole("dialog", { name: "Layer visibility for map 2" }));
    assert.notEqual(list.queryByText("kind: Green space"), null);

    fireEvent.click(list.getByRole("button", { name: "Show all of Places in this map" }));
    assert.equal(list.queryByText("kind: Green space"), null);
    assert.deepEqual(paneFilters(), [undefined]);
    assert.equal(
      (screen.getByLabelText("Label for map 2") as HTMLInputElement).placeholder,
      "Label",
    );
  });
});

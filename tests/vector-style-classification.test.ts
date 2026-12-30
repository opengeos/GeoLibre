import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Color, createExpression, v8 } from "@maplibre/maplibre-gl-style-spec";
import {
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  sanitizeLayerStylePatch,
  VALUE_ARROW_MAX_VALUE,
  vectorColorExpression,
  type VectorStyleStop,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import {
  createCategorizedStops,
  createGraduatedStops,
  countCategorizedValues,
  getPropertyValues,
  isCategoricalProperty,
  MAX_MANUAL_CATEGORIZED_VALUES,
  proportionalSizeBounds,
  valueArrowMaxValue,
} from "../apps/geolibre-desktop/src/lib/vector-style-classification";
import {
  GRADUATED_CLASSIFICATION_SCHEMES,
  graduatedSchemeLabelKey,
  MANUAL_CLASSIFICATION_SCHEME,
  normalizeClassificationScheme,
  normalizeVectorStyleStops,
  regeneratingClassificationScheme,
} from "../apps/geolibre-desktop/src/components/panels/style-panel/classification-helpers";

const tiledLayer = {};

function categorizedColor(stops: VectorStyleStop[]) {
  const style = {
    ...DEFAULT_LAYER_STYLE,
    ...sanitizeLayerStylePatch({
      vectorStyleMode: "categorized",
      vectorStyleProperty: "zone",
      vectorStyleStops: stops,
    }),
  };
  const value = vectorColorExpression(style, "#000000");
  const compiled = createExpression(
    value,
    "layers[0].paint.fill-color",
    v8.paint_fill["fill-color"] as never,
  );
  assert.ok(compiled.result === "success", JSON.stringify(compiled.value));
  return (zone: unknown) =>
    compiled.value.evaluate({ zoom: 0 }, { type: "Polygon", properties: { zone } });
}

describe("categorized vector colors", () => {
  it("paints all observed spellings after generating and applying categories", () => {
    const padded = [" A", "A ", " \tA\u00a0", "A"];
    const stops = normalizeVectorStyleStops(
      "categorized",
      createCategorizedStops(tiledLayer, "zone", 3, "viridis", "first-values", [
        ...padded,
        "B",
        "A B",
        " ",
      ]),
    );

    assert.deepEqual(
      stops.map(({ value }) => value),
      ["A", "B", "A B"],
    );
    const color = categorizedColor(stops);
    for (const zone of padded) {
      assert.deepEqual(color(zone), Color.parse(stops[0].color), JSON.stringify(zone));
    }
    assert.deepEqual(color("B"), Color.parse(stops[1].color));
    assert.deepEqual(color("A B"), Color.parse(stops[2].color));
    for (const zone of ["a", "A  B", " ", null]) {
      assert.deepEqual(color(zone), Color.parse("#000000"), JSON.stringify(zone));
    }
  });

  it("uses the first valid color when saved categories share a label", () => {
    const color = categorizedColor([
      { value: "A", color: "invalid" },
      { value: "\tA ", color: "#ff0000" },
      { value: " A", color: "#00ff00" },
      { value: 1, color: "#0000ff" },
      { value: "1", color: "#ffffff" },
      { value: " ", color: "#00ff00" },
    ]);

    for (const zone of ["A", "\tA ", " A"]) {
      assert.deepEqual(color(zone), Color.parse("#ff0000"), JSON.stringify(zone));
    }
    for (const zone of [1, "1"]) {
      assert.deepEqual(color(zone), Color.parse("#0000ff"), JSON.stringify(zone));
    }
    for (const zone of ["2", " ", null, undefined]) {
      assert.deepEqual(color(zone), Color.parse("#000000"), JSON.stringify(zone));
    }
  });

  it("keeps a boolean category from a hand-written project", () => {
    const style = {
      ...DEFAULT_LAYER_STYLE,
      vectorStyleMode: "categorized" as const,
      vectorStyleProperty: "flag",
      vectorStyleStops: [{ value: true as unknown as string, color: "#ff00ff" }],
    };
    assert.deepEqual(vectorColorExpression(style, "#000000"), [
      "match",
      ["to-string", ["get", "flag"]],
      "true",
      "#ff00ff",
      "#000000",
    ]);
  });
});

describe("vector style classification", () => {
  it("does not count a blank as a category when offering a column", () => {
    const zones = (values: unknown[]) => ({
      geojson: { features: values.map((zone) => ({ properties: { zone } })) },
    });
    assert.equal(isCategoricalProperty(zones(["A", "  ", ""]), "zone"), false);
    assert.equal(isCategoricalProperty(zones(["A", "B", " "]), "zone"), true);
  });

  it("applies one stop per label when a category was typed twice", () => {
    const stops = ["A", " A", 1, "1", " "].map((value) => ({ value, color: "#2563eb" }));
    assert.deepEqual(
      normalizeVectorStyleStops("categorized", stops).map((stop) => stop.value),
      ["A", 1],
    );
  });

  it("classifies separately loaded values for a tiled layer", () => {
    const stops = createCategorizedStops(tiledLayer, "Cluster Name", 3, "viridis", "top-values", [
      "South",
      "Central",
      "North",
      "Central",
      "South",
      "Central",
    ]);

    assert.deepEqual(
      stops.map((stop) => stop.value),
      ["Central", "South", "North"],
    );
  });

  for (const columnar of [true, false]) {
    it(`reads a GeoArrow batch held in ${columnar ? "columns" : "rows"}`, () => {
      const wells: FeatureCollection = {
        type: "FeatureCollection",
        features: [{ depth: 12 }, { depth: null }, {}, { depth: 80 }].map((properties, index) => ({
          type: "Feature",
          properties,
          geometry: { type: "Point", coordinates: [index, 0] },
        })),
      };
      const geoarrow = featureCollectionToGeoArrow(wells, { columnar });
      assert.ok(geoarrow);
      assert.equal(Boolean(geoarrow.columns), columnar);
      assert.deepEqual(getPropertyValues({ geoarrow }, "depth"), [12, 80]);
      assert.deepEqual(getPropertyValues({ geoarrow }, "no such field"), []);
      assert.deepEqual(proportionalSizeBounds({ geoarrow }, "depth"), { min: 12, max: 80 });
    });
  }

  it("keeps the top categories of a column with more values than classes", () => {
    const values = ["b", "a", "c", "c", "A", "d", "b", "e"];
    const top = (scheme: string) =>
      createCategorizedStops({}, "zone", 4, "viridis", scheme, values).map(({ value }) => value);
    assert.deepEqual(top("top-values"), ["b", "c", "a", "A"]);
    assert.deepEqual(top("alphabetical"), ["a", "A", "b", "c"]);
    assert.deepEqual(top("first-values"), ["b", "a", "c", "A"]);
  });

  it("handles more values than function argument limits allow", () => {
    const values = Array.from({ length: 150_000 }, (_, index) => index);
    const stops = createGraduatedStops(
      tiledLayer,
      "height",
      5,
      "viridis",
      "equal-interval",
      values,
    );

    assert.equal(stops.length, 5);
    assert.deepEqual(
      stops.map((stop) => stop.value),
      // Rounded to whole units, which four significant digits of the range allow.
      [0, 30_000, 60_000, 89_999, 119_999],
    );
  });

  it("ignores nullish numeric values", () => {
    const stops = createGraduatedStops(tiledLayer, "height", 2, "viridis", "equal-interval", [
      null,
      10,
      20,
    ]);

    assert.deepEqual(
      stops.map((stop) => stop.value),
      [10, 15],
    );
  });

  it("does not coerce blank or non-scalar values to zero", () => {
    const stops = createGraduatedStops(tiledLayer, "height", 2, "viridis", "equal-interval", [
      "",
      false,
      [],
      10,
      "20",
    ]);

    assert.deepEqual(
      stops.map((stop) => stop.value),
      [10, 15],
    );
  });

  it("preserves numeric category values", () => {
    const stops = createCategorizedStops(tiledLayer, "rank", 2, "viridis", "top-values", [1, 2, 1]);

    assert.deepEqual(
      stops.map((stop) => stop.value),
      [1, 2],
    );
  });

  it("counts categorized values by the label they render with", () => {
    assert.equal(countCategorizedValues(["1", 1, " 1", "2", " ", null, Number.NaN, {}]), 2);
  });

  it("does not spend a class on a blank or on a value that reads the same", () => {
    const values = ["A", " A", " ", "B", "C", "D", "E"];
    const stops = createCategorizedStops({}, "zone", 5, "viridis", "first-values", values);
    assert.deepEqual(
      stops.map((stop) => stop.value),
      ["A", "B", "C", "D", "E"],
    );
  });

  it("creates more than twelve categorized stops when all values are requested", () => {
    const values = Array.from({ length: 14 }, (_, index) => `category-${index + 1}`);
    const stops = createCategorizedStops(
      tiledLayer,
      "category",
      values.length,
      "viridis",
      "alphabetical",
      values,
    );

    assert.equal(stops.length, 14);
  });

  it("bounds manual categorized stops to the editor safety limit", () => {
    const values = Array.from(
      { length: MAX_MANUAL_CATEGORIZED_VALUES + 10 },
      (_, index) => `category-${index + 1}`,
    );
    const stops = createCategorizedStops(
      tiledLayer,
      "category",
      values.length,
      "viridis",
      "first-values",
      values,
    );

    assert.equal(stops.length, MAX_MANUAL_CATEGORIZED_VALUES);
  });

  it("keeps adjacent high-magnitude breaks distinct", () => {
    const stops = createGraduatedStops(
      tiledLayer,
      "population",
      3,
      "viridis",
      "equal-interval",
      [1_000_000_000, 1_000_000_000.5, 1_000_000_001],
    );

    assert.equal(stops.length, 3);
    assert.equal(new Set(stops.map((stop) => stop.value)).size, 3);
  });
});

describe("valueArrowMaxValue", () => {
  const scaleOf = (...values: unknown[]) =>
    valueArrowMaxValue(
      { geojson: { features: values.map((change) => ({ properties: { change } })) } },
      "change",
    );

  it("rounds the largest value up, whatever its sign", () => {
    assert.equal(scaleOf(3, -23.71, "11", null, "n/a"), 25);
    assert.equal(scaleOf(25), 25);
    assert.equal(scaleOf(25.01), 30);
    assert.equal(scaleOf(910), 1000);
    assert.equal(scaleOf(1_234_567), 1_500_000);
  });

  it("gives small fractions as plain decimals", () => {
    assert.equal(scaleOf(0.00113), 0.0012);
    assert.equal(scaleOf(0.07), 0.08);
  });

  it("stays within what an arrow can have when a no-data value is the largest", () => {
    assert.equal(scaleOf(3, -Number.MAX_VALUE), VALUE_ARROW_MAX_VALUE);
  });

  it("is null for a field without a number to draw", () => {
    assert.equal(scaleOf(0, null, "n/a"), null);
    assert.equal(scaleOf(), null);
    assert.equal(valueArrowMaxValue({}, ""), null);
  });
});

describe("proportionalSizeBounds", () => {
  it("returns the numeric min and max of a property", () => {
    const layer = {
      geojson: {
        features: [
          { properties: { count: 12 } },
          { properties: { count: 4 } },
          { properties: { count: "40" } },
          { properties: { count: null } },
        ],
      },
    };
    assert.deepEqual(proportionalSizeBounds(layer, "count"), { min: 4, max: 40 });
  });

  it("returns null for an empty, missing, or constant column", () => {
    assert.equal(proportionalSizeBounds({}, "count"), null);
    assert.equal(proportionalSizeBounds({ geojson: { features: [] } }, "count"), null);
    assert.equal(
      proportionalSizeBounds(
        {
          geojson: {
            features: [{ properties: { count: 7 } }, { properties: { count: 7 } }],
          },
        },
        "count",
      ),
      null,
    );
  });

  it("accepts separately loaded property values", () => {
    assert.deepEqual(proportionalSizeBounds({}, "height", [1, 5, 9]), { min: 1, max: 9 });
  });
});

describe("graduated classification schemes", () => {
  it("offers standard deviation, geometric interval and manual in the Style panel", () => {
    for (const scheme of ["standard-deviation", "geometric-interval", "manual"]) {
      assert.ok(
        GRADUATED_CLASSIFICATION_SCHEMES.some((option) => option.value === scheme),
        scheme,
      );
      assert.equal(normalizeClassificationScheme("graduated", scheme), scheme);
    }
    // Graduated-only schemes are not categorized ones.
    assert.equal(normalizeClassificationScheme("categorized", "manual"), "top-values");
  });

  it("regenerates hand-edited breaks by equal interval and leaves other schemes alone", () => {
    assert.equal(regeneratingClassificationScheme(MANUAL_CLASSIFICATION_SCHEME), "equal-interval");
    assert.equal(regeneratingClassificationScheme("quantile"), "quantile");
  });

  it("resolves the legend label key of a graduated scheme", () => {
    assert.equal(graduatedSchemeLabelKey("quantile"), "style.symbology.schemeQuantile");
    assert.equal(graduatedSchemeLabelKey("manual"), "style.symbology.schemeManual");
    assert.equal(graduatedSchemeLabelKey("top-values"), null);
  });

  it("classifies graduated stops with the new schemes", () => {
    const values = [1, 10, 100, 1000];
    const stops = createGraduatedStops(
      tiledLayer,
      "pop",
      3,
      "viridis",
      "geometric-interval",
      values,
    );
    assert.equal(stops.length, 3);
    assert.ok(Math.abs(Number(stops[1].value) - 10) < 1e-9);
  });
});

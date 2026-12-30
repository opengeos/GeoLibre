import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createExpression,
  type StylePropertySpecification,
} from "@maplibre/maplibre-gl-style-spec";
import {
  DEFAULT_LAYER_STYLE,
  expandCategorizedStops,
  mergeCategorizedStops,
  vectorColorExpression,
  type LayerStyle,
  type VectorStyleStop,
} from "@geolibre/core";
import { createCategorizedStops } from "../apps/geolibre-desktop/src/lib/vector-style-classification";

describe("categories that differ only by surrounding spaces or type", () => {
  const style = (stops: VectorStyleStop[]): LayerStyle => ({
    ...DEFAULT_LAYER_STYLE,
    vectorStyleMode: "categorized",
    vectorStyleProperty: "k",
    vectorStyleStops: stops,
  });
  const input = ["to-string", ["get", "k"]];

  it("colors every spelling that the classification found", () => {
    const features = ["A", " A", "A ", "B"].map((k) => ({ properties: { k } }));
    const stops = createCategorizedStops({ geojson: { features } }, "k", 5, "viridis", "");
    assert.deepEqual(
      stops.map(({ value, spellings }) => [value, spellings]),
      [
        ["A", [" A", "A "]],
        ["B", undefined],
      ],
    );
    const color = vectorColorExpression(style(stops), "#000000");
    assert.deepEqual(color, [
      "match",
      input,
      ["A", " A", "A "],
      stops[0]!.color,
      "B",
      stops[1]!.color,
      "#000000",
    ]);
    const compiled = createExpression(color, "paint.fill-color", {
      type: "color",
    } as StylePropertySpecification);
    assert.equal(compiled.result, "success");
    const colorOf = (k: string) =>
      compiled.result === "success" &&
      String(compiled.value.evaluate({ zoom: 0 }, { type: "Point", properties: { k } } as never));
    assert.equal(colorOf(" A"), colorOf("A"));
    assert.equal(colorOf("A "), colorOf("A"));
    assert.notEqual(colorOf("B"), colorOf("A"));
  });

  it("merges the repeated categories of an older project", () => {
    const stops = [
      { value: "A", color: "#111111" },
      { value: " A", color: "#222222" },
      { value: 1, color: "#333333" },
      { value: "1", color: "#444444" },
    ];
    assert.deepEqual(vectorColorExpression(style(stops), "#000000"), [
      "match",
      input,
      ["A", " A"],
      "#111111",
      "1",
      "#333333",
      "#000000",
    ]);
  });

  it("ignores the spellings of a value that was edited since", () => {
    assert.deepEqual(mergeCategorizedStops([{ value: "C", color: "#111111", spellings: [" A"] }]), [
      { value: "C", color: "#111111" },
    ]);
  });

  it("exports one category for every spelling", () => {
    const stops = [{ value: "A", color: "#111111", spellings: [" A"] }];
    assert.deepEqual(expandCategorizedStops(stops), [
      { value: "A", color: "#111111", label: "A" },
      { value: " A", color: "#111111", label: "A" },
    ]);
  });
});

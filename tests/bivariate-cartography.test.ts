import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createExpression, v8 } from "@maplibre/maplibre-gl-style-spec";
import {
  DEFAULT_LAYER_STYLE,
  buildOdFlowArcs,
  classifyBivariateFeatures,
  compileSymbolStack,
  computeValueByAlpha,
  createEmptyProject,
  parseProject,
  renderBivariateLegendSvg,
  serializeProject,
  vectorColorExpression,
} from "@geolibre/core";

describe("bivariate-cartography", () => {
  it("classifies features into a 3x3 bivariate matrix and emits a valid MapLibre case expression", () => {
    const features = [
      { type: "Feature" as const, geometry: null, properties: { income: 10, edu: 10 } },
      { type: "Feature" as const, geometry: null, properties: { income: 50, edu: 50 } },
      { type: "Feature" as const, geometry: null, properties: { income: 90, edu: 90 } },
      { type: "Feature" as const, geometry: null, properties: { income: null, edu: 90 } },
    ];

    const res = classifyBivariateFeatures(features, {
      xField: "income",
      yField: "edu",
      gridSize: 3,
      method: "equal-interval",
      palette: "stevens-pink-blue",
    });

    assert.equal(res.gridSize, 3);
    assert.equal(res.xBreaks.length, 2);
    assert.equal(res.features[0].row, 0);
    assert.equal(res.features[0].col, 0);
    assert.equal(res.features[2].row, 2);
    assert.equal(res.features[2].col, 2);
    assert.equal(res.features[3].valid, false);
    assert.equal(res.colorExpression[0], "case");
    // MapLibre case expression must guard numeric typeof so null/"" fall through to missingColor
    assert.match(JSON.stringify(res.colorExpression), /"typeof"/);

    const svg = renderBivariateLegendSvg(res.matrix, { xLabel: "Income <$>", yLabel: "Edu &%" });
    assert.match(svg, /<svg/);
    assert.match(svg, /Income &lt;\$&gt;/);
    assert.match(svg, /Edu &amp;%/);
  });

  it("preserves exact high-latitude OD endpoints", () => {
    const arcs = buildOdFlowArcs([{ origin: [0, 89], destination: [10, 89], weight: 10 }], {
      segments: 8,
    });
    const coords = arcs.features[0].geometry.coordinates;
    assert.deepEqual(coords[0], [0, 89]);
    assert.deepEqual(coords[coords.length - 1], [10, 89]);
  });

  it("computes value-by-alpha opacities while rejecting null/empty alpha weights", () => {
    const features = [
      { type: "Feature" as const, geometry: null, properties: { rate: 0.2, pop: 100 } },
      { type: "Feature" as const, geometry: null, properties: { rate: 0.8, pop: 1000 } },
      { type: "Feature" as const, geometry: null, properties: { rate: 0.5, pop: "" } },
    ];
    const entries = computeValueByAlpha(features, "rate", "pop", {
      minOpacity: 0.2,
      maxOpacity: 1.0,
      missingOpacity: 0.05,
    });
    assert.ok(Math.abs(entries[0].opacity - 0.2) < 1e-6);
    assert.ok(Math.abs(entries[1].opacity - 1.0) < 1e-6);
    assert.ok(Math.abs(entries[2].opacity - 0.05) < 1e-6);
  });

  it("compiles multi-layer symbol stacks and builds curved OD flow arcs", () => {
    const layers = compileSymbolStack("roads", "roads-src", [
      { kind: "glow", color: "#38bdf8", width: 10, blur: 6 },
      { kind: "casing", color: "#0f172a", width: 5 },
      { kind: "stroke", color: "#f8fafc", width: 2, dasharray: [2, 2] },
    ]);
    assert.equal(layers.length, 3);
    assert.equal(layers[0].paint["line-blur"], 6);
    assert.deepEqual(layers[2].paint["line-dasharray"], [2, 2]);

    const arcs = buildOdFlowArcs(
      [
        { id: "nyc-lon", origin: [-74, 40.7], destination: [-0.1, 51.5], weight: 100 },
        { id: "sfo-tok", origin: [-122.4, 37.7], destination: [139.7, 35.6], weight: 500 },
      ],
      { segments: 12, curvature: 0.2 },
    );
    assert.equal(arcs.features.length, 2);
    assert.equal(arcs.features[0].geometry.coordinates.length, 13);
    assert.ok(
      Number(arcs.features[1].properties?.strokeWidth) >
        Number(arcs.features[0].properties?.strokeWidth),
    );
  });

  it("round-trips bivariate vectorStyleExpression, quickFilters, and layer.derivation through parseProject", () => {
    const features = [
      { type: "Feature" as const, geometry: null, properties: { income: 10, edu: 10 } },
      { type: "Feature" as const, geometry: null, properties: { income: 90, edu: 90 } },
    ];
    const biv = classifyBivariateFeatures(features, {
      xField: "income",
      yField: "edu",
      gridSize: 3,
      method: "equal-interval",
      palette: "stevens-pink-blue",
    });

    const project = createEmptyProject("Interactive Parity");
    const bivariateMetadata = {
      xField: "income",
      yField: "edu",
      gridSize: 3,
      method: "equal-interval",
      palette: "stevens-pink-blue",
      xBreaks: biv.xBreaks,
      yBreaks: biv.yBreaks,
      matrix: biv.matrix,
    };
    project.layers = [
      {
        id: "counties-src",
        name: "Counties Source",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: { ...DEFAULT_LAYER_STYLE },
        metadata: {},
      },
      {
        id: "counties",
        name: "Counties",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: {
          ...DEFAULT_LAYER_STYLE,
          vectorStyleMode: "expression",
          vectorStyleExpression: JSON.stringify(biv.colorExpression),
        },
        metadata: {
          bivariateStyle: bivariateMetadata,
        },
        quickFilters: [{ id: "qf-income", field: "income", kind: "range", min: 20, max: 100 }],
        derivation: {
          kind: "sql-query",
          engine: "duckdb",
          sql: "SELECT * FROM counties_source WHERE income >= {{min_income}}",
          upstreamLayerIds: ["counties-src"],
          parameterIds: ["min_income"],
          autoUpdate: true,
        },
      },
    ];

    const parsed = parseProject(serializeProject(project));
    const layer = parsed.layers[1];
    assert.deepEqual(layer.quickFilters, project.layers[1].quickFilters);
    assert.deepEqual(layer.derivation, project.layers[1].derivation);
    assert.deepEqual(layer.metadata.bivariateStyle, bivariateMetadata);
    assert.deepEqual(vectorColorExpression(layer.style, "#000000"), biv.colorExpression);
  });

  it("evaluates compiled bivariate colorExpression identically to toStrictFinite under MapLibre style-spec", () => {
    const missingColor = "#94a3b8";
    const training = [
      { type: "Feature" as const, geometry: null, properties: { x: 0, y: 0 } },
      { type: "Feature" as const, geometry: null, properties: { x: 50, y: 50 } },
      { type: "Feature" as const, geometry: null, properties: { x: 100, y: 100 } },
    ];
    const biv = classifyBivariateFeatures(training, {
      xField: "x",
      yField: "y",
      gridSize: 3,
      method: "equal-interval",
      palette: "stevens-pink-blue",
      missingColor,
    });

    const compiled = createExpression(
      biv.colorExpression as never,
      v8.paint_fill["fill-color"] as never,
    );
    assert.equal(compiled.result, "success", JSON.stringify(biv.colorExpression));
    if (compiled.result !== "success") throw new Error("unreachable");

    const evaluateHex = (x: unknown, y: unknown): string => {
      const value = compiled.value.evaluate(
        { zoom: 0 } as never,
        { properties: { x, y } } as never,
      ) as string | { r: number; g: number; b: number };
      if (typeof value === "string") return value.toLowerCase();
      const hex = (v: number) =>
        Math.round(v * 255)
          .toString(16)
          .padStart(2, "0");
      return `#${hex(value.r)}${hex(value.g)}${hex(value.b)}`;
    };

    // Valid finite numbers and numeric strings map to the expected matrix cell
    assert.equal(evaluateHex(0, 0), biv.matrix[0][0].toLowerCase());
    assert.equal(evaluateHex(" 0 ", " 0 "), biv.matrix[0][0].toLowerCase());
    assert.equal(evaluateHex("0x10", "50"), biv.matrix[1][0].toLowerCase());
    assert.equal(evaluateHex(100, 100), biv.matrix[2][2].toLowerCase());

    // Blank, whitespace, non-numeric, non-finite, underscore-formatted, boolean, and null inputs fall back to missingColor
    for (const bad of ["", "   ", "abc", "Infinity", "1e400", "1_000", true, null]) {
      assert.equal(
        evaluateHex(bad, 50),
        missingColor,
        `expected missingColor for x=${JSON.stringify(bad)}`,
      );
      assert.equal(
        evaluateHex(50, bad),
        missingColor,
        `expected missingColor for y=${JSON.stringify(bad)}`,
      );
    }
  });
});

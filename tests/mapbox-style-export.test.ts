import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type LayerStyle } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import {
  buildMapboxStyle,
  mapboxStyleToJson,
  type ExportableLayer,
} from "../packages/map/src/mapbox-style-export";

function style(patch: Partial<LayerStyle> = {}): LayerStyle {
  return { ...DEFAULT_LAYER_STYLE, ...patch };
}

function layer(patch: Partial<ExportableLayer> & { style?: LayerStyle } = {}): ExportableLayer {
  return {
    id: patch.id ?? "layer-1",
    name: patch.name ?? "My Layer",
    type: patch.type ?? "geojson",
    opacity: patch.opacity ?? 1,
    visible: patch.visible ?? true,
    style: patch.style ?? style(),
    ...(patch.quickFilters ? { quickFilters: patch.quickFilters } : {}),
    ...(patch.filterExpression ? { filterExpression: patch.filterExpression } : {}),
  };
}

function points(): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { category: "a", value: 5 },
        geometry: { type: "Point", coordinates: [0, 0] },
      },
      {
        type: "Feature",
        properties: { category: "b", value: 40 },
        geometry: { type: "Point", coordinates: [1, 1] },
      },
    ],
  };
}

function polygons(): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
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
}

function mixedGeom(): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [...points().features, ...polygons().features],
  };
}

function layerById(style_: ReturnType<typeof buildMapboxStyle>["style"], id: string) {
  return style_.layers.find((l) => l.id === id);
}

/** A render layer's filter; `background` layers have none, so the union lacks the key. */
function filterOf(style_: ReturnType<typeof buildMapboxStyle>["style"], id: string): unknown {
  const found = layerById(style_, id);
  return found && "filter" in found ? found.filter : undefined;
}

describe("buildMapboxStyle base document", () => {
  it("emits a version 8 style with the layer's features embedded", () => {
    const { style: doc, warnings } = buildMapboxStyle(layer(), points());
    assert.equal(doc.version, 8);
    assert.equal(doc.name, "My Layer");
    const sourceKey = Object.keys(doc.sources)[0];
    assert.equal(sourceKey, "my-layer-source");
    const source = doc.sources[sourceKey] as { type: string; data: unknown };
    assert.equal(source.type, "geojson");
    assert.deepEqual(source.data, points());
    assert.deepEqual(warnings, []);
    // Serializes to valid JSON.
    assert.doesNotThrow(() => JSON.parse(mapboxStyleToJson({ style: doc, warnings })));
  });

  it("emits a circle layer for point single symbology with a flat color", () => {
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ fillColor: "#ff0000" }) }),
      points(),
    );
    const circle = layerById(doc, "my-layer-circle");
    assert.ok(circle, "circle layer present");
    assert.equal(circle?.type, "circle");
    const paint = (circle as { paint: Record<string, unknown> }).paint;
    assert.equal(paint["circle-color"], "#ff0000");
  });
});

describe("persistent expression filters", () => {
  it("writes the layer filter into every exported render layer", () => {
    const filterExpression = [">=", ["get", "value"], 10];
    const { style: doc } = buildMapboxStyle(layer({ filterExpression }), mixedGeom());

    assert.deepEqual(filterOf(doc, "my-layer-fill"), [
      "all",
      ["match", ["geometry-type"], ["Polygon", "MultiPolygon"], true, false],
      filterExpression,
    ]);
    assert.deepEqual(filterOf(doc, "my-layer-circle"), [
      "all",
      ["match", ["geometry-type"], ["Point", "MultiPoint"], true, false],
      filterExpression,
    ]);
  });
});

describe("MapLibre-only paint properties", () => {
  it("never exports the *-layer-opacity keys that elect the blend composite", () => {
    // `fillPaint`/`linePaint` always emit these (they have to: `ensureLayer`
    // only writes the keys it is handed, so clearing a blend mode has to write
    // the 1 back). They are MapLibre 6 additions that Mapbox GL rejects
    // outright, and an exported style is a portable fragment meant to drop into
    // either renderer, so `withoutLayerOpacity` strips them on the way out.
    // Without this assertion a new call site that forgot to route through it
    // would leak them into every exported style with nothing to catch it.
    for (const blendMode of ["normal", "multiply"] as const) {
      const { style: doc } = buildMapboxStyle(layer({ style: style({ blendMode }) }), polygons());
      for (const exported of doc.layers) {
        const paint = (exported as { paint?: Record<string, unknown> }).paint ?? {};
        for (const key of Object.keys(paint)) {
          assert.ok(
            !key.endsWith("-layer-opacity"),
            `${exported.id} exported the MapLibre-only "${key}" (blendMode ${blendMode})`,
          );
        }
      }
    }
  });
});

describe("data-driven renderers", () => {
  it("categorized maps to a match expression on circle-color", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          vectorStyleMode: "categorized",
          vectorStyleProperty: "category",
          vectorStyleStops: [
            { value: "a", color: "#111111" },
            { value: "b", color: "#222222" },
          ],
        }),
      }),
      points(),
    );
    const circle = layerById(doc, "my-layer-circle");
    const color = (circle as { paint: Record<string, unknown> }).paint["circle-color"];
    assert.ok(Array.isArray(color));
    assert.equal((color as unknown[])[0], "match");
  });

  it("graduated maps to a discrete step expression", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          vectorStyleMode: "graduated",
          vectorStyleProperty: "value",
          vectorStyleStops: [
            { value: 0, color: "#111111" },
            { value: 50, color: "#222222" },
          ],
        }),
      }),
      points(),
    );
    const color = (layerById(doc, "my-layer-circle") as { paint: Record<string, unknown> }).paint[
      "circle-color"
    ];
    assert.deepEqual(color, ["step", ["to-number", ["get", "value"], 0], "#111111", 50, "#222222"]);
  });

  it("rule-based maps to a case expression", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          vectorStyleMode: "rule-based",
          vectorRules: [
            {
              id: "r1",
              label: "big",
              filter: JSON.stringify([">", ["get", "value"], 10]),
              color: "#abcdef",
              isElse: false,
            },
            {
              id: "r2",
              label: "rest",
              filter: "",
              color: "#000000",
              isElse: true,
            },
          ],
        }),
      }),
      points(),
    );
    const color = (layerById(doc, "my-layer-circle") as { paint: Record<string, unknown> }).paint[
      "circle-color"
    ];
    assert.ok(Array.isArray(color));
    assert.equal((color as unknown[])[0], "case");
  });
});

describe("geometry handling", () => {
  it("emits fill + line for polygons", () => {
    const { style: doc } = buildMapboxStyle(layer(), polygons());
    assert.ok(layerById(doc, "my-layer-fill"), "fill layer");
    assert.ok(layerById(doc, "my-layer-line"), "line layer");
    assert.equal(layerById(doc, "my-layer-circle"), undefined);
  });

  it("emits a fill-extrusion layer when extrusion is enabled", () => {
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ extrusionEnabled: true }) }),
      polygons(),
    );
    assert.ok(layerById(doc, "my-layer-fill-extrusion"), "extrusion layer");
    assert.equal(layerById(doc, "my-layer-fill"), undefined);
    assert.equal(layerById(doc, "my-layer-line"), undefined);
  });

  it("keeps true lines and points under extrusion, as the live map does", () => {
    const extruded = layer({ style: style({ extrusionEnabled: true }) });
    const line: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        },
      ],
    };
    const lineDoc = buildMapboxStyle(extruded, {
      ...line,
      features: [...line.features, ...polygons().features],
    }).style;
    const lineLayer = layerById(lineDoc, "my-layer-line") as { filter?: unknown };
    assert.ok(lineLayer, "the line is still drawn");
    assert.deepEqual(
      lineLayer.filter,
      ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false],
      "but not the extruded polygons' outlines",
    );
    assert.ok(layerById(lineDoc, "my-layer-fill-extrusion"));
    const pointDoc = buildMapboxStyle(extruded, points()).style;
    assert.ok(layerById(pointDoc, "my-layer-circle"), "points are still drawn");
  });

  it("without data emits fill, line, and circle as a safe superset and warns", () => {
    const { style: doc, warnings } = buildMapboxStyle(layer(), null);
    assert.ok(layerById(doc, "my-layer-fill"));
    assert.ok(layerById(doc, "my-layer-line"));
    assert.ok(layerById(doc, "my-layer-circle"));
    const source = doc.sources["my-layer-source"] as { data: FeatureCollection };
    assert.equal(source.data.features.length, 0);
    assert.ok(warnings.some((w) => w.includes("not embedded")));
  });
});

describe("point renderers", () => {
  it("emits a heatmap layer for a point-only heatmap renderer", () => {
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ pointRenderer: "heatmap" }) }),
      points(),
    );
    assert.ok(layerById(doc, "my-layer-heatmap"), "heatmap layer");
    assert.equal(layerById(doc, "my-layer-circle"), undefined);
  });

  it("falls back to plain points for a cluster renderer and warns", () => {
    const { style: doc, warnings } = buildMapboxStyle(
      layer({ style: style({ pointRenderer: "cluster" }) }),
      points(),
    );
    assert.ok(layerById(doc, "my-layer-circle"), "circle layer");
    assert.equal(layerById(doc, "my-layer-heatmap"), undefined);
    assert.ok(warnings.some((w) => w.toLowerCase().includes("cluster")));
  });

  it("ignores heatmap/cluster on mixed-geometry layers (renders single)", () => {
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ pointRenderer: "heatmap" }) }),
      mixedGeom(),
    );
    // A mixed layer keeps fill + line + a plain circle, never a heatmap.
    assert.ok(layerById(doc, "my-layer-fill"));
    assert.ok(layerById(doc, "my-layer-line"));
    assert.ok(layerById(doc, "my-layer-circle"));
    assert.equal(layerById(doc, "my-layer-heatmap"), undefined);
  });
});

describe("geometry-gated warnings", () => {
  it("does not warn about fill patterns on a point-only layer", () => {
    const { warnings } = buildMapboxStyle(
      layer({ style: style({ fillPattern: "hatch" }) }),
      points(),
    );
    assert.ok(!warnings.some((w) => w.toLowerCase().includes("fill pattern")));
  });

  it("only warns about dedupe on point-only layers", () => {
    const labels = {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "category",
      dedupe: "unique" as const,
    };
    const mixed = buildMapboxStyle(layer({ style: style({ labels }) }), mixedGeom());
    assert.ok(!mixed.warnings.some((w) => w.toLowerCase().includes("duplicate-label")));
    const pointsOnly = buildMapboxStyle(layer({ style: style({ labels }) }), points());
    assert.ok(pointsOnly.warnings.some((w) => w.toLowerCase().includes("duplicate-label")));
  });

  it("exports the number-formatted text-field for a numeric label field", () => {
    // The export shares labelFieldTextField with the live map so the two agree;
    // this pins the wiring, which the shared builder's own unit tests cannot.
    const labels = {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "pop",
      numberFormatEnabled: true,
      numberDecimals: 2,
      numberLocale: "en-US",
    };
    const { style: exported } = buildMapboxStyle(layer({ style: style({ labels }) }), points());
    const symbol = exported.layers.find((l) => l.type === "symbol");
    assert.ok(symbol, "expected a symbol layer");
    const textField = JSON.stringify((symbol.layout as Record<string, unknown>)["text-field"]);
    assert.ok(textField.includes("number-format"), textField);
    assert.ok(textField.includes("en-US"), textField);
    assert.ok(textField.includes("min-fraction-digits"), textField);
  });

  it("exports a plain text-field when number formatting is off", () => {
    const labels = { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "pop" };
    const { style: exported } = buildMapboxStyle(layer({ style: style({ labels }) }), points());
    const symbol = exported.layers.find((l) => l.type === "symbol");
    assert.deepEqual((symbol?.layout as Record<string, unknown>)["text-field"], [
      "to-string",
      ["coalesce", ["get", "pop"], ""],
    ]);
  });

  it("does not warn about dedupe when labeling by expression (no field)", () => {
    const labels = {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "",
      expression: JSON.stringify(["get", "name"]),
      dedupe: "unique" as const,
    };
    const { warnings } = buildMapboxStyle(layer({ style: style({ labels }) }), points());
    assert.ok(!warnings.some((w) => w.toLowerCase().includes("duplicate-label")));
  });
});

describe("glyphs dependency", () => {
  it("warns about the default demo font server when labels are enabled", () => {
    const { warnings } = buildMapboxStyle(
      layer({
        style: style({
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "category" },
        }),
      }),
      points(),
    );
    assert.ok(warnings.some((w) => w.toLowerCase().includes("font server")));
  });

  it("uses a custom glyphs URL without warning when provided", () => {
    const { style: doc, warnings } = buildMapboxStyle(
      layer({
        style: style({
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "category" },
        }),
      }),
      points(),
      { glyphsUrl: "https://fonts.example.com/{fontstack}/{range}.pbf" },
    );
    assert.equal(
      (doc as { glyphs?: string }).glyphs,
      "https://fonts.example.com/{fontstack}/{range}.pbf",
    );
    assert.ok(!warnings.some((w) => w.toLowerCase().includes("font server")));
  });

  it("treats a blank glyphsUrl as absent and keeps the default", () => {
    const { style: doc, warnings } = buildMapboxStyle(
      layer({
        style: style({
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "category" },
        }),
      }),
      points(),
      { glyphsUrl: "  " },
    );
    // Never writes an invalid empty glyphs; falls back to the default and warns.
    assert.ok((doc as { glyphs?: string }).glyphs?.startsWith("https://"));
    assert.ok(warnings.some((w) => w.toLowerCase().includes("font server")));
  });
});

describe("labels", () => {
  it("emits a symbol layer and a glyphs endpoint when labels are enabled", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "category" },
        }),
      }),
      points(),
    );
    const label = layerById(doc, "my-layer-label");
    assert.ok(label, "label layer present");
    assert.equal(label?.type, "symbol");
    const textField = (label as { layout: Record<string, unknown> }).layout["text-field"];
    assert.ok(Array.isArray(textField));
    assert.ok(typeof (doc as { glyphs?: string }).glyphs === "string");
  });

  it("intersects the label zoom range with the layer's own zoom window", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          maxZoom: 10,
          labels: {
            ...DEFAULT_LAYER_STYLE.labels,
            enabled: true,
            field: "category",
            // default label range is 0/24, which should inherit the layer's max.
          },
        }),
      }),
      points(),
    );
    const label = layerById(doc, "my-layer-label") as {
      maxzoom?: number;
      minzoom?: number;
    };
    assert.equal(label.maxzoom, 10);
    assert.equal(label.minzoom, undefined);
  });

  it("collapses disjoint label and layer zoom ranges to an empty interval instead of the gap", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          minZoom: 0,
          maxZoom: 8,
          labels: {
            ...DEFAULT_LAYER_STYLE.labels,
            enabled: true,
            field: "category",
            minZoom: 12,
            maxZoom: 24,
          },
        }),
      }),
      points(),
    );
    const label = layerById(doc, "my-layer-label") as {
      maxzoom?: number;
      minzoom?: number;
    };
    assert.equal(label.minzoom, 12);
    assert.equal(label.maxzoom, 12);
  });

  it("suppresses labels on extruded layers, matching the live map", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          extrusionEnabled: true,
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "category" },
        }),
      }),
      polygons(),
    );
    assert.equal(layerById(doc, "my-layer-label"), undefined);
    assert.equal((doc as { glyphs?: string }).glyphs, undefined);
  });

  it("suppresses labels on heatmap layers, matching the live map", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          pointRenderer: "heatmap",
          labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "category" },
        }),
      }),
      points(),
    );
    assert.equal(layerById(doc, "my-layer-label"), undefined);
  });

  it("omits the label layer (and glyphs) when labels are disabled", () => {
    const { style: doc } = buildMapboxStyle(layer(), points());
    assert.equal(layerById(doc, "my-layer-label"), undefined);
    assert.equal((doc as { glyphs?: string }).glyphs, undefined);
  });
});

describe("graceful degradation warnings", () => {
  it("warns when a fill pattern is set", () => {
    const { warnings } = buildMapboxStyle(
      layer({ style: style({ fillPattern: "hatch" }) }),
      polygons(),
    );
    assert.ok(warnings.some((w) => w.toLowerCase().includes("fill pattern")));
  });

  it("warns when a custom marker is enabled", () => {
    const { warnings } = buildMapboxStyle(
      layer({ style: style({ markerEnabled: true }) }),
      points(),
    );
    assert.ok(warnings.some((w) => w.toLowerCase().includes("marker")));
  });

  it("honors layer visibility in the exported layout", () => {
    const { style: doc } = buildMapboxStyle(layer({ visible: false }), points());
    const circle = layerById(doc, "my-layer-circle") as {
      layout: Record<string, unknown>;
    };
    assert.equal(circle.layout.visibility, "none");
  });
});

describe("quick filters (#2114)", () => {
  it("folds the compiled quick filter into every render layer and the labels", () => {
    // A quick filter hides features on the live map, so an exported style that
    // drew them would disagree with what GeoLibre shows.
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({ labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name" } }),
        quickFilters: [{ id: "qf-1", field: "class", kind: "categorical", values: ["city"] }],
      }),
      points(),
    );
    const expected = ["in", ["get", "class"], ["literal", ["city"]]];
    const circle = layerById(doc, "my-layer-circle") as { filter: unknown };
    assert.deepEqual(circle.filter, [
      "all",
      ["match", ["geometry-type"], ["Point", "MultiPoint"], true, false],
      expected,
    ]);
    const label = layerById(doc, "my-layer-label") as { filter: unknown };
    assert.deepEqual(label.filter, expected);
  });

  it("combines a quick filter with the rule-based hide-unmatched filter", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          vectorStyleMode: "rule-based",
          vectorRules: [
            {
              id: "r1",
              label: "big",
              filter: JSON.stringify([">", ["get", "value"], 10]),
              color: "#abcdef",
              isElse: false,
            },
            {
              id: "r2",
              label: "",
              filter: "",
              color: "#000000",
              isElse: true,
              enabled: false,
            },
          ],
        }),
        quickFilters: [{ id: "qf-1", field: "class", kind: "categorical", values: ["city"] }],
      }),
      points(),
    );
    const circle = layerById(doc, "my-layer-circle") as { filter: unknown };
    assert.deepEqual(circle.filter, [
      "all",
      ["match", ["geometry-type"], ["Point", "MultiPoint"], true, false],
      ["any", [">", ["get", "value"], 10]],
      ["in", ["get", "class"], ["literal", ["city"]]],
    ]);
  });

  it("leaves the geometry filter alone when no quick filter constrains anything", () => {
    const { style: doc } = buildMapboxStyle(
      layer({ quickFilters: [{ id: "qf-1", field: "class", kind: "categorical", values: [] }] }),
      points(),
    );
    const circle = layerById(doc, "my-layer-circle") as { filter: unknown };
    assert.deepEqual(circle.filter, [
      "match",
      ["geometry-type"],
      ["Point", "MultiPoint"],
      true,
      false,
    ]);
  });
});

describe("switched-off else rule (#1312)", () => {
  it("folds the hide-unmatched filter into every render layer", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          vectorStyleMode: "rule-based",
          vectorRules: [
            {
              id: "r1",
              label: "big",
              filter: JSON.stringify([">", ["get", "value"], 10]),
              color: "#abcdef",
              isElse: false,
            },
            {
              id: "r2",
              label: "",
              filter: "",
              color: "#000000",
              isElse: true,
              enabled: false,
            },
          ],
        }),
      }),
      points(),
    );
    const circle = layerById(doc, "my-layer-circle") as { filter: unknown };
    assert.deepEqual(circle.filter, [
      "all",
      ["match", ["geometry-type"], ["Point", "MultiPoint"], true, false],
      ["any", [">", ["get", "value"], 10]],
    ]);
  });

  it("keeps the plain geometry filter while the else rule is enabled", () => {
    const { style: doc } = buildMapboxStyle(
      layer({
        style: style({
          vectorStyleMode: "rule-based",
          vectorRules: [
            {
              id: "r1",
              label: "big",
              filter: JSON.stringify([">", ["get", "value"], 10]),
              color: "#abcdef",
              isElse: false,
            },
            { id: "r2", label: "", filter: "", color: "#000000", isElse: true },
          ],
        }),
      }),
      points(),
    );
    const circle = layerById(doc, "my-layer-circle") as { filter: unknown };
    assert.deepEqual(circle.filter, [
      "match",
      ["geometry-type"],
      ["Point", "MultiPoint"],
      true,
      false,
    ]);
  });

  it("normalizes reversed style zoom bounds before intersecting with label zoom range", () => {
    const labels = {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "name",
      minZoom: 0,
      maxZoom: 24,
    };
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ minZoom: 12, maxZoom: 4, labels }) }),
      points(),
    );
    const labelLayer = layerById(doc, "my-layer-label") as { minzoom?: number; maxzoom?: number };
    assert.equal(labelLayer.minzoom, 4);
    assert.equal(labelLayer.maxzoom, 12);
  });

  it("emits empty [24, 24) when label and style zoom ranges are disjoint at MAX_LAYER_ZOOM", () => {
    const labels = {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "name",
      minZoom: 24,
      maxZoom: 24,
    };
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ minZoom: 0, maxZoom: 10, labels }) }),
      points(),
    );
    const labelLayer = layerById(doc, "my-layer-label") as { minzoom?: number; maxzoom?: number };
    assert.equal(labelLayer.minzoom, 24);
    assert.equal(labelLayer.maxzoom, 24);
  });

  it("collapses reversed label zoom bounds to an empty range matching the live map", () => {
    const labels = {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "name",
      minZoom: 12,
      maxZoom: 4,
    };
    const { style: doc } = buildMapboxStyle(
      layer({ style: style({ minZoom: 0, maxZoom: 24, labels }) }),
      points(),
    );
    const labelLayer = layerById(doc, "my-layer-label") as { minzoom?: number; maxzoom?: number };
    assert.equal(labelLayer.minzoom, 12);
    assert.equal(labelLayer.maxzoom, 12);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LAYER_STYLE,
  DEFAULT_LEGEND_CONFIG,
  type GeoLibreLayer,
  type LayerStyle,
  type LegendConfig,
} from "../packages/core/src/types";
import {
  applyLegendConfig,
  buildLegend,
  legendEditorRows,
  MAX_CATEGORY_SWATCHES,
  panelLegendRowKey,
  reorderLegendEntry,
  setLegendItemLabel,
  toggleLegendItemHidden,
} from "../apps/geolibre-desktop/src/lib/print-legend";
import { legendRowKey, MAX_LEGEND_ROWS } from "../apps/geolibre-desktop/src/lib/auto-legend";

function config(overrides: Partial<LegendConfig> = {}): LegendConfig {
  return { ...DEFAULT_LEGEND_CONFIG, order: [], overrides: {}, ...overrides };
}

function makeLayer(overrides: Partial<GeoLibreLayer>): GeoLibreLayer {
  return {
    id: "layer-1",
    name: "Layer 1",
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    style: {} as LayerStyle,
    metadata: {},
    ...overrides,
  } as unknown as GeoLibreLayer;
}

function polygonGeojson(): NonNullable<GeoLibreLayer["geojson"]> {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { count: 10 },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      },
    ],
  };
}

describe("buildLegend geometry generators", () => {
  it("lists a fixed-size generated centroid after the parent geometry", () => {
    const [entry] = buildLegend([
      makeLayer({
        name: "Regions",
        geojson: polygonGeojson(),
        metadata: { geometryType: "polygon" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          geometryGenerator: "centroid",
          geometryGeneratorFillColor: "#f59e0b",
          geometryGeneratorCircleRadius: 7,
        },
      }),
    ]);

    assert.deepEqual(entry.swatches, [
      { color: DEFAULT_LAYER_STYLE.fillColor, label: "Regions" },
      { color: "#f59e0b", label: "Centroids", size: 7, generated: true, panelRowIndex: 0 },
    ]);
  });

  it("lists an attribute-sized generated centroid ramp with localized labels", () => {
    const [entry] = buildLegend(
      [
        makeLayer({
          geojson: polygonGeojson(),
          metadata: { geometryType: "polygon" },
          style: {
            ...DEFAULT_LAYER_STYLE,
            geometryGenerator: "centroid",
            geometryGeneratorFillColor: "#ef4444",
            geometryGeneratorSizeProperty: "count",
            geometryGeneratorSizeMinValue: 0,
            geometryGeneratorSizeMaxValue: 100,
            geometryGeneratorSizeMinRadius: 4,
            geometryGeneratorSizeMaxRadius: 24,
          },
        }),
      ],
      { labels: { centroid: "Centroides" } },
    );

    assert.deepEqual(
      entry.swatches.slice(1).map((swatch) => [swatch.label, swatch.size, swatch.color]),
      [
        ["Centroides (count): 0", 4, "#ef4444"],
        ["Centroides (count): 50", 14, "#ef4444"],
        ["Centroides (count): 100", 24, "#ef4444"],
      ],
    );
  });

  it("lists value arrows at the length and direction they have on the map", () => {
    const legendOf = (values: unknown[], style: Partial<LayerStyle> = {}) => {
      const [entry] = buildLegend(
        [
          makeLayer({
            geojson: {
              type: "FeatureCollection",
              features: values.map((change) => ({
                type: "Feature",
                properties: { change, from: 90 },
                geometry: { type: "Point", coordinates: [0, 0] },
              })),
            },
            metadata: { geometryType: "point" },
            style: {
              ...DEFAULT_LAYER_STYLE,
              geometryGenerator: "arrow",
              geometryGeneratorArrowProperty: "change",
              geometryGeneratorArrowMaxValue: 20,
              geometryGeneratorArrowMaxLength: 40,
              ...style,
            },
          }),
        ],
        { labels: { arrow: "Frecce" } },
      );
      return entry.swatches.slice(1).map((swatch) => {
        assert.equal(swatch.marker?.shape, "custom");
        const [, turn] = swatch.marker?.svg?.match(/rotate\(([^)]+)\)/) ?? [];
        return [swatch.label, swatch.size, swatch.color, Number(turn)];
      });
    };
    const [up, down] = [
      DEFAULT_LAYER_STYLE.geometryGeneratorArrowPositiveColor,
      DEFAULT_LAYER_STYLE.geometryGeneratorArrowNegativeColor,
    ];
    // `size` is half the drawn length and the light edge. -35 is past the scale, 20 is on it.
    assert.deepEqual(legendOf([20, 3, -35]), [
      ["Frecce (change): 20", 21, up, 60],
      ["Frecce (change): 10", 11, up, 60],
      ["Frecce (change): -10", 11, down, -60],
      ["Frecce (change): ≤ -20", 21, down, -60],
    ]);
    // Only the signs the map draws; 0.01 is too small for an arrow.
    assert.deepEqual(
      legendOf([-5, 0.01]).map(([label]) => label),
      ["Frecce (change): -10", "Frecce (change): -20"],
    );
    // A small scale keeps the digits that two decimals would round away.
    assert.deepEqual(
      legendOf([0.0011, -0.0004], { geometryGeneratorArrowMaxValue: 0.0012 }).map(
        ([label]) => label,
      ),
      [
        "Frecce (change): 0.0012",
        "Frecce (change): 0.0006",
        "Frecce (change): -0.0006",
        "Frecce (change): -0.0012",
      ],
    );
    // Still past the largest scale there is.
    assert.deepEqual(
      legendOf([2e18, -1e300], { geometryGeneratorArrowMaxValue: 1e18 }).map(([label]) =>
        /[≥≤]/.test(String(label)),
      ),
      [true, false, false, true],
    );
    // Bearings differ from arrow to arrow, so these lie along the row.
    assert.deepEqual(
      legendOf([5], {
        geometryGeneratorArrowDirection: "bearing",
        geometryGeneratorArrowBearingProperty: "from",
        geometryGeneratorArrowBearingFrom: true,
      }).map((row) => row.at(-1)),
      [90, 90],
    );
    assert.deepEqual(legendOf([0, null]), []);
    assert.deepEqual(legendOf([5], { geometryGeneratorArrowProperty: "" }), []);
  });

  it("lists generated polygon types and omits renderer-suppressed generators", () => {
    for (const [geometryGenerator, expectedLabel] of [
      ["bounding-box", "Bounding boxes"],
      ["convex-hull", "Convex hulls"],
      ["buffer", "Buffers"],
    ] as const) {
      const [entry] = buildLegend([
        makeLayer({
          geojson: polygonGeojson(),
          metadata: { geometryType: "polygon" },
          style: {
            ...DEFAULT_LAYER_STYLE,
            geometryGenerator,
            geometryGeneratorFillColor: "#22c55e",
          },
        }),
      ]);
      assert.deepEqual(entry.swatches.at(-1), {
        color: "#22c55e",
        label: expectedLabel,
        generated: true,
        panelRowIndex: 0,
      });
    }

    const base = makeLayer({
      geojson: polygonGeojson(),
      metadata: { geometryType: "polygon" },
      style: { ...DEFAULT_LAYER_STYLE, geometryGenerator: "centroid" },
    });
    for (const candidate of [
      { ...base, style: { ...base.style, extrusionEnabled: true } },
      {
        ...base,
        geojson: {
          type: "FeatureCollection" as const,
          features: [
            {
              type: "Feature" as const,
              properties: {},
              geometry: { type: "Point" as const, coordinates: [0, 0, 25] },
            },
          ],
        },
        style: { ...base.style, elevation3dEnabled: true },
      },
      { ...base, timeFilter: ["==", ["get", "year"], 2026] },
      { ...base, embedFilter: ["==", ["get", "kind"], "active"] },
      { ...base, metadata: { ...base.metadata, externalDeckLayer: true } },
      { ...base, metadata: { ...base.metadata, nativeLayerIds: ["external-fill"] } },
      {
        ...base,
        metadata: {
          ...base.metadata,
          sourceKind: "maplibre-gl-vector",
          customLayerType: "fill",
          nativeLayerIds: [],
        },
      },
      {
        ...base,
        style: {
          ...base.style,
          geometryGenerator: "buffer" as const,
          geometryGeneratorBufferDistance: 0,
          geometryGeneratorBufferProperty: "",
        },
      },
      {
        ...base,
        style: {
          ...base.style,
          vectorStyleMode: "rule-based" as const,
          vectorRules: [
            {
              id: "active",
              label: "Active",
              filter: '["==", ["get", "kind"], "active"]',
              color: "#22c55e",
              isElse: false,
            },
            {
              id: "else",
              label: "Other",
              filter: "",
              color: "#94a3b8",
              isElse: true,
              enabled: false,
            },
          ],
        },
      },
    ]) {
      const [entry] = buildLegend([candidate]);
      assert.equal(entry.swatches.length, 1);
    }
  });
});

describe("buildLegend rule-based swatches", () => {
  it("lists drawable rules plus the else rule, skipping disabled and group rules", () => {
    const legend = buildLegend([
      makeLayer({
        id: "a",
        name: "Zones",
        style: {
          vectorStyleMode: "rule-based",
          vectorRules: [
            {
              id: "g",
              label: "Group",
              filter: '["==", ["get", "class"], "zone"]',
              color: "#111111",
              isElse: false,
            },
            {
              id: "parks",
              label: "Parks",
              filter: '["==", ["get", "TYPE"], "park"]',
              color: "#00ff00",
              isElse: false,
              parentId: "g",
            },
            {
              id: "off",
              label: "Hidden",
              filter: '["==", ["get", "TYPE"], "x"]',
              color: "#0000ff",
              isElse: false,
              enabled: false,
            },
            { id: "e", label: "", filter: "", color: "#cccccc", isElse: true },
          ],
        } as unknown as LayerStyle,
      }),
    ]);
    assert.equal(legend.length, 1);
    assert.deepEqual(legend[0].swatches, [
      { color: "#00ff00", label: "Parks", panelRowIndex: 0 },
      { color: "#cccccc", label: "Other", panelRowIndex: 1 },
    ]);
  });

  it("falls back to the single fill swatch when no rule draws", () => {
    const legend = buildLegend([
      makeLayer({
        id: "a",
        name: "Zones",
        style: {
          vectorStyleMode: "rule-based",
          fillColor: "#123456",
          vectorRules: [],
        } as unknown as LayerStyle,
      }),
    ]);
    assert.deepEqual(legend[0].swatches, [{ color: "#123456" }]);
  });
});

describe("buildLegend", () => {
  it("omits hidden layers", () => {
    const legend = buildLegend([
      makeLayer({ id: "a", name: "A", visible: false }),
      makeLayer({ id: "b", name: "B", visible: true }),
    ]);
    assert.deepEqual(
      legend.map((e) => e.name),
      ["B"],
    );
  });

  it("omits 3D and media layer types", () => {
    const legend = buildLegend([
      makeLayer({ id: "a", name: "Cloud", type: "lidar" }),
      makeLayer({ id: "b", name: "Tiles", type: "3d-tiles" }),
      makeLayer({ id: "c", name: "Clip", type: "video" }),
      makeLayer({ id: "d", name: "Points", type: "geojson" }),
    ]);
    assert.deepEqual(
      legend.map((e) => e.name),
      ["Points"],
    );
  });

  it("returns layers top-of-stack first", () => {
    const legend = buildLegend([
      makeLayer({ id: "bottom", name: "Bottom" }),
      makeLayer({ id: "top", name: "Top" }),
    ]);
    assert.deepEqual(
      legend.map((e) => e.name),
      ["Top", "Bottom"],
    );
  });

  it("uses the layer fill color for single-symbol vector layers", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Parcels",
        style: { vectorStyleMode: "single", fillColor: "#ff0000" } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 1);
    assert.equal(legend[0].swatches[0].color, "#ff0000");
  });

  it("carries a built-in marker (in its marker color) for a marker-enabled point layer", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Stations",
        style: {
          vectorStyleMode: "single",
          fillColor: "#ffffff",
          markerEnabled: true,
          markerShape: "star",
          markerColor: "#ff8800",
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 1);
    // The swatch uses the marker color (not the white fill) and carries the shape.
    assert.equal(legend[0].swatches[0].color, "#ff8800");
    assert.deepEqual(legend[0].swatches[0].marker, { shape: "star", color: "#ff8800" });
  });

  it("carries the SVG on a custom marker so the legend can draw the icon", () => {
    const svg = "<svg><circle r='4'/></svg>";
    const legend = buildLegend([
      makeLayer({
        name: "Bees",
        style: {
          vectorStyleMode: "single",
          markerEnabled: true,
          markerShape: "custom",
          markerColor: "#3b82f6",
          markerSvg: svg,
        } as LayerStyle,
      }),
    ]);
    assert.deepEqual(legend[0].swatches[0].marker, {
      shape: "custom",
      color: "#3b82f6",
      svg,
    });
  });

  it("falls back to the fill swatch when a custom marker has no SVG markup", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Empty",
        style: {
          vectorStyleMode: "single",
          fillColor: "#112233",
          markerEnabled: true,
          markerShape: "custom",
          markerSvg: "   ",
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches[0].color, "#112233");
    assert.equal(legend[0].swatches[0].marker, undefined);
  });

  it("draws a marker layer's proportional size ramp with the marker", () => {
    const svg = "https://example.com/bee.svg";
    const legend = buildLegend([
      makeLayer({
        name: "Ruchers",
        metadata: { geometryType: "point" },
        style: {
          vectorStyleMode: "single",
          fillColor: "#3388ff",
          markerEnabled: true,
          markerShape: "custom",
          markerColor: "#3b82f6",
          markerSvg: svg,
          proportionalSizeEnabled: true,
          proportionalSizeProperty: "nb_ruches",
          proportionalSizeMinValue: 1,
          proportionalSizeMaxValue: 86,
          proportionalSizeMinRadius: 4,
          proportionalSizeMaxRadius: 24,
        } as LayerStyle,
      }),
    ]);
    // Three sized rows, each carrying the marker the map scales through
    // icon-size, rather than a plain circle (GH discussion #1711).
    assert.deepEqual(
      legend[0].swatches.map((swatch) => [swatch.size, swatch.marker?.shape, swatch.marker?.svg]),
      [
        [4, "custom", svg],
        [14, "custom", svg],
        [24, "custom", svg],
      ],
    );
  });

  it("keeps a line layer's proportional stroke ramp markerless", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Rivers",
        metadata: { geometryType: "line" },
        style: {
          vectorStyleMode: "single",
          fillColor: "#3388ff",
          markerEnabled: true,
          markerShape: "star",
          markerColor: "#ff8800",
          proportionalSizeEnabled: true,
          proportionalSizeProperty: "flow",
          proportionalSizeMinValue: 0,
          proportionalSizeMaxValue: 100,
          proportionalSizeMinRadius: 1,
          proportionalSizeMaxRadius: 8,
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 3);
    assert.ok(legend[0].swatches.every((swatch) => swatch.marker === undefined));
  });

  it("leaves non-marker layers with a plain fill swatch and no marker", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Plain",
        style: {
          vectorStyleMode: "single",
          fillColor: "#123456",
          markerEnabled: false,
          markerShape: "star",
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches[0].color, "#123456");
    assert.equal(legend[0].swatches[0].marker, undefined);
  });

  it("suppresses the marker when the point renderer is not single (cluster/heatmap)", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Clustered",
        style: {
          vectorStyleMode: "single",
          fillColor: "#123456",
          markerEnabled: true,
          markerShape: "star",
          markerColor: "#ff8800",
          pointRenderer: "cluster",
        } as unknown as LayerStyle,
      }),
    ]);
    // The map draws clustered circles, not markers, so the legend falls back to
    // the fill swatch with no marker (mirrors the layer-sync render gate).
    assert.equal(legend[0].swatches[0].color, "#123456");
    assert.equal(legend[0].swatches[0].marker, undefined);
  });

  it("keeps the marker on the primary swatch of a marker + diagram multi-swatch entry", () => {
    const pointGeojson = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { votes_a: 1 },
        },
      ],
    } as GeoJSON.FeatureCollection;
    const style = {
      vectorStyleMode: "single",
      markerEnabled: true,
      markerShape: "star",
      markerColor: "#ff8800",
      diagramType: "pie",
      diagramFields: [{ property: "votes_a", color: "#111111" }],
    } as unknown as LayerStyle;
    const base = buildLegend([
      makeLayer({ id: "m", name: "Marker+Diagram", geojson: pointGeojson, style }),
    ]);
    // Multi-swatch entry: marker primary + one diagram swatch.
    assert.equal(base[0].swatches.length, 2);
    assert.deepEqual(base[0].swatches[0].marker, { shape: "star", color: "#ff8800" });
    // applyLegendConfig's multi-swatch rebuild must not drop the marker.
    const applied = applyLegendConfig(base, config());
    assert.deepEqual(applied[0].swatches[0].marker, { shape: "star", color: "#ff8800" });
    // The editor's per-class row must preview the marker too.
    const rows = legendEditorRows(base, config());
    const primaryClass = rows.find((r) => r.kind === "class");
    assert.deepEqual(primaryClass?.marker, { shape: "star", color: "#ff8800" });
  });

  it("surfaces the entry marker on the editor row for a single-symbol point layer", () => {
    const base = buildLegend([
      makeLayer({
        id: "pts",
        name: "Points",
        style: {
          vectorStyleMode: "single",
          markerEnabled: true,
          markerShape: "triangle",
          markerColor: "#00aa55",
        } as LayerStyle,
      }),
    ]);
    const rows = legendEditorRows(base, config());
    assert.deepEqual(rows[0].marker, { shape: "triangle", color: "#00aa55" });
  });

  it("expands graduated symbology into ramp swatches with labels", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Population",
        style: {
          vectorStyleMode: "graduated",
          vectorStyleStops: [
            { value: 0, color: "#eef" },
            { value: 100, color: "#88a" },
            { value: 200, color: "#114" },
          ],
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 3);
    assert.equal(legend[0].swatches[0].color, "#eef");
    assert.equal(legend[0].swatches[1].label, "≥ 100");
  });

  const polygonGeojson = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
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
        properties: { votes_a: 1, votes_b: 2, youth: 3 },
      },
    ],
  } as GeoJSON.FeatureCollection;

  it("appends a labeled swatch per diagram attribute after the base symbology", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Election",
        geojson: polygonGeojson,
        style: {
          vectorStyleMode: "single",
          fillColor: "#ff0000",
          diagramType: "pie",
          diagramFields: [
            { property: "votes_a", color: "#111111" },
            { property: "votes_b", color: "#222222" },
            { property: "", color: "#333333" },
          ],
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 3);
    assert.equal(legend[0].swatches[0].color, "#ff0000");
    assert.deepEqual(legend[0].swatches[1], {
      color: "#111111",
      label: "votes_a",
    });
    assert.deepEqual(legend[0].swatches[2], {
      color: "#222222",
      label: "votes_b",
    });
  });

  it("omits diagram swatches when the point renderer suppresses diagrams", () => {
    const pointGeojson = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { votes_a: 1 },
        },
      ],
    } as GeoJSON.FeatureCollection;
    const diagramStyle = {
      vectorStyleMode: "single",
      fillColor: "#ff0000",
      pointRenderer: "cluster",
      diagramType: "pie",
      diagramFields: [{ property: "votes_a", color: "#111111" }],
    } as LayerStyle;
    const legend = buildLegend([
      makeLayer({ name: "Stations", geojson: pointGeojson, style: diagramStyle }),
    ]);
    assert.equal(legend[0].swatches.length, 1);
    assert.equal(legend[0].swatches[0].color, "#ff0000");

    // A stale cluster renderer on a layer that is no longer point-only must
    // not suppress the swatches (mirrors the render gate).
    const mixedGeojson = {
      type: "FeatureCollection",
      features: [
        ...pointGeojson.features,
        {
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
          properties: { votes_a: 2 },
        },
      ],
    } as GeoJSON.FeatureCollection;
    const mixed = buildLegend([
      makeLayer({ name: "Mixed", geojson: mixedGeojson, style: diagramStyle }),
    ]);
    assert.equal(mixed[0].swatches.length, 2);
  });

  it("appends diagram swatches after graduated ramp swatches", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Population",
        geojson: polygonGeojson,
        style: {
          vectorStyleMode: "graduated",
          vectorStyleStops: [
            { value: 0, color: "#eef" },
            { value: 100, color: "#88a" },
          ],
          diagramType: "bar",
          diagramFields: [{ property: "youth", color: "#444444" }],
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 3);
    assert.deepEqual(legend[0].swatches[2], {
      color: "#444444",
      label: "youth",
    });
  });

  it("caps graduated ramp swatches at six samples", () => {
    const stops = Array.from({ length: 12 }, (_, i) => ({
      value: i,
      color: `#0000${(i % 10).toString()}0`,
    }));
    const legend = buildLegend([
      makeLayer({
        name: "Many",
        style: {
          vectorStyleMode: "graduated",
          vectorStyleStops: stops,
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 6);
  });

  it("lists every categorized class rather than sampling six (GH #1608)", () => {
    // Categories are nominal, so a sampled subset silently drops values the
    // reader has no way to infer from the rows that survive.
    const stops = Array.from({ length: 14 }, (_, i) => ({
      value: `class-${i.toString()}`,
      color: `#0000${(i % 10).toString()}0`,
    }));
    const legend = buildLegend([
      makeLayer({
        name: "Many",
        style: {
          vectorStyleMode: "categorized",
          vectorStyleStops: stops,
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 14);
    assert.deepEqual(
      legend[0].swatches.map((s) => s.label),
      stops.map((s) => s.value),
    );
  });

  it("elides categorized classes at the same point as the on-map auto legend", () => {
    // print-legend cannot import auto-legend (auto-legend imports print-legend),
    // so the cap is a hand-kept copy. If the two drift, the printed legend and
    // the on-map legend silently disagree about where a long class list stops.
    assert.equal(MAX_CATEGORY_SWATCHES, MAX_LEGEND_ROWS);
  });

  it("elides the tail of a runaway categorized class list", () => {
    const stops = Array.from({ length: 140 }, (_, i) => ({
      value: `class-${i.toString()}`,
      color: "#000000",
    }));
    const legend = buildLegend([
      makeLayer({
        name: "Runaway",
        style: {
          vectorStyleMode: "categorized",
          vectorStyleStops: stops,
        } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 100);
    assert.equal(legend[0].swatches[0].label, "class-0");
    assert.equal(legend[0].swatches[99].label, "class-99");
  });

  it("gives raster and service layers a single neutral swatch", () => {
    const legend = buildLegend([
      makeLayer({ name: "Imagery", type: "raster" }),
      makeLayer({ name: "WMS", type: "wms" }),
    ]);
    assert.equal(legend.length, 2);
    assert.equal(legend[0].swatches.length, 1);
    assert.equal(legend[1].swatches.length, 1);
  });

  it("treats vector MBTiles as a vector layer using its fill color", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Vector tiles",
        type: "mbtiles",
        metadata: { tileType: "vector" },
        style: { vectorStyleMode: "single", fillColor: "#00aa55" } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches[0].color, "#00aa55");
  });

  it("gives raster MBTiles the neutral swatch", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Raster tiles",
        type: "mbtiles",
        metadata: { tileType: "raster" },
        style: { fillColor: "#00aa55" } as LayerStyle,
      }),
    ]);
    assert.notEqual(legend[0].swatches[0].color, "#00aa55");
  });

  it("treats MBTiles with no tileType as vector", () => {
    const legend = buildLegend([
      makeLayer({
        name: "Legacy tiles",
        type: "mbtiles",
        metadata: {},
        style: { vectorStyleMode: "single", fillColor: "#123456" } as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches[0].color, "#123456");
  });

  it("carries the source layer id on each entry", () => {
    const legend = buildLegend([makeLayer({ id: "abc", name: "A" })]);
    assert.equal(legend[0].id, "abc");
  });
});

describe("applyLegendConfig", () => {
  const base = buildLegend([
    makeLayer({ id: "bottom", name: "Bottom" }),
    makeLayer({ id: "top", name: "Top" }),
  ]);

  it("returns the auto legend unchanged with the default config", () => {
    const result = applyLegendConfig(base, config());
    assert.deepEqual(
      result.map((e) => e.name),
      ["Top", "Bottom"],
    );
  });

  it("renames an entry via a label override", () => {
    const result = applyLegendConfig(base, config({ overrides: { top: { label: "Renamed" } } }));
    assert.equal(result[0].name, "Renamed");
  });

  it("hides an entry flagged hidden", () => {
    const result = applyLegendConfig(base, config({ overrides: { top: { hidden: true } } }));
    assert.deepEqual(
      result.map((e) => e.name),
      ["Bottom"],
    );
  });

  it("reorders entries to follow the order list", () => {
    const result = applyLegendConfig(base, config({ order: ["bottom", "top"] }));
    assert.deepEqual(
      result.map((e) => e.name),
      ["Bottom", "Top"],
    );
  });

  it("hides individual classes and drops an entry with all classes hidden", () => {
    const graduated = buildLegend([
      makeLayer({
        id: "pop",
        name: "Population",
        style: {
          vectorStyleMode: "graduated",
          vectorStyleStops: [
            { value: 0, color: "#eef" },
            { value: 100, color: "#88a" },
          ],
        } as LayerStyle,
      }),
    ]);
    const oneHidden = applyLegendConfig(
      graduated,
      config({ overrides: { "pop::0": { hidden: true } } }),
    );
    assert.equal(oneHidden[0].swatches.length, 1);
    assert.equal(oneHidden[0].swatches[0].color, "#88a");

    const allHidden = applyLegendConfig(
      graduated,
      config({
        overrides: { "pop::0": { hidden: true }, "pop::1": { hidden: true } },
      }),
    );
    assert.equal(allHidden.length, 0);
  });

  it("trims surrounding whitespace from a rendered label", () => {
    const result = applyLegendConfig(base, config({ overrides: { top: { label: "  Spaced  " } } }));
    assert.equal(result[0].name, "Spaced");
  });

  it("treats a whitespace-only label as no override", () => {
    const result = applyLegendConfig(base, config({ overrides: { top: { label: "   " } } }));
    assert.equal(result[0].name, "Top");
  });

  it("renames a class label", () => {
    const categorized = buildLegend([
      makeLayer({
        id: "pop",
        name: "Population",
        style: {
          vectorStyleMode: "categorized",
          vectorStyleStops: [
            { value: "A", color: "#eef" },
            { value: "B", color: "#88a" },
          ],
        } as LayerStyle,
      }),
    ]);
    const result = applyLegendConfig(
      categorized,
      config({ overrides: { "pop::0": { label: "Class A" } } }),
    );
    assert.equal(result[0].swatches[0].label, "Class A");
    assert.equal(result[0].swatches[1].label, "B");
  });
});

describe("legendEditorRows", () => {
  it("flattens a graduated layer into an entry plus class rows", () => {
    const base = buildLegend([
      makeLayer({
        id: "pop",
        name: "Population",
        style: {
          vectorStyleMode: "graduated",
          vectorStyleStops: [
            { value: 0, color: "#eef" },
            { value: 100, color: "#88a" },
          ],
        } as LayerStyle,
      }),
    ]);
    const rows = legendEditorRows(base, config());
    assert.equal(rows.length, 3);
    assert.equal(rows[0].kind, "entry");
    assert.equal(rows[0].reorderable, true);
    assert.equal(rows[1].kind, "class");
    assert.equal(rows[1].reorderable, false);
    assert.equal(rows[1].key, "pop::0");
  });

  it("reflects overrides and keeps hidden rows visible in the editor", () => {
    const base = buildLegend([makeLayer({ id: "a", name: "A" })]);
    const rows = legendEditorRows(
      base,
      config({ overrides: { a: { label: "Renamed", hidden: true } } }),
    );
    assert.equal(rows[0].label, "Renamed");
    assert.equal(rows[0].defaultLabel, "A");
    assert.equal(rows[0].hidden, true);
  });

  it("keeps a raw override (with spaces) in the editor but falls back when blank", () => {
    const base = buildLegend([makeLayer({ id: "a", name: "A" })]);
    // A non-blank override is shown verbatim so the input can hold spaces.
    const spaced = legendEditorRows(base, config({ overrides: { a: { label: "My label " } } }));
    assert.equal(spaced[0].label, "My label ");
    // A whitespace-only override is treated as no override (shows the default).
    const blank = legendEditorRows(base, config({ overrides: { a: { label: "   " } } }));
    assert.equal(blank[0].label, "A");
  });
});

describe("legend config mutations", () => {
  it("sets a label and clears it when blank or equal to the default", () => {
    const set = setLegendItemLabel(config(), "a", "Custom", "A");
    assert.equal(set.overrides.a.label, "Custom");
    const cleared = setLegendItemLabel(set, "a", "  ", "A");
    assert.equal(cleared.overrides.a, undefined);
    const sameAsDefault = setLegendItemLabel(config(), "a", "A", "A");
    assert.equal(sameAsDefault.overrides.a, undefined);
  });

  it("preserves a hidden flag when the label is cleared", () => {
    const hidden = toggleLegendItemHidden(config(), "a");
    const cleared = setLegendItemLabel(hidden, "a", "", "A");
    assert.equal(cleared.overrides.a.hidden, true);
    assert.equal(cleared.overrides.a.label, undefined);
  });

  it("toggles the hidden flag and prunes when toggled back off", () => {
    const on = toggleLegendItemHidden(config(), "a");
    assert.equal(on.overrides.a.hidden, true);
    const off = toggleLegendItemHidden(on, "a");
    assert.equal(off.overrides.a, undefined);
  });

  it("reorders an entry and writes the full order list", () => {
    const moved = reorderLegendEntry(config(), ["top", "bottom"], "bottom", "up");
    assert.deepEqual(moved.order, ["bottom", "top"]);
  });

  it("ignores a move past the ends", () => {
    const unchanged = reorderLegendEntry(config(), ["top", "bottom"], "top", "up");
    assert.deepEqual(unchanged.order, []);
  });
});

describe("buildLegend proportional size", () => {
  it("emits a three-step size ramp for a point layer with proportional sizing", () => {
    const legend = buildLegend([
      makeLayer({
        id: "apiaries",
        name: "Apiaries",
        metadata: { geometryType: "point" },
        style: {
          vectorStyleMode: "single",
          fillColor: "#3b82f6",
          proportionalSizeEnabled: true,
          proportionalSizeProperty: "nb_ruches",
          proportionalSizeMinValue: 2,
          proportionalSizeMaxValue: 48,
          proportionalSizeMinRadius: 4,
          proportionalSizeMaxRadius: 24,
        } as unknown as LayerStyle,
      }),
    ]);
    assert.equal(legend.length, 1);
    assert.deepEqual(
      legend[0].swatches.map((swatch) => [swatch.label, swatch.size, swatch.color]),
      [
        ["2", 4, "#3b82f6"],
        ["25", 14, "#3b82f6"],
        ["48", 24, "#3b82f6"],
      ],
    );
  });

  it("omits the size ramp for polygon layers", () => {
    const legend = buildLegend([
      makeLayer({
        id: "zones",
        name: "Zones",
        metadata: { geometryType: "polygon" },
        style: {
          vectorStyleMode: "single",
          fillColor: "#22c55e",
          proportionalSizeEnabled: true,
          proportionalSizeProperty: "area",
          proportionalSizeMinValue: 0,
          proportionalSizeMaxValue: 100,
          proportionalSizeMinRadius: 4,
          proportionalSizeMaxRadius: 24,
        } as unknown as LayerStyle,
      }),
    ]);
    assert.deepEqual(legend[0].swatches, [{ color: "#22c55e" }]);
  });

  it("preserves sizes through applyLegendConfig", () => {
    const base = buildLegend([
      makeLayer({
        id: "pts",
        name: "Points",
        metadata: { geometryType: "point" },
        style: {
          vectorStyleMode: "single",
          fillColor: "#111111",
          proportionalSizeEnabled: true,
          proportionalSizeProperty: "pop",
          proportionalSizeMinValue: 0,
          proportionalSizeMaxValue: 100,
          proportionalSizeMinRadius: 4,
          proportionalSizeMaxRadius: 12,
        } as unknown as LayerStyle,
      }),
    ]);
    const applied = applyLegendConfig(base, config());
    assert.deepEqual(
      applied[0].swatches.map((swatch) => swatch.size),
      [4, 8, 12],
    );
  });

  it("pairs sampled graduated colors with sizes from the same displayed stops", () => {
    // More than MAX_RAMP_SWATCHES (6) classes: sampling must keep each
    // displayed color/label paired with the size for that same stop, not an
    // index into the unsampled list.
    const stops = Array.from({ length: 10 }, (_, index) => ({
      value: index * 10,
      color: `#${(index * 25).toString(16).padStart(2, "0")}0000`,
    }));
    const legend = buildLegend([
      makeLayer({
        id: "many",
        name: "Many classes",
        metadata: { geometryType: "point" },
        style: {
          vectorStyleMode: "graduated",
          vectorStyleProperty: "pop",
          vectorStyleStops: stops,
          fillColor: "#ffffff",
          proportionalSizeEnabled: true,
          proportionalSizeProperty: "pop",
          proportionalSizeMinValue: 0,
          proportionalSizeMaxValue: 90,
          proportionalSizeMinRadius: 4,
          proportionalSizeMaxRadius: 22,
        } as unknown as LayerStyle,
      }),
    ]);
    assert.equal(legend[0].swatches.length, 6);
    // Even sample of 10 → values 0,20,40,50,70,90. Sizes use midpoints between
    // consecutive displayed stops (open-ended top class at its lower bound).
    const sizeAt = (value: number) => 4 + (value / 90) * 18;
    assert.deepEqual(
      legend[0].swatches.map((swatch) => [swatch.label, swatch.size]),
      [
        ["≥ 0", sizeAt(10)],
        ["≥ 20", sizeAt(30)],
        ["≥ 40", sizeAt(45)],
        ["≥ 50", sizeAt(60)],
        ["≥ 70", sizeAt(80)],
        ["≥ 90", sizeAt(90)],
      ],
    );
  });
});

describe("print legend follows the on-map Legend panel's class names (#3471)", () => {
  const graduated = (stopCount: number) =>
    makeLayer({
      style: {
        vectorStyleMode: "graduated",
        vectorStyleProperty: "median_income",
        vectorStyleStops: Array.from({ length: stopCount }, (_, index) => ({
          value: index * 1000,
          color: "#000000",
        })),
      } as LayerStyle,
    });

  it("keys the panel rows the way the on-map legend does", () => {
    assert.equal(panelLegendRowKey("layer-1", 2), legendRowKey("layer-1", 2));
  });

  it("prints a class renamed in the on-map Legend panel", () => {
    const base = buildLegend([graduated(3)]);
    const legendConfig = config({
      overrides: { [legendRowKey("layer-1", 1)]: { label: "Middle income" } },
    });
    const applied = applyLegendConfig(base, legendConfig);
    assert.deepEqual(
      applied[0].swatches.map((swatch) => swatch.label),
      ["≥ 0", "Middle income", "≥ 2000"],
    );
    const editorRow = legendEditorRows(base, legendConfig).find((row) => row.key === "layer-1::1");
    assert.equal(editorRow?.defaultLabel, "Middle income");
    assert.equal(editorRow?.label, "Middle income");
  });

  it("lets a Print Layout rename win over the panel's", () => {
    const applied = applyLegendConfig(
      buildLegend([graduated(3)]),
      config({
        overrides: {
          [legendRowKey("layer-1", 1)]: { label: "Panel name" },
          "layer-1::1": { label: "Print name" },
        },
      }),
    );
    assert.equal(applied[0].swatches[1].label, "Print name");
  });

  it("maps sampled graduated swatches back to their own panel rows", () => {
    const base = buildLegend([graduated(10)]);
    // Ten classes sample to six print swatches; the last is the panel's row 9.
    assert.equal(base[0].swatches.length, 6);
    assert.equal(base[0].swatches.at(-1)?.panelRowIndex, 9);
    const applied = applyLegendConfig(
      base,
      config({ overrides: { [legendRowKey("layer-1", 9)]: { label: "Top" } } }),
    );
    assert.equal(applied[0].swatches.at(-1)?.label, "Top");
  });

  it("ignores panel row names while the layer has a hand-authored panel entry", () => {
    const applied = applyLegendConfig(
      buildLegend([graduated(3)]),
      config({
        overrides: { [legendRowKey("layer-1", 1)]: { label: "Custom item" } },
        customEntries: { "layer-1": { items: [] } },
      }),
    );
    assert.equal(applied[0].swatches[1].label, "≥ 1000");
  });

  it("carries arrow labels renamed in the on-map Legend panel into Print Layout", () => {
    const singleArrow = makeLayer({
      geojson: polygonGeojson(),
      metadata: { geometryType: "polygon" },
      style: {
        ...DEFAULT_LAYER_STYLE,
        geometryGenerator: "arrow",
        geometryGeneratorArrowProperty: "count",
        geometryGeneratorArrowMaxValue: 10,
      },
    });
    const baseSingle = buildLegend([singleArrow]);
    assert.equal(baseSingle[0].swatches[1].generated, true);
    assert.equal(baseSingle[0].swatches[1].panelRowIndex, 0);
    assert.equal(baseSingle[0].swatches[2].panelRowIndex, 1);
    const appliedSingle = applyLegendConfig(
      baseSingle,
      config({
        overrides: { [legendRowKey("layer-1", 0)]: { label: "Peak growth" } },
      }),
    );
    assert.equal(appliedSingle[0].swatches[1].label, "Peak growth");
    assert.equal(appliedSingle[0].swatches[1].generated, true);
    assert.equal(appliedSingle[0].swatches[0].generated, undefined);

    const capped = buildLegend(
      [
        makeLayer({
          geojson: polygonGeojson(),
          metadata: { geometryType: "polygon" },
          style: {
            ...DEFAULT_LAYER_STYLE,
            geometryGenerator: "arrow",
            geometryGeneratorArrowProperty: "count",
            geometryGeneratorArrowMaxValue: 10,
            geometryGeneratorArrowMaxLength: 200,
          },
        }),
      ],
      { maxArrowLength: 99 },
    );
    // Half of 99 and 49.5 pixels, and the light edge.
    assert.deepEqual(
      capped[0].swatches.slice(1).map((swatch) => swatch.size),
      [50.5, 25.75],
    );

    const graduatedArrow = makeLayer({
      geojson: polygonGeojson(),
      metadata: { geometryType: "polygon" },
      style: {
        ...DEFAULT_LAYER_STYLE,
        vectorStyleMode: "graduated",
        vectorStyleStops: [
          { value: 0, color: "#111111" },
          { value: 5, color: "#222222" },
          { value: 10, color: "#333333" },
        ],
        geometryGenerator: "arrow",
        geometryGeneratorArrowProperty: "count",
        geometryGeneratorArrowMaxValue: 10,
      },
    });
    const baseGraduated = buildLegend([graduatedArrow]);
    assert.equal(baseGraduated[0].swatches[3].panelRowIndex, 3);
    assert.equal(baseGraduated[0].swatches[4].panelRowIndex, 4);
    const appliedGraduated = applyLegendConfig(
      baseGraduated,
      config({
        overrides: { [legendRowKey("layer-1", 3)]: { label: "Max flow" } },
      }),
    );
    assert.equal(appliedGraduated[0].swatches[3].label, "Max flow");
  });

  it("prints the class labels set in the Style panel", () => {
    const legend = buildLegend([
      makeLayer({
        style: {
          vectorStyleMode: "categorized",
          vectorStyleStops: [
            { value: "a", color: "#111111", label: "Alpha" },
            { value: "b", color: "#222222" },
          ],
        } as LayerStyle,
      }),
    ]);
    assert.deepEqual(
      legend[0].swatches.map((swatch) => swatch.label),
      ["Alpha", "b"],
    );
  });
});

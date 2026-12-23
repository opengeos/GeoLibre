import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { FeatureCollection, Geometry } from "geojson";
import {
  clearVectorDatasets,
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  type SimilarFieldScore,
} from "@geolibre/core";
import {
  followsMapView,
  formatSimilarValue,
  isNarrowedOnMap,
  isPartlyLoaded,
  similarFeatureExtent,
  similarFeatureName,
  similarFieldLabel,
  similarValue,
  similarityShare,
  splitSimilarityReasons,
  type SimilarViewLayer,
} from "../apps/geolibre-desktop/src/lib/similar-features-view";
import { geojsonLayer } from "./helpers/layer-fixtures";

// How the Find similar features panel words a search.
// tests/similar-features.test.ts covers the scoring itself.

afterEach(() => {
  clearVectorDatasets();
});

const PLAIN: SimilarViewLayer = {};

describe("a field's label and a value's text", () => {
  const designed: SimilarViewLayer = {
    popup: {
      fields: [
        { field: "residents", label: "Residents", kind: "number", format: { thousands: true } },
        { field: "area km2", kind: "number", format: { decimals: 1, suffix: " km²" } },
        { field: "blank label", label: "   " },
      ],
    },
  };

  it("uses the label the layer's popup gives a field, else its name", () => {
    assert.equal(similarFieldLabel(designed, "residents"), "Residents");
    assert.equal(similarFieldLabel(designed, "area km2"), "area km2");
    assert.equal(similarFieldLabel(designed, "blank label"), "blank label");
    assert.equal(similarFieldLabel(designed, "depth_m"), "depth_m");
    assert.equal(similarFieldLabel(PLAIN, "residents"), "residents");
  });

  it("prints a value the way the layer's popup formats it", () => {
    assert.equal(formatSimilarValue(designed, "residents", 2400000, "en"), "2,400,000");
    assert.equal(formatSimilarValue(designed, "residents", 2400000, "de"), "2.400.000");
    assert.equal(formatSimilarValue(designed, "area km2", 14.46, "en"), "14.5 km²");
  });

  it("prints a value the popup does not format as it is stored", () => {
    assert.equal(formatSimilarValue(designed, "depth_m", 7.4, "en"), "7.4");
    assert.equal(formatSimilarValue(PLAIN, "residents", 2400000, "en"), "2400000");
    assert.equal(formatSimilarValue(PLAIN, "kind", " ferry ", "en"), "ferry");
    assert.equal(formatSimilarValue(PLAIN, "lighthouse", false, "en"), "false");
  });

  it("prints nothing for a missing value", () => {
    assert.equal(formatSimilarValue(designed, "residents", null, "en"), "");
    assert.equal(formatSimilarValue(designed, "residents", "", "en"), "");
    assert.equal(formatSimilarValue(PLAIN, "kind", undefined, "en"), "");
    assert.equal(formatSimilarValue(PLAIN, "kind", "   ", "en"), "");
  });

  it("prints nothing for a picture stored in the data", () => {
    const picture = `data:image/png;base64,${"A".repeat(4000)}`;
    assert.equal(formatSimilarValue(PLAIN, "photo", picture, "en"), "");
    assert.equal(formatSimilarValue(PLAIN, "photos", [picture, picture], "en"), "");
  });

  it("survives a popup whose field list is not a list", () => {
    const broken = { popup: { fields: "residents" } } as unknown as SimilarViewLayer;
    assert.equal(similarFieldLabel(broken, "residents"), "residents");
    assert.equal(formatSimilarValue(broken, "residents", 12, "en"), "12");
  });
});

describe("a feature's value for a field", () => {
  it("is the feature's own, never what every object carries under that name", () => {
    const properties = { constructor: "Obras Marea", depth: 0, blank: null };
    assert.equal(similarValue(properties, "constructor"), "Obras Marea");
    assert.equal(similarValue(properties, "depth"), 0);
    assert.equal(similarValue(properties, "blank"), null);
    assert.equal(similarValue(properties, "absent"), undefined);
    // A feature without the field has no builder, and prints as no value.
    assert.equal(similarValue({ depth: 3 }, "constructor"), undefined);
    assert.equal(similarValue({ depth: 3 }, "toString"), undefined);
    assert.equal(
      formatSimilarValue(PLAIN, "constructor", similarValue({ depth: 3 }, "constructor")),
      "",
    );
  });
});

describe("what the panel says about a layer", () => {
  /** A cloud warehouse layer's own record of its query. */
  const warehouse = (patch: Record<string, unknown>) => ({
    metadata: {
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
    },
  });

  it("knows a layer that swaps its features as the map moves", () => {
    assert.equal(followsMapView({ metadata: { viewportLoading: true } }), true);
    assert.equal(followsMapView(warehouse({ autoViewportRefresh: true })), true);

    assert.equal(followsMapView(warehouse({})), false);
    assert.equal(followsMapView({ metadata: { viewportLoading: false } }), false);
    // Only the flag itself counts, not something that reads like it.
    assert.equal(followsMapView({ metadata: { viewportLoading: "true" } }), false);
    assert.equal(followsMapView({ metadata: {} }), false);
    assert.equal(followsMapView({}), false);
  });

  it("knows a layer whose download stopped at its feature cap", () => {
    // Each source records it its own way.
    assert.equal(isPartlyLoaded({ metadata: { truncated: true } }), true);
    assert.equal(isPartlyLoaded({ metadata: { icebergTruncated: true } }), true);
    assert.equal(isPartlyLoaded(warehouse({ truncated: true })), true);

    assert.equal(
      isPartlyLoaded({ metadata: { truncated: false, icebergTruncated: false } }),
      false,
    );
    assert.equal(isPartlyLoaded(warehouse({ truncated: false })), false);
    assert.equal(isPartlyLoaded(warehouse({})), false);
    assert.equal(isPartlyLoaded({ metadata: { truncated: "yes" } }), false);
    assert.equal(isPartlyLoaded({ metadata: { icebergTruncated: "yes" } }), false);
    assert.equal(isPartlyLoaded({ metadata: {} }), false);
    assert.equal(isPartlyLoaded({}), false);
  });

  it("knows a layer with features hidden on the map", () => {
    const hides = (patch: Parameters<typeof geojsonLayer>[0]) =>
      isNarrowedOnMap(geojsonLayer(patch));
    assert.equal(hides({ filterExpression: [">", ["get", "residents"], 1000] }), true);
    assert.equal(
      hides({
        quickFilters: [{ id: "big", field: "residents", kind: "range", min: 10, max: null }],
      }),
      true,
    );
    assert.equal(
      hides({ levelFilter: { field: "level", mode: "only", level: "1", values: [1] } }),
      true,
    );
    // The Time Slider's window and a filter set by an embedding page.
    assert.equal(hides({ timeFilter: ["<", ["get", "year"], 1990] }), true);
    assert.equal(hides({ embedFilter: ["==", ["get", "kind"], "ferry"] }), true);

    // Rule-based symbology draws nothing for features matching no rule only
    // once its catch-all rule is switched off.
    const ruled = (elseEnabled: boolean) => ({
      style: {
        ...DEFAULT_LAYER_STYLE,
        vectorStyleMode: "rule-based" as const,
        vectorRules: [
          {
            id: "big",
            label: "Big",
            filter: '[">", ["get", "residents"], 1000]',
            color: "#ff0000",
            isElse: false,
          },
          {
            id: "else",
            label: "Else",
            filter: "",
            color: "#cccccc",
            isElse: true,
            enabled: elseEnabled,
          },
        ],
      },
    });
    assert.equal(hides(ruled(false)), true);
    assert.equal(hides(ruled(true)), false);
    // Annotations are switched off one feature at a time.
    const notes = (visible: boolean) => ({
      metadata: { sourceKind: "annotation" },
      geojson: {
        type: "FeatureCollection" as const,
        features: [{ type: "Feature" as const, geometry: null, properties: { visible } }],
      } as unknown as FeatureCollection,
    });
    assert.equal(hides(notes(false)), true);
    assert.equal(hides(notes(true)), false);

    assert.equal(hides({}), false);
    assert.equal(hides({ filterExpression: [], timeFilter: [], embedFilter: [] }), false);
    assert.equal(hides({ quickFilters: [] }), false);
  });
});

describe("what a feature is called", () => {
  it("goes by the title the layer's popup is set to show", () => {
    const layer: SimilarViewLayer = { popup: { titleField: "harbour" } };
    assert.equal(
      similarFeatureName(layer, { harbour: "Hazelmouth", name: "ignored" }),
      "Hazelmouth",
    );
  });

  it("falls back to a field called name, title or label, in that order", () => {
    assert.equal(similarFeatureName(PLAIN, { label: "L", title: "T", name: "N" }), "N");
    assert.equal(similarFeatureName(PLAIN, { label: "L", title: "T" }), "T");
    assert.equal(similarFeatureName(PLAIN, { label: "L" }), "L");
    assert.equal(similarFeatureName(PLAIN, { NAME: "Upper" }), "Upper");
    assert.equal(similarFeatureName(PLAIN, { Title: 42 }), "42");
  });

  it("skips a name that is blank or not text", () => {
    assert.equal(similarFeatureName(PLAIN, { name: "  ", title: "Fallback" }), "Fallback");
    assert.equal(similarFeatureName(PLAIN, { name: { en: "Nested" }, label: "Flat" }), "Flat");
    assert.equal(similarFeatureName(PLAIN, { name: true }), null);
    assert.equal(similarFeatureName(PLAIN, { name: null }), null);
  });

  it("uses the next title when the configured one is empty for this feature", () => {
    const layer: SimilarViewLayer = { popup: { titleField: "harbour" } };
    assert.equal(similarFeatureName(layer, { harbour: "", name: "Hazelmouth" }), "Hazelmouth");
  });

  it("never names a feature by a field the author hid", () => {
    const hidden: SimilarViewLayer = {
      popup: { titleField: "owner" },
      fieldVisibility: { owner: "hidden", name: "excluded" },
    };
    assert.equal(similarFeatureName(hidden, { owner: "A. Person", name: "Lot 7" }), null);
    assert.equal(
      similarFeatureName(hidden, { owner: "A. Person", name: "Lot 7", title: "Corner lot" }),
      "Corner lot",
    );
  });

  it("has no name for a feature with nothing to call it by", () => {
    assert.equal(similarFeatureName(PLAIN, { residents: 420, kind: "fishing" }), null);
    assert.equal(similarFeatureName(PLAIN, {}), null);
  });
});

describe("the share printed for a similarity", () => {
  it("rounds to a whole percent", () => {
    assert.equal(similarityShare(0.9565), 0.96);
    assert.equal(similarityShare(0.5), 0.5);
    assert.equal(similarityShare(0.254), 0.25);
  });

  it("keeps 100% for a feature that is the same on every field", () => {
    assert.equal(similarityShare(1), 1);
    assert.equal(similarityShare(0.9999), 0.99);
    assert.equal(similarityShare(0.996), 0.99);
  });

  it("keeps 0% for a feature at the other end on every field", () => {
    assert.equal(similarityShare(0), 0);
    assert.equal(similarityShare(0.0001), 0.01);
    assert.equal(similarityShare(0.004), 0.01);
  });

  it("stays within 0% to 100% whatever it is handed", () => {
    assert.equal(similarityShare(-0.2), 0);
    assert.equal(similarityShare(1.3), 1);
    assert.equal(similarityShare(Number.NaN), 0);
  });
});

describe("the fields named under a match", () => {
  const score = (field: string, similarity: number): SimilarFieldScore => ({
    field,
    kind: "number",
    similarity,
  });
  const named = (scores: SimilarFieldScore[], closestCount?: number) => {
    const { closest, furthest } = splitSimilarityReasons(scores, closestCount);
    return { closest: closest.map((s) => s.field), furthest: furthest?.field ?? null };
  };

  it("names the two closest fields and the one furthest apart", () => {
    const scores = [score("a", 0.4), score("b", 0.95), score("c", 0.7), score("d", 0.99)];
    assert.deepEqual(named(scores), { closest: ["d", "b"], furthest: "a" });
  });

  it("keeps the order the fields were compared in when they are level", () => {
    const scores = [score("a", 0.8), score("b", 0.8), score("c", 0.8), score("d", 0.4)];
    assert.deepEqual(named(scores), { closest: ["a", "b"], furthest: "d" });
    const lowest = [score("a", 0.9), score("b", 0.4), score("c", 0.4)];
    assert.deepEqual(named(lowest), { closest: ["a", "b"], furthest: "c" });
  });

  it("names no furthest field when the features are level on every field", () => {
    const scores = [score("a", 0.8), score("b", 0.8), score("c", 0.8), score("d", 0.8)];
    assert.deepEqual(named(scores), { closest: ["a", "b"], furthest: null });
    // Standings one place apart come out a hair different by arithmetic alone.
    const places = [score("a", 1 - (1 / 23 - 0 / 23)), score("b", 1 - (14 / 23 - 13 / 23))];
    assert.notEqual(places[0].similarity, places[1].similarity);
    assert.deepEqual(named(places), { closest: ["a", "b"], furthest: null });
  });

  it("keeps the compared order of fields that differ by arithmetic alone", () => {
    // The second field comes out a hair higher, and is still named second.
    const scores = [
      score("a", 1 - (14 / 23 - 13 / 23)),
      score("b", 1 - (1 / 23 - 0 / 23)),
      score("c", 0.5),
    ];
    assert.ok(scores[1].similarity > scores[0].similarity);
    assert.deepEqual(named(scores), { closest: ["a", "b"], furthest: "c" });
  });

  it("names a field once: the furthest is never also a closest", () => {
    assert.deepEqual(named([score("a", 0.9), score("b", 0.2)]), { closest: ["a"], furthest: "b" });
    assert.deepEqual(named([score("a", 0.2), score("b", 0.9), score("c", 0.5)]), {
      closest: ["b", "c"],
      furthest: "a",
    });
  });

  it("names no furthest field when the features agree on every field", () => {
    assert.deepEqual(named([score("a", 1), score("b", 1), score("c", 1)]), {
      closest: ["a", "b"],
      furthest: null,
    });
  });

  it("names the only field as the closest", () => {
    assert.deepEqual(named([score("a", 0.3)]), { closest: ["a"], furthest: null });
    assert.deepEqual(named([]), { closest: [], furthest: null });
  });

  it("names as many closest fields as asked for", () => {
    const scores = [score("a", 0.4), score("b", 0.95), score("c", 0.7), score("d", 0.99)];
    assert.deepEqual(named(scores, 1), { closest: ["d"], furthest: "a" });
    assert.deepEqual(named(scores, 9), { closest: ["d", "b", "c"], furthest: "a" });
  });

  it("leaves the scores it was given in their order", () => {
    const scores = [score("a", 0.4), score("b", 0.95)];
    splitSimilarityReasons(scores);
    assert.deepEqual(
      scores.map((s) => s.field),
      ["a", "b"],
    );
  });
});

describe("the extent of a match", () => {
  const square: Geometry = {
    type: "Polygon",
    coordinates: [
      [
        [-106, 42],
        [-104, 42],
        [-104, 44],
        [-106, 44],
        [-106, 42],
      ],
    ],
  };
  const places: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: square, properties: { name: "Square" } },
      { type: "Feature", geometry: { type: "Point", coordinates: [12, -7] }, properties: {} },
      { type: "Feature", geometry: null as never, properties: { name: "Nowhere" } },
    ],
  };

  it("is the box around the feature's geometry", () => {
    assert.deepEqual(similarFeatureExtent({ geojson: places }, 0), [-106, 42, -104, 44]);
    assert.deepEqual(similarFeatureExtent({ geojson: places }, 1), [12, -7, 12, -7]);
  });

  it("is nothing for a feature with no geometry, or no such feature", () => {
    assert.equal(similarFeatureExtent({ geojson: places }, 2), null);
    assert.equal(similarFeatureExtent({ geojson: places }, 3), null);
    assert.equal(similarFeatureExtent({ geojson: places }, -1), null);
    assert.equal(similarFeatureExtent({}, 0), null);
  });

  it("reads a feature held as GeoArrow, inline or outside the store", () => {
    // A batch holds one kind of geometry.
    const points: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", geometry: { type: "Point", coordinates: [12, -7] }, properties: {} },
        { type: "Feature", geometry: { type: "Point", coordinates: [-30, 55] }, properties: {} },
      ],
    };
    const batch = featureCollectionToGeoArrow(points, { columnar: true });
    assert.ok(batch, "the points pack into a batch");
    assert.deepEqual(similarFeatureExtent({ geoarrow: batch }, 0), [12, -7, 12, -7]);
    assert.deepEqual(similarFeatureExtent({ geoarrow: batch }, 1), [-30, 55, -30, 55]);
    const datasetId = registerVectorDataset(batch);
    assert.deepEqual(similarFeatureExtent({ datasetId }, 1), [-30, 55, -30, 55]);
    assert.equal(similarFeatureExtent({ datasetId }, 5), null);
  });
});

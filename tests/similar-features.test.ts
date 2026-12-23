import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import {
  canFindSimilarFeatures,
  clearVectorDatasets,
  defaultSimilarityFields,
  featureCollectionToGeoArrow,
  findSimilarFeatures,
  forgetSimilarFeatures,
  listSimilarityFields,
  registerVectorDataset,
  type GeoArrowBatch,
  type SimilarFeaturesLayerLike,
  type SimilarFeaturesResult,
} from "@geolibre/core";

// Find similar features: the features of a layer most like one of them, by
// their attributes. These cover the scoring; tests/similar-features-view.test.ts
// covers how the panel words a result, and
// tests/component-similar-features-panel.test.ts the panel itself.

afterEach(() => {
  clearVectorDatasets();
});

type Row = Record<string, unknown> | null;

/** A point collection holding one feature per property record. */
function collection(rows: Row[], ids?: Array<string | number | undefined>): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: rows.map((properties, index) => ({
      type: "Feature",
      ...(ids?.[index] === undefined ? {} : { id: ids[index] }),
      geometry: { type: "Point", coordinates: [index, 0] },
      properties,
    })),
  };
}

function layerOf(rows: Row[], ids?: Array<string | number | undefined>): SimilarFeaturesLayerLike {
  return { geojson: collection(rows, ids) };
}

/** The same features as a GeoArrow batch, in columns or as row objects. */
function batchOf(features: FeatureCollection, columnar: boolean): GeoArrowBatch {
  const batch = featureCollectionToGeoArrow(features, { columnar });
  assert.ok(batch, "the features pack into a batch");
  assert.equal(Boolean(batch.columns), columnar);
  return batch;
}

/** The search, which these layers and ids always answer. */
function search(
  layer: SimilarFeaturesLayerLike,
  referenceId: string,
  fields: string[],
  limit?: number,
): SimilarFeaturesResult {
  const result = findSimilarFeatures(layer, referenceId, fields, limit);
  assert.ok(result, "the layer can be searched and holds the reference");
  return result;
}

/** Each match as `[its name, its similarity]`, similarities to six places. */
function ranked(result: SimilarFeaturesResult): Array<[unknown, number]> {
  return result.matches.map((match) => [
    match.properties.name,
    Math.round(match.similarity * 1e6) / 1e6,
  ]);
}

const names = (result: SimilarFeaturesResult) =>
  result.matches.map((match) => match.properties.name);

/**
 * A layer whose features count every reading of an attribute, to tell work
 * done again from work remembered.
 */
function countingLayer(rows: Array<Record<string, unknown>>): {
  layer: SimilarFeaturesLayerLike;
  reads: () => number;
} {
  let reads = 0;
  const counted = rows.map((row) => {
    const bag: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      Object.defineProperty(bag, key, {
        enumerable: true,
        get() {
          reads++;
          return value;
        },
      });
    }
    return bag;
  });
  return { layer: layerOf(counted), reads: () => reads };
}

// Sorted by residents: Elm 75, Cedar 150, Alder 900, Dogwood 2600, Birch 4200,
// so their standings are 0, 0.25, 0.5, 0.75 and 1.
const TOWNS = [
  { name: "Alder", residents: 900, kind: "ferry", lighthouse: true },
  { name: "Birch", residents: 4200, kind: "cargo", lighthouse: true },
  { name: "Cedar", residents: 150, kind: "ferry", lighthouse: false },
  { name: "Dogwood", residents: 2600, kind: "cargo", lighthouse: false },
  { name: "Elm", residents: 75, kind: "fishing", lighthouse: true },
];
const DOGWOOD = "3";

describe("the fields features can be compared by", () => {
  it("lists them in the data's order, numbers apart from text and true/false", () => {
    assert.deepEqual(listSimilarityFields(layerOf(TOWNS)), [
      { name: "name", kind: "category", identifier: false },
      { name: "residents", kind: "number", identifier: false },
      { name: "kind", kind: "category", identifier: false },
      { name: "lighthouse", kind: "category", identifier: false },
    ]);
  });

  it("takes a field holding numbers and text as text", () => {
    const fields = listSimilarityFields(layerOf([{ zone: 4 }, { zone: "4b" }, { zone: 7 }]));
    assert.deepEqual(fields, [{ name: "zone", kind: "category", identifier: false }]);
  });

  it("does not let a missing, blank or non-finite value decide a field's kind", () => {
    const fields = listSimilarityFields(
      layerOf([
        { depth: 3 },
        { depth: null },
        { depth: "  " },
        { depth: Number.NaN },
        { depth: Number.POSITIVE_INFINITY },
        { depth: 8 },
        {},
        null,
      ]),
    );
    assert.deepEqual(fields, [{ name: "depth", kind: "number", identifier: false }]);
  });

  it("leaves out a field that cannot tell two features apart", () => {
    const fields = listSimilarityFields(
      layerOf([
        { country: "Elbonia", empty: null, blank: "", shape: { sides: 4 }, tags: ["a"], n: 1 },
        {
          country: "Elbonia",
          empty: undefined,
          blank: " ",
          shape: { sides: 3 },
          tags: ["b"],
          n: 2,
        },
      ]),
    );
    assert.deepEqual(
      fields.map((field) => field.name),
      ["n"],
    );
  });

  it("does not offer lists of pictures stored as text", () => {
    const pictures = (fill: string) => JSON.stringify([`data:image/png;base64,${fill.repeat(64)}`]);
    const layer = layerOf([
      { photos: pictures("A"), tags: '["a"]' },
      { photos: pictures("B"), tags: '["b"]' },
    ]);
    assert.deepEqual(
      listSimilarityFields(layer).map((field) => field.name),
      ["tags"],
    );
  });

  it("compares 64-bit integers as numbers", () => {
    const layer = layerOf([{ n: 10n }, { n: 40n }, { n: 20n }]);
    assert.deepEqual(
      listSimilarityFields(layer).map((field) => [field.name, field.kind]),
      [["n", "number"]],
    );
    assert.deepEqual(
      search(layer, "0", ["n"]).matches.map((match) => [match.index, match.similarity]),
      [
        [2, 0.5],
        [1, 0],
      ],
    );
    // Too large for a number to hold exactly, so told apart as text.
    const large = layerOf([{ n: 9007199254740993n }, { n: 9007199254740992n }]);
    assert.equal(listSimilarityFields(large)[0].kind, "category");
  });

  it("does not offer pictures stored in the data", () => {
    const picture = (fill: string) => `data:image/png;base64,${fill.repeat(64)}`;
    const layer = layerOf([
      { name: "a", photo: picture("A"), sketch: picture("C"), n: 1 },
      { name: "b", photo: picture("B"), sketch: "none", n: 2 },
      { name: "c", photo: picture("A"), sketch: "pencil", n: 3 },
    ]);
    // `photo` holds nothing but pictures. `sketch` holds text too, and stays.
    assert.deepEqual(
      listSimilarityFields(layer).map((field) => field.name),
      ["name", "sketch", "n"],
    );
    // A picture is no value: the feature holding one is not compared on it.
    const result = search(layer, "1", ["sketch"]);
    assert.deepEqual(ranked(result), [["c", 0]]);
    assert.deepEqual(search(layer, "0", ["sketch", "n"]).skipped, ["sketch"]);
  });

  it("leaves out a field the author hid or excluded, and GeoLibre's own columns", () => {
    const layer: SimilarFeaturesLayerLike = {
      ...layerOf([
        { a: 1, b: 1, c: 1, __geolibre_row: 1 },
        { a: 2, b: 2, c: 2, __geolibre_row: 2 },
      ]),
      fieldVisibility: { a: "hidden", b: "excluded" },
    };
    assert.deepEqual(
      listSimilarityFields(layer).map((field) => field.name),
      ["c"],
    );
  });

  it("offers a field named like something every object has", () => {
    // "Constructor" is Spanish for builder, and a permits table can have one.
    const rows: Row[] = [
      { constructor: "Obras Marea", toString: 4, valueOf: true, plain: 1 },
      { constructor: "Hermanos Cala", toString: 9, valueOf: false, plain: 2 },
      { plain: 3 },
    ];
    const names = (layer: SimilarFeaturesLayerLike) =>
      listSimilarityFields(layer).map((field) => field.name);
    assert.deepEqual(names(layerOf(rows)), ["constructor", "toString", "valueOf", "plain"]);
    // Hiding one field hides that field, not the ones objects are born with.
    assert.deepEqual(names({ ...layerOf(rows), fieldVisibility: { plain: "hidden" } }), [
      "constructor",
      "toString",
      "valueOf",
    ]);
    const both = { constructor: "hidden" as const, valueOf: "excluded" as const };
    assert.deepEqual(names({ ...layerOf(rows), fieldVisibility: both }), ["toString", "plain"]);
    // An entry left behind with no setting hides nothing.
    assert.deepEqual(names({ ...layerOf(rows), fieldVisibility: { plain: undefined as never } }), [
      "constructor",
      "toString",
      "valueOf",
      "plain",
    ]);

    // The third feature has none of them: it is compared on `plain` alone,
    // where it stands a whole 1 from the first. The second differs on the
    // three others and stands half as far on `plain`: (1 + 1 + 1 + 0.5) / 4.
    const result = search(layerOf(rows), "0", ["constructor", "toString", "valueOf", "plain"]);
    assert.deepEqual(
      result.matches.map((match) => [
        match.index,
        match.similarity,
        match.fields.map((score) => score.field),
      ]),
      [
        [1, 0.125, ["constructor", "toString", "valueOf", "plain"]],
        [2, 0, ["plain"]],
      ],
    );
    // And searched from, it has no value for them.
    assert.deepEqual(search(layerOf(rows), "2", ["constructor", "toString", "plain"]).skipped, [
      "constructor",
      "toString",
    ]);
  });

  it("marks a row identifier by its name, in any letter case", () => {
    const fields = listSimilarityFields(
      layerOf([
        { OBJECTID: 1, fid: 10, parcel_id: 7, acres: 2 },
        { OBJECTID: 2, fid: 11, parcel_id: 8, acres: 3 },
      ]),
    );
    assert.deepEqual(
      fields.map((field) => [field.name, field.identifier]),
      [
        ["OBJECTID", true],
        ["fid", true],
        ["parcel_id", false],
        ["acres", false],
      ],
    );
  });

  it("starts from the number fields that are not identifiers", () => {
    const fields = listSimilarityFields(
      layerOf([
        { id: 1, name: "Alder", residents: 900, area: 4, lighthouse: true },
        { id: 2, name: "Birch", residents: 4200, area: 9, lighthouse: false },
      ]),
    );
    assert.deepEqual(defaultSimilarityFields(fields), ["residents", "area"]);
  });

  it("starts from the first twelve number fields of a wide table", () => {
    const wide = (seed: number) =>
      Object.fromEntries(
        Array.from({ length: 15 }, (_, column) => [`count_${column}`, seed + column]),
      );
    const chosen = defaultSimilarityFields(listSimilarityFields(layerOf([wide(1), wide(50)])));
    assert.deepEqual(
      chosen,
      Array.from({ length: 12 }, (_, column) => `count_${column}`),
    );
  });

  it("offers nothing for a layer that cannot be searched", () => {
    assert.deepEqual(listSimilarityFields(null), []);
    assert.deepEqual(listSimilarityFields({}), []);
    assert.deepEqual(
      listSimilarityFields({ ...layerOf(TOWNS), metadata: { viewportLoading: true } }),
      [],
    );
  });
});

describe("which layers can be searched", () => {
  it("needs the layer's features, inline or as a GeoArrow batch", () => {
    assert.equal(canFindSimilarFeatures(layerOf(TOWNS)), true);
    assert.equal(canFindSimilarFeatures({ geoarrow: batchOf(collection(TOWNS), false) }), true);
    // A vector tile or `duckdb-query` layer holds no features of its own.
    assert.equal(canFindSimilarFeatures({}), false);
    assert.equal(canFindSimilarFeatures(null), false);
    assert.equal(canFindSimilarFeatures(undefined), false);
  });

  it("refuses a layer that holds only the features in view", () => {
    const layer = { ...layerOf(TOWNS), metadata: { viewportLoading: true } };
    assert.equal(canFindSimilarFeatures(layer), false);
    assert.equal(findSimilarFeatures(layer, DOGWOOD, ["residents"]), null);
  });

  it("searches the features a partly loaded layer does hold", () => {
    const layer = { ...layerOf(TOWNS), metadata: { truncated: true } };
    assert.equal(canFindSimilarFeatures(layer), true);
    assert.equal(search(layer, DOGWOOD, ["residents"]).candidates, 4);
  });
});

describe("how alike two features are", () => {
  it("compares a number field by where each value stands in the layer", () => {
    const result = search(layerOf(TOWNS), DOGWOOD, ["residents"]);
    // Dogwood stands at 0.75. Alder (0.5) and Birch (1) are a quarter away,
    // Cedar (0.25) a half and Elm (0) three quarters.
    assert.deepEqual(ranked(result), [
      ["Alder", 0.75],
      ["Birch", 0.75],
      ["Cedar", 0.5],
      ["Elm", 0.25],
    ]);
    assert.deepEqual(result.reference, { index: 3, id: "3", properties: TOWNS[3] });
    assert.deepEqual(result.fields, [{ name: "residents", kind: "number", identifier: false }]);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.candidates, 4);
  });

  it("does not let one extreme value flatten a field", () => {
    // By the field's range, 900 and 45,000 would be 99% alike next to a city
    // of 8,000,000: every town would look the same.
    const layer = layerOf([
      { name: "A", residents: 900 },
      { name: "B", residents: 45_000 },
      { name: "C", residents: 8_000_000 },
      { name: "D", residents: 1_100 },
      { name: "E", residents: 40_000 },
      { name: "F", residents: 5_000 },
      { name: "G", residents: 15_000 },
    ]);
    assert.deepEqual(ranked(search(layer, "0", ["residents"])), [
      ["D", 0.833333],
      ["F", 0.666667],
      ["G", 0.5],
      ["E", 0.333333],
      ["B", 0.166667],
      ["C", 0],
    ]);
  });

  it("gives features sharing a value the same standing", () => {
    // Zeros and ones stand a whole 1 apart, as false and true do.
    const flags = layerOf([
      { name: "a", coastal: 1 },
      { name: "b", coastal: 0 },
      { name: "c", coastal: 1 },
      { name: "d", coastal: 0 },
      { name: "e", coastal: 0 },
    ]);
    assert.deepEqual(ranked(search(flags, "0", ["coastal"])), [
      ["c", 1],
      ["b", 0],
      ["d", 0],
      ["e", 0],
    ]);

    // Four features share 2: they take places 1 to 4 and stand in the middle
    // of them, 2.5 of the way along places 0 to 5.
    const rooms = layerOf([
      { name: "one", rooms: 1 },
      { name: "two-a", rooms: 2 },
      { name: "two-b", rooms: 2 },
      { name: "two-c", rooms: 2 },
      { name: "two-d", rooms: 2 },
      { name: "nine", rooms: 9 },
    ]);
    assert.deepEqual(ranked(search(rooms, "0", ["rooms"])), [
      ["two-a", 0.5],
      ["two-b", 0.5],
      ["two-c", 0.5],
      ["two-d", 0.5],
      ["nine", 0],
    ]);
  });

  it("orders negative numbers, zeros and fractions as numbers", () => {
    const layer = layerOf([
      { name: "deep", level: -1e300 },
      { name: "low", level: -2.5 },
      { name: "minus zero", level: -0 },
      { name: "zero", level: 0 },
      { name: "small", level: 1e-300 },
      { name: "half", level: 0.5 },
      { name: "high", level: 1e300 },
    ]);
    // Standings in sixths of the way, with the two zeros sharing 2.5 of 6:
    // deep 0, low 1, the zeros 2.5, small 4, half 5, high 6.
    assert.deepEqual(ranked(search(layer, "3", ["level"])), [
      ["minus zero", 1],
      ["low", 0.75],
      ["small", 0.75],
      ["deep", 0.583333],
      ["half", 0.583333],
      ["high", 0.416667],
    ]);
  });

  it("orders negative numbers that differ only in their last digits", () => {
    // Longitudes west of Greenwich a metre apart share the upper half of
    // their bits, so their order rests on the lower half alone.
    const layer = layerOf([
      { name: "west", lon: -122.41943 },
      { name: "middle", lon: -122.41942 },
      { name: "east", lon: -122.41941 },
      { name: "far east", lon: 12.5 },
      { name: "edge", lon: -(1 + 2 * Number.EPSILON) },
      { name: "next", lon: -(1 + Number.EPSILON) },
      { name: "one", lon: -1 },
    ]);
    // In order: west, middle, east, edge, next, one, far east.
    assert.deepEqual(ranked(search(layer, "3", ["lon"])), [
      ["one", 0.833333],
      ["next", 0.666667],
      ["edge", 0.5],
      ["east", 0.333333],
      ["middle", 0.166667],
      ["west", 0],
    ]);
  });

  it("takes an infinite number as no value", () => {
    const layer = layerOf([
      { name: "shoal", depth: 1 },
      { name: "bank", depth: 2 },
      { name: "trench", depth: 3 },
      { name: "sky", depth: Number.POSITIVE_INFINITY },
      { name: "pit", depth: Number.NEGATIVE_INFINITY },
    ]);
    // The three depths stand at 0, 0.5 and 1: the infinite ones take no place.
    const result = search(layer, "0", ["depth"]);
    assert.deepEqual(ranked(result), [
      ["bank", 0.5],
      ["trench", 0],
    ]);
    assert.equal(result.candidates, 2);
    assert.deepEqual(search(layer, "3", ["depth"]).skipped, ["depth"]);
  });

  it("compares text and true/false as the same or different", () => {
    const result = search(layerOf(TOWNS), DOGWOOD, ["kind", "lighthouse"]);
    // Dogwood is a cargo port without a lighthouse.
    assert.deepEqual(ranked(result), [
      ["Birch", 0.5],
      ["Cedar", 0.5],
      ["Alder", 0],
      ["Elm", 0],
    ]);
    assert.deepEqual(result.matches[0].fields, [
      { field: "kind", kind: "category", similarity: 1 },
      { field: "lighthouse", kind: "category", similarity: 0 },
    ]);
  });

  it("matches text exactly, and a number only with the same number", () => {
    const layer = layerOf([
      { name: "a", zone: "R1" },
      { name: "b", zone: "r1" },
      { name: "c", zone: "R1 " },
      { name: "d", zone: "R1" },
      { name: "e", zone: 1 },
      { name: "f", zone: "1" },
    ]);
    assert.deepEqual(ranked(search(layer, "0", ["zone"])), [
      ["d", 1],
      ["b", 0],
      ["c", 0],
      ["e", 0],
      ["f", 0],
    ]);
    assert.deepEqual(ranked(search(layer, "4", ["zone"])).slice(0, 1), [["a", 0]]);
  });

  it("averages the fields, each counting the same", () => {
    const result = search(layerOf(TOWNS), DOGWOOD, ["residents", "kind", "lighthouse"]);
    assert.deepEqual(ranked(result), [
      // Birch: a quarter away on residents, the same kind, another lighthouse.
      ["Birch", 0.583333],
      // Cedar: a half away, another kind, the same lighthouse.
      ["Cedar", 0.5],
      // Alder: a quarter away, and different on both.
      ["Alder", 0.25],
      ["Elm", 0.083333],
    ]);
    assert.deepEqual(result.matches[0].fields, [
      { field: "residents", kind: "number", similarity: 0.75 },
      { field: "kind", kind: "category", similarity: 1 },
      { field: "lighthouse", kind: "category", similarity: 0 },
    ]);
  });

  it("returns the fields in the order asked for, once each", () => {
    const result = search(layerOf(TOWNS), DOGWOOD, ["kind", "residents", "kind"]);
    assert.deepEqual(
      result.fields.map((field) => field.name),
      ["kind", "residents"],
    );
    assert.deepEqual(
      result.matches[0].fields.map((score) => score.field),
      ["kind", "residents"],
    );
  });

  it("ignores a field that is not offered", () => {
    const layer = { ...layerOf(TOWNS), fieldVisibility: { kind: "hidden" as const } };
    const result = search(layer, DOGWOOD, ["kind", "no such field", "residents"]);
    assert.deepEqual(
      result.fields.map((field) => field.name),
      ["residents"],
    );
    assert.deepEqual(names(result), ["Alder", "Birch", "Cedar", "Elm"]);
  });

  it("compares by an identifier field when asked", () => {
    const layer = layerOf([
      { name: "a", OBJECTID: 10 },
      { name: "b", OBJECTID: 30 },
      { name: "c", OBJECTID: 20 },
    ]);
    assert.deepEqual(ranked(search(layer, "0", ["OBJECTID"])), [
      ["c", 0.5],
      ["b", 0],
    ]);
  });
});

describe("features with missing values", () => {
  const PATCHY = [
    { name: "ref", a: 10, b: 10, kind: "x" },
    { name: "full", a: 20, b: 20, kind: "y" },
    { name: "no-b", a: 20, b: null, kind: "y" },
    { name: "only-kind", kind: "x" },
    { name: "nothing", a: null, b: "", kind: " " },
    { name: "far", a: 30, b: 30, kind: "y" },
  ];

  it("averages over the fields both features hold a value for", () => {
    const result = search(layerOf(PATCHY), "0", ["a", "b", "kind"]);
    // Standings: a is 0, 0.5 (shared by the two 20s) and 1; b is 0, 0.5 and 1.
    assert.deepEqual(ranked(result), [
      // The only field it can be compared on matches.
      ["only-kind", 1],
      // (0.5 + 0.5 + 1) / 3 apart.
      ["full", 0.333333],
      // (0.5 + 1) / 2 apart: b is left out, not counted as a difference. As
      // one, it would put "no-b" (0.5 + 1 + 1) / 3 apart, level with "far".
      ["no-b", 0.25],
      ["far", 0],
    ]);
    assert.deepEqual(
      result.matches[0].fields.map((score) => score.field),
      ["kind"],
    );
    assert.deepEqual(
      result.matches[2].fields.map((score) => score.field),
      ["a", "kind"],
    );
  });

  it("leaves out a feature with no value for any compared field", () => {
    const result = search(layerOf(PATCHY), "0", ["a", "b", "kind"]);
    assert.equal(result.candidates, 4);
    assert.equal(names(result).includes("nothing"), false);
  });

  it("skips a field the reference has no value for", () => {
    const result = search(layerOf(PATCHY), "2", ["a", "b", "kind"]);
    assert.deepEqual(result.skipped, ["b"]);
    assert.deepEqual(
      result.fields.map((field) => field.name),
      ["a", "kind"],
    );
    assert.deepEqual(ranked(result).slice(0, 1), [["full", 1]]);
  });

  it("finds nothing when the reference has no value for any field asked for", () => {
    const result = search(layerOf(PATCHY), "4", ["a", "b", "kind"]);
    assert.deepEqual(result.skipped, ["a", "b", "kind"]);
    assert.deepEqual(result.fields, []);
    assert.deepEqual(result.matches, []);
    assert.equal(result.candidates, 0);
  });

  it("finds nothing with no field to compare by", () => {
    const result = search(layerOf(PATCHY), "0", []);
    assert.deepEqual(result.matches, []);
    assert.equal(result.candidates, 0);
  });
});

describe("the order of the matches", () => {
  it("lists level features by the fields compared, then by their place in the layer", () => {
    const layer = layerOf([
      { name: "ref", a: 5, kind: "x" },
      { name: "late", a: 5, kind: "x" },
      { name: "one field", a: 5 },
      { name: "early", a: 5, kind: "x" },
      { name: "other", a: 9, kind: "y" },
    ]);
    // All three are the same as the reference wherever they can be compared;
    // "one field" was compared on less.
    assert.deepEqual(ranked(search(layer, "0", ["a", "kind"])), [
      ["late", 1],
      ["early", 1],
      ["one field", 1],
      ["other", 0],
    ]);
  });

  it("treats a feature one place above and one a place below as level", () => {
    // 23 places, so each place is 1/23 of the way: the two differences round
    // differently in the last digit, which must not put Oak before Ivy.
    const rows = Array.from({ length: 24 }, (_, index) => ({
      name: `town ${index}`,
      residents: (index * 7919) % 24,
    }));
    const reference = rows.findIndex((row) => row.residents === 11);
    const result = search(layerOf(rows), String(reference), ["residents"], 4);
    const above = rows.findIndex((row) => row.residents === 12);
    const below = rows.findIndex((row) => row.residents === 10);
    assert.deepEqual(
      result.matches.slice(0, 2).map((match) => match.index),
      [Math.min(above, below), Math.max(above, below)],
    );
  });

  it("returns ten matches unless asked for another number", () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({ name: `f${index}`, n: index }));
    const layer = layerOf(rows);
    assert.equal(search(layer, "0", ["n"]).matches.length, 10);
    assert.deepEqual(names(search(layer, "0", ["n"], 3)), ["f1", "f2", "f3"]);
    assert.equal(search(layer, "0", ["n"], 2.9).matches.length, 2);
    assert.equal(search(layer, "0", ["n"], 0).matches.length, 1);
    assert.equal(search(layer, "0", ["n"], -4).matches.length, 1);
    assert.equal(search(layer, "0", ["n"], Number.NEGATIVE_INFINITY).matches.length, 1);
    assert.equal(search(layer, "0", ["n"], Number.NaN).matches.length, 10);
    // Every other feature, when there are fewer than asked for.
    assert.equal(search(layer, "0", ["n"], 500).matches.length, 39);
    assert.equal(search(layer, "0", ["n"], Number.POSITIVE_INFINITY).matches.length, 39);
  });

  it("never returns more than a thousand", () => {
    const rows = Array.from({ length: 1100 }, (_, index) => ({ n: index }));
    assert.equal(search(layerOf(rows), "0", ["n"], 5000).matches.length, 1000);
  });

  it("keeps the closest when the layer holds them in any order", () => {
    // Closest last, so every later feature displaces an earlier one.
    const rows = Array.from({ length: 30 }, (_, index) => ({ name: `f${index}`, n: -index }));
    assert.deepEqual(names(search(layerOf(rows), "29", ["n"], 4)), ["f28", "f27", "f26", "f25"]);
  });
});

describe("the feature searched from", () => {
  it("is found by its own id, or by its place when it has none", () => {
    const layer = layerOf(TOWNS, ["2", "0", 7, undefined, "elm"]);
    // "0" is Birch's own id, not the place of Alder.
    assert.equal(search(layer, "0", ["residents"]).reference.properties.name, "Birch");
    assert.equal(search(layer, "2", ["residents"]).reference.properties.name, "Alder");
    assert.equal(search(layer, "7", ["residents"]).reference.properties.name, "Cedar");
    assert.equal(search(layer, "3", ["residents"]).reference.properties.name, "Dogwood");
    assert.equal(search(layer, "elm", ["residents"]).reference.properties.name, "Elm");
  });

  it("names each match by the id the selection knows it by", () => {
    const layer = layerOf(TOWNS, ["a", "b", 7, undefined, "e"]);
    const result = search(layer, "a", ["residents"]);
    assert.deepEqual(
      result.matches.map((match) => [match.id, match.index]),
      [
        ["7", 2],
        ["3", 3],
        ["b", 1],
        ["e", 4],
      ],
    );
  });

  it("is the first feature carrying an id that two features share", () => {
    const layer = layerOf(TOWNS, ["a", "twin", "twin", "d", "e"]);
    const result = search(layer, "twin", ["residents"]);
    assert.equal(result.reference.properties.name, "Birch");
    // The other one is compared like any feature, under the id they share.
    assert.deepEqual(
      result.matches.map((match) => [match.properties.name, match.id]),
      [
        ["Dogwood", "d"],
        ["Alder", "a"],
        ["Cedar", "twin"],
        ["Elm", "e"],
      ],
    );
  });

  it("is the first of them when the id they share is also a place in the layer", () => {
    // Birch stands at place 1 and has the id "1", but Alder comes first.
    const layer = layerOf(TOWNS, ["1", "1", "c", "d", "e"]);
    assert.equal(search(layer, "1", ["residents"]).reference.properties.name, "Alder");
  });

  it("is not found once it has left the layer", () => {
    assert.equal(findSimilarFeatures(layerOf(TOWNS), "5", ["residents"]), null);
    assert.equal(findSimilarFeatures(layerOf(TOWNS), "-1", ["residents"]), null);
    assert.equal(findSimilarFeatures(layerOf(TOWNS), "1.5", ["residents"]), null);
    assert.equal(findSimilarFeatures(layerOf(TOWNS), "", ["residents"]), null);
    assert.equal(findSimilarFeatures(layerOf([]), "0", ["residents"]), null);
    assert.equal(findSimilarFeatures(null, "0", ["residents"]), null);
    assert.equal(findSimilarFeatures({}, "0", ["residents"]), null);
  });

  it("stands alone in a layer of one", () => {
    const result = search(layerOf([{ name: "only", n: 1 }]), "0", ["n"]);
    assert.deepEqual(result.matches, []);
    assert.deepEqual(result.fields, []);
  });
});

describe("a layer whose features change", () => {
  it("reads the features it is given, not the ones it read before", () => {
    // Birch is the largest town, so the next largest is its one closest match.
    const before = layerOf(TOWNS);
    assert.deepEqual(names(search(before, "1", ["residents"], 1)), ["Dogwood"]);

    // The store replaces the feature array on an edit: Elm grows past Dogwood.
    const after = layerOf(
      TOWNS.map((town) => (town.name === "Elm" ? { ...town, residents: 3000 } : town)),
    );
    assert.deepEqual(names(search(after, "1", ["residents"], 1)), ["Elm"]);
    // The first layer still answers as it did.
    assert.deepEqual(names(search(before, "1", ["residents"], 1)), ["Dogwood"]);
  });

  it("answers the same after ranking more fields than it keeps", () => {
    // Forty number fields, each ordering the features its own way.
    const rows = Array.from({ length: 60 }, (_, index) => ({
      name: `f${index}`,
      ...Object.fromEntries(
        Array.from({ length: 40 }, (_, column) => [`n${column}`, (index * (column + 7)) % 61]),
      ),
    }));
    const layer = layerOf(rows);
    const first = search(layer, "5", ["n0", "n1"]);
    // One field at a time, as someone exploring a wide table would.
    for (let column = 0; column < 40; column++) {
      assert.deepEqual(
        ranked(search(layer, "5", [`n${column}`])),
        ranked(search(layerOf(rows), "5", [`n${column}`])),
        `n${column}`,
      );
    }
    assert.deepEqual(search(layer, "5", ["n0", "n1"]), first);
    // And every field at once, more than it keeps.
    const every = Array.from({ length: 40 }, (_, column) => `n${column}`);
    assert.deepEqual(ranked(search(layer, "5", every)), ranked(search(layerOf(rows), "5", every)));
    assert.deepEqual(search(layer, "5", ["n0", "n1"]), first);
  });

  it("answers the same on a second search of the same features", () => {
    const layer = layerOf(TOWNS);
    const first = search(layer, DOGWOOD, ["residents", "kind"]);
    assert.deepEqual(search(layer, DOGWOOD, ["residents", "kind"]), first);
    // Another field asked of features already read.
    assert.deepEqual(ranked(search(layer, DOGWOOD, ["lighthouse"])).slice(0, 1), [["Cedar", 1]]);
  });

  it("reads a layer's fields once, and ranks a number field once", () => {
    const { layer, reads } = countingLayer(TOWNS);
    listSimilarityFields(layer);
    assert.equal(reads(), 20, "five features, four fields each");
    listSimilarityFields(layer);
    assert.equal(reads(), 20, "the fields are remembered");

    search(layer, DOGWOOD, ["residents"]);
    assert.equal(reads(), 25, "one more reading of the field ranked");
    search(layer, "0", ["residents"], 3);
    assert.equal(reads(), 25, "its standings are remembered, whatever is searched from");
  });

  it("keeps the standings of twenty-four fields, the ones in use first", () => {
    const fields = Array.from({ length: 30 }, (_, column) => `n${column}`);
    // Six features, each field putting them in an order of its own.
    const rows = Array.from({ length: 6 }, (_, index) =>
      Object.fromEntries(
        fields.map((field, column) => [field, (index * ((column % 5) + 1) + column) % 7]),
      ),
    );
    const { layer, reads } = countingLayer(rows);
    /** How many attribute readings a search of these fields takes. */
    const cost = (asked: string[]): number => {
      const before = reads();
      search(layer, "0", asked);
      return reads() - before;
    };
    cost(["n0"]);
    // Twenty-four fields ranked one by one are all kept.
    for (const field of fields.slice(1, 24)) cost([field]);
    assert.equal(cost(["n0"]), 0);
    assert.equal(cost(["n23"]), 0);
    // A twenty-fifth pushes out the one ranked longest ago, and no other.
    assert.equal(cost(["n24"]), 6);
    assert.equal(cost(["n1"]), 0);
    assert.equal(cost(["n0"]), 6, "ranked again");
    // Which pushed out the next oldest, n1. A search of more fields than are
    // kept ranks the six it lacks (n1 and n25 to n29) and keeps all thirty.
    assert.equal(cost(fields), 6 * 6);
    assert.equal(cost(fields), 0);
  });

  it("lets go of what it worked out when told the search is over", () => {
    const { layer, reads } = countingLayer(TOWNS);
    const first = search(layer, DOGWOOD, ["residents"]);
    const cost = reads();
    assert.equal(cost, 25);

    forgetSimilarFeatures(layer);
    assert.deepEqual(search(layer, DOGWOOD, ["residents"]), first);
    assert.equal(reads(), 2 * cost, "read and ranked afresh");

    // A layer that holds nothing to forget.
    forgetSimilarFeatures(null);
    forgetSimilarFeatures({});
    forgetSimilarFeatures({ datasetId: "no-such-dataset" });
    assert.deepEqual(search(layer, DOGWOOD, ["residents"]), first);
    assert.equal(reads(), 2 * cost, "the layer's own are untouched");
  });
});

describe("layers held as GeoArrow", () => {
  const PLACES = [
    { name: "Alder", residents: 900, area: 4.5, kind: "ferry", lighthouse: true },
    { name: "Birch", residents: 4200, area: null, kind: "cargo", lighthouse: true },
    { name: "Cedar", residents: 150, area: 1.25, kind: "ferry", lighthouse: false },
    { name: "Dogwood", residents: 2600, area: 9, kind: null, lighthouse: false },
    { name: "Elm", residents: 75, area: 4.5, kind: "fishing", lighthouse: true },
    { name: "Fir", residents: 900, area: 12, kind: "cargo", lighthouse: null },
  ];
  const FIELDS = ["residents", "area", "kind", "lighthouse"];
  const inline = layerOf(PLACES);

  /** A result without the attribute bags, whose missing values each storage spells its own way. */
  const scores = (result: SimilarFeaturesResult) => ({
    reference: [result.reference.index, result.reference.id],
    fields: result.fields,
    skipped: result.skipped,
    candidates: result.candidates,
    matches: result.matches.map((match) => ({
      index: match.index,
      id: match.id,
      name: match.properties.name,
      similarity: match.similarity,
      fields: match.fields,
    })),
  });

  for (const columnar of [false, true]) {
    const storage = columnar ? "columns" : "rows";

    it(`finds the same matches in a batch of ${storage}`, () => {
      const layer = { geoarrow: batchOf(collection(PLACES), columnar) };
      assert.deepEqual(listSimilarityFields(layer), listSimilarityFields(inline));
      for (const reference of ["0", "1", "3", "5"]) {
        assert.deepEqual(
          scores(search(layer, reference, FIELDS)),
          scores(search(inline, reference, FIELDS)),
        );
      }
    });

    it(`reads a batch of ${storage} kept outside the store`, () => {
      const layer = { datasetId: registerVectorDataset(batchOf(collection(PLACES), columnar)) };
      assert.equal(canFindSimilarFeatures(layer), true);
      assert.deepEqual(scores(search(layer, "3", FIELDS)), scores(search(inline, "3", FIELDS)));
    });
  }

  it("goes by the batch's own feature ids", () => {
    const batch = batchOf(collection(PLACES, ["a", "b", "c", "d", "e", "f"]), true);
    const result = search({ geoarrow: batch }, "d", ["residents"]);
    assert.equal(result.reference.properties.name, "Dogwood");
    assert.deepEqual(
      result.matches.map((match) => match.id),
      ["b", "a", "f", "c", "e"],
    );
  });
});

describe("the scoring against a plain reading of the measure", () => {
  /** A repeatable stream of numbers from 0 up to 1. */
  function stream(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  const held = (value: unknown): number | string | boolean | undefined => {
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value === "string") return value.trim() === "" ? undefined : value;
    return typeof value === "boolean" ? value : undefined;
  };

  /** The measure written the slow, obvious way: sort, then look each value up. */
  function plainSearch(rows: Row[], reference: number, fields: string[], limit: number) {
    const columns = fields.map((field) => {
      const values = rows.map((row) => held(row?.[field]));
      const present = values.filter((value) => value !== undefined);
      if (!present.every((value) => typeof value === "number")) return { field, values };
      const sorted = (present as number[]).slice().sort((a, b) => a - b);
      const middle = (value: number) => (sorted.indexOf(value) + sorted.lastIndexOf(value)) / 2;
      const lowest = middle(sorted[0]);
      const span = middle(sorted[sorted.length - 1]) - lowest;
      return {
        field,
        standings: values.map((value) =>
          typeof value === "number" ? (span > 0 ? (middle(value) - lowest) / span : 0) : undefined,
        ),
      };
    });
    const scored: Array<{ index: number; distance: number; compared: number }> = [];
    rows.forEach((_, index) => {
      if (index === reference) return;
      let sum = 0;
      let compared = 0;
      for (const column of columns) {
        if (column.standings) {
          const mine = column.standings[reference];
          const theirs = column.standings[index];
          if (mine === undefined || theirs === undefined) continue;
          sum += Math.abs(mine - theirs);
        } else {
          const mine = column.values[reference];
          const theirs = column.values[index];
          if (mine === undefined || theirs === undefined) continue;
          if (mine !== theirs) sum += 1;
        }
        compared++;
      }
      if (compared > 0) scored.push({ index, distance: sum / compared, compared });
    });
    scored.sort((a, b) => {
      if (Math.abs(a.distance - b.distance) > 1e-12) return a.distance - b.distance;
      return b.compared - a.compared || a.index - b.index;
    });
    return { candidates: scored.length, matches: scored.slice(0, limit) };
  }

  function randomRows(random: () => number, count: number): Row[] {
    const maybe = <T>(value: T): T | null | undefined | string | number => {
      const roll = random();
      if (roll < 0.03) return null;
      if (roll < 0.05) return undefined;
      if (roll < 0.06) return "";
      if (roll < 0.07) return Number.NaN;
      return value;
    };
    return Array.from({ length: count }, () => {
      if (random() < 0.02) return null;
      return {
        // Heavy ties, signed and fractional values, and a long tail.
        rooms: maybe(Math.floor(random() * 4)),
        level: maybe(Math.round((random() - 0.5) * 2000) / 8),
        residents: maybe(Math.round(Math.exp(random() * 14))),
        flag: maybe(random() < 0.5 ? 0 : 1),
        kind: maybe(["ferry", "cargo", "fishing", "naval"][Math.floor(random() * 4)]),
        lighthouse: maybe(random() < 0.3),
      };
    });
  }

  it("agrees on random layers with ties, gaps and missing values", () => {
    const random = stream(20261223);
    const fields = ["rooms", "level", "residents", "flag", "kind", "lighthouse"];
    for (let round = 0; round < 40; round++) {
      const rows = randomRows(random, 20 + Math.floor(random() * 300));
      const asked = fields.filter(() => random() < 0.6);
      const reference = Math.floor(random() * rows.length);
      const limit = 1 + Math.floor(random() * 25);
      const offered = new Set(listSimilarityFields(layerOf(rows)).map((field) => field.name));
      const expected = plainSearch(
        rows,
        reference,
        asked.filter((field) => offered.has(field)),
        limit,
      );
      const result = search(layerOf(rows), String(reference), asked, limit);
      assert.equal(result.candidates, expected.candidates, `round ${round}: candidates`);
      assert.deepEqual(
        result.matches.map((match) => match.index),
        expected.matches.map((match) => match.index),
        `round ${round}: order`,
      );
      result.matches.forEach((match, position) => {
        const want = expected.matches[position];
        assert.ok(
          Math.abs(match.similarity - (1 - want.distance)) < 1e-9,
          `round ${round}: similarity of match ${position}`,
        );
        assert.equal(match.fields.length, want.compared, `round ${round}: fields compared`);
      });
    }
  });

  it("agrees when the same features are held in columns", () => {
    const random = stream(4271);
    const fields = ["rooms", "level", "residents", "flag", "kind", "lighthouse"];
    for (let round = 0; round < 10; round++) {
      // A batch of columns has a row for every feature.
      const rows = randomRows(random, 20 + Math.floor(random() * 200)).map((row) => row ?? {});
      const reference = Math.floor(random() * rows.length);
      const batch = batchOf(collection(rows), true);
      const inColumns = search({ geoarrow: batch }, String(reference), fields, 20);
      const inline = search(layerOf(rows), String(reference), fields, 20);
      assert.deepEqual(
        inColumns.matches.map((match) => [match.index, match.similarity, match.fields]),
        inline.matches.map((match) => [match.index, match.similarity, match.fields]),
        `round ${round}`,
      );
      assert.equal(inColumns.candidates, inline.candidates, `round ${round}: candidates`);
    }
  });
});
